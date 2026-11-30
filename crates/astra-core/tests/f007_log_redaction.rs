/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! F-007: a secret assignment must be redacted whatever Unicode precedes it.
//! Folding case with `to_lowercase` can change a character's byte length
//! (`İ` is two bytes, `i` plus a combining dot is three), so marker offsets in
//! the folded copy no longer named the same bytes in the source and the value
//! survived. These checks pin one byte-coordinate system from the public
//! redactor through the real daily log file.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use astra_core::logging::{init_logging, redact_text, today_log_path, REDACTED};

/// Prefixes whose lowercase form differs in byte length from the source, plus
/// the `🌟` control that never changed length and was always masked.
const PREFIXES: &[&str] = &["İ ", "İ", "İİ ", "İstanbul ", "İ\u{0307} ", "🌟 "];

fn temp_dir(tag: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!("astra-f007-{tag}-{nonce}"))
}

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
fn the_real_daily_log_never_receives_the_shifted_secret() {
    for prefix in PREFIXES {
        let dir = temp_dir("log");
        let guard = init_logging(&dir, "astra").unwrap();
        let secret = "PW7-secret";
        tracing::info!("{prefix}password={secret}");
        drop(guard);

        let path = today_log_path(&dir, "astra");
        let content = fs::read_to_string(&path).unwrap();
        assert!(
            !content.contains(secret),
            "secret reached the log file for {prefix:?}: {content:?}"
        );
        assert!(
            content.contains(REDACTED),
            "expected redaction in the log file for {prefix:?}"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
