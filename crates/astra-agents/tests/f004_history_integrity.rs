/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! F-004: a portable audit artifact must not verify as the complete history
//! just because its own hashes are consistent. These checks pin the anchor:
//! `read_jsonl` takes a checkpoint recorded outside the artifact and refuses a
//! truncated prefix, an emptied file, or a wholesale replacement.
use std::path::PathBuf;

use astra_agents::audit::{
    read_jsonl, AuditCheckpoint, AuditError, AuditEvent, AuditEventKind, AuditLog,
};

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("astra-f004-{name}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn event(seq: u64) -> AuditEvent {
    AuditEvent::new(
        AuditEventKind::ApprovalDecided,
        "run-1",
        format!("req-{seq}"),
        "tab_close",
        format!("checkpoint {seq}"),
    )
}

fn history(len: u64) -> AuditLog {
    let mut log = AuditLog::new();
    for seq in 0..len {
        log.append(&event(seq)).unwrap();
    }
    log
}

fn write_lines(path: &std::path::Path, log: &AuditLog, take: usize) {
    let text = log
        .records()
        .iter()
        .take(take)
        .fold(String::new(), |mut text, record| {
            text.push_str(&record.to_json().unwrap());
            text.push('\n');
            text
        });
    std::fs::write(path, text).unwrap();
}

#[test]
fn the_intact_history_verifies_against_its_checkpoint() {
    let dir = temp_dir("intact");
    let path = dir.join("audit.jsonl");
    let log = history(4);
    log.write_jsonl(&path).unwrap();

    let loaded = read_jsonl(&path, &log.checkpoint()).unwrap();
    assert_eq!(loaded.len(), 4);
    assert_eq!(loaded.records(), log.records());
    assert!(loaded.verify_against(&log.checkpoint()).is_ok());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_truncated_prefix_is_refused_by_the_checkpoint() {
    let dir = temp_dir("truncated");
    let path = dir.join("audit.jsonl");
    let log = history(4);
    let checkpoint = log.checkpoint();
    write_lines(&path, &log, 2);

    assert_eq!(
        read_jsonl(&path, &checkpoint).unwrap_err(),
        AuditError::CheckpointMismatch {
            expected_count: 4,
            expected_hash: checkpoint.terminal_hash.clone(),
            found_count: 2,
            found_hash: log.records()[1].hash.clone(),
        }
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_empty_file_is_refused_by_the_checkpoint() {
    let dir = temp_dir("empty");
    let path = dir.join("audit.jsonl");
    let log = history(4);
    let checkpoint = log.checkpoint();
    std::fs::write(&path, "").unwrap();

    assert!(matches!(
        read_jsonl(&path, &checkpoint),
        Err(AuditError::CheckpointMismatch { found_count: 0, .. })
    ));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_wholesale_replacement_is_refused_by_the_checkpoint() {
    let dir = temp_dir("replaced");
    let path = dir.join("audit.jsonl");
    let log = history(4);
    let checkpoint = log.checkpoint();
    history(1).write_jsonl(&path).unwrap();

    assert!(matches!(
        read_jsonl(&path, &checkpoint),
        Err(AuditError::CheckpointMismatch { found_count: 1, .. })
    ));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_same_length_forgery_is_refused_by_the_checkpoint() {
    let dir = temp_dir("same-length");
    let path = dir.join("audit.jsonl");
    let log = history(4);
    let checkpoint = log.checkpoint();

    // A forger can rebuild a consistent four-record chain from genesis; it is
    // caught only by the terminal hash, which lives outside the artifact.
    let mut forged = AuditLog::new();
    for seq in 0..4u64 {
        forged
            .append(&AuditEvent::new(
                AuditEventKind::ApprovalRequested,
                "run-9",
                format!("req-{seq}"),
                "download",
                format!("forged {seq}"),
            ))
            .unwrap();
    }
    forged.write_jsonl(&path).unwrap();
    assert_eq!(forged.len(), 4);
    assert!(forged.verify().is_ok());

    assert!(matches!(
        read_jsonl(&path, &checkpoint),
        Err(AuditError::CheckpointMismatch { found_count: 4, .. })
    ));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_empty_history_verifies_only_against_an_empty_checkpoint() {
    let dir = temp_dir("empty-history");
    let path = dir.join("audit.jsonl");
    AuditLog::new().write_jsonl(&path).unwrap();

    let checkpoint = AuditLog::new().checkpoint();
    assert_eq!(checkpoint.count, 0);
    assert!(read_jsonl(&path, &checkpoint).is_ok());

    assert!(read_jsonl(&path, &history(1).checkpoint()).is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_interior_edit_still_breaks_the_chain_before_the_checkpoint() {
    let dir = temp_dir("interior");
    let path = dir.join("audit.jsonl");
    let log = history(3);
    let checkpoint = log.checkpoint();
    write_lines(&path, &log, 3);
    let text = std::fs::read_to_string(&path)
        .unwrap()
        .replace("tab_close", "password_export");
    std::fs::write(&path, text).unwrap();

    assert!(matches!(
        read_jsonl(&path, &checkpoint),
        Err(AuditError::ChainBroken { .. })
    ));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_checkpoint_is_transferable_as_json() {
    let log = history(2);
    let checkpoint = log.checkpoint();
    let json = serde_json::to_string(&checkpoint).unwrap();
    let restored: AuditCheckpoint = serde_json::from_str(&json).unwrap();
    assert_eq!(restored, checkpoint);
    assert!(log.verify_against(&restored).is_ok());

    let appended = {
        let mut longer = log.clone();
        longer.append(&event(2)).unwrap();
        longer
    };
    assert!(matches!(
        appended.verify_against(&restored),
        Err(AuditError::CheckpointMismatch { found_count: 3, .. })
    ));
}
