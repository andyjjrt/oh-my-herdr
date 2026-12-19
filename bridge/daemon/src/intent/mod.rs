//! Intent processing loop: watches `{project}/batches/` for `intent/{ulid}.md`,
//! validates against the whitelist, dispatches to leads via fixed templates,
//! manages worktree creation, queuing, approvals, cancellations, and startup recovery.

pub mod parse;
pub mod prompts;

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use spool_client::Client;
use thiserror::Error;
use tokio::time::Instant;

use crate::backend::{Backend, BackendError, LeadStatus};
use crate::config::ProjectConfig;
use crate::digest::draft_digest;
use crate::intent::parse::{
    ValidatedIntent, is_valid_id, normalize_ulid, parse_intent, ulid_timestamp_ms,
};
use crate::intent::prompts::{cancel_run_command, revise_prompt, triage_prompt};
use crate::mirror::status::{
    BatchStatus, StatusError, load_status, parse_draft_frontmatter, update_status_md,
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

/// Processes intents and manages lead lifecycles for a single configured project.
pub struct IntentProcessor {
    project: ProjectConfig,
    client: Client,
    backend: Arc<dyn Backend>,
    omh_dir: PathBuf,
    max_parallel: usize,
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
            ready_timeout: DEFAULT_READY_TIMEOUT,
            lead_json_timeout: DEFAULT_LEAD_JSON_TIMEOUT,
            retry_queue: Mutex::new(BTreeMap::new()),
            retry_base_backoff: DEFAULT_INTENT_RETRY_BASE,
            retry_max_backoff: DEFAULT_INTENT_RETRY_MAX,
        }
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
            match self.process_intent_key(&key).await {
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

    /// Override `.omh` directory (useful in tests).
    #[must_use]
    pub fn with_omh_dir(mut self, omh_dir: PathBuf) -> Self {
        self.omh_dir = omh_dir;
        self
    }

    /// Capture spool's current event cursor for this project's `batches/` prefix.
    ///
    /// Must be called BEFORE [`reconcile_startup`] so that any intent written between
    /// the startup scan and starting the live event watch is delivered by the watch.
    pub async fn capture_event_cursor(&self) -> Result<u64, IntentError> {
        let watch_prefix = self.project.key("batches/");
        let (_events, cursor) = self
            .client
            .events_poll(&watch_prefix, None, Duration::ZERO)
            .await?;
        Ok(cursor)
    }

    /// Startup reconciliation:
    /// 1. Re-discover live leads via `backend.find` and reconcile with `status.md`.
    /// 2. Re-list all `batches/*/intent/*.md` and process any valid ULID not yet processed.
    /// 3. Drain any queued approvals and close finished batches' triage leads.
    pub async fn reconcile_startup(&self) -> Result<(), IntentError> {
        self.recover_leads().await?;
        self.scan_pending_intents().await?;
        self.drain_queued_approvals().await?;
        self.maybe_close_finished_triage_leads().await?;
        Ok(())
    }

    /// Run the continuous event-driven intent loop until `shutdown` resolves.
    ///
    /// Captures spool's current event cursor FIRST, then runs startup reconciliation
    /// (retrying with exponential backoff until it succeeds), and finally watches
    /// from that cursor (reconnecting with backoff on any stream error).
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
    ///
    /// Reconnects with exponential backoff on any stream error; never exits except on shutdown.
    pub async fn watch_from<F>(&self, start_cursor: u64, shutdown: F)
    where
        F: std::future::Future<Output = ()>,
    {
        let watch_prefix = self.project.key("batches/");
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
                                if extract_intent_key(&watch_prefix, &event.key).is_some() {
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
                                } else if event.key.ends_with("/status.md") {
                                    if let Err(err) = self.drain_queued_approvals().await {
                                        tracing::error!(
                                            project = %self.project.code,
                                            error = %err,
                                            "failed to drain queued approvals"
                                        );
                                    }
                                    if let Err(err) = self.maybe_close_finished_triage_leads().await {
                                        tracing::error!(
                                            project = %self.project.code,
                                            error = %err,
                                            "failed to check finished triage leads"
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

    /// Recover live leads from the backend and reconcile into `status.md`.
    pub async fn recover_leads(&self) -> Result<(), IntentError> {
        let batches_prefix = self.project.key("batches/");
        let entries = self.client.list(&batches_prefix).await?;

        for entry in entries {
            let Some(batch) = extract_batch_from_status_key(&batches_prefix, &entry.key) else {
                continue;
            };
            let doc = match self.client.get(&entry.key).await {
                Ok(Some(doc)) => doc,
                Ok(None) => continue,
                Err(err) => {
                    tracing::error!(
                        project = %self.project.code,
                        key = %entry.key,
                        error = %err,
                        "failed to fetch status.md during lead recovery; skipping batch"
                    );
                    continue;
                }
            };
            let (status, _) = match load_status(Some(&doc.content)) {
                Ok(parsed) => parsed,
                Err(err) => {
                    tracing::error!(
                        project = %self.project.code,
                        key = %entry.key,
                        error = %err,
                        "unparsable status.md during lead recovery; skipping batch without overwriting"
                    );
                    continue;
                }
            };

            // Re-find triage lead if missing.
            if status.triage_lead.is_none() {
                let mut labels = BTreeMap::new();
                labels.insert("batch".to_owned(), batch.to_owned());
                labels.insert("role".to_owned(), "triage".to_owned());
                if let Some(addr) = self.find_live_lead(&labels).await {
                    let addr_clone = addr.clone();
                    if let Err(err) = update_status_md(&self.client, &entry.key, move |st| {
                        if st.triage_lead.is_none() {
                            st.triage_lead = Some(addr_clone.clone());
                            true
                        } else {
                            false
                        }
                    })
                    .await
                    {
                        tracing::error!(
                            project = %self.project.code,
                            key = %entry.key,
                            error = %err,
                            "failed to record recovered triage lead"
                        );
                    }
                }
            }

            // Re-find execution leads for any active run lacking a recorded lead address.
            for (run_id, run_st) in &status.runs {
                if run_st.lead.is_none()
                    && !matches!(
                        run_st.state.as_str(),
                        "draft" | "queued" | "finished" | "closed" | "cancelled"
                    )
                {
                    let mut labels = BTreeMap::new();
                    labels.insert("batch".to_owned(), batch.to_owned());
                    labels.insert("run".to_owned(), run_id.clone());
                    if let Some(addr) = self.find_live_lead(&labels).await {
                        let run_clone = run_id.clone();
                        let addr_clone = addr.clone();
                        if let Err(err) = update_status_md(&self.client, &entry.key, move |st| {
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
                                key = %entry.key,
                                run = %run_id,
                                error = %err,
                                "failed to record recovered execution lead"
                            );
                        }
                    }
                }
            }
        }
        Ok(())
    }

    /// Scan all `batches/*/intent/{ulid}.md` keys and process any valid ULID not yet processed.
    ///
    /// Non-ULID files under `intent/` are ignored. A single failing intent is logged and
    /// skipped so remaining intents in the scan are still processed.
    pub async fn scan_pending_intents(&self) -> Result<usize, IntentError> {
        let batches_prefix = self.project.key("batches/");
        let entries = self.client.list(&batches_prefix).await?;

        let mut intent_keys: Vec<(String, String, String)> = entries
            .into_iter()
            .filter_map(|e| {
                let (batch, ulid) = extract_intent_key(&batches_prefix, &e.key)?;
                Some((batch.to_owned(), ulid, e.key))
            })
            .collect();
        intent_keys.sort();

        let mut processed = 0;
        for (_, _, key) in intent_keys {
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

    /// Process a single intent key idempotently. Returns `Ok(true)` if newly processed,
    /// `Ok(false)` if not a valid ULID intent key, already processed, or missing.
    pub async fn process_intent_key(&self, key: &str) -> Result<bool, IntentError> {
        let batches_prefix = self.project.key("batches/");
        let Some((batch, ulid)) = extract_intent_key(&batches_prefix, key) else {
            return Ok(false);
        };
        let batch = batch.to_owned();

        let status_key = self.project.key(&format!("batches/{batch}/status.md"));
        let status_doc = self.client.get(&status_key).await?;
        let (current_status, _) = load_status(status_doc.as_ref().map(|d| d.content.as_str()))?;

        if is_intent_processed(&current_status, &ulid) {
            return Ok(false);
        }

        let Some(intent_doc) = self.client.get(key).await? else {
            return Ok(false);
        };

        match parse_intent(&intent_doc.content, &self.project.prefix, &batch) {
            Ok(validated) => match validated {
                ValidatedIntent::Triage { requests } => {
                    self.handle_triage(&batch, &requests).await?;
                }
                ValidatedIntent::Revise { run, feedback } => {
                    self.handle_revise(&batch, &run, &feedback).await?;
                }
                ValidatedIntent::Approve { run, digest } => {
                    self.handle_approve(&batch, &run, &digest).await?;
                }
                ValidatedIntent::Cancel { run } => {
                    self.handle_cancel(&batch, run.as_deref()).await?;
                }
            },
            Err(reason) => {
                self.append_batch_log(&batch, &format!("rejected intent {ulid}: {reason}"))
                    .await;
            }
        }

        self.record_processed_intent(&batch, &ulid).await?;
        Ok(true)
    }

    async fn handle_triage(&self, batch: &str, requests: &[String]) -> Result<(), IntentError> {
        let status_key = self.project.key(&format!("batches/{batch}/status.md"));
        let status_doc = self.client.get(&status_key).await?;
        let (status, _) = load_status(status_doc.as_ref().map(|d| d.content.as_str()))?;

        let mut labels = BTreeMap::new();
        labels.insert("project".to_owned(), self.project.code.clone());
        labels.insert("batch".to_owned(), batch.to_owned());
        labels.insert("role".to_owned(), "triage".to_owned());

        // Reuse an existing live triage lead if recorded in status.md or discoverable via backend.
        let mut live_addr: Option<String> = None;
        if let Some(ref existing) = status.triage_lead
            && matches!(self.backend.status(existing).await?, LeadStatus::Alive(_))
        {
            live_addr = Some(existing.clone());
        }
        if live_addr.is_none() {
            live_addr = self.find_live_lead(&labels).await;
        }

        let addr = match live_addr {
            Some(existing) => existing,
            None => {
                let env = BTreeMap::new();
                self.backend
                    .start_lead(batch, &self.project.repo, &env, &labels)
                    .await?
            }
        };

        let reqs_owned = requests.to_vec();
        let addr_clone = addr.clone();
        update_status_md(&self.client, &status_key, move |st| {
            st.requests = reqs_owned.clone();
            st.triage_lead = Some(addr_clone.clone());
            true
        })
        .await?;

        self.backend.wait_ready(&addr, self.ready_timeout).await?;
        let prompt = triage_prompt(&self.project.prefix, batch, requests);
        self.backend.send(&addr, &prompt).await?;

        self.append_batch_log(
            batch,
            &format!("triage started on {addr} for {} request(s)", requests.len()),
        )
        .await;
        Ok(())
    }

    async fn handle_revise(
        &self,
        batch: &str,
        run: &str,
        feedback_key: &str,
    ) -> Result<(), IntentError> {
        let status_key = self.project.key(&format!("batches/{batch}/status.md"));
        let Some(doc) = self.client.get(&status_key).await? else {
            self.append_batch_log(batch, &format!("rejected revise for {run}: no status.md"))
                .await;
            return Ok(());
        };
        let (status, _) = load_status(Some(&doc.content))?;

        let Some(triage_lead) = status.triage_lead else {
            self.append_batch_log(
                batch,
                &format!("rejected revise for {run}: no triage_lead recorded"),
            )
            .await;
            return Ok(());
        };

        let prompt = revise_prompt(feedback_key, run);
        self.backend.send(&triage_lead, &prompt).await?;
        self.append_batch_log(
            batch,
            &format!("revise sent to {triage_lead} for run {run} ({feedback_key})"),
        )
        .await;
        Ok(())
    }

    async fn handle_approve(
        &self,
        batch: &str,
        run: &str,
        digest: &str,
    ) -> Result<(), IntentError> {
        let draft_key = self
            .project
            .key(&format!("batches/{batch}/drafts/{run}.md"));
        let Some(draft_doc) = self.client.get(&draft_key).await? else {
            self.append_batch_log(
                batch,
                &format!("rejected approve for {run}: mirrored draft not found"),
            )
            .await;
            return Ok(());
        };

        let Some(fm) = parse_draft_frontmatter(&draft_doc.content)? else {
            self.append_batch_log(
                batch,
                &format!("rejected approve for {run}: mirrored draft missing frontmatter"),
            )
            .await;
            return Ok(());
        };

        if fm.digest != digest {
            self.append_batch_log(
                batch,
                &format!(
                    "rejected approve for {run}: digest mismatch (intent={digest}, draft={})",
                    fm.digest
                ),
            )
            .await;
            return Ok(());
        }

        // Check existing run state in status.md before doing any side effects.
        let status_key = self.project.key(&format!("batches/{batch}/status.md"));
        let status_doc = self.client.get(&status_key).await?;
        let (current_status, _) = load_status(status_doc.as_ref().map(|d| d.content.as_str()))?;

        if let Some(run_st) = current_status.runs.get(run) {
            if is_terminal_run_state(&run_st.state) {
                self.append_batch_log(
                    batch,
                    &format!(
                        "rejected approve for {run}: run is in terminal state '{}'",
                        run_st.state
                    ),
                )
                .await;
                return Ok(());
            }

            if let Some(ref existing_addr) = run_st.lead
                && matches!(
                    self.backend.status(existing_addr).await?,
                    LeadStatus::Alive(_)
                )
            {
                if let Some(ref started_digest) = run_st.approved_digest
                    && started_digest != digest
                {
                    self.append_batch_log(
                        batch,
                        &format!(
                            "rejected approve for {run}: live lead {existing_addr} was started with digest {started_digest}, not {digest}"
                        ),
                    )
                    .await;
                    return Ok(());
                }

                if run_st.state == "launching" {
                    let wt_path = match run_st.worktree.as_deref() {
                        Some(wt) => PathBuf::from(wt),
                        None => {
                            ensure_worktree(&self.project.repo, &self.project.worktree_root, run)?
                        }
                    };
                    return self
                        .finish_launching_run(batch, run, digest, existing_addr, &wt_path)
                        .await;
                }

                // Live execution lead already exists in approved/running/alert state with
                // matching digest: never start a second lead and never re-drop the approval
                // file (once draft.md is consumed, a re-drop would trigger approval_rejected).
                self.append_batch_log(
                    batch,
                    &format!(
                        "duplicate approve ignored for run {run} on live lead {existing_addr} (digest={digest})"
                    ),
                )
                .await;
                return Ok(());
            }

            if run_st.state == "launching" {
                // Replay from `launching` (lead address not yet recorded or previous lead gone):
                // recover via `backend.find(labels)` inside `launch_approved_run`.
                return self.launch_approved_run(batch, run, digest).await;
            }
        }

        if !unapproved_draft_matches(&self.omh_dir, run, digest) {
            self.append_batch_log(
                batch,
                &format!(
                    "rejected approve for {run}: unapproved draft.md missing or digest mismatch (intent={digest})"
                ),
            )
            .await;
            return Ok(());
        }

        let candidate_owns = parse_owns(&draft_doc.content);
        if self.should_queue_run(batch, run, &candidate_owns).await? {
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
            self.append_batch_log(
                batch,
                &format!("queued approval for run {run} (max_parallel or owns overlap)"),
            )
            .await;
            return Ok(());
        }

        self.launch_approved_run(batch, run, digest).await
    }

    async fn launch_approved_run(
        &self,
        batch: &str,
        run: &str,
        digest: &str,
    ) -> Result<(), IntentError> {
        let wt_path = ensure_worktree(&self.project.repo, &self.project.worktree_root, run)?;
        let wt_str = wt_path.to_string_lossy().into_owned();

        let status_key = self.project.key(&format!("batches/{batch}/status.md"));
        let run_owned = run.to_owned();
        let wt_clone = wt_str.clone();
        let digest_owned = digest.to_owned();
        let now = Utc::now().to_rfc3339();

        // Record `state: launching` + worktree + digest BEFORE starting the lead so a crash
        // or error mid-launch recovers via `backend.find(labels)` instead of launching twice.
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
        labels.insert("project".to_owned(), self.project.code.clone());
        labels.insert("batch".to_owned(), batch.to_owned());
        labels.insert("run".to_owned(), run.to_owned());

        // Recover an already-started live lead matching these labels before starting a new one.
        let addr = match self.find_live_lead(&labels).await {
            Some(existing) => existing,
            None => {
                self.backend
                    .start_lead(run, &wt_path, &env, &labels)
                    .await?
            }
        };

        // Persist the lead address while still in `launching` state.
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

        self.finish_launching_run(batch, run, digest, &addr, &wt_path)
            .await
    }

    async fn finish_launching_run(
        &self,
        batch: &str,
        run: &str,
        digest: &str,
        addr: &str,
        wt_path: &Path,
    ) -> Result<(), IntentError> {
        self.backend.wait_ready(addr, self.ready_timeout).await?;

        // Wait until the execution lead has written lead.json naming its exact address
        // and canonical worktree root before dropping the approval file.
        wait_for_lead_json(&self.omh_dir, run, addr, wt_path, self.lead_json_timeout).await?;

        // Write `.omh/approvals/<run>` only while `.omh/runs/<run>/draft.md` still exists
        // with the matching digest (if a crash happened after the lead already consumed the
        // first drop and moved draft.md to plan.md, do not re-drop).
        if unapproved_draft_matches(&self.omh_dir, run, digest) {
            write_approval_file(&self.omh_dir, run, digest)?;
        } else {
            tracing::info!(
                project = %self.project.code,
                batch = %batch,
                run = %run,
                digest = %digest,
                "skipping approval drop in finish_launching_run: unapproved draft.md absent or digest changed"
            );
        }

        let status_key = self.project.key(&format!("batches/{batch}/status.md"));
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

        self.append_batch_log(
            batch,
            &format!("approved run {run} on {addr} (digest={digest})"),
        )
        .await;
        Ok(())
    }

    async fn handle_cancel(
        &self,
        batch: &str,
        target_run: Option<&str>,
    ) -> Result<(), IntentError> {
        let status_key = self.project.key(&format!("batches/{batch}/status.md"));
        let Some(doc) = self.client.get(&status_key).await? else {
            return Ok(());
        };
        let (status, _) = load_status(Some(&doc.content))?;

        let runs_to_cancel: Vec<String> = match target_run {
            Some(r) => vec![r.to_owned()],
            None => status.runs.keys().cloned().collect(),
        };

        for run_id in &runs_to_cancel {
            if let Some(run_st) = status.runs.get(run_id)
                && let Some(ref addr) = run_st.lead
            {
                if matches!(self.backend.status(addr).await, Ok(LeadStatus::Alive(_))) {
                    let _ = self.backend.send(addr, &cancel_run_command(run_id)).await;
                }
                let _ = self.backend.close(addr).await;
            }
            self.append_batch_log(batch, &format!("cancelled run {run_id}"))
                .await;
        }

        if target_run.is_none()
            && let Some(ref triage_addr) = status.triage_lead
        {
            let _ = self.backend.close(triage_addr).await;
            self.append_batch_log(batch, &format!("closed triage lead {triage_addr}"))
                .await;
        }

        let cancel_batch = target_run.is_none();
        let now = Utc::now().to_rfc3339();
        update_status_md(&self.client, &status_key, move |st| {
            for run_id in &runs_to_cancel {
                let r = st.runs.entry(run_id.clone()).or_default();
                r.state = "cancelled".to_owned();
                r.at = Some(now.clone());
            }
            if cancel_batch {
                st.triage_lead = None;
            }
            true
        })
        .await?;

        self.drain_queued_approvals().await?;
        Ok(())
    }

    async fn should_queue_run(
        &self,
        candidate_batch: &str,
        candidate_run: &str,
        candidate_owns: &BTreeSet<String>,
    ) -> Result<bool, IntentError> {
        let batches_prefix = self.project.key("batches/");
        let entries = self.client.list(&batches_prefix).await?;

        let mut active_runs: Vec<(String, String)> = Vec::new();
        for entry in entries {
            let Some(batch) = extract_batch_from_status_key(&batches_prefix, &entry.key) else {
                continue;
            };
            let Some(doc) = self.client.get(&entry.key).await? else {
                continue;
            };
            let (st, _) = match load_status(Some(&doc.content)) {
                Ok(parsed) => parsed,
                Err(err) => {
                    tracing::error!(
                        project = %self.project.code,
                        key = %entry.key,
                        error = %err,
                        "unparsable status.md while checking queue constraints; skipping batch"
                    );
                    continue;
                }
            };
            for (run_id, run_st) in st.runs {
                if batch == candidate_batch && run_id == candidate_run {
                    continue;
                }
                if is_active_execution_state(&run_st.state) {
                    active_runs.push((batch.to_owned(), run_id));
                }
            }
        }

        if active_runs.len() >= self.max_parallel {
            return Ok(true);
        }

        if !candidate_owns.is_empty() {
            for (b, r) in active_runs {
                let dk = self.project.key(&format!("batches/{b}/drafts/{r}.md"));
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
    pub async fn drain_queued_approvals(&self) -> Result<(), IntentError> {
        let batches_prefix = self.project.key("batches/");
        let entries = self.client.list(&batches_prefix).await?;

        let mut queued: Vec<(String, String, String)> = Vec::new();
        for entry in entries {
            let Some(batch) = extract_batch_from_status_key(&batches_prefix, &entry.key) else {
                continue;
            };
            let doc = match self.client.get(&entry.key).await {
                Ok(Some(doc)) => doc,
                Ok(None) => continue,
                Err(err) => {
                    tracing::error!(
                        project = %self.project.code,
                        key = %entry.key,
                        error = %err,
                        "failed to fetch status.md while draining queue; skipping batch"
                    );
                    continue;
                }
            };
            let (st, _) = match load_status(Some(&doc.content)) {
                Ok(parsed) => parsed,
                Err(err) => {
                    tracing::error!(
                        project = %self.project.code,
                        key = %entry.key,
                        error = %err,
                        "unparsable status.md while draining queue; skipping batch"
                    );
                    continue;
                }
            };
            for (run_id, run_st) in st.runs {
                if run_st.state == "queued"
                    && let Some(digest) = run_st.approved_digest
                {
                    queued.push((batch.to_owned(), run_id, digest));
                }
            }
        }

        for (batch, run, digest) in queued {
            let draft_key = self
                .project
                .key(&format!("batches/{batch}/drafts/{run}.md"));
            let owns = match self.client.get(&draft_key).await {
                Ok(Some(doc)) => parse_owns(&doc.content),
                Ok(None) => BTreeSet::new(),
                Err(err) => {
                    tracing::error!(
                        project = %self.project.code,
                        key = %draft_key,
                        error = %err,
                        "failed to read draft while draining queue; skipping run"
                    );
                    continue;
                }
            };
            match self.should_queue_run(&batch, &run, &owns).await {
                Ok(false) => {
                    if let Err(err) = self.launch_approved_run(&batch, &run, &digest).await {
                        tracing::error!(
                            project = %self.project.code,
                            batch = %batch,
                            run = %run,
                            error = %err,
                            "failed to launch queued run; continuing"
                        );
                    }
                }
                Ok(true) => {}
                Err(err) => {
                    tracing::error!(
                        project = %self.project.code,
                        batch = %batch,
                        run = %run,
                        error = %err,
                        "failed to evaluate queue constraints; continuing"
                    );
                }
            }
        }
        Ok(())
    }

    /// Close a batch's triage lead once all of its runs are finished/closed/cancelled.
    pub async fn maybe_close_finished_triage_leads(&self) -> Result<(), IntentError> {
        let batches_prefix = self.project.key("batches/");
        let entries = self.client.list(&batches_prefix).await?;

        for entry in entries {
            let Some(batch) = extract_batch_from_status_key(&batches_prefix, &entry.key) else {
                continue;
            };
            let doc = match self.client.get(&entry.key).await {
                Ok(Some(doc)) => doc,
                Ok(None) => continue,
                Err(err) => {
                    tracing::error!(
                        project = %self.project.code,
                        key = %entry.key,
                        error = %err,
                        "failed to fetch status.md while checking triage lead; skipping batch"
                    );
                    continue;
                }
            };
            let (st, _) = match load_status(Some(&doc.content)) {
                Ok(parsed) => parsed,
                Err(err) => {
                    tracing::error!(
                        project = %self.project.code,
                        key = %entry.key,
                        error = %err,
                        "unparsable status.md while checking triage lead; skipping batch"
                    );
                    continue;
                }
            };
            let Some(triage_addr) = st.triage_lead else {
                continue;
            };
            if st.runs.is_empty() {
                continue;
            }
            let all_terminal = st
                .runs
                .values()
                .all(|r| matches!(r.state.as_str(), "finished" | "closed" | "cancelled"));
            if all_terminal {
                let _ = self.backend.close(&triage_addr).await;
                if let Err(err) = update_status_md(&self.client, &entry.key, |st| {
                    if st.triage_lead.is_some() {
                        st.triage_lead = None;
                        true
                    } else {
                        false
                    }
                })
                .await
                {
                    tracing::error!(
                        project = %self.project.code,
                        key = %entry.key,
                        error = %err,
                        "failed to clear closed triage_lead in status.md"
                    );
                    continue;
                }
                self.append_batch_log(
                    batch,
                    &format!("closed triage lead {triage_addr}: all runs terminal"),
                )
                .await;
            }
        }
        Ok(())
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

    async fn record_processed_intent(&self, batch: &str, ulid: &str) -> Result<(), IntentError> {
        let status_key = self.project.key(&format!("batches/{batch}/status.md"));
        let batches_prefix = self.project.key("batches/");
        let intent_prefix = self.project.key(&format!("batches/{batch}/intent/"));
        let present_ulids: BTreeSet<String> = self
            .client
            .list(&intent_prefix)
            .await?
            .into_iter()
            .filter_map(|e| extract_intent_key(&batches_prefix, &e.key).map(|(_, u)| u))
            .collect();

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

    async fn append_batch_log(&self, batch: &str, msg: &str) {
        let log_prefix = self.project.key(&format!("batches/{batch}/log"));
        let line = format!("[{}] {msg}\n", Utc::now().to_rfc3339());
        if let Err(err) = self.client.append_log(&log_prefix, &line).await {
            tracing::warn!(
                project = %self.project.code,
                batch = %batch,
                error = %err,
                "failed to append batch log"
            );
        }
    }
}

fn is_intent_processed(st: &BatchStatus, ulid: &str) -> bool {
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
fn prune_processed_intents(st: &mut BatchStatus, min_unprocessed: Option<&str>) {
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

fn is_terminal_run_state(state: &str) -> bool {
    matches!(state, "finished" | "closed" | "cancelled" | "gone")
}

fn unapproved_draft_matches(omh_dir: &Path, run: &str, expected_digest: &str) -> bool {
    let draft_path = omh_dir.join("runs").join(run).join("draft.md");
    let Ok(raw) = fs::read_to_string(&draft_path) else {
        return false;
    };
    draft_digest(&raw) == expected_digest
}

/// Extract `(batch, normalized_uppercase_ulid)` from `{batches_prefix}{batch}/intent/{ulid}.md`.
///
/// Only valid 26-character Crockford Base32 ULIDs are accepted; all other filenames
/// (e.g. `README.md`) return `None` and are ignored without touching any cursor.
fn extract_intent_key<'a>(batches_prefix: &str, key: &'a str) -> Option<(&'a str, String)> {
    let rest = key.strip_prefix(batches_prefix)?;
    let (batch, after_batch) = rest.split_once("/intent/")?;
    let raw_ulid = after_batch.strip_suffix(".md")?;
    if !is_valid_id(batch) || raw_ulid.contains('/') {
        return None;
    }
    let normalized = normalize_ulid(raw_ulid)?;
    Some((batch, normalized))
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
