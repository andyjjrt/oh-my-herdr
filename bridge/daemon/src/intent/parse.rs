//! Intent YAML frontmatter parsing, kind whitelisting, and strict ID/digest/path validation (v2).

use std::collections::BTreeSet;

use yaml_serde::Value;

use crate::mirror::status::split_frontmatter;

/// Whitelisted and validated intent actions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValidatedIntent {
    Triage { requests: Vec<String> },
    Revise { run: String, feedback: String },
    Approve { run: String, digest: String },
    Cancel { run: String },
}

/// Validate and normalize a 26-character Crockford Base32 ULID.
///
/// Accepts uppercase or lowercase Crockford Base32 (`0-9`, `A-H`, `J-K`, `M-N`,
/// `P-T`, `V-Z`; excludes `I`, `L`, `O`, `U`), requiring the first character to
/// be `0..=7` so the 128-bit value cannot overflow. Returns the normalized
/// uppercase ULID, or `None` if invalid.
#[must_use]
pub fn normalize_ulid(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    if bytes.len() != 26 {
        return None;
    }
    let first = bytes[0].to_ascii_uppercase();
    if !matches!(first, b'0'..=b'7') {
        return None;
    }
    let mut out = String::with_capacity(26);
    for &b in bytes {
        let up = b.to_ascii_uppercase();
        crockford_val(up)?;
        out.push(char::from(up));
    }
    Some(out)
}

/// Decode the 48-bit Unix millisecond timestamp from a valid (uppercase or
/// lowercase) 26-character Crockford Base32 ULID.
#[must_use]
pub fn ulid_timestamp_ms(s: &str) -> Option<u64> {
    let norm = normalize_ulid(s)?;
    let mut ms: u64 = 0;
    for &b in &norm.as_bytes()[..10] {
        ms = (ms << 5) | u64::from(crockford_val(b)?);
    }
    Some(ms)
}

fn crockford_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'A'..=b'H' => Some(b - b'A' + 10),
        b'J'..=b'K' => Some(b - b'J' + 18),
        b'M'..=b'N' => Some(b - b'M' + 20),
        b'P'..=b'T' => Some(b - b'P' + 22),
        b'V'..=b'Z' => Some(b - b'V' + 27),
        _ => None,
    }
}

/// Validate an identifier (`project`, `run`, `request`, feedback path segment) against
/// `^[A-Za-z0-9._-]{1,80}$` (rejecting `.` and `..`).
#[must_use]
pub fn is_valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 80
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Validate an 8-character lowercase hex draft digest (`^[0-9a-f]{8}$`).
#[must_use]
pub fn is_valid_digest(s: &str) -> bool {
    s.len() == 8
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

/// Validate that `feedback_key` lives strictly under `{project_prefix}/feedback/`.
#[must_use]
pub fn is_valid_feedback_key(project_prefix: &str, feedback_key: &str) -> bool {
    let expected_prefix = if project_prefix.is_empty() {
        "feedback/".to_owned()
    } else {
        format!("{project_prefix}/feedback/")
    };
    let Some(rest) = feedback_key.strip_prefix(&expected_prefix) else {
        return false;
    };
    if rest.is_empty() || rest.starts_with('/') || rest.ends_with('/') {
        return false;
    }
    rest.split('/').all(is_valid_id)
}

fn get_strict_str<'a>(map: &'a yaml_serde::Mapping, key: &str) -> Result<Option<&'a str>, String> {
    let Some(val) = map.get(Value::String(key.to_owned())) else {
        return Ok(None);
    };
    match val {
        Value::Null => Ok(None),
        Value::String(s) => Ok(Some(s.as_str())),
        _ => Err(format!("field '{key}' must be a YAML string")),
    }
}

fn get_strict_str_list(
    map: &yaml_serde::Mapping,
    key: &str,
) -> Result<Option<Vec<String>>, String> {
    let Some(val) = map.get(Value::String(key.to_owned())) else {
        return Ok(None);
    };
    match val {
        Value::Null => Ok(None),
        Value::Sequence(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                match item {
                    Value::String(s) => out.push(s.clone()),
                    _ => {
                        return Err(format!("field '{key}' must contain only YAML strings"));
                    }
                }
            }
            Ok(Some(out))
        }
        _ => Err(format!("field '{key}' must be a YAML list of strings")),
    }
}

/// Parse and validate a v2 intent markdown document for `project_prefix`.
pub fn parse_intent(md: &str, project_prefix: &str) -> Result<ValidatedIntent, String> {
    let Some((yaml, _body)) = split_frontmatter(md) else {
        return Err("intent file is missing YAML frontmatter".into());
    };
    let doc: Value =
        yaml_serde::from_str(yaml).map_err(|e| format!("invalid intent frontmatter YAML: {e}"))?;
    let map = doc
        .as_mapping()
        .ok_or_else(|| "intent frontmatter must be a YAML mapping".to_owned())?;

    let kind = get_strict_str(map, "kind")?
        .ok_or_else(|| "intent frontmatter missing 'kind'".to_owned())?;

    match kind {
        "triage" => {
            let raw_requests = get_strict_str_list(map, "requests")?
                .ok_or_else(|| "triage intent missing 'requests' list".to_owned())?;
            if raw_requests.is_empty() {
                return Err("triage intent 'requests' list must not be empty".into());
            }
            let mut deduped = Vec::with_capacity(raw_requests.len());
            let mut seen = BTreeSet::new();
            for req in raw_requests {
                if !is_valid_id(&req) {
                    return Err(format!("invalid request id '{req}'"));
                }
                if seen.insert(req.clone()) {
                    deduped.push(req);
                }
            }
            Ok(ValidatedIntent::Triage { requests: deduped })
        }
        "revise" => {
            let run = get_strict_str(map, "run")?
                .ok_or_else(|| "revise intent missing 'run'".to_owned())?
                .to_owned();
            if !is_valid_id(&run) {
                return Err(format!("invalid run id '{run}'"));
            }
            let feedback = get_strict_str(map, "feedback")?
                .ok_or_else(|| "revise intent missing 'feedback' key".to_owned())?
                .to_owned();
            if !is_valid_feedback_key(project_prefix, &feedback) {
                return Err(format!(
                    "feedback key '{feedback}' must be under '{project_prefix}/feedback/'"
                ));
            }
            Ok(ValidatedIntent::Revise { run, feedback })
        }
        "approve" => {
            let run = get_strict_str(map, "run")?
                .ok_or_else(|| "approve intent missing 'run'".to_owned())?
                .to_owned();
            if !is_valid_id(&run) {
                return Err(format!("invalid run id '{run}'"));
            }
            let digest = get_strict_str(map, "digest")?
                .ok_or_else(|| "approve intent missing 'digest'".to_owned())?
                .to_owned();
            if !is_valid_digest(&digest) {
                return Err(format!("invalid digest '{digest}'"));
            }
            Ok(ValidatedIntent::Approve { run, digest })
        }
        "cancel" => {
            let run = get_strict_str(map, "run")?
                .ok_or_else(|| "cancel intent missing required 'run'".to_owned())?
                .to_owned();
            if !is_valid_id(&run) {
                return Err(format!("invalid run id '{run}'"));
            }
            Ok(ValidatedIntent::Cancel { run })
        }
        other => Err(format!("intent kind '{other}' is not whitelisted")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_whitelisted_kinds_dedups_triage_and_rejects_others() {
        let triage = "---\nkind: triage\nrequests: [req-1, req-2, req-1]\nrequester_session: discord/1:2:3\n---\nignored body\n";
        assert_eq!(
            parse_intent(triage, "omh/proj").unwrap(),
            ValidatedIntent::Triage {
                requests: vec!["req-1".into(), "req-2".into()],
            }
        );

        let revise = "---\nkind: revise\nrun: r1\nfeedback: omh/proj/feedback/r1-01J.md\n---\n";
        assert_eq!(
            parse_intent(revise, "omh/proj").unwrap(),
            ValidatedIntent::Revise {
                run: "r1".into(),
                feedback: "omh/proj/feedback/r1-01J.md".into(),
            }
        );

        let approve = "---\nkind: approve\nrun: r1\ndigest: \"12345678\"\n---\n";
        assert_eq!(
            parse_intent(approve, "omh/proj").unwrap(),
            ValidatedIntent::Approve {
                run: "r1".into(),
                digest: "12345678".into(),
            }
        );

        let cancel = "---\nkind: cancel\nrun: r1\n---\n";
        assert_eq!(
            parse_intent(cancel, "omh/proj").unwrap(),
            ValidatedIntent::Cancel { run: "r1".into() }
        );

        // Cancel without run is rejected in v2.
        let cancel_no_run = "---\nkind: cancel\n---\n";
        assert!(parse_intent(cancel_no_run, "omh/proj").is_err());

        // Unquoted numeric digest is rejected by strict YAML typing.
        let unquoted_digest = "---\nkind: approve\nrun: r1\ndigest: 12345678\n---\n";
        assert!(parse_intent(unquoted_digest, "omh/proj").is_err());

        let evil = "---\nkind: exec_shell\n---\n";
        assert!(parse_intent(evil, "omh/proj").is_err());

        let bad_feedback = "---\nkind: revise\nrun: r1\nfeedback: omh/other/feedback/01.md\n---\n";
        assert!(parse_intent(bad_feedback, "omh/proj").is_err());

        let escape_feedback =
            "---\nkind: revise\nrun: r1\nfeedback: omh/proj/feedback/../x.md\n---\n";
        assert!(parse_intent(escape_feedback, "omh/proj").is_err());

        let bad_digest = "---\nkind: approve\nrun: r1\ndigest: NOTHEX!!\n---\n";
        assert!(parse_intent(bad_digest, "omh/proj").is_err());
    }

    #[test]
    fn validates_and_normalizes_ulids() {
        assert_eq!(
            normalize_ulid("01arz3ndektsv4rrffq69g5fav").as_deref(),
            Some("01ARZ3NDEKTSV4RRFFQ69G5FAV")
        );
        assert_eq!(
            normalize_ulid("01ARZ3NDEKTSV4RRFFQ69G5FAV").as_deref(),
            Some("01ARZ3NDEKTSV4RRFFQ69G5FAV")
        );
        assert_eq!(
            ulid_timestamp_ms("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
            Some(1_469_922_850_259)
        );
        assert_eq!(ulid_timestamp_ms("00000000010000000000000000"), Some(1));
        assert_eq!(ulid_timestamp_ms("00000000100000000000000000"), Some(32));
        assert_eq!(
            ulid_timestamp_ms("7ZZZZZZZZZ0000000000000000"),
            Some((1u64 << 48) - 1)
        );
        assert_eq!(normalize_ulid("README"), None);
        assert_eq!(normalize_ulid("01AAA"), None);
        assert_eq!(normalize_ulid("01ARZ3NDEKTSV4RRFFQ69G5FAI"), None);
        assert_eq!(normalize_ulid("01ARZ3NDEKTSV4RRFFQ69G5FAL"), None);
        assert_eq!(normalize_ulid("01ARZ3NDEKTSV4RRFFQ69G5FAO"), None);
        assert_eq!(normalize_ulid("01ARZ3NDEKTSV4RRFFQ69G5FAU"), None);
        assert_eq!(normalize_ulid("81ARZ3NDEKTSV4RRFFQ69G5FAV"), None);
    }
}
