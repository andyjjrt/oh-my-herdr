//! Periodic health checker for known leads in `status.md`.
//!
//! - `Gone` -> logs `"lead gone"` and updates `status.md`.
//! - `Blocked` -> logs `"lead blocked, needs a human"` once per episode; never auto-answers.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use spool_client::Client;
use thiserror::Error;

use crate::backend::{Backend, BackendError, LeadState, LeadStatus};
use crate::config::ProjectConfig;
use crate::mirror::status::{StatusError, load_status, update_status_md};

/// Errors returned by health check operations.
#[derive(Debug, Error)]
pub enum HealthError {
    #[error("spool client error: {0}")]
    Spool(#[from] spool_client::Error),

    #[error("backend error: {0}")]
    Backend(#[from] BackendError),

    #[error("mirror/status error: {0}")]
    Mirror(#[from] crate::mirror::MirrorError),

    #[error("status.md error: {0}")]
    Status(#[from] StatusError),
}

/// Periodic health monitor for one configured project.
pub struct HealthChecker {
    project: ProjectConfig,
    client: Client,
    backend: Arc<dyn Backend>,
    /// Tracks addresses currently in a `Blocked` episode so we log once per episode.
    logged_blocked: HashSet<String>,
}

impl HealthChecker {
    #[must_use]
    pub fn new(project: ProjectConfig, client: Client, backend: Arc<dyn Backend>) -> Self {
        Self {
            project,
            client,
            backend,
            logged_blocked: HashSet::new(),
        }
    }

    /// Run one health-check pass across all batches' known leads.
    ///
    /// Errors on an individual batch or lead are logged and skipped so remaining
    /// leads are still checked in the same tick.
    pub async fn tick(&mut self) -> Result<(), HealthError> {
        let batches_prefix = self.project.key("batches/");
        let entries = self.client.list(&batches_prefix).await?;

        let mut seen_addrs = HashSet::new();
        let mut any_batch_error = false;

        for entry in entries {
            let Some(batch) = extract_batch_from_status_key(&batches_prefix, &entry.key) else {
                continue;
            };
            let doc = match self.client.get(&entry.key).await {
                Ok(Some(doc)) => doc,
                Ok(None) => continue,
                Err(err) => {
                    any_batch_error = true;
                    tracing::error!(
                        project = %self.project.code,
                        key = %entry.key,
                        error = %err,
                        "failed to fetch status.md during health tick; skipping batch"
                    );
                    continue;
                }
            };
            let (status, _) = match load_status(Some(&doc.content)) {
                Ok(parsed) => parsed,
                Err(err) => {
                    any_batch_error = true;
                    tracing::error!(
                        project = %self.project.code,
                        key = %entry.key,
                        error = %err,
                        "unparsable status.md during health tick; skipping batch without overwriting"
                    );
                    continue;
                }
            };

            // Check triage lead if present.
            if let Some(addr) = status.triage_lead {
                seen_addrs.insert(addr.clone());
                if let Err(err) = self.check_triage_lead(batch, &entry.key, &addr).await {
                    tracing::error!(
                        project = %self.project.code,
                        batch = %batch,
                        addr = %addr,
                        error = %err,
                        "health check failed for triage lead; continuing"
                    );
                }
            }

            // Check each non-terminal run's execution lead.
            for (run_id, run_st) in status.runs {
                if matches!(
                    run_st.state.as_str(),
                    "finished" | "closed" | "cancelled" | "gone" | "draft" | "queued"
                ) {
                    continue;
                }
                if let Some(addr) = run_st.lead {
                    seen_addrs.insert(addr.clone());
                    if let Err(err) = self.check_run_lead(batch, &entry.key, &run_id, &addr).await {
                        tracing::error!(
                            project = %self.project.code,
                            batch = %batch,
                            run = %run_id,
                            addr = %addr,
                            error = %err,
                            "health check failed for run lead; continuing"
                        );
                    }
                }
            }
        }

        if !any_batch_error {
            self.logged_blocked.retain(|a| seen_addrs.contains(a));
        }

        Ok(())
    }

    /// Continuously run health checks every `interval` until `shutdown` resolves.
    pub async fn run<F>(mut self, interval: Duration, shutdown: F)
    where
        F: std::future::Future<Output = ()>,
    {
        tokio::pin!(shutdown);
        let mut ticker = tokio::time::interval(interval);
        loop {
            tokio::select! {
                _ = ticker.tick() => {
                    if let Err(err) = self.tick().await {
                        tracing::error!(
                            project = %self.project.code,
                            error = %err,
                            "health check tick failed"
                        );
                    }
                }
                () = &mut shutdown => {
                    tracing::info!(project = %self.project.code, "health loop shutting down");
                    break;
                }
            }
        }
    }

    async fn check_triage_lead(
        &mut self,
        batch: &str,
        status_key: &str,
        addr: &str,
    ) -> Result<(), HealthError> {
        match self.backend.status(addr).await? {
            LeadStatus::Gone => {
                self.logged_blocked.remove(addr);
                let addr_owned = addr.to_owned();
                update_status_md(&self.client, status_key, move |st| {
                    if st.triage_lead.as_deref() == Some(addr_owned.as_str()) {
                        st.triage_lead = None;
                        true
                    } else {
                        false
                    }
                })
                .await?;
                self.append_log(batch, &format!("lead gone: triage lead {addr}"))
                    .await;
            }
            LeadStatus::Alive(LeadState::Blocked) => {
                if self.logged_blocked.insert(addr.to_owned()) {
                    self.append_log(
                        batch,
                        &format!("lead blocked, needs a human: triage lead {addr}"),
                    )
                    .await;
                }
            }
            LeadStatus::Alive(_) => {
                self.logged_blocked.remove(addr);
            }
        }
        Ok(())
    }

    async fn check_run_lead(
        &mut self,
        batch: &str,
        status_key: &str,
        run: &str,
        addr: &str,
    ) -> Result<(), HealthError> {
        match self.backend.status(addr).await? {
            LeadStatus::Gone => {
                self.logged_blocked.remove(addr);
                let run_owned = run.to_owned();
                let now = Utc::now().to_rfc3339();
                update_status_md(&self.client, status_key, move |st| {
                    let r = st.runs.entry(run_owned.clone()).or_default();
                    r.state = "gone".to_owned();
                    r.at = Some(now.clone());
                    true
                })
                .await?;
                self.append_log(batch, &format!("lead gone: run {run} ({addr})"))
                    .await;
            }
            LeadStatus::Alive(LeadState::Blocked) => {
                if self.logged_blocked.insert(addr.to_owned()) {
                    self.append_log(
                        batch,
                        &format!("lead blocked, needs a human: run {run} ({addr})"),
                    )
                    .await;
                }
            }
            LeadStatus::Alive(_) => {
                self.logged_blocked.remove(addr);
            }
        }
        Ok(())
    }

    async fn append_log(&self, batch: &str, msg: &str) {
        let log_prefix = self.project.key(&format!("batches/{batch}/log"));
        let line = format!("[{}] {msg}\n", Utc::now().to_rfc3339());
        if let Err(err) = self.client.append_log(&log_prefix, &line).await {
            tracing::warn!(
                project = %self.project.code,
                batch = %batch,
                error = %err,
                "failed to append health log"
            );
        }
    }
}

fn extract_batch_from_status_key<'a>(batches_prefix: &str, key: &'a str) -> Option<&'a str> {
    let rest = key.strip_prefix(batches_prefix)?;
    let batch = rest.strip_suffix("/status.md")?;
    if !batch.is_empty() && !batch.contains('/') {
        Some(batch)
    } else {
        None
    }
}
