//! Intent processing loop (v2): watches `{prefix}/` for `intent/{ulid}.md` and `status.md`,
//! validates against the whitelist, dispatches disposable triage/revise leads with
//! record-before-send idempotency (T14), manages approval queuing/launching (T15),
//! unapproved draft cancellation, and startup orphan cleanup.

pub mod parse;
pub mod prompts;

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use spool_client::Client;
use thiserror::Error;
use tokio::time::Instant;

use crate::backend::{Backend, BackendError, LeadStatus};
use crate::config::{DEFAULT_MAX_TRIAGE_PARALLEL, ProjectConfig};
use crate::digest::draft_digest;
use crate::intent::parse::{ValidatedIntent, normalize_ulid, parse_intent, ulid_timestamp_ms};
use crate::intent::prompts::{revise_prompt, triage_prompt};
use crate::mirror::status::{
    ProjectStatus, RequestStatus, StatusError, SubmissionStatus, load_status, update_status_md,
};
use crate::mirror::tail::resolve_omh_dir;
use crate::worktree::{WorktreeError, ensure_worktree, owns_overlap, parse_owns};

const DEFAULT_READY_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_LEAD_JSON_TIMEOUT: Duration = Duration::from_secs(30);
const LEAD_JSON_POLL: Duration = Duration::from_millis(100);
const INITIAL_RETRY_BACKOFF: Duration = Duration::from_millis(200);
const MAX_RETRY_BACKOFF: Duration = Duration::from_secs(30);
const DEFAULT_INTENT_RETRY_BASE: Duration = Duration::from_secs(1);
const DEFAULT_INTENT_RETRY_MAX: Duration = Duration::from_secs(300);
/// Prune processed intent ULIDs older than 7 days behind the newest processed ULID.
const PROCESSED_INTENT_RETENTION_MS: u64 = 7 * 24 * 60 * 60 * 1000;
/// Maximum number of processed intent ULIDs retained in `status.md` before folding
/// the oldest entries into `intent_cursor`.
const MAX_PROCESSED_INTENTS: usize = 512;

#[derive(Debug, Clone, Copy)]
struct RetryEntry {
    attempts: u32,
    next_at: Instant,
}

/// Errors returned during intent processing.
#[derive(Debug, Error)]
pub enum IntentError {
    #[error("spool client error: {0}")]
    Spool(#[from] spool_client::Error),

    #[error("backend error: {0}")]
    Backend(#[from] BackendError),

    #[error("worktree error: {0}")]
    Worktree(#[from] WorktreeError),

    #[error("mirror/status error: {0}")]
    Mirror(#[from] crate::mirror::MirrorError),

    #[error("status.md error: {0}")]
    Status(#[from] StatusError),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

/// Retry-queue keys for a launch to re-drive, as opposed to intent keys.
const LAUNCH_RETRY_PREFIX: &str = "launch:";

/// Processes intents and manages lead lifecycles for a single registered project.
pub struct IntentProcessor {
    project: ProjectConfig,
    client: Client,
    backend: Arc<dyn Backend>,
    omh_dir: PathBuf,
    max_parallel: usize,
    max_triage_parallel: usize,
    ready_timeout: Duration,
    lead_json_timeout: Duration,
    retry_queue: Mutex<BTreeMap<String, RetryEntry>>,
    retry_base_backoff: Duration,
    retry_max_backoff: Duration,
}

impl IntentProcessor {
    /// Create a processor for `project`.
    #[must_use]
    pub fn new(
        project: ProjectConfig,
        client: Client,
        backend: Arc<dyn Backend>,
        max_parallel: usize,
    ) -> Self {
        let omh_dir = resolve_omh_dir(&project.repo);
        Self {
            project,
            client,
            backend,
            omh_dir,
            max_parallel: max_parallel.max(1),
            max_triage_parallel: DEFAULT_MAX_TRIAGE_PARALLEL,
            ready_timeout: DEFAULT_READY_TIMEOUT,
            lead_json_timeout: DEFAULT_LEAD_JSON_TIMEOUT,
            retry_queue: Mutex::new(BTreeMap::new()),
            retry_base_backoff: DEFAULT_INTENT_RETRY_BASE,
            retry_max_backoff: DEFAULT_INTENT_RETRY_MAX,
        }
    }

    /// Set the maximum number of concurrent disposable triage/revise leads.
    #[must_use]
    pub fn with_max_triage_parallel(mut self, max_triage_parallel: usize) -> Self {
        self.max_triage_parallel = max_triage_parallel.max(1);
        self
    }

    /// Override timeouts (useful in tests).
    #[must_use]
    pub fn with_timeouts(mut self, ready_timeout: Duration, lead_json_timeout: Duration) -> Self {
        self.ready_timeout = ready_timeout;
        self.lead_json_timeout = lead_json_timeout;
        self
    }

    /// Override failed-intent retry backoff bounds (useful in tests).
    #[must_use]
    pub fn with_retry_backoff(mut self, base: Duration, max: Duration) -> Self {
        self.retry_base_backoff = base;
        self.retry_max_backoff = max.max(base);
        self
    }

    /// Override `.omh` directory (useful in tests).
    #[must_use]
    pub fn with_omh_dir(mut self, omh_dir: PathBuf) -> Self {
        self.omh_dir = omh_dir;
        self
    }

    /// Return the number of failed intent keys currently queued for retry.
    #[must_use]
    pub fn pending_retry_count(&self) -> usize {
        self.retry_queue
            .lock()
            .expect("retry_queue mutex poisoned")
            .len()
    }

    fn schedule_retry(&self, key: &str) {
        let mut queue = self.retry_queue.lock().expect("retry_queue mutex poisoned");
        let attempts = queue.get(key).map_or(1, |e| e.attempts.saturating_add(1));
        let factor = 1u32
            .checked_shl(attempts.saturating_sub(1).min(16))
            .unwrap_or(u32::MAX);
        let delay = self
            .retry_base_backoff
            .saturating_mul(factor)
            .min(self.retry_max_backoff);
        let next_at = Instant::now() + delay;
        queue.insert(key.to_owned(), RetryEntry { attempts, next_at });
        tracing::warn!(
            project = %self.project.code,
            key = %key,
            attempts,
            retry_in_ms = delay.as_millis(),
            "scheduled failed intent for retry"
        );
    }

    fn clear_retry(&self, key: &str) {
        self.retry_queue
            .lock()
            .expect("retry_queue mutex poisoned")
            .remove(key);
    }

    fn next_retry_at(&self) -> Option<Instant> {
        self.retry_queue
            .lock()
            .expect("retry_queue mutex poisoned")
            .values()
            .map(|e| e.next_at)
            .min()
    }

    /// Drain all failed intents whose backoff timer has elapsed.
    pub async fn process_due_retries(&self) -> usize {
        let now = Instant::now();
        let due_keys: Vec<String> = {
            let queue = self.retry_queue.lock().expect("retry_queue mutex poisoned");
            queue
                .iter()
                .filter(|(_, entry)| entry.next_at <= now)
                .map(|(k, _)| k.clone())
                .collect()
        };

        let mut processed = 0;
        for key in due_keys {
            let result = match key.strip_prefix(LAUNCH_RETRY_PREFIX) {
                Some(run) => self.resume_launching(run).await,
                None => self.process_intent_key(&key).await,
            };
            match result {
                Ok(did_process) => {
                    self.clear_retry(&key);
                    if did_process {
                        processed += 1;
                    }
                }
                Err(err) => {
                    tracing::error!(
                        project = %self.project.code,
                        key = %key,
                        error = %err,
                        "retry failed for intent; rescheduling with backoff"
                    );
                    self.schedule_retry(&key);
                }
            }
        }
        processed
    }

    /// Capture spool's current event cursor for this project's prefix.
    ///
    /// Must be called BEFORE [`reconcile_startup`] so that any intent written between
    /// the startup scan and starting the live event watch is delivered by the watch.
    pub async fn capture_event_cursor(&self) -> Result<u64, IntentError> {
        let watch_prefix = self.watch_prefix();
        let (_events, cursor) = self
            .client
            .events_poll(&watch_prefix, None, Duration::ZERO)
            .await?;
        Ok(cursor)
    }

    fn watch_prefix(&self) -> String {
        if self.project.prefix.is_empty() {
            String::new()
        } else {
            format!("{}/", self.project.prefix)
        }
    }

    /// Startup reconciliation:
    /// 1. Clean up orphan triage/revise leads not recorded in `status.md`, and recover missing
    ///    execution lead addresses.
    /// 2. Re-list `{prefix}/intent/*.md` and process any valid ULID not yet processed.
    /// 3. Resume runs left in `launching` (a queued approval's intent is already processed, so
    ///    nothing else would re-drive it).
    /// 4. Drain any queued approvals.
    pub async fn reconcile_startup(&self) -> Result<(), IntentError> {
        self.recover_leads().await?;
        self.scan_pending_intents().await?;
        self.resume_stranded_launches().await?;
        self.drain_queued_approvals().await?;
        Ok(())
    }

    /// Run the continuous event-driven intent loop until `shutdown` resolves.
    pub async fn run<F>(self, shutdown: F)
    where
        F: std::future::Future<Output = ()>,
    {
        tokio::pin!(shutdown);

        let mut backoff = INITIAL_RETRY_BACKOFF;
        let start_cursor = loop {
            let startup_fut = async {
                let cursor = self.capture_event_cursor().await?;
                self.reconcile_startup().await?;
                Ok::<u64, IntentError>(cursor)
            };

            tokio::select! {
                res = startup_fut => {
                    match res {
                        Ok(cursor) => break cursor,
                        Err(err) => {
                            tracing::error!(
                                project = %self.project.code,
                                error = %err,
                                backoff_ms = backoff.as_millis(),
                                "startup reconciliation failed; retrying"
                            );
                        }
                    }
                }
                () = &mut shutdown => {
                    tracing::info!(
                        project = %self.project.code,
                        "intent loop shutting down during startup"
                    );
                    return;
                }
            }

            tokio::select! {
                () = tokio::time::sleep(backoff) => {
                    backoff = backoff.saturating_mul(2).min(MAX_RETRY_BACKOFF);
                }
                () = &mut shutdown => {
                    tracing::info!(
                        project = %self.project.code,
                        "intent loop shutting down during startup backoff"
                    );
                    return;
                }
            }
        };

        self.watch_from(start_cursor, shutdown).await;
    }

    /// Watch spool events starting from `start_cursor` until `shutdown` resolves.
    pub async fn watch_from<F>(&self, start_cursor: u64, shutdown: F)
    where
        F: std::future::Future<Output = ()>,
    {
        let watch_prefix = self.watch_prefix();
        let intent_prefix = self.project.key("intent/");
        let status_key = self.project.key("status.md");
        let mut cursor = Some(start_cursor);
        let mut reconnect_backoff = INITIAL_RETRY_BACKOFF;
        tokio::pin!(shutdown);

        loop {
            let mut stream = self.client.watch(watch_prefix.clone(), cursor);
            loop {
                let next_retry = self.next_retry_at();
                let retry_sleep = async move {
                    match next_retry {
                        Some(when) => tokio::time::sleep_until(when).await,
                        None => std::future::pending::<()>().await,
                    }
                };

                tokio::select! {
                    ev = stream.next() => {
                        match ev {
                            Ok(event) => {
                                reconnect_backoff = INITIAL_RETRY_BACKOFF;
                                cursor = Some(cursor.map_or(event.seq, |c| c.max(event.seq)));
                                if extract_intent_key(&intent_prefix, &event.key).is_some() {
                                    match self.process_intent_key(&event.key).await {
                                        Ok(_) => self.clear_retry(&event.key),
                                        Err(err) => {
                                            tracing::error!(
                                                project = %self.project.code,
                                                key = %event.key,
                                                error = %err,
                                                "failed to process intent; queuing for retry"
                                            );
                                            self.schedule_retry(&event.key);
                                        }
                                    }
                                } else if event.key == status_key {
                                    if let Err(err) = self.drain_queued_approvals().await {
                                        tracing::error!(
                                            project = %self.project.code,
                                            error = %err,
                                            "failed to drain queued approvals"
                                        );
                                    }
                                    // A disposable lead may have closed, freeing a triage/revise slot
                                    // or unblocking a deferred revise intent.
                                    if let Err(err) = self.scan_pending_intents().await {
                                        tracing::error!(
                                            project = %self.project.code,
                                            error = %err,
                                            "failed to scan pending intents after status update"
                                        );
                                    }
                                }
                            }
                            Err(err) => {
                                if let Some(c) = stream.cursor() {
                                    cursor = Some(cursor.map_or(c, |prev| prev.max(c)));
                                }
                                tracing::error!(
                                    project = %self.project.code,
                                    error = %err,
                                    backoff_ms = reconnect_backoff.as_millis(),
                                    "intent event stream error; reconnecting"
                                );
                                break;
                            }
                        }
                    }
                    () = retry_sleep => {
                        self.process_due_retries().await;
                    }
                    () = &mut shutdown => {
                        tracing::info!(project = %self.project.code, "intent loop shutting down");
                        return;
                    }
                }
            }

            tokio::select! {
                () = tokio::time::sleep(reconnect_backoff) => {
                    reconnect_backoff = reconnect_backoff.saturating_mul(2).min(MAX_RETRY_BACKOFF);
                }
                () = &mut shutdown => {
                    tracing::info!(
                        project = %self.project.code,
                        "intent loop shutting down during reconnect backoff"
                    );
                    return;
                }
            }
        }
    }

    /// Startup orphan cleanup and execution lead recovery.
    ///
    /// Closes any `triage` or `revise` leads for this project that are not recorded
    /// in `status.md`, and recovers missing execution lead addresses for active runs.
    pub async fn recover_leads(&self) -> Result<(), IntentError> {
        let status_key = self.project.key("status.md");
        let doc = self.client.get(&status_key).await?;
        let (status, _) = match load_status(doc.as_ref().map(|d| d.content.as_str())) {
            Ok(parsed) => parsed,
            Err(err) => {
                tracing::error!(
                    project = %self.project.code,
                    key = %status_key,
                    error = %err,
                    "unparsable status.md during startup recovery; skipping orphan cleanup"
                );
                return Ok(());
            }
        };

        let recorded_triage: HashSet<String> = status
            .submissions
            .values()
            .filter(|s| s.state == "drafting")
            .filter_map(|s| s.lead.clone())
            .collect();
        let recorded_revise: HashSet<String> = status
            .runs
            .values()
            .filter_map(|r| r.revise_lead.clone())
            .collect();

        // Close orphan triage leads not recorded in status.md.
        let mut triage_labels = BTreeMap::new();
        triage_labels.insert("bridge".to_owned(), "omh".to_owned());
        triage_labels.insert("project".to_owned(), self.project.code.clone());
        triage_labels.insert("role".to_owned(), "triage".to_owned());
        if let Ok(found) = self.backend.find(&triage_labels).await {
            for addr in found {
                if !recorded_triage.contains(&addr) {
                    tracing::info!(
                        project = %self.project.code,
                        addr = %addr,
                        "closing orphan triage lead not recorded in status.md"
                    );
                    let _ = self.backend.close(&addr).await;
                }
            }
        }

        // Close orphan revise leads not recorded in status.md.
        let mut revise_labels = BTreeMap::new();
        revise_labels.insert("bridge".to_owned(), "omh".to_owned());
        revise_labels.insert("project".to_owned(), self.project.code.clone());
        revise_labels.insert("role".to_owned(), "revise".to_owned());
        if let Ok(found) = self.backend.find(&revise_labels).await {
            for addr in found {
                if !recorded_revise.contains(&addr) {
                    tracing::info!(
                        project = %self.project.code,
                        addr = %addr,
                        "closing orphan revise lead not recorded in status.md"
                    );
                    let _ = self.backend.close(&addr).await;
                }
            }
        }

        // Recover missing execution lead addresses for active runs.
        for (run_id, run_st) in &status.runs {
            if run_st.lead.is_none() && is_active_execution_state(&run_st.state) {
                let mut labels = BTreeMap::new();
                labels.insert("bridge".to_owned(), "omh".to_owned());
                labels.insert("project".to_owned(), self.project.code.clone());
                labels.insert("role".to_owned(), "exec".to_owned());
                labels.insert("run".to_owned(), run_id.clone());
                if let Some(addr) = self.find_live_lead(&labels).await {
                    let run_clone = run_id.clone();
                    let addr_clone = addr.clone();
                    if let Err(err) = update_status_md(&self.client, &status_key, move |st| {
                        let r = st.runs.entry(run_clone.clone()).or_default();
                        if r.lead.is_none() {
                            r.lead = Some(addr_clone.clone());
                            true
                        } else {
                            false
                        }
                    })
                    .await
                    {
                        tracing::error!(
                            project = %self.project.code,
                            run = %run_id,
                            error = %err,
                            "failed to record recovered execution lead"
                        );
                    }
                }
            }
        }

        Ok(())
    }

    /// Scan `{prefix}/intent/{ulid}.md` and process any valid ULID not yet processed.
    ///
    /// Non-ULID files under `intent/` (e.g. `README.md`) are ignored without touching `status.md`.
    pub async fn scan_pending_intents(&self) -> Result<usize, IntentError> {
        let intent_prefix = self.project.key("intent/");
        let entries = self.client.list(&intent_prefix).await?;

        let mut intent_keys: Vec<(String, String)> = entries
            .into_iter()
            .filter_map(|e| {
                let ulid = extract_intent_key(&intent_prefix, &e.key)?;
                Some((ulid, e.key))
            })
            .collect();
        intent_keys.sort();

        let mut processed = 0;
        for (_, key) in intent_keys {
            match self.process_intent_key(&key).await {
                Ok(true) => {
                    self.clear_retry(&key);
                    processed += 1;
                }
                Ok(false) => {
                    self.clear_retry(&key);
                }
                Err(err) => {
                    tracing::error!(
                        project = %self.project.code,
                        key = %key,
                        error = %err,
                        "failed to process pending intent; queuing for retry and continuing scan"
                    );
                    self.schedule_retry(&key);
                }
            }
        }
        Ok(processed)
    }

    /// Process a single intent key idempotently.
    ///
    /// Returns `Ok(true)` if newly processed, `Ok(false)` if not a valid ULID intent key,
    /// already processed, missing, or deferred (e.g. `max_triage_parallel` cap reached or
    /// revise lead already running for that run).
    pub async fn process_intent_key(&self, key: &str) -> Result<bool, IntentError> {
        let intent_prefix = self.project.key("intent/");
        let Some(ulid) = extract_intent_key(&intent_prefix, key) else {
            return Ok(false);
        };

        let status_key = self.project.key("status.md");
        let status_doc = self.client.get(&status_key).await?;
        let (current_status, _) = load_status(status_doc.as_ref().map(|d| d.content.as_str()))?;

        if is_intent_processed(&current_status, &ulid) {
            return Ok(false);
        }

        let Some(intent_doc) = self.client.get(key).await? else {
            return Ok(false);
        };

        match parse_intent(&intent_doc.content, &self.project.prefix) {
            Ok(validated) => match validated {
                ValidatedIntent::Triage { requests } => {
                    // handle_triage records processed_intents atomically BEFORE backend.send (T14).
                    return self.handle_triage(&ulid, &requests).await;
                }
                ValidatedIntent::Revise { run, feedback } => {
                    // handle_revise records processed_intents atomically BEFORE backend.send (T14).
                    return self.handle_revise(&ulid, &run, &feedback).await;
                }
                ValidatedIntent::Approve { run, digest } => {
                    self.handle_approve(&run, &digest).await?;
                }
                ValidatedIntent::Cancel { run } => {
                    self.handle_cancel(&run).await?;
                }
            },
            Err(reason) => {
                self.log_with_warn(&format!("rejected intent {ulid}: {reason}"))
                    .await;
            }
        }

        self.record_processed_intent(&ulid).await?;
        Ok(true)
    }

    async fn handle_triage(&self, ulid: &str, requests: &[String]) -> Result<bool, IntentError> {
        let status_key = self.project.key("status.md");
        let status_doc = self.client.get(&status_key).await?;
        let (status, _) = load_status(status_doc.as_ref().map(|d| d.content.as_str()))?;

        if active_disposable_leads_count(&status) >= self.max_triage_parallel {
            tracing::debug!(
                project = %self.project.code,
                ulid,
                max_triage_parallel = self.max_triage_parallel,
                "deferring triage intent: max_triage_parallel cap reached"
            );
            return Ok(false);
        }

        // Filter eligible requests: absent from status.requests or state == "unplanned".
        let mut eligible = Vec::new();
        let mut skipped = Vec::new();
        for req_id in requests {
            let is_eligible = match status.requests.get(req_id) {
                None => true,
                Some(r) => r.state == "unplanned",
            };
            if is_eligible {
                eligible.push(req_id.clone());
            } else {
                let cur_state = status
                    .requests
                    .get(req_id)
                    .map_or("unknown", |r| r.state.as_str());
                skipped.push(format!("{req_id} ({cur_state})"));
            }
        }

        if !skipped.is_empty() {
            self.log_with_warn(&format!(
                "triage {ulid}: skipped non-unplanned request(s): {}",
                skipped.join(", ")
            ))
            .await;
        }

        if eligible.is_empty() {
            let reason = "no eligible unplanned requests".to_owned();
            self.record_failed_submission(ulid, &[], &reason, true)
                .await?;
            self.log_with_warn(&format!("triage {ulid} failed: {reason}"))
                .await;
            return Ok(true);
        }

        let mut labels = BTreeMap::new();
        labels.insert("bridge".to_owned(), "omh".to_owned());
        labels.insert("project".to_owned(), self.project.code.clone());
        labels.insert("role".to_owned(), "triage".to_owned());
        labels.insert("submission".to_owned(), ulid.to_owned());

        // 1. Find before starting (T14).
        let addr = match self.find_live_lead(&labels).await {
            Some(existing) => existing,
            None => {
                let env = BTreeMap::new();
                match self
                    .backend
                    .start_lead(&format!("triage-{ulid}"), &self.project.repo, &env, &labels)
                    .await
                {
                    Ok(addr) => addr,
                    Err(err) => {
                        let reason = format!("failed to start triage lead: {err}");
                        self.record_failed_submission(ulid, &eligible, &reason, true)
                            .await?;
                        self.log_with_warn(&format!("triage {ulid} failed: {reason}"))
                            .await;
                        return Ok(true);
                    }
                }
            }
        };

        // Wait for lead readiness (60s default).
        if let Err(err) = self.backend.wait_ready(&addr, self.ready_timeout).await {
            let _ = self.backend.close(&addr).await;
            let reason = format!("triage lead not ready: {err}");
            self.record_failed_submission(ulid, &eligible, &reason, true)
                .await?;
            self.log_with_warn(&format!("triage {ulid} failed: {reason}"))
                .await;
            return Ok(true);
        }

        // 2. Record dispatch + processed_intents in ONE CAS BEFORE backend.send (T14).
        let present_ulids = self.list_present_intent_ulids().await?;
        let ulid_owned = ulid.to_owned();
        let addr_clone = addr.clone();
        let eligible_clone = eligible.clone();
        let now = Utc::now().to_rfc3339();

        let cas_res = update_status_md(&self.client, &status_key, move |st| {
            if is_intent_processed(st, &ulid_owned) {
                return false;
            }
            // Eligibility was read before the lead started (up to the ready timeout ago):
            // re-check it here so a request that meanwhile went `in_draft` or was marked
            // `deferred`/`rejected` is not overwritten with `submitted`.
            let still_eligible: Vec<String> = eligible_clone
                .iter()
                .filter(|id| st.requests.get(*id).is_none_or(|r| r.state == "unplanned"))
                .cloned()
                .collect();
            st.submissions.insert(
                ulid_owned.clone(),
                SubmissionStatus {
                    state: "drafting".to_owned(),
                    lead: Some(addr_clone.clone()),
                    requests: still_eligible.clone(),
                    uncovered: Vec::new(),
                    reason: None,
                    started_at: now.clone(),
                    updated_at: now.clone(),
                },
            );
            for req_id in &still_eligible {
                st.requests.insert(
                    req_id.clone(),
                    RequestStatus {
                        state: "submitted".to_owned(),
                        submission: Some(ulid_owned.clone()),
                        run: None,
                        reason: None,
                        updated_at: now.clone(),
                    },
                );
            }
            st.processed_intents.insert(ulid_owned.clone());
            let min_unprocessed = present_ulids
                .iter()
                .find(|u| !is_intent_processed(st, u))
                .map(String::as_str);
            prune_processed_intents(st, min_unprocessed);
            true
        })
        .await?;

        if cas_res.is_none() {
            // Already recorded by a previous attempt; never resend prompt.
            return Ok(true);
        }

        // 3. Send prompt once.
        let prompt = triage_prompt(&self.project.prefix, &eligible);
        if let Err(err) = self.backend.send(&addr, &prompt).await {
            let _ = self.backend.close(&addr).await;
            let reason = format!("failed to send triage prompt: {err}");
            self.record_failed_submission(ulid, &eligible, &reason, false)
                .await?;
            self.log_with_warn(&format!("triage {ulid} failed: {reason}"))
                .await;
            return Ok(true);
        }

        self.log_with_warn(&format!(
            "triage started on {addr} for {} request(s) (submission={ulid})",
            eligible.len()
        ))
        .await;
        Ok(true)
    }

    async fn record_failed_submission(
        &self,
        ulid: &str,
        requests: &[String],
        reason: &str,
        mark_processed: bool,
    ) -> Result<(), IntentError> {
        let status_key = self.project.key("status.md");
        let present_ulids = if mark_processed {
            self.list_present_intent_ulids().await?
        } else {
            BTreeSet::new()
        };
        let ulid_owned = ulid.to_owned();
        let reqs_owned = requests.to_vec();
        let reason_owned = reason.to_owned();
        let now = Utc::now().to_rfc3339();

        update_status_md(&self.client, &status_key, move |st| {
            let started_at = st
                .submissions
                .get(&ulid_owned)
                .map_or_else(|| now.clone(), |s| s.started_at.clone());
            st.submissions.insert(
                ulid_owned.clone(),
                SubmissionStatus {
                    state: "failed".to_owned(),
                    lead: None,
                    requests: reqs_owned.clone(),
                    uncovered: Vec::new(),
                    reason: Some(reason_owned.clone()),
                    started_at,
                    updated_at: now.clone(),
                },
            );
            for req in st.requests.values_mut() {
                if req.state == "submitted"
                    && req.submission.as_deref() == Some(ulid_owned.as_str())
                {
                    req.state = "unplanned".to_owned();
                    req.submission = None;
                    req.reason = Some(reason_owned.clone());
                    req.updated_at = now.clone();
                }
            }
            if mark_processed {
                st.processed_intents.insert(ulid_owned.clone());
                let min_unprocessed = present_ulids
                    .iter()
                    .find(|u| !is_intent_processed(st, u))
                    .map(String::as_str);
                prune_processed_intents(st, min_unprocessed);
            }
            true
        })
        .await?;
        Ok(())
    }

    async fn handle_revise(
        &self,
        ulid: &str,
        run: &str,
        feedback_key: &str,
    ) -> Result<bool, IntentError> {
        let status_key = self.project.key("status.md");
        let status_doc = self.client.get(&status_key).await?;
        let (status, _) = load_status(status_doc.as_ref().map(|d| d.content.as_str()))?;

        let Some(run_st) = status.runs.get(run) else {
            self.log_with_warn(&format!("rejected revise {ulid} for {run}: unknown run"))
                .await;
            self.record_processed_intent(ulid).await?;
            return Ok(true);
        };

        if run_st.state == "revising" || run_st.revise_lead.is_some() {
            tracing::info!(
                project = %self.project.code,
                ulid,
                run,
                "deferring revise intent: run already has an active revise lead"
            );
            return Ok(false);
        }

        if !matches!(run_st.state.as_str(), "draft" | "approval_rejected") {
            self.log_with_warn(&format!(
                "rejected revise {ulid} for {run}: run is in state '{}'",
                run_st.state
            ))
            .await;
            self.record_processed_intent(ulid).await?;
            return Ok(true);
        }

        if active_disposable_leads_count(&status) >= self.max_triage_parallel {
            tracing::debug!(
                project = %self.project.code,
                ulid,
                run,
                "deferring revise intent: max_triage_parallel cap reached"
            );
            return Ok(false);
        }

        let mut env = BTreeMap::new();
        env.insert("OMH_RUN".to_owned(), run.to_owned());

        let mut labels = BTreeMap::new();
        labels.insert("bridge".to_owned(), "omh".to_owned());
        labels.insert("project".to_owned(), self.project.code.clone());
        labels.insert("role".to_owned(), "revise".to_owned());
        labels.insert("run".to_owned(), run.to_owned());
        labels.insert("intent".to_owned(), ulid.to_owned());

        // 1. Find before starting (T14).
        let addr = match self.find_live_lead(&labels).await {
            Some(existing) => existing,
            None => match self
                .backend
                .start_lead(&format!("revise-{run}"), &self.project.repo, &env, &labels)
                .await
            {
                Ok(addr) => addr,
                Err(err) => {
                    self.log_with_warn(&format!(
                        "revise {ulid} for {run} failed to start lead: {err}"
                    ))
                    .await;
                    self.record_processed_intent(ulid).await?;
                    return Ok(true);
                }
            },
        };

        if let Err(err) = self.backend.wait_ready(&addr, self.ready_timeout).await {
            let _ = self.backend.close(&addr).await;
            self.log_with_warn(&format!("revise {ulid} for {run} lead not ready: {err}"))
                .await;
            self.record_processed_intent(ulid).await?;
            return Ok(true);
        }

        // 2. Record dispatch + processed_intents in ONE CAS BEFORE backend.send (T14).
        let present_ulids = self.list_present_intent_ulids().await?;
        let ulid_owned = ulid.to_owned();
        let run_owned = run.to_owned();
        let addr_clone = addr.clone();
        let now = Utc::now().to_rfc3339();

        let cas_res = update_status_md(&self.client, &status_key, move |st| {
            if is_intent_processed(st, &ulid_owned) {
                return false;
            }
            let Some(r) = st.runs.get_mut(&run_owned) else {
                return false;
            };
            if !matches!(r.state.as_str(), "draft" | "approval_rejected") || r.revise_lead.is_some()
            {
                return false;
            }
            r.state = "revising".to_owned();
            r.revise_lead = Some(addr_clone.clone());
            r.at = Some(now.clone());
            st.processed_intents.insert(ulid_owned.clone());
            let min_unprocessed = present_ulids
                .iter()
                .find(|u| !is_intent_processed(st, u))
                .map(String::as_str);
            prune_processed_intents(st, min_unprocessed);
            true
        })
        .await?;

        if cas_res.is_none() {
            // Either already processed or run state changed concurrently.
            let _ = self.backend.close(&addr).await;
            return Ok(true);
        }

        // 3. Send prompt once.
        let prompt = revise_prompt(feedback_key, run);
        if let Err(err) = self.backend.send(&addr, &prompt).await {
            let _ = self.backend.close(&addr).await;
            let run_owned = run.to_owned();
            let addr_clone = addr.clone();
            let now = Utc::now().to_rfc3339();
            update_status_md(&self.client, &status_key, move |st| {
                if let Some(r) = st.runs.get_mut(&run_owned)
                    && r.revise_lead.as_deref() == Some(addr_clone.as_str())
                {
                    r.revise_lead = None;
                    if r.state == "revising" {
                        r.state = "draft".to_owned();
                    }
                    r.at = Some(now.clone());
                    return true;
                }
                false
            })
            .await?;
            self.log_with_warn(&format!(
                "revise {ulid} for {run} failed to send prompt: {err}"
            ))
            .await;
            return Ok(true);
        }

        self.log_with_warn(&format!(
            "revise started on {addr} for run {run} ({feedback_key})"
        ))
        .await;
        Ok(true)
    }

    async fn handle_approve(&self, run: &str, digest: &str) -> Result<(), IntentError> {
        let status_key = self.project.key("status.md");
        let status_doc = self.client.get(&status_key).await?;
        let (current_status, _) = load_status(status_doc.as_ref().map(|d| d.content.as_str()))?;

        // Step 1: Validate existing run state.
        if let Some(run_st) = current_status.runs.get(run) {
            if matches!(
                run_st.state.as_str(),
                "approved" | "running" | "alert" | "finished" | "closed" | "cancelled" | "gone"
            ) {
                self.log_with_warn(&format!(
                    "rejected approve for {run}: run is in state '{}'",
                    run_st.state
                ))
                .await;
                return Ok(());
            }

            // Step 2: Guardrail against live revise lead (OMH_RUN=<run> would claim drop file).
            if let Some(ref revise_addr) = run_st.revise_lead {
                if matches!(
                    self.backend.status(revise_addr).await?,
                    LeadStatus::Alive(_)
                ) {
                    self.log_with_warn(&format!(
                        "rejected approve for {run}: revise lead {revise_addr} is still alive"
                    ))
                    .await;
                    return Ok(());
                }
                // Revise lead is already gone; clear stale reference before proceeding.
                let run_owned = run.to_owned();
                let addr_clone = revise_addr.clone();
                update_status_md(&self.client, &status_key, move |st| {
                    if let Some(r) = st.runs.get_mut(&run_owned)
                        && r.revise_lead.as_deref() == Some(addr_clone.as_str())
                    {
                        r.revise_lead = None;
                        if r.state == "revising" {
                            r.state = "draft".to_owned();
                        }
                        return true;
                    }
                    false
                })
                .await?;
            }

            // Resume `launching` state.
            if run_st.state == "launching" {
                if let Some(ref started_digest) = run_st.approved_digest
                    && started_digest != digest
                {
                    self.log_with_warn(&format!(
                        "rejected approve for {run}: launching run has digest {started_digest}, not {digest}"
                    ))
                    .await;
                    return Ok(());
                }

                if let Some(ref existing_addr) = run_st.lead
                    && matches!(
                        self.backend.status(existing_addr).await?,
                        LeadStatus::Alive(_)
                    )
                {
                    let wt_path = match run_st.worktree.as_deref() {
                        Some(wt) => PathBuf::from(wt),
                        None => {
                            ensure_worktree(&self.project.repo, &self.project.worktree_root, run)?
                        }
                    };
                    return self
                        .finish_launching_run(run, digest, existing_addr, &wt_path)
                        .await;
                }

                // Replay from launching without a recorded live lead: allow either matching
                // draft.md or already-claimed plan.approved.
                if !unapproved_draft_matches(&self.omh_dir, run, digest)
                    && !plan_approved_matches(&self.omh_dir, run, digest)
                {
                    self.log_with_warn(&format!(
                        "rejected approve for {run}: draft.md missing or digest mismatch (intent={digest})"
                    ))
                    .await;
                    return Ok(());
                }
                return self.launch_approved_run(run, digest).await;
            }
        }

        // Verify unapproved draft.md exists and its recomputed digest matches.
        if !unapproved_draft_matches(&self.omh_dir, run, digest) {
            self.log_with_warn(&format!(
                "rejected approve for {run}: unapproved draft.md missing or digest mismatch (intent={digest})"
            ))
            .await;
            return Ok(());
        }

        // Step 3: Queue if max_parallel reached or owns overlap.
        let draft_path = self.omh_dir.join("runs").join(run).join("draft.md");
        let candidate_owns = fs::read_to_string(&draft_path)
            .map(|raw| parse_owns(&raw))
            .unwrap_or_default();

        if self.should_queue_run(run, &candidate_owns).await? {
            let run_owned = run.to_owned();
            let digest_owned = digest.to_owned();
            let now = Utc::now().to_rfc3339();
            update_status_md(&self.client, &status_key, move |st| {
                let r = st.runs.entry(run_owned.clone()).or_default();
                r.state = "queued".to_owned();
                r.approved_digest = Some(digest_owned.clone());
                r.at = Some(now.clone());
                true
            })
            .await?;
            self.log_with_warn(&format!(
                "queued approval for run {run} (max_parallel or owns overlap)"
            ))
            .await;
            return Ok(());
        }

        // Step 4..7: Launch execution lead, wait, drop approval, record approved.
        self.launch_approved_run(run, digest).await
    }

    async fn launch_approved_run(&self, run: &str, digest: &str) -> Result<(), IntentError> {
        let wt_path = ensure_worktree(&self.project.repo, &self.project.worktree_root, run)?;
        let wt_str = wt_path.to_string_lossy().into_owned();

        let status_key = self.project.key("status.md");
        let run_owned = run.to_owned();
        let wt_clone = wt_str.clone();
        let digest_owned = digest.to_owned();
        let now = Utc::now().to_rfc3339();

        update_status_md(&self.client, &status_key, move |st| {
            let r = st.runs.entry(run_owned.clone()).or_default();
            r.state = "launching".to_owned();
            r.worktree = Some(wt_clone.clone());
            r.approved_digest = Some(digest_owned.clone());
            r.at = Some(now.clone());
            true
        })
        .await?;

        let mut env = BTreeMap::new();
        env.insert("OMH_RUN".to_owned(), run.to_owned());

        let mut labels = BTreeMap::new();
        labels.insert("bridge".to_owned(), "omh".to_owned());
        labels.insert("project".to_owned(), self.project.code.clone());
        labels.insert("role".to_owned(), "exec".to_owned());
        labels.insert("run".to_owned(), run.to_owned());

        let addr = match self.find_live_lead(&labels).await {
            Some(existing) => existing,
            None => {
                self.backend
                    .start_lead(run, &wt_path, &env, &labels)
                    .await?
            }
        };

        let run_owned = run.to_owned();
        let addr_clone = addr.clone();
        update_status_md(&self.client, &status_key, move |st| {
            let r = st.runs.entry(run_owned.clone()).or_default();
            if r.lead.as_deref() == Some(addr_clone.as_str()) {
                return false;
            }
            r.lead = Some(addr_clone.clone());
            true
        })
        .await?;

        self.finish_launching_run(run, digest, &addr, &wt_path)
            .await
    }

    async fn finish_launching_run(
        &self,
        run: &str,
        digest: &str,
        addr: &str,
        wt_path: &Path,
    ) -> Result<(), IntentError> {
        // Step 5: Wait for lead readiness and lead.json naming its address & canonical worktree root.
        self.backend.wait_ready(addr, self.ready_timeout).await?;
        wait_for_lead_json(&self.omh_dir, run, addr, wt_path, self.lead_json_timeout).await?;

        // Step 6: Re-verify revise_lead is null and draft.md still matches (or plan.approved replay).
        let status_key = self.project.key("status.md");
        let status_doc = self.client.get(&status_key).await?;
        let (st, _) = load_status(status_doc.as_ref().map(|d| d.content.as_str()))?;
        let revise_alive = st
            .runs
            .get(run)
            .and_then(|r| r.revise_lead.as_ref())
            .is_some();

        let draft_path = self.omh_dir.join("runs").join(run).join("draft.md");
        let draft_ok = unapproved_draft_matches(&self.omh_dir, run, digest);
        let already_approved_replay =
            !draft_path.exists() && plan_approved_matches(&self.omh_dir, run, digest);

        if revise_alive || (!draft_ok && !already_approved_replay) {
            let _ = self.backend.close(addr).await;
            let run_owned = run.to_owned();
            let now = Utc::now().to_rfc3339();
            update_status_md(&self.client, &status_key, move |st| {
                let r = st.runs.entry(run_owned.clone()).or_default();
                if r.revise_lead.is_none() {
                    r.state = "draft".to_owned();
                } else {
                    r.state = "revising".to_owned();
                }
                r.lead = None;
                r.approved_digest = None;
                r.at = Some(now.clone());
                true
            })
            .await?;

            let reason = if revise_alive {
                format!("revise lead active for {run}; aborted approval drop and closed {addr}")
            } else {
                format!(
                    "approval_rejected: draft.md missing or digest changed from {digest} for {run}; closed {addr}"
                )
            };
            self.log_with_warn(&reason).await;
            return Ok(());
        }

        if draft_ok {
            write_approval_file(&self.omh_dir, run, digest)?;
        }

        // Step 7: Record approval.
        let run_owned = run.to_owned();
        let addr_clone = addr.to_owned();
        let wt_str = wt_path.to_string_lossy().into_owned();
        let digest_owned = digest.to_owned();
        let now = Utc::now().to_rfc3339();
        update_status_md(&self.client, &status_key, move |st| {
            let r = st.runs.entry(run_owned.clone()).or_default();
            r.state = "approved".to_owned();
            r.lead = Some(addr_clone.clone());
            r.worktree = Some(wt_str.clone());
            r.approved_digest = Some(digest_owned.clone());
            r.at = Some(now.clone());
            true
        })
        .await?;

        self.log_with_warn(&format!("approved run {run} on {addr} (digest={digest})"))
            .await;
        Ok(())
    }

    async fn handle_cancel(&self, run: &str) -> Result<(), IntentError> {
        let status_key = self.project.key("status.md");
        let status_doc = self.client.get(&status_key).await?;
        let (status, _) = load_status(status_doc.as_ref().map(|d| d.content.as_str()))?;

        let Some(run_st) = status.runs.get(run) else {
            self.log_with_warn(&format!("rejected cancel for {run}: unknown run"))
                .await;
            return Ok(());
        };

        let plan_exists = self.omh_dir.join("runs").join(run).join("plan.md").exists();
        let cancellable = matches!(
            run_st.state.as_str(),
            "draft" | "revising" | "approval_rejected"
        ) || (run_st.state == "queued" && !plan_exists);

        if !cancellable {
            self.log_with_warn(&format!(
                "rejected cancel for {run}: run is in state '{}' (approved runs are closed in the CLI)",
                run_st.state
            ))
            .await;
            return Ok(());
        }

        if let Some(ref revise_addr) = run_st.revise_lead {
            let _ = self.backend.close(revise_addr).await;
        }

        let run_owned = run.to_owned();
        let now = Utc::now().to_rfc3339();
        update_status_md(&self.client, &status_key, move |st| {
            if let Some(r) = st.runs.get_mut(&run_owned) {
                r.state = "cancelled".to_owned();
                r.revise_lead = None;
                r.approved_digest = None;
                r.at = Some(now.clone());
            }
            for req in st.requests.values_mut() {
                if req.state == "in_draft" && req.run.as_deref() == Some(run_owned.as_str()) {
                    req.state = "unplanned".to_owned();
                    req.run = None;
                    req.submission = None;
                    req.reason = Some("draft cancelled".to_owned());
                    req.updated_at = now.clone();
                }
            }
            true
        })
        .await?;

        self.log_with_warn(&format!("cancelled unapproved draft {run}"))
            .await;
        self.drain_queued_approvals().await?;
        Ok(())
    }

    async fn should_queue_run(
        &self,
        candidate_run: &str,
        candidate_owns: &BTreeSet<String>,
    ) -> Result<bool, IntentError> {
        let status_key = self.project.key("status.md");
        let Some(doc) = self.client.get(&status_key).await? else {
            return Ok(false);
        };
        let (st, _) = match load_status(Some(&doc.content)) {
            Ok(parsed) => parsed,
            Err(err) => {
                tracing::error!(
                    project = %self.project.code,
                    key = %status_key,
                    error = %err,
                    "unparsable status.md while checking queue constraints"
                );
                return Ok(false);
            }
        };

        let active_runs: Vec<String> = st
            .runs
            .into_iter()
            .filter(|(run_id, run_st)| {
                run_id != candidate_run && is_active_execution_state(&run_st.state)
            })
            .map(|(run_id, _)| run_id)
            .collect();

        if active_runs.len() >= self.max_parallel {
            return Ok(true);
        }

        if !candidate_owns.is_empty() {
            for r in active_runs {
                let dk = self.project.key(&format!("drafts/{r}.md"));
                if let Some(doc) = self.client.get(&dk).await? {
                    let other_owns = parse_owns(&doc.content);
                    if owns_overlap(candidate_owns, &other_owns) {
                        return Ok(true);
                    }
                }
            }
        }

        Ok(false)
    }

    /// Launch any queued runs whose `max_parallel` and `owns` constraints are now satisfied.
    ///
    /// T15 fix: re-checks `.omh/runs/<run>/draft.md` against `approved_digest` BEFORE
    /// launching; if missing or changed, returns the run to `draft` with `approved_digest`
    /// cleared and logs `approval_rejected` without starting any lead.
    pub async fn drain_queued_approvals(&self) -> Result<(), IntentError> {
        let status_key = self.project.key("status.md");
        let Some(doc) = self.client.get(&status_key).await? else {
            return Ok(());
        };
        let (st, _) = match load_status(Some(&doc.content)) {
            Ok(parsed) => parsed,
            Err(err) => {
                tracing::error!(
                    project = %self.project.code,
                    key = %status_key,
                    error = %err,
                    "unparsable status.md while draining queue; skipping"
                );
                return Ok(());
            }
        };

        let queued: Vec<(String, String, Option<String>)> = st
            .runs
            .into_iter()
            .filter_map(|(run_id, run_st)| {
                if run_st.state == "queued" {
                    run_st
                        .approved_digest
                        .map(|digest| (run_id, digest, run_st.revise_lead))
                } else {
                    None
                }
            })
            .collect();

        for (run, digest, revise_lead) in queued {
            if revise_lead.is_some() {
                continue;
            }

            if !unapproved_draft_matches(&self.omh_dir, &run, &digest) {
                let run_owned = run.clone();
                let now = Utc::now().to_rfc3339();
                update_status_md(&self.client, &status_key, move |st| {
                    if let Some(r) = st.runs.get_mut(&run_owned)
                        && r.state == "queued"
                    {
                        r.state = "draft".to_owned();
                        r.approved_digest = None;
                        r.at = Some(now.clone());
                        return true;
                    }
                    false
                })
                .await?;
                self.log_with_warn(&format!(
                    "approval_rejected: queued run {run} draft missing or digest changed from {digest}; returned to draft"
                ))
                .await;
                continue;
            }

            let draft_path = self.omh_dir.join("runs").join(&run).join("draft.md");
            let owns = fs::read_to_string(&draft_path)
                .map(|raw| parse_owns(&raw))
                .unwrap_or_default();

            match self.should_queue_run(&run, &owns).await {
                Ok(false) => {
                    if let Err(err) = self.launch_approved_run(&run, &digest).await {
                        tracing::error!(
                            project = %self.project.code,
                            run = %run,
                            error = %err,
                            "failed to launch queued run; retrying with backoff"
                        );
                        // The approve intent is already processed: retry the launch itself.
                        self.schedule_retry(&format!("{LAUNCH_RETRY_PREFIX}{run}"));
                    }
                }
                Ok(true) => {}
                Err(err) => {
                    tracing::error!(
                        project = %self.project.code,
                        run = %run,
                        error = %err,
                        "failed to evaluate queue constraints; continuing"
                    );
                }
            }
        }
        Ok(())
    }

    /// Re-drive every run left in `launching` (startup). Failures are retried with backoff.
    async fn resume_stranded_launches(&self) -> Result<(), IntentError> {
        let status_key = self.project.key("status.md");
        let Some(doc) = self.client.get(&status_key).await? else {
            return Ok(());
        };
        let Ok((st, _)) = load_status(Some(&doc.content)) else {
            return Ok(());
        };
        for (run, run_st) in st.runs {
            if run_st.state != "launching" {
                continue;
            }
            if let Err(err) = self.resume_launching(&run).await {
                tracing::error!(
                    project = %self.project.code,
                    run = %run,
                    error = %err,
                    "failed to resume launching run; retrying with backoff"
                );
                self.schedule_retry(&format!("{LAUNCH_RETRY_PREFIX}{run}"));
            }
        }
        Ok(())
    }

    /// Resume one run still in `launching` with its recorded `approved_digest`; a run that has
    /// left `launching` meanwhile needs nothing. Returns `Ok(true)` when it acted.
    async fn resume_launching(&self, run: &str) -> Result<bool, IntentError> {
        let status_key = self.project.key("status.md");
        let status_doc = self.client.get(&status_key).await?;
        let (st, _) = load_status(status_doc.as_ref().map(|d| d.content.as_str()))?;
        let Some(run_st) = st.runs.get(run) else {
            return Ok(false);
        };
        let (true, Some(digest)) = (run_st.state == "launching", run_st.approved_digest.clone())
        else {
            return Ok(false);
        };
        self.handle_approve(run, &digest).await?;
        Ok(true)
    }

    async fn find_live_lead(&self, labels: &BTreeMap<String, String>) -> Option<String> {
        let found = self.backend.find(labels).await.ok()?;
        for addr in found {
            if matches!(self.backend.status(&addr).await, Ok(LeadStatus::Alive(_))) {
                return Some(addr);
            }
        }
        None
    }

    async fn list_present_intent_ulids(&self) -> Result<BTreeSet<String>, IntentError> {
        let intent_prefix = self.project.key("intent/");
        let ulids = self
            .client
            .list(&intent_prefix)
            .await?
            .into_iter()
            .filter_map(|e| extract_intent_key(&intent_prefix, &e.key))
            .collect();
        Ok(ulids)
    }

    async fn record_processed_intent(&self, ulid: &str) -> Result<(), IntentError> {
        let status_key = self.project.key("status.md");
        let present_ulids = self.list_present_intent_ulids().await?;

        let ulid_owned = ulid.to_owned();
        update_status_md(&self.client, &status_key, move |st| {
            if is_intent_processed(st, &ulid_owned) {
                return false;
            }
            st.processed_intents.insert(ulid_owned.clone());
            let min_unprocessed = present_ulids
                .iter()
                .find(|u| !is_intent_processed(st, u))
                .map(String::as_str);
            prune_processed_intents(st, min_unprocessed);
            true
        })
        .await?;
        Ok(())
    }

    /// Append a line to `{prefix}/log/`, returning any spool error (T18).
    pub async fn append_log(&self, msg: &str) -> Result<(), spool_client::Error> {
        let log_prefix = self.project.key("log");
        let line = format!("[{}] {msg}\n", Utc::now().to_rfc3339());
        self.client.append_log(&log_prefix, &line).await?;
        Ok(())
    }

    async fn log_with_warn(&self, msg: &str) {
        if let Err(err) = self.append_log(msg).await {
            tracing::warn!(
                project = %self.project.code,
                error = %err,
                msg,
                "failed to append project log"
            );
        }
    }
}

fn active_disposable_leads_count(st: &ProjectStatus) -> usize {
    let triage = st
        .submissions
        .values()
        .filter(|s| s.state == "drafting" && s.lead.is_some())
        .count();
    let revise = st.runs.values().filter(|r| r.revise_lead.is_some()).count();
    triage + revise
}

fn is_intent_processed(st: &ProjectStatus, ulid: &str) -> bool {
    st.processed_intents.contains(ulid)
        || st
            .intent_cursor
            .as_deref()
            .is_some_and(|watermark| ulid <= watermark)
}

/// Bound `processed_intents` by pruning a contiguous oldest prefix whose ULID
/// timestamp is more than 7 days behind the newest processed ULID (or when the
/// set exceeds `MAX_PROCESSED_INTENTS`), folding the highest pruned ULID into
/// `intent_cursor` — but never advancing the watermark at or past
/// `min_unprocessed`, so pending older intents are never skipped.
fn prune_processed_intents(st: &mut ProjectStatus, min_unprocessed: Option<&str>) {
    let newest_ts = st
        .processed_intents
        .iter()
        .next_back()
        .and_then(|u| ulid_timestamp_ms(u));
    let cutoff_ts = newest_ts.map(|ts| ts.saturating_sub(PROCESSED_INTENT_RETENTION_MS));

    let mut to_prune = Vec::new();
    let total = st.processed_intents.len();
    for (idx, id) in st.processed_intents.iter().enumerate() {
        if min_unprocessed.is_some_and(|pending| id.as_str() >= pending) {
            break;
        }
        let over_cap = total.saturating_sub(idx) > MAX_PROCESSED_INTENTS;
        let expired = cutoff_ts.is_some_and(|cut| ulid_timestamp_ms(id).is_some_and(|t| t < cut));
        if over_cap || expired {
            to_prune.push(id.clone());
        } else {
            break;
        }
    }

    if let Some(last_pruned) = to_prune.last().cloned() {
        for id in &to_prune {
            st.processed_intents.remove(id);
        }
        let advance = st
            .intent_cursor
            .as_deref()
            .is_none_or(|prev| last_pruned.as_str() > prev);
        if advance {
            st.intent_cursor = Some(last_pruned);
        }
    }
}

fn is_active_execution_state(state: &str) -> bool {
    matches!(state, "launching" | "approved" | "running" | "alert")
}

fn unapproved_draft_matches(omh_dir: &Path, run: &str, expected_digest: &str) -> bool {
    let draft_path = omh_dir.join("runs").join(run).join("draft.md");
    let Ok(raw) = fs::read_to_string(&draft_path) else {
        return false;
    };
    draft_digest(&raw) == expected_digest
}

fn plan_approved_matches(omh_dir: &Path, run: &str, expected_digest: &str) -> bool {
    let path = omh_dir.join("runs").join(run).join("plan.approved");
    let Ok(raw) = fs::read_to_string(&path) else {
        return false;
    };
    raw.trim() == expected_digest
}

/// Extract normalized uppercase ULID from `{intent_prefix}{ulid}.md`.
///
/// Only valid 26-character Crockford Base32 ULIDs are accepted; all other filenames
/// (e.g. `README.md`) return `None` and are ignored without touching `status.md`.
fn extract_intent_key(intent_prefix: &str, key: &str) -> Option<String> {
    let rest = key.strip_prefix(intent_prefix)?;
    let raw_ulid = rest.strip_suffix(".md")?;
    if raw_ulid.contains('/') {
        return None;
    }
    normalize_ulid(raw_ulid)
}

#[derive(Debug, serde::Deserialize)]
struct LeadJson {
    pane: Option<String>,
    root: Option<String>,
}

/// Check whether `.omh/runs/<run>/lead.json` parses as JSON with `pane == expected_addr`
/// and canonicalized `root == canonicalize(expected_worktree)`.
pub fn lead_json_matches(
    omh_dir: &Path,
    run: &str,
    expected_addr: &str,
    expected_worktree: &Path,
) -> bool {
    let lead_json_path = omh_dir.join("runs").join(run).join("lead.json");
    let Ok(raw) = fs::read_to_string(&lead_json_path) else {
        return false;
    };
    let Ok(parsed) = serde_json::from_str::<LeadJson>(&raw) else {
        return false;
    };
    if parsed.pane.as_deref() != Some(expected_addr) {
        return false;
    }
    let Some(root_str) = parsed.root else {
        return false;
    };
    let Ok(canon_root) = fs::canonicalize(Path::new(&root_str)) else {
        return false;
    };
    let Ok(canon_wt) = fs::canonicalize(expected_worktree) else {
        return false;
    };
    canon_root == canon_wt
}

async fn wait_for_lead_json(
    omh_dir: &Path,
    run: &str,
    expected_addr: &str,
    expected_worktree: &Path,
    timeout: Duration,
) -> Result<(), IntentError> {
    let lead_json = omh_dir.join("runs").join(run).join("lead.json");
    let deadline = Instant::now() + timeout;

    loop {
        if lead_json_matches(omh_dir, run, expected_addr, expected_worktree) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(IntentError::Backend(BackendError::Timeout(format!(
                "timed out waiting for {} to record pane={expected_addr} root={}",
                lead_json.display(),
                expected_worktree.display()
            ))));
        }
        tokio::time::sleep(LEAD_JSON_POLL).await;
    }
}

fn write_approval_file(omh_dir: &Path, run: &str, digest: &str) -> Result<(), IntentError> {
    let dir = omh_dir.join("approvals");
    fs::create_dir_all(&dir)?;
    let target = dir.join(run);
    let tmp = dir.join(format!(".{run}.tmp"));
    fs::write(&tmp, format!("{digest}\n"))?;
    fs::rename(&tmp, &target)?;
    Ok(())
}
