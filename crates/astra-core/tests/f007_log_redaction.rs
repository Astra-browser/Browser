/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! F-007: a secret assignment must be redacted whatever Unicode precedes it.
//! Folding case with `to_lowercase` can change a character's byte length
//! (`İ` is two bytes, `i` plus a combining dot is three), so marker offsets in
//! the folded copy no longer named the same bytes in the source and the value
//! survived. These checks pin one byte-coordinate system from the public
//! redactor through the real daily log file and the diagnostics export.

use std::fs;

use astra_core::diagnostics::{DbIntegrity, DiagnosticsBundle};
use astra_core::logging::{init_logging, redact_text, today_log_path, REDACTED};

/// Prefixes whose lowercase form differs in byte length from the source, plus
/// the `🌟` control that never changed length and was always masked.
const PREFIXES: &[&str] = &["İ ", "İ", "İİ ", "İstanbul ", "İ\u{0307} ", "🌟 "];

#[test]
fn unicode_case_length_change_cannot_hide_a_secret_assignment() {
    for prefix in PREFIXES {
        let input = format!("{prefix}password=PW7-secret");
        let out = redact_text(&input);
        assert!(
            !out.contains("PW7-secret"),
            "secret survived for {prefix:?}: {out:?}"
        );
        assert!(
            out.contains(REDACTED),
            "no redaction for {prefix:?}: {out:?}"
        );
        assert_eq!(
            redact_text(&out),
            out,
            "redaction changed on a second pass for {prefix:?}"
        );
    }
}

#[test]
fn unicode_case_variant_markers_are_still_masked() {
    // The base masked these by coincidence (two `İ` add two folded bytes,
    // `K` removes two inside the marker). Matching a folded copy and mapping
    // the match back keeps them masked instead of dropping them.
    for input in [
        "İİapi_\u{212A}ey=PW7-secret",
        "İİto\u{212A}en=PW7-secret",
        "İİ api_\u{212A}ey=PW7-secret",
    ] {
        let out = redact_text(input);
        assert!(
            !out.contains("PW7-secret"),
            "homoglyph marker leaked for {input:?}: {out:?}"
        );
        assert!(
            out.contains(REDACTED),
            "no redaction for {input:?}: {out:?}"
        );
    }
}

#[test]
fn an_escaped_quote_keeps_the_redacted_json_parseable() {
    // The base skipped this assignment after the U+0130 and left valid JSON
    // that leaked the value. The head masks it; the escaped quote inside the
    // value must stay part of the masked span, not lose its backslash.
    let input = "İ {\"message\":\"password=abc\\\"tail\"}";
    let out = redact_text(input);
    assert!(!out.contains("abc"), "secret survived: {out:?}");
    assert!(out.contains(REDACTED), "no redaction: {out:?}");
    let json = out.trim_start_matches("İ ");
    serde_json::from_str::<serde_json::Value>(json).expect("redacted output must stay valid JSON");
}

#[test]
fn a_bare_bearer_without_a_token_keeps_the_json_parseable() {
    for input in [
        "{\"message\":\"Authorization: Bearer\"}",
        "İ {\"message\":\"Authorization: Bearer\"}",
    ] {
        let out = redact_text(input);
        let json = out.trim_start_matches("İ ");
        serde_json::from_str::<serde_json::Value>(json)
            .unwrap_or_else(|e| panic!("redacted output must stay valid JSON: {out:?}: {e}"));
    }
    let out = redact_text("Bearer \"abc123\"");
    assert!(!out.contains("abc123"), "quoted token survived: {out:?}");
}

#[test]
fn the_real_daily_log_never_receives_the_shifted_secret() {
    for prefix in PREFIXES {
        let dir = tempfile::tempdir().expect("temp log dir");
        let guard = init_logging(dir.path(), "astra").unwrap();
        let secret = "PW7-secret";
        tracing::info!("{prefix}password={secret}");
        drop(guard);

        let content = fs::read_to_string(today_log_path(dir.path(), "astra")).unwrap();
        assert!(
            !content.contains(secret),
            "secret reached the log file for {prefix:?}: {content:?}"
        );
        assert!(
            content.contains(REDACTED),
            "expected redaction in the log file for {prefix:?}"
        );
    }
}

#[test]
fn the_diagnostics_export_never_receives_the_shifted_secret() {
    let secret = "PW7-secret";
    for prefix in PREFIXES {
        let bundle = DiagnosticsBundle {
            version: "0.0.0".to_owned(),
            build: "test".to_owned(),
            generated_at_unix_secs: 0,
            log_tail: vec![format!("{prefix}password={secret}")],
            db: DbIntegrity::NotConfigured,
        };
        let json = bundle.to_redacted_json();
        assert!(
            !json.contains(secret),
            "secret reached the diagnostics export for {prefix:?}: {json:?}"
        );
        assert!(
            json.contains(REDACTED),
            "expected redaction in the export for {prefix:?}: {json:?}"
        );
    }
}
