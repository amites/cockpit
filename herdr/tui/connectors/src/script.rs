//! A source's tools as a local command that prints JSON, for scripts that are no MCP server: each verb runs the
//! section's `command` with the verb's argument template, in the section's folder, and its stdout is the answer.
//!
//! ```json
//! { "command": ["python3", "~/bin/merge_requests.py"], "cwd": "~/work/acme", "env": {"KEY": "value"},
//!   "timeoutSeconds": 60,
//!   "tools": { "listMine": {"args": ["cockpit", "--scope", "mine"]},
//!              "ready": {"args": ["mark", "--project", "{repo}", "--mr", "{number}", "--ready"]} } }
//! ```
//!
//! An argument holding a placeholder with no value is left out, so an optional flag is written `--flag={value}`. An
//! argument that starts with a placeholder whose value starts with `-` is refused, so data (a title, a branch) is never
//! read as an option: write data arguments as `--flag={value}`.
//! A run that exits non-zero, times out, or prints something other than JSON fails with stderr's last line.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Map, Value};

use crate::tools::Tools;

/// How long a run may take when the section names no `timeoutSeconds`.
pub const DEFAULT_TIMEOUT_SECONDS: u64 = 60;

/// A section whose tools run as a command.
pub struct Script<'a> {
    pub section: &'a Value,
}

impl<'a> Script<'a> {
    /// The section's script, when it names a `command`.
    pub fn of(section: &'a Value) -> Option<Self> {
        is_script(section).then_some(Script { section })
    }

    fn command(&self) -> Vec<String> {
        strings(&self.section["command"]).into_iter().map(|part| expand_home(&part)).collect()
    }

    fn cwd(&self) -> Option<PathBuf> {
        self.section["cwd"].as_str().filter(|c| !c.is_empty()).map(|c| PathBuf::from(expand_home(c)))
    }

    fn timeout(&self) -> Duration {
        Duration::from_secs(self.section["timeoutSeconds"].as_u64().filter(|s| *s > 0).unwrap_or(DEFAULT_TIMEOUT_SECONDS))
    }

    /// The full argv of a verb, its placeholders filled: `None` when the verb has no template, an error when a value
    /// would start an argument with `-`.
    pub fn argv(&self, verb: &str, values: &Value) -> Option<Result<Vec<String>, String>> {
        let template = self.section["tools"][verb]["args"].as_array()?;
        let empty = Map::new();
        let values = values.as_object().unwrap_or(&empty);
        let mut argv = self.command();
        for arg in template.iter().filter_map(Value::as_str) {
            let Some(filled) = fill_arg(arg, values) else { continue };
            if arg.starts_with('{') && filled.starts_with('-') {
                return Some(Err(format!("{verb}: a value would read as an option ({filled:.40}); map it as --flag={{value}}")));
            }
            argv.push(filled);
        }
        Some(Ok(argv))
    }

    async fn run(&self, verb: &str, values: &Value) -> Result<String, String> {
        let argv = self.argv(verb, values).ok_or_else(|| format!("no tool mapped for {verb}"))??;
        let (program, args) = argv.split_first().ok_or("the script's command is empty")?;
        let mut command = tokio::process::Command::new(program);
        command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        // Its own process group, so a timeout stops what the script started too, not the script alone.
        #[cfg(unix)]
        command.process_group(0);
        if let Some(cwd) = self.cwd() {
            command.current_dir(cwd);
        }
        for (key, value) in self.section["env"].as_object().into_iter().flatten() {
            if let Some(value) = value.as_str() {
                command.env(key, value);
            }
        }
        let child = command.spawn().map_err(|e| format!("{program}: {e}"))?;
        let group = child.id();
        let output = match tokio::time::timeout(self.timeout(), child.wait_with_output()).await {
            Ok(output) => output.map_err(|e| format!("{program}: {e}"))?,
            Err(_) => {
                kill_group(group);
                return Err(format!("{verb} timed out after {}s", self.timeout().as_secs()));
            }
        };
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let why = last_line(&stderr).unwrap_or_else(|| match output.status.code() {
                Some(code) => format!("exited with {code}"),
                None => "was stopped by a signal".into(),
            });
            return Err(format!("{verb}: {why}"));
        }
        Ok(stdout)
    }
}

impl Tools for Script<'_> {
    async fn call(&self, verb: &str, values: &Value) -> Result<Value, String> {
        let stdout = self.run(verb, values).await?;
        serde_json::from_str(stdout.trim()).map_err(|e| format!("{verb}: the script printed no JSON ({e})"))
    }

    fn has(&self, verb: &str) -> bool {
        self.section["tools"][verb]["args"].is_array()
    }

    async fn text(&self, tool: &str, args: &Value) -> Result<String, String> {
        self.run(tool, args).await
    }
}

/// Whether a section's tools run as a command rather than through an MCP server.
pub fn is_script(section: &Value) -> bool {
    section["command"].as_array().is_some_and(|c| c.first().and_then(Value::as_str).is_some_and(|p| !p.is_empty()))
}

/// Stops a timed-out run's whole process group (the script and what it started).
fn kill_group(pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        let _ = std::process::Command::new("kill").args(["-KILL", "--", &format!("-{pid}")]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
    #[cfg(not(unix))]
    let _ = pid;
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
}

fn last_line(text: &str) -> Option<String> {
    text.lines().map(str::trim).rfind(|line| !line.is_empty()).map(str::to_string)
}

/// `~/x` under the home folder; other paths as they are.
pub fn expand_home(path: &str) -> String {
    match (path.strip_prefix("~/"), std::env::var("HOME")) {
        (Some(rest), Ok(home)) if !home.is_empty() => format!("{home}/{rest}"),
        _ if path == "~" => std::env::var("HOME").unwrap_or_else(|_| path.to_string()),
        _ => path.to_string(),
    }
}

/// One argument with its `{name}` placeholders filled from `values`; `None` when one of them has no value (or a null).
fn fill_arg(arg: &str, values: &Map<String, Value>) -> Option<String> {
    let mut out = String::with_capacity(arg.len());
    let mut rest = arg;
    while let Some(open) = rest.find('{') {
        let Some(close) = rest[open..].find('}').map(|c| open + c) else { break };
        let name = &rest[open + 1..close];
        out.push_str(&rest[..open]);
        if is_word(name) {
            match values.get(name) {
                None | Some(Value::Null) => return None,
                Some(Value::String(s)) => out.push_str(s),
                Some(other) => out.push_str(&other.to_string()),
            }
        } else {
            out.push_str(&rest[open..=close]);
        }
        rest = &rest[close + 1..];
    }
    out.push_str(rest);
    Some(out)
}

fn is_word(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

#[cfg(all(test, unix))]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::block_on;

    fn section(script: &str, verb_args: Value) -> Value {
        json!({"command": ["sh", "-c", script, "sh"], "tools": {"listMine": {"args": verb_args}}})
    }

    #[test]
    fn placeholders_fill_and_missing_ones_drop_their_argument() {
        let s = json!({"command": ["tool"], "tools": {"ready": {"args": ["mark", "--project", "{repo}", "--mr={number}", "--section-id={section}", "{a}-{b}", "{not a word}"]}}});
        let argv = Script { section: &s }.argv("ready", &json!({"repo": "acme/api", "number": 7, "a": "x", "b": "y", "section": null})).unwrap().unwrap();
        assert_eq!(argv, ["tool", "mark", "--project", "acme/api", "--mr=7", "x-y", "{not a word}"]);
        assert!(Script { section: &s }.argv("merge", &json!({})).is_none());
    }

    #[test]
    fn a_value_that_would_read_as_an_option_is_refused_unless_attached_to_its_flag() {
        let s = json!({"command": ["tool"], "tools": {"add": {"args": ["add", "{text}", "--content={text}"]}, "safe": {"args": ["--content={text}"]}}});
        let script = Script { section: &s };
        assert!(script.argv("add", &json!({"text": "--help"})).unwrap().is_err());
        assert!(script.argv("add", &json!({"text": "-x"})).unwrap().is_err());
        assert_eq!(script.argv("safe", &json!({"text": "--help"})).unwrap().unwrap(), ["tool", "--content=--help"]);
        assert_eq!(script.argv("add", &json!({"text": "a-b"})).unwrap().unwrap(), ["tool", "add", "a-b", "--content=a-b"]);
        let error = block_on(script.call("add", &json!({"text": "--help"}))).unwrap_err();
        assert!(error.contains("would read as an option"), "{error}");
    }

    #[test]
    fn a_timeout_stops_what_the_script_started() {
        let marker = std::env::temp_dir().join(format!("cockpit-script-orphan-{}", std::process::id()));
        let _ = std::fs::remove_file(&marker);
        let mut s = section(&format!("(sleep 2; touch '{}') & sleep 5", marker.display()), json!([]));
        s["timeoutSeconds"] = json!(1);
        assert!(block_on(Script { section: &s }.call("listMine", &json!({}))).is_err());
        std::thread::sleep(std::time::Duration::from_millis(2500));
        assert!(!marker.exists(), "the script's child outlived the timeout");
    }

    #[test]
    fn has_only_verbs_with_an_argument_template() {
        let s = json!({"command": ["tool"], "tools": {"listMine": {"args": []}, "ready": {"tool": "mcp_tool"}}});
        let script = Script::of(&s).unwrap();
        assert!(script.has("listMine"));
        assert!(!script.has("ready"));
        assert!(Script::of(&json!({"server": "x"})).is_none());
        assert!(Script::of(&json!({"command": [""]})).is_none());
    }

    #[test]
    fn a_run_answers_its_stdout_as_json_with_the_arguments_passed() {
        let s = section(r#"printf '{"args":"%s"}' "$*""#, json!(["--scope", "{scope}"]));
        let answer = block_on(Script { section: &s }.call("listMine", &json!({"scope": "mine"}))).unwrap();
        assert_eq!(answer, json!({"args": "--scope mine"}));
    }

    #[test]
    fn it_runs_in_the_cwd_with_the_env() {
        let dir = std::env::temp_dir().canonicalize().unwrap();
        let mut s = section(r#"printf '{"cwd":"%s","v":"%s"}' "$(pwd -P)" "$GROUP_VAR""#, json!([]));
        s["cwd"] = json!(dir.to_str().unwrap());
        s["env"] = json!({"GROUP_VAR": "acme"});
        let answer = block_on(Script { section: &s }.call("listMine", &json!({}))).unwrap();
        assert_eq!(answer, json!({"cwd": dir.to_str().unwrap(), "v": "acme"}));
    }

    #[test]
    fn a_failure_names_stderrs_last_line() {
        let s = section("echo '{\"error\":\"x\"}'; echo 'first' >&2; echo 'token_error: 401 Unauthorized' >&2; exit 1", json!([]));
        let error = block_on(Script { section: &s }.call("listMine", &json!({}))).unwrap_err();
        assert_eq!(error, "listMine: token_error: 401 Unauthorized");
        let silent = section("exit 3", json!([]));
        assert_eq!(block_on(Script { section: &silent }.call("listMine", &json!({}))).unwrap_err(), "listMine: exited with 3");
    }

    #[test]
    fn output_that_is_not_json_fails() {
        let s = section("echo hello", json!([]));
        let error = block_on(Script { section: &s }.call("listMine", &json!({}))).unwrap_err();
        assert!(error.starts_with("listMine: the script printed no JSON"), "{error}");
    }

    #[test]
    fn a_slow_run_times_out() {
        let mut s = section("sleep 5", json!([]));
        s["timeoutSeconds"] = json!(1);
        let error = block_on(Script { section: &s }.call("listMine", &json!({}))).unwrap_err();
        assert_eq!(error, "listMine timed out after 1s");
    }

    #[test]
    fn a_missing_program_fails_cleanly() {
        let s = json!({"command": ["/nonexistent/cockpit-test-tool"], "tools": {"listMine": {"args": []}}});
        let error = block_on(Script { section: &s }.call("listMine", &json!({}))).unwrap_err();
        assert!(error.starts_with("/nonexistent/cockpit-test-tool:"), "{error}");
    }

    #[test]
    fn text_is_stdout_as_it_is() {
        let s = section("printf 'plain'", json!([]));
        assert_eq!(block_on(Script { section: &s }.text("listMine", &json!({}))).unwrap(), "plain");
    }

    #[test]
    fn home_expands() {
        let home = std::env::var("HOME").unwrap();
        assert_eq!(expand_home("~/x/y"), format!("{home}/x/y"));
        assert_eq!(expand_home("/abs"), "/abs");
        assert_eq!(expand_home("rel/~"), "rel/~");
    }
}
