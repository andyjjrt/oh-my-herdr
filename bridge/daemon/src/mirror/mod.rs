//! Mirror loop: tails `.omh/events.jsonl` and mirrors drafts, coverage, status,
//! and run lifecycle logs into `spool`.

pub mod status;
pub mod tail;

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use chrono::Utc;
use spool_client::{Client, Precondition};
use thiserror::Error;

use crate::config::ProjectConfig;
use crate::coverage::{compute_coverage, parse_covers};
use crate::digest::draft_digest;
use crate::intent::parse::is_valid_id;
pub use crate::mirror::status::{BatchStatus, DraftFrontmatter, RunStatus};
use crate::mirror::status::{
    StatusError, load_status, parse_draft_frontmatter, render_mirrored_draft, update_status_md,
};
use crate::mirror::tail::{EventsTailer, OmhEvent, resolve_omh_dir};

const DEFAULT_LOOKUP_TTL: Duration = Duration::from_secs(5);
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

/// Cached mapping from lead session addresses and run IDs to batch IDs.
#[derive(Debug, Default)]
struct BatchLookup {
    session_to_batch: HashMap<String, String>,
    run_to_batch: HashMap<String, String>,
}

/// Per-project mirror engine.
pub struct ProjectMirror {
    project: ProjectConfig,
    client: Client,
    omh_dir: PathBuf,
    tailer: EventsTailer,
    lookup: BatchLookup,
    last_refresh: Option<Instant>,
    lookup_ttl: Duration,
    lookup_dirty: bool,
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
            lookup: BatchLookup::default(),
            last_refresh: None,
            lookup_ttl: DEFAULT_LOOKUP_TTL,
            lookup_dirty: false,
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
            lookup: BatchLookup::default(),
            last_refresh: None,
            lookup_ttl: DEFAULT_LOOKUP_TTL,
            lookup_dirty: false,
        })
    }

    /// Override how often the batch lookup cache refreshes on a timer.
    #[must_use]
    pub fn with_lookup_ttl(mut self, ttl: Duration) -> Self {
        self.lookup_ttl = ttl;
        self
    }

    /// Mark the cached batch lookup dirty so the next event refreshes it.
    pub fn invalidate_lookup(&mut self) {
        self.lookup_dirty = true;
    }

    /// Return the current committed byte offset in `events.jsonl`.
    #[must_use]
    pub fn committed_offset(&self) -> u64 {
        self.tailer.offset()
    }

    /// Poll `events.jsonl` once and mirror newly arrived events into spool one at a time.
    ///
    /// The tailer offset is persisted **only after** each event is fully applied
    /// (or explicitly skipped as permanently invalid/unmapped). If handling an event
    /// returns an error, the tick stops immediately with the offset left before
    /// that event so the next tick retries it.
    ///
    /// Returns the number of parsed events processed (including skipped invalid/unmapped events).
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

    fn lookup_needs_refresh(&self) -> bool {
        self.lookup_dirty
            || self
                .last_refresh
                .is_none_or(|ts| ts.elapsed() >= self.lookup_ttl)
    }

    async fn refresh_lookup(&mut self) -> Result<(), MirrorError> {
        let batches_prefix = self.project.key("batches/");
        let entries = self.client.list(&batches_prefix).await?;
        let mut next = BatchLookup::default();

        for entry in entries {
            let Some(batch) = extract_batch_from_status_key(&batches_prefix, &entry.key) else {
                continue;
            };
            let Some(doc) = self.client.get(&entry.key).await? else {
                continue;
            };
            let (status, _) = match load_status(Some(&doc.content)) {
                Ok(parsed) => parsed,
                Err(err) => {
                    tracing::warn!(
                        key = %entry.key,
                        error = %err,
                        "failed to parse batch status.md; retaining prior run mappings for batch"
                    );
                    for (run_id, prev_batch) in &self.lookup.run_to_batch {
                        if prev_batch == batch {
                            next.run_to_batch.insert(run_id.clone(), prev_batch.clone());
                        }
                    }
                    continue;
                }
            };

            if let Some(lead) = status.triage_lead {
                next.session_to_batch.insert(lead, batch.to_owned());
            }
            for (run_id, run_status) in status.runs {
                if !is_valid_id(&run_id) {
                    tracing::warn!(
                        key = %entry.key,
                        run = %run_id,
                        "ignoring invalid run id in status.md"
                    );
                    continue;
                }
                next.run_to_batch.insert(run_id, batch.to_owned());
                if !is_terminal_run_state(&run_status.state)
                    && let Some(lead) = run_status.lead
                {
                    next.session_to_batch.insert(lead, batch.to_owned());
                }
            }
        }

        self.lookup = next;
        self.last_refresh = Some(Instant::now());
        self.lookup_dirty = false;
        Ok(())
    }

    async fn resolve_batch(&mut self, ev: &OmhEvent) -> Result<Option<String>, MirrorError> {
        let mut refreshed = false;
        if self.lookup_needs_refresh() {
            self.refresh_lookup().await?;
            refreshed = true;
        }

        // Prefer exact run -> batch mapping whenever the event carries a run.
        if let Some(run) = ev.run.as_deref() {
            if let Some(batch) = self.lookup.run_to_batch.get(run) {
                return Ok(Some(batch.clone()));
            }
            // Before falling back to session_to_batch (which could be stale if the
            // run was added to another batch's status.md), refresh once.
            if !refreshed {
                self.refresh_lookup().await?;
                refreshed = true;
                if let Some(batch) = self.lookup.run_to_batch.get(run) {
                    return Ok(Some(batch.clone()));
                }
            }
        }

        if let Some(session) = ev.session.as_deref()
            && let Some(batch) = self.lookup.session_to_batch.get(session)
        {
            return Ok(Some(batch.clone()));
        }

        if !refreshed {
            self.refresh_lookup().await?;
            return Ok(self.lookup_cached(ev));
        }

        Ok(None)
    }

    fn lookup_cached(&self, ev: &OmhEvent) -> Option<String> {
        if let Some(run) = ev.run.as_deref()
            && let Some(batch) = self.lookup.run_to_batch.get(run)
        {
            return Some(batch.clone());
        }
        if let Some(session) = ev.session.as_deref()
            && let Some(batch) = self.lookup.session_to_batch.get(session)
        {
            return Some(batch.clone());
        }
        None
    }

    async fn handle_event(&mut self, ev: &OmhEvent, event_offset: u64) -> Result<(), MirrorError> {
        if ev.event == "unbound" {
            self.lookup_dirty = true;
            return Ok(());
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

        let Some(batch) = self.resolve_batch(ev).await? else {
            return Ok(());
        };
        if !is_valid_id(&batch) {
            tracing::warn!(
                project = %self.project.code,
                batch = %batch,
                run,
                event = %ev.event,
                offset = event_offset,
                "skipping event with invalid batch id"
            );
            return Ok(());
        }

        match ev.event.as_str() {
            "draft" => self.handle_draft(&batch, run, ev).await?,
            "wave_settled" | "alert" | "finished" | "closed" | "approved" | "approval_rejected"
            | "bound" => {
                self.handle_lifecycle_event(&batch, run, ev, event_offset)
                    .await?;
            }
            _ => {}
        }

        Ok(())
    }

    async fn handle_draft(
        &mut self,
        batch: &str,
        run: &str,
        ev: &OmhEvent,
    ) -> Result<(), MirrorError> {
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

        let fm = DraftFrontmatter {
            run: run.to_owned(),
            digest,
            covers,
            updated_at: updated_at.clone(),
        };
        let mirrored = render_mirrored_draft(&fm, &raw_draft)?;
        let draft_key = self
            .project
            .key(&format!("batches/{batch}/drafts/{run}.md"));
        self.client
            .put(&draft_key, &mirrored, Precondition::None)
            .await?;

        self.lookup
            .run_to_batch
            .insert(run.to_owned(), batch.to_owned());

        // Record the run in status.md.
        self.update_run_status(batch, run, "draft", ev).await?;

        // Recompute coverage.md for the batch.
        self.recompute_coverage(batch).await?;
        Ok(())
    }

    async fn handle_lifecycle_event(
        &mut self,
        batch: &str,
        run: &str,
        ev: &OmhEvent,
        event_offset: u64,
    ) -> Result<(), MirrorError> {
        let state = event_to_run_state(&ev.event);
        self.update_run_status(batch, run, state, ev).await?;

        self.lookup
            .run_to_batch
            .insert(run.to_owned(), batch.to_owned());
        if is_terminal_run_state(state) || matches!(ev.event.as_str(), "bound" | "approved") {
            self.lookup_dirty = true;
        }

        let log_filename = event_log_filename(event_offset, run, ev);
        let log_key = self
            .project
            .key(&format!("batches/{batch}/log/{log_filename}"));
        let log_line = format_log_entry(run, ev);
        match self.client.create(&log_key, &log_line).await {
            Ok(_) => {}
            Err(spool_client::Error::Conflict { .. }) => {
                // Already written on a previous attempt; replay is a no-op.
                tracing::debug!(
                    key = %log_key,
                    offset = event_offset,
                    "deduplicated replayed mirror log entry"
                );
            }
            Err(err) => return Err(err.into()),
        }
        Ok(())
    }

    async fn update_run_status(
        &self,
        batch: &str,
        run: &str,
        new_state: &str,
        ev: &OmhEvent,
    ) -> Result<(), MirrorError> {
        let status_key = self.project.key(&format!("batches/{batch}/status.md"));
        let run_id = run.to_owned();
        let state_str = new_state.to_owned();
        let event_name = ev.event.clone();
        let wave = ev.wave;
        let lead = ev.session.clone();
        let at = if ev.at.is_empty() {
            Utc::now().to_rfc3339()
        } else {
            ev.at.clone()
        };

        update_status_md(&self.client, &status_key, |status| {
            let entry = status.runs.entry(run_id.clone()).or_default();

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

            // A `draft` event must never overwrite an execution lead or move a run
            // already past `draft` back to `draft`.
            if event_name == "draft"
                && !entry.state.is_empty()
                && !matches!(entry.state.as_str(), "draft" | "approval_rejected")
            {
                return false;
            }

            // `approval_rejected` (e.g. from a stale or duplicate drop) must not
            // regress a run already in approved/running/alert/terminal state; the
            // event is still recorded in the batch log.
            if event_name == "approval_rejected"
                && matches!(
                    entry.state.as_str(),
                    "approved" | "running" | "alert" | "finished" | "closed" | "cancelled"
                )
            {
                return false;
            }

            // Do not regress a terminal state back to a non-terminal state on replay.
            if is_terminal_run_state(&entry.state) && !is_terminal_run_state(&state_str) {
                return false;
            }

            entry.state = state_str.clone();
            if let Some(w) = wave {
                entry.wave = Some(w);
            }
            entry.last_event = Some(event_name.clone());
            // `lead` is the run's execution lead. `draft` and `approval_rejected` come from the
            // triage session, so they must not set it: an approve would then find that live lead
            // and ignore itself as a duplicate, and cancelling the run would close the triage lead.
            if let Some(ref l) = lead
                && !matches!(event_name.as_str(), "draft" | "approval_rejected")
            {
                entry.lead = Some(l.clone());
            }
            entry.at = Some(at.clone());
            true
        })
        .await?;

        Ok(())
    }

    async fn recompute_coverage(&self, batch: &str) -> Result<(), MirrorError> {
        let status_key = self.project.key(&format!("batches/{batch}/status.md"));
        let doc = self.client.get(&status_key).await?;
        let (status, _) = load_status(doc.as_ref().map(|d| d.content.as_str()))?;

        let drafts_prefix = self.project.key(&format!("batches/{batch}/drafts/"));
        let draft_entries = self.client.list(&drafts_prefix).await?;
        let mut drafts_map: BTreeMap<String, Vec<String>> = BTreeMap::new();

        for entry in draft_entries {
            let Some(doc) = self.client.get(&entry.key).await? else {
                continue;
            };
            if let Some(fm) = parse_draft_frontmatter(&doc.content)? {
                drafts_map.insert(fm.run, fm.covers);
            } else {
                let run_name = entry
                    .key
                    .strip_prefix(&drafts_prefix)
                    .unwrap_or(&entry.key)
                    .trim_end_matches(".md")
                    .to_owned();
                drafts_map.insert(run_name, parse_covers(&doc.content));
            }
        }

        let report = compute_coverage(&status.requests, &drafts_map, &status.decisions);
        let coverage_key = self.project.key(&format!("batches/{batch}/coverage.md"));
        self.client
            .put(&coverage_key, &report.markdown, Precondition::None)
            .await?;
        Ok(())
    }
}

fn extract_batch_from_status_key<'a>(batches_prefix: &str, key: &'a str) -> Option<&'a str> {
    let rest = key.strip_prefix(batches_prefix)?;
    let batch = rest.strip_suffix("/status.md")?;
    if !batch.contains('/') && is_valid_id(batch) {
        Some(batch)
    } else {
        None
    }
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
