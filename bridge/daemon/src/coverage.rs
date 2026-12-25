//! `covers:` line parsing for mirrored drafts.

use std::collections::BTreeSet;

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
        // First match wins, duplicates removed, quotes stripped.
        assert_eq!(
            parse_covers("covers: \"req-first\", 'req-first', req-second\ncovers: req-third\n"),
            vec!["req-first", "req-second"]
        );
    }
}
