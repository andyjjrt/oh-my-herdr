//! Safe git worktree management (confined to `worktree_root`) and draft `owns` overlap checks.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use thiserror::Error;

/// Errors returned by worktree operations.
#[derive(Debug, Error)]
pub enum WorktreeError {
    #[error("invalid worktree run id '{0}'")]
    InvalidRunId(String),

    #[error("worktree path escapes configured worktree_root: {0}")]
    PathEscape(PathBuf),

    #[error("git worktree command failed: {0}")]
    Git(String),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

/// Validate a run ID safe for a single directory component and git branch suffix.
#[must_use]
pub fn is_safe_run_id(run: &str) -> bool {
    !run.is_empty()
        && run.len() <= 80
        && run != "."
        && run != ".."
        && run
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Create (or reuse) a git worktree at `<worktree_root>/<run>` on branch `omh/<run>`.
///
/// Refuses any `run` that could escape `worktree_root`.
pub fn ensure_worktree(
    repo: &Path,
    worktree_root: &Path,
    run: &str,
) -> Result<PathBuf, WorktreeError> {
    if !is_safe_run_id(run) {
        return Err(WorktreeError::InvalidRunId(run.to_owned()));
    }

    fs::create_dir_all(worktree_root)?;
    let canonical_root = fs::canonicalize(worktree_root)?;
    let target = canonical_root.join(run);

    if target.parent() != Some(canonical_root.as_path()) || !target.starts_with(&canonical_root) {
        return Err(WorktreeError::PathEscape(target));
    }

    if target.exists() {
        let canonical_target = fs::canonicalize(&target)?;
        if !canonical_target.starts_with(&canonical_root) {
            return Err(WorktreeError::PathEscape(canonical_target));
        }
        return Ok(canonical_target);
    }

    let branch = format!("omh/{run}");
    let out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["worktree", "add"])
        .arg(&target)
        .args(["-b", &branch])
        .output()?;

    if out.status.success() {
        return Ok(target);
    }

    // If the branch already exists, attach the worktree to the existing branch.
    let retry = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["worktree", "add"])
        .arg(&target)
        .arg(&branch)
        .output()?;

    if retry.status.success() {
        return Ok(target);
    }

    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    let retry_err = String::from_utf8_lossy(&retry.stderr).trim().to_owned();
    Err(WorktreeError::Git(format!("{stderr}; retry: {retry_err}")))
}

/// Parse owned file/directory paths from any `owns:` or `files:` lines in a draft.
///
/// Pre-approval drafts do not have `plan.json` yet, so the bridge checks simple
/// `owns: path/a, path/b` or `files: [path/a, path/b]` lines if present.
#[must_use]
pub fn parse_owns(draft_text: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for line in draft_text.lines() {
        let trimmed = line.trim();
        let Some((key, rest)) = trimmed.split_once(':') else {
            continue;
        };
        let key_trim = key.trim();
        if !(key_trim.eq_ignore_ascii_case("owns") || key_trim.eq_ignore_ascii_case("files")) {
            continue;
        }
        let val = rest.trim();
        let inner = val
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(val);
        for item in inner.split(',') {
            let norm = item
                .trim()
                .trim_matches('"')
                .trim_matches('\'')
                .trim_matches('`')
                .trim_start_matches("./")
                .trim_end_matches('/')
                .to_owned();
            if !norm.is_empty() {
                out.insert(norm);
            }
        }
    }
    out
}

/// Returns `true` if two `owns` path sets overlap (exact match or directory prefix).
#[must_use]
pub fn owns_overlap(a: &BTreeSet<String>, b: &BTreeSet<String>) -> bool {
    for pa in a {
        for pb in b {
            if pa == pb
                || pa
                    .strip_prefix(pb.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
                || pb
                    .strip_prefix(pa.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
            {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_escaping_run_ids() {
        assert!(!is_safe_run_id(".."));
        assert!(!is_safe_run_id("../evil"));
        assert!(!is_safe_run_id("a/b"));
        assert!(!is_safe_run_id(""));
        assert!(is_safe_run_id("20261219-feat-a"));
    }

    #[test]
    fn parses_owns_and_detects_overlap() {
        let a = parse_owns("# Plan\nowns: src/http, Cargo.toml\n");
        let b = parse_owns("# Plan\nfiles: [src/http/mod.rs]\n");
        let c = parse_owns("# Plan\nowns: src/store\n");

        assert!(owns_overlap(&a, &b));
        assert!(!owns_overlap(&a, &c));
        assert!(!owns_overlap(&a, &BTreeSet::new()));
    }
}
