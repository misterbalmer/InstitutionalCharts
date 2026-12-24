//! The assistants the Connect AI dialog sets up itself: where each stands, connect, disconnect.
//! (Claude Code through its own `claude mcp` command; Claude Desktop through its Desktop
//! Extension, which Connect AI opens for Claude Desktop to install. `desktop.rs` still reads
//! Claude Desktop's configuration file, to take out the entry earlier versions wrote there.
//! ChatGPT's desktop app through its MCP configuration, `~/.codex/config.toml`.)

use super::{chatgpt, claude_code, desktop};
use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeStatus {
    /// `claude` was found.
    pub installed: bool,
    pub claude: Option<String>,
    pub listed: claude_code::Listed,
    /// The command a person would type, for the copy fallback.
    pub command: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStatus {
    pub installed: bool,
    /// Whether it is running now (`None`: cannot be told here).
    pub running: Option<bool>,
    pub config: desktop::DesktopConfig,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatgptStatus {
    pub installed: bool,
    /// Whether it is running now (`None`: cannot be told here).
    pub running: Option<bool>,
    pub listed: chatgpt::Listed,
    pub path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Assistants {
    pub claude_code: CodeStatus,
    pub claude_desktop: DesktopStatus,
    pub chatgpt: ChatgptStatus,
}

type Env = Option<(String, String)>;

/// Claude Desktop's InstitutionalCharts extension, as the app ships it (a resource).
pub const DESKTOP_EXTENSION: &str = "institutionalcharts.mcpb";

/// Hand the extension to Claude Desktop where the system cannot (`None`: let the system open it).
pub fn open_desktop_extension(bundle: &std::path::Path) -> Option<Result<(), String>> {
    desktop::open_extension(bundle)
}

/// Take out the entry earlier versions wrote into Claude Desktop's configuration file (the
/// extension replaces it). Whether there was one.
pub fn remove_desktop_config_entry() -> bool {
    desktop::config_path()
        .map(|p| desktop::remove_at(&p).unwrap_or(false))
        .unwrap_or(false)
}

fn code_listed(command: &str, env: &Env) -> claude_code::Listed {
    let text = claude_code::read_claude_json(claude_code::claude_json_path().as_deref());
    claude_code::listed(text.as_deref(), command, env.as_ref())
}

/// Read-only: where each assistant stands.
pub fn status(command: &str, env: &Env) -> Assistants {
    let claude = claude_code::find();
    let entry = desktop::entry(command, env.as_ref());
    Assistants {
        claude_code: CodeStatus {
            installed: claude.is_some(),
            claude: claude.map(|p| p.display().to_string()),
            listed: code_listed(command, env),
            command: claude_code::display(&claude_code::add_args(command, env.as_ref())),
        },
        claude_desktop: DesktopStatus {
            installed: desktop::installed(),
            running: desktop::running(),
            config: desktop::status_at(desktop::config_path().as_deref(), &entry),
        },
        chatgpt: {
            let path = chatgpt::config_path();
            ChatgptStatus {
                installed: chatgpt::installed(),
                running: chatgpt::running(),
                listed: chatgpt::listed_at(path.as_deref(), command, env.as_ref()),
                path: path.map(|p| p.display().to_string()),
            }
        },
    }
}

/// Set the assistant up; the answer says what was done, in words.
pub fn connect(which: &str, command: &str, env: &Env) -> Result<String, String> {
    match which {
        "claudeCode" => {
            let claude =
                claude_code::find().ok_or("Claude Code isn’t installed (see code.claude.com).")?;
            let done = claude_code::connect(
                &claude_code::System,
                &claude,
                code_listed(command, env),
                command,
                env.as_ref(),
            )?;
            Ok(match done {
                claude_code::Connected::Added => "Added InstitutionalCharts to Claude Code.",
                claude_code::Connected::Replaced => "Updated InstitutionalCharts in Claude Code (it pointed to another copy of the app).",
                claude_code::Connected::AlreadyAdded => "InstitutionalCharts was already added to Claude Code.",
            }
            .into())
        }
        "claudeDesktop" => {
            Err("Claude Desktop is connected through its extension (Connect AI opens it).".into())
        }
        "chatgpt" => {
            let path = chatgpt::config_path().ok_or("this system has no home folder")?;
            // The restart OpenAI's steps require is the page's next step.
            Ok(match chatgpt::add_at(&path, command, env.as_ref())? {
                chatgpt::Outcome::Added => "Added InstitutionalCharts to ChatGPT.",
                chatgpt::Outcome::Replaced => {
                    "Updated InstitutionalCharts in ChatGPT (it pointed to another copy of the app)."
                }
                chatgpt::Outcome::AlreadyAdded => "InstitutionalCharts was already added to ChatGPT.",
            }
            .into())
        }
        other => Err(format!("unknown assistant {other}")),
    }
}

/// Take this app out of the assistant's configuration.
pub fn disconnect(which: &str, command: &str, env: &Env) -> Result<String, String> {
    match which {
        "claudeCode" => {
            let claude =
                claude_code::find().ok_or("Claude Code isn’t installed (see code.claude.com).")?;
            Ok(
                if claude_code::disconnect(
                    &claude_code::System,
                    &claude,
                    code_listed(command, env),
                )? {
                    "Removed InstitutionalCharts from Claude Code."
                } else {
                    "InstitutionalCharts was not added to Claude Code."
                }
                .into(),
            )
        }
        "chatgpt" => {
            let path = chatgpt::config_path().ok_or("this system has no home folder")?;
            Ok(if chatgpt::remove_at(&path)? {
                "Removed InstitutionalCharts from ChatGPT. If ChatGPT is open, restart it to drop the tools."
            } else {
                "InstitutionalCharts was not added to ChatGPT."
            }
            .into())
        }
        "claudeDesktop" => {
            let path =
                desktop::config_path().ok_or("this system has no configuration directory")?;
            let earlier = desktop::remove_at(&path)?;
            Ok(format!(
                "Disconnected: InstitutionalCharts no longer answers Claude Desktop. Connect turns it back on.{}",
                if earlier {
                    " The entry an earlier version added to Claude Desktop’s configuration file was removed: quit Claude Desktop completely and reopen it."
                } else {
                    ""
                }
            ))
        }
        other => Err(format!("unknown assistant {other}")),
    }
}
