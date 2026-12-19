use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use clap::{Parser, Subcommand};
use omh_bridge::backend::resolve_backend;
use omh_bridge::backend::runner::ProcessRunner;
use omh_bridge::config::BridgeConfig;
use omh_bridge::health::HealthChecker;
use omh_bridge::intent::IntentProcessor;
use omh_bridge::mirror::ProjectMirror;
use spool_client::Client;
use tokio::sync::watch;
use tracing_subscriber::EnvFilter;

const MIRROR_POLL_INTERVAL: Duration = Duration::from_secs(1);
const HEALTH_POLL_INTERVAL: Duration = Duration::from_secs(15);

#[derive(Debug, Parser)]
#[command(name = "omh-bridge", about = "Bridge between oh-my-herdr and spool")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Run the mirror, intent and health loops for every configured project.
    Run {
        /// Path to the YAML configuration file.
        #[arg(long)]
        config: PathBuf,
    },
}

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();
    match cli.command {
        Commands::Run { config } => match run_bridge(config).await {
            Ok(()) => ExitCode::SUCCESS,
            Err(err) => {
                tracing::error!(error = %err, "omh-bridge failed");
                ExitCode::FAILURE
            }
        },
    }
}

async fn run_bridge(config_path: PathBuf) -> Result<(), Box<dyn std::error::Error>> {
    let config = BridgeConfig::load(&config_path)?;
    std::fs::create_dir_all(&config.state_dir)?;

    let client = Client::new(&config.spool_url, &config.token);
    let backend = resolve_backend(
        config.backend,
        Arc::new(ProcessRunner::with_allowlist(
            config.child_env_allow.clone(),
        )),
        config.lead_command.clone(),
        std::env::var("HC_TERMINAL_ID").ok(),
    )
    .await?;
    tracing::info!(backend = backend.name(), "resolved lead backend");

    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let mut handles = Vec::new();
    for (code, project) in &config.projects {
        let mirror = ProjectMirror::new(project.clone(), client.clone(), &config.state_dir)?;
        let mut rx_m = shutdown_rx.clone();
        let code_m = code.clone();
        handles.push(tokio::spawn(async move {
            tracing::info!(project = %code_m, "starting omh mirror loop");
            mirror
                .run(MIRROR_POLL_INTERVAL, async move {
                    let _ = rx_m.wait_for(|&stopped| stopped).await;
                })
                .await;
        }));

        let processor = IntentProcessor::new(
            project.clone(),
            client.clone(),
            Arc::clone(&backend),
            config.max_parallel,
        );
        let mut rx_i = shutdown_rx.clone();
        let code_i = code.clone();
        handles.push(tokio::spawn(async move {
            tracing::info!(project = %code_i, "starting intent loop");
            processor
                .run(async move {
                    let _ = rx_i.wait_for(|&stopped| stopped).await;
                })
                .await;
        }));

        let health = HealthChecker::new(project.clone(), client.clone(), Arc::clone(&backend));
        let mut rx_h = shutdown_rx.clone();
        let code_h = code.clone();
        handles.push(tokio::spawn(async move {
            tracing::info!(project = %code_h, "starting health check loop");
            health
                .run(HEALTH_POLL_INTERVAL, async move {
                    let _ = rx_h.wait_for(|&stopped| stopped).await;
                })
                .await;
        }));
    }

    shutdown_signal().await;
    tracing::info!("shutdown signal received, stopping bridge tasks");
    let _ = shutdown_tx.send(true);

    for handle in handles {
        let _ = handle.await;
    }

    tracing::info!("omh-bridge shut down cleanly");
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sigterm) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sigterm.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
}
