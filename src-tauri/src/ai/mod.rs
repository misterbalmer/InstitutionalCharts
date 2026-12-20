//! AI assistants (MCP): optional, off until the user switches it on.
//!
//! * `endpoint` — where the app listens and the request/response lines on it;
//! * `service`  — the app side: listener, bridge to the charts, activity;
//! * `assistants` — the assistants Connect AI sets up: status, connect, disconnect;
//! * `claude_code` — Claude Code, through its own `claude mcp add/remove`;
//! * `desktop`  — Claude Desktop, through its configuration file;
//! * `chatgpt`  — the ChatGPT desktop app, through its `~/.codex/config.toml`;
//! * `presence` — which AI clients are connected now (a held connection per client);
//! * `tools`    — the seven tools, carried out by the app;
//! * `mcp`      — `institutionalcharts --mcp`, the stdio MCP server AI clients start.
//!
//! The app and the MCP process talk over a Unix domain socket on Linux and macOS and a named
//! pipe on Windows (`institutionalcharts_mcp::transport`). The web chat apps' relay and the
//! HTTP proof of concept (Gemini, Grok: postponed) are built on Unix only.
#![cfg_attr(not(unix), allow(dead_code, unused_imports))]

/// What the postponed web chat routes say on Windows.
#[cfg(not(unix))]
pub const UNSUPPORTED: &str =
    "the address for web chat apps is not available on this operating system";

pub mod assistants;
pub mod chatgpt;
pub mod claude_code;
pub mod desktop;
pub mod endpoint;
#[cfg(unix)]
pub mod http;
pub mod mcp;
pub mod presence;
#[cfg(unix)]
pub mod relay;
pub mod service;
pub mod tools;
