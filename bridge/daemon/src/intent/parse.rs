//! Intent YAML frontmatter parsing, kind whitelisting, and strict ID/digest/path validation.

use serde::Deserialize;

use crate::mirror::status::split_frontmatter;

/// Whitelisted and validated intent actions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValidatedIntent {
    Triage {
        requests: Vec<String>,
    },
    Revise {
        run: String,
        feedback: String,
    },
    Approve {
        run: String,
        digest: String,
    },
    Cancel {
        /// `Some(run)` cancels a single run; `None` cancels the entire batch.
        run: Option<String>,
    },
}

#[derive(Debug, Deserialize)]
struct RawIntent {
    kind: String,
    #[serde(default)]
    requests: Option<Vec<String>>,
    #[serde(default)]
    run: Option<String>,
    #[serde(default)]
    digest: Option<String>,
    #[serde(default)]
    feedback: Option<String>,
    #[serde(default)]
    batch: Option<String>,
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

/// Validate an identifier (`batch`, `run`, `request` id) against `^[A-Za-z0-9._-]{1,80}$`
/// (rejecting `.` and `..`).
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

/// Validate that `feedback_key` lives strictly under the same batch's `feedback/` prefix.
#[must_use]
pub fn is_valid_feedback_key(project_prefix: &str, batch: &str, feedback_key: &str) -> bool {
    let expected_prefix = if project_prefix.is_empty() {
        format!("batches/{batch}/feedback/")
    } else {
        format!("{project_prefix}/batches/{batch}/feedback/")
    };
    let Some(rest) = feedback_key.strip_prefix(&expected_prefix) else {
        return false;
    };
    if rest.is_empty() || rest.starts_with('/') || rest.ends_with('/') {
        return false;
    }
    rest.split('/').all(is_valid_id)
}

/// Parse and validate an intent markdown document for `(project_prefix, batch)`.
pub fn parse_intent(
    md: &str,
    project_prefix: &str,
    batch: &str,
) -> Result<ValidatedIntent, String> {
    if !is_valid_id(batch) {
        return Err(format!("invalid batch id '{batch}'"));
    }

    let Some((yaml, _body)) = split_frontmatter(md) else {
        return Err("intent file is missing YAML frontmatter".into());
    };
    let raw: RawIntent =
        yaml_serde::from_str(yaml).map_err(|e| format!("invalid intent frontmatter YAML: {e}"))?;

    if let Some(ref declared_batch) = raw.batch
        && declared_batch != batch
    {
        return Err(format!(
            "intent batch '{declared_batch}' does not match path batch '{batch}'"
        ));
    }

    match raw.kind.as_str() {
        "triage" => {
            let requests = raw
                .requests
                .ok_or_else(|| "triage intent missing 'requests' list".to_owned())?;
            if requests.is_empty() {
                return Err("triage intent 'requests' list must not be empty".into());
            }
            for req in &requests {
                if !is_valid_id(req) {
                    return Err(format!("invalid request id '{req}'"));
                }
            }
            Ok(ValidatedIntent::Triage { requests })
        }
        "revise" => {
            let run = raw
                .run
                .ok_or_else(|| "revise intent missing 'run'".to_owned())?;
            if !is_valid_id(&run) {
                return Err(format!("invalid run id '{run}'"));
            }
            let feedback = raw
                .feedback
                .ok_or_else(|| "revise intent missing 'feedback' key".to_owned())?;
            if !is_valid_feedback_key(project_prefix, batch, &feedback) {
                return Err(format!(
                    "feedback key '{feedback}' must be under batch '{batch}' feedback/"
                ));
            }
            Ok(ValidatedIntent::Revise { run, feedback })
        }
        "approve" => {
            let run = raw
                .run
                .ok_or_else(|| "approve intent missing 'run'".to_owned())?;
            if !is_valid_id(&run) {
                return Err(format!("invalid run id '{run}'"));
            }
            let digest = raw
                .digest
                .ok_or_else(|| "approve intent missing 'digest'".to_owned())?;
            if !is_valid_digest(&digest) {
                return Err(format!("invalid digest '{digest}'"));
            }
            Ok(ValidatedIntent::Approve { run, digest })
        }
        "cancel" => {
            if let Some(ref run) = raw.run
                && !is_valid_id(run)
            {
                return Err(format!("invalid run id '{run}'"));
            }
            Ok(ValidatedIntent::Cancel { run: raw.run })
        }
        other => Err(format!("intent kind '{other}' is not whitelisted")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_whitelisted_kinds_and_rejects_others() {
        let triage = "---\nkind: triage\nrequests: [req-1, req-2]\n---\nignored body\n";
        assert_eq!(
            parse_intent(triage, "omh", "b1").unwrap(),
            ValidatedIntent::Triage {
                requests: vec!["req-1".into(), "req-2".into()],
            }
        );

        let evil = "---\nkind: exec_shell\n---\n";
        assert!(parse_intent(evil, "omh", "b1").is_err());

        let bad_feedback =
            "---\nkind: revise\nrun: r1\nfeedback: omh/batches/b2/feedback/01.md\n---\n";
        assert!(parse_intent(bad_feedback, "omh", "b1").is_err());

        let bad_digest = "---\nkind: approve\nrun: r1\ndigest: NOTHEX!!\n---\n";
        assert!(parse_intent(bad_digest, "omh", "b1").is_err());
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
        // Verify 48-bit millisecond timestamp decoding.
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
        // Reject non-ULIDs: README, too short, excluded letters I/L/O/U, first char > 7.
        assert_eq!(normalize_ulid("README"), None);
        assert_eq!(normalize_ulid("01AAA"), None);
        assert_eq!(normalize_ulid("01ARZ3NDEKTSV4RRFFQ69G5FAI"), None); // I
        assert_eq!(normalize_ulid("01ARZ3NDEKTSV4RRFFQ69G5FAL"), None); // L
        assert_eq!(normalize_ulid("01ARZ3NDEKTSV4RRFFQ69G5FAO"), None); // O
        assert_eq!(normalize_ulid("01ARZ3NDEKTSV4RRFFQ69G5FAU"), None); // U
        assert_eq!(normalize_ulid("81ARZ3NDEKTSV4RRFFQ69G5FAV"), None); // first > 7
    }
}
