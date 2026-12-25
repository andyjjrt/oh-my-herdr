//! Structured YAML frontmatter helpers for `{prefix}/status.md` and `{prefix}/drafts/{run}.md`.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use spool_client::Client;
use thiserror::Error;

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

/// Per-submission triage tracking entry stored under `submissions` in `status.md`.
///
/// The front-end plugin reads this map to notify channels on `done` (with `uncovered`)
/// or `failed` (with `reason`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubmissionStatus {
    /// `drafting | done | failed`
    pub state: String,
    #[serde(default)]
    pub lead: Option<String>,
    #[serde(default)]
    pub requests: Vec<String>,
    #[serde(default)]
    pub uncovered: Vec<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub started_at: String,
    #[serde(default)]
    pub updated_at: String,
}

/// Per-request state machine entry stored under `requests` in `status.md`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestStatus {
    /// `unplanned | submitted | in_draft | approved | done | deferred | rejected`
    pub state: String,
    #[serde(default)]
    pub submission: Option<String>,
    #[serde(default)]
    pub run: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub updated_at: String,
}

/// Per-run progress entry stored under `runs` in `status.md` (bridge-internal).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunStatus {
    /// `draft | revising | queued | launching | approved | running | alert | finished | closed | cancelled | gone | approval_rejected`
    pub state: String,
    #[serde(default)]
    pub submission: Option<String>,
    #[serde(default)]
    pub covers: Vec<String>,
    #[serde(default)]
    pub revise_lead: Option<String>,
    #[serde(default)]
    pub lead: Option<String>,
    #[serde(default)]
    pub worktree: Option<String>,
    #[serde(default)]
    pub approved_digest: Option<String>,
    #[serde(default)]
    pub last_event: Option<String>,
    #[serde(default)]
    pub wave: Option<u64>,
    #[serde(default)]
    pub at: Option<String>,
}

/// Structured YAML frontmatter of `{prefix}/status.md`.
///
/// Shared between mirroring, intent processing, and health checks.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectStatus {
    /// Pruned watermark ULID: any intent ULID `<= intent_cursor` was already
    /// processed and pruned from `processed_intents`.
    #[serde(default)]
    pub intent_cursor: Option<String>,
    /// Set of recently processed intent ULIDs (normalized uppercase) above `intent_cursor`.
    #[serde(default)]
    pub processed_intents: BTreeSet<String>,
    #[serde(default)]
    pub submissions: BTreeMap<String, SubmissionStatus>,
    #[serde(default)]
    pub requests: BTreeMap<String, RequestStatus>,
    #[serde(default)]
    pub runs: BTreeMap<String, RunStatus>,
}

/// YAML frontmatter written at the top of `{prefix}/drafts/{run}.md`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftFrontmatter {
    pub run: String,
    pub digest: String,
    #[serde(default)]
    pub covers: Vec<String>,
    #[serde(default)]
    pub submission: Option<String>,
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

fn normalize_status(status: &mut ProjectStatus) {
    if let Some(raw_cursor) = status.intent_cursor.take() {
        if let Some(normalized) = crate::intent::parse::normalize_ulid(&raw_cursor) {
            status.intent_cursor = Some(normalized);
        } else {
            tracing::warn!(
                intent_cursor = %raw_cursor,
                "dropping invalid intent_cursor from status.md so project intents can be rescanned"
            );
        }
    }
}

/// Load `ProjectStatus` and markdown body from an optional `status.md` document.
///
/// Distinguishes:
/// - `None` (key absent in spool) -> `Ok((ProjectStatus::default(), String::new()))`
/// - `Some(md)` with valid YAML frontmatter -> `Ok((status, body))`
/// - `Some(md)` missing valid frontmatter or with unparsable YAML -> `Err(StatusError)`
///
/// Callers must never overwrite an existing unparsable `status.md` with a default.
pub fn load_status(cur: Option<&str>) -> Result<(ProjectStatus, String), StatusError> {
    let Some(md) = cur else {
        return Ok((ProjectStatus::default(), String::new()));
    };
    let Some((yaml, body)) = split_frontmatter(md) else {
        return Err(StatusError::MissingFrontmatter);
    };
    let mut status: ProjectStatus = yaml_serde::from_str(yaml)?;
    normalize_status(&mut status);
    Ok((status, body.to_owned()))
}

/// Conditionally read-modify-write `{prefix}/status.md`.
///
/// - If `status.md` does not exist yet, passes a default `ProjectStatus` to `mutate`.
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
    F: FnMut(&mut ProjectStatus) -> bool,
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
            Some(render_status_yaml(&st, &body))
        })
        .await;

    if let Some(err) = inner_err {
        return Err(err);
    }
    res.map_err(StatusError::Spool)
}

/// Format a YAML scalar string with double quotes (JSON-escaped, valid in both YAML 1.1 and 1.2).
///
/// Always quoting IDs, digests, ULIDs, timestamps, and free-form strings ensures
/// YAML 1.1 readers (such as PyYAML) never coerce values like `12345678`, `123456e1`,
/// `yes`, `no`, `on`, `off`, `true`, `false`, or `null` into numbers or booleans.
#[must_use]
pub fn yaml_quote(s: &str) -> String {
    serde_json::to_string(s).expect("string JSON serialization cannot fail")
}

fn yaml_opt_str(val: Option<&str>) -> String {
    match val {
        Some(s) => yaml_quote(s),
        None => "null".to_owned(),
    }
}

fn yaml_str_list(items: &[String]) -> String {
    if items.is_empty() {
        "[]".to_owned()
    } else {
        let joined: Vec<String> = items.iter().map(|s| yaml_quote(s)).collect();
        format!("[{}]", joined.join(", "))
    }
}

fn render_status_yaml(status: &ProjectStatus, body: &str) -> String {
    let mut out = String::new();
    out.push_str("---\n");

    out.push_str(&format!(
        "intent_cursor: {}\n",
        yaml_opt_str(status.intent_cursor.as_deref())
    ));

    if status.processed_intents.is_empty() {
        out.push_str("processed_intents: []\n");
    } else {
        out.push_str("processed_intents:\n");
        for ulid in &status.processed_intents {
            out.push_str(&format!("  - {}\n", yaml_quote(ulid)));
        }
    }

    if status.submissions.is_empty() {
        out.push_str("submissions: {}\n");
    } else {
        out.push_str("submissions:\n");
        for (id, sub) in &status.submissions {
            out.push_str(&format!("  {}:\n", yaml_quote(id)));
            out.push_str(&format!("    state: {}\n", yaml_quote(&sub.state)));
            out.push_str(&format!(
                "    lead: {}\n",
                yaml_opt_str(sub.lead.as_deref())
            ));
            out.push_str(&format!("    requests: {}\n", yaml_str_list(&sub.requests)));
            out.push_str(&format!(
                "    uncovered: {}\n",
                yaml_str_list(&sub.uncovered)
            ));
            out.push_str(&format!(
                "    reason: {}\n",
                yaml_opt_str(sub.reason.as_deref())
            ));
            out.push_str(&format!(
                "    started_at: {}\n",
                yaml_quote(&sub.started_at)
            ));
            out.push_str(&format!(
                "    updated_at: {}\n",
                yaml_quote(&sub.updated_at)
            ));
        }
    }

    if status.requests.is_empty() {
        out.push_str("requests: {}\n");
    } else {
        out.push_str("requests:\n");
        for (id, req) in &status.requests {
            out.push_str(&format!("  {}:\n", yaml_quote(id)));
            out.push_str(&format!("    state: {}\n", yaml_quote(&req.state)));
            out.push_str(&format!(
                "    submission: {}\n",
                yaml_opt_str(req.submission.as_deref())
            ));
            out.push_str(&format!("    run: {}\n", yaml_opt_str(req.run.as_deref())));
            out.push_str(&format!(
                "    reason: {}\n",
                yaml_opt_str(req.reason.as_deref())
            ));
            out.push_str(&format!(
                "    updated_at: {}\n",
                yaml_quote(&req.updated_at)
            ));
        }
    }

    if status.runs.is_empty() {
        out.push_str("runs: {}\n");
    } else {
        out.push_str("runs:\n");
        for (id, run) in &status.runs {
            out.push_str(&format!("  {}:\n", yaml_quote(id)));
            out.push_str(&format!("    state: {}\n", yaml_quote(&run.state)));
            out.push_str(&format!(
                "    submission: {}\n",
                yaml_opt_str(run.submission.as_deref())
            ));
            out.push_str(&format!("    covers: {}\n", yaml_str_list(&run.covers)));
            out.push_str(&format!(
                "    revise_lead: {}\n",
                yaml_opt_str(run.revise_lead.as_deref())
            ));
            out.push_str(&format!(
                "    lead: {}\n",
                yaml_opt_str(run.lead.as_deref())
            ));
            out.push_str(&format!(
                "    worktree: {}\n",
                yaml_opt_str(run.worktree.as_deref())
            ));
            out.push_str(&format!(
                "    approved_digest: {}\n",
                yaml_opt_str(run.approved_digest.as_deref())
            ));
            out.push_str(&format!(
                "    last_event: {}\n",
                yaml_opt_str(run.last_event.as_deref())
            ));
            match run.wave {
                Some(w) => out.push_str(&format!("    wave: {w}\n")),
                None => out.push_str("    wave: null\n"),
            }
            out.push_str(&format!("    at: {}\n", yaml_opt_str(run.at.as_deref())));
        }
    }

    out.push_str("---\n");
    if body.is_empty() {
        out.push_str("\n# Project Status\n");
    } else {
        out.push_str(body);
    }
    out
}

/// Parse `ProjectStatus` frontmatter and body from `status.md`.
pub fn parse_status_md(md: &str) -> Result<(ProjectStatus, String), MirrorError> {
    let Some((yaml, body)) = split_frontmatter(md) else {
        return Ok((ProjectStatus::default(), md.to_owned()));
    };
    let mut status: ProjectStatus = yaml_serde::from_str(yaml)?;
    normalize_status(&mut status);
    Ok((status, body.to_owned()))
}

/// Render `status.md` with updated YAML frontmatter and preserved markdown body.
pub fn render_status_md(status: &ProjectStatus, body: &str) -> Result<String, MirrorError> {
    Ok(render_status_yaml(status, body))
}

/// Parse `DraftFrontmatter` from a mirrored draft markdown document, verifying
/// that `run`, `digest`, `covers`, `submission`, and `updated_at` are YAML strings
/// (never coerced from numbers or booleans).
pub fn parse_draft_frontmatter(md: &str) -> Result<Option<DraftFrontmatter>, MirrorError> {
    let Some((yaml, _)) = split_frontmatter(md) else {
        return Ok(None);
    };
    let doc: yaml_serde::Value = yaml_serde::from_str(yaml)?;
    let Some(map) = doc.as_mapping() else {
        return Err(MirrorError::Status(StatusError::MissingFrontmatter));
    };
    let require_str = |key: &str| -> Result<String, MirrorError> {
        match map.get(yaml_serde::Value::String(key.to_owned())) {
            Some(yaml_serde::Value::String(s)) => Ok(s.clone()),
            _ => Err(MirrorError::Status(StatusError::MissingFrontmatter)),
        }
    };
    let run = require_str("run")?;
    let digest = require_str("digest")?;
    let updated_at = require_str("updated_at")?;
    let submission = match map.get(yaml_serde::Value::String("submission".to_owned())) {
        None | Some(yaml_serde::Value::Null) => None,
        Some(yaml_serde::Value::String(s)) => Some(s.clone()),
        _ => return Err(MirrorError::Status(StatusError::MissingFrontmatter)),
    };
    let covers = match map.get(yaml_serde::Value::String("covers".to_owned())) {
        None | Some(yaml_serde::Value::Null) => Vec::new(),
        Some(yaml_serde::Value::Sequence(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                match item {
                    yaml_serde::Value::String(s) => out.push(s.clone()),
                    _ => return Err(MirrorError::Status(StatusError::MissingFrontmatter)),
                }
            }
            out
        }
        _ => return Err(MirrorError::Status(StatusError::MissingFrontmatter)),
    };
    Ok(Some(DraftFrontmatter {
        run,
        digest,
        covers,
        submission,
        updated_at,
    }))
}

/// Render a mirrored draft markdown document with quote-safe YAML frontmatter + original body.
pub fn render_mirrored_draft(
    fm: &DraftFrontmatter,
    original_body: &str,
) -> Result<String, MirrorError> {
    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&format!("run: {}\n", yaml_quote(&fm.run)));
    out.push_str(&format!("digest: {}\n", yaml_quote(&fm.digest)));
    out.push_str(&format!("covers: {}\n", yaml_str_list(&fm.covers)));
    out.push_str(&format!(
        "submission: {}\n",
        yaml_opt_str(fm.submission.as_deref())
    ));
    out.push_str(&format!("updated_at: {}\n", yaml_quote(&fm.updated_at)));
    out.push_str("---\n");
    out.push_str(original_body);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_status_and_quotes_yaml_1_1_scalars() {
        let mut st = ProjectStatus {
            intent_cursor: Some("01JFA000000000000000000001".into()),
            ..Default::default()
        };
        st.processed_intents
            .insert("01JFA000000000000000000002".into());
        st.submissions.insert(
            "01JFA000000000000000000002".into(),
            SubmissionStatus {
                state: "drafting".into(),
                lead: Some("hc:t1".into()),
                requests: vec!["yes".into(), "12345678".into()],
                uncovered: vec![],
                reason: None,
                started_at: "2026-12-20T15:00:00Z".into(),
                updated_at: "2026-12-20T15:00:00Z".into(),
            },
        );
        st.requests.insert(
            "yes".into(),
            RequestStatus {
                state: "deferred".into(),
                submission: None,
                run: None,
                reason: Some("later".into()),
                updated_at: "2026-12-20T15:00:00Z".into(),
            },
        );
        st.runs.insert(
            "123456e1".into(),
            RunStatus {
                state: "draft".into(),
                submission: Some("01JFA000000000000000000002".into()),
                covers: vec!["12345678".into()],
                approved_digest: Some("00000001".into()),
                ..Default::default()
            },
        );

        let md = render_status_md(&st, "\nCustom body\n").unwrap();
        assert!(md.contains("approved_digest: \"00000001\""));
        assert!(md.contains("\"yes\":"));
        assert!(md.contains("\"123456e1\":"));
        assert!(md.contains("\nCustom body\n"));

        let (parsed, body) = load_status(Some(&md)).unwrap();
        assert_eq!(parsed, st);
        assert_eq!(body, "\nCustom body\n");
    }

    #[test]
    fn mirrored_draft_quotes_digest_and_round_trips() {
        let fm = DraftFrontmatter {
            run: "20261220-fix".into(),
            digest: "12345678".into(),
            covers: vec!["no".into(), "req-1".into()],
            submission: Some("01JFA000000000000000000001".into()),
            updated_at: "2026-12-20T15:01:00Z".into(),
        };
        let md = render_mirrored_draft(&fm, "# Title\n\nbody\n").unwrap();
        assert!(md.contains("digest: \"12345678\"\n"));
        assert!(md.contains("covers: [\"no\", \"req-1\"]\n"));
        let parsed = parse_draft_frontmatter(&md).unwrap().unwrap();
        assert_eq!(parsed, fm);
    }

    #[test]
    fn rejects_unquoted_numeric_digest_in_draft_frontmatter() {
        let bad = "---\nrun: r1\ndigest: 12345678\ncovers: []\nupdated_at: \"2026-12-20T00:00:00Z\"\n---\nbody\n";
        assert!(parse_draft_frontmatter(bad).is_err());
    }
}
