use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use clap::{Parser, Subcommand};
use omh_bridge::backend::resolve_backend;
use omh_bridge::backend::runner::ProcessRunner;
use omh_bridge::config::BridgeConfig;
use omh_bridge::registry::ProjectRegistry;
use spool_client::Client;
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(name = "omh-bridge", about = "Bridge between oh-my-herdr and spool")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Run the dynamic project registry and per-project mirror, intent and health loops.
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
    tracing::info!(
        backend = backend.name(),
        spool_root = %config.spool_root,
        projects_root = %config.projects_root.display(),
        "starting omh-bridge v2 registry"
    );

    let registry = ProjectRegistry::new(&config, client, backend);
    registry.run(shutdown_signal()).await;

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
