// astra-forge (P1-T01, P1-T02, P1-T05): assemble Astra = pinned upstream + patch series + overlay.
// Zero-dependency CLI (std only; shells out to curl/tar/gpg/grep/git/cp). Commands:
// fetch, doctor, config, overlay, lint. import/build/test/package/export/bump arrive
// with their phase tasks.
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn repo_root() -> PathBuf {
    let mut d = env::current_dir().expect("cwd");
    loop {
        if d.join("upstream.toml").exists() {
            return d;
        }
        if !d.pop() {
            panic!("upstream.toml not found above cwd");
        }
    }
}

/// The host platform name used by `--os` and the objdir/binary helpers.
fn host_os() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

fn objdir_name(os: &str) -> String {
    format!("obj-astra-{os}")
}

fn exe_suffix(os: &str) -> &'static str {
    if os == "windows" { ".exe" } else { "" }
}

/// Drop the Windows verbatim prefix that Git for Windows rejects.
fn strip_verbatim(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest.to_string());
    }
    path
}

/// Convert a Windows path to the form MSYS/MozillaBuild accepts (`/e/Astra`).
fn to_msys_path(path: &Path) -> String {
    let s = path.to_string_lossy().replace('\\', "/");
    let bytes = s.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' {
        format!("/{}{}", s[0..1].to_lowercase(), &s[2..])
    } else {
        s
    }
}

/// Recursive copy for Windows, where `cp -a` is not available. Linux keeps
/// the existing `cp -a` path so its file modes and symlinks are unchanged.
fn copy_dir_all(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let ty = entry.file_type().map_err(|e| e.to_string())?;
        if ty.is_dir() {
            copy_dir_all(&from, &to)?;
        } else {
            fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Copy a directory tree, preserving the existing Linux `cp -a` path.
fn copy_dir(root: &Path, src: &Path, dst: &Path) -> Result<(), String> {
    if cfg!(windows) {
        copy_dir_all(src, dst)
    } else {
        run(
            "cp",
            &[
                "-a",
                &format!("{}/.", src.to_string_lossy()),
                &dst.to_string_lossy(),
            ],
            root,
        )
        .map(|_| ())
    }
}

/// `OS:` header from a patch, or `None` when the patch is platform-neutral.
fn patch_os(patch: &Path) -> Option<String> {
    let text = fs::read_to_string(patch).ok()?;
    for line in text.lines() {
        if line.starts_with("---") {
            break;
        }
        if let Some(value) = line.strip_prefix("OS:") {
            let value = value.trim().to_lowercase();
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

// Minimal upstream.toml reader: top-level `key = value` string pairs.
fn read_upstream(root: &Path) -> std::collections::HashMap<String, String> {
    let text = fs::read_to_string(root.join("upstream.toml")).expect("read upstream.toml");
    let mut map = std::collections::HashMap::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            let v = v.split('#').next().unwrap_or("").trim();
            let v = v.trim_matches('"').trim().to_string();
            map.insert(k.trim().to_string(), v);
        }
    }
    map
}

fn run_raw(prog: &str, args: &[&str], dir: &Path) -> Result<String, String> {
    let out = Command::new(prog)
        .args(args)
        .current_dir(dir)
        .output()
        .map_err(|e| format!("spawn {prog}: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "{prog} failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn run(prog: &str, args: &[&str], dir: &Path) -> Result<String, String> {
    let out = Command::new(prog)
        .args(args)
        .current_dir(dir)
        .output()
        .map_err(|e| format!("spawn {prog}: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "{prog} failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

type CommandRunner<'a> = &'a dyn Fn(&str, &[&str], &Path) -> Result<String, String>;

fn partial_path(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    path.with_file_name(format!("{name}.{}-{nonce}.part", std::process::id()))
}

fn archive_name(url: &str) -> Result<String, String> {
    let segment = url.rsplit('/').next().unwrap_or("");
    let safe = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+');
    if segment.is_empty() || segment == "." || segment == ".." || !segment.chars().all(safe) {
        return Err(format!(
            "upstream.toml: source url has no safe file name: {url}"
        ));
    }
    Ok(segment.to_string())
}

fn signature_source_path(asc: &Path) -> PathBuf {
    let name = asc
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    asc.with_file_name(format!("{name}.url"))
}

fn download_missing(
    root: &Path,
    dest: &Path,
    url: &str,
    label: &str,
    run_cmd: CommandRunner<'_>,
) -> Result<Option<PathBuf>, String> {
    if fs::metadata(dest).map(|m| m.len() > 0).unwrap_or(false) {
        println!("fetch: reusing {label} {}", dest.display());
        return Ok(None);
    }
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    let partial = partial_path(dest);
    let _ = fs::remove_file(&partial);
    println!("fetch: downloading {label} {url}");
    if let Err(e) = run_cmd(
        "curl",
        &["-sSL", "--fail", "-o", &partial.to_string_lossy(), url],
        root,
    ) {
        let _ = fs::remove_file(&partial);
        return Err(format!("fetch: cannot download {label} {url}: {e}"));
    }
    if !fs::metadata(&partial).map(|m| m.len() > 0).unwrap_or(false) {
        let _ = fs::remove_file(&partial);
        return Err(format!(
            "fetch: {label} download from {url} produced no data"
        ));
    }
    Ok(Some(partial))
}

const VALIDSIG_STATUS: &str = "[GNUPG:] VALIDSIG ";

/// Signing identities reported by gpg's machine-readable status stream. The
/// first field is the key that made the signature; the tenth, when present,
/// is its primary key (a signing subkey names both).
fn valid_signer_fingerprints(status: &str) -> Vec<&str> {
    status
        .lines()
        .filter_map(|line| line.strip_prefix(VALIDSIG_STATUS))
        .flat_map(|rest| {
            let fields: Vec<&str> = rest.split_whitespace().collect();
            let mut fingerprints = Vec::new();
            if let Some(signing) = fields.first() {
                fingerprints.push(*signing);
            }
            if let Some(primary) = fields.get(9) {
                fingerprints.push(*primary);
            }
            fingerprints
        })
        .collect()
}

fn verify_signature(
    root: &Path,
    asc: &Path,
    archive: &Path,
    approved_fingerprint: &str,
    run_cmd: CommandRunner<'_>,
) -> Result<(), String> {
    println!("fetch: verifying signature");
    let status = run_cmd(
        "gpg",
        &[
            "--status-fd",
            "1",
            "--verify",
            "--",
            &asc.to_string_lossy(),
            &archive.to_string_lossy(),
        ],
        root,
    )?;
    let signers = valid_signer_fingerprints(&status);
    if signers
        .iter()
        .any(|fingerprint| fingerprint.eq_ignore_ascii_case(approved_fingerprint))
    {
        return Ok(());
    }
    let seen = if signers.is_empty() {
        "gpg reported no VALIDSIG signing identity".to_string()
    } else {
        format!("gpg reported signer(s) {}", signers.join(", "))
    };
    Err(format!(
        "the detached signature is valid but not from the approved release key \
         {approved_fingerprint} ({seen})"
    ))
}

fn fetch_verified_archive(
    root: &Path,
    tarball: &Path,
    url: &str,
    signature_url: &str,
    approved_fingerprint: &str,
    run_cmd: CommandRunner<'_>,
) -> Result<(), String> {
    let asc_name = tarball
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let asc_final = tarball.with_file_name(format!("{asc_name}.asc"));
    let asc_prev = tarball.with_file_name(format!("{asc_name}.asc.prev"));
    let asc_source = signature_source_path(&asc_final);
    if !asc_final.exists() && asc_prev.exists() {
        let _ = fs::rename(&asc_prev, &asc_final);
    } else if asc_final.exists() && asc_prev.exists() {
        let _ = fs::remove_file(&asc_prev);
    }
    let recorded = fs::read_to_string(&asc_source).ok();
    let cached = fs::metadata(&asc_final)
        .map(|m| m.len() > 0)
        .unwrap_or(false);
    let url_changed = cached
        && recorded
            .as_deref()
            .map(|r| r.trim() != signature_url)
            .unwrap_or(false);
    let legacy = cached && recorded.is_none();

    let new_archive = download_missing(root, tarball, url, "archive", run_cmd)?;
    let archive = new_archive.as_deref().unwrap_or(tarball);

    if legacy && verify_signature(root, &asc_final, archive, approved_fingerprint, run_cmd).is_ok()
    {
        println!("fetch: signature OK");
        if let Some(p) = &new_archive {
            fs::rename(p, tarball).map_err(|e| e.to_string())?;
        }
        fs::write(&asc_source, signature_url).map_err(|e| e.to_string())?;
        if asc_prev.exists() {
            let _ = fs::remove_file(&asc_prev);
        }
        return Ok(());
    }

    let replacing = url_changed || legacy;
    if replacing {
        let _ = fs::remove_file(&asc_prev);
        fs::rename(&asc_final, &asc_prev)
            .map_err(|e| format!("fetch: cannot stage the cached signature: {e}"))?;
    }
    let new_asc = match download_missing(root, &asc_final, signature_url, "signature", run_cmd) {
        Ok(downloaded) => downloaded,
        Err(e) => {
            if replacing {
                let _ = fs::rename(&asc_prev, &asc_final);
            }
            if let Some(p) = &new_archive {
                let _ = fs::remove_file(p);
            }
            return Err(e);
        }
    };
    let asc = new_asc.as_deref().unwrap_or(&asc_final);
    if let Err(e) = verify_signature(root, asc, archive, approved_fingerprint, run_cmd) {
        let kept = if new_archive.is_none() && new_asc.is_none() {
            format!(
                "  cached evidence kept (remove either file to force a fresh download):\n  {}\n  {}",
                archive.display(),
                asc.display()
            )
        } else {
            "  the files downloaded by this run were discarded".to_string()
        };
        if let Some(p) = &new_archive {
            let _ = fs::remove_file(p);
        }
        if let Some(p) = &new_asc {
            let _ = fs::remove_file(p);
        }
        if replacing {
            let _ = fs::rename(&asc_prev, &asc_final);
        }
        return Err(format!(
            "fetch: refusing to use {url} without a valid detached signature from \
             {signature_url} made by the approved release key: {e}\n{kept}\n  hint: import \
             the approved key, then retry:\n  gpg --keyserver hkps://keyserver.ubuntu.com \
             --recv-keys {approved_fingerprint}"
        ));
    }
    println!("fetch: signature OK");
    if let Some(p) = &new_asc {
        fs::rename(p, &asc_final).map_err(|e| e.to_string())?;
    }
    if let Some(p) = &new_archive {
        fs::rename(p, tarball).map_err(|e| e.to_string())?;
    }
    fs::write(&asc_source, signature_url).map_err(|e| e.to_string())?;
    if asc_prev.exists() {
        let _ = fs::remove_file(&asc_prev);
    }
    Ok(())
}

fn cmd_fetch(root: &Path) -> Result<(), String> {
    cmd_fetch_with(root, &|prog, args, dir| run(prog, args, dir))
}

fn cmd_fetch_with(root: &Path, run_cmd: CommandRunner<'_>) -> Result<(), String> {
    let up = read_upstream(root);
    let version = up.get("version").cloned().unwrap_or_default();
    if version.is_empty() || version == "UNVERIFIED" {
        return Err("upstream.toml: set a verified version first".into());
    }
    let url = up.get("url").cloned().unwrap_or_default();
    if url.is_empty() || url == "UNVERIFIED" {
        return Err("upstream.toml: set a verified source url first (P1-T01)".into());
    }
    let signature_url = up.get("signature_url").cloned().unwrap_or_default();
    if signature_url.is_empty() || signature_url == "UNVERIFIED" {
        return Err("upstream.toml: set a verified signature_url first (P1-T01)".into());
    }
    let approved_fingerprint = up
        .get("signing_key_fingerprint")
        .cloned()
        .unwrap_or_default();
    let approved = !approved_fingerprint.is_empty()
        && approved_fingerprint.len() == 40
        && approved_fingerprint.chars().all(|c| c.is_ascii_hexdigit());
    if !approved {
        return Err(format!(
            "upstream.toml: signing_key_fingerprint must be a full 40-character hex fingerprint \
             (got {approved_fingerprint:?})"
        ));
    }
    let engine = root.join("engine");
    let dist = root.join("out").join("dist");
    fs::create_dir_all(&engine).map_err(|e| e.to_string())?;
    fs::create_dir_all(&dist).map_err(|e| e.to_string())?;
    let tarball = dist.join(archive_name(&url)?);
    fetch_verified_archive(
        root,
        &tarball,
        &url,
        &signature_url,
        &approved_fingerprint,
        run_cmd,
    )?;
    // Extract (idempotent marker).
    let marker = engine.join(".forge-fetch-ok");
    let want = format!("{version}\n{url}\n{approved_fingerprint}\n");
    let have = fs::read_to_string(&marker).unwrap_or_default();
    if have != want || !engine.join("mach").exists() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let staging = root
            .join("out")
            .join(format!("engine-fetch-{}-{nonce}", std::process::id()));
        fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
        println!("fetch: extracting to a staging tree");
        if let Err(e) = run_cmd(
            "tar",
            &[
                "--strip-components=1",
                "-xJf",
                &tarball.to_string_lossy(),
                "-C",
                &staging.to_string_lossy(),
            ],
            root,
        ) {
            let _ = fs::remove_dir_all(&staging);
            return Err(format!(
                "fetch: extraction failed; the existing engine/ was not touched: {e}"
            ));
        }
        if let Err(e) = fs::write(staging.join(".forge-fetch-ok"), &want) {
            let _ = fs::remove_dir_all(&staging);
            return Err(format!(
                "fetch: cannot write the extraction marker; the existing engine/ was not \
                 touched: {e}"
            ));
        }
        // Baseline commit before publishing, so a git failure leaves the live tree alone.
        if !staging.join(".git").exists() {
            let baseline = (|| -> Result<(), String> {
                run_cmd("git", &["init", "-q"], &staging)?;
                let exclude = staging.join(".git/info/exclude");
                if let Some(parent) = exclude.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let mut text = fs::read_to_string(&exclude).unwrap_or_default();
                if !text.lines().any(|line| line.trim() == ".forge-fetch-ok") {
                    text.push_str(".forge-fetch-ok\n");
                    fs::write(&exclude, text).map_err(|e| e.to_string())?;
                }
                run_cmd("git", &["add", "-A"], &staging)?;
                run_cmd(
                    "git",
                    &[
                        "-c",
                        "user.name=forge",
                        "-c",
                        "user.email=forge@local",
                        "commit",
                        "-qm",
                        &format!("baseline: firefox {version}"),
                    ],
                    &staging,
                )?;
                Ok(())
            })();
            if let Err(e) = baseline {
                let _ = fs::remove_dir_all(&staging);
                return Err(format!(
                    "fetch: cannot record the extraction baseline; the existing engine/ was not \
                     touched: {e}"
                ));
            }
        }
        println!("fetch: resetting engine/ to the approved archive");
        let backup = if engine.exists() {
            let backup = root.join("out").join(format!(
                "engine-before-fetch-{}-{nonce}",
                std::process::id()
            ));
            if let Err(e) = fs::rename(&engine, &backup) {
                let _ = fs::remove_dir_all(&staging);
                return Err(format!(
                    "fetch: cannot move the existing engine/ to {}; refusing to discard \
                     unexported work or local history: {e}",
                    backup.display()
                ));
            }
            Some(backup)
        } else {
            None
        };
        if let Err(e) = fs::rename(&staging, &engine) {
            let _ = fs::remove_dir_all(&staging);
            if let Some(backup) = &backup {
                let _ = fs::rename(backup, &engine);
            }
            return Err(format!(
                "fetch: cannot install the extracted tree as engine/: {e}"
            ));
        }
        if let Some(backup) = &backup {
            println!(
                "fetch: previous engine/ kept at {} (delete it once its work is exported)",
                backup.display()
            );
        }
    } else {
        println!("fetch: engine/ already at {version}");
    }
    println!("fetch: done ({})", engine.display());
    Ok(())
}

fn cmd_doctor(root: &Path, os: &str) -> Result<(), String> {
    let mut ok = true;
    let python = if os == "windows" { "python" } else { "python3" };
    let mut tools: Vec<(&str, &str)> = vec![
        ("curl", "downloads"),
        ("tar", "extraction"),
        ("gpg", "signatures"),
        ("git", "patch baseline"),
        ("rustc", "forge itself"),
        (python, "state-check"),
        ("bun", "UI workspace (P3)"),
    ];
    if os == "windows" {
        tools.extend([
            ("clang-cl", "target C/C++ compiler"),
            ("nasm", "assembly"),
            ("sccache", "compiler cache"),
        ]);
    }
    for (prog, why) in tools {
        let version_arg = if prog == "nasm" { "-v" } else { "--version" };
        match run(prog, &[version_arg], root) {
            Ok(first) => println!(
                "doctor: {prog:10} OK ({}) — {why}",
                first.lines().next().unwrap_or("")
            ),
            Err(e) => {
                println!("doctor: {prog:10} MISSING ({e}) — {why}");
                ok = false;
            }
        }
    }
    if os == "windows" {
        if let Ok(version) = run("nasm", &["-v"], root) {
            if version.contains("NASM version 3.") {
                println!(
                    "doctor: nasm 3.x crashes the pinned libvpx assembly; set ASTRA_NASM_DIR to a NASM 2.16.x directory ({})",
                    version.lines().next().unwrap_or("")
                );
                ok = false;
            }
        }
        let shell = Path::new("C:\\mozilla-build\\start-shell.bat");
        if shell.exists() {
            println!("doctor: MozillaBuild OK ({})", shell.display());
        } else {
            println!("doctor: MozillaBuild MISSING (C:\\mozilla-build\\start-shell.bat)");
            ok = false;
        }
        let make = Path::new("C:\\mozilla-build\\msys2\\usr\\bin\\make.exe");
        if make.exists() {
            println!("doctor: make OK ({})", make.display());
        } else {
            println!("doctor: make MISSING (install ezwinports.make into MozillaBuild)");
            ok = false;
        }
    }
    let up = read_upstream(root);
    for k in ["channel", "version", "source", "url"] {
        match up.get(k) {
            Some(v) if !v.is_empty() && v != "UNVERIFIED" => println!("doctor: upstream.{k} = {v}"),
            _ => {
                println!("doctor: upstream.{k} UNVERIFIED");
                ok = false;
            }
        }
    }
    if let Err(e) = cmd_doctor_mozconfig(root, os) {
        println!("doctor: mozconfig: {e}");
        ok = false;
    }
    if !ok {
        return Err("doctor: problems found (see above)".into());
    }
    println!("doctor: all green");
    Ok(())
}

// Configure files that may declare build options (P1-T02 evidence set).
fn configure_files(engine: &Path) -> Vec<String> {
    [
        "build/moz.configure/init.configure",
        "build/moz.configure/util.configure",
        "build/moz.configure/update-programs.configure",
        "build/moz.configure/toolchain.configure",
        "moz.configure",
        "toolkit/moz.configure",
        "browser/moz.configure",
    ]
    .iter()
    .map(|p| engine.join(p).to_string_lossy().into_owned())
    .collect()
}

fn configure_has(engine: &Path, needle: &str) -> bool {
    configure_files(engine).iter().any(|f| {
        fs::read_to_string(f)
            .map(|text| text.contains(needle))
            .unwrap_or(false)
    })
}

// Validate config/mozconfig.<os> flags against the pinned source (P1-T02).
fn cmd_doctor_mozconfig(root: &Path, os: &str) -> Result<(), String> {
    let template = root.join(format!("config/mozconfig.{os}"));
    if !template.exists() {
        return Err(format!("config/mozconfig.{os} missing"));
    }
    let engine = root.join("engine");
    if !engine.join("toolkit/moz.configure").exists() {
        return Err("engine/ source absent (run `forge fetch` first)".into());
    }
    // The template carries placeholders in --with-branding and the objdir;
    // only the option *name* is validated, so substitute dummy values first.
    let text = fs::read_to_string(&template).map_err(|e| e.to_string())?;
    let text = text
        .replace("@ASTRA_BRANDING_DIR@", "astra/branding")
        .replace("@ASTRA_OBJDIR@", "@TOPSRCDIR@/obj-astra-test");
    let mut checked = 0;
    let mut bad: Vec<String> = Vec::new();
    for raw in text.lines() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if let Some(flags) = line.strip_prefix("ac_add_options") {
            let flag = flags.trim();
            // Split off any =value; the option name is what must exist.
            let name = flag.split('=').next().unwrap_or(flag);
            // Candidates that prove the option exists in the pinned source.
            let cands: Vec<String> = if let Some(stem) = name
                .strip_prefix("--enable-")
                .or_else(|| name.strip_prefix("--disable-"))
            {
                vec![
                    format!("\"--enable-{stem}\""),
                    format!("\"--disable-{stem}\""),
                ]
            } else if let Some(stem) = name
                .strip_prefix("--with-")
                .or_else(|| name.strip_prefix("--without-"))
            {
                vec![format!("\"--with-{stem}\"")]
            } else {
                vec![format!("\"{name}\"")]
            };
            checked += 1;
            if !cands.iter().any(|c| configure_has(&engine, c)) {
                bad.push(flag.to_string());
                println!("doctor: mozconfig flag NOT FOUND in pinned source: {flag}");
            } else {
                println!("doctor: mozconfig flag OK: {flag}");
            }
        } else if let Some(rest) = line.strip_prefix("export") {
            let rest = rest.trim();
            if let Some((var, val)) = rest.split_once('=') {
                checked += 1;
                let needle = format!("env=\"{var}\"");
                if configure_has(&engine, &needle) {
                    println!(
                        "doctor: mozconfig export OK: {var} (empty disables per options.py:454-456)"
                    );
                } else {
                    bad.push(rest.to_string());
                    println!("doctor: mozconfig export NOT FOUND in pinned source: {rest}");
                }
                let _ = val;
            }
        } else if line.starts_with("mk_add_options") {
            checked += 1;
            println!("doctor: mozconfig passthrough (not a configure flag): {line}");
        } else {
            bad.push(line.to_string());
            println!("doctor: mozconfig UNRECOGNISED line: {line}");
        }
    }
    if checked == 0 {
        return Err("no mozconfig lines checked".into());
    }
    if !bad.is_empty() {
        return Err(format!(
            "{} unknown mozconfig entr{}",
            bad.len(),
            if bad.len() == 1 { "y" } else { "ies" }
        ));
    }
    println!("doctor: mozconfig clean ({checked} lines, see docs/astra/BUILD_FLAGS.md)");
    Ok(())
}

// Branding values from branding/astra.toml (D-19). OWNER_DECISION gaps fall
// back to dev defaults with a warning (release builds refuse them elsewhere).
fn read_branding(root: &Path) -> Result<std::collections::HashMap<String, String>, String> {
    let text = fs::read_to_string(root.join("branding/astra.toml")).map_err(|e| e.to_string())?;
    let mut raw = std::collections::HashMap::new();
    for line in text.lines() {
        let line = line.split('#').next().unwrap_or("").trim().to_string();
        if let Some((k, v)) = line.split_once('=') {
            raw.insert(
                k.trim().to_string(),
                v.trim().trim_matches('"').trim().to_string(),
            );
        }
    }
    let dev = |key: &str, fallback: &str| match raw.get(key) {
        Some(v) if !v.is_empty() && v != "OWNER_DECISION" => v.clone(),
        _ => {
            println!("branding: WARNING {key} is OWNER_DECISION; using dev default {fallback}");
            fallback.to_string()
        }
    };
    let mut m = std::collections::HashMap::new();
    let display = raw
        .get("display_name")
        .cloned()
        .unwrap_or_else(|| "Astra".into());
    let binary = raw
        .get("binary_name")
        .cloned()
        .unwrap_or_else(|| "astra".into());
    // Astra's own build version, never the engine pin. Required: an empty
    // version must fail the overlay instead of rendering a placeholder that
    // About would show as real.
    let version = raw.get("version").cloned().unwrap_or_default();
    if version.is_empty() {
        return Err(
            "branding/astra.toml: version is required (Astra's dev/alpha build number)".into(),
        );
    }
    m.insert("ASTRA_DISPLAY_NAME".into(), display);
    m.insert("ASTRA_BINARY_NAME".into(), binary.clone());
    m.insert("ASTRA_VERSION".into(), version);
    m.insert("ASTRA_APP_ID".into(), dev("app_id", "com.astra.dev"));
    m.insert(
        "ASTRA_VENDOR".into(),
        dev("vendor", "Astra (dev placeholder)"),
    );
    m.insert(
        "ASTRA_UPDATE_HOST".into(),
        dev(
            "update_host",
            "https://localhost:0/placeholder-astra-update",
        ),
    );
    m.insert("ASTRA_WM_CLASS".into(), format!("{binary}-nightly"));
    Ok(m)
}

// Render overlay/astra/branding/**/*.in templates into engine/astra/branding/
// (P1-T03). Called by cmd_overlay after the copy; strips the .in files.
fn render_branding(root: &Path) -> Result<(), String> {
    let vals = read_branding(root)?;
    let dir = root.join("engine/astra/branding");
    if !dir.exists() {
        return Ok(());
    }
    // Collect first (recursive walk without external deps).
    let mut templates: Vec<std::path::PathBuf> = Vec::new();
    let mut stack = vec![dir.clone()];
    while let Some(d) = stack.pop() {
        for e in fs::read_dir(&d).map_err(|e| e.to_string())? {
            let p = e.map_err(|e| e.to_string())?.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().map(|x| x == "in").unwrap_or(false) {
                templates.push(p);
            }
        }
    }
    if templates.is_empty() {
        println!("branding: no .in templates to render");
        return Ok(());
    }
    for t in &templates {
        let mut text = fs::read_to_string(t).map_err(|e| e.to_string())?;
        for (k, v) in &vals {
            text = text.replace(&format!("@{k}@"), v);
        }
        if text.contains("@ASTRA_") {
            return Err(format!(
                "branding: unsubstituted placeholder in {}",
                t.display()
            ));
        }
        let dest = t.with_extension("");
        fs::write(&dest, &text).map_err(|e| e.to_string())?;
        fs::remove_file(t).map_err(|e| e.to_string())?;
        println!(
            "branding: rendered {}",
            dest.strip_prefix(root).unwrap_or(&dest).display()
        );
    }
    Ok(())
}

// Render config/mozconfig.<os> into out/mozconfig.<os> (P1-T02).
// Substitutes @ASTRA_*@ placeholders from branding/astra.toml.
// Windows is a scaffold: the template mirrors linux and carries explicit
// TODO(W0.4 docs/astra/WINDOWS_MASTER_PLAN.md) markers for flags still
// unverified on a real toolchain.
fn cmd_config(root: &Path, os: &str, branding: &str, objdir: Option<&str>) -> Result<(), String> {
    match os {
        "linux" | "windows" => {}
        _ => {
            return Err(format!("os {os}: only linux|windows yet (macos P10)"));
        }
    }
    let template_path = root.join(format!("config/mozconfig.{os}"));
    if !template_path.exists() {
        return Err(format!("{} missing", template_path.display()));
    }
    let branding_toml = root.join("branding/astra.toml");
    let brands = fs::read_to_string(&branding_toml).map_err(|e| e.to_string())?;
    let mut display = String::from("Astra");
    let mut binary = String::from("astra");
    for line in brands.lines() {
        let line = line.split('#').next().unwrap_or("").trim().to_string();
        if let Some((k, v)) = line.split_once('=') {
            let v = v.trim().trim_matches('"').trim().to_string();
            match k.trim() {
                "display_name" => display = v,
                "binary_name" => binary = v,
                _ => {}
            }
        }
    }
    // Non-fatal: OWNER_DECISION placeholders block release builds only (D-19).
    for line in brands.lines() {
        if line.contains("OWNER_DECISION") {
            println!(
                "config: WARNING branding placeholder pending owner decision: {}",
                line.trim()
            );
        }
    }
    let branding_dir = match branding {
        "astra" => "astra/branding",
        "unofficial" => "browser/branding/unofficial",
        other => {
            return Err(format!(
                "unknown --branding {other} (want astra|unofficial)"
            ));
        }
    };
    let template = fs::read_to_string(&template_path).map_err(|e| e.to_string())?;
    let default_objdir = format!("@TOPSRCDIR@/{}", objdir_name(os));
    // mozbuild misreads backslashes: `D:\astra-build\obj-160-windows` became
    // `D:/astra-buildobject-160-windows`, a stray directory nobody looks in.
    // Forward slashes are the only form that survives, so normalise here rather
    // than trusting every caller to remember.
    let objdir = objdir.unwrap_or(&default_objdir).replace('\\', "/");
    let rendered = template
        .replace("@ASTRA_BRANDING_DIR@", branding_dir)
        .replace("@ASTRA_DISPLAY_NAME@", &display)
        .replace("@ASTRA_BINARY_NAME@", &binary)
        .replace("@ASTRA_OBJDIR@", &objdir);
    if rendered.contains("@ASTRA_") {
        return Err("config: unsubstituted @ASTRA_*@ placeholder left".into());
    }
    // The Windows build needs a WASI sysroot. tools/setup-windows.ps1 finds one
    // and appends it, but this renderer does not run that script, so anyone
    // following UPSTREAM.md instead of setup.sh stops at "Cannot find wasi
    // headers". Same lookup order as that script, and an explicit opt-out only
    // when nothing is found.
    let mut rendered = rendered;
    if os == "windows" {
        let mut candidates: Vec<String> = Vec::new();
        for key in ["MOZ_WASI_SYSROOT", "WASI_SYSROOT"] {
            if let Ok(v) = std::env::var(key) {
                if !v.is_empty() {
                    candidates.push(v);
                }
            }
        }
        if let Ok(home) = std::env::var("USERPROFILE") {
            candidates.push(format!("{home}/.mozbuild/sysroot-wasm32-wasi"));
        }
        candidates.push("D:/astra-build/wasi-34/wasi-sysroot-34.0".into());
        candidates.push("D:/astra-build/wasi/wasi-sysroot".into());
        candidates.push("C:/tools/wasi-sysroot".into());
        match candidates
            .into_iter()
            .find(|c| Path::new(c).is_dir())
        {
            Some(wasi) => {
                rendered.push_str(&format!(
                    "\nac_add_options --with-wasi-sysroot={}\n",
                    wasi.replace('\\', "/")
                ));
                println!("config: wasi sysroot {wasi}");
            }
            None => {
                rendered.push_str("\nac_add_options --without-wasm-sandboxed-libraries\n");
                println!("config: WARNING no wasi sysroot; wasm sandboxed libraries disabled");
            }
        }
    }
    let out_dir = root.join("out");
    fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let dest = out_dir.join(format!("mozconfig.{os}"));
    fs::write(&dest, &rendered).map_err(|e| e.to_string())?;
    println!(
        "config: rendered {} (branding={branding} -> {branding_dir})",
        dest.display()
    );
    if branding == "astra" && !root.join("engine/astra/branding").exists() {
        println!(
            "config: WARNING engine/astra/branding absent (lands P1-T03); configure needs `forge config --branding unofficial` until then"
        );
    }
    println!("config: next: export MOZCONFIG={}", dest.display());
    Ok(())
}

/// True when every added line of a patch already exists in its target files.
/// Used only to decide that a rebuilt tree already carries the patch; it is
/// intentionally conservative (any missing line -> false).
fn patch_content_present(engine: &Path, patch: &Path) -> bool {
    let text = match fs::read_to_string(patch) {
        Ok(t) => t,
        Err(_) => return false,
    };
    let body = match split_header(&text) {
        Ok((_, body)) => body,
        Err(_) => return false,
    };
    let mut saw_added = false;
    for chunk in body.split("\ndiff --git ") {
        let chunk = if chunk.starts_with("diff --git ") {
            chunk.to_string()
        } else {
            format!("diff --git {chunk}")
        };
        let mut target = None;
        let mut added: Vec<&str> = Vec::new();
        let mut is_new_file = false;
        for line in chunk.lines() {
            if line.starts_with("new file mode") {
                is_new_file = true;
            } else if let Some(rest) = line.strip_prefix("+++ b/") {
                target = Some(rest.trim().to_string());
            } else if let Some(rest) = line.strip_prefix('+') {
                if !line.starts_with("+++") && !rest.trim().is_empty() {
                    added.push(rest);
                }
            }
        }
        let Some(target) = target else { continue };
        if added.is_empty() {
            continue;
        }
        let path = engine.join(&target);
        if is_new_file {
            // A patch-created file can be edited after it lands (e.g. the
            // Windows blocker DNS fix). Its existence, not the original
            // body, proves the patch already ran.
            if !path.is_file() {
                return false;
            }
            saw_added = true;
            continue;
        }
        let Ok(current) = fs::read_to_string(&path) else {
            return false;
        };
        if !added
            .iter()
            .all(|line| current.lines().any(|have| have == *line))
        {
            return false;
        }
        saw_added = true;
    }
    saw_added
}

// Copy overlay/astra/** into engine/astra/ and apply the P2 hook list (P1-T05).
// Idempotent: re-copies the tree, skips patches that already apply reversed.
fn cmd_overlay(root: &Path, os: &str) -> Result<(), String> {
    let src = root.join("overlay/astra");
    if !src.join("moz.build").exists() {
        return Err("overlay/astra/moz.build missing".into());
    }
    let engine = root.join("engine");
    if !engine.join("mach").exists() {
        return Err("engine/ source absent (run `forge fetch` first)".into());
    }
    let dest = engine.join("astra");
    if dest.exists() {
        fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
    }
    copy_dir(root, &src, &dest)?;
    println!("overlay: copied overlay/astra -> engine/astra");
    // Apply hook patches in order (P2 list; full series handling is P1-T12).
    let mut patches: Vec<std::path::PathBuf> = Vec::new();
    let dir = root.join("patches");
    if dir.exists() {
        let mut entries: Vec<_> = fs::read_dir(&dir)
            .map_err(|e| e.to_string())?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().map(|x| x == "patch").unwrap_or(false))
            .collect();
        entries.sort();
        patches = entries;
    }
    if patches.is_empty() {
        println!("overlay: no patches/*.patch to apply");
    }
    for p in &patches {
        let name = p.file_name().unwrap().to_string_lossy().into_owned();
        if let Some(only) = patch_os(p) {
            if only != os {
                println!("overlay: {name} skipped (OS: {only})");
                continue;
            }
        }
        // Already applied? `git apply --reverse --check` exits 0 only then.
        // Cargo.lock is a derived vendored artifact: later patches and
        // `mach vendor rust` rewrite it, so reverse-checking it would make an
        // already-applied patch look unapplied on a rebuilt tree.
        let applied = Command::new("git")
            .args([
                "apply",
                "--reverse",
                "--check",
                "--exclude=Cargo.lock",
                &p.to_string_lossy(),
            ])
            .current_dir(&engine)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if applied {
            println!("overlay: {name} already applied, skipping");
            continue;
        }
        // A rebuilt tree can have later commits that make the exact reverse
        // check fail (Cargo.lock, regenerated files) while the patch content
        // is clearly present. Never re-apply over it: the failure mode is a
        // duplicate hunk/new-file error that hides the real state.
        if patch_content_present(&engine, p) {
            println!("overlay: {name} content already present, skipping");
            continue;
        }
        run("git", &["apply", "-v", &p.to_string_lossy()], &engine)?;
        println!("overlay: applied {name}");
    }
    // The blocker's source of truth lives in `blocker/`, never in the patch
    // body or the fetched engine. Stage it after the series so a fresh tree
    // gets the patch-created files and an existing tree is refreshed in place.
    stage_blocker(root, &engine)?;
    if os == "linux" {
        stage_passkeys(root, &engine)?;
    } else {
        // ASTRA-0014 is OS: linux on purpose. Applying it here would register
        // `@astra/passkeys;1` over a vault crate that does not build with this
        // toolchain (passkeys/engine/src/vault.rs still calls
        // `std::os::unix::fs` and `OpenOptions::mode`), and Windows passkey
        // create/sign is already served by `WinWebAuthnService` (Windows
        // Hello). See patches/ASTRA-0014-astra-passkeys.patch header.
        println!(
            "overlay: passkeys/engine skipped on {os} (ASTRA-0014 is Linux-only; \
             Windows passkeys go through Windows Hello)"
        );
    }
    // Sanity: the wiring targets must exist after overlay.
    for f in [
        "astra/moz.build",
        "astra/jar.mn",
        "astra/host/HostAPI.sys.mjs",
        "astra/chrome/hello.html",
        "browser/app.mozbuild",
    ] {
        if !engine.join(f).exists() {
            return Err(format!("overlay: expected {f} missing after apply"));
        }
    }
    render_branding(root)?;
    println!("overlay: done (chrome://astra/ + resource://astra/ staged)");
    Ok(())
}

/// Copy `passkeys/engine/**` into the in-tree Rust component linked by
/// `authrs_bridge` (ASTRA-0014). Derived artifact: edit `passkeys/` and re-run
/// `forge overlay`.
fn stage_passkeys(root: &Path, engine: &Path) -> Result<(), String> {
    let src = root.join("passkeys/engine");
    if !src.join("src/lib.rs").exists() {
        return Err("passkeys/engine/src/lib.rs missing (source of truth)".into());
    }
    let dest = engine.join("toolkit/components/astra_passkeys");
    if dest.exists() {
        fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
    }
    copy_dir(root, &src, &dest)?;
    println!("overlay: staged passkeys/engine -> toolkit/components/astra_passkeys");
    Ok(())
}

/// Copy `blocker/engine/**` into the in-tree component and the shipped data
/// files into `engine/astra/blocker/`. These copies are derived artifacts;
/// edit `blocker/` and re-run `forge overlay`.
fn stage_blocker(root: &Path, engine: &Path) -> Result<(), String> {
    let src = root.join("blocker/engine");
    if !src.join("src/lib.rs").exists() {
        return Err("blocker/engine/src/lib.rs missing (source of truth)".into());
    }
    let dest = engine.join("toolkit/components/astra_blocker_engine");
    if dest.exists() {
        fs::remove_dir_all(&dest).map_err(|e| e.to_string())?;
    }
    copy_dir(root, &src, &dest)?;
    println!("overlay: staged blocker/engine -> toolkit/components/astra_blocker_engine");

    let data_dest = engine.join("astra/blocker");
    if data_dest.exists() {
        fs::remove_dir_all(&data_dest).map_err(|e| e.to_string())?;
    }
    fs::create_dir_all(data_dest.join("seed")).map_err(|e| e.to_string())?;
    for (from, to) in [
        ("blocker/lists/catalog.json", "catalog.json"),
        ("blocker/resources/resources.json", "resources.json"),
    ] {
        let source = root.join(from);
        if !source.exists() {
            return Err(format!(
                "overlay: {from} missing (run blocker/tools/sync.py)"
            ));
        }
        fs::copy(&source, data_dest.join(to)).map_err(|e| e.to_string())?;
    }
    let seed = root.join("blocker/seed");
    if seed.exists() {
        for entry in fs::read_dir(&seed).map_err(|e| e.to_string())? {
            let path = entry.map_err(|e| e.to_string())?.path();
            if path.extension().map(|e| e == "gz").unwrap_or(false) {
                let name = path.file_name().unwrap().to_string_lossy().into_owned();
                fs::copy(&path, data_dest.join("seed").join(name)).map_err(|e| e.to_string())?;
            }
        }
    }
    println!("overlay: staged blocker data -> astra/blocker (catalog, resources, seed)");
    Ok(())
}

// ---- P1-T12: patch series model (§6.3) ----
// Patch files are `Patch-Id: ASTRA-NNNN` headers (lines up to the first
// line that is exactly `---`), then a `git diff` body. std-only: no serde.

const REQUIRED_FIELDS: [&str; 9] = [
    "Patch-Id",
    "Title",
    "Tier",
    "Upstream-Files",
    "Intent",
    "Risk",
    "Test",
    "Verified-On",
    "Removal-Plan",
];

fn list_patches(root: &Path) -> Result<Vec<PathBuf>, String> {
    let dir = root.join("patches");
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut entries: Vec<PathBuf> = fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().map(|x| x == "patch").unwrap_or(false))
        .collect();
    entries.sort();
    Ok(entries)
}

// Split patch text into (header lines, body). Errors when the `---`
// separator is missing. Body lines that happen to be `---` (a filename
// starting with `--`) are not our series' convention; the first
// column-0 `---` ends the header.
fn split_header(text: &str) -> Result<(Vec<String>, String), String> {
    let lines: Vec<&str> = text.lines().collect();
    let sep = lines.iter().position(|l| l.trim_end() == "---");
    match sep {
        Some(i) => Ok((
            lines[..i].iter().map(|s| s.to_string()).collect(),
            lines[i + 1..].join("\n"),
        )),
        None => Err("missing header/body `---` separator".into()),
    }
}

fn header_map(header: &[String]) -> std::collections::HashMap<String, String> {
    let mut m = std::collections::HashMap::new();
    for l in header {
        if let Some((k, v)) = l.split_once(':') {
            m.entry(k.trim().to_string())
                .or_insert(v.trim().to_string());
        }
    }
    m
}

fn upstream_files_of(map: &std::collections::HashMap<String, String>) -> Vec<String> {
    map.get("Upstream-Files")
        .map(|v| {
            v.split(|c| c == ',' || c == ' ')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// True when the patch body creates `path` as a new file (`new file mode`
/// hunk with a matching `+++ b/<path>`). Used by the lint carve-out for
/// patches that add new files (e.g. ASTRA-0004): the Upstream-Files entries
/// for those files cannot exist at the engine baseline by construction.
fn patch_adds_new_file(body: &str, path: &str) -> bool {
    let mut new_file = false;
    for line in body.lines() {
        if line.starts_with("new file mode") {
            new_file = true;
            continue;
        }
        if line.starts_with("+++ b/") {
            if new_file && line["+++ b/".len()..].trim() == path {
                return true;
            }
            new_file = false;
        } else if !line.starts_with("+++")
            && !line.starts_with("---")
            && !line.starts_with("diff ")
            && !line.starts_with("index ")
        {
            new_file = false;
        }
    }
    false
}

// Root (baseline) commit of the engine/ git repo — the `forge fetch`
// `baseline: firefox <version>` commit. Falls back to the root commit.
fn find_baseline(engine: &Path) -> Result<String, String> {
    if let Ok(h) = run(
        "git",
        &["log", "--format=%H", "--grep=^baseline:", "--reverse"],
        engine,
    ) {
        if let Some(first) = h.lines().next().filter(|s| !s.is_empty()) {
            return Ok(first.to_string());
        }
    }
    let roots = run("git", &["rev-list", "--max-parents=0", "HEAD"], engine)?;
    roots
        .lines()
        .next()
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .ok_or_else(|| "engine/: no commits found".into())
}

fn git_check(engine: &Path, args: &[&str]) -> bool {
    Command::new("git")
        .args(args)
        .current_dir(engine)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn json_escape(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o
}

// Patch header lint: §6.3 mandatory fields + Tier rules + `git apply --check` (P1-T05/P1-T12).
// Tier rules: Tier ∈ {P0,P1,P2,P3}; every patch lists ≥1 upstream file;
// P3 (experimental) must carry a real removal plan (not "none...").
// Upstream-Files must exist at the engine baseline; Verified-On must equal
// the pinned upstream.toml version; Patch-Id must match the filename and
// the series must be numbered in order.
fn cmd_lint(root: &Path) -> Result<(), String> {
    let entries = list_patches(root)?;
    if entries.is_empty() {
        println!("lint: no patches to check");
        return Ok(());
    }
    let up = read_upstream(root);
    let pinned = up.get("version").cloned().unwrap_or_default();
    let engine = root.join("engine");
    let have_engine_git = engine.join(".git").exists();
    let baseline = if have_engine_git {
        find_baseline(&engine).ok()
    } else {
        None
    };
    let mut ok = true;
    let mut seen: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut ids: Vec<String> = Vec::new();
    for p in &entries {
        let name = p.file_name().unwrap().to_string_lossy().into_owned();
        let text = fs::read_to_string(p).map_err(|e| e.to_string())?;
        let (header, body) = match split_header(&text) {
            Ok(v) => v,
            Err(e) => {
                println!("lint: {name}: {e}");
                ok = false;
                continue;
            }
        };
        let map = header_map(&header);
        for field in REQUIRED_FIELDS {
            match map.get(field) {
                Some(v) if !v.trim().is_empty() => {}
                _ => {
                    println!("lint: {name}: missing header field {field}");
                    ok = false;
                }
            }
        }
        let id = map.get("Patch-Id").cloned().unwrap_or_default();
        if !id.is_empty() {
            if !(name == format!("{id}.patch") || name.starts_with(&format!("{id}-"))) {
                println!("lint: {name}: filename does not start with Patch-Id {id}");
                ok = false;
            }
            if let Some(prev) = seen.get(&id) {
                println!("lint: {name}: duplicate Patch-Id {id} (also in {prev})");
                ok = false;
            } else {
                seen.insert(id.clone(), name.clone());
            }
            ids.push(id);
        }
        let tier = map
            .get("Tier")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if !["P0", "P1", "P2", "P3"].contains(&tier.as_str()) {
            println!("lint: {name}: bad Tier {tier}");
            ok = false;
        } else if tier == "P3" {
            let rp = map
                .get("Removal-Plan")
                .map(|s| s.to_lowercase())
                .unwrap_or_default();
            if rp.is_empty() || rp.starts_with("none") || rp == "tbd" || rp == "n/a" {
                println!(
                    "lint: {name}: Tier P3 (experimental) needs a real Removal-Plan, not {rp:?}"
                );
                ok = false;
            }
        }
        let files = upstream_files_of(&map);
        if map.contains_key("Upstream-Files") && files.is_empty() {
            println!("lint: {name}: Upstream-Files lists no files");
            ok = false;
        }
        for f in &files {
            let exists = match &baseline {
                Some(b) => git_check(&engine, &["cat-file", "-e", &format!("{b}:{f}")]),
                None => engine.join(f).exists(),
            };
            if have_engine_git && baseline.is_some() && !exists {
                // Carve-out (P4-T02, BLOCKER_WIRING.md §6): an entry missing
                // at baseline is accepted when the patch body creates it
                // (`new file` hunk). `forge export` requires the entry to
                // keep covering the new file; without the entry the next
                // export would silently drop it.
                if patch_adds_new_file(&body, f) {
                    println!("lint: {name}: Upstream-Files entry is patch-added new file: {f}");
                } else {
                    println!("lint: {name}: Upstream-Files entry missing at baseline: {f}");
                    ok = false;
                }
            } else if !have_engine_git && !engine.join(f).exists() {
                println!(
                    "lint: {name}: (no engine checkout) cannot verify Upstream-Files entry: {f}"
                );
            }
        }
        if !pinned.is_empty() && pinned != "UNVERIFIED" {
            match map.get("Verified-On") {
                Some(v) if v.trim() == pinned => {}
                Some(v) => {
                    println!("lint: {name}: Verified-On {v} != pinned upstream {pinned}");
                    ok = false;
                }
                None => {}
            }
        }
        // Must apply cleanly OR already be applied (reverse-checks clean).
        // Cargo.lock is excluded from the forward check: it is a generated
        // lockfile touched by adjacent series patches (e.g. ASTRA-0003 inserts
        // astra_blocker_engine right where ASTRA-0014's hunk expects it), so a
        // later patch can only match once its predecessors are applied — which
        // is exactly how `forge import` applies the series. The reverse check
        // already excludes it for the same reason; all other files are still
        // strictly checked in both directions.
        if engine.join("mach").exists() {
            let pstr = p.to_string_lossy().into_owned();
            let clean = git_check(
                &engine,
                &["apply", "--check", "--exclude=Cargo.lock", &pstr],
            );
            let applied = git_check(
                &engine,
                &[
                    "apply",
                    "--reverse",
                    "--check",
                    "--exclude=Cargo.lock",
                    &pstr,
                ],
            );
            if clean || applied {
                println!(
                    "lint: {name}: applies {}",
                    if applied {
                        "(already applied)"
                    } else {
                        "cleanly"
                    }
                );
            } else {
                println!("lint: {name}: DOES NOT APPLY");
                ok = false;
            }
        }
    }
    let mut ordered = ids.clone();
    ordered.sort();
    if ids != ordered {
        println!("lint: patch series out of Patch-Id order");
        ok = false;
    }
    if !ok {
        return Err("lint: patch header/apply failures (see above)".into());
    }
    println!("lint: all {} patch(es) clean", entries.len());
    Ok(())
}

// `forge export`: regenerate patches/*.patch bodies from the live engine/
// tree (diff of each patch's Upstream-Files vs the fetch baseline commit),
// preserving the §6.3 headers. Fails (before writing anything) when the
// engine tree holds changes no patch covers, so the series never silently
// drops upstream drift.
/// Paths the export drift check ignores: derived or bookkeeping files that no
/// patch owns. The fetch marker changed when the signer pin was added, and a
/// baseline made before that must not be reported as uncovered source drift.
fn export_ignores(path: &str) -> bool {
    path == ".forge-fetch-ok" || path.starts_with("third_party/rust/") || path.starts_with("astra/")
}

fn cmd_export(root: &Path) -> Result<(), String> {
    let engine = root.join("engine");
    if !engine.join("mach").exists() {
        return Err("engine/ source absent (run `forge fetch` first)".into());
    }
    let entries = list_patches(root)?;
    if entries.is_empty() {
        return Err(
            "no patches/*.patch yet: create the first ASTRA-0001 header, then export".into(),
        );
    }
    let baseline = find_baseline(&engine)?;
    struct Item {
        path: PathBuf,
        name: String,
        header: Vec<String>,
        files: Vec<String>,
    }
    let mut items: Vec<Item> = Vec::new();
    let mut covered: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for p in &entries {
        let name = p.file_name().unwrap().to_string_lossy().into_owned();
        let text = fs::read_to_string(p).map_err(|e| e.to_string())?;
        let (header, _) = split_header(&text)
            .map_err(|e| format!("export: {name}: {e} (fix the header first)"))?;
        let files = upstream_files_of(&header_map(&header));
        if files.is_empty() {
            return Err(format!("export: {name}: Upstream-Files lists no files"));
        }
        for f in &files {
            covered.entry(f.clone()).or_insert_with(|| name.clone());
        }
        items.push(Item {
            path: p.clone(),
            name,
            header,
            files,
        });
    }
    // Untouched-by-baseline new files are invisible to `git diff` until they
    // are intent-to-add: register every listed Upstream-File that exists in
    // the worktree but is untracked, so both the uncovered-drift check and
    // the body refresh below see real `new file` hunks with full content.
    // (Without this, export silently drops new files — e.g. ASTRA-0004's
    // whole crate vanished on refresh.) Intent-to-add touches only the
    // engine index, never file content.
    {
        let mut untracked: Vec<&str> = Vec::new();
        for it in &items {
            for f in &it.files {
                let tracked = run("git", &["ls-files", "--error-unmatch", f], &engine).is_ok();
                if !tracked && engine.join(f).exists() {
                    untracked.push(f.as_str());
                }
            }
        }
        if !untracked.is_empty() {
            let mut args: Vec<&str> = vec!["add", "--intent-to-add", "-N", "--"];
            args.extend(untracked);
            run("git", &args, &engine)?;
        }
    }
    // Fail fast on uncovered drift (before rewriting anything).
    let short = baseline.chars().take(12).collect::<String>();
    let touched = run(
        "git",
        &["diff", "--name-only", &baseline, "--", "."],
        &engine,
    )?;
    let uncovered: Vec<&str> = touched
        .lines()
        .map(str::trim)
        .filter(|f| !f.is_empty() && !covered.contains_key(*f) && !export_ignores(f))
        .collect();
    if !uncovered.is_empty() {
        let mut msg =
            format!("export: engine/ has changes no patch covers (diff vs baseline {short}):\n");
        for f in uncovered {
            msg.push_str(&format!("  {f}\n"));
        }
        msg.push_str(
            "create patches/ASTRA-00NN-<slug>.patch with a §6.3 header, then re-run export",
        );
        return Err(msg);
    }
    let mut refreshed = 0;
    for it in &items {
        let mut args: Vec<&str> = vec!["diff", &baseline, "--"];
        let owned: Vec<String> = it.files.clone();
        let refs: Vec<&str> = owned.iter().map(|s| s.as_str()).collect();
        args.extend(refs);
        let body = run_raw("git", &args, &engine)?;
        if body.trim().is_empty() {
            println!(
                "export: {}: no live diff vs baseline, keeping existing body",
                it.name
            );
            continue;
        }
        let mut out = it.header.join("\n");
        out.push_str("\n---\n");
        // Trim only the trailing newlines, never a final blank context line:
        // a hunk whose last line is a blank context line is still part of the
        // hunk and stripping its space corrupts the patch.
        out.push_str(body.trim_end_matches('\n'));
        out.push('\n');
        fs::write(&it.path, &out).map_err(|e| e.to_string())?;
        println!(
            "export: {}: body refreshed ({} file(s))",
            it.name,
            it.files.len()
        );
        refreshed += 1;
    }
    println!(
        "export: done ({refreshed}/{} patch bodies from engine@{short})",
        items.len()
    );
    Ok(())
}

struct PatchStatus {
    id: String,
    file: String,
    tier: String,
    status: String,
    detail: String,
    added: usize,
}

// `patch -p1 --dry-run` detail for a patch that does not apply cleanly:
// surfaces offset/fuzz hunks (git apply --check is binary). Best-effort:
// returns "patch(1) unavailable" when the tool is missing.
fn patch_dryrun_detail(engine: &Path, patch_abs: &str) -> String {
    let out = Command::new("patch")
        .args(["-p1", "--dry-run", "-f"])
        .current_dir(engine)
        .arg("-i")
        .arg(patch_abs)
        .output();
    let out = match out {
        Ok(o) => o,
        Err(_) => return "patch(1) unavailable".into(),
    };
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let mut hits: Vec<&str> = text
        .lines()
        .filter(|l| {
            let l = l.to_lowercase();
            l.contains("offset")
                || l.contains("fuzz")
                || l.contains("succeed")
                || l.contains("fail")
        })
        .take(3)
        .collect();
    if hits.is_empty() {
        hits = text.lines().take(2).collect();
    }
    let d: Vec<String> = hits.into_iter().map(|s| s.trim().to_string()).collect();
    let mut s = d.join(" / ");
    if s.is_empty() {
        s = if out.status.success() {
            "dry-run ok".into()
        } else {
            "dry-run failed".into()
        };
    }
    if s.len() > 300 {
        s.truncate(300);
    }
    s
}

fn count_added(body: &str) -> (usize, usize) {
    let mut added = 0;
    let mut removed = 0;
    for l in body.lines() {
        if l.starts_with("+++") || l.starts_with("---") {
            continue;
        } else if l.starts_with('+') {
            added += 1;
        } else if l.starts_with('-') {
            removed += 1;
        }
    }
    (added, removed)
}

// `forge import [--check]`: apply patches/*.patch in series order with
// 3-way fallback. Per-patch clean/offset/fuzz/conflict report goes to
// out/patch-health.json; on success the docs hook refreshes
// docs/astra/UPSTREAM.md. --check only classifies, never writes engine/.
fn cmd_import(root: &Path, check_only: bool, os: &str) -> Result<(), String> {
    let engine = root.join("engine");
    if !engine.join("mach").exists() {
        return Err("engine/ source absent (run `forge fetch` first)".into());
    }
    let entries = list_patches(root)?;
    if entries.is_empty() {
        println!("import: no patches to apply");
        return Ok(());
    }
    let baseline = find_baseline(&engine)?;
    let mut report: Vec<PatchStatus> = Vec::new();
    let mut conflicts = 0;
    for p in &entries {
        let name = p.file_name().unwrap().to_string_lossy().into_owned();
        // Rust's canonicalize returns a verbatim `\\?\E:\...` path on Windows;
        // Git for Windows rejects that prefix.
        let pabs = fs::canonicalize(p)
            .map(strip_verbatim)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .into_owned();
        let text = fs::read_to_string(p).map_err(|e| e.to_string())?;
        let (header, body) = match split_header(&text) {
            Ok(v) => v,
            Err(e) => {
                report.push(PatchStatus {
                    id: name.clone(),
                    file: name.clone(),
                    tier: "?".into(),
                    status: "bad-header".into(),
                    detail: e,
                    added: 0,
                });
                conflicts += 1;
                continue;
            }
        };
        let map = header_map(&header);
        let id = map.get("Patch-Id").cloned().unwrap_or_else(|| name.clone());
        let tier = map.get("Tier").cloned().unwrap_or_else(|| "?".into());
        let (added, _) = count_added(&body);
        let mut push = |status: &str, detail: String| {
            report.push(PatchStatus {
                id: id.clone(),
                file: name.clone(),
                tier: tier.clone(),
                status: status.into(),
                detail,
                added,
            });
        };
        if let Some(only) = patch_os(p) {
            if only != os {
                println!("import: {name}: skipped (OS: {only})");
                push("skipped", format!("OS: {only}"));
                continue;
            }
        }
        if git_check(&engine, &["apply", "--reverse", "--check", &pabs]) {
            println!("import: {name}: already applied, skipping");
            push("already-applied", "reverse-check clean".into());
            continue;
        }
        if check_only {
            if git_check(&engine, &["apply", "--check", &pabs]) {
                println!("import: {name}: would apply cleanly");
                push("clean", "applies cleanly (git apply --check)".into());
            } else {
                let d = patch_dryrun_detail(&engine, &pabs);
                println!("import: {name}: needs 3-way or conflicts ({d})");
                push("needs-three-way-or-conflict", d);
            }
            continue;
        }
        if git_check(&engine, &["apply", "--check", &pabs]) {
            match run("git", &["apply", "-v", &pabs], &engine) {
                Ok(_) => {
                    println!("import: {name}: applied cleanly");
                    push("clean", "applies cleanly (git apply --check)".into());
                }
                Err(e) => {
                    println!("import: {name}: CONFLICT ({e})");
                    push("conflict", e);
                    conflicts += 1;
                }
            }
            continue;
        }
        let detail = patch_dryrun_detail(&engine, &pabs);
        match run("git", &["apply", "--3way", "-v", &pabs], &engine) {
            Ok(_) => {
                println!("import: {name}: applied via 3-way ({detail})");
                push("three-way", detail);
            }
            Err(e) => {
                println!("import: {name}: CONFLICT ({e}; {detail})");
                push("conflict", format!("{e}; {detail}"));
                conflicts += 1;
            }
        }
    }
    write_health_json(root, &baseline, &report)?;
    if conflicts > 0 {
        return Err(format!(
            "import: {conflicts} patch(es) conflicted (see out/patch-health.json)"
        ));
    }
    if check_only {
        println!(
            "import: check only, engine/ untouched ({} patch(es) classified)",
            report.len()
        );
        return Ok(());
    }
    match update_docs_hook(root, &report) {
        Ok(n) => println!("import: docs hook refreshed {n} UPSTREAM.md row(s)"),
        Err(e) => println!("import: WARNING docs hook skipped ({e})"),
    }
    // Vendored Rust sources are derived artifacts (Cargo.toml/lock +
    // registry), not patch content: regenerate them so the tree builds.
    // Failures are warnings, not errors — `cargo vet` drift on Mozilla's
    // own crates can block vendoring while our deps are fine (P4-T02);
    // the build fails fast with a missing-crate error if anything needed
    // is actually absent.
    let vendor = if os == "windows" {
        let shell = Path::new("C:\\mozilla-build\\start-shell.bat");
        if !shell.exists() {
            Err("C:\\mozilla-build\\start-shell.bat absent".to_string())
        } else {
            let mozconfig = env::var("MOZCONFIG")
                .map(PathBuf::from)
                .unwrap_or_else(|_| root.join("out/mozconfig.windows"));
            // MSYS2 logs in as MSYS and drops USERPROFILE, so both config.guess
            // (host msys) and Python's Path.home() fail unless the shell script
            // restores them. cmd.exe mangles nested quotes, so the commands go
            // through a .sh/.bat pair like the build path.
            let script = format!(
                "set -e\n\
                 export MSYSTEM=MINGW64\n\
                 export USERPROFILE=\"$(cygpath -w \"$HOME\")\"\n\
                 export MOZBUILD_STATE_PATH=\"$(cygpath -w \"$HOME/.mozbuild\")\"\n\
                 export ProgramFiles=\"${{PROGRAMFILES:-C:/Program Files}}\"\n\
                 export ProgramW6432=\"${{PROGRAMW6432:-$ProgramFiles}}\"\n\
                 cd {} && export MOZCONFIG={} && ./mach vendor rust --ignore-modified --force\n",
                to_msys_path(&engine),
                to_msys_path(&mozconfig)
            );
            let script_path = root.join("out").join(".forge-import-windows.sh");
            if let Some(parent) = script_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            fs::write(&script_path, script)
                .map_err(|e| format!("import: write {}: {e}", script_path.display()))?;
            let bat_path = root.join("out").join(".forge-import-windows.bat");
            let bat = format!(
                "@call C:\\mozilla-build\\start-shell.bat -no-start -defterm -c \"bash {}\"\r\n",
                to_msys_path(&script_path)
            );
            fs::write(&bat_path, bat)
                .map_err(|e| format!("import: write {}: {e}", bat_path.display()))?;
            Command::new("cmd")
                .arg("/C")
                .arg(&bat_path)
                .output()
                .map_err(|e| format!("spawn MozillaBuild: {e}"))
        }
    } else {
        let mut cmd = Command::new("./mach");
        cmd.args(["vendor", "rust", "--ignore-modified"])
            .current_dir(&engine);
        if std::env::var("MOZCONFIG").is_err() {
            let rendered = root.join("out/mozconfig.linux");
            if rendered.exists() {
                cmd.env("MOZCONFIG", &rendered);
            }
        }
        cmd.output().map_err(|e| format!("spawn mach: {e}"))
    };
    match vendor {
        Ok(o) if o.status.success() => println!("import: vendored Rust sources refreshed"),
        Ok(o) => println!(
            "import: WARNING `mach vendor rust` incomplete ({}); see docs/astra/BLOCKER_WIRING.md §4",
            String::from_utf8_lossy(&o.stderr)
                .trim()
                .lines()
                .last()
                .unwrap_or("")
        ),
        Err(e) => println!("import: WARNING vendor skipped ({e})"),
    }
    println!(
        "import: done ({} patch(es), health in out/patch-health.json)",
        report.len()
    );
    Ok(())
}

fn write_health_json(root: &Path, baseline: &str, report: &[PatchStatus]) -> Result<(), String> {
    let out_dir = root.join("out");
    fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let up = read_upstream(root);
    let version = up.get("version").cloned().unwrap_or_default();
    let mut s = String::from("{\n");
    s.push_str(&format!("  \"version\": \"{}\",\n", json_escape(&version)));
    s.push_str(&format!("  \"baseline\": \"{}\",\n", json_escape(baseline)));
    s.push_str("  \"patches\": [\n");
    for (i, r) in report.iter().enumerate() {
        s.push_str(&format!(
            "    {{\"id\": \"{}\", \"file\": \"{}\", \"tier\": \"{}\", \"status\": \"{}\", \"added_lines\": {}, \"detail\": \"{}\"}}{}\n",
            json_escape(&r.id), json_escape(&r.file), json_escape(&r.tier),
            json_escape(&r.status), r.added, json_escape(&r.detail),
            if i + 1 == report.len() { "" } else { "," }
        ));
    }
    let n_conflict = report
        .iter()
        .filter(|r| r.status == "conflict" || r.status == "bad-header")
        .count();
    s.push_str(&format!(
        "  ],\n  \"summary\": {{\"total\": {}, \"conflicts\": {}}}\n}}\n",
        report.len(),
        n_conflict
    ));
    fs::write(out_dir.join("patch-health.json"), &s).map_err(|e| e.to_string())?;
    println!("import: wrote out/patch-health.json");
    Ok(())
}

// Refresh the backticked leading status token of a Patch health Status
// cell and stamp/refresh a "via `forge import` <date>" suffix. All other
// prose (verification evidence from earlier phases) is preserved.
fn refresh_status_cell(cell: &str, status: &str, date: &str) -> String {
    let mut s = cell.trim().to_string();
    if s.starts_with('`') {
        if let Some(end) = s[1..].find('`') {
            s.replace_range(..end + 2, &format!("`{status}`"));
        } else {
            s = format!("`{status}` {s}");
        }
    } else {
        s = format!("`{status}` — {s}");
    }
    let stamp = "via `forge import` ";
    if let Some(pos) = s.find(stamp) {
        let after = pos + stamp.len();
        let rest = s[after..].to_string();
        let is_date = rest.len() >= 10
            && rest.chars().take(10).enumerate().all(|(i, c)| {
                if i == 4 || i == 7 {
                    c == '-'
                } else {
                    c.is_ascii_digit()
                }
            });
        if is_date {
            s.replace_range(after..after + 10, date);
        } else {
            s.insert_str(after, &format!("{date} "));
        }
    } else {
        s.push_str(&format!(" · {stamp}{date}"));
    }
    s
}

fn strip_parens(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    let mut depth: usize = 0;
    for c in s.chars() {
        match c {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            _ => {
                if depth == 0 {
                    o.push(c);
                }
            }
        }
    }
    o
}

fn first_ints(line: &str, n: usize) -> Vec<usize> {
    // Budgets live inside "(...)" groups ("budget ≤ 1,500"); strip those
    // so only the live counts are compared.
    let scrubbed = strip_parens(line);
    let line = scrubbed.as_str();
    let mut nums = Vec::new();
    let mut cur = String::new();
    for c in line.chars() {
        if c.is_ascii_digit() || c == ',' {
            if c != ',' {
                cur.push(c);
            }
        } else if !cur.is_empty() {
            if let Ok(v) = cur.parse() {
                nums.push(v);
            }
            cur.clear();
            if nums.len() == n {
                break;
            }
        }
    }
    if !cur.is_empty() && nums.len() < n {
        if let Ok(v) = cur.parse() {
            nums.push(v);
        }
    }
    nums
}
fn update_docs_hook(root: &Path, report: &[PatchStatus]) -> Result<usize, String> {
    let path = root.join("docs/astra/UPSTREAM.md");
    if !path.exists() {
        return Err("docs/astra/UPSTREAM.md missing".into());
    }
    let date = run("date", &["+%F"], root).unwrap_or_else(|_| "undated".into());
    let text = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let fp = compute_footprint(root)?;
    let mut touched = 0;
    let mut out: Vec<String> = Vec::new();
    for line in text.lines() {
        if line.starts_with("- Footprint budget:") {
            // Rewrite only when the numbers actually changed, so the
            // sentence tail ("Headroom intact." etc.) written by humans
            // is never clobbered by a no-op import.
            let have = first_ints(line, 3);
            let want = vec![fp.lines_p2_p3, fp.patches, fp.p3];
            if have == want {
                out.push(line.to_string());
            } else {
                out.push(format!(
                    "- Footprint budget: {} upstream lines touched (budget ≤ 1,500), {} patches (≤ 60), {} P3.",
                    fp.lines_p2_p3, fp.patches, fp.p3
                ));
            }
            continue;
        }
        if line.starts_with('|') {
            let cells: Vec<&str> = line.split('|').collect();
            // | Patch | Tier | Upstream files touched | Status |
            if cells.len() >= 5 {
                let row_id = cells[1].trim().split_whitespace().next().unwrap_or("");
                if let Some(r) = report.iter().find(|r| r.id == row_id) {
                    // Table health reads `clean` when the patch is applied
                    // (already or just now); the precise import status stays
                    // in out/patch-health.json.
                    let shown = if r.status == "already-applied" {
                        "clean"
                    } else {
                        r.status.as_str()
                    };
                    let status = refresh_status_cell(cells[4], shown, date.trim());
                    out.push(format!(
                        "|{}|{}|{}| {status} |",
                        cells[1], cells[2], cells[3]
                    ));
                    touched += 1;
                    continue;
                }
            }
        }
        out.push(line.to_string());
    }
    let mut final_text = out.join("\n");
    final_text.push('\n');
    fs::write(&path, &final_text).map_err(|e| e.to_string())?;
    Ok(touched)
}

struct Footprint {
    lines_p2_p3: usize,
    patches: usize,
    p3: usize,
}

// §6.7 footprint: added+removed diff-body lines over Tier P2/P3 patches,
// patch count, P3 count. Header lines never count (body only).
fn compute_footprint(root: &Path) -> Result<Footprint, String> {
    let entries = list_patches(root)?;
    let mut lines = 0;
    let mut p3 = 0;
    for p in &entries {
        let name = p.file_name().unwrap().to_string_lossy().into_owned();
        let text = fs::read_to_string(p).map_err(|e| e.to_string())?;
        let (header, body) = split_header(&text).map_err(|e| format!("footprint: {name}: {e}"))?;
        let map = header_map(&header);
        let tier = map
            .get("Tier")
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        let (added, removed) = count_added(&body);
        if tier == "P2" || tier == "P3" {
            lines += added + removed;
        }
        if tier == "P3" {
            p3 += 1;
        }
    }
    Ok(Footprint {
        lines_p2_p3: lines,
        patches: entries.len(),
        p3,
    })
}

// `forge footprint`: enforce the §6.7 budget (defaults ≤4118 lines P2/P3,
// ≤60 patches, ≤8 P3). The 4105 ceiling was reviewed with ASTRA-0024
// (2026-11-29). D-72 raises it to 4118 for ASTRA-0022's structural AIWindow
// silence (D-71, #28/#31): the guards cost 13 body lines and the series had
// no headroom, so the lines are a recorded increase rather than hidden in
// another patch or dropped from the gate. Always writes
// out/footprint.json; exits 1 over budget with the offending dimensions named.
fn cmd_footprint(
    root: &Path,
    max_lines: usize,
    max_patches: usize,
    max_p3: usize,
) -> Result<(), String> {
    let fp = compute_footprint(root)?;
    let out_dir = root.join("out");
    fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    let ok = fp.lines_p2_p3 <= max_lines && fp.patches <= max_patches && fp.p3 <= max_p3;
    let json = format!(
        "{{\n  \"lines_p2_p3\": {}, \"patches\": {}, \"p3\": {},\n  \"budget\": {{\"lines\": {}, \"patches\": {}, \"p3\": {}}},\n  \"ok\": {}\n}}\n",
        fp.lines_p2_p3, fp.patches, fp.p3, max_lines, max_patches, max_p3, ok
    );
    fs::write(out_dir.join("footprint.json"), &json).map_err(|e| e.to_string())?;
    println!(
        "footprint: {} P2/P3 line(s) (budget ≤ {}), {} patch(es) (≤ {}), {} P3 (≤ {})",
        fp.lines_p2_p3, max_lines, fp.patches, max_patches, fp.p3, max_p3
    );
    if !ok {
        let mut over = Vec::new();
        if fp.lines_p2_p3 > max_lines {
            over.push(format!("lines {} > {}", fp.lines_p2_p3, max_lines));
        }
        if fp.patches > max_patches {
            over.push(format!("patches {} > {}", fp.patches, max_patches));
        }
        if fp.p3 > max_p3 {
            over.push(format!("P3 {} > {}", fp.p3, max_p3));
        }
        return Err(format!(
            "footprint: OVER BUDGET ({}) — see out/footprint.json",
            over.join(", ")
        ));
    }
    println!("footprint: within budget (report in out/footprint.json)");
    Ok(())
}

/// The objdir a mozconfig selects, so derived faster-build state can be read
/// and stamped beside it.
fn objdir_from_mozconfig(mozconfig: &Path, engine: &Path) -> Option<PathBuf> {
    let text = fs::read_to_string(mozconfig).ok()?;
    for line in text.lines() {
        let line = line.trim();
        if let Some(value) = line.strip_prefix("mk_add_options MOZ_OBJDIR=") {
            // The generated mozconfigs keep `@TOPSRCDIR@`; expand it before
            // resolving, or the stamp lands under a literal placeholder dir.
            let expanded = value
                .trim()
                .replace("@TOPSRCDIR@", &engine.to_string_lossy());
            let path = PathBuf::from(expanded);
            return Some(if path.is_absolute() {
                path
            } else {
                engine.join(path)
            });
        }
    }
    None
}

fn collect_relative(root: &Path, dir: &Path, out: &mut Vec<String>) -> std::io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            collect_relative(root, &path, out)?;
        } else {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| std::io::Error::other(e.to_string()))?
                .to_string_lossy()
                .replace('\\', "/");
            out.push(rel);
        }
    }
    Ok(())
}

/// A content digest of the staged overlay's app packaging unit: the generated
/// `jar.mn` plus every file name and size under `chrome/app`. The names are
/// what the faster install manifest records, so this changes exactly when the
/// manifest needs regenerating.
fn overlay_digest(engine: &Path) -> Option<String> {
    let jar = fs::read(engine.join("astra/jar.mn")).ok()?;
    let app = engine.join("astra/chrome/app");
    let mut files = Vec::new();
    collect_relative(&app, &app, &mut files).ok()?;
    files.sort();

    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut feed = |bytes: &[u8]| {
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    feed(&jar);
    for rel in &files {
        feed(rel.as_bytes());
        if let Ok(meta) = fs::metadata(app.join(rel)) {
            feed(&meta.len().to_le_bytes());
        }
    }
    Some(format!("{hash:016x}"))
}

// Run the build: `mach build` (full) or `mach build faster` (frontend-only, U-02).
// Defaults MOZCONFIG to out/mozconfig.linux and SCCACHE_DIR to out/sccache
// when the caller did not set them (the P1-T04 proven setup).
fn cmd_build(root: &Path, os: &str, faster: bool, jobs: Option<&str>) -> Result<(), String> {
    let engine = root.join("engine");
    if !engine.join("mach").exists() {
        return Err("engine/ source absent (run `forge fetch` first)".into());
    }
    let mozconfig = std::env::var("MOZCONFIG")
        .map(PathBuf::from)
        .unwrap_or_else(|_| root.join(format!("out/mozconfig.{os}")));
    if !mozconfig.exists() {
        return Err(format!(
            "build: {} absent (run `forge config --os {os}`)",
            mozconfig.display()
        ));
    }
    let sccache = std::env::var("SCCACHE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| root.join("out/sccache"));
    let mut mach_args: Vec<String> = vec!["build".into()];
    if faster {
        mach_args.push("faster".into());
    }
    if let Some(n) = jobs {
        mach_args.push(format!("-j{n}"));
    }

    // The objdir remembers the mozconfig it was configured with. Reusing it
    // avoids a reconfigure against a different file (which is what made
    // `forge build --os windows` die on a missing WASI sysroot here).
    let configured = engine.join(format!("obj-astra-{os}")).join(".mozconfig");
    let config = if std::env::var("MOZCONFIG").is_ok() {
        mozconfig.clone()
    } else if os == "windows" && configured.is_file() {
        configured
    } else {
        mozconfig.clone()
    };

    // `mach build faster` only re-runs the build backend when a jar.mn is
    // newer than `backend.FasterMakeBackend`. `forge overlay` copies files
    // with their source mtime, so a staged tree can carry an older timestamp
    // than the last backend run while its hashed asset names are new. The
    // backend then keeps the previous `faster/install_dist_bin`, whose asset
    // paths no longer exist. Detect the content change ourselves and bump the
    // one input make watches, so the manifest is regenerated automatically.
    let stamp = if faster {
        objdir_from_mozconfig(&config, &engine).map(|o| o.join("faster/.astra_overlay_digest"))
    } else {
        None
    };
    let regen_enabled = std::env::var("ASTRA_FORGE_NO_REGEN").is_err();
    if let (true, Some(stamp), Some(digest)) =
        (regen_enabled, stamp.as_ref(), overlay_digest(&engine))
    {
        let previous = fs::read_to_string(stamp).ok();
        if previous.as_deref().map(str::trim) != Some(digest.as_str()) {
            let jar = engine.join("astra/jar.mn");
            if let Ok(bytes) = fs::read(&jar) {
                if fs::write(&jar, bytes).is_ok() {
                    println!(
                        "build: UI asset list changed; regenerating the faster install manifest"
                    );
                }
            }
        }
    }

    let status = if os == "windows" {
        let shell = Path::new("C:\\mozilla-build\\start-shell.bat");
        if !shell.exists() {
            return Err(
                "build: C:\\mozilla-build\\start-shell.bat absent (install MozillaBuild)".into(),
            );
        }
        let nasm_dir = std::env::var("ASTRA_NASM_DIR").unwrap_or_else(|_| "C:\\tools\\nasm".into());
        let mut script = String::from("set -e\n");
        // MSYS2 logs in as MSYS, which makes config.guess report an unknown
        // "msys" host, and drops USERPROFILE, which Windows Python's
        // Path.home() needs before mach can create its state directory.
        script.push_str(
            "export MSYSTEM=MINGW64\n\
             export USERPROFILE=\"$(cygpath -w \"$HOME\")\"\n\
             export MOZBUILD_STATE_PATH=\"$(cygpath -w \"$HOME/.mozbuild\")\"\n\
             export ProgramFiles=\"${PROGRAMFILES:-C:/Program Files}\"\n\
             export ProgramW6432=\"${PROGRAMW6432:-$ProgramFiles}\"\n",
        );
        script.push_str(&format!(
            "export PATH=\"$HOME/.mozbuild/sccache:/c/Program Files/LLVM/bin:{}:$PATH\"\n\
             export NASM=\"{}/nasm.exe\"\n",
            to_msys_path(Path::new(&nasm_dir)),
            to_msys_path(Path::new(&nasm_dir))
        ));
        let _ = fs::create_dir_all(&sccache);
        script.push_str(&format!(
            "export SCCACHE_DIR={} SCCACHE_LOG=warn SCCACHE_ERROR_LOG={} \
             SCCACHE_IDLE_TIMEOUT=0\n\
             sccache --show-stats >/dev/null 2>&1 || sccache --start-server >/dev/null 2>&1 || true\n",
            to_msys_path(&sccache),
            to_msys_path(&sccache.join("error.log"))
        ));
        // The Windows configure recipe (docs/astra/WINDOWS_PORT.md) also needs
        // the two staged toolchain sources. Honour an explicit environment
        // value first, then the documented staging paths, and only when they
        // exist, so another machine is not pointed at a missing directory.
        for (key, fallback) in [
            (
                "MOZ_WINDOWS_APP_SDK_DIR",
                "D:\\astra-build\\windowsappsdk\\winappsdk-x86_64-pc-windows-msvc",
            ),
            (
                "MOZ_WINDOWS_RS_DIR",
                "D:\\astra-build\\windows-rs\\windows-0.62.2",
            ),
        ] {
            let value = std::env::var(key)
                .ok()
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| fallback.to_string());
            let path = Path::new(&value);
            if path.is_dir() {
                script.push_str(&format!(
                    "export {key}={}\n",
                    to_msys_path(path)
                ));
            }
        }
        script.push_str(&format!("export MOZCONFIG={}\n", to_msys_path(&config)));
        script.push_str(&format!(
            "cd {} && exec ./mach {}\n",
            to_msys_path(&engine),
            mach_args.join(" ")
        ));
        // Write the script to a file and hand only its path to `-c`. Passing
        // the script itself as one cmd.exe argument used to fail with
        // "The syntax of the command is incorrect.": cmd.exe mangles the
        // embedded double quotes Rust adds for `export PATH="/c/Program
        // Files/LLVM/bin:..."`. A path plus one word contains no quotes and
        // survives every layer.
        let script_path = root.join("out").join(format!(".forge-build-{os}.sh"));
        if let Some(parent) = script_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        fs::write(&script_path, script)
            .map_err(|e| format!("build: write {}: {e}", script_path.display()))?;
        // Two constraints, both learned the hard way. cmd.exe mangles the
        // quotes Rust adds around an argument containing a space, so the whole
        // command cannot be one `.arg()`. And start-shell.bat's `-c` takes
        // exactly one argument, so splitting it into "bash" plus a path makes
        // start-shell run a bare `bash` and exit 0 without building anything.
        // Putting the command in a .bat and handing cmd only that path satisfies
        // both: every token cmd sees is quote-free.
        let bat_path = root.join("out").join(format!(".forge-build-{os}.bat"));
        let bat = format!(
            "@call C:\\mozilla-build\\start-shell.bat -no-start -defterm -c \"bash {}\"\r\n",
            to_msys_path(&script_path)
        );
        fs::write(&bat_path, bat)
            .map_err(|e| format!("build: write {}: {e}", bat_path.display()))?;
        Command::new("cmd")
            .arg("/C")
            .arg(&bat_path)
            .status()
            .map_err(|e| format!("spawn MozillaBuild: {e}"))?
    } else {
        let mut cmd = Command::new("./mach");
        cmd.args(&mach_args)
            .current_dir(&engine)
            .env("MOZCONFIG", &mozconfig)
            .env("SCCACHE_DIR", &sccache);
        cmd.status().map_err(|e| format!("spawn mach: {e}"))?
    };
    if !status.success() {
        return Err("mach build failed (see output above)".into());
    }
    if let Some(stamp) = stamp.as_ref() {
        if let Some(digest) = overlay_digest(&engine) {
            if let Some(parent) = stamp.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::write(stamp, format!("{digest}\n"));
        }
    }
    if let Err(e) = install_core_binary(root, os) {
        // A missing sidecar must not fail a browser build; the shell answers
        // `unavailable` when no core sits beside the binary.
        println!("core: WARNING {e}");
    }
    println!("build: done");
    Ok(())
}

/// Build and install the Rust sidecar next to the browser binary (P5b).
/// `ASTRA_CORE_SKIP=1` opts out; `ASTRA_CORE_PROFILE=debug` builds the debug
/// profile instead of release.
fn install_core_binary(root: &Path, os: &str) -> Result<(), String> {
    if std::env::var("ASTRA_CORE_SKIP").ok().as_deref() == Some("1") {
        println!("core: skipped (ASTRA_CORE_SKIP=1)");
        return Ok(());
    }
    let profile = std::env::var("ASTRA_CORE_PROFILE").unwrap_or_else(|_| "release".into());
    let mut cmd = Command::new("cargo");
    cmd.args(["build", "-p", "astra-core", "--bin", "astra-core"]);
    if profile == "release" {
        cmd.arg("--release");
    }
    cmd.current_dir(root);
    let st = cmd.status().map_err(|e| format!("spawn cargo: {e}"))?;
    if !st.success() {
        return Err("astra-core build failed".into());
    }
    let suffix = exe_suffix(os);
    let src = root
        .join("target")
        .join(&profile)
        .join(format!("astra-core{suffix}"));
    let dist = root.join("engine").join(objdir_name(os)).join("dist/bin");
    if !dist.exists() {
        println!("core: no dist/bin yet; skipping install");
        return Ok(());
    }
    let dest = dist.join(format!("astra-core{suffix}"));
    // A running dev browser keeps `astra-core.exe` mapped, and Windows refuses
    // to overwrite a mapped image (os error 32) — which used to leave the
    // dist sidecar stale and only print a warning. Copy beside it, then try a
    // swap; when the file is opened without delete-sharing the rename fails
    // too, so the staged `.new` stays for `Boot.launchCore` to swap at the
    // next launch.
    let staged = dist.join(format!("astra-core{suffix}.new"));
    std::fs::copy(&src, &staged).map_err(|e| format!("copy core: {e}"))?;
    #[cfg(windows)]
    {
        let retired = dist.join(format!("astra-core{suffix}.old"));
        let _ = std::fs::remove_file(&retired);
        if dest.exists() {
            match std::fs::rename(&dest, &retired) {
                Ok(()) => {}
                Err(_) => {
                    // Not running and not replaceable: fall through to the
                    // direct copy, which will report the real error.
                }
            }
        }
        match std::fs::rename(&staged, &dest)
            .or_else(|_| std::fs::copy(&staged, &dest).map(|_| ()))
        {
            Ok(()) => {
                let _ = std::fs::remove_file(&staged);
                println!("core: installed {}", dest.display());
            }
            Err(_) => {
                // A running browser holds the old image. Keep the new file
                // beside it; `Boot.launchCore` swaps it in before the next
                // launch, when nothing has the file open.
                println!(
                    "core: staged {} (a running browser holds the old binary; it is swapped at the next launch)",
                    staged.display()
                );
            }
        }
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(&staged, &dest).map_err(|e| format!("install core: {e}"))?;
        println!("core: installed {}", dest.display());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o755));
    }
    Ok(())
}

// Run the P1-T11 contract-test harness (P1-T11). Thin wrapper over
// tools/contract-runner/run.py (stdlib Python): boots the built binary via
// the in-tree geckodriver and asserts branding, Host API version and the
// local fixture page. `--smoke` runs the fast subset; `--fixture-only`
// runs the no-browser self-test (works without a build, used in CI).
// Artifacts land in out/contract-p1t11-*/ (gitignored).
fn cmd_test(root: &Path, mode: &str) -> Result<(), String> {
    let runner = root.join("tools/contract-runner/run.py");
    if !runner.exists() {
        return Err("tools/contract-runner/run.py missing".into());
    }
    let mode_arg = match mode {
        "full" => "--full",
        "smoke" => "--smoke",
        "fixture-only" => "--fixture-only",
        other => {
            return Err(format!(
                "unknown test mode {other} (want --smoke|--fixture-only)"
            ));
        }
    };
    let st = Command::new("python3")
        .args([&runner.to_string_lossy() as &str, mode_arg])
        .current_dir(root)
        .status()
        .map_err(|e| format!("spawn python3: {e}"))?;
    match st.code() {
        Some(0) => {
            println!("test: PASS");
            Ok(())
        }
        Some(2) => Err(
            "test: SKIP — built binary absent (run a full build first); see out/contract-p1t11-*/"
                .into(),
        ),
        _ => Err("test: FAIL (see out/contract-p1t11-*/results.json + geckodriver.log)".into()),
    }
}

fn usage() -> ! {
    eprintln!(
        "usage: astra-forge <fetch|doctor|config [--os linux|windows] [--branding astra|unofficial] [--objdir PATH]|overlay [--os linux|windows]|lint|export|import [--check] [--os linux|windows]|footprint [--max-lines N] [--max-patches N] [--max-p3 N]|build [--faster] [--jobs N] [--os linux|windows]|test [--smoke] [--fixture-only]>"
    );
    std::process::exit(2);
}

fn main() {
    let root = repo_root();
    let args: Vec<String> = env::args().skip(1).collect();
    let res = match args.first().map(|s| s.as_str()) {
        Some("fetch") => cmd_fetch(&root),
        Some("doctor") => {
            let mut os = host_os();
            let mut it = args.iter().skip(1);
            while let Some(a) = it.next() {
                match a.as_str() {
                    "--os" => os = it.next().map(|s| s.as_str()).unwrap_or(os),
                    other => {
                        eprintln!("astra-forge: error: unknown doctor flag {other}");
                        usage();
                    }
                }
            }
            cmd_doctor(&root, os)
        }
        Some("overlay") => {
            let mut os = host_os();
            let mut it = args.iter().skip(1);
            while let Some(a) = it.next() {
                match a.as_str() {
                    "--os" => os = it.next().map(|s| s.as_str()).unwrap_or(os),
                    other => {
                        eprintln!("astra-forge: error: unknown overlay flag {other}");
                        usage();
                    }
                }
            }
            cmd_overlay(&root, os)
        }
        Some("lint") => cmd_lint(&root),
        Some("export") => cmd_export(&root),
        Some("import") => {
            let mut check_only = false;
            let mut os = host_os();
            let mut it = args.iter().skip(1);
            while let Some(a) = it.next() {
                match a.as_str() {
                    "--check" => check_only = true,
                    "--os" => os = it.next().map(|s| s.as_str()).unwrap_or(os),
                    other => {
                        eprintln!("astra-forge: error: unknown import flag {other}");
                        usage();
                    }
                }
            }
            cmd_import(&root, check_only, os)
        }
        Some("footprint") => {
            let mut max_lines = 4118usize;
            let mut max_patches = 60usize;
            let mut max_p3 = 8usize;
            let mut it = args.iter().skip(1);
            while let Some(a) = it.next() {
                let mut val = || it.next().map(|s| s.as_str()).unwrap_or("");
                match a.as_str() {
                    "--max-lines" => max_lines = val().parse().unwrap_or(4105),
                    "--max-patches" => max_patches = val().parse().unwrap_or(60),
                    "--max-p3" => max_p3 = val().parse().unwrap_or(8),
                    other => {
                        eprintln!("astra-forge: error: unknown footprint flag {other}");
                        usage();
                    }
                }
            }
            cmd_footprint(&root, max_lines, max_patches, max_p3)
        }
        Some("config") => {
            let mut os = host_os();
            let mut branding = "astra";
            let mut objdir: Option<String> = None;
            let mut it = args.iter().skip(1);
            while let Some(a) = it.next() {
                match a.as_str() {
                    "--os" => os = it.next().map(|s| s.as_str()).unwrap_or(os),
                    "--branding" => branding = it.next().map(|s| s.as_str()).unwrap_or(branding),
                    "--objdir" => {
                        objdir = Some(it.next().map(|s| s.to_string()).unwrap_or_default())
                    }
                    other => {
                        eprintln!("astra-forge: error: unknown config flag {other}");
                        usage();
                    }
                }
            }
            cmd_config(&root, os, branding, objdir.as_deref())
        }
        Some("build") => {
            let mut faster = false;
            let mut jobs: Option<&str> = None;
            let mut os = host_os();
            let mut it = args.iter().skip(1);
            while let Some(a) = it.next() {
                match a.as_str() {
                    "--faster" => faster = true,
                    "--jobs" => jobs = Some(it.next().map(|s| s.as_str()).unwrap_or("")),
                    "--os" => os = it.next().map(|s| s.as_str()).unwrap_or(os),
                    other => {
                        eprintln!("astra-forge: error: unknown build flag {other}");
                        usage();
                    }
                }
            }
            cmd_build(&root, os, faster, jobs)
        }
        Some("test") => {
            let mut mode = "full";
            let mut it = args.iter().skip(1);
            while let Some(a) = it.next() {
                match a.as_str() {
                    "--smoke" => mode = "smoke",
                    "--fixture-only" => mode = "fixture-only",
                    other => {
                        eprintln!("astra-forge: error: unknown test flag {other}");
                        usage();
                    }
                }
            }
            cmd_test(&root, mode)
        }
        _ => usage(),
    };
    if let Err(e) = res {
        eprintln!("astra-forge: error: {e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn msys_path_converts_a_windows_drive() {
        assert_eq!(
            to_msys_path(Path::new("E:\\Astra\\engine")),
            "/e/Astra/engine"
        );
        assert_eq!(to_msys_path(Path::new("D:/astra-build")), "/d/astra-build");
    }

    #[test]
    fn msys_path_leaves_a_relative_path_alone() {
        assert_eq!(
            to_msys_path(Path::new("out/mozconfig.windows")),
            "out/mozconfig.windows"
        );
    }

    #[test]
    fn verbatim_prefixes_are_dropped() {
        assert_eq!(
            strip_verbatim(PathBuf::from(r"\\?\E:\Astra\engine")).to_string_lossy(),
            r"E:\Astra\engine"
        );
        assert_eq!(
            strip_verbatim(PathBuf::from(r"\\?\UNC\server\share")).to_string_lossy(),
            r"\\server\share"
        );
    }

    #[test]
    fn exe_suffix_is_windows_only() {
        assert_eq!(exe_suffix("windows"), ".exe");
        assert_eq!(exe_suffix("linux"), "");
    }

    #[test]
    fn patch_os_reads_the_header_before_the_body() {
        let dir = env::temp_dir().join(format!(
            "astra-forge-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let patch = dir.join("OS.patch");
        fs::write(&patch, "Patch-Id: T\nOS: linux\n---\ndiff --git a/x b/x\n").unwrap();
        assert_eq!(patch_os(&patch).as_deref(), Some("linux"));
        fs::write(&patch, "Patch-Id: T\n---\ndiff --git a/x b/x\n").unwrap();
        assert_eq!(patch_os(&patch), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    const APPROVED_FINGERPRINT: &str = "14F26682D0916CDD81E37B6D61B7B526D98F0353";
    const UNAPPROVED_FINGERPRINT: &str = "44FFE4861C34322FA45AE0953599B07EC6C1DFC5";

    fn validsig_status(signing: &str, primary: Option<&str>) -> String {
        let primary_field = primary.map(|fpr| format!(" {fpr}")).unwrap_or_default();
        format!("[GNUPG:] VALIDSIG {signing} 2026-11-30 1796090000 0 4 0 22 10 00{primary_field}\n")
    }

    fn approved_status() -> String {
        validsig_status(APPROVED_FINGERPRINT, None)
    }

    fn fetch_root(tag: &str, signature_url: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!(
            "astra-forge-fetch-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("upstream.toml"),
            format!(
                "version = \"160.0.1\"\n\
                 url = \"https://dist.example/firefox-src.tar.xz\"\n\
                 signature_url = \"{signature_url}\"\n\
                 signing_key_fingerprint = \"{APPROVED_FINGERPRINT}\"\n"
            ),
        )
        .unwrap();
        dir
    }

    fn dist_entries(root: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(root.join("out/dist"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn written_path<'a>(args: &'a [&'a str]) -> &'a str {
        args[args.iter().position(|a| *a == "-o").expect("curl -o") + 1]
    }

    fn tar_dir<'a>(args: &'a [&'a str]) -> &'a str {
        args[args.iter().position(|a| *a == "-C").expect("tar -C") + 1]
    }

    fn assert_not_extracted(root: &Path, calls: &[String]) {
        assert!(
            !calls.iter().any(|c| c.starts_with("tar ")),
            "no extraction: {calls:?}"
        );
        assert!(!root.join("engine/mach").exists(), "no extracted binary");
    }

    #[test]
    fn archive_name_refuses_a_separator_in_the_last_segment() {
        assert_eq!(
            archive_name("https://dist.example/firefox-src.tar.xz").unwrap(),
            "firefox-src.tar.xz"
        );
        for url in [
            "https://dist.example/",
            "https://dist.example/..",
            "https://dist.example/..\\..\\evil.tar.xz",
            "https://dist.example/C:firefox-src.tar.xz",
            "https://dist.example/firefox-src.tar.xz?x=1",
        ] {
            assert!(archive_name(url).is_err(), "{url} must be refused");
        }
    }

    #[test]
    fn fetch_verifies_a_complete_cache_before_the_extraction_marker() {
        let root = fetch_root(
            "complete-cache",
            "https://dist.example/firefox-src.tar.xz.asc",
        );
        let dist = root.join("out/dist");
        fs::create_dir_all(&dist).unwrap();
        fs::write(dist.join("firefox-src.tar.xz"), b"cached archive").unwrap();
        fs::write(dist.join("firefox-src.tar.xz.asc"), b"cached signature").unwrap();
        fs::write(
            dist.join("firefox-src.tar.xz.asc.url"),
            "https://dist.example/firefox-src.tar.xz.asc",
        )
        .unwrap();
        let engine = root.join("engine");
        fs::create_dir_all(&engine).unwrap();
        fs::write(engine.join("mach"), b"#!/bin/sh\n").unwrap();
        fs::write(
            engine.join(".forge-fetch-ok"),
            format!("160.0.1\nhttps://dist.example/firefox-src.tar.xz\n{APPROVED_FINGERPRINT}\n"),
        )
        .unwrap();
        let calls = std::cell::RefCell::new(Vec::<String>::new());
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            calls
                .borrow_mut()
                .push(format!("{prog} {}", args.join(" ")));
            match prog {
                "gpg" => Err("gpg: BAD signature".into()),
                other => panic!("unexpected command {other}"),
            }
        };
        let err = cmd_fetch_with(&root, &run_cmd).unwrap_err();
        let calls = calls.borrow();
        assert!(err.contains("BAD signature"), "{err}");
        assert_eq!(calls.len(), 1, "no download and no extraction: {calls:?}");
        assert!(
            calls[0].starts_with("gpg --status-fd 1 --verify ")
                && calls[0].contains("firefox-src.tar.xz.asc")
                && calls[0].contains("firefox-src.tar.xz"),
            "the cached pair is verified: {calls:?}"
        );
        assert!(!calls.iter().any(|c| c.starts_with("tar ")), "{calls:?}");
        assert!(
            dist.join("firefox-src.tar.xz.asc").exists(),
            "cached evidence survives a local verification failure"
        );
        assert!(
            dist.join("firefox-src.tar.xz").exists(),
            "the cached archive is kept"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_replaces_a_cached_signature_when_the_configured_url_changes() {
        let root = fetch_root(
            "changed-sig-url",
            "https://dist.example/new/firefox-src.tar.xz.asc",
        );
        let dist = root.join("out/dist");
        fs::create_dir_all(&dist).unwrap();
        fs::write(dist.join("firefox-src.tar.xz"), b"cached archive").unwrap();
        fs::write(dist.join("firefox-src.tar.xz.asc"), b"stale signature").unwrap();
        fs::write(
            dist.join("firefox-src.tar.xz.asc.url"),
            "https://dist.example/old/firefox-src.tar.xz.asc",
        )
        .unwrap();
        let engine = root.join("engine");
        fs::create_dir_all(&engine).unwrap();
        fs::write(engine.join("mach"), b"#!/bin/sh\n").unwrap();
        fs::write(
            engine.join(".forge-fetch-ok"),
            format!("160.0.1\nhttps://dist.example/firefox-src.tar.xz\n{APPROVED_FINGERPRINT}\n"),
        )
        .unwrap();
        let calls = std::cell::RefCell::new(Vec::<String>::new());
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            calls
                .borrow_mut()
                .push(format!("{prog} {}", args.join(" ")));
            match prog {
                "curl" => {
                    let out = written_path(args);
                    fs::write(out, b"fresh signature").map_err(|e| e.to_string())?;
                    Ok(String::new())
                }
                "gpg" => Ok(approved_status()),
                other => panic!("unexpected command {other}"),
            }
        };
        cmd_fetch_with(&root, &run_cmd).unwrap();
        let calls = calls.borrow();
        assert!(
            calls
                .iter()
                .any(|c| c.contains("https://dist.example/new/firefox-src.tar.xz.asc")),
            "the configured signature url is fetched: {calls:?}"
        );
        assert!(!calls.iter().any(|c| c.starts_with("tar ")), "{calls:?}");
        assert_eq!(
            fs::read(dist.join("firefox-src.tar.xz.asc")).unwrap(),
            b"fresh signature"
        );
        assert_eq!(
            fs::read_to_string(dist.join("firefox-src.tar.xz.asc.url")).unwrap(),
            "https://dist.example/new/firefox-src.tar.xz.asc"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_restores_the_previous_signature_when_the_replacement_fails() {
        let root = fetch_root(
            "replacement-fails",
            "https://dist.example/new/firefox-src.tar.xz.asc",
        );
        let dist = root.join("out/dist");
        fs::create_dir_all(&dist).unwrap();
        fs::write(dist.join("firefox-src.tar.xz"), b"cached archive").unwrap();
        fs::write(dist.join("firefox-src.tar.xz.asc"), b"old signature").unwrap();
        fs::write(
            dist.join("firefox-src.tar.xz.asc.url"),
            "https://dist.example/old/firefox-src.tar.xz.asc",
        )
        .unwrap();
        let calls = std::cell::RefCell::new(Vec::<String>::new());
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            calls
                .borrow_mut()
                .push(format!("{prog} {}", args.join(" ")));
            match prog {
                "curl" => Err("curl: (6) Could not resolve host".into()),
                other => panic!("unexpected command {other}"),
            }
        };
        let err = cmd_fetch_with(&root, &run_cmd).unwrap_err();
        let calls = calls.borrow();
        assert!(err.contains("cannot download signature"), "{err}");
        assert!(!calls.iter().any(|c| c.starts_with("tar ")), "{calls:?}");
        assert_eq!(
            fs::read(dist.join("firefox-src.tar.xz.asc")).unwrap(),
            b"old signature",
            "the previous signature is restored"
        );
        assert!(!dist.join("firefox-src.tar.xz.asc.prev").exists());
        assert_eq!(
            fs::read_to_string(dist.join("firefox-src.tar.xz.asc.url")).unwrap(),
            "https://dist.example/old/firefox-src.tar.xz.asc"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_uses_a_legacy_cached_signature_offline() {
        let root = fetch_root(
            "legacy-cache",
            "https://dist.example/firefox-src.tar.xz.asc",
        );
        let dist = root.join("out/dist");
        fs::create_dir_all(&dist).unwrap();
        fs::write(dist.join("firefox-src.tar.xz"), b"cached archive").unwrap();
        fs::write(dist.join("firefox-src.tar.xz.asc"), b"cached signature").unwrap();
        let engine = root.join("engine");
        fs::create_dir_all(&engine).unwrap();
        fs::write(engine.join("mach"), b"#!/bin/sh\n").unwrap();
        fs::write(
            engine.join(".forge-fetch-ok"),
            format!("160.0.1\nhttps://dist.example/firefox-src.tar.xz\n{APPROVED_FINGERPRINT}\n"),
        )
        .unwrap();
        let calls = std::cell::RefCell::new(Vec::<String>::new());
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            calls
                .borrow_mut()
                .push(format!("{prog} {}", args.join(" ")));
            match prog {
                "gpg" => Ok(approved_status()),
                other => panic!("unexpected command {other}"),
            }
        };
        cmd_fetch_with(&root, &run_cmd).unwrap();
        let calls = calls.borrow();
        assert_eq!(calls.len(), 1, "no download: {calls:?}");
        assert!(
            calls[0].starts_with("gpg --status-fd 1 --verify "),
            "{calls:?}"
        );
        assert_eq!(
            fs::read(dist.join("firefox-src.tar.xz.asc")).unwrap(),
            b"cached signature"
        );
        assert_eq!(
            fs::read_to_string(dist.join("firefox-src.tar.xz.asc.url")).unwrap(),
            "https://dist.example/firefox-src.tar.xz.asc"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_refuses_to_extract_without_a_signature() {
        let root = fetch_root("missing-sig", "https://dist.example/firefox-src.tar.xz.asc");
        let calls = std::cell::RefCell::new(Vec::<String>::new());
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            calls
                .borrow_mut()
                .push(format!("{prog} {}", args.join(" ")));
            match prog {
                "curl" if args.last().copied().unwrap_or("").ends_with(".asc") => {
                    Err("curl: (22) The requested URL returned error: 404".into())
                }
                "curl" => {
                    let out = written_path(args);
                    fs::write(out, b"archive bytes").map_err(|e| e.to_string())?;
                    Ok(String::new())
                }
                other => panic!("unexpected command {other}"),
            }
        };
        let err = cmd_fetch_with(&root, &run_cmd).unwrap_err();
        let calls = calls.borrow();
        assert!(err.contains("cannot download signature"), "{err}");
        assert!(
            calls.iter().any(|c| c.contains("firefox-src.tar.xz.asc")),
            "the configured signature URL is fetched: {calls:?}"
        );
        assert_not_extracted(&root, calls.as_slice());
        assert!(!root.join("engine/.forge-fetch-ok").exists());
        assert_eq!(
            dist_entries(&root),
            Vec::<String>::new(),
            "cache stays clean"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_refuses_to_extract_when_the_signature_does_not_verify() {
        let root = fetch_root("bad-sig", "https://dist.example/firefox-src.tar.xz.asc");
        let calls = std::cell::RefCell::new(Vec::<String>::new());
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            calls
                .borrow_mut()
                .push(format!("{prog} {}", args.join(" ")));
            match prog {
                "curl" => {
                    let out = written_path(args);
                    fs::write(out, b"payload").map_err(|e| e.to_string())?;
                    Ok(String::new())
                }
                "gpg" => Err("gpg: BAD signature from \"Mozilla\"".into()),
                other => panic!("unexpected command {other}"),
            }
        };
        let err = cmd_fetch_with(&root, &run_cmd).unwrap_err();
        let calls = calls.borrow();
        assert!(err.contains("refusing to use"), "{err}");
        assert!(err.contains("BAD signature"), "{err}");
        assert_not_extracted(&root, calls.as_slice());
        assert_eq!(
            dist_entries(&root),
            Vec::<String>::new(),
            "nothing promoted"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_reverifies_a_cached_archive_and_refuses_without_a_signature() {
        let root = fetch_root("cached-sig", "https://dist.example/firefox-src.tar.xz.asc");
        let dist = root.join("out/dist");
        fs::create_dir_all(&dist).unwrap();
        fs::write(dist.join("firefox-src.tar.xz"), b"cached archive").unwrap();
        let calls = std::cell::RefCell::new(Vec::<String>::new());
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            calls
                .borrow_mut()
                .push(format!("{prog} {}", args.join(" ")));
            match prog {
                "curl" => Err("curl: (6) Could not resolve host".into()),
                other => panic!("unexpected command {other}"),
            }
        };
        let err = cmd_fetch_with(&root, &run_cmd).unwrap_err();
        let calls = calls.borrow();
        assert!(err.contains("cannot download signature"), "{err}");
        assert_not_extracted(&root, calls.as_slice());
        assert_eq!(
            dist_entries(&root),
            vec!["firefox-src.tar.xz".to_string()],
            "the cached archive survives and stays unaccepted"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_extracts_only_after_the_signature_verifies() {
        let root = fetch_root(
            "good-sig",
            "https://dist.example/signed/firefox-src.tar.xz.asc",
        );
        let steps = std::cell::RefCell::new(Vec::<String>::new());
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            steps.borrow_mut().push(prog.to_string());
            match prog {
                "curl" => {
                    let out = written_path(args);
                    fs::write(out, b"payload").map_err(|e| e.to_string())?;
                    Ok(String::new())
                }
                "gpg" => Ok(approved_status()),
                "tar" => {
                    fs::write(Path::new(tar_dir(args)).join("mach"), b"#!/bin/sh\n")
                        .map_err(|e| e.to_string())?;
                    Ok(String::new())
                }
                "git" => Ok(String::new()),
                other => panic!("unexpected command {other}"),
            }
        };
        cmd_fetch_with(&root, &run_cmd).unwrap();
        let steps = steps.borrow();
        let verify_at = steps.iter().position(|s| s == "gpg").expect("verified");
        let extract_at = steps.iter().position(|s| s == "tar").expect("extracted");
        assert!(verify_at < extract_at, "verify before extract: {steps:?}");
        assert!(
            root.join("out/dist/firefox-src.tar.xz").exists(),
            "verified archive cached"
        );
        assert!(
            root.join("out/dist/firefox-src.tar.xz.asc").exists(),
            "signature cached"
        );
        assert!(root.join("engine/mach").exists());
        assert!(root.join("engine/.forge-fetch-ok").exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_refuses_a_valid_signature_from_an_unapproved_key() {
        let root = fetch_root(
            "wrong-signer",
            "https://dist.example/firefox-src.tar.xz.asc",
        );
        let calls = std::cell::RefCell::new(Vec::<String>::new());
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            calls
                .borrow_mut()
                .push(format!("{prog} {}", args.join(" ")));
            match prog {
                "curl" => {
                    let out = written_path(args);
                    fs::write(out, b"payload").map_err(|e| e.to_string())?;
                    Ok(String::new())
                }
                "gpg" => Ok(validsig_status(UNAPPROVED_FINGERPRINT, None)),
                other => panic!("unexpected command {other}"),
            }
        };
        let err = cmd_fetch_with(&root, &run_cmd).unwrap_err();
        let calls = calls.borrow();
        assert!(err.contains("not from the approved release key"), "{err}");
        assert!(err.contains(UNAPPROVED_FINGERPRINT), "{err}");
        assert_not_extracted(&root, calls.as_slice());
        assert_eq!(
            dist_entries(&root),
            Vec::<String>::new(),
            "a valid but unapproved signer is not promoted"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_refuses_verification_without_a_signing_identity() {
        let root = fetch_root("no-identity", "https://dist.example/firefox-src.tar.xz.asc");
        let calls = std::cell::RefCell::new(Vec::<String>::new());
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            calls
                .borrow_mut()
                .push(format!("{prog} {}", args.join(" ")));
            match prog {
                "curl" => {
                    let out = written_path(args);
                    fs::write(out, b"payload").map_err(|e| e.to_string())?;
                    Ok(String::new())
                }
                "gpg" => Ok(String::new()),
                other => panic!("unexpected command {other}"),
            }
        };
        let err = cmd_fetch_with(&root, &run_cmd).unwrap_err();
        let calls = calls.borrow();
        assert!(err.contains("no VALIDSIG signing identity"), "{err}");
        assert_not_extracted(&root, calls.as_slice());
        assert_eq!(dist_entries(&root), Vec::<String>::new());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn verify_signature_accepts_a_subkey_of_the_approved_key() {
        let root = Path::new(".");
        let asc = Path::new("release.asc");
        let archive = Path::new("release.tar.xz");
        let subkey = "0123456789ABCDEF0123456789ABCDEF01234567";
        let run_cmd = |prog: &str, _args: &[&str], _dir: &Path| -> Result<String, String> {
            assert_eq!(prog, "gpg");
            Ok(validsig_status(subkey, Some(APPROVED_FINGERPRINT)))
        };
        verify_signature(root, asc, archive, APPROVED_FINGERPRINT, &run_cmd).unwrap();

        let unapproved = |_: &str, _: &[&str], _: &Path| -> Result<String, String> {
            Ok(validsig_status(subkey, Some(UNAPPROVED_FINGERPRINT)))
        };
        let err =
            verify_signature(root, asc, archive, APPROVED_FINGERPRINT, &unapproved).unwrap_err();
        assert!(err.contains("not from the approved release key"), "{err}");
    }

    #[test]
    fn verify_signature_accepts_a_lowercase_pin() {
        let run_cmd =
            |_: &str, _: &[&str], _: &Path| -> Result<String, String> { Ok(approved_status()) };
        verify_signature(
            Path::new("."),
            Path::new("release.asc"),
            Path::new("release.tar.xz"),
            &APPROVED_FINGERPRINT.to_ascii_lowercase(),
            &run_cmd,
        )
        .unwrap();
    }

    #[test]
    fn fetch_refuses_a_mistyped_signing_key() {
        let root = fetch_root(
            "mistyped-key",
            "https://dist.example/firefox-src.tar.xz.asc",
        );
        let short = &APPROVED_FINGERPRINT[..39];
        fs::write(
            root.join("upstream.toml"),
            format!(
                "version = \"160.0.1\"\n\
                 url = \"https://dist.example/firefox-src.tar.xz\"\n\
                 signature_url = \"https://dist.example/firefox-src.tar.xz.asc\"\n\
                 signing_key_fingerprint = \"{short}\"\n"
            ),
        )
        .unwrap();
        let run_cmd = |prog: &str, _args: &[&str], _dir: &Path| -> Result<String, String> {
            panic!("nothing may run with a short fingerprint: {prog}")
        };
        let err = cmd_fetch_with(&root, &run_cmd).unwrap_err();
        assert!(err.contains("40-character"), "{err}");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_refuses_without_a_configured_signing_key() {
        let root = fetch_root(
            "no-pinned-key",
            "https://dist.example/firefox-src.tar.xz.asc",
        );
        fs::write(
            root.join("upstream.toml"),
            "version = \"160.0.1\"\n\
             url = \"https://dist.example/firefox-src.tar.xz\"\n\
             signature_url = \"https://dist.example/firefox-src.tar.xz.asc\"\n",
        )
        .unwrap();
        let run_cmd = |prog: &str, _args: &[&str], _dir: &Path| -> Result<String, String> {
            panic!("nothing may run without an approved signer: {prog}")
        };
        let err = cmd_fetch_with(&root, &run_cmd).unwrap_err();
        assert!(err.contains("signing_key_fingerprint"), "{err}");
        assert!(!root.join("out/dist").exists(), "nothing downloaded");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_re_extracts_a_tree_extracted_before_the_signer_pin() {
        let root = fetch_root("old-marker", "https://dist.example/firefox-src.tar.xz.asc");
        let engine = root.join("engine");
        fs::create_dir_all(&engine).unwrap();
        fs::write(engine.join("mach"), b"#!/bin/sh\n").unwrap();
        fs::write(
            engine.join(".forge-fetch-ok"),
            "160.0.1\nhttps://dist.example/firefox-src.tar.xz\n",
        )
        .unwrap();
        let steps = std::cell::RefCell::new(Vec::<String>::new());
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            steps.borrow_mut().push(prog.to_string());
            match prog {
                "curl" => {
                    let out = written_path(args);
                    fs::write(out, b"payload").map_err(|e| e.to_string())?;
                    Ok(String::new())
                }
                "gpg" => Ok(approved_status()),
                "tar" => Ok(String::new()),
                "git" => Ok(String::new()),
                other => panic!("unexpected command {other}"),
            }
        };
        cmd_fetch_with(&root, &run_cmd).unwrap();
        let steps = steps.borrow();
        assert!(
            steps.iter().any(|s| s == "tar"),
            "a marker without the signer pin is not trusted: {steps:?}"
        );
        let marker = fs::read_to_string(engine.join(".forge-fetch-ok")).unwrap();
        assert!(marker.contains(APPROVED_FINGERPRINT), "{marker}");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_resets_the_engine_tree_before_extraction() {
        let root = fetch_root("reset-tree", "https://dist.example/firefox-src.tar.xz.asc");
        let engine = root.join("engine");
        fs::create_dir_all(engine.join("obj-astra-windows")).unwrap();
        fs::write(engine.join("mach"), b"old mach\n").unwrap();
        fs::write(
            engine.join("obj-astra-windows/.mozconfig"),
            b"ac_add_options --enable-evil\n",
        )
        .unwrap();
        fs::write(
            engine.join(".forge-fetch-ok"),
            "160.0.1\nhttps://dist.example/firefox-src.tar.xz\n",
        )
        .unwrap();
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            match prog {
                "curl" => {
                    let out = written_path(args);
                    fs::write(out, b"payload").map_err(|e| e.to_string())?;
                    Ok(String::new())
                }
                "gpg" => Ok(approved_status()),
                "tar" => Ok(String::new()),
                "git" => Ok(String::new()),
                other => panic!("unexpected command {other}"),
            }
        };
        cmd_fetch_with(&root, &run_cmd).unwrap();
        assert!(
            !engine.join("obj-astra-windows/.mozconfig").exists(),
            "a file the approved archive does not contain must not survive re-extraction"
        );
        assert!(!engine.join("mach").exists(), "the old mach is replaced");
        let backups: Vec<String> = fs::read_dir(root.join("out"))
            .unwrap()
            .filter_map(|entry| {
                let name = entry.ok()?.file_name().to_string_lossy().into_owned();
                name.starts_with("engine-before-fetch-").then_some(name)
            })
            .collect();
        assert_eq!(
            backups.len(),
            1,
            "the previous tree is kept once: {backups:?}"
        );
        let backup = root.join("out").join(&backups[0]);
        assert!(
            backup.join("obj-astra-windows/.mozconfig").exists(),
            "unexported work stays recoverable"
        );
        assert!(
            backup.join(".forge-fetch-ok").exists(),
            "the previous marker stays with its tree"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_leaves_the_engine_tree_when_extraction_fails() {
        let root = fetch_root(
            "extract-fails",
            "https://dist.example/firefox-src.tar.xz.asc",
        );
        let engine = root.join("engine");
        fs::create_dir_all(&engine).unwrap();
        fs::write(engine.join("mach"), b"old mach\n").unwrap();
        fs::write(
            engine.join(".forge-fetch-ok"),
            "160.0.1\nhttps://dist.example/firefox-src.tar.xz\n",
        )
        .unwrap();
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            match prog {
                "curl" => {
                    let out = written_path(args);
                    fs::write(out, b"payload").map_err(|e| e.to_string())?;
                    Ok(String::new())
                }
                "gpg" => Ok(approved_status()),
                "tar" => Err("tar: unexpected EOF".into()),
                other => panic!("unexpected command {other}"),
            }
        };
        let err = cmd_fetch_with(&root, &run_cmd).unwrap_err();
        assert!(
            err.contains("the existing engine/ was not touched"),
            "{err}"
        );
        assert_eq!(
            fs::read(engine.join("mach")).unwrap(),
            b"old mach\n",
            "a failed extraction leaves the live tree in place"
        );
        let scratch: Vec<String> = fs::read_dir(root.join("out"))
            .unwrap()
            .filter_map(|entry| {
                let name = entry.ok()?.file_name().to_string_lossy().into_owned();
                (name.starts_with("engine-fetch-") || name.starts_with("engine-before-fetch-"))
                    .then_some(name)
            })
            .collect();
        assert!(
            scratch.is_empty(),
            "no staging or backup left behind: {scratch:?}"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn fetch_leaves_the_engine_tree_when_the_baseline_fails() {
        let root = fetch_root(
            "baseline-fails",
            "https://dist.example/firefox-src.tar.xz.asc",
        );
        let engine = root.join("engine");
        fs::create_dir_all(&engine).unwrap();
        fs::write(engine.join("mach"), b"old mach\n").unwrap();
        fs::write(
            engine.join(".forge-fetch-ok"),
            "160.0.1\nhttps://dist.example/firefox-src.tar.xz\n",
        )
        .unwrap();
        let run_cmd = |prog: &str, args: &[&str], _dir: &Path| -> Result<String, String> {
            match prog {
                "curl" => {
                    let out = written_path(args);
                    fs::write(out, b"payload").map_err(|e| e.to_string())?;
                    Ok(String::new())
                }
                "gpg" => Ok(approved_status()),
                "tar" => Ok(String::new()),
                "git" => Err("git: cannot commit baseline".into()),
                other => panic!("unexpected command {other}"),
            }
        };
        let err = cmd_fetch_with(&root, &run_cmd).unwrap_err();
        assert!(
            err.contains("cannot record the extraction baseline"),
            "{err}"
        );
        assert_eq!(
            fs::read(engine.join("mach")).unwrap(),
            b"old mach\n",
            "a baseline failure leaves the live tree in place"
        );
        let scratch: Vec<String> = fs::read_dir(root.join("out"))
            .unwrap()
            .filter_map(|entry| {
                let name = entry.ok()?.file_name().to_string_lossy().into_owned();
                (name.starts_with("engine-fetch-") || name.starts_with("engine-before-fetch-"))
                    .then_some(name)
            })
            .collect();
        assert!(
            scratch.is_empty(),
            "staging is removed on failure: {scratch:?}"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn export_ignores_bookkeeping_without_hiding_source_drift() {
        assert!(export_ignores(".forge-fetch-ok"));
        assert!(export_ignores("third_party/rust/serde/src/lib.rs"));
        assert!(export_ignores("astra/chrome/browser.css"));
        assert!(!export_ignores("browser/base/content/browser.xhtml"));
        assert!(!export_ignores("obj-astra-windows/.mozconfig"));
    }

    #[test]
    fn configured_release_key_matches_the_one_every_script_imports() {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let configured = read_upstream(&repo)
            .get("signing_key_fingerprint")
            .cloned()
            .expect("upstream.toml must pin the approved signing key");
        assert_eq!(
            configured.len(),
            40,
            "{configured} is not a full fingerprint"
        );
        assert!(
            configured.chars().all(|c| c.is_ascii_hexdigit()),
            "{configured} is not hexadecimal"
        );
        for script in ["setup.sh", "tools/bootstrap.sh"] {
            let text = fs::read_to_string(repo.join(script)).unwrap();
            let spelled = |flag: &str| {
                text.lines()
                    .map(str::trim)
                    .filter(|line| !line.starts_with('#'))
                    .any(|line| line.contains(flag) && line.contains(&configured))
            };
            assert!(
                spelled("--list-keys") && spelled("--recv-keys"),
                "{script} must both check and import the configured key {configured}"
            );
        }
    }
}
