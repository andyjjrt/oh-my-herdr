//! `covers:` line parsing and `coverage.md` computation.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

/// Explicit non-draft decision for a request recorded in `status.md`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DecisionState {
    Deferred,
    Rejected,
}

/// Per-request decision entry in `status.md` frontmatter `decisions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestDecision {
    pub state: DecisionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Computed coverage result for a batch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoverageReport {
    pub ok: bool,
    pub errors: Vec<String>,
    pub markdown: String,
}

/// Parse the first `covers:` line (case-insensitive key) from a draft's markdown text.
///
/// Accepts formats such as:
/// - `covers: req-a, req-b`
/// - `covers: [req-a, req-b]`
/// - `covers: []`
/// - `covers:`
#[must_use]
pub fn parse_covers(draft_text: &str) -> Vec<String> {
    for line in draft_text.lines() {
        let trimmed = line.trim();
        let Some((key, rest)) = trimmed.split_once(':') else {
            continue;
        };
        if !key.trim().eq_ignore_ascii_case("covers") {
            continue;
        }
        let val = rest.trim();
        let inner = val
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(val);

        let mut out = Vec::new();
        let mut seen = BTreeSet::new();
        for item in inner.split(',') {
            let id = item.trim().trim_matches('"').trim_matches('\'').trim();
            if !id.is_empty() && seen.insert(id.to_owned()) {
                out.push(id.to_owned());
            }
        }
        return out;
    }
    Vec::new()
}

/// Compute `coverage.md` from a batch's request IDs, each draft's `covers` list,
/// and any explicit `deferred`/`rejected` decisions.
#[must_use]
pub fn compute_coverage(
    requests: &[String],
    drafts: &BTreeMap<String, Vec<String>>,
    decisions: &BTreeMap<String, RequestDecision>,
) -> CoverageReport {
    let known: BTreeSet<&str> = requests.iter().map(String::as_str).collect();
    let mut req_to_runs: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let mut errors = Vec::new();

    for (run, covers) in drafts {
        for req in covers {
            if !known.contains(req.as_str()) {
                errors.push(format!("draft '{run}' covers unknown request '{req}'"));
            } else {
                req_to_runs
                    .entry(req.as_str())
                    .or_default()
                    .push(run.as_str());
            }
        }
    }

    let mut rows = Vec::with_capacity(requests.len());
    for req in requests {
        let runs = req_to_runs.get(req.as_str()).cloned().unwrap_or_default();
        let decision = decisions.get(req);

        match (runs.as_slice(), decision) {
            ([run], None) => {
                rows.push((req.as_str(), "draft".to_owned(), (*run).to_owned()));
            }
            ([], Some(dec)) => {
                let state = match dec.state {
                    DecisionState::Deferred => "deferred",
                    DecisionState::Rejected => "rejected",
                };
                let detail = dec.reason.clone().unwrap_or_default();
                rows.push((req.as_str(), state.to_owned(), detail));
            }
            ([], None) => {
                errors.push(format!("request '{req}' is covered by 0 drafts"));
                rows.push((req.as_str(), "uncovered".to_owned(), String::new()));
            }
            (many, None) => {
                let joined = many.join(", ");
                errors.push(format!(
                    "request '{req}' is covered by multiple drafts: {joined}"
                ));
                rows.push((req.as_str(), "duplicate".to_owned(), joined));
            }
            (some, Some(dec)) => {
                let state = match dec.state {
                    DecisionState::Deferred => "deferred",
                    DecisionState::Rejected => "rejected",
                };
                let joined = some.join(", ");
                errors.push(format!(
                    "request '{req}' is both covered by draft(s) ({joined}) and marked {state}"
                ));
                rows.push((req.as_str(), format!("conflict({state})"), joined));
            }
        }
    }

    let ok = errors.is_empty();
    let mut md = String::new();
    md.push_str("---\n");
    md.push_str(&format!("ok: {ok}\n"));
    md.push_str("---\n\n");
    md.push_str("# Coverage\n\n");
    md.push_str("| Request | Status | Detail |\n");
    md.push_str("| --- | --- | --- |\n");
    for (req, status, detail) in &rows {
        md.push_str(&format!("| {req} | {status} | {detail} |\n"));
    }

    if !errors.is_empty() {
        md.push_str("\n## Errors\n\n");
        for err in &errors {
            md.push_str(&format!("- {err}\n"));
        }
    }

    CoverageReport {
        ok,
        errors,
        markdown: md,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_covers_variants() {
        assert_eq!(
            parse_covers("# Plan\n\ncovers: req-a, req-b\n\nbody"),
            vec!["req-a", "req-b"]
        );
        assert_eq!(
            parse_covers("Covers: [req-1, req-2]"),
            vec!["req-1", "req-2"]
        );
        assert!(parse_covers("COVERS: []").is_empty());
        assert!(parse_covers("covers:").is_empty());
        assert!(parse_covers("# No covers line here").is_empty());
        // First match wins.
        assert_eq!(
            parse_covers("covers: req-first\ncovers: req-second\n"),
            vec!["req-first"]
        );
    }

    #[test]
    fn coverage_exact_and_deferred_is_ok() {
        let reqs = vec!["req-a".into(), "req-b".into(), "req-c".into()];
        let mut drafts = BTreeMap::new();
        drafts.insert("run-1".into(), vec!["req-a".into()]);
        drafts.insert("run-2".into(), vec!["req-b".into()]);
        let mut decisions = BTreeMap::new();
        decisions.insert(
            "req-c".into(),
            RequestDecision {
                state: DecisionState::Deferred,
                reason: Some("next milestone".into()),
            },
        );

        let report = compute_coverage(&reqs, &drafts, &decisions);
        assert!(report.ok);
        assert!(report.errors.is_empty());
        assert!(report.markdown.starts_with("---\nok: true\n---"));
        assert!(report.markdown.contains("| req-a | draft | run-1 |"));
        assert!(
            report
                .markdown
                .contains("| req-c | deferred | next milestone |")
        );
    }

    #[test]
    fn coverage_reports_missing_duplicate_and_unknown() {
        let reqs = vec!["req-a".into(), "req-b".into()];
        let mut drafts = BTreeMap::new();
        drafts.insert("run-1".into(), vec!["req-a".into(), "req-ghost".into()]);
        drafts.insert("run-2".into(), vec!["req-a".into()]);

        let report = compute_coverage(&reqs, &drafts, &BTreeMap::new());
        assert!(!report.ok);
        assert!(report.markdown.starts_with("---\nok: false\n---"));
        assert!(report.errors.iter().any(|e| e.contains("req-ghost")));
        assert!(
            report
                .errors
                .iter()
                .any(|e| e.contains("req-b") && e.contains("0 drafts"))
        );
        assert!(
            report
                .errors
                .iter()
                .any(|e| e.contains("req-a") && e.contains("multiple"))
        );
    }
}
