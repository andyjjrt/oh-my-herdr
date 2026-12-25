//! Mirror loop (v2): tails `.omh/events.jsonl` and mirrors drafts, request states,
//! run status, and lifecycle logs into `{prefix}/` in `spool`.

pub mod status;
pub mod tail;

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use chrono::Utc;
use spool_client::{Client, Precondition};
use thiserror::Error;

use crate::config::ProjectConfig;
use crate::coverage::parse_covers;
use crate::digest::draft_digest;
use crate::intent::parse::is_valid_id;
pub use crate::mirror::status::{
    DraftFrontmatter, ProjectStatus, RequestStatus, RunStatus, SubmissionStatus,
};
use crate::mirror::status::{StatusError, load_status, render_mirrored_draft, update_status_md};
use crate::mirror::tail::{EventsTailer, OmhEvent, resolve_omh_dir};

const DEFAULT_CACHE_TTL: Duration = Duration::from_secs(5);
const MAX_MIRROR_BACKOFF: Duration = Duration::from_secs(30);

/// Errors produced during mirroring.
#[derive(Debug, Error)]
pub enum MirrorError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("YAML error: {0}")]
    Yaml(#[from] yaml_serde::Error),

    #[error("status.md error: {0}")]
    Status(#[from] StatusError),

    #[error("spool client error: {0}")]
    Spool(#[from] spool_client::Error),
}

/// Cached mappings loaded from `{prefix}/status.md`.
///
/// Retained across unparsable `status.md` errors (T17) so active triage sessions
/// and runs keep their submission associations until `status.md` is fixed.
#[derive(Debug, Default, Clone)]
struct MirrorCache {
    /// Active triage lead session address -> submission ULID.
    session_to_submission: HashMap<String, String>,
    /// Run ID -> source triage submission ULID.
    run_to_submission: HashMap<String, String>,
}

/// Per-project mirror engine.
pub struct ProjectMirror {
    project: ProjectConfig,
    client: Client,
    omh_dir: PathBuf,
    tailer: EventsTailer,
    cache: MirrorCache,
    last_refresh: Option<Instant>,
    cache_ttl: Duration,
    cache_dirty: bool,
}

impl ProjectMirror {
    /// Construct a mirror for `project`, resolving its `.omh` directory and
    /// opening the local `events.jsonl` tailer under `state_dir`.
    pub fn new(
        project: ProjectConfig,
        client: Client,
        state_dir: &std::path::Path,
    ) -> Result<Self, MirrorError> {
        let omh_dir = resolve_omh_dir(&project.repo);
        let events_path = omh_dir.join("events.jsonl");
        let state_file = state_dir.join(format!("{}.events.json", project.code));
        let tailer = EventsTailer::open(events_path, state_file)?;
        Ok(Self {
            project,
            client,
            omh_dir,
            tailer,
            cache: MirrorCache::default(),
            last_refresh: None,
            cache_ttl: DEFAULT_CACHE_TTL,
            cache_dirty: false,
        })
    }

    /// Construct a mirror with an explicit `.omh` directory (useful for tests).
    pub fn with_omh_dir(
        project: ProjectConfig,
        client: Client,
        omh_dir: PathBuf,
        state_dir: &std::path::Path,
    ) -> Result<Self, MirrorError> {
        let events_path = omh_dir.join("events.jsonl");
        let state_file = state_dir.join(format!("{}.events.json", project.code));
        let tailer = EventsTailer::open(events_path, state_file)?;
        Ok(Self {
            project,
            client,
            omh_dir,
            tailer,
            cache: MirrorCache::default(),
            last_refresh: None,
            cache_ttl: DEFAULT_CACHE_TTL,
            cache_dirty: false,
        })
    }

    /// Override how often the status cache refreshes on a timer.
    #[must_use]
    pub fn with_cache_ttl(mut self, ttl: Duration) -> Self {
        self.cache_ttl = ttl;
        self
    }

    /// Mark the cached status mappings dirty so the next lookup refreshes them.
    pub fn invalidate_cache(&mut self) {
        self.cache_dirty = true;
    }

    /// Return the current committed byte offset in `events.jsonl`.
    #[must_use]
    pub fn committed_offset(&self) -> u64 {
        self.tailer.offset()
    }

    /// Poll `events.jsonl` once and mirror newly arrived events into spool one at a time.
    ///
    /// The tailer offset is persisted **only after** each event is fully applied
    /// (or explicitly skipped as permanently invalid). If handling an event
    /// returns an error, the tick stops immediately with the offset left before
    /// that event so the next tick retries it.
    pub async fn tick(&mut self) -> Result<usize, MirrorError> {
        let entries = self.tailer.read_pending()?;
        let mut processed = 0usize;
        for entry in entries {
            if let Some(ref ev) = entry.event {
                self.handle_event(ev, entry.offset).await?;
                processed += 1;
            }
            self.tailer.commit(entry.next_offset, entry.inode)?;
        }
        Ok(processed)
    }

    /// Continuously poll `events.jsonl` until `shutdown` resolves, backing off
    /// exponentially when a tick fails and resetting backoff on recovery.
    pub async fn run<F>(mut self, poll_interval: Duration, shutdown: F)
    where
        F: std::future::Future<Output = ()>,
    {
        tokio::pin!(shutdown);
        let base_backoff = poll_interval.max(Duration::from_millis(100));
        let mut error_backoff = base_backoff;
        loop {
            let delay = match self.tick().await {
                Ok(_) => {
                    error_backoff = base_backoff;
                    poll_interval
                }
                Err(err) => {
                    let wait = error_backoff;
                    tracing::error!(
                        project = %self.project.code,
                        error = %err,
                        retry_in_ms = wait.as_millis(),
                        "mirror tick failed; will retry from last committed offset"
                    );
                    error_backoff = (error_backoff * 2).min(MAX_MIRROR_BACKOFF);
                    wait
                }
            };

            tokio::select! {
                () = tokio::time::sleep(delay) => {}
                () = &mut shutdown => {
                    tracing::info!(project = %self.project.code, "mirror loop shutting down");
                    break;
                }
            }
        }
    }

    fn cache_needs_refresh(&self) -> bool {
        self.cache_dirty
            || self
                .last_refresh
                .is_none_or(|ts| ts.elapsed() >= self.cache_ttl)
    }

    /// Refresh `session_to_submission` and `run_to_submission` from `{prefix}/status.md`.
    ///
    /// On an unparsable `status.md` (T17), logs an error and preserves the last good cache.
    async fn refresh_cache(&mut self) -> Result<(), MirrorError> {
        let status_key = self.project.key("status.md");
        let Some(doc) = self.client.get(&status_key).await? else {
            self.cache = MirrorCache::default();
            self.last_refresh = Some(Instant::now());
            self.cache_dirty = false;
            return Ok(());
        };

        let (status, _) = match load_status(Some(&doc.content)) {
            Ok(parsed) => parsed,
            Err(err) => {
                tracing::error!(
                    project = %self.project.code,
                    key = %status_key,
                    error = %err,
                    "unparsable status.md while refreshing mirror cache; retaining last good cache"
                );
                self.last_refresh = Some(Instant::now());
                self.cache_dirty = false;
                return Ok(());
            }
        };

        let mut next = MirrorCache::default();
        for (sub_id, sub) in status.submissions {
            if sub.state == "drafting"
                && let Some(lead) = sub.lead
            {
                next.session_to_submission.insert(lead, sub_id);
            }
        }
        for (run_id, run_st) in status.runs {
            if let Some(sub_id) = run_st.submission {
                next.run_to_submission.insert(run_id, sub_id);
            }
        }

        self.cache = next;
        self.last_refresh = Some(Instant::now());
        self.cache_dirty = false;
        Ok(())
    }

    async fn resolve_submission(
        &mut self,
        run: &str,
        session: Option<&str>,
    ) -> Result<Option<String>, MirrorError> {
        let mut refreshed = false;
        if self.cache_needs_refresh() {
            self.refresh_cache().await?;
            refreshed = true;
        }

        if let Some(sub) = self.cache.run_to_submission.get(run) {
            return Ok(Some(sub.clone()));
        }
        if let Some(sess) = session
            && let Some(sub) = self.cache.session_to_submission.get(sess)
        {
            return Ok(Some(sub.clone()));
        }

        if !refreshed {
            self.refresh_cache().await?;
            if let Some(sub) = self.cache.run_to_submission.get(run) {
                return Ok(Some(sub.clone()));
            }
            if let Some(sess) = session
                && let Some(sub) = self.cache.session_to_submission.get(sess)
            {
                return Ok(Some(sub.clone()));
            }
        }

        Ok(None)
    }

    async fn handle_event(&mut self, ev: &OmhEvent, event_offset: u64) -> Result<(), MirrorError> {
        match ev.event.as_str() {
            "unbound" => {
                self.handle_unbound(ev, event_offset).await?;
                return Ok(());
            }
            "blocked_report" => {
                self.handle_blocked_report(ev, event_offset).await?;
                return Ok(());
            }
            _ => {}
        }

        let Some(run) = ev.run.as_deref() else {
            return Ok(());
        };
        if !is_valid_id(run) {
            tracing::warn!(
                project = %self.project.code,
                run,
                event = %ev.event,
                offset = event_offset,
                "skipping event with invalid run id"
            );
            return Ok(());
        }

        match ev.event.as_str() {
            "draft" => self.handle_draft(run, ev).await?,
            "approved" | "approval_rejected" | "bound" | "wave_settled" | "alert" | "finished"
            | "closed" => {
                self.handle_lifecycle_event(run, ev, event_offset).await?;
            }
            _ => {}
        }

        Ok(())
    }

    async fn handle_unbound(
        &mut self,
        ev: &OmhEvent,
        event_offset: u64,
    ) -> Result<(), MirrorError> {
        self.cache_dirty = true;
        let Some(run) = ev.run.as_deref() else {
            return Ok(());
        };
        if !is_valid_id(run) {
            return Ok(());
        }

        let status_key = self.project.key("status.md");
        let run_owned = run.to_owned();
        let ev_session = ev.session.clone();
        let at = if ev.at.is_empty() {
            Utc::now().to_rfc3339()
        } else {
            ev.at.clone()
        };

        if let Err(err) = update_status_md(&self.client, &status_key, |st| {
            let Some(entry) = st.runs.get_mut(&run_owned) else {
                return false;
            };
            let matches_lead = ev_session.is_none() || entry.lead == ev_session;
            if entry.lead.is_some() && matches_lead {
                entry.lead = None;
                entry.last_event = Some("unbound".to_owned());
                entry.at = Some(at.clone());
                true
            } else {
                false
            }
        })
        .await
        {
            if is_unparsable_status(&err) {
                tracing::error!(
                    project = %self.project.code,
                    key = %status_key,
                    error = %err,
                    "unparsable status.md while handling unbound; skipping without overwriting"
                );
            } else {
                return Err(err.into());
            }
        }

        self.write_event_log(run, ev, event_offset).await?;
        Ok(())
    }

    async fn handle_blocked_report(
        &self,
        ev: &OmhEvent,
        event_offset: u64,
    ) -> Result<(), MirrorError> {
        let Some(run) = ev.run.as_deref() else {
            return Ok(());
        };
        if !is_valid_id(run) {
            return Ok(());
        }
        self.write_event_log(run, ev, event_offset).await?;
        Ok(())
    }

    async fn handle_draft(&mut self, run: &str, ev: &OmhEvent) -> Result<(), MirrorError> {
        let draft_path = self.omh_dir.join("runs").join(run).join("draft.md");
        let raw_draft = match fs::read_to_string(&draft_path) {
            Ok(content) => content,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                tracing::warn!(
                    path = %draft_path.display(),
                    run,
                    "draft.md not found when mirroring draft event"
                );
                return Ok(());
            }
            Err(err) => return Err(err.into()),
        };

        // A late `draft` event (a revise lead killed during cancel, a bound session writing
        // `draft.md` after approval) must not republish `drafts/{run}.md` for a decided run:
        // the plugin would reopen its card.
        let status_key = self.project.key("status.md");
        if let Some(doc) = self.client.get(&status_key).await?
            && let Ok((st, _)) = load_status(Some(&doc.content))
            && let Some(entry) = st.runs.get(run)
            && !draft_mirrorable(&entry.state)
        {
            tracing::info!(
                run,
                state = %entry.state,
                "ignoring draft event for a run that is no longer an unapproved draft"
            );
            return Ok(());
        }

        let digest = draft_digest(&raw_draft);
        if let Some(ev_digest) = ev.digest.as_deref()
            && ev_digest != digest
        {
            tracing::debug!(
                run,
                event_digest = ev_digest,
                file_digest = %digest,
                "draft.md changed since event; using current file digest"
            );
        }
        let covers = parse_covers(&raw_draft);
        let updated_at = if ev.at.is_empty() {
            Utc::now().to_rfc3339()
        } else {
            ev.at.clone()
        };
        let submission = self.resolve_submission(run, ev.session.as_deref()).await?;

        let fm = DraftFrontmatter {
            run: run.to_owned(),
            digest: digest.clone(),
            covers: covers.clone(),
            submission: submission.clone(),
            updated_at: updated_at.clone(),
        };
        let mirrored = render_mirrored_draft(&fm, &raw_draft)?;
        let draft_key = self.project.key(&format!("drafts/{run}.md"));
        self.client
            .put(&draft_key, &mirrored, Precondition::None)
            .await?;

        if let Some(ref sub) = submission {
            self.cache
                .run_to_submission
                .insert(run.to_owned(), sub.clone());
        }

        // Update status.md (run entry + request state machine + T15 queued invalidation).
        let run_owned = run.to_owned();
        let digest_owned = digest.clone();
        let covers_owned = covers.clone();
        let submission_owned = submission.clone();
        let at_owned = updated_at.clone();

        let mut queued_invalidated: Option<String> = None;
        let mut duplicate_cover_warnings: Vec<(String, String)> = Vec::new();

        match update_status_md(&self.client, &status_key, |st| {
            queued_invalidated = None;
            duplicate_cover_warnings.clear();

            let entry = st.runs.entry(run_owned.clone()).or_default();

            // T15: if the run was queued with a different digest, return it to `draft`
            // and clear `approved_digest`.
            let was_queued_and_invalidated = entry.state == "queued"
                && entry.approved_digest.as_deref() != Some(digest_owned.as_str());

            if was_queued_and_invalidated {
                queued_invalidated = entry.approved_digest.take();
                entry.state = "draft".to_owned();
            } else if !draft_mirrorable(&entry.state) {
                // Do not regress a run already in launching/approved/running/alert/terminal.
                return false;
            }

            let prev_covers = entry.covers.clone();

            if entry.state.is_empty() || entry.state == "approval_rejected" {
                entry.state = "draft".to_owned();
            }
            if entry.submission.is_none() {
                entry.submission = submission_owned.clone();
            }
            let effective_submission = entry.submission.clone();
            entry.covers = covers_owned.clone();
            entry.last_event = Some("draft".to_owned());
            entry.at = Some(at_owned.clone());

            // Request state machine: newly covered requests -> `in_draft`.
            let new_set: BTreeSet<&str> = covers_owned.iter().map(String::as_str).collect();
            for req_id in &covers_owned {
                if !is_valid_id(req_id) {
                    continue;
                }
                match st.requests.get_mut(req_id) {
                    Some(req) => match req.state.as_str() {
                        "deferred" | "rejected" | "approved" | "done" => {
                            // Never overwrite deferred/rejected/approved/done.
                        }
                        "in_draft" => {
                            if let Some(ref existing_run) = req.run
                                && existing_run != &run_owned
                            {
                                duplicate_cover_warnings
                                    .push((req_id.clone(), existing_run.clone()));
                            }
                        }
                        _ => {
                            // `unplanned` or `submitted` -> `in_draft`
                            req.state = "in_draft".to_owned();
                            req.run = Some(run_owned.clone());
                            if req.submission.is_none() {
                                req.submission = effective_submission.clone();
                            }
                            req.reason = None;
                            req.updated_at = at_owned.clone();
                        }
                    },
                    None => {
                        st.requests.insert(
                            req_id.clone(),
                            RequestStatus {
                                state: "in_draft".to_owned(),
                                submission: effective_submission.clone(),
                                run: Some(run_owned.clone()),
                                reason: None,
                                updated_at: at_owned.clone(),
                            },
                        );
                    }
                }
            }

            // Request state machine: requests dropped from revised draft -> `unplanned`.
            for prev_req in &prev_covers {
                if new_set.contains(prev_req.as_str()) {
                    continue;
                }
                if let Some(req) = st.requests.get_mut(prev_req)
                    && req.state == "in_draft"
                    && req.run.as_deref() == Some(run_owned.as_str())
                {
                    req.state = "unplanned".to_owned();
                    req.run = None;
                    req.submission = None;
                    req.reason = Some("dropped from revised draft".to_owned());
                    req.updated_at = at_owned.clone();
                }
            }

            true
        })
        .await
        {
            Ok(_) => {}
            Err(err) if is_unparsable_status(&err) => {
                tracing::error!(
                    project = %self.project.code,
                    key = %status_key,
                    error = %err,
                    "unparsable status.md while handling draft; skipping without overwriting"
                );
                return Ok(());
            }
            Err(err) => return Err(err.into()),
        }

        if let Some(old_digest) = queued_invalidated {
            let msg = format!(
                "approval_rejected: run {run} revised while queued (queued_digest={old_digest}, new_digest={digest})"
            );
            self.append_log_warn(&msg).await;
        }

        for (req_id, existing_run) in duplicate_cover_warnings {
            let msg = format!(
                "warning: draft {run} also covers request {req_id}, already covered by {existing_run}; keeping {existing_run}"
            );
            tracing::warn!(
                project = %self.project.code,
                run,
                request = %req_id,
                existing_run = %existing_run,
                "duplicate request coverage across drafts"
            );
            self.append_log_warn(&msg).await;
        }

        Ok(())
    }

    async fn handle_lifecycle_event(
        &mut self,
        run: &str,
        ev: &OmhEvent,
        event_offset: u64,
    ) -> Result<(), MirrorError> {
        let state = event_to_run_state(&ev.event);
        let status_key = self.project.key("status.md");
        let run_owned = run.to_owned();
        let state_str = state.to_owned();
        let event_name = ev.event.clone();
        let wave = ev.wave;
        let lead = ev.session.clone();
        let at = if ev.at.is_empty() {
            Utc::now().to_rfc3339()
        } else {
            ev.at.clone()
        };
        let finished_json_exists = self
            .omh_dir
            .join("runs")
            .join(run)
            .join("finished.json")
            .exists();

        match update_status_md(&self.client, &status_key, |st| {
            let entry = st.runs.entry(run_owned.clone()).or_default();

            // Ignore replayed events older than the run's recorded timestamp.
            if !ev.at.is_empty()
                && let Some(prev_at) = entry.at.as_deref()
                && let (Ok(ev_ts), Ok(prev_ts)) = (
                    chrono::DateTime::parse_from_rfc3339(&ev.at),
                    chrono::DateTime::parse_from_rfc3339(prev_at),
                )
                && ev_ts < prev_ts
            {
                return false;
            }

            if event_name == "approval_rejected"
                && matches!(
                    entry.state.as_str(),
                    "approved" | "running" | "alert" | "finished" | "closed" | "cancelled"
                )
            {
                return false;
            }

            if is_terminal_run_state(&entry.state) && !is_terminal_run_state(&state_str) {
                return false;
            }

            let prev_state = entry.state.clone();
            entry.state = state_str.clone();
            if let Some(w) = wave {
                entry.wave = Some(w);
            }
            entry.last_event = Some(event_name.clone());
            if let Some(ref l) = lead
                && event_name != "approval_rejected"
            {
                entry.lead = Some(l.clone());
            }
            entry.at = Some(at.clone());

            // Request state machine transitions driven by lifecycle events.
            match event_name.as_str() {
                "approved" => {
                    for req in st.requests.values_mut() {
                        if req.state == "in_draft" && req.run.as_deref() == Some(run_owned.as_str())
                        {
                            req.state = "approved".to_owned();
                            req.updated_at = at.clone();
                        }
                    }
                }
                "finished" => {
                    for req in st.requests.values_mut() {
                        if req.state == "approved" && req.run.as_deref() == Some(run_owned.as_str())
                        {
                            req.state = "done".to_owned();
                            req.updated_at = at.clone();
                        }
                    }
                }
                "closed" => {
                    let is_finished = prev_state == "finished" || finished_json_exists;
                    for req in st.requests.values_mut() {
                        if req.state == "approved" && req.run.as_deref() == Some(run_owned.as_str())
                        {
                            if is_finished {
                                req.state = "done".to_owned();
                                req.updated_at = at.clone();
                            } else {
                                req.state = "unplanned".to_owned();
                                req.run = None;
                                req.submission = None;
                                req.reason = Some("run closed without finishing".to_owned());
                                req.updated_at = at.clone();
                            }
                        }
                    }
                }
                _ => {}
            }

            true
        })
        .await
        {
            Ok(_) => {}
            Err(err) if is_unparsable_status(&err) => {
                tracing::error!(
                    project = %self.project.code,
                    key = %status_key,
                    error = %err,
                    "unparsable status.md while handling lifecycle event; skipping without overwriting"
                );
            }
            Err(err) => return Err(err.into()),
        }

        if is_terminal_run_state(state) || matches!(ev.event.as_str(), "bound" | "approved") {
            self.cache_dirty = true;
        }

        self.write_event_log(run, ev, event_offset).await?;
        Ok(())
    }

    async fn write_event_log(
        &self,
        run: &str,
        ev: &OmhEvent,
        event_offset: u64,
    ) -> Result<(), MirrorError> {
        let log_filename = event_log_filename(event_offset, run, ev);
        let log_key = self.project.key(&format!("log/{log_filename}"));
        let log_line = format_log_entry(run, ev);
        match self.client.create(&log_key, &log_line).await {
            Ok(_) => Ok(()),
            Err(spool_client::Error::Conflict { .. }) => {
                tracing::debug!(
                    key = %log_key,
                    offset = event_offset,
                    "deduplicated replayed mirror log entry"
                );
                Ok(())
            }
            Err(err) => Err(err.into()),
        }
    }

    async fn append_log_warn(&self, msg: &str) {
        let log_prefix = self.project.key("log");
        let line = format!("[{}] {msg}\n", Utc::now().to_rfc3339());
        if let Err(err) = self.client.append_log(&log_prefix, &line).await {
            tracing::warn!(
                project = %self.project.code,
                error = %err,
                msg,
                "failed to append mirror log"
            );
        }
    }
}

/// Run states (empty = unknown run) whose draft the bridge still mirrors.
fn draft_mirrorable(state: &str) -> bool {
    matches!(
        state,
        "" | "draft" | "approval_rejected" | "revising" | "queued"
    )
}

fn is_unparsable_status(err: &StatusError) -> bool {
    matches!(err, StatusError::MissingFrontmatter | StatusError::Yaml(_))
}

fn is_terminal_run_state(state: &str) -> bool {
    matches!(state, "finished" | "closed" | "cancelled" | "gone")
}

fn event_to_run_state(event: &str) -> &'static str {
    match event {
        "draft" => "draft",
        "approved" => "approved",
        "approval_rejected" => "approval_rejected",
        "bound" => "running",
        "wave_settled" => "running",
        "alert" => "alert",
        "finished" => "finished",
        "closed" => "closed",
        _ => "unknown",
    }
}

fn event_log_filename(offset: u64, run: &str, ev: &OmhEvent) -> String {
    let detail = format_log_detail(ev);
    let fingerprint = format!(
        "{offset}|{}|{run}|{}|{}|{detail}",
        ev.at,
        ev.event,
        ev.session.as_deref().unwrap_or("")
    );
    let hash = draft_digest(&fingerprint);
    format!("ev-{offset:012}-{hash}.md")
}

fn format_log_detail(ev: &OmhEvent) -> String {
    match ev.event.as_str() {
        "wave_settled" => {
            let wave = ev.wave.map_or_else(|| "?".to_owned(), |w| w.to_string());
            let tasks = ev.tasks.as_ref().map(|t| t.join(", ")).unwrap_or_default();
            format!("wave {wave} settled ({tasks})")
        }
        "alert" => {
            let worker = ev.worker.as_deref().unwrap_or("?");
            let task = ev.task.as_deref().unwrap_or("?");
            let phase = ev.phase.as_deref().unwrap_or("?");
            let verdict = ev.verdict.as_deref().unwrap_or("?");
            format!("alert worker={worker} task={task} phase={phase} verdict={verdict}")
        }
        "blocked_report" => {
            let worker = ev.worker.as_deref().unwrap_or("?");
            let task = ev.task.as_deref().unwrap_or("?");
            format!("blocked_report worker={worker} task={task}")
        }
        "unbound" => "unbound".to_owned(),
        "approval_rejected" => {
            let d = ev.digest.as_deref().unwrap_or("?");
            format!("approval rejected (digest={d})")
        }
        "closed" => {
            if ev.forced == Some(true) {
                "closed (forced)".to_owned()
            } else {
                "closed".to_owned()
            }
        }
        other => other.to_owned(),
    }
}

fn format_log_entry(run: &str, ev: &OmhEvent) -> String {
    let at = if ev.at.is_empty() {
        Utc::now().to_rfc3339()
    } else {
        ev.at.clone()
    };
    let detail = format_log_detail(ev);
    format!("[{at}] run={run} {detail}\n")
}
