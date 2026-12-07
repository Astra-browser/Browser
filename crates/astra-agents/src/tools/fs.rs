/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Scoped filesystem tools (P6-T03): `fs_read`, `fs_write`, `fs_list`.
//!
//! Every request is resolved one component at a time inside a root jail: each
//! component that exists is canonicalized and must still land under the root,
//! so a symlink, a junction or a dangling entry cannot widen the jail when the
//! path is resolved. Each operation then re-checks the name it uses. A read
//! opens the file and refuses a pathname that no longer resolves to it. A
//! write never opens the target: it creates an exclusive temporary file with
//! owner-only permissions, verifies its canonical path, writes it, applies the
//! destination's mode, renames it over the target name, and re-checks the
//! destination. An existing object — including one planted as a hard link — is
//! therefore replaced by name and never modified in place. A live process that
//! swaps a directory entry while an operation runs can race these pathname
//! checks; binding that needs handle-relative opens (`openat`, `NtCreateFile`),
//! which this crate cannot call under `forbid(unsafe_code)`. Reads are
//! output-capped; writes are size-capped.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Deserialize;

use super::{parse_args, AgentTool, ToolCall, ToolError, ToolResult};

/// Maximum bytes returned by `fs_read` before truncation.
pub const MAX_READ_BYTES: usize = 256 * 1024;
/// Maximum bytes accepted by `fs_write`.
pub const MAX_WRITE_BYTES: usize = 256 * 1024;
/// Maximum directory entries returned by `fs_list`.
pub const MAX_LIST_ENTRIES: usize = 1_000;

/// A root-jailed filesystem view. Cloneable so tools can share one jail.
#[derive(Clone, Debug)]
pub struct ScopedFs {
    root: PathBuf,
}

impl ScopedFs {
    /// New jail rooted at `root`. The root must exist: it is canonicalized
    /// once so later `starts_with` checks compare exact paths.
    pub fn new(root: &Path) -> Result<Self, ToolError> {
        let canonical = root
            .canonicalize()
            .map_err(|e| ToolError::Invalid(format!("scoped-fs root is not a directory: {e}")))?;
        if !canonical.is_dir() {
            return Err(ToolError::Invalid(
                "scoped-fs root is not a directory".to_owned(),
            ));
        }
        Ok(Self { root: canonical })
    }

    /// Jail root (canonicalized).
    #[must_use]
    pub fn root(&self) -> &std::path::Path {
        &self.root
    }

    /// Resolve `request` inside the jail. Rejects absolute paths and `..`; an
    /// entry that exists is resolved component by component and must land
    /// inside the root. Components that do not exist yet are appended
    /// lexically, which is safe because `..` is already refused.
    fn resolve(&self, request: &str) -> Result<PathBuf, ToolError> {
        if request.trim().is_empty() {
            return Err(ToolError::Invalid("fs path must not be empty".to_owned()));
        }
        let rel = Path::new(request);
        if rel.is_absolute()
            || rel.components().any(|c| {
                matches!(
                    c,
                    Component::Prefix(_) | Component::RootDir | Component::ParentDir
                )
            })
        {
            return Err(ToolError::Denied(format!(
                "path escapes the workspace root: {request}"
            )));
        }
        let components: Vec<Component<'_>> = rel.components().collect();
        let mut path = self.root.clone();
        for (index, component) in components.iter().enumerate() {
            path.push(component.as_os_str());
            // `symlink_metadata` never follows the entry, so a dangling link is
            // observed here and then fails canonicalization: it is refused
            // instead of being mistaken for an absent name.
            match fs::symlink_metadata(&path) {
                Ok(_) => {
                    let canonical = path.canonicalize().map_err(|e| {
                        ToolError::Denied(format!(
                            "cannot resolve {request} inside the workspace root: {e}"
                        ))
                    })?;
                    if !canonical.starts_with(&self.root) {
                        return Err(ToolError::Denied(format!(
                            "path escapes the workspace root: {request}"
                        )));
                    }
                    path = canonical;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    for rest in &components[index + 1..] {
                        path.push(rest.as_os_str());
                    }
                    break;
                }
                Err(e) => return Err(ToolError::Failed(format!("cannot resolve path: {e}"))),
            }
        }
        if !path.starts_with(&self.root) {
            return Err(ToolError::Denied(format!(
                "path escapes the workspace root: {request}"
            )));
        }
        Ok(path)
    }

    /// Canonicalize `path` and require the result to stay inside the jail.
    /// A directory entry swapped after resolution fails here, because the
    /// canonical target is recomputed from the pathname as it is now.
    fn canonical_inside_root(&self, path: &Path) -> Result<PathBuf, ToolError> {
        let canonical = path
            .canonicalize()
            .map_err(|e| ToolError::Failed(format!("cannot resolve path: {e}")))?;
        if !canonical.starts_with(&self.root) {
            return Err(ToolError::Denied(format!(
                "path escapes the workspace root: {}",
                path.display()
            )));
        }
        Ok(canonical)
    }

    /// Open one validated file, then check the handle and the name before
    /// returning it.
    fn open_file(&self, path: &Path) -> Result<File, ToolError> {
        let file = File::open(path).map_err(|e| ToolError::Failed(e.to_string()))?;
        let meta = file
            .metadata()
            .map_err(|e| ToolError::Failed(e.to_string()))?;
        if !meta.is_file() {
            return Err(ToolError::Invalid(
                "fs_read needs a file, not a directory".to_owned(),
            ));
        }
        // The handle is what gets read. If the entry was swapped for a link
        // after resolution, the pathname no longer canonicalizes to itself and
        // the read is refused instead of trusting the name.
        if self.canonical_inside_root(path)? != path {
            return Err(ToolError::Denied(format!(
                "refusing {}: the path changed while it was being opened",
                path.display()
            )));
        }
        Ok(file)
    }

    fn read_capped(&self, path: &Path) -> Result<String, ToolError> {
        let mut file = self.open_file(path)?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)
            .map_err(|e| ToolError::Failed(e.to_string()))?;
        if bytes.len() > MAX_READ_BYTES {
            let capped = String::from_utf8_lossy(&bytes[..MAX_READ_BYTES]).into_owned();
            Ok(format!(
                "{capped}…[truncated {} bytes]",
                bytes.len() - MAX_READ_BYTES
            ))
        } else {
            String::from_utf8(bytes)
                .map_err(|_| ToolError::Failed("file is not valid UTF-8".to_owned()))
        }
    }

    /// Write `content` at `path` by publishing a new file, never by modifying
    /// an existing object in place. The directory and the temporary object are
    /// re-validated before content is written and again before the rename.
    fn publish(&self, path: &Path, content: &str) -> Result<(), ToolError> {
        let parent = path
            .parent()
            .ok_or_else(|| ToolError::Invalid("fs path names no file".to_owned()))?;
        if self.canonical_inside_root(parent)? != parent {
            return Err(ToolError::Denied(format!(
                "refusing {}: the directory changed while the file was being written",
                path.display()
            )));
        }
        let mut permissions = None;
        match fs::symlink_metadata(path) {
            Ok(meta) => {
                if !meta.file_type().is_file() {
                    return Err(ToolError::Invalid(
                        "fs_write needs a file path, not a directory".to_owned(),
                    ));
                }
                if meta.permissions().readonly() {
                    return Err(ToolError::Failed(
                        "permission denied: file is read-only".to_owned(),
                    ));
                }
                permissions = Some(meta.permissions());
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(ToolError::Failed(e.to_string())),
        }
        let mut temp = TempFile::create(parent)?;
        if self.canonical_inside_root(&temp.path)? != temp.path {
            return Err(ToolError::Denied(format!(
                "refusing {}: the temporary file left the workspace root",
                path.display()
            )));
        }
        temp.write_and_close(content.as_bytes(), permissions)?;
        if self.canonical_inside_root(&temp.path)? != temp.path {
            return Err(ToolError::Denied(format!(
                "refusing {}: the temporary file left the workspace root",
                path.display()
            )));
        }
        fs::rename(&temp.path, path).map_err(|e| ToolError::Failed(e.to_string()))?;
        // Publish is the last name operation: if the destination no longer
        // resolves to itself inside the root, the call fails rather than
        // reporting a write that landed somewhere else.
        if self.canonical_inside_root(path)? != path {
            return Err(ToolError::Denied(format!(
                "refusing {}: the file left the workspace root",
                path.display()
            )));
        }
        Ok(())
    }
}

/// A file created exclusively beside its target and renamed into place.
/// Dropping it removes whatever is still at that name.
struct TempFile {
    path: PathBuf,
    file: Option<File>,
}

static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

impl TempFile {
    fn create(parent: &Path) -> Result<Self, ToolError> {
        for _ in 0..16 {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default();
            let name = format!(
                ".astra-write-{}-{}-{nanos}",
                std::process::id(),
                TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed)
            );
            let path = parent.join(name);
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            // Owner-only while the content is being written: the final mode is
            // applied before publication, so a replacement of a 0600 file is
            // never briefly world-readable.
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            match options.open(&path) {
                Ok(file) => {
                    return Ok(Self {
                        path,
                        file: Some(file),
                    })
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => {
                    return Err(ToolError::Failed(format!(
                        "cannot create a temporary file in {}: {e}",
                        parent.display()
                    )))
                }
            }
        }
        Err(ToolError::Failed(format!(
            "cannot create a temporary file in {}",
            parent.display()
        )))
    }

    fn write_and_close(
        &mut self,
        content: &[u8],
        permissions: Option<fs::Permissions>,
    ) -> Result<(), ToolError> {
        if let Some(mut file) = self.file.take() {
            file.write_all(content)
                .map_err(|e| ToolError::Failed(e.to_string()))?;
            if let Some(permissions) = permissions {
                file.set_permissions(permissions)
                    .map_err(|e| ToolError::Failed(e.to_string()))?;
            }
        }
        Ok(())
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[derive(Deserialize)]
struct PathArgs {
    path: String,
}

/// Read one file inside the jail (output-capped, UTF-8 only).
#[derive(Clone, Debug)]
pub struct FsReadTool {
    fs: ScopedFs,
}

impl FsReadTool {
    /// New tool over `fs`.
    #[must_use]
    pub fn new(fs: ScopedFs) -> Self {
        Self { fs }
    }
}

impl AgentTool for FsReadTool {
    fn name(&self) -> &'static str {
        "fs_read"
    }

    fn description(&self) -> &'static str {
        "Read a UTF-8 text file inside the workspace root (output-capped)."
    }

    fn schema(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": { "path": { "type": "string", "description": "workspace-relative file path" } },
            "required": ["path"],
            "additionalProperties": false,
        })
    }

    fn execute(&self, call: &ToolCall) -> Result<ToolResult, ToolError> {
        let args: PathArgs = parse_args(call)?;
        let path = self.fs.resolve(&args.path)?;
        if path.is_dir() {
            return Err(ToolError::Invalid(
                "fs_read needs a file, not a directory".to_owned(),
            ));
        }
        let content = self.fs.read_capped(&path)?;
        Ok(ToolResult::ok(
            &call.call_id,
            serde_json::json!({ "path": args.path, "content": content }).to_string(),
        ))
    }
}

#[derive(Deserialize)]
struct WriteArgs {
    path: String,
    content: String,
}

/// Write (create or replace) one file inside the jail (size-capped).
#[derive(Clone, Debug)]
pub struct FsWriteTool {
    fs: ScopedFs,
}

impl FsWriteTool {
    /// New tool over `fs`.
    #[must_use]
    pub fn new(fs: ScopedFs) -> Self {
        Self { fs }
    }
}

impl AgentTool for FsWriteTool {
    fn name(&self) -> &'static str {
        "fs_write"
    }

    fn description(&self) -> &'static str {
        "Write a UTF-8 text file inside the workspace root (size-capped)."
    }

    fn schema(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "workspace-relative file path" },
                "content": { "type": "string" },
            },
            "required": ["path", "content"],
            "additionalProperties": false,
        })
    }

    fn execute(&self, call: &ToolCall) -> Result<ToolResult, ToolError> {
        let args: WriteArgs = parse_args(call)?;
        if args.content.len() > MAX_WRITE_BYTES {
            return Err(ToolError::Invalid(format!(
                "content exceeds {MAX_WRITE_BYTES} bytes"
            )));
        }
        let path = self.fs.resolve(&args.path)?;
        self.fs.publish(&path, &args.content)?;
        Ok(ToolResult::ok(
            &call.call_id,
            serde_json::json!({ "path": args.path, "bytes": args.content.len() }).to_string(),
        ))
    }
}

/// List one directory inside the jail (entry-capped, sorted).
#[derive(Clone, Debug)]
pub struct FsListTool {
    fs: ScopedFs,
}

impl FsListTool {
    /// New tool over `fs`.
    #[must_use]
    pub fn new(fs: ScopedFs) -> Self {
        Self { fs }
    }
}

impl AgentTool for FsListTool {
    fn name(&self) -> &'static str {
        "fs_list"
    }

    fn description(&self) -> &'static str {
        "List a directory inside the workspace root (entry-capped, sorted)."
    }

    fn schema(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": { "path": { "type": "string", "description": "workspace-relative directory (default \".\")" } },
            "additionalProperties": false,
        })
    }

    fn execute(&self, call: &ToolCall) -> Result<ToolResult, ToolError> {
        #[derive(Deserialize)]
        struct ListArgs {
            #[serde(default = "dot")]
            path: String,
        }
        fn dot() -> String {
            ".".to_owned()
        }
        let args: ListArgs = parse_args(call)?;
        let path = self.fs.resolve(&args.path)?;
        if !path.is_dir() {
            return Err(ToolError::Invalid("fs_list needs a directory".to_owned()));
        }
        let mut entries: Vec<String> = fs::read_dir(&path)
            .map_err(|e| ToolError::Failed(e.to_string()))?
            .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
            .collect();
        let landed = path
            .canonicalize()
            .map_err(|e| ToolError::Failed(format!("cannot resolve path: {e}")))?;
        if landed != path {
            return Err(ToolError::Denied(format!(
                "refusing {}: the directory changed while it was being listed",
                path.display()
            )));
        }
        entries.sort();
        let truncated = entries.len() > MAX_LIST_ENTRIES;
        entries.truncate(MAX_LIST_ENTRIES);
        Ok(ToolResult::ok(
            &call.call_id,
            serde_json::json!({ "path": args.path, "entries": entries, "truncated": truncated })
                .to_string(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approvals::classify;
    use crate::tools::ToolCall;

    fn test_jail() -> (tempfile_guard::Guard, ScopedFs) {
        let dir = std::env::temp_dir().join(format!(
            "astra-fs-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        fs::create_dir_all(&dir).expect("test jail");
        let guard = tempfile_guard::Guard(dir.clone());
        let scoped = ScopedFs::new(&dir).expect("jail");
        (guard, scoped)
    }

    /// A directory outside any jail, removed on drop.
    fn outside_dir(tag: &str) -> tempfile_guard::Guard {
        let dir = std::env::temp_dir().join(format!(
            "astra-fs-outside-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        fs::create_dir_all(&dir).expect("outside dir");
        tempfile_guard::Guard(dir)
    }

    /// Minimal tempdir guard without a new dependency: removes the dir on drop.
    mod tempfile_guard {
        use std::path::PathBuf;
        pub struct Guard(pub PathBuf);
        impl Drop for Guard {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }

    fn write(scoped: &ScopedFs, path: &str, content: &str) -> Result<ToolResult, ToolError> {
        FsWriteTool::new(scoped.clone()).execute(&ToolCall::new(
            "fs_write",
            "c",
            serde_json::json!({ "path": path, "content": content }).to_string(),
        ))
    }

    fn read(scoped: &ScopedFs, path: &str) -> Result<ToolResult, ToolError> {
        FsReadTool::new(scoped.clone()).execute(&ToolCall::new(
            "fs_read",
            "c",
            serde_json::json!({ "path": path }).to_string(),
        ))
    }

    #[test]
    fn read_write_list_round_trip() {
        let (_guard, scoped) = test_jail();
        assert!(write(&scoped, "note.md", "hello").unwrap().is_ok());
        let ok = read(&scoped, "note.md").unwrap();
        assert!(ok.output_json.unwrap().contains("hello"));

        let list = FsListTool::new(scoped);
        let ok = list
            .execute(&ToolCall::new("fs_list", "c3", r#"{"path":"."}"#))
            .unwrap();
        assert!(ok.output_json.unwrap().contains("note.md"));
    }

    #[test]
    fn root_jail_blocks_dotdot_and_absolute_escapes() {
        let (_guard, scoped) = test_jail();
        for evil in [
            r#"{"path":"../outside.txt"}"#,
            r#"{"path":"/etc/hostname"}"#,
            r#"{"path":"sub/../../outside.txt"}"#,
        ] {
            assert!(
                matches!(
                    FsReadTool::new(scoped.clone()).execute(&ToolCall::new("fs_read", "c", evil)),
                    Err(ToolError::Denied(_))
                ),
                "{evil}"
            );
        }
        assert!(matches!(
            FsWriteTool::new(scoped.clone()).execute(&ToolCall::new(
                "fs_write",
                "c",
                r#"{"path":"../evil.txt","content":"x"}"#
            )),
            Err(ToolError::Denied(_))
        ));
    }

    /// F-006: a hard link planted inside the root names an object that also
    /// has a name outside it. Writing must not modify that object.
    #[test]
    fn hard_link_write_never_modifies_the_object_outside_the_root() {
        let (_guard, scoped) = test_jail();
        let outside = outside_dir("hardlink");
        let victim = outside.0.join("victim.txt");
        fs::write(&victim, "OUTSIDE-ORIGINAL").expect("victim");
        fs::hard_link(&victim, scoped.root().join("planted.txt")).expect("hard link");

        assert!(write(&scoped, "planted.txt", "PWNED-BY-AGENT")
            .unwrap()
            .is_ok());
        assert_eq!(
            fs::read_to_string(&victim).expect("victim"),
            "OUTSIDE-ORIGINAL"
        );
        let ok = read(&scoped, "planted.txt").unwrap();
        assert!(ok.output_json.unwrap().contains("PWNED-BY-AGENT"));
    }

    /// F-006, the branch the finding names: a dangling final link is refused
    /// instead of being treated as a new file whose parent is checked.
    #[cfg(unix)]
    #[test]
    fn dangling_symlink_write_is_denied() {
        let (_guard, scoped) = test_jail();
        let outside = outside_dir("dangling");
        let target = outside.0.join("created.txt");
        std::os::unix::fs::symlink(&target, scoped.root().join("link.txt")).expect("symlink");

        let result = write(&scoped, "link.txt", "PWNED-BY-AGENT");
        assert!(matches!(result, Err(ToolError::Denied(_))), "{result:?}");
        assert!(!target.exists());
    }

    /// An in-root symlink is still followed: only escapes are refused.
    #[cfg(unix)]
    #[test]
    fn symlink_to_an_in_root_file_still_writes() {
        let (_guard, scoped) = test_jail();
        write(&scoped, "note.md", "one").unwrap();
        std::os::unix::fs::symlink(scoped.root().join("note.md"), scoped.root().join("link.md"))
            .expect("symlink");

        assert!(write(&scoped, "link.md", "two").unwrap().is_ok());
        let ok = read(&scoped, "note.md").unwrap();
        assert!(ok.output_json.unwrap().contains("two"));
    }

    /// A junction to a missing target is a dangling reparse point: it must be
    /// refused, not read as an absent name. This is the finding's dangling
    /// branch, exercisable on Windows where a file symlink needs a privilege.
    #[cfg(windows)]
    #[test]
    fn dangling_junction_write_is_denied() {
        let (_guard, scoped) = test_jail();
        let outside = outside_dir("dangling-junction");
        let missing = outside.0.join("missing");
        let link = scoped.root().join("dangle");
        let status = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(&missing)
            .status()
            .expect("mklink");
        assert!(status.success(), "junction not created");
        assert!(!link.exists(), "a junction to a missing target resolves");

        let result = write(&scoped, "dangle/escaped.txt", "PWNED-BY-AGENT");
        assert!(matches!(result, Err(ToolError::Denied(_))), "{result:?}");
        assert!(!missing.join("escaped.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_is_denied() {
        use std::os::unix::fs::symlink;
        let (_guard, scoped) = test_jail();
        let outside = outside_dir("symlink");
        let victim = outside.0.join("secret.txt");
        fs::write(&victim, "secret").expect("outside file");
        symlink(&victim, scoped.root().join("link.txt")).expect("symlink");
        let result = read(&scoped, "link.txt");
        assert!(matches!(result, Err(ToolError::Denied(_))), "{result:?}");
    }

    /// A live directory junction is a reparse point: canonicalization resolves
    /// it, so reading or listing through it leaves the root.
    #[cfg(windows)]
    #[test]
    fn junction_escape_is_denied() {
        let (_guard, scoped) = test_jail();
        let outside = outside_dir("junction");
        fs::write(outside.0.join("secret.txt"), "OUTSIDE-SECRET").expect("secret");
        let link = scoped.root().join("live");
        let status = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(&outside.0)
            .status()
            .expect("mklink");
        assert!(status.success(), "junction not created");

        assert!(matches!(
            read(&scoped, "live/secret.txt"),
            Err(ToolError::Denied(_))
        ));
        assert!(matches!(
            FsListTool::new(scoped.clone()).execute(&ToolCall::new(
                "fs_list",
                "c",
                r#"{"path":"live"}"#
            )),
            Err(ToolError::Denied(_))
        ));
    }

    #[test]
    fn replace_publishes_new_content_and_leaves_no_temp_file() {
        let (_guard, scoped) = test_jail();
        write(&scoped, "note.md", "one").unwrap();
        write(&scoped, "note.md", "two").unwrap();
        let ok = read(&scoped, "note.md").unwrap();
        assert!(ok.output_json.unwrap().contains("two"));

        let ok = FsListTool::new(scoped)
            .execute(&ToolCall::new("fs_list", "c", r#"{"path":"."}"#))
            .unwrap();
        let listed = ok.output_json.unwrap();
        assert!(listed.contains("note.md"));
        assert!(!listed.contains(".astra-write-"), "{listed}");
    }

    /// A new file gets owner-only permissions: the temporary file is created
    /// 0600 and no destination mode exists to restore.
    #[cfg(unix)]
    #[test]
    fn new_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let (_guard, scoped) = test_jail();
        write(&scoped, "note.md", "one").unwrap();
        let mode = fs::metadata(scoped.root().join("note.md"))
            .expect("written file")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn write_size_cap_and_schemas_and_hooks() {
        let (_guard, scoped) = test_jail();
        let big = "y".repeat(MAX_WRITE_BYTES + 1);
        assert!(matches!(
            write(&scoped, "big.txt", &big),
            Err(ToolError::Invalid(_))
        ));
        for tool in [
            FsReadTool::new(scoped.clone()).schema(),
            FsWriteTool::new(scoped.clone()).schema(),
            FsListTool::new(scoped.clone()).schema(),
        ] {
            assert_eq!(tool["type"], serde_json::json!("object"));
        }
        assert_eq!(
            FsReadTool::new(scoped.clone()).action_class(),
            classify("fs_read")
        );
        assert_eq!(
            FsWriteTool::new(scoped.clone()).action_class(),
            classify("fs_write")
        );
        assert_eq!(FsListTool::new(scoped).action_class(), classify("fs_list"));
    }
}
