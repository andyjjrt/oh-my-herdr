//! 32-bit FNV-1a draft digest matching `core/plan.ts:draftDigest`.

const FNV_OFFSET_BASIS: u32 = 0x811c_9dc5;
const FNV_PRIME: u32 = 0x0100_0193;

/// Match JavaScript `String.prototype.trim()` whitespace (Unicode `White_Space`,
/// line terminators, and BOM `U+FEFF`). Unlike Rust's `char::is_whitespace`, JS does
/// not treat NEL `U+0085` as whitespace.
fn is_js_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{0085}') || c == '\u{FEFF}'
}

/// Compute the 8-character lowercase hex FNV-1a digest of `text.trim()` iterated
/// by Unicode code point, identical to `core/plan.ts:271-278`.
#[must_use]
pub fn draft_digest(text: &str) -> String {
    let trimmed = text.trim_matches(is_js_whitespace);
    let mut h = FNV_OFFSET_BASIS;
    for ch in trimmed.chars() {
        h ^= ch as u32;
        h = h.wrapping_mul(FNV_PRIME);
    }
    format!("{h:08x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Test vectors computed directly by running `bun -e` against `core/plan.ts:draftDigest`.
    #[test]
    fn matches_ts_draft_digest_vectors() {
        let cases = [
            ("", "811c9dc5"),
            ("a", "e40c292c"),
            ("  # Hi\n\nbody\n", "b8d1e9b9"),
            ("中文 ✓ 😀", "a9fb78ac"),
            ("\u{FEFF}hello\u{2028}", "4f9f2cab"),
            ("\u{0085}x\u{0085}", "f1c13cd7"),
        ];
        for (input, expected) in cases {
            assert_eq!(
                draft_digest(input),
                expected,
                "digest mismatch for {input:?}"
            );
        }
    }
}
