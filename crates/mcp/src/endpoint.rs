//! Where the running app accepts AI requests, and the one-line JSON exchange on it.
//!
//! The app listens on a Unix domain socket in its own data directory (on Windows, a named
//! pipe named after it: `transport.rs`), only while the user has switched AI access on. the MCP server (`server.rs`), started by an AI
//! client, connects to it once per tool call: one request line, one response line.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// The bundle identifier (`tauri.conf.json`). Tauri's `app_data_dir` on Linux is the
/// platform data directory joined with it; the stdio entry runs without Tauri and finds the
/// same directory from this.
pub const IDENTIFIER: &str = "io.github.institutionalcharts";

const SOCKET_NAME: &str = "ai.sock";

/// The largest request or response line accepted (a candle answer is well below it).
pub const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;

/// Debug builds only: a data directory of their own (`INSTITUTIONALCHARTS_DATA_DIR=<dir>`), so
/// tests never touch the user's data.
pub fn data_dir_override() -> Option<PathBuf> {
    if cfg!(debug_assertions) {
        std::env::var_os("INSTITUTIONALCHARTS_DATA_DIR")
            .filter(|v| !v.is_empty())
            .map(Into::into)
    } else {
        None
    }
}

/// The data directory the app uses: the debug override, else the platform one.
pub fn data_dir() -> Option<PathBuf> {
    data_dir_override().or_else(|| dirs::data_dir().map(|d| d.join(IDENTIFIER)))
}

pub fn socket_path(data_dir: &Path) -> PathBuf {
    data_dir.join(SOCKET_NAME)
}

/// One tool call, as the stdio entry forwards it.
#[derive(Debug, Serialize, Deserialize)]
pub struct Request {
    pub tool: String,
    #[serde(default)]
    pub args: Value,
    /// The AI client's name as it introduced itself ("claude-code", "codex-mcp-client"…).
    #[serde(default)]
    pub client: Option<String>,
}

/// The app's answer to one tool call.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Response {
    Ok {
        result: Value,
    },
    Error {
        message: String,
        /// Whatever helps the assistant correct itself (the chart's current market, the
        /// nearest valid prices).
        #[serde(default, skip_serializing_if = "Value::is_null")]
        details: Value,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifier_matches_the_bundle_identifier() {
        let conf: Value =
            serde_json::from_str(include_str!("../../../src-tauri/tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"].as_str(), Some(IDENTIFIER));
    }

    #[test]
    fn responses_round_trip() {
        let ok = serde_json::to_string(&Response::Ok {
            result: serde_json::json!({"a": 1}),
        })
        .unwrap();
        assert_eq!(ok, r#"{"status":"ok","result":{"a":1}}"#);
        let err: Response = serde_json::from_str(r#"{"status":"error","message":"no"}"#).unwrap();
        assert!(matches!(err, Response::Error { ref message, .. } if message == "no"));
    }
}
