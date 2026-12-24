//! Claude Desktop: add InstitutionalCharts to its MCP configuration, the way its documentation
//! describes for a local (stdio) server.
//!
//! * Local servers are listed in `claude_desktop_config.json` under `mcpServers`, each with a
//!   `command` and `args`; Claude Desktop opens that file from Settings… → Developer → Edit
//!   Config, and starts the servers at every launch after it is completely quit and restarted
//!   (modelcontextprotocol.io/docs/develop/connect-local-servers).
//! * The file is in Claude's folder of the platform's configuration directory: Linux
//!   `~/.config/Claude/`, macOS `~/Library/Application Support/Claude/`, Windows
//!   `%APPDATA%\Claude\` (same page; Claude Desktop for Linux is an official beta:
//!   code.claude.com/docs/en/desktop-linux). `dirs::config_dir()` is exactly those three
//!   directories (`$XDG_CONFIG_HOME` or `~/.config`, `~/Library/Application Support`,
//!   `{FOLDERID_RoamingAppData}`).
//!
//! Only `mcpServers.institutionalcharts` is ever written; everything else in the file stays as
//! it is. A file that is not valid JSON, or whose `mcpServers` is not an object, is refused and
//! left untouched.

use serde::Serialize;
use serde_json::value::RawValue;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

/// The server's name in `mcpServers` (and in Claude Desktop's list of connectors).
pub const SERVER_NAME: &str = "institutionalcharts";
const FILE_NAME: &str = "claude_desktop_config.json";
/// Kept once, before InstitutionalCharts first changes an existing file.
const BACKUP_NAME: &str = "claude_desktop_config.json.bak-institutionalcharts";

/// Where Claude Desktop reads its configuration on this system.
pub fn config_path() -> Option<PathBuf> {
    dirs::config_dir().map(|d| config_path_in(&d))
}

fn config_path_in(config_dir: &Path) -> PathBuf {
    config_dir.join("Claude").join(FILE_NAME)
}

/// The entry for this app: its executable (the AppImage file itself inside an AppImage, see
/// `service::client_command`) with `--mcp`, and a debug data directory when one is in use.
pub fn entry(command: &str, env: Option<&(String, String)>) -> Value {
    let mut e = json!({ "command": command, "args": ["--mcp"] });
    if let Some((k, v)) = env {
        e["env"] = json!({ k: v });
    }
    e
}

/// Whether the file already has this app's entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EntryState {
    /// No configuration file yet.
    NoFile,
    /// The file has no entry for InstitutionalCharts.
    Absent,
    /// The entry is there and starts this executable.
    Current,
    /// There is an entry, but it differs (another path, an older install).
    Different,
    /// The file cannot be read as Claude Desktop's configuration.
    Invalid,
}

/// The servers object of a parsed file, or why the file is refused.
fn servers_of(root: &Value) -> Result<Option<&Map<String, Value>>, String> {
    let Some(obj) = root.as_object() else {
        return Err("it does not hold a JSON object".into());
    };
    match obj.get("mcpServers") {
        None => Ok(None),
        Some(Value::Object(m)) => Ok(Some(m)),
        Some(_) => Err("its \"mcpServers\" is not a JSON object".into()),
    }
}

/// Parse the file's text: blank counts as an empty configuration.
fn parse(text: &str) -> Result<Value, String> {
    if text.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(text).map_err(|e| format!("it is not valid JSON ({e})"))
}

pub fn check(existing: Option<&str>, entry: &Value) -> (EntryState, Option<String>) {
    let Some(text) = existing else {
        return (EntryState::NoFile, None);
    };
    let root = match parse(text) {
        Ok(v) => v,
        Err(e) => return (EntryState::Invalid, Some(e)),
    };
    match servers_of(&root) {
        Err(e) => (EntryState::Invalid, Some(e)),
        Ok(servers) => match servers.and_then(|m| m.get(SERVER_NAME)) {
            None => (EntryState::Absent, None),
            Some(v) if v == entry => (EntryState::Current, None),
            Some(_) => (EntryState::Different, None),
        },
    }
}

// Writing the entry is what earlier versions did; the app now only takes it out (Claude
// Desktop gets the extension instead). The writer stays for the tests, which build the files
// earlier versions left.
/// What adding the entry did.
#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    /// A new file holding only this entry.
    Created,
    /// The entry was added to an existing file.
    Added,
    /// An earlier, different entry was replaced.
    Replaced,
    /// The entry was already there: nothing written.
    Unchanged,
}

/// A JSON object's members in file order, each value exactly as written (serde_json's own map
/// would sort the keys): what is not ours is written back as it was.
struct Members(Vec<(String, Box<RawValue>)>);

impl<'de> serde::Deserialize<'de> for Members {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = Members;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut m: A,
            ) -> Result<Members, A::Error> {
                let mut out = Vec::new();
                while let Some(kv) = m.next_entry::<String, Box<RawValue>>()? {
                    out.push(kv);
                }
                Ok(Members(out))
            }
        }
        d.deserialize_map(V)
    }
}

/// `{ "k": v, … }` nested `depth` objects deep, two spaces a level; each value's text is
/// inserted exactly as given.
fn render(members: &[(String, String)], depth: usize) -> String {
    if members.is_empty() {
        return "{}".into();
    }
    let pad = "  ".repeat(depth + 1);
    let body: Vec<String> = members
        .iter()
        .map(|(k, v)| format!("{pad}{}: {v}", Value::String(k.clone())))
        .collect();
    format!("{{\n{}\n{}}}", body.join(",\n"), "  ".repeat(depth))
}

/// Pretty JSON for a value nested `depth` objects deep.
fn pretty_at(v: &Value, depth: usize) -> String {
    let text = serde_json::to_string_pretty(v).unwrap_or_else(|_| v.to_string());
    text.replace('\n', &format!("\n{}", "  ".repeat(depth)))
}

/// Merge the entry into the file's text (`None`: no file). Returns the new text, or why the
/// file is refused (then nothing is to be written). Everything but `mcpServers.institutionalcharts`
/// keeps its order and its exact text.
#[cfg(test)]
pub fn merge(existing: Option<&str>, entry: &Value) -> Result<(String, Outcome), String> {
    let text = existing.unwrap_or("");
    // Validity first, with the parser's own words.
    let root = parse(text)?;
    let before = servers_of(&root)?.and_then(|m| m.get(SERVER_NAME)).cloned();
    let outcome = match (&before, existing) {
        (_, None) => Outcome::Created,
        (None, Some(_)) => Outcome::Added,
        (Some(v), _) if v == entry => Outcome::Unchanged,
        (Some(_), _) => Outcome::Replaced,
    };
    Ok((rewrite(text, Some(entry))?, outcome))
}

/// Take this app's entry out of the file's text. `Ok(None)`: there is none (nothing to
/// write); `Err`: the file is refused. Everything else keeps its order and its exact text.
pub fn remove(existing: &str) -> Result<Option<String>, String> {
    let root = parse(existing)?;
    if servers_of(&root)?
        .and_then(|m| m.get(SERVER_NAME))
        .is_none()
    {
        return Ok(None);
    }
    rewrite(existing, None).map(Some)
}

/// The file's text with `mcpServers.institutionalcharts` set to `entry`, or removed (`None`).
/// The text must already have passed `parse` and `servers_of`.
fn rewrite(text: &str, entry: Option<&Value>) -> Result<String, String> {
    let top: Vec<(String, Box<RawValue>)> = if text.trim().is_empty() {
        Vec::new()
    } else {
        serde_json::from_str::<Members>(text)
            .map_err(|e| e.to_string())?
            .0
    };
    let mine = entry.map(|e| pretty_at(e, 2));
    // The servers object that counts is the last `mcpServers` (as JSON parsers read it).
    let last = top.iter().rposition(|(k, _)| k == "mcpServers");
    let servers_text = |raw: Option<&RawValue>| -> Result<String, String> {
        let mut servers: Vec<(String, String)> = match raw {
            Some(r) => serde_json::from_str::<Members>(r.get())
                .map_err(|e| e.to_string())?
                .0
                .into_iter()
                .map(|(k, v)| (k, v.get().to_string()))
                .collect(),
            None => Vec::new(),
        };
        let at = servers.iter().rposition(|(k, _)| k == SERVER_NAME);
        // Ours replaces the last entry of that name (the one read); every other one goes.
        let mut n = 0;
        servers.retain(|(k, _)| {
            let keep = k != SERVER_NAME || (mine.is_some() && Some(n) == at);
            n += 1;
            keep
        });
        if let Some(mine) = &mine {
            match servers.iter_mut().find(|(k, _)| k == SERVER_NAME) {
                Some(slot) => slot.1 = mine.clone(),
                None => servers.push((SERVER_NAME.into(), mine.clone())),
            }
        }
        Ok(render(&servers, 1))
    };
    let mut members: Vec<(String, String)> = Vec::with_capacity(top.len() + 1);
    for (i, (k, v)) in top.iter().enumerate() {
        if Some(i) == last {
            members.push((k.clone(), servers_text(Some(v))?));
        } else {
            members.push((k.clone(), v.get().to_string()));
        }
    }
    if last.is_none() && mine.is_some() {
        members.push(("mcpServers".into(), servers_text(None)?));
    }
    let mut out = render(&members, 0);
    out.push('\n');
    Ok(out)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopConfig {
    /// The configuration file (absent where the platform has no configuration directory).
    pub path: Option<String>,
    pub state: EntryState,
    /// Why the file is refused (`Invalid`), or why it could not be read.
    pub problem: Option<String>,
    /// The entry, as the user would paste it by hand.
    pub snippet: String,
}

#[cfg(test)]
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAdded {
    pub path: String,
    pub outcome: Outcome,
    /// The copy kept of the file as it was before InstitutionalCharts first changed it.
    pub backup: Option<String>,
}

/// `{"mcpServers": {"institutionalcharts": …}}`, for "do it yourself".
pub fn snippet(entry: &Value) -> String {
    serde_json::to_string_pretty(&json!({ "mcpServers": { SERVER_NAME: entry } }))
        .unwrap_or_default()
}

fn read(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("could not read {}: {e}", path.display())),
    }
}

/// Read-only: whether the file already has the entry.
pub fn status_at(path: Option<&Path>, entry: &Value) -> DesktopConfig {
    let snippet = snippet(entry);
    let Some(path) = path else {
        return DesktopConfig {
            path: None,
            state: EntryState::Invalid,
            problem: Some("this system has no configuration directory".into()),
            snippet,
        };
    };
    let (state, problem) = match read(path) {
        Ok(text) => check(text.as_deref(), entry),
        Err(e) => (EntryState::Invalid, Some(e)),
    };
    DesktopConfig {
        path: Some(path.display().to_string()),
        state,
        problem,
        snippet,
    }
}

/// Add the entry to the file at `path`: the folder and file are created when missing; an
/// existing file is backed up once (before the first change) and replaced atomically (a temp
/// file in the same folder, with the same permissions, renamed over it).
#[cfg(test)]
pub fn add_at(path: &Path, entry: &Value) -> Result<DesktopAdded, String> {
    let existing = read(path)?;
    let (text, outcome) = merge(existing.as_deref(), entry).map_err(|why| {
        format!(
            "{} was left unchanged because {why}. Fix it in Claude Desktop (Settings… → Developer → Edit Config), or add the entry by hand.",
            path.display()
        )
    })?;
    let dir = path
        .parent()
        .ok_or_else(|| format!("{} has no folder", path.display()))?;
    let mut backup = None;
    if outcome != Outcome::Unchanged {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("could not create {}: {e}", dir.display()))?;
        if existing.is_some() {
            backup = Some(back_up_once(path)?);
        }
        write_atomic(path, text.as_bytes())?;
    } else if dir.join(BACKUP_NAME).exists() {
        backup = Some(dir.join(BACKUP_NAME).display().to_string());
    }
    Ok(DesktopAdded {
        path: path.display().to_string(),
        outcome,
        backup,
    })
}

/// Keep a copy of the file as it is, unless one was kept before. Returns the copy's path.
fn back_up_once(path: &Path) -> Result<String, String> {
    let bak = path.with_file_name(BACKUP_NAME);
    if !bak.exists() {
        std::fs::copy(path, &bak)
            .map_err(|e| format!("could not back up {}: {e}", path.display()))?;
    }
    Ok(bak.display().to_string())
}

/// Take this app's entry out of the file at `path` (backed up once, replaced atomically).
/// Returns whether there was one.
pub fn remove_at(path: &Path) -> Result<bool, String> {
    let Some(existing) = read(path)? else {
        return Ok(false);
    };
    let Some(text) = remove(&existing).map_err(|why| {
        format!(
            "{} was left unchanged because {why}. Remove the \"{SERVER_NAME}\" entry in Claude Desktop (Settings… → Developer → Edit Config).",
            path.display()
        )
    })?
    else {
        return Ok(false);
    };
    back_up_once(path)?;
    write_atomic(path, text.as_bytes())?;
    Ok(true)
}

/// Whether Claude Desktop appears to be installed: its program where its installers put it, or
/// its configuration folder (it creates that folder on first launch).
pub fn installed_with(
    exists: impl Fn(&Path) -> bool,
    config_dir: Option<&Path>,
    home: Option<&Path>,
    local_app_data: Option<&Path>,
) -> bool {
    let folder = config_dir.is_some_and(|d| exists(&d.join("Claude")));
    let program = if cfg!(target_os = "macos") {
        exists(Path::new("/Applications/Claude.app"))
            || home.is_some_and(|h| exists(&h.join("Applications/Claude.app")))
    } else if cfg!(windows) {
        local_app_data.is_some_and(|d| exists(&d.join("AnthropicClaude")))
    } else {
        exists(Path::new("/usr/bin/claude-desktop"))
    };
    program || folder
}

/// Whether Claude Desktop is running: `Some` when that can be told. On Linux, a process whose
/// program is `claude-desktop` (the official package installs `/usr/lib/claude-desktop/`,
/// with `/usr/bin/claude-desktop`); elsewhere the system's process list, best effort.
pub fn running() -> Option<bool> {
    if cfg!(target_os = "linux") {
        return Some(running_in(Path::new("/proc")));
    }
    let (program, args, needle): (&str, &[&str], &str) = if cfg!(target_os = "macos") {
        ("/usr/bin/pgrep", &["-x", "Claude"], "")
    } else if cfg!(windows) {
        (
            "tasklist",
            &["/FI", "IMAGENAME eq claude.exe", "/NH"],
            "claude.exe",
        )
    } else {
        return None;
    };
    let out = hidden(&mut std::process::Command::new(program))
        .args(args)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).to_lowercase();
    Some(if needle.is_empty() {
        out.status.success()
    } else {
        text.contains(needle)
    })
}

/// Linux: look through a `/proc`-like folder for a `claude-desktop` program.
pub fn running_in(proc_dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(proc_dir) else {
        return false;
    };
    entries
        .filter_map(Result::ok)
        .filter(|e| {
            e.file_name()
                .to_str()
                .is_some_and(|n| n.bytes().all(|b| b.is_ascii_digit()))
        })
        .any(|e| {
            std::fs::read_link(e.path().join("exe")).is_ok_and(|exe| {
                exe.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("claude-desktop"))
                    || exe.components().any(|c| c.as_os_str() == "claude-desktop")
            })
        })
}

pub fn installed() -> bool {
    let local = local_app_data();
    installed_with(
        |p| p.exists(),
        dirs::config_dir().as_deref(),
        dirs::home_dir().as_deref(),
        local.as_deref(),
    ) || (cfg!(windows) && windows_package(present, local.as_deref()) != WindowsPackage::Absent)
}

fn local_app_data() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
}

/// Whether something is at `p`. Not `Path::exists`: that follows links, and Windows refuses to
/// follow an app execution alias, so it would call every alias missing.
fn present(p: &Path) -> bool {
    std::fs::symlink_metadata(p).is_ok()
}

/// Keep a console program from opening a window of its own on Windows (a windowed app that
/// starts one gets a black console window otherwise). Nothing to do elsewhere.
pub(super) fn hidden(cmd: &mut std::process::Command) -> &mut std::process::Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Claude Desktop's current Windows package (MSIX), as this user has it.
#[derive(Debug, PartialEq, Eq)]
pub enum WindowsPackage {
    /// Installed, with its launch command (the app execution alias its manifest declares).
    Command(PathBuf),
    /// Installed, but the alias is switched off in Windows' settings.
    NoCommand,
    Absent,
}

/// Look for the package. It lives in `WindowsApps`, which programs cannot list, and leaves
/// nothing where the earlier installer did; its alias and its data folder are per user.
pub fn windows_package(
    present: impl Fn(&Path) -> bool,
    local_app_data: Option<&Path>,
) -> WindowsPackage {
    let Some(local) = local_app_data else {
        return WindowsPackage::Absent;
    };
    let alias = local
        .join("Microsoft")
        .join("WindowsApps")
        .join("claude-desktop.exe");
    if present(&alias) {
        WindowsPackage::Command(alias)
    } else if present(&local.join("Packages").join("Claude_pzs8sxrjxfjjc")) {
        WindowsPackage::NoCommand
    } else {
        WindowsPackage::Absent
    }
}

/// Hand the extension to Claude Desktop's Windows package, which shows its Install dialog.
/// The package registers no `.mcpb` file type, so the system cannot open the file with it;
/// started with the file's path, Claude Desktop does what a double-click does on macOS.
/// `None`: open the file with the system (other systems, the earlier Windows installer).
pub fn open_extension(bundle: &Path) -> Option<Result<(), String>> {
    if !cfg!(windows) {
        return None;
    }
    match windows_package(present, local_app_data().as_deref()) {
        WindowsPackage::Command(alias) => {
            use std::process::{Command, Stdio};
            // Not waited for: when Claude Desktop is closed, this process is Claude Desktop.
            let started = Command::new(&alias)
                .arg(plain_path(bundle))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
            Some(started.map(|_| ()).map_err(|e| e.to_string()))
        }
        WindowsPackage::NoCommand => Some(Err(
            "Claude’s app execution alias is switched off in Windows’ settings".into(),
        )),
        WindowsPackage::Absent => None,
    }
}

/// `C:\…` for `\\?\C:\…`: the long form reads as a network path to other programs.
fn plain_path(p: &Path) -> PathBuf {
    match p.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => p.to_path_buf(),
    }
}

/// Replace the file at `link` atomically (a temp file in the same folder, with the same
/// permissions, renamed over it); a file behind a symlink is the one replaced.
pub(super) fn write_atomic(link: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    // A configuration kept elsewhere behind a symlink (a dotfiles folder) stays so: the file
    // behind the link is the one replaced.
    let target = match std::fs::symlink_metadata(link) {
        Ok(m) if m.file_type().is_symlink() => std::fs::canonicalize(link)
            .map_err(|e| format!("could not follow the link {}: {e}", link.display()))?,
        _ => link.to_path_buf(),
    };
    let path = target.as_path();
    let dir = path.parent().unwrap_or(Path::new("."));
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(FILE_NAME);
    let tmp = dir.join(format!(
        ".{name}.institutionalcharts-{}.tmp",
        std::process::id()
    ));
    let result = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        if let Ok(meta) = std::fs::metadata(path) {
            std::fs::set_permissions(&tmp, meta.permissions())?;
        }
        std::fs::rename(&tmp, path)
    })();
    result.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("could not write {}: {e}", path.display())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e() -> Value {
        entry("/usr/bin/institutionalcharts", None)
    }

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "ic-desktop-test-{name}-{}-{}",
            std::process::id(),
            crate::util::now_ms()
        ));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn the_file_is_in_claudes_folder_of_the_config_directory() {
        assert_eq!(
            config_path_in(Path::new("/home/u/.config")),
            PathBuf::from("/home/u/.config/Claude/claude_desktop_config.json")
        );
        assert!(config_path()
            .unwrap()
            .ends_with("Claude/claude_desktop_config.json"));
    }

    #[test]
    fn a_missing_or_blank_file_gets_just_the_entry() {
        let want = json!({ "mcpServers": { "institutionalcharts": { "command": "/usr/bin/institutionalcharts", "args": ["--mcp"] } } });
        let (text, outcome) = merge(None, &e()).unwrap();
        assert_eq!(outcome, Outcome::Created);
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), want);
        let (text, outcome) = merge(Some("  \n"), &e()).unwrap();
        assert_eq!(outcome, Outcome::Added);
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), want);
        assert_eq!(check(None, &e()).0, EntryState::NoFile);
    }

    #[test]
    fn other_servers_and_keys_are_kept_and_only_our_entry_replaced() {
        let before = r#"{
  "globalShortcut": "Ctrl+Space",
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/u"] },
    "institutionalcharts": { "command": "/old/path", "args": ["--mcp"] }
  },
  "preferences": { "x": [1, 2, {"y": null}] }
}"#;
        assert_eq!(check(Some(before), &e()).0, EntryState::Different);
        let (text, outcome) = merge(Some(before), &e()).unwrap();
        assert_eq!(outcome, Outcome::Replaced);
        let mut want: Value = serde_json::from_str(before).unwrap();
        want["mcpServers"]["institutionalcharts"] = e();
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), want);
        assert_eq!(check(Some(&text), &e()).0, EntryState::Current);
        // Order and the exact text of everything else are kept.
        assert!(text.starts_with("{\n  \"globalShortcut\": \"Ctrl+Space\",\n  \"mcpServers\": {\n    \"filesystem\": { \"command\": \"npx\""), "{text}");
        assert!(
            text.contains("\"preferences\": { \"x\": [1, 2, {\"y\": null}] }"),
            "{text}"
        );
        let (t2, _) = merge(Some(r#"{"z":1,"a":2}"#), &e()).unwrap();
        assert!(
            t2.find("\"z\"").unwrap() < t2.find("\"a\"").unwrap(),
            "{t2}"
        );
        // A duplicated entry of ours is folded into one.
        let (t3, _) = merge(Some(r#"{"mcpServers":{"institutionalcharts":{"command":"x"},"b":{},"institutionalcharts":{"command":"y"}}}"#), &e()).unwrap();
        assert_eq!(t3.matches("\"institutionalcharts\"").count(), 1, "{t3}");
        assert!(
            t3.find("\"b\"").unwrap() < t3.find("\"institutionalcharts\"").unwrap(),
            "{t3}"
        );
        // Again: nothing to change.
        assert_eq!(merge(Some(&text), &e()).unwrap().1, Outcome::Unchanged);
        // A file without our entry: added beside the others.
        let (text, outcome) = merge(Some(r#"{"mcpServers":{"a":{"command":"a"}}}"#), &e()).unwrap();
        assert_eq!(outcome, Outcome::Added);
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["mcpServers"]["a"], json!({"command": "a"}));
        assert_eq!(v["mcpServers"]["institutionalcharts"], e());
        // No mcpServers key yet.
        let (text, _) = merge(Some(r#"{"theme":"dark"}"#), &e()).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["theme"], "dark");
        assert_eq!(v["mcpServers"]["institutionalcharts"], e());
    }

    #[test]
    fn removing_takes_out_only_our_entry() {
        let before = r#"{
  "preferences": { "menuBarEnabled": false },
  "mcpServers": {
    "filesystem": { "command": "npx" },
    "institutionalcharts": { "command": "/x", "args": ["--mcp"] }
  }
}"#;
        let after = remove(before).unwrap().unwrap();
        let v: Value = serde_json::from_str(&after).unwrap();
        assert_eq!(
            v,
            json!({ "preferences": { "menuBarEnabled": false }, "mcpServers": { "filesystem": { "command": "npx" } } })
        );
        assert!(
            after.contains("\"preferences\": { \"menuBarEnabled\": false }"),
            "{after}"
        );
        assert_eq!(remove(&after).unwrap(), None, "nothing left to remove");
        assert_eq!(remove(r#"{"a":1}"#).unwrap(), None);
        assert!(remove("{bad").is_err());
        assert!(remove(r#"{"mcpServers":[]}"#).is_err());
        // Duplicates of ours all go.
        let t =
            remove(r#"{"mcpServers":{"institutionalcharts":{},"b":{},"institutionalcharts":{}}}"#)
                .unwrap()
                .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&t).unwrap(),
            json!({"mcpServers": {"b": {}}})
        );
    }

    #[test]
    fn removing_from_a_file_backs_it_up_and_leaves_refused_files_untouched() {
        let dir = scratch("remove");
        let path = dir.join("Claude").join(FILE_NAME);
        assert!(!remove_at(&path).unwrap(), "no file: nothing to remove");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let original =
            r#"{"preferences":{"a":1},"mcpServers":{"institutionalcharts":{"command":"/x"}}}"#;
        std::fs::write(&path, original).unwrap();
        assert!(remove_at(&path).unwrap());
        assert_eq!(
            std::fs::read_to_string(dir.join("Claude").join(BACKUP_NAME)).unwrap(),
            original
        );
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v, json!({"preferences": {"a": 1}, "mcpServers": {}}));
        assert!(!remove_at(&path).unwrap());
        std::fs::write(&path, "{oops").unwrap();
        assert!(remove_at(&path).unwrap_err().contains("left unchanged"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{oops");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_running_claude_desktop_is_seen_in_proc() {
        let dir = scratch("proc");
        let proc_entry = |pid: &str, exe: &str| {
            std::fs::create_dir_all(dir.join(pid)).unwrap();
            std::os::unix::fs::symlink(exe, dir.join(pid).join("exe")).unwrap();
        };
        proc_entry("100", "/usr/bin/bash");
        proc_entry("self", "/usr/lib/claude-desktop/claude-desktop");
        assert!(!running_in(&dir), "only numbered entries are processes");
        proc_entry("200", "/usr/lib/claude-desktop/claude-desktop");
        assert!(running_in(&dir));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!running_in(&dir), "no folder: not running");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_configuration_stays_a_link_and_its_target_is_changed() {
        let dir = scratch("link");
        let real = dir.join("dotfiles").join("claude.json");
        std::fs::create_dir_all(real.parent().unwrap()).unwrap();
        std::fs::write(&real, r#"{"preferences":{"a":1}}"#).unwrap();
        let path = dir.join("Claude").join(FILE_NAME);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&real, &path).unwrap();
        assert_eq!(add_at(&path, &e()).unwrap().outcome, Outcome::Added);
        assert!(std::fs::symlink_metadata(&path)
            .unwrap()
            .file_type()
            .is_symlink());
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&real).unwrap()).unwrap();
        assert_eq!(v["preferences"]["a"], 1);
        assert_eq!(v["mcpServers"]["institutionalcharts"], e());
        assert!(remove_at(&path).unwrap());
        assert!(std::fs::symlink_metadata(&path)
            .unwrap()
            .file_type()
            .is_symlink());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn installed_is_told_by_the_program_or_the_config_folder() {
        let cfg = Path::new("/home/u/.config");
        let none = |_: &Path| false;
        assert!(!installed_with(
            none,
            Some(cfg),
            Some(Path::new("/home/u")),
            None
        ));
        assert!(installed_with(
            |p: &Path| p == Path::new("/home/u/.config/Claude"),
            Some(cfg),
            None,
            None
        ));
        #[cfg(all(unix, not(target_os = "macos")))]
        assert!(installed_with(
            |p: &Path| p == Path::new("/usr/bin/claude-desktop"),
            None,
            None,
            None
        ));
        #[cfg(target_os = "macos")]
        assert!(installed_with(
            |p: &Path| p == Path::new("/Applications/Claude.app"),
            None,
            None,
            None
        ));
    }

    #[test]
    fn the_windows_package_is_told_by_its_alias_then_its_data_folder() {
        let local = Path::new("local");
        let alias = local
            .join("Microsoft")
            .join("WindowsApps")
            .join("claude-desktop.exe");
        let data = local.join("Packages").join("Claude_pzs8sxrjxfjjc");
        assert_eq!(
            windows_package(|_| true, Some(local)),
            WindowsPackage::Command(alias)
        );
        assert_eq!(
            windows_package(|p| p == data, Some(local)),
            WindowsPackage::NoCommand
        );
        assert_eq!(
            windows_package(|_| false, Some(local)),
            WindowsPackage::Absent
        );
        assert_eq!(windows_package(|_| true, None), WindowsPackage::Absent);
    }

    #[test]
    fn long_drive_paths_are_made_plain() {
        assert_eq!(
            plain_path(Path::new(r"\\?\C:\Apps\x.mcpb")),
            Path::new(r"C:\Apps\x.mcpb")
        );
        for same in [r"C:\Apps\x.mcpb", r"\\?\UNC\server\x.mcpb", "/opt/x.mcpb"] {
            assert_eq!(plain_path(Path::new(same)), Path::new(same));
        }
    }

    #[test]
    fn invalid_files_are_refused() {
        for bad in [
            "{not json",
            "[1,2]",
            "\"text\"",
            r#"{"mcpServers": []}"#,
            r#"{"mcpServers": "x"}"#,
        ] {
            assert!(merge(Some(bad), &e()).is_err(), "{bad}");
            assert_eq!(check(Some(bad), &e()).0, EntryState::Invalid, "{bad}");
        }
        assert!(merge(Some(r#"{"mcpServers": 1}"#), &e())
            .unwrap_err()
            .contains("mcpServers"));
    }

    #[test]
    fn unicode_and_spaces_survive_and_the_debug_directory_is_carried() {
        let env = (
            "INSTITUTIONALCHARTS_DATA_DIR".to_string(),
            "/tmp/données x".to_string(),
        );
        let en = entry("/home/zoë/My Apps/InstitutionalCharts.AppImage", Some(&env));
        let (text, _) = merge(Some(r#"{"note":"日本語 ✓","mcpServers":{}}"#), &en).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["note"], "日本語 ✓");
        assert_eq!(
            v["mcpServers"]["institutionalcharts"],
            json!({ "command": "/home/zoë/My Apps/InstitutionalCharts.AppImage", "args": ["--mcp"], "env": { "INSTITUTIONALCHARTS_DATA_DIR": "/tmp/données x" } })
        );
        assert!(snippet(&en).contains("\"mcpServers\""));
    }

    #[test]
    fn adding_creates_backs_up_once_and_refuses_without_touching() {
        let dir = scratch("add");
        let path = dir.join("Claude").join(FILE_NAME);
        // Folder and file created.
        let r = add_at(&path, &e()).unwrap();
        assert_eq!(r.outcome, Outcome::Created);
        assert!(r.backup.is_none());
        assert_eq!(status_at(Some(&path), &e()).state, EntryState::Current);
        assert_eq!(add_at(&path, &e()).unwrap().outcome, Outcome::Unchanged);
        // An existing file: backed up once, before the first change, permissions kept.
        let original = r#"{"mcpServers":{"other":{"command":"o"}}}"#;
        std::fs::write(&path, original).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
        }
        let r = add_at(&path, &e()).unwrap();
        assert_eq!(r.outcome, Outcome::Added);
        let bak = dir.join("Claude").join(BACKUP_NAME);
        assert_eq!(std::fs::read_to_string(&bak).unwrap(), original);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o640
            );
        }
        let other = entry("/elsewhere", None);
        assert_eq!(add_at(&path, &other).unwrap().outcome, Outcome::Replaced);
        assert_eq!(
            std::fs::read_to_string(&bak).unwrap(),
            original,
            "the backup is the first one"
        );
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["mcpServers"]["other"], json!({"command": "o"}));
        // Not JSON: refused, file untouched, no temp file left.
        std::fs::write(&path, "{oops").unwrap();
        let err = add_at(&path, &e()).unwrap_err();
        assert!(err.contains("left unchanged"), "{err}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{oops");
        assert_eq!(status_at(Some(&path), &e()).state, EntryState::Invalid);
        let left: Vec<_> = std::fs::read_dir(dir.join("Claude"))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        assert!(!left.iter().any(|n| n.ends_with(".tmp")), "{left:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
