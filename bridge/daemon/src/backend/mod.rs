//! Lead execution backend abstraction (`hc` and `herdr`) with `auto` detection.

pub mod hc;
pub mod herdr;
pub mod runner;

use std::collections::BTreeMap;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use thiserror::Error;

use crate::backend::hc::HcBackend;
use crate::backend::herdr::HerdrBackend;
use crate::backend::runner::CommandRunner;
use crate::config::BackendKind;

/// Errors returned by lead backend operations.
#[derive(Debug, Error)]
pub enum BackendError {
    #[error("I/O error spawning CLI: {0}")]
    Io(#[from] std::io::Error),

    #[error("backend CLI error: {0}")]
    Cli(String),

    #[error("lead not found: {0}")]
    NotFound(String),

    #[error("lead blocked: {0}")]
    Blocked(String),

    #[error("backend timeout: {0}")]
    Timeout(String),

    #[error("no supported backend (hc or herdr) is reachable")]
    Unavailable,
}

/// Coarse state of a live lead session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeadState {
    Idle,
    Working,
    Blocked,
    Done,
    Unknown,
}

/// Health status returned by [`Backend::status`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeadStatus {
    Alive(LeadState),
    Gone,
}

/// Backend interface for starting, monitoring, messaging, and closing leads.
pub trait Backend: Send + Sync {
    fn name(&self) -> &'static str;

    fn start_lead<'a>(
        &'a self,
        name: &'a str,
        cwd: &'a Path,
        env: &'a BTreeMap<String, String>,
        labels: &'a BTreeMap<String, String>,
    ) -> Pin<Box<dyn Future<Output = Result<String, BackendError>> + Send + 'a>>;

    fn wait_ready<'a>(
        &'a self,
        addr: &'a str,
        timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<(), BackendError>> + Send + 'a>>;

    fn send<'a>(
        &'a self,
        addr: &'a str,
        text: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<(), BackendError>> + Send + 'a>>;

    fn status<'a>(
        &'a self,
        addr: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<LeadStatus, BackendError>> + Send + 'a>>;

    fn close<'a>(
        &'a self,
        addr: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<(), BackendError>> + Send + 'a>>;

    fn find<'a>(
        &'a self,
        labels: &'a BTreeMap<String, String>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<String>, BackendError>> + Send + 'a>>;
}

/// Resolve the configured [`BackendKind`] into a concrete [`Backend`].
///
/// For `BackendKind::Auto`, probes `hc ls --json` first and falls back to
/// `herdr pane list`.
pub async fn resolve_backend(
    kind: BackendKind,
    runner: Arc<dyn CommandRunner>,
    lead_command: Vec<String>,
    herdr_terminal: Option<String>,
) -> Result<Arc<dyn Backend>, BackendError> {
    match kind {
        BackendKind::Hc => Ok(Arc::new(
            HcBackend::new(runner)
                .with_lead_command(lead_command)
                .with_herdr_terminal(herdr_terminal),
        )),
        BackendKind::Herdr => Ok(Arc::new(HerdrBackend::new(runner))),
        BackendKind::Auto => {
            let hc_probe = runner
                .run("hc", &["ls".to_owned(), "--json".to_owned()])
                .await;
            if matches!(hc_probe, Ok(ref out) if out.status == 0) {
                return Ok(Arc::new(
                    HcBackend::new(runner)
                        .with_lead_command(lead_command)
                        .with_herdr_terminal(herdr_terminal),
                ));
            }

            let herdr_probe = runner
                .run("herdr", &["pane".to_owned(), "list".to_owned()])
                .await;
            if matches!(herdr_probe, Ok(ref out) if out.status == 0) {
                return Ok(Arc::new(HerdrBackend::new(runner)));
            }

            Err(BackendError::Unavailable)
        }
    }
}
