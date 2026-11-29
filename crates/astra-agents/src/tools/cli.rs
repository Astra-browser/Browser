/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! CLI wrapper tools (P6-T03): `gh` as the worked example.
//!
//! The pattern: one tool per wrapped binary, read-only subcommands and
//! options allow-listed before anything spawns, a [`CliRunner`] seam so
//! unit tests inject [`FakeCli`] while one test runs the live runner
//! against a mocked `gh` binary (a temp shell script speaking just enough
//! `gh` to prove argv plumbing end to end). No shell is ever involved.
//! The approval hook calls into [`crate::approvals::classify`].

use serde::Deserialize;

use super::{parse_args, AgentTool, ToolCall, ToolError, ToolResult};

/// How an allow-listed option consumes argv.
#[derive(Clone, Copy)]
enum Opt {
    /// Takes the next token (or an inline `=value`) as its value.
    Value,
    /// Takes no value; only `=true` / `=false` may follow inline.
    Bool,
}

/// Options every served action may use: repository selection and the
/// `--json` field selector. `--jq`/`--template` are deliberately absent.
const COMMON_OPTS: &[(&str, Opt)] = &[
    ("--repo", Opt::Value),
    ("-R", Opt::Value),
    ("--json", Opt::Value),
];

const ISSUE_LIST_OPTS: &[(&str, Opt)] = &[
    ("--app", Opt::Value),
    ("--assignee", Opt::Value),
    ("-a", Opt::Value),
    ("--author", Opt::Value),
    ("-A", Opt::Value),
    ("--label", Opt::Value),
    ("-l", Opt::Value),
    ("--limit", Opt::Value),
    ("-L", Opt::Value),
    ("--mention", Opt::Value),
    ("--milestone", Opt::Value),
    ("-m", Opt::Value),
    ("--search", Opt::Value),
    ("-S", Opt::Value),
    ("--state", Opt::Value),
    ("-s", Opt::Value),
    ("--type", Opt::Value),
];

/// `view` accepts comments; the action decides whether the data is an issue
/// or a pull request, so the option table is shared.
const VIEW_OPTS: &[(&str, Opt)] = &[("--comments", Opt::Bool), ("-c", Opt::Bool)];

/// `issue status` takes only the common options.
const ISSUE_STATUS_OPTS: &[(&str, Opt)] = &[];

const PR_LIST_OPTS: &[(&str, Opt)] = &[
    ("--app", Opt::Value),
    ("--assignee", Opt::Value),
    ("-a", Opt::Value),
    ("--author", Opt::Value),
    ("-A", Opt::Value),
    ("--base", Opt::Value),
    ("-B", Opt::Value),
    ("--draft", Opt::Bool),
    ("-d", Opt::Bool),
    ("--head", Opt::Value),
    ("-H", Opt::Value),
    ("--label", Opt::Value),
    ("-l", Opt::Value),
    ("--limit", Opt::Value),
    ("-L", Opt::Value),
    ("--search", Opt::Value),
    ("-S", Opt::Value),
    ("--state", Opt::Value),
    ("-s", Opt::Value),
];

const PR_STATUS_OPTS: &[(&str, Opt)] = &[("--conflict-status", Opt::Bool), ("-c", Opt::Bool)];

/// Action-specific option table for an allow-listed `group action`, or
/// `None` when the pair is not served. This table is the only place the
/// wrapper records which subcommands exist, so one edit serves both the
/// action gate and its options.
fn action_opts(group: &str, action: &str) -> Option<&'static [(&'static str, Opt)]> {
    match (group, action) {
        ("issue", "list") => Some(ISSUE_LIST_OPTS),
        ("issue", "view") => Some(VIEW_OPTS),
        ("issue", "status") => Some(ISSUE_STATUS_OPTS),
        ("pr", "list") => Some(PR_LIST_OPTS),
        ("pr", "view") => Some(VIEW_OPTS),
        ("pr", "status") => Some(PR_STATUS_OPTS),
        _ => None,
    }
}

/// Split an argv token into `(option, inline value)`, or `None` when the
/// token is a positional operand.
fn split_opt(arg: &str) -> Option<(&str, Option<&str>)> {
    if arg.starts_with("--") {
        if arg == "--" {
            return Some((arg, None));
        }
        let name_end = arg.find('=').unwrap_or(arg.len());
        let inline = arg.get(name_end + 1..);
        return Some((&arg[..name_end], inline));
    }
    let Some((0, '-')) = arg.char_indices().next() else {
        return None;
    };
    let Some((_, flag)) = arg.char_indices().nth(1) else {
        return Some((arg, None));
    };
    let name_end = 1 + flag.len_utf8();
    let name = &arg[..name_end];
    let tail = &arg[name_end..];
    if tail.is_empty() {
        return Some((name, None));
    }
    Some((name, Some(tail.strip_prefix('=').unwrap_or(tail))))
}

/// Variables the child may inherit: `gh`'s own auth, host, config and
/// transport settings plus what the platform needs to start a process.
/// Every other variable - unrelated credentials, keys, markers - stays out,
/// so a `gh` evaluator could read only the inputs `gh` itself is trusted with,
/// never the rest of the agent process.
const CHILD_ENV: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "GH_CONFIG_DIR",
    "GH_HOST",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "NO_PROXY",
    "no_proxy",
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
];

/// The environment a spawned CLI child receives, read from `source`.
fn child_env_from(
    source: impl Fn(&str) -> Option<std::ffi::OsString>,
) -> Vec<(&'static str, std::ffi::OsString)> {
    CHILD_ENV
        .iter()
        .filter_map(|name| source(name).map(|value| (*name, value)))
        .collect()
}

/// The environment a spawned CLI child receives.
fn child_env() -> Vec<(&'static str, std::ffi::OsString)> {
    child_env_from(|name| std::env::var_os(name))
}

/// Runner seam: argv in, stdout out. The live runner spawns the binary
/// directly (no shell); tests inject fakes or a mocked script.
pub trait CliRunner: Send + Sync {
    /// Run the binary with `args`, returning stdout on success.
    fn run(&self, args: &[String]) -> Result<String, ToolError>;
}

/// Live runner: spawns `program` directly with the validated argv.
#[derive(Clone, Debug)]
pub struct LiveCliRunner {
    program: String,
}

impl LiveCliRunner {
    /// New runner for `program` (default `"gh"`; tests point it at a mock).
    pub fn new(program: impl Into<String>) -> Self {
        Self {
            program: program.into(),
        }
    }
}

impl CliRunner for LiveCliRunner {
    fn run(&self, args: &[String]) -> Result<String, ToolError> {
        let mut command = std::process::Command::new(&self.program);
        command.args(args).env_clear();
        for (name, value) in child_env() {
            command.env(name, value);
        }
        let output = command
            .output()
            .map_err(|e| ToolError::Failed(format!("cannot start {}: {e}", self.program)))?;
        if !output.status.success() {
            return Err(ToolError::Failed(format!(
                "{} exited {}: {}",
                self.program,
                output.status.code().unwrap_or(-1),
                String::from_utf8_lossy(&output.stderr).trim(),
            )));
        }
        String::from_utf8(output.stdout)
            .map_err(|_| ToolError::Failed("CLI output is not valid UTF-8".to_owned()))
    }
}

/// Scripted fake runner: queued outputs, observed argv. Backs the CLI unit
/// tests — no processes.
#[derive(Debug, Default)]
pub struct FakeCli {
    outputs: std::sync::Mutex<std::collections::VecDeque<Result<String, ToolError>>>,
    seen: std::sync::Mutex<Vec<Vec<String>>>,
}

impl FakeCli {
    /// Empty fake (every run fails closed until scripted).
    pub fn new() -> Self {
        Self::default()
    }

    /// Queue one result for the next run.
    pub fn push(&self, result: Result<String, ToolError>) {
        self.outputs.lock().expect("fake lock").push_back(result);
    }

    /// Argv vectors observed so far.
    pub fn seen(&self) -> Vec<Vec<String>> {
        self.seen.lock().expect("fake lock").clone()
    }
}

impl CliRunner for FakeCli {
    fn run(&self, args: &[String]) -> Result<String, ToolError> {
        self.seen.lock().expect("fake lock").push(args.to_vec());
        self.outputs
            .lock()
            .expect("fake lock")
            .pop_front()
            .unwrap_or_else(|| Err(ToolError::Failed("fake CLI: no scripted output".to_owned())))
    }
}

#[derive(Deserialize)]
struct GhArgs {
    #[serde(default)]
    args: Vec<String>,
}

/// `gh` wrapper: read-only issue/PR subcommands through the runner seam.
#[derive(Debug)]
pub struct GhTool<R: CliRunner> {
    runner: R,
}

impl<R: CliRunner> GhTool<R> {
    /// New wrapper over `runner`.
    pub fn new(runner: R) -> Self {
        Self { runner }
    }

    /// Whether `args` (`[group, action, ...]`) is allow-listed.
    ///
    /// The gate is an explicit allow-list, not a write-flag denylist: every
    /// option must be named in [`COMMON_OPTS`] or the action's table, so a
    /// caller-written evaluator (`--jq`/`-q`, `--template`/`-t`), a browser
    /// launcher (`--web`), or any future `gh` option is refused before spawn.
    pub fn allows(args: &[String]) -> bool {
        let Some((group, rest)) = args.split_first() else {
            return false;
        };
        let Some((action, rest)) = rest.split_first() else {
            return false;
        };
        let Some(specific) = action_opts(group, action) else {
            return false;
        };

        let mut iter = rest.iter();
        while let Some(arg) = iter.next() {
            let Some((name, inline)) = split_opt(arg) else {
                // Positional operand: issue/PR number, URL, branch or repo.
                if arg.is_empty() {
                    return false;
                }
                continue;
            };
            let Some((_, kind)) = specific
                .iter()
                .chain(COMMON_OPTS.iter())
                .find(|(allowed, _)| *allowed == name)
            else {
                return false;
            };
            match kind {
                Opt::Value => {
                    if inline.is_none() && iter.next().is_none() {
                        return false;
                    }
                }
                Opt::Bool => {
                    if !matches!(inline, None | Some("true") | Some("false")) {
                        return false;
                    }
                }
            }
        }
        true
    }
}

impl<R: CliRunner> AgentTool for GhTool<R> {
    fn name(&self) -> &str {
        "gh"
    }

    fn description(&self) -> &str {
        "Read-only gh wrapper: `gh issue/pr list|view|status` only; jq/template options are refused."
    }

    fn schema(&self) -> serde_json::Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "args": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "argv after `gh`, e.g. [\"issue\",\"list\"]",
                },
            },
            "required": ["args"],
            "additionalProperties": false,
        })
    }

    fn execute(&self, call: &ToolCall) -> Result<ToolResult, ToolError> {
        let args: GhArgs = parse_args(call)?;
        if !Self::allows(&args.args) {
            return Err(ToolError::Denied(format!(
                "gh subcommand is not allow-listed: {}",
                args.args.join(" ")
            )));
        }
        match self.runner.run(&args.args) {
            Ok(stdout) => Ok(ToolResult::ok(
                &call.call_id,
                serde_json::json!({ "stdout": stdout }).to_string(),
            )),
            Err(ToolError::Failed(message)) => Ok(ToolResult::err(&call.call_id, message)),
            Err(other) => Err(other),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approvals::classify;
    use crate::tools::ToolCall;

    /// Serialises the one test that writes a process environment variable.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Sets a process variable for one test and restores the prior value.
    struct EnvGuard {
        name: &'static str,
        previous: Option<std::ffi::OsString>,
    }

    impl EnvGuard {
        fn set(name: &'static str, value: &str) -> Self {
            let previous = std::env::var_os(name);
            std::env::set_var(name, value);
            Self { name, previous }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            match &self.previous {
                Some(value) => std::env::set_var(self.name, value),
                None => std::env::remove_var(self.name),
            }
        }
    }

    #[test]
    fn allowlisted_reads_pass_writes_denied() {
        let fake = FakeCli::new();
        fake.push(Ok("[]\n".to_owned()));
        let tool = GhTool::new(fake);
        let ok = tool
            .execute(&ToolCall::new("gh", "c1", r#"{"args":["issue","list"]}"#))
            .unwrap();
        assert!(ok.is_ok());

        for denied in [
            r#"{"args":["issue","create"]}"#,
            r#"{"args":["pr","merge"]}"#,
            r#"{"args":["auth","login"]}"#,
            r#"{"args":["issue","view","--close"]}"#,
            r#"{"args":["issue"]}"#,
            r#"{"args":[]}"#,
        ] {
            let fake = FakeCli::new();
            let tool = GhTool::new(fake);
            assert!(
                matches!(
                    tool.execute(&ToolCall::new("gh", "c", denied)),
                    Err(ToolError::Denied(_))
                ),
                "{denied}"
            );
        }
    }

    #[test]
    fn runner_failures_are_tool_results() {
        let fake = FakeCli::new();
        fake.push(Err(ToolError::Failed("gh exited 1: Not Found".to_owned())));
        let tool = GhTool::new(fake);
        let failed = tool
            .execute(&ToolCall::new("gh", "c1", r#"{"args":["pr","view","9"]}"#))
            .unwrap();
        assert!(!failed.is_ok());
    }

    // Encodes F-001: the wrapper is a read-only issue/PR boundary, so a
    // caller-written evaluator (`--jq`/`-q`, `--template`/`-t`) or any option
    // the table does not name is refused before a child exists. On the queue
    // base `--jq` passed `allows` and reached go-gh's environment reader.
    #[test]
    fn evaluator_and_unknown_options_are_denied_before_spawn() {
        let hostile = [
            r#"{"args":["issue","list","--json","number","--jq","env.REPRO_MARKER"]}"#,
            r#"{"args":["issue","list","-q","env.REPRO_MARKER"]}"#,
            r#"{"args":["issue","list","-qenv.REPRO_MARKER"]}"#,
            r#"{"args":["issue","list","--jq=env.REPRO_MARKER"]}"#,
            r#"{"args":["issue","view","1","-q","env.HOME"]}"#,
            r#"{"args":["issue","status","-t","{{env \"GH_TOKEN\"}}"]}"#,
            r#"{"args":["pr","view","1","--template=env"]}"#,
            r#"{"args":["pr","list","--json","number","--jq","env.GH_TOKEN"]}"#,
            r#"{"args":["pr","status","-qenv.HOME"]}"#,
            r#"{"args":["issue","list","--web"]}"#,
            r#"{"args":["pr","list","--output","json"]}"#,
        ];
        for args_json in hostile {
            let fake = FakeCli::new();
            fake.push(Ok("child should never run".to_owned()));
            let tool = GhTool::new(fake);
            let result = tool.execute(&ToolCall::new("gh", "c", args_json));
            assert!(
                matches!(result, Err(ToolError::Denied(_))),
                "{args_json} was not denied"
            );
            assert!(tool.runner.seen().is_empty(), "{args_json} spawned a child");
        }
    }

    // Encodes the review correction: a non-ASCII argv token is refused, not
    // byte-sliced. The earlier `&arg[..2]` split a UTF-8 continuation byte and
    // panicked on `-é` / `-😀` before the allow-list could deny them.
    #[test]
    fn non_ascii_options_are_denied_without_panicking() {
        for args_json in [
            r#"{"args":["issue","list","-\u00e9"]}"#,
            r#"{"args":["issue","list","-\ud83d\ude00"]}"#,
            r#"{"args":["pr","view","1","--\u00e9"]}"#,
        ] {
            let fake = FakeCli::new();
            fake.push(Ok("child should never run".to_owned()));
            let tool = GhTool::new(fake);
            let result = tool.execute(&ToolCall::new("gh", "c", args_json));
            assert!(
                matches!(result, Err(ToolError::Denied(_))),
                "{args_json} was not denied"
            );
            assert!(tool.runner.seen().is_empty(), "{args_json} spawned a child");
        }
    }

    #[test]
    fn read_options_are_forwarded_unchanged() {
        let allowed = [
            r#"{"args":["issue","list","-R","cli/cli","--limit","1","--state","all","--json","number,title","--search","is:open"]}"#,
            r#"{"args":["issue","view","9","--comments","--json","number"]}"#,
            r#"{"args":["pr","list","-B","main","-H","feature","--draft","--label","security"]}"#,
            r#"{"args":["pr","view","9","-c"]}"#,
            r#"{"args":["pr","status","-c"]}"#,
            r#"{"args":["issue","status","--json","number"]}"#,
        ];
        for args_json in allowed {
            let parsed: serde_json::Value = serde_json::from_str(args_json).expect("test JSON");
            let expected: Vec<String> =
                serde_json::from_value(parsed["args"].clone()).expect("args array");
            let fake = FakeCli::new();
            fake.push(Ok("[]".to_owned()));
            let tool = GhTool::new(fake);
            let result = tool
                .execute(&ToolCall::new("gh", "c", args_json))
                .expect("allowed call");
            assert!(result.is_ok(), "{args_json} was refused");
            assert_eq!(tool.runner.seen(), vec![expected], "{args_json}");
        }
    }

    // Encodes F-001's second half: the child receives only [`CHILD_ENV`],
    // never the agent process environment, even if a `gh` option later grows
    // an evaluator. This test fails on the base tree, which inherits all of it.
    #[test]
    fn live_runner_child_environment_is_limited_to_the_allow_list() {
        let _env = ENV_LOCK.lock().expect("env lock");
        let dir = std::env::temp_dir().join(format!(
            "astra-gh-env-mock-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("mock dir");
        #[cfg(windows)]
        let bin = dir.join("gh.cmd");
        #[cfg(unix)]
        let bin = dir.join("gh");
        #[cfg(windows)]
        {
            std::fs::write(
                &bin,
                "@echo off\r\nif defined PATH echo path-present\r\nif defined USERNAME echo user-present\r\n",
            )
            .expect("mock gh");
        }
        #[cfg(unix)]
        {
            std::fs::write(
                &bin,
                "#!/bin/sh\nif [ -n \"${PATH+x}\" ]; then echo path-present; fi\nif [ -n \"${USER+x}\" ]; then echo user-present; fi\n",
            )
            .expect("mock gh");
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&bin).expect("meta").permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&bin, perms).expect("chmod");
        }
        #[cfg(windows)]
        let probe = "USERNAME";
        #[cfg(unix)]
        let probe = "USER";
        let marker = format!("astra-env-probe-{}", std::process::id());
        let _probe = EnvGuard::set(probe, &marker);
        let tool = GhTool::new(LiveCliRunner::new(bin.to_string_lossy().to_string()));
        let ok = tool
            .execute(&ToolCall::new("gh", "c1", r#"{"args":["issue","list"]}"#))
            .expect("allowed call");
        let body = ok.output_json.expect("stdout body");
        assert!(body.contains("path-present"), "{body}");
        assert!(
            !body.contains("user-present"),
            "child inherited the parent env: {body}"
        );
        assert!(
            !body.contains(&marker),
            "child inherited the probe value: {body}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn child_environment_forwards_gh_auth_and_drops_everything_else() {
        let env = child_env_from(|name| match name {
            "GH_TOKEN" => Some(std::ffi::OsString::from("token")),
            "GH_CONFIG_DIR" => Some(std::ffi::OsString::from("config")),
            "REPRO_MARKER" => Some(std::ffi::OsString::from("leak")),
            "AWS_SECRET_ACCESS_KEY" => Some(std::ffi::OsString::from("leak")),
            _ => None,
        });
        assert_eq!(
            env,
            vec![
                ("GH_CONFIG_DIR", std::ffi::OsString::from("config")),
                ("GH_TOKEN", std::ffi::OsString::from("token")),
            ]
        );
    }

    #[test]
    fn live_runner_against_mocked_gh_binary() {
        let _env = ENV_LOCK.lock().expect("env lock");
        // Mocked `gh`: a temp executable shell script echoing its argv as
        // JSON. Proves argv plumbing through the real spawn path.
        let dir = std::env::temp_dir().join(format!(
            "astra-gh-mock-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("mock dir");
        #[cfg(windows)]
        let bin = dir.join("gh.cmd");
        #[cfg(unix)]
        let bin = dir.join("gh");
        #[cfg(windows)]
        std::fs::write(&bin, "@echo off\r\necho mock-gh: %*\r\n").expect("mock gh");
        #[cfg(unix)]
        {
            std::fs::write(
                &bin,
                "#!/bin/sh\nprintf 'mock-gh:'; printf ' %s' \"$@\"; printf '\\n'",
            )
            .expect("mock gh");
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&bin).expect("meta").permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&bin, perms).expect("chmod");
        }
        let tool = GhTool::new(LiveCliRunner::new(bin.to_string_lossy().to_string()));
        let ok = tool
            .execute(&ToolCall::new("gh", "c1", r#"{"args":["issue","list"]}"#))
            .unwrap();
        let body = ok.output_json.unwrap();
        assert!(body.contains("mock-gh: issue list"), "{body}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema_and_approval_hook() {
        let tool = GhTool::new(FakeCli::new());
        assert_eq!(tool.schema()["type"], serde_json::json!("object"));
        assert!(tool.schema()["properties"]["args"].is_object());
        assert_eq!(tool.action_class(), classify("gh"));
    }
}
