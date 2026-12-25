//! Periodic health checker (v2) for `{prefix}/status.md`:
//!
//! - Settles disposable triage leads (two consecutive Idle/Done checks ~5 s apart -> close -> `done`
//!   with `uncovered`; timeout / blocked > 5 min / gone without draft -> `failed`, requests back to `unplanned`).
//! - Settles disposable revise leads (idle / timeout / blocked > 5 min / gone -> close -> clear
//!   `revise_lead` and return run state to `draft`).
//! - Monitors execution leads (`Gone` -> `runs.<run>.state = gone`, freeing the `max_parallel` slot;
//!   `Blocked` -> logged once per episode).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use spool_client::Client;
use thiserror::Error;

use crate::backend::{Backend, BackendError, LeadState, LeadStatus};
use crate::config::{DEFAULT_TRIAGE_TIMEOUT_SECS, ProjectConfig};
use crate::mirror::status::{StatusError, load_status, update_status_md};

const DEFAULT_BLOCKED_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const DEFAULT_IDLE_GRACE_PERIOD: Duration = Duration::from_secs(10);
const DEFAULT_IDLE_CONFIRM_INTERVAL: Duration = Duration::from_secs(5);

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

#[derive(Debug, Clone)]
struct DisposableTrack {
    first_seen: Instant,
    started_working: bool,
    first_idle_at: Option<Instant>,
    blocked_since: Option<Instant>,
}

impl DisposableTrack {
    fn new(now: Instant) -> Self {
        Self {
            first_seen: now,
            started_working: false,
            first_idle_at: None,
            blocked_since: None,
        }
    }
}

/// Periodic health monitor for one registered project.
pub struct HealthChecker {
    project: ProjectConfig,
    client: Client,
    backend: Arc<dyn Backend>,
    triage_timeout: Duration,
    blocked_timeout: Duration,
    idle_grace_period: Duration,
    idle_confirm_interval: Duration,
    /// Per-address tracking for disposable triage and revise leads.
    disposable: HashMap<String, DisposableTrack>,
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
            triage_timeout: Duration::from_secs(DEFAULT_TRIAGE_TIMEOUT_SECS),
            blocked_timeout: DEFAULT_BLOCKED_TIMEOUT,
            idle_grace_period: DEFAULT_IDLE_GRACE_PERIOD,
            idle_confirm_interval: DEFAULT_IDLE_CONFIRM_INTERVAL,
            disposable: HashMap::new(),
            logged_blocked: HashSet::new(),
        }
    }

    /// Set the execution timeout for disposable triage/revise leads.
    #[must_use]
    pub fn with_triage_timeout(mut self, timeout: Duration) -> Self {
        self.triage_timeout = timeout;
        self
    }

    /// Override idle/blocked timing thresholds (useful in tests).
    #[must_use]
    pub fn with_timings(
        mut self,
        triage_timeout: Duration,
        blocked_timeout: Duration,
        idle_grace_period: Duration,
        idle_confirm_interval: Duration,
    ) -> Self {
        self.triage_timeout = triage_timeout;
        self.blocked_timeout = blocked_timeout;
        self.idle_grace_period = idle_grace_period;
        self.idle_confirm_interval = idle_confirm_interval;
        self
    }

    /// Run one health-check pass against `{prefix}/status.md`.
    pub async fn tick(&mut self) -> Result<(), HealthError> {
        let status_key = self.project.key("status.md");
        let Some(doc) = self.client.get(&status_key).await? else {
            self.disposable.clear();
            self.logged_blocked.clear();
            return Ok(());
        };

        let (status, _) = match load_status(Some(&doc.content)) {
            Ok(parsed) => parsed,
            Err(err) => {
                tracing::error!(
                    project = %self.project.code,
                    key = %status_key,
                    error = %err,
                    "unparsable status.md during health tick; skipping without overwriting"
                );
                return Ok(());
            }
        };

        let mut seen_addrs = HashSet::new();
        let mut any_error = false;

        // 1. Check active disposable triage leads.
        for (sub_id, sub) in &status.submissions {
            if sub.state != "drafting" {
                continue;
            }
            let Some(ref addr) = sub.lead else {
                continue;
            };
            seen_addrs.insert(addr.clone());
            let has_draft = status
                .runs
                .values()
                .any(|r| r.submission.as_deref() == Some(sub_id.as_str()));
            if let Err(err) = self
                .check_triage_lead(&status_key, sub_id, addr, &sub.started_at, has_draft)
                .await
            {
                any_error = true;
                tracing::error!(
                    project = %self.project.code,
                    submission = %sub_id,
                    addr = %addr,
                    error = %err,
                    "health check failed for triage lead; continuing"
                );
            }
        }

        // 2. Check active disposable revise leads.
        for (run_id, run_st) in &status.runs {
            if let Some(ref addr) = run_st.revise_lead {
                seen_addrs.insert(addr.clone());
                if let Err(err) = self
                    .check_revise_lead(&status_key, run_id, addr, run_st.at.as_deref())
                    .await
                {
                    any_error = true;
                    tracing::error!(
                        project = %self.project.code,
                        run = %run_id,
                        addr = %addr,
                        error = %err,
                        "health check failed for revise lead; continuing"
                    );
                }
            }
        }

        // 3. Check active execution leads.
        for (run_id, run_st) in &status.runs {
            if !matches!(
                run_st.state.as_str(),
                "launching" | "approved" | "running" | "alert"
            ) {
                continue;
            }
            if let Some(ref addr) = run_st.lead {
                seen_addrs.insert(addr.clone());
                if let Err(err) = self.check_exec_lead(&status_key, run_id, addr).await {
                    any_error = true;
                    tracing::error!(
                        project = %self.project.code,
                        run = %run_id,
                        addr = %addr,
                        error = %err,
                        "health check failed for execution lead; continuing"
                    );
                }
            }
        }

        if !any_error {
            self.disposable.retain(|a, _| seen_addrs.contains(a));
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
        status_key: &str,
        sub_id: &str,
        addr: &str,
        started_at: &str,
        has_draft: bool,
    ) -> Result<(), HealthError> {
        let now = Instant::now();
        let status = self.backend.status(addr).await?;
        let track = self
            .disposable
            .entry(addr.to_owned())
            .or_insert_with(|| DisposableTrack::new(now));
        let elapsed =
            elapsed_since_rfc3339(started_at).unwrap_or_else(|| track.first_seen.elapsed());

        match status {
            LeadStatus::Gone => {
                self.disposable.remove(addr);
                self.logged_blocked.remove(addr);
                if has_draft {
                    self.settle_triage_done(status_key, sub_id, addr).await?;
                } else {
                    self.settle_triage_failed(
                        status_key,
                        sub_id,
                        "triage lead exited without producing any draft",
                    )
                    .await?;
                }
            }
            LeadStatus::Alive(LeadState::Working) => {
                track.started_working = true;
                track.first_idle_at = None;
                track.blocked_since = None;
                self.logged_blocked.remove(addr);
                if elapsed >= self.triage_timeout {
                    let _ = self.backend.close(addr).await;
                    self.disposable.remove(addr);
                    self.settle_triage_failed(status_key, sub_id, "triage lead timed out")
                        .await?;
                }
            }
            LeadStatus::Alive(LeadState::Blocked) => {
                track.first_idle_at = None;
                let blocked_since = *track.blocked_since.get_or_insert(now);
                let blocked_for = blocked_since.elapsed();
                if self.logged_blocked.insert(addr.to_owned()) {
                    self.log_with_warn(&format!(
                        "lead blocked, needs a human: triage lead {addr} (submission={sub_id})"
                    ))
                    .await;
                }
                if blocked_for >= self.blocked_timeout || elapsed >= self.triage_timeout {
                    let _ = self.backend.close(addr).await;
                    self.disposable.remove(addr);
                    self.logged_blocked.remove(addr);
                    let reason = if blocked_for >= self.blocked_timeout {
                        "triage lead blocked for more than 5 minutes"
                    } else {
                        "triage lead timed out"
                    };
                    self.settle_triage_failed(status_key, sub_id, reason)
                        .await?;
                }
            }
            LeadStatus::Alive(LeadState::Idle | LeadState::Done) => {
                track.blocked_since = None;
                self.logged_blocked.remove(addr);
                if elapsed >= self.triage_timeout {
                    let _ = self.backend.close(addr).await;
                    self.disposable.remove(addr);
                    self.settle_triage_failed(status_key, sub_id, "triage lead timed out")
                        .await?;
                    return Ok(());
                }

                let ready_to_settle = track.started_working
                    || has_draft
                    || track.first_seen.elapsed() >= self.idle_grace_period;
                if ready_to_settle {
                    match track.first_idle_at {
                        Some(first_idle) if first_idle.elapsed() >= self.idle_confirm_interval => {
                            let _ = self.backend.close(addr).await;
                            self.disposable.remove(addr);
                            self.settle_triage_done(status_key, sub_id, addr).await?;
                        }
                        Some(_) => {}
                        None => {
                            track.first_idle_at = Some(now);
                        }
                    }
                }
            }
            LeadStatus::Alive(LeadState::Unknown) => {
                track.first_idle_at = None;
                if elapsed >= self.triage_timeout {
                    let _ = self.backend.close(addr).await;
                    self.disposable.remove(addr);
                    self.settle_triage_failed(status_key, sub_id, "triage lead timed out")
                        .await?;
                }
            }
        }
        Ok(())
    }

    async fn settle_triage_done(
        &self,
        status_key: &str,
        sub_id: &str,
        addr: &str,
    ) -> Result<(), HealthError> {
        let sub_owned = sub_id.to_owned();
        let now = Utc::now().to_rfc3339();
        let mut uncovered_out: Vec<String> = Vec::new();

        update_status_md(&self.client, status_key, |st| {
            uncovered_out.clear();
            // Only live runs count: a closed/gone/cancelled run keeps its `covers`, but the
            // requests it returned to `unplanned` may have been re-submitted since.
            let covered: BTreeSet<String> = st
                .runs
                .values()
                .filter(|r| {
                    matches!(
                        r.state.as_str(),
                        "draft"
                            | "revising"
                            | "approval_rejected"
                            | "queued"
                            | "launching"
                            | "approved"
                            | "running"
                            | "alert"
                    )
                })
                .flat_map(|r| r.covers.iter().cloned())
                .collect();

            let Some(sub) = st.submissions.get_mut(&sub_owned) else {
                return false;
            };
            if sub.state != "drafting" {
                return false;
            }
            let uncovered: Vec<String> = sub
                .requests
                .iter()
                .filter(|req_id| !covered.contains(req_id.as_str()))
                .cloned()
                .collect();
            sub.state = "done".to_owned();
            sub.lead = None;
            sub.uncovered = uncovered.clone();
            sub.updated_at = now.clone();
            uncovered_out = uncovered.clone();

            for req_id in &uncovered {
                if let Some(req) = st.requests.get_mut(req_id)
                    && req.state == "submitted"
                    && req.submission.as_deref() == Some(sub_owned.as_str())
                {
                    req.state = "unplanned".to_owned();
                    req.submission = None;
                    req.reason = Some("not covered by any draft in triage".to_owned());
                    req.updated_at = now.clone();
                }
            }
            true
        })
        .await?;

        let msg = if uncovered_out.is_empty() {
            format!("triage submission {sub_id} done (closed {addr})")
        } else {
            format!(
                "triage submission {sub_id} done (closed {addr}); uncovered requests returned to unplanned: {}",
                uncovered_out.join(", ")
            )
        };
        self.log_with_warn(&msg).await;
        Ok(())
    }

    async fn settle_triage_failed(
        &self,
        status_key: &str,
        sub_id: &str,
        reason: &str,
    ) -> Result<(), HealthError> {
        let sub_owned = sub_id.to_owned();
        let reason_owned = reason.to_owned();
        let now = Utc::now().to_rfc3339();

        update_status_md(&self.client, status_key, move |st| {
            let Some(sub) = st.submissions.get_mut(&sub_owned) else {
                return false;
            };
            if sub.state != "drafting" {
                return false;
            }
            sub.state = "failed".to_owned();
            sub.lead = None;
            sub.reason = Some(reason_owned.clone());
            sub.updated_at = now.clone();

            for req in st.requests.values_mut() {
                if req.state == "submitted" && req.submission.as_deref() == Some(sub_owned.as_str())
                {
                    req.state = "unplanned".to_owned();
                    req.submission = None;
                    req.reason = Some(reason_owned.clone());
                    req.updated_at = now.clone();
                }
            }
            true
        })
        .await?;

        self.log_with_warn(&format!("triage submission {sub_id} failed: {reason}"))
            .await;
        Ok(())
    }

    async fn check_revise_lead(
        &mut self,
        status_key: &str,
        run_id: &str,
        addr: &str,
        started_at: Option<&str>,
    ) -> Result<(), HealthError> {
        let now = Instant::now();
        let status = self.backend.status(addr).await?;
        let track = self
            .disposable
            .entry(addr.to_owned())
            .or_insert_with(|| DisposableTrack::new(now));
        let elapsed = started_at
            .and_then(elapsed_since_rfc3339)
            .unwrap_or_else(|| track.first_seen.elapsed());

        match status {
            LeadStatus::Gone => {
                self.disposable.remove(addr);
                self.logged_blocked.remove(addr);
                self.settle_revise_lead(status_key, run_id, addr, "revise lead exited", false)
                    .await?;
            }
            LeadStatus::Alive(LeadState::Working) => {
                track.started_working = true;
                track.first_idle_at = None;
                track.blocked_since = None;
                self.logged_blocked.remove(addr);
                if elapsed >= self.triage_timeout {
                    self.disposable.remove(addr);
                    self.settle_revise_lead(
                        status_key,
                        run_id,
                        addr,
                        "revise lead timed out",
                        true,
                    )
                    .await?;
                }
            }
            LeadStatus::Alive(LeadState::Blocked) => {
                track.first_idle_at = None;
                let blocked_since = *track.blocked_since.get_or_insert(now);
                let blocked_for = blocked_since.elapsed();
                if self.logged_blocked.insert(addr.to_owned()) {
                    self.log_with_warn(&format!(
                        "lead blocked, needs a human: revise lead {addr} (run={run_id})"
                    ))
                    .await;
                }
                if blocked_for >= self.blocked_timeout || elapsed >= self.triage_timeout {
                    self.disposable.remove(addr);
                    self.logged_blocked.remove(addr);
                    let reason = if blocked_for >= self.blocked_timeout {
                        "revise lead blocked for more than 5 minutes"
                    } else {
                        "revise lead timed out"
                    };
                    self.settle_revise_lead(status_key, run_id, addr, reason, true)
                        .await?;
                }
            }
            LeadStatus::Alive(LeadState::Idle | LeadState::Done) => {
                track.blocked_since = None;
                self.logged_blocked.remove(addr);
                if elapsed >= self.triage_timeout {
                    self.disposable.remove(addr);
                    self.settle_revise_lead(
                        status_key,
                        run_id,
                        addr,
                        "revise lead timed out",
                        true,
                    )
                    .await?;
                    return Ok(());
                }

                let ready_to_settle =
                    track.started_working || track.first_seen.elapsed() >= self.idle_grace_period;
                if ready_to_settle {
                    match track.first_idle_at {
                        Some(first_idle) if first_idle.elapsed() >= self.idle_confirm_interval => {
                            self.disposable.remove(addr);
                            self.settle_revise_lead(
                                status_key,
                                run_id,
                                addr,
                                "revise lead finished (idle)",
                                true,
                            )
                            .await?;
                        }
                        Some(_) => {}
                        None => {
                            track.first_idle_at = Some(now);
                        }
                    }
                }
            }
            LeadStatus::Alive(LeadState::Unknown) => {
                track.first_idle_at = None;
                if elapsed >= self.triage_timeout {
                    self.disposable.remove(addr);
                    self.settle_revise_lead(
                        status_key,
                        run_id,
                        addr,
                        "revise lead timed out",
                        true,
                    )
                    .await?;
                }
            }
        }
        Ok(())
    }

    async fn settle_revise_lead(
        &self,
        status_key: &str,
        run_id: &str,
        addr: &str,
        reason: &str,
        close_lead: bool,
    ) -> Result<(), HealthError> {
        if close_lead {
            let _ = self.backend.close(addr).await;
        }
        let run_owned = run_id.to_owned();
        let addr_owned = addr.to_owned();
        let now = Utc::now().to_rfc3339();

        update_status_md(&self.client, status_key, move |st| {
            let Some(r) = st.runs.get_mut(&run_owned) else {
                return false;
            };
            if r.revise_lead.as_deref() != Some(addr_owned.as_str()) {
                return false;
            }
            r.revise_lead = None;
            if r.state == "revising" {
                r.state = "draft".to_owned();
            }
            r.at = Some(now.clone());
            true
        })
        .await?;

        self.log_with_warn(&format!("revise run {run_id}: {reason} ({addr})"))
            .await;
        Ok(())
    }

    async fn check_exec_lead(
        &mut self,
        status_key: &str,
        run: &str,
        addr: &str,
    ) -> Result<(), HealthError> {
        match self.backend.status(addr).await? {
            LeadStatus::Gone => {
                self.logged_blocked.remove(addr);
                let run_owned = run.to_owned();
                let now = Utc::now().to_rfc3339();
                let addr_owned = addr.to_owned();
                let marked = update_status_md(&self.client, status_key, move |st| {
                    let Some(r) = st.runs.get_mut(&run_owned) else {
                        return false;
                    };
                    // Re-check under CAS: the run may have finished or closed, or moved to
                    // another lead, since the health snapshot was taken.
                    if !matches!(
                        r.state.as_str(),
                        "launching" | "approved" | "running" | "alert"
                    ) || r.lead.as_deref() != Some(addr_owned.as_str())
                    {
                        return false;
                    }
                    r.state = "gone".to_owned();
                    r.at = Some(now.clone());
                    true
                })
                .await?;
                if marked.is_some() {
                    self.log_with_warn(&format!("lead gone: run {run} ({addr})"))
                        .await;
                }
            }
            LeadStatus::Alive(LeadState::Blocked) => {
                if self.logged_blocked.insert(addr.to_owned()) {
                    self.log_with_warn(&format!("lead blocked, needs a human: run {run} ({addr})"))
                        .await;
                }
            }
            LeadStatus::Alive(_) => {
                self.logged_blocked.remove(addr);
            }
        }
        Ok(())
    }

    async fn log_with_warn(&self, msg: &str) {
        let log_prefix = self.project.key("log");
        let line = format!("[{}] {msg}\n", Utc::now().to_rfc3339());
        if let Err(err) = self.client.append_log(&log_prefix, &line).await {
            tracing::warn!(
                project = %self.project.code,
                error = %err,
                msg,
                "failed to append health log"
            );
        }
    }
}

fn elapsed_since_rfc3339(ts: &str) -> Option<Duration> {
    let parsed = chrono::DateTime::parse_from_rfc3339(ts).ok()?;
    let delta = Utc::now().signed_duration_since(parsed.with_timezone(&Utc));
    delta.to_std().ok()
}
