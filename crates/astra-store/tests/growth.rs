// Bounded store growth over repeated sessions (kyoiske/astra#124).
//
// One simulated session opens and closes tabs, writes history, upserts notes,
// records memories, saves a session snapshot and writes a bookmark and a
// setting. Every session's allocation is bounded, so running N of them must
// stay within the recorded per-table and file-size bounds below. A deliberate
// leak is checked to prove the report names the table that grew.

use astra_store::Store;
use proptest::prelude::*;
use std::collections::BTreeMap;
use std::path::Path;

/// Recorded size bound: a compacted database for the largest workload in the
/// property strategy stays under this.
const DB_FILE_BOUND_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Clone, Debug)]
struct Workload {
    sessions: usize,
    tabs: usize,
    visits: usize,
    notes: usize,
    memories: usize,
    /// One extra tab per session that is never removed: the deliberate leak.
    leak: bool,
}

fn simulated_session(
    store: &Store,
    workload: &Workload,
    session: usize,
    space_id: i64,
    folder_id: i64,
) {
    let mut opened = Vec::with_capacity(workload.tabs + usize::from(workload.leak));
    for index in 0..workload.tabs {
        let id = format!("tab-{session}-{index}");
        let in_folder = if index % 2 == 0 {
            Some(folder_id)
        } else {
            None
        };
        store
            .tab_place(
                Some(space_id),
                in_folder,
                &id,
                &format!("https://site-{index}.example/"),
                "Tab",
                false,
                i64::try_from(index).unwrap(),
            )
            .unwrap();
        opened.push(id);
    }
    if workload.leak {
        let id = format!("leak-{session}");
        store
            .tab_place(
                Some(space_id),
                None,
                &id,
                "https://leak.example/",
                "Leak",
                false,
                0,
            )
            .unwrap();
        opened.push(id);
    }
    for visit in 0..workload.visits {
        store
            .history_add_in_space(
                &format!("https://site-{}.example/p?n={visit}", visit % 8),
                "Tab",
                i64::try_from(session * workload.visits + visit).unwrap(),
                Some(space_id),
            )
            .unwrap();
    }
    for note in 0..workload.notes {
        store
            .note_upsert(
                &format!("notes/{note}.md"),
                &format!("hash-{session}-{note}"),
                i64::try_from(session).unwrap(),
                "Note",
            )
            .unwrap();
    }
    for memory in 0..workload.memories {
        store
            .memory_put("global", &format!("memory {session}-{memory}"))
            .unwrap();
    }
    store.session_save("win-1", "{\"tabs\":[]}").unwrap();
    store
        .bookmark_add(
            &format!("https://book-{}.example/", session % 4),
            "Bookmark",
            i64::try_from(session).unwrap(),
        )
        .unwrap();
    store
        .setting_set(
            "theme",
            if session.is_multiple_of(2) {
                "dark"
            } else {
                "light"
            },
        )
        .unwrap();
    // Closing a tab soft-deletes it; the row count below includes both halves.
    for id in opened {
        store.tab_remove(&id).unwrap();
    }
}

fn table_counts(store: &Store) -> BTreeMap<String, u64> {
    let json = store.export_json().unwrap();
    let value: serde_json::Value = serde_json::from_str(&json).unwrap();
    let tables = value["tables"].as_object().expect("export has tables");
    tables
        .iter()
        .map(|(name, rows)| {
            (
                name.clone(),
                u64::try_from(rows.as_array().map_or(0, Vec::len)).unwrap(),
            )
        })
        .collect()
}

fn expected_bounds(workload: &Workload) -> BTreeMap<String, u64> {
    let sessions = workload.sessions as u64;
    let leak = u64::from(workload.leak);
    let mut bounds = BTreeMap::new();
    bounds.insert("profiles".to_owned(), 1);
    bounds.insert("spaces".to_owned(), 1);
    bounds.insert("folders".to_owned(), 1);
    bounds.insert(
        "tabs_org".to_owned(),
        sessions * (workload.tabs as u64 + leak),
    );
    bounds.insert("history".to_owned(), sessions * workload.visits as u64);
    bounds.insert("notes_index".to_owned(), workload.notes as u64);
    bounds.insert(
        "memory_items".to_owned(),
        sessions * workload.memories as u64,
    );
    bounds.insert("sessions".to_owned(), 1);
    bounds.insert("bookmarks".to_owned(), 4);
    bounds.insert("settings".to_owned(), 1);
    bounds.insert("schema_meta".to_owned(), 1);
    bounds
}

fn worst_case_bounds(workload: &Workload) -> BTreeMap<String, u64> {
    expected_bounds(&Workload {
        leak: false,
        ..workload.clone()
    })
}

fn check_bounds(
    counts: &BTreeMap<String, u64>,
    bounds: &BTreeMap<String, u64>,
    file_bytes: u64,
    file_bound: u64,
) -> Result<(), String> {
    for (table, count) in counts {
        let bound = bounds.get(table).copied().unwrap_or(0);
        if *count > bound {
            return Err(format!("table {table} grew: {count} rows > bound {bound}"));
        }
    }
    if file_bytes > file_bound {
        return Err(format!(
            "database file grew: {file_bytes} bytes > bound {file_bound}"
        ));
    }
    Ok(())
}

fn measured_file_bytes(dir: &Path, db: &Path) -> u64 {
    let compact = dir.join("compact.db");
    let store = Store::open(db).unwrap();
    store.backup_to(&compact).unwrap();
    std::fs::metadata(&compact).map_or(0, |meta| meta.len())
}

fn run(workload: &Workload, dir: &Path) -> (BTreeMap<String, u64>, u64) {
    let db = dir.join("astra.db");
    let store = Store::open(&db).unwrap();
    assert_eq!(store.migrate().unwrap(), astra_store::SCHEMA_VERSION);
    let profile = store.profile_create("default", true).unwrap();
    let space = store.space_create(Some(profile.id), "space", 0).unwrap();
    let folder = store.folder_create(space.id, None, "folder", 0).unwrap();
    for session in 0..workload.sessions {
        simulated_session(&store, workload, session, space.id, folder.id);
    }
    let counts = table_counts(&store);
    let bytes = measured_file_bytes(dir, &db);
    (counts, bytes)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(24))]
    #[test]
    fn repeated_sessions_stay_within_recorded_bounds(
        sessions in 1usize..=16,
        tabs in 1usize..=6,
        visits in 0usize..=8,
        notes in 0usize..=4,
        memories in 0usize..=3,
    ) {
        let workload = Workload { sessions, tabs, visits, notes, memories, leak: false };
        let dir = tempfile::tempdir().unwrap();
        let (counts, bytes) = run(&workload, dir.path());
        let result = check_bounds(&counts, &expected_bounds(&workload), bytes, DB_FILE_BOUND_BYTES);
        prop_assert!(result.is_ok(), "{}", result.unwrap_err());
    }
}

#[test]
fn a_deliberate_leak_fails_and_names_the_table() {
    let workload = Workload {
        sessions: 4,
        tabs: 2,
        visits: 1,
        notes: 1,
        memories: 1,
        leak: true,
    };
    let dir = tempfile::tempdir().unwrap();
    let (counts, bytes) = run(&workload, dir.path());
    let result = check_bounds(
        &counts,
        &worst_case_bounds(&workload),
        bytes,
        DB_FILE_BOUND_BYTES,
    );
    let error = result.expect_err("the extra tab row must exceed the bound");
    assert!(
        error.contains("tabs_org"),
        "report names the table: {error}"
    );
}
