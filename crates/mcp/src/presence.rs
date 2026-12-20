//! Presence: the app sees an AI client only once that client has really connected.
//!
//! `institutionalcharts --mcp` calls [`spawn_presence`] once the MCP handshake with its client
//! is done. That opens one extra connection to the app's AI socket, sends one hello line
//!
//! ```json
//! {"op":"hello","client":{"name":"claude-code","version":"2.1.0","title":null},"pid":1234}
//! ```
//!
//! and keeps it open for as long as the stdio server lives. The app lists the client while
//! that connection stays open, and remembers it as the last client seen when it closes (the
//! client quit, or AI access was switched off). Nothing is ever shown as connected from
//! configuration alone.
//!
//! When the app is not running, or AI access is off, the server quietly tries again every few
//! seconds while it lives; tool calls are unaffected either way (they use their own
//! connection per call, see `endpoint.rs`).

use serde::{Deserialize, Serialize};

/// The `op` of a presence line.
pub const HELLO_OP: &str = "hello";
/// How many clients are listed at once; a hello beyond it is refused.
pub const MAX_CLIENTS: usize = 16;
/// A client's self-reported name is shown in the panel: kept short.
pub const NAME_MAX_CHARS: usize = 64;
/// A client's self-reported version, likewise.
pub const VERSION_MAX_CHARS: usize = 32;
/// How long the MCP side waits between attempts to reach the app (not running, access off).
pub const RETRY: std::time::Duration = std::time::Duration::from_secs(3);
/// The longest wait after the app refused the client (its list full).
pub const RETRY_MAX: std::time::Duration = std::time::Duration::from_secs(60);
/// What the app writes before closing a presence connection it refuses: the only thing it
/// ever writes on one.
pub const REFUSED_LINE: &str =
    "{\"status\":\"error\",\"message\":\"too many AI clients connected\"}\n";

/// The wait before the next attempt: the plain retry when the app was unreachable or closed
/// the connection (quit, access off), doubling up to [`RETRY_MAX`] while it keeps refusing.
pub fn next_retry(refused: bool, last: std::time::Duration) -> std::time::Duration {
    if refused {
        (last * 2).clamp(RETRY, RETRY_MAX)
    } else {
        RETRY
    }
}

/// The client as it introduced itself in the MCP `initialize` request (`clientInfo`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HelloClient {
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub title: Option<String>,
}

/// The one line a presence connection sends.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Hello {
    pub op: String,
    pub client: HelloClient,
    /// The MCP server's own process id (the app prefers the kernel's word, SO_PEERCRED).
    #[serde(default)]
    pub pid: Option<u32>,
}

/// A presence hello, or `None` when the line is anything else (a tool call).
pub fn parse_hello(line: &str) -> Option<Hello> {
    let hello: Hello = serde_json::from_str(line).ok()?;
    (hello.op == HELLO_OP).then_some(hello)
}

/// Announce the MCP client to the app and stay listed while this server lives. Call it once
/// the MCP handshake is done, with the client's `clientInfo`; later calls do nothing, so it is
/// safe to call from more than one hook. Must run inside the Tokio runtime (without one it
/// does nothing).
pub fn spawn_presence(name: String, version: String, title: Option<String>) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static STARTED: AtomicBool = AtomicBool::new(false);
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let hello = Hello {
        op: HELLO_OP.into(),
        client: HelloClient {
            name,
            version,
            title,
        },
        pid: Some(std::process::id()),
    };
    runtime.spawn(stay_present(hello));
}

/// Connect, say hello, hold the connection until the app closes it; again, while we live.
async fn stay_present(hello: Hello) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let Some(dir) = crate::endpoint::data_dir() else {
        return;
    };
    let socket = crate::endpoint::socket_path(&dir);
    let Ok(mut line) = serde_json::to_string(&hello) else {
        return;
    };
    line.push('\n');
    let mut wait = RETRY;
    loop {
        let mut refused = false;
        if let Ok(mut stream) = crate::transport::connect(&socket).await {
            if stream.write_all(line.as_bytes()).await.is_ok() {
                // A read returns only when the app closes the connection (quit, access off),
                // or with the refusal it writes when its client list is full.
                let mut byte = [0u8; 1];
                refused = matches!(stream.read(&mut byte).await, Ok(n) if n > 0);
            }
        }
        wait = next_retry(refused, wait);
        tokio::time::sleep(wait).await;
    }
}
