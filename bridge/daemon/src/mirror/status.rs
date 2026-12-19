//! Structured YAML frontmatter helpers for `status.md` and mirrored `drafts/{run}.md`.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use spool_client::Client;
use thiserror::Error;

use crate::coverage::RequestDecision;
use crate::mirror::MirrorError;

/// Errors returned when loading or updating `status.md`.
#[derive(Debug, Error)]
pub enum StatusError {
    #[error("status.md exists but is missing valid YAML frontmatter")]
    MissingFrontmatter,

    #[error("status.md YAML error: {0}")]
    Yaml(#[from] yaml_serde::Error),

    #[error("spool client error: {0}")]
    Spool(#[from] spool_client::Error),
}

/// Per-run progress entry stored in `status.md` frontmatter under `runs`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunStatus {
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wave: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_event: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved_digest: Option<String>,
}

/// Structured YAML frontmatter of `{project}/batches/{batch}/status.md`.
///
/// Shared between mirroring, intent processing, and health checks.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BatchStatus {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub triage_lead: Option<String>,
    /// Pruned watermark ULID: any intent ULID `<= intent_cursor` was already
    /// processed and pruned from `processed_intents`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent_cursor: Option<String>,
    /// Set of recently processed intent ULIDs (normalized uppercase) above `intent_cursor`.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub processed_intents: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requests: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub decisions: BTreeMap<String, RequestDecision>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub runs: BTreeMap<String, RunStatus>,
}

/// YAML frontmatter written at the top of `{project}/batches/{batch}/drafts/{run}.md`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftFrontmatter {
    pub run: String,
    pub digest: String,
    #[serde(default)]
    pub covers: Vec<String>,
    pub updated_at: String,
}

/// Split a markdown document with leading `---\n...\n---` YAML frontmatter into
/// `(yaml_block, body)`. Returns `None` if no frontmatter is present.
#[must_use]
pub fn split_frontmatter(md: &str) -> Option<(&str, &str)> {
    let after_open = md.strip_prefix("---\n")?;
    if let Some(rest) = after_open.strip_prefix("---") {
        let body = rest
            .strip_prefix('\n')
            .or_else(|| rest.strip_prefix("\r\n"))
            .unwrap_or(rest);
        return Some(("", body));
    }

    let mut offset = 0usize;
    while let Some(pos) = after_open[offset..].find("\n---") {
        let fence_start = offset + pos + 1;
        let after_fence = &after_open[fence_start + 3..];
        if after_fence.is_empty()
            || after_fence.starts_with('\n')
            || after_fence.starts_with("\r\n")
        {
            let yaml = &after_open[..offset + pos];
            let body = after_fence
                .strip_prefix('\n')
                .or_else(|| after_fence.strip_prefix("\r\n"))
                .unwrap_or(after_fence);
            return Some((yaml, body));
        }
        offset = fence_start + 3;
    }
    None
}

fn normalize_status(status: &mut BatchStatus) {
    if let Some(raw_cursor) = status.intent_cursor.take() {
        if let Some(normalized) = crate::intent::parse::normalize_ulid(&raw_cursor) {
            status.intent_cursor = Some(normalized);
        } else {
            tracing::warn!(
                intent_cursor = %raw_cursor,
                "dropping invalid intent_cursor from status.md so batch intents can be rescanned"
            );
        }
    }
}

/// Load `BatchStatus` and markdown body from an optional `status.md` document.
///
/// Distinguishes:
/// - `None` (key absent in spool) -> `Ok((BatchStatus::default(), String::new()))`
/// - `Some(md)` with valid YAML frontmatter -> `Ok((status, body))`
/// - `Some(md)` missing valid frontmatter or with unparsable YAML -> `Err(StatusError)`
///
/// Callers must never overwrite an existing unparsable `status.md` with a default.
pub fn load_status(cur: Option<&str>) -> Result<(BatchStatus, String), StatusError> {
    let Some(md) = cur else {
        return Ok((BatchStatus::default(), String::new()));
    };
    let Some((yaml, body)) = split_frontmatter(md) else {
        return Err(StatusError::MissingFrontmatter);
    };
    let mut status: BatchStatus = yaml_serde::from_str(yaml)?;
    normalize_status(&mut status);
    Ok((status, body.to_owned()))
}

/// Conditionally read-modify-write `{project}/batches/{batch}/status.md`.
///
/// - If `status.md` does not exist yet, passes a default `BatchStatus` to `mutate`.
/// - If `status.md` exists but cannot be parsed, returns `Err(StatusError)` without
///   writing or overwriting the document.
/// - If `mutate` returns `false`, performs no write and returns `Ok(None)`.
/// - Otherwise renders updated YAML frontmatter while preserving the markdown body
///   and writes with optimistic concurrency (`If-Match` / `If-None-Match`).
pub async fn update_status_md<F>(
    client: &Client,
    status_key: &str,
    mut mutate: F,
) -> Result<Option<String>, StatusError>
where
    F: FnMut(&mut BatchStatus) -> bool,
{
    let mut inner_err: Option<StatusError> = None;
    let res = client
        .update(status_key, |cur| {
            let (mut st, body) = match load_status(cur) {
                Ok(parsed) => parsed,
                Err(err) => {
                    inner_err = Some(err);
                    return None;
                }
            };
            if !mutate(&mut st) {
                return None;
            }
            match render_status_yaml(&st, &body) {
                Ok(rendered) => Some(rendered),
                Err(err) => {
                    inner_err = Some(err);
                    None
                }
            }
        })
        .await;

    if let Some(err) = inner_err {
        return Err(err);
    }
    res.map_err(StatusError::Spool)
}

fn render_status_yaml(status: &BatchStatus, body: &str) -> Result<String, StatusError> {
    let yaml = yaml_serde::to_string(status)?;
    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&yaml);
    if !yaml.ends_with('\n') {
        out.push('\n');
    }
    out.push_str("---\n");
    if body.is_empty() {
        out.push_str("\n# Batch Status\n");
    } else {
        out.push_str(body);
    }
    Ok(out)
}

/// Parse `BatchStatus` frontmatter and body from `status.md`.
pub fn parse_status_md(md: &str) -> Result<(BatchStatus, String), MirrorError> {
    let Some((yaml, body)) = split_frontmatter(md) else {
        return Ok((BatchStatus::default(), md.to_owned()));
    };
    let mut status: BatchStatus = yaml_serde::from_str(yaml)?;
    normalize_status(&mut status);
    Ok((status, body.to_owned()))
}

/// Render `status.md` with updated YAML frontmatter and preserved markdown body.
pub fn render_status_md(status: &BatchStatus, body: &str) -> Result<String, MirrorError> {
    let yaml = yaml_serde::to_string(status)?;
    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&yaml);
    if !yaml.ends_with('\n') {
        out.push('\n');
    }
    out.push_str("---\n");
    if body.is_empty() {
        out.push_str("\n# Batch Status\n");
    } else {
        out.push_str(body);
    }
    Ok(out)
}

/// Parse `DraftFrontmatter` from a mirrored draft markdown document.
pub fn parse_draft_frontmatter(md: &str) -> Result<Option<DraftFrontmatter>, MirrorError> {
    let Some((yaml, _)) = split_frontmatter(md) else {
        return Ok(None);
    };
    let fm: DraftFrontmatter = yaml_serde::from_str(yaml)?;
    Ok(Some(fm))
}

/// Render a mirrored draft markdown document with YAML frontmatter + original body.
pub fn render_mirrored_draft(
    fm: &DraftFrontmatter,
    original_body: &str,
) -> Result<String, MirrorError> {
    let yaml = yaml_serde::to_string(fm)?;
    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&yaml);
    if !yaml.ends_with('\n') {
        out.push('\n');
    }
    out.push_str("---\n");
    out.push_str(original_body);
    Ok(out)
}
