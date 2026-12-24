//! Claude Code: add InstitutionalCharts with Claude Code's own command, the way its
//! documentation gives it for a local stdio server available in every project:
//! `claude mcp add --scope user institutionalcharts -- <this executable> --mcp`
//! (code.claude.com/docs/en/mcp: user scope, stored in `~/.claude.json`). The command runs
//! without a shell, its arguments passed one by one.
//!
//! An app started from the desktop may not have the shell's PATH, so `claude` is looked up on
//! PATH and then where Claude Code's installers put it.

use super::desktop::SERVER_NAME;
use serde::Serialize;
use serde_json::Value;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// How long one `claude mcp …` call may take.
const RUN_TIMEOUT: Duration = Duration::from_secs(30);

/// What the lookup of `claude` depends on (the environment, read once).
#[derive(Clone, Debug, Default)]
pub struct LocateEnv {
    pub path: Option<OsString>,
    pub home: Option<PathBuf>,
    /// npm's global prefix (`NPM_CONFIG_PREFIX`): `npm install -g` puts commands in its `bin`.
    pub npm_prefix: Option<OsString>,
    /// nvm's folder (`NVM_DIR`, else `~/.nvm`).
    pub nvm_dir: Option<OsString>,
}

impl LocateEnv {
    pub fn from_system() -> LocateEnv {
        LocateEnv {
            path: std::env::var_os("PATH"),
            home: dirs::home_dir(),
            npm_prefix: std::env::var_os("NPM_CONFIG_PREFIX"),
            nvm_dir: std::env::var_os("NVM_DIR"),
        }
    }
}

/// A node version folder's name (`v20.11.1`) as numbers, for picking the newest.
fn node_version(dir: &Path) -> Option<Vec<u64>> {
    let name = dir.file_name()?.to_str()?.strip_prefix('v')?;
    name.split('.').map(|n| n.parse().ok()).collect()
}

/// Where `claude` is: on PATH, then where Claude Code's installers and the usual JavaScript
/// package managers put it (an app started from the desktop may not have the shell's PATH):
/// the native installer (`~/.local/bin`, `~/.claude/local`), npm's global bin
/// (`$NPM_CONFIG_PREFIX/bin`, `~/.npm-global/bin`), pnpm, bun, nvm's newest node, and the
/// system folders. `list_dir` lists a folder's entries (nvm's versions).
pub fn locate(
    env: &LocateEnv,
    is_exe: impl Fn(&Path) -> bool,
    list_dir: impl Fn(&Path) -> Vec<PathBuf>,
) -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["claude.exe", "claude.cmd"]
    } else {
        &["claude"]
    };
    let mut places: Vec<PathBuf> = env
        .path
        .iter()
        .flat_map(std::env::split_paths)
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .collect();
    let home = env.home.as_deref();
    if let Some(h) = home {
        places.extend([h.join(".local/bin/claude"), h.join(".claude/local/claude")]);
    }
    if let Some(prefix) = env.npm_prefix.as_ref().filter(|p| !p.is_empty()) {
        places.push(PathBuf::from(prefix).join("bin/claude"));
    }
    if let Some(h) = home {
        places.extend([
            h.join(".npm-global/bin/claude"),
            h.join(".local/share/pnpm/claude"),
            h.join(".bun/bin/claude"),
        ]);
    }
    let nvm = env
        .nvm_dir
        .as_ref()
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or_else(|| home.map(|h| h.join(".nvm")));
    if let Some(nvm) = nvm {
        let mut versions: Vec<(Vec<u64>, PathBuf)> = list_dir(&nvm.join("versions/node"))
            .into_iter()
            .filter_map(|d| node_version(&d).map(|v| (v, d)))
            .collect();
        versions.sort_by(|a, b| b.0.cmp(&a.0));
        places.extend(versions.into_iter().map(|(_, d)| d.join("bin/claude")));
    }
    places.extend([
        PathBuf::from("/usr/local/bin/claude"),
        PathBuf::from("/usr/bin/claude"),
    ]);
    places.into_iter().find(|p| is_exe(p))
}

fn list_dir(dir: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir)
        .map(|r| r.filter_map(|e| e.ok().map(|e| e.path())).collect())
        .unwrap_or_default()
}

/// A script run through `env node` (npm, pnpm, bun, nvm installs) needs `node`, which sits in
/// the script's own folder for nvm and may not be on a desktop app's PATH.
fn runs_on_node(head: &[u8]) -> bool {
    head.starts_with(b"#!")
        && head
            .split(|b| *b == b'\n')
            .next()
            .is_some_and(|l| l.windows(4).any(|w| w == b"node"))
}

/// The PATH for running `claude`: its own folder first when it is a node script.
pub fn child_path(claude: &Path, current: Option<OsString>, node_script: bool) -> Option<OsString> {
    if !node_script {
        return None;
    }
    let dir = claude.parent()?.to_path_buf();
    let rest: Vec<PathBuf> = current.iter().flat_map(std::env::split_paths).collect();
    std::env::join_paths(std::iter::once(dir).chain(rest)).ok()
}

fn is_executable(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        p.is_file()
    }
}

/// `claude` on this system.
pub fn find() -> Option<PathBuf> {
    locate(&LocateEnv::from_system(), is_executable, list_dir)
}

/// The arguments of `claude mcp add` for this app (user scope).
pub fn add_args(command: &str, env: Option<&(String, String)>) -> Vec<String> {
    let mut a: Vec<String> = ["mcp", "add", "--scope", "user"].map(String::from).to_vec();
    if let Some((k, v)) = env {
        a.push("-e".into());
        a.push(format!("{k}={v}"));
    }
    a.extend([
        SERVER_NAME.to_string(),
        "--".into(),
        command.into(),
        "--mcp".into(),
    ]);
    a
}

pub fn remove_args() -> Vec<String> {
    ["mcp", "remove", "--scope", "user", SERVER_NAME]
        .map(String::from)
        .to_vec()
}

/// The command line as a person would type it (shell-quoted), for the copy fallback.
pub fn display(args: &[String]) -> String {
    let quote = |w: &str| {
        if !w.is_empty()
            && w.chars()
                .all(|c| c.is_ascii_alphanumeric() || "_@%+=:,./-".contains(c))
        {
            w.to_string()
        } else {
            format!("'{}'", w.replace('\'', r"'\''"))
        }
    };
    std::iter::once("claude".to_string())
        .chain(args.iter().map(|a| quote(a)))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Whether `~/.claude.json` (user scope) already lists this app, and how.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Listed {
    Absent,
    /// Listed with this executable.
    Current,
    /// Listed with another command (another install, an older path).
    Different,
    /// The file could not be read: Claude Code's own answer decides.
    Unknown,
}

/// Read-only look at Claude Code's user configuration text.
pub fn listed(claude_json: Option<&str>, command: &str, env: Option<&(String, String)>) -> Listed {
    let Some(text) = claude_json else {
        return Listed::Absent;
    };
    let Ok(root) = serde_json::from_str::<Value>(text) else {
        return Listed::Unknown;
    };
    let Some(e) = root.get("mcpServers").and_then(|m| m.get(SERVER_NAME)) else {
        return Listed::Absent;
    };
    let same_cmd = e.get("command").and_then(Value::as_str) == Some(command);
    let same_args = e.get("args") == Some(&serde_json::json!(["--mcp"]));
    let their_env = e
        .get("env")
        .and_then(Value::as_object)
        .filter(|m| !m.is_empty());
    let same_env = match (env, their_env) {
        (None, None) => true,
        (Some((k, v)), Some(m)) => m.len() == 1 && m.get(k).and_then(Value::as_str) == Some(v),
        _ => false,
    };
    if same_cmd && same_args && same_env {
        Listed::Current
    } else {
        Listed::Different
    }
}

/// Where Claude Code keeps its user-scope servers: `~/.claude.json`, or
/// `$CLAUDE_CONFIG_DIR/.claude.json` when Claude Code's documented override is set
/// (code.claude.com/docs/en/env-vars). The `claude` this app runs inherits the same variable,
/// so both read and write the same file.
pub fn claude_json_path() -> Option<PathBuf> {
    claude_json_path_with(std::env::var_os("CLAUDE_CONFIG_DIR"), dirs::home_dir())
}

fn claude_json_path_with(config_dir: Option<OsString>, home: Option<PathBuf>) -> Option<PathBuf> {
    config_dir
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or(home)
        .map(|d| d.join(".claude.json"))
}

pub fn read_claude_json(path: Option<&Path>) -> Option<String> {
    path.and_then(|p| std::fs::read_to_string(p).ok())
}

/// What one run of `claude` printed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ran {
    pub ok: bool,
    pub output: String,
}

/// Runs `claude` (the real one, or a stand-in in tests).
pub trait Runner {
    fn run(&self, claude: &Path, args: &[String]) -> Result<Ran, String>;
}

/// The real `claude`: no shell, no input, a time limit.
pub struct System;

impl Runner for System {
    fn run(&self, claude: &Path, args: &[String]) -> Result<Ran, String> {
        use std::io::Read;
        use std::process::{Command, Stdio};
        let mut cmd = Command::new(claude);
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut head = [0u8; 128];
        let n = std::fs::File::open(claude)
            .and_then(|mut f| f.read(&mut head))
            .unwrap_or(0);
        if let Some(path) = child_path(claude, std::env::var_os("PATH"), runs_on_node(&head[..n])) {
            cmd.env("PATH", path);
        }
        let mut child = super::desktop::hidden(&mut cmd)
            .spawn()
            .map_err(|e| format!("could not start {}: {e}", claude.display()))?;
        // Both pipes are drained while the command runs: a full pipe would stall it.
        let drain = |pipe: Option<Box<dyn Read + Send>>| {
            std::thread::spawn(move || {
                let mut text = String::new();
                if let Some(mut p) = pipe {
                    let _ = p.read_to_string(&mut text);
                }
                text
            })
        };
        let out = drain(
            child
                .stdout
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
        );
        let err = drain(
            child
                .stderr
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
        );
        let started = std::time::Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if started.elapsed() > RUN_TIMEOUT => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!(
                        "{} did not finish within {} s",
                        claude.display(),
                        RUN_TIMEOUT.as_secs()
                    ));
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                Err(e) => return Err(e.to_string()),
            }
        };
        let mut output = out.join().unwrap_or_default();
        output.push_str(&err.join().unwrap_or_default());
        Ok(Ran {
            ok: status.success(),
            output: output.trim().to_string(),
        })
    }
}

/// What connecting did.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Connected {
    Added,
    Replaced,
    AlreadyAdded,
}

fn failed(what: &str, args: &[String], ran: &Ran) -> String {
    format!(
        "{what} failed: {}\n{}",
        display(args),
        if ran.output.is_empty() {
            "(no output)"
        } else {
            &ran.output
        }
    )
}

/// Add this app to Claude Code (user scope), replacing a different entry of the same name.
pub fn connect(
    runner: &dyn Runner,
    claude: &Path,
    listed_now: Listed,
    command: &str,
    env: Option<&(String, String)>,
) -> Result<Connected, String> {
    if listed_now == Listed::Current {
        return Ok(Connected::AlreadyAdded);
    }
    let add = add_args(command, env);
    let mut replaced = false;
    if listed_now == Listed::Different {
        let rm = remove_args();
        let ran = runner.run(claude, &rm)?;
        if !ran.ok {
            return Err(failed(
                "Removing the old InstitutionalCharts entry",
                &rm,
                &ran,
            ));
        }
        replaced = true;
    }
    let ran = runner.run(claude, &add)?;
    if ran.ok {
        return Ok(if replaced {
            Connected::Replaced
        } else {
            Connected::Added
        });
    }
    // Listed after all (the file could not be read, or changed meanwhile): replace it once.
    if !replaced && ran.output.to_lowercase().contains("already exists") {
        let rm = remove_args();
        let r = runner.run(claude, &rm)?;
        if !r.ok {
            return Err(failed(
                "Removing the old InstitutionalCharts entry",
                &rm,
                &r,
            ));
        }
        let again = runner.run(claude, &add)?;
        if again.ok {
            return Ok(Connected::Replaced);
        }
        return Err(failed(
            "Adding InstitutionalCharts to Claude Code",
            &add,
            &again,
        ));
    }
    Err(failed(
        "Adding InstitutionalCharts to Claude Code",
        &add,
        &ran,
    ))
}

/// Take this app out of Claude Code (user scope). Returns whether it was there.
pub fn disconnect(runner: &dyn Runner, claude: &Path, listed_now: Listed) -> Result<bool, String> {
    if listed_now == Listed::Absent {
        return Ok(false);
    }
    let rm = remove_args();
    let ran = runner.run(claude, &rm)?;
    if ran.ok {
        return Ok(true);
    }
    if listed_now == Listed::Unknown && ran.output.to_lowercase().contains("no ") {
        return Ok(false);
    }
    Err(failed(
        "Removing InstitutionalCharts from Claude Code",
        &rm,
        &ran,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Answers with the queued results and records each call.
    struct Fake {
        answers: RefCell<Vec<Ran>>,
        calls: RefCell<Vec<Vec<String>>>,
    }

    impl Fake {
        fn new(answers: Vec<(bool, &str)>) -> Fake {
            Fake {
                answers: RefCell::new(
                    answers
                        .into_iter()
                        .rev()
                        .map(|(ok, o)| Ran {
                            ok,
                            output: o.into(),
                        })
                        .collect(),
                ),
                calls: RefCell::new(vec![]),
            }
        }
    }

    impl Runner for Fake {
        fn run(&self, _claude: &Path, args: &[String]) -> Result<Ran, String> {
            self.calls.borrow_mut().push(args.to_vec());
            self.answers
                .borrow_mut()
                .pop()
                .ok_or_else(|| "unexpected call".to_string())
        }
    }

    const EXE: &str = "/home/u/Apps/Institutional Charts.AppImage";
    const CLAUDE: &str = "/home/u/.local/bin/claude";

    #[test]
    fn the_command_is_the_documented_one_with_each_argument_apart() {
        assert_eq!(
            add_args(EXE, None),
            [
                "mcp",
                "add",
                "--scope",
                "user",
                "institutionalcharts",
                "--",
                EXE,
                "--mcp"
            ]
        );
        let env = (
            "INSTITUTIONALCHARTS_DATA_DIR".to_string(),
            "/tmp/x y".to_string(),
        );
        assert_eq!(
            add_args("/usr/bin/ic", Some(&env)),
            [
                "mcp",
                "add",
                "--scope",
                "user",
                "-e",
                "INSTITUTIONALCHARTS_DATA_DIR=/tmp/x y",
                "institutionalcharts",
                "--",
                "/usr/bin/ic",
                "--mcp"
            ]
        );
        assert_eq!(
            remove_args(),
            ["mcp", "remove", "--scope", "user", "institutionalcharts"]
        );
        assert_eq!(display(&add_args(EXE, None)), "claude mcp add --scope user institutionalcharts -- '/home/u/Apps/Institutional Charts.AppImage' --mcp");
    }

    #[test]
    fn claude_is_found_on_path_first_then_where_installers_put_it() {
        let env = |path: Option<&str>| LocateEnv {
            path: path.map(OsString::from),
            home: Some(PathBuf::from("/home/u")),
            ..Default::default()
        };
        let none = |_: &Path| Vec::new();
        let only = |want: &'static str| move |p: &Path| p == Path::new(want);
        assert_eq!(
            locate(&env(Some("/opt/a:/opt/b")), only("/opt/b/claude"), none),
            Some(PathBuf::from("/opt/b/claude"))
        );
        // PATH wins over the fallbacks.
        assert_eq!(
            locate(
                &env(Some("/opt/a:/opt/b")),
                |p: &Path| p == Path::new("/opt/a/claude")
                    || p == Path::new("/home/u/.local/bin/claude"),
                none
            ),
            Some(PathBuf::from("/opt/a/claude"))
        );
        // A desktop launch without the shell's PATH: each installer's place.
        for want in [
            "/home/u/.local/bin/claude",
            "/home/u/.claude/local/claude",
            "/home/u/.npm-global/bin/claude",
            "/home/u/.local/share/pnpm/claude",
            "/home/u/.bun/bin/claude",
            "/usr/local/bin/claude",
            "/usr/bin/claude",
        ] {
            assert_eq!(
                locate(&env(None), |p: &Path| p == Path::new(want), none),
                Some(PathBuf::from(want)),
                "{want}"
            );
        }
        let npm = LocateEnv {
            npm_prefix: Some("/opt/npm".into()),
            ..env(None)
        };
        assert_eq!(
            locate(&npm, only("/opt/npm/bin/claude"), none),
            Some(PathBuf::from("/opt/npm/bin/claude"))
        );
        assert_eq!(locate(&env(Some("/opt/a")), |_| false, none), None);
    }

    #[test]
    fn nvm_gives_the_newest_node_that_has_claude() {
        let list = |d: &Path| -> Vec<PathBuf> {
            if d == Path::new("/home/u/.nvm/versions/node") || d == Path::new("/n/versions/node") {
                ["v9.11.2", "v20.11.1", "v18.19.0", "system", "v20.9.0"]
                    .iter()
                    .map(|v| d.join(v))
                    .collect()
            } else {
                Vec::new()
            }
        };
        let home = LocateEnv {
            home: Some(PathBuf::from("/home/u")),
            ..Default::default()
        };
        // Newest by number, not by text (v9 < v18 < v20.9 < v20.11).
        let all = |p: &Path| p.ends_with("bin/claude") && p.starts_with("/home/u/.nvm");
        assert_eq!(
            locate(&home, all, list),
            Some(PathBuf::from(
                "/home/u/.nvm/versions/node/v20.11.1/bin/claude"
            ))
        );
        let older = |p: &Path| p == Path::new("/home/u/.nvm/versions/node/v18.19.0/bin/claude");
        assert_eq!(
            locate(&home, older, list),
            Some(PathBuf::from(
                "/home/u/.nvm/versions/node/v18.19.0/bin/claude"
            ))
        );
        let nvm_dir = LocateEnv {
            nvm_dir: Some("/n".into()),
            ..home
        };
        assert_eq!(
            locate(&nvm_dir, |p: &Path| p.starts_with("/n/"), list),
            Some(PathBuf::from("/n/versions/node/v20.11.1/bin/claude"))
        );
    }

    #[test]
    fn a_node_script_runs_with_its_own_folder_on_path() {
        assert!(runs_on_node(b"#!/usr/bin/env node\nrequire('x')"));
        assert!(runs_on_node(b"#!/home/u/.nvm/versions/node/v20/bin/node\n"));
        assert!(!runs_on_node(b"\x7fELF\x02\x01"));
        assert!(!runs_on_node(b"#!/bin/sh\necho node"));
        let claude = Path::new("/home/u/.nvm/versions/node/v20.11.1/bin/claude");
        assert_eq!(
            child_path(claude, Some("/usr/bin:/bin".into()), false),
            None
        );
        assert_eq!(
            child_path(claude, Some("/usr/bin:/bin".into()), true),
            Some(OsString::from(
                "/home/u/.nvm/versions/node/v20.11.1/bin:/usr/bin:/bin"
            ))
        );
        assert_eq!(
            child_path(claude, None, true),
            Some(OsString::from("/home/u/.nvm/versions/node/v20.11.1/bin"))
        );
    }

    #[test]
    fn the_user_configuration_tells_current_different_and_absent() {
        let cfg = |entry: &str| {
            format!(
                r#"{{"numStartups":3,"mcpServers":{{"other":{{}},"institutionalcharts":{entry}}}}}"#
            )
        };
        assert_eq!(listed(None, EXE, None), Listed::Absent);
        assert_eq!(
            listed(Some(r#"{"mcpServers":{}}"#), EXE, None),
            Listed::Absent
        );
        assert_eq!(listed(Some("{bad"), EXE, None), Listed::Unknown);
        let current = cfg(&format!(
            r#"{{"type":"stdio","command":"{EXE}","args":["--mcp"],"env":{{}}}}"#
        ));
        assert_eq!(listed(Some(&current), EXE, None), Listed::Current);
        assert_eq!(listed(Some(&current), "/other", None), Listed::Different);
        let env = ("K".to_string(), "v".to_string());
        assert_eq!(listed(Some(&current), EXE, Some(&env)), Listed::Different);
        let with_env = cfg(&format!(
            r#"{{"command":"{EXE}","args":["--mcp"],"env":{{"K":"v"}}}}"#
        ));
        assert_eq!(listed(Some(&with_env), EXE, Some(&env)), Listed::Current);
    }

    #[test]
    fn the_user_configuration_follows_claude_config_dir() {
        let home = Some(PathBuf::from("/home/u"));
        assert_eq!(
            claude_json_path_with(None, home.clone()),
            Some(PathBuf::from("/home/u/.claude.json"))
        );
        assert_eq!(
            claude_json_path_with(Some("".into()), home.clone()),
            Some(PathBuf::from("/home/u/.claude.json")),
            "empty: not set"
        );
        assert_eq!(
            claude_json_path_with(Some("/work/claude cfg".into()), home),
            Some(PathBuf::from("/work/claude cfg/.claude.json"))
        );
        assert_eq!(
            claude_json_path_with(Some("/c".into()), None),
            Some(PathBuf::from("/c/.claude.json"))
        );
        assert_eq!(claude_json_path_with(None, None), None);
    }

    #[test]
    fn connecting_adds_replaces_or_says_already_added() {
        let claude = Path::new(CLAUDE);
        let f = Fake::new(vec![]);
        assert_eq!(
            connect(&f, claude, Listed::Current, EXE, None),
            Ok(Connected::AlreadyAdded)
        );
        assert!(f.calls.borrow().is_empty(), "nothing run");

        let f = Fake::new(vec![(true, "Added stdio MCP server institutionalcharts")]);
        assert_eq!(
            connect(&f, claude, Listed::Absent, EXE, None),
            Ok(Connected::Added)
        );
        assert_eq!(*f.calls.borrow(), vec![add_args(EXE, None)]);

        let f = Fake::new(vec![(true, "Removed"), (true, "Added")]);
        assert_eq!(
            connect(&f, claude, Listed::Different, EXE, None),
            Ok(Connected::Replaced)
        );
        assert_eq!(*f.calls.borrow(), vec![remove_args(), add_args(EXE, None)]);

        // Unknown, and Claude Code says it exists: replaced once.
        let f = Fake::new(vec![
            (
                false,
                "MCP server institutionalcharts already exists in user config",
            ),
            (true, ""),
            (true, ""),
        ]);
        assert_eq!(
            connect(&f, claude, Listed::Unknown, EXE, None),
            Ok(Connected::Replaced)
        );
        assert_eq!(f.calls.borrow().len(), 3);
    }

    #[test]
    fn a_failure_shows_the_command_and_its_output() {
        let f = Fake::new(vec![(false, "Error: something broke")]);
        let err = connect(&f, Path::new(CLAUDE), Listed::Absent, EXE, None).unwrap_err();
        assert!(
            err.contains("claude mcp add --scope user institutionalcharts"),
            "{err}"
        );
        assert!(err.contains("Error: something broke"), "{err}");
        let f = Fake::new(vec![(false, "")]);
        let err = connect(&f, Path::new(CLAUDE), Listed::Different, EXE, None).unwrap_err();
        assert!(
            err.contains("(no output)") && err.contains("mcp remove"),
            "{err}"
        );
    }

    #[test]
    fn disconnecting_removes_only_when_listed() {
        let claude = Path::new(CLAUDE);
        let f = Fake::new(vec![]);
        assert_eq!(disconnect(&f, claude, Listed::Absent), Ok(false));
        assert!(f.calls.borrow().is_empty());
        let f = Fake::new(vec![(true, "Removed")]);
        assert_eq!(disconnect(&f, claude, Listed::Current), Ok(true));
        assert_eq!(*f.calls.borrow(), vec![remove_args()]);
        let f = Fake::new(vec![(false, "boom")]);
        assert!(disconnect(&f, claude, Listed::Different)
            .unwrap_err()
            .contains("boom"));
    }

    #[cfg(unix)]
    #[test]
    fn the_real_runner_passes_arguments_without_a_shell() {
        // A stand-in `claude` script in a temp folder: prints its arguments, one per line.
        let dir = std::env::temp_dir().join(format!(
            "ic-claude-test-{}-{}",
            std::process::id(),
            crate::util::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("claude");
        std::fs::write(
            &fake,
            "#!/bin/sh\nfor a in \"$@\"; do echo \"$a\"; done\n[ \"$2\" = add ]\n",
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let on_path = LocateEnv {
            path: Some(dir.clone().into_os_string()),
            ..Default::default()
        };
        assert_eq!(
            locate(&on_path, is_executable, list_dir),
            Some(fake.clone())
        );
        let args = add_args("/a b/$(touch x);ic", None);
        let ran = System.run(&fake, &args).unwrap();
        assert!(ran.ok);
        assert_eq!(
            ran.output.lines().collect::<Vec<_>>(),
            args.iter().map(String::as_str).collect::<Vec<_>>()
        );
        assert!(
            !dir.join("x").exists() && !Path::new("x").exists(),
            "no shell ran the argument"
        );
        assert!(!System.run(&fake, &remove_args()).unwrap().ok);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_node_script_finds_node_beside_it_and_a_long_output_does_not_stall() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!(
            "ic-claude-node-{}-{}",
            std::process::id(),
            crate::util::now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        // As nvm lays it out: `node` and the `claude` script in the same bin folder, which is
        // not on the app's PATH. This `node` prints a mark and far more than a pipe holds.
        let node = dir.join("node");
        std::fs::write(
            &node,
            "#!/bin/sh\necho node-ran\nhead -c 300000 /dev/zero | tr '\\0' a >&2\necho\n",
        )
        .unwrap();
        let claude = dir.join("claude");
        std::fs::write(&claude, "#!/usr/bin/env node\nconsole.log('x')\n").unwrap();
        for f in [&node, &claude] {
            std::fs::set_permissions(f, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let ran = System.run(&claude, &remove_args()).unwrap();
        assert!(ran.ok, "{}", &ran.output[..ran.output.len().min(200)]);
        assert!(ran.output.starts_with("node-ran"));
        assert!(ran.output.len() > 300_000);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
