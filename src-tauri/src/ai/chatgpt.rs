//! ChatGPT (its desktop app): add InstitutionalCharts as a local (STDIO) MCP server, the way
//! OpenAI documents it (learn.chatgpt.com/docs/extend/mcp, read 2026-12-19):
//!
//! * "The ChatGPT desktop app, Codex CLI, and IDE extension support MCP servers and share MCP
//!   configuration", stored "by default" in `~/.codex/config.toml`;
//! * a STDIO server is a `[mcp_servers.<name>]` table with `command` (required), `args` and
//!   `env` (optional); in the desktop app the same is done from Settings → MCP servers → Add
//!   server → STDIO, then "Save the server, then select Restart".
//!
//! Only `mcp_servers.institutionalcharts` is ever written; every other line of the file
//! (comments and layout included) stays as it is. A file that is not valid TOML, or whose
//! `mcp_servers` is not a table, is refused and left untouched. An existing file is backed up
//! once, before the first change.

use super::desktop::{write_atomic, SERVER_NAME};
use serde::Serialize;
use std::path::{Path, PathBuf};
use toml_edit::{value, Array, DocumentMut, Item, Table};

const FILE_NAME: &str = "config.toml";
const BACKUP_NAME: &str = "config.toml.bak-institutionalcharts";

/// ChatGPT's configuration folder: `$CODEX_HOME` when set (the variable the app itself sets
/// for its own servers), else `~/.codex`.
pub fn home() -> Option<PathBuf> {
    match std::env::var_os("CODEX_HOME") {
        Some(h) if !h.is_empty() => Some(PathBuf::from(h)),
        _ => dirs::home_dir().map(|h| h.join(".codex")),
    }
}

pub fn config_path() -> Option<PathBuf> {
    home().map(|h| h.join(FILE_NAME))
}

/// Whether ChatGPT's file lists this app with this executable.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Listed {
    /// Not listed (or no file yet).
    No,
    /// Listed, starting this executable.
    Current,
    /// Listed, but starting something else (another copy, an older install).
    Other,
    /// The file cannot be read as ChatGPT's configuration.
    Invalid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Added,
    Replaced,
    AlreadyAdded,
}

fn read(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("could not read {}: {e}", path.display())),
    }
}

fn parse(text: Option<&str>) -> Result<DocumentMut, String> {
    let doc: DocumentMut = text
        .unwrap_or("")
        .parse()
        .map_err(|e: toml_edit::TomlError| {
            format!("it is not valid TOML ({})", first_line(&e.to_string()))
        })?;
    match doc.get("mcp_servers") {
        None => {}
        Some(i) if i.is_table_like() => {}
        Some(_) => return Err("its mcp_servers is not a table".into()),
    }
    Ok(doc)
}

fn first_line(s: &str) -> String {
    s.lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim()
        .to_string()
}

/// The entry for this app: its executable with `--mcp`, and a debug data directory when one is
/// in use.
fn entry(command: &str, env: Option<&(String, String)>) -> Table {
    let mut t = Table::new();
    t.insert("command", value(command));
    let mut args = Array::new();
    args.push("--mcp");
    t.insert("args", value(args));
    if let Some((k, v)) = env {
        let mut e = Table::new();
        e.insert(k, value(v.as_str()));
        t.insert("env", Item::Table(e));
    }
    t
}

fn is_current(item: &Item, command: &str, env: Option<&(String, String)>) -> bool {
    let cmd = item.get("command").and_then(|c| c.as_str());
    let args: Option<Vec<&str>> = item
        .get("args")
        .and_then(|a| a.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str()).collect());
    let env_ok = match env {
        None => true,
        Some((k, v)) => {
            item.get("env")
                .and_then(|e| e.get(k.as_str()))
                .and_then(|x| x.as_str())
                == Some(v.as_str())
        }
    };
    cmd == Some(command) && args.as_deref() == Some(&["--mcp"][..]) && env_ok
}

/// Where the text stands for this executable.
pub fn listed(text: Option<&str>, command: &str, env: Option<&(String, String)>) -> Listed {
    let Ok(doc) = parse(text) else {
        return Listed::Invalid;
    };
    match doc.get("mcp_servers").and_then(|s| s.get(SERVER_NAME)) {
        None => Listed::No,
        Some(i) if is_current(i, command, env) => Listed::Current,
        Some(_) => Listed::Other,
    }
}

pub fn listed_at(path: Option<&Path>, command: &str, env: Option<&(String, String)>) -> Listed {
    match path.map(read) {
        Some(Ok(t)) => listed(t.as_deref(), command, env),
        Some(Err(_)) => Listed::Invalid,
        None => Listed::No,
    }
}

/// The text with this app's entry set (pure).
pub fn merge(
    text: Option<&str>,
    command: &str,
    env: Option<&(String, String)>,
) -> Result<(String, Outcome), String> {
    let mut doc = parse(text)?;
    let outcome = match doc.get("mcp_servers").and_then(|s| s.get(SERVER_NAME)) {
        Some(i) if is_current(i, command, env) => {
            return Ok((text.unwrap_or("").into(), Outcome::AlreadyAdded))
        }
        Some(_) => Outcome::Replaced,
        None => Outcome::Added,
    };
    if doc.get("mcp_servers").is_none() {
        let mut t = Table::new();
        t.set_implicit(true);
        doc.insert("mcp_servers", Item::Table(t));
    }
    let servers = doc["mcp_servers"]
        .as_table_like_mut()
        .ok_or("its mcp_servers is not a table")?;
    servers.insert(SERVER_NAME, Item::Table(entry(command, env)));
    Ok((doc.to_string(), outcome))
}

/// The text without this app's entry; `None` when there was none (pure).
pub fn remove(text: &str) -> Result<Option<String>, String> {
    let mut doc = parse(Some(text))?;
    let Some(servers) = doc
        .get_mut("mcp_servers")
        .and_then(|s| s.as_table_like_mut())
    else {
        return Ok(None);
    };
    if servers.remove(SERVER_NAME).is_none() {
        return Ok(None);
    }
    Ok(Some(doc.to_string()))
}

fn back_up_once(path: &Path) -> Result<(), String> {
    let bak = path.with_file_name(BACKUP_NAME);
    if !bak.exists() {
        std::fs::copy(path, &bak)
            .map_err(|e| format!("could not back up {}: {e}", path.display()))?;
    }
    Ok(())
}

fn refused(path: &Path, why: String) -> String {
    format!(
        "{} was left unchanged because {why}. In ChatGPT open Settings → MCP servers to check it.",
        path.display()
    )
}

/// Add this app's entry to the file at `path` (folder and file created when missing).
pub fn add_at(
    path: &Path,
    command: &str,
    env: Option<&(String, String)>,
) -> Result<Outcome, String> {
    let existing = read(path)?;
    let (text, outcome) = merge(existing.as_deref(), command, env).map_err(|w| refused(path, w))?;
    if outcome == Outcome::AlreadyAdded {
        return Ok(outcome);
    }
    let dir = path
        .parent()
        .ok_or_else(|| format!("{} has no folder", path.display()))?;
    std::fs::create_dir_all(dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    if existing.is_some() {
        back_up_once(path)?;
    }
    write_atomic(path, text.as_bytes())?;
    // A new file holds nothing secret, but ChatGPT keeps its own private: do the same.
    #[cfg(unix)]
    if existing.is_none() {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(outcome)
}

/// Take this app's entry out of the file at `path`. Whether there was one.
pub fn remove_at(path: &Path) -> Result<bool, String> {
    let Some(existing) = read(path)? else {
        return Ok(false);
    };
    let Some(text) = remove(&existing).map_err(|w| refused(path, w))? else {
        return Ok(false);
    };
    back_up_once(path)?;
    write_atomic(path, text.as_bytes())?;
    Ok(true)
}

/// Whether the ChatGPT desktop app appears to be installed: its configuration folder (it
/// creates it on first launch), or on Linux its program (the official package installs
/// `/usr/bin/chatgpt`).
pub fn installed() -> bool {
    home().is_some_and(|h| h.exists())
        || (cfg!(target_os = "linux") && Path::new("/usr/bin/chatgpt").exists())
}

/// Whether ChatGPT is running: `Some` only on Linux, where its package's program is
/// `/usr/lib/chatgpt/ChatGPT`.
pub fn running() -> Option<bool> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let entries = std::fs::read_dir("/proc").ok()?;
    Some(entries.filter_map(Result::ok).any(|e| {
        e.file_name()
            .to_str()
            .is_some_and(|n| n.bytes().all(|b| b.is_ascii_digit()))
            && std::fs::read_link(e.path().join("exe"))
                .is_ok_and(|exe| exe == Path::new("/usr/lib/chatgpt/ChatGPT"))
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXE: &str = "/usr/bin/institutionalcharts";

    const THEIRS: &str = r#"# my settings
model = "gpt-6"

[mcp_servers.node_repl]
command = "/usr/lib/chatgpt/resources/cua_node/bin/node_repl"
args = []

[desktop]
conversationDetailMode = "STEPS_PROSE"
"#;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "ic-chatgpt-test-{name}-{}-{}",
            std::process::id(),
            crate::util::now_ms()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d.join(FILE_NAME)
    }

    #[test]
    fn adds_its_entry_and_keeps_everything_else() {
        let (out, how) = merge(Some(THEIRS), EXE, None).unwrap();
        assert_eq!(how, Outcome::Added);
        // Everything else is kept exactly: taking the entry out gives the file back as it was.
        assert_eq!(remove(&out).unwrap().as_deref(), Some(THEIRS), "{out}");
        let doc: toml::Table = toml::from_str(&out).unwrap();
        let e = &doc["mcp_servers"]["institutionalcharts"];
        assert_eq!(e["command"].as_str(), Some(EXE));
        assert_eq!(e["args"].as_array().unwrap()[0].as_str(), Some("--mcp"));
        assert!(doc["mcp_servers"].get("node_repl").is_some());
        assert_eq!(listed(Some(&out), EXE, None), Listed::Current);
        assert_eq!(
            merge(Some(&out), EXE, None).unwrap().1,
            Outcome::AlreadyAdded
        );
    }

    #[test]
    fn replaces_an_entry_for_another_copy() {
        let (old, _) = merge(None, "/opt/old/institutionalcharts", None).unwrap();
        assert_eq!(listed(Some(&old), EXE, None), Listed::Other);
        let (out, how) = merge(Some(&old), EXE, None).unwrap();
        assert_eq!(how, Outcome::Replaced);
        assert_eq!(listed(Some(&out), EXE, None), Listed::Current);
    }

    #[test]
    fn a_debug_data_directory_goes_in_env() {
        let env = (
            "INSTITUTIONALCHARTS_DATA_DIR".to_string(),
            "/tmp/x".to_string(),
        );
        let (out, _) = merge(None, EXE, Some(&env)).unwrap();
        let doc: toml::Table = toml::from_str(&out).unwrap();
        assert_eq!(
            doc["mcp_servers"]["institutionalcharts"]["env"]["INSTITUTIONALCHARTS_DATA_DIR"]
                .as_str(),
            Some("/tmp/x")
        );
        assert_eq!(listed(Some(&out), EXE, Some(&env)), Listed::Current);
        assert_eq!(listed(Some(&out), EXE, None), Listed::Current);
    }

    #[test]
    fn refuses_a_broken_file_and_leaves_it() {
        assert!(merge(Some("this is = = not toml"), EXE, None).is_err());
        assert!(merge(Some("mcp_servers = 3\n"), EXE, None).is_err());
        assert_eq!(
            listed(Some("this is = = not toml"), EXE, None),
            Listed::Invalid
        );
        let p = scratch("broken");
        std::fs::write(&p, "this is = = not toml").unwrap();
        assert!(add_at(&p, EXE, None).is_err());
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "this is = = not toml");
    }

    #[test]
    fn remove_takes_out_only_its_entry() {
        let (out, _) = merge(Some(THEIRS), EXE, None).unwrap();
        let back = remove(&out).unwrap().unwrap();
        assert_eq!(listed(Some(&back), EXE, None), Listed::No);
        let doc: toml::Table = toml::from_str(&back).unwrap();
        assert!(doc["mcp_servers"].get("node_repl").is_some());
        assert_eq!(remove(THEIRS).unwrap(), None);
    }

    #[test]
    fn on_disk_backs_up_once_and_round_trips() {
        let p = scratch("disk");
        std::fs::write(&p, THEIRS).unwrap();
        assert_eq!(add_at(&p, EXE, None).unwrap(), Outcome::Added);
        let bak = p.with_file_name(BACKUP_NAME);
        assert_eq!(std::fs::read_to_string(&bak).unwrap(), THEIRS);
        assert_eq!(listed_at(Some(&p), EXE, None), Listed::Current);
        assert_eq!(add_at(&p, EXE, None).unwrap(), Outcome::AlreadyAdded);
        assert!(remove_at(&p).unwrap());
        assert!(!remove_at(&p).unwrap());
        assert_eq!(std::fs::read_to_string(&bak).unwrap(), THEIRS);
        // A new file is created, private.
        let q = scratch("new");
        assert_eq!(add_at(&q, EXE, None).unwrap(), Outcome::Added);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&q).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
}
