//! The app side of AI access: the local listener (a Unix socket, or a named pipe on Windows:
//! `transport.rs`; only while the user has it switched on),
//! the request/reply bridge to the charts in the window, and the activity the App panel shows.

use super::endpoint::{socket_path, Request, Response, MAX_LINE_BYTES};
use super::presence::{self, Clients, LastSeen, LiveClient};
use super::tools;
use crate::commands::AppState;
use crate::util::now_ms;
use institutionalcharts_mcp::transport::{self, Listener, ServerStream};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// The kv key of the user's choice (absent = off).
pub const SETTING_KEY: &str = "settings.aiAccess";
/// The kv key of "a chat app is connected through the relay" (absent = off).
pub const RELAY_SETTING_KEY: &str = "settings.aiRelay";
/// The kv key of "the user disconnected Claude Desktop" (absent = connected). Claude Desktop
/// keeps its extension itself, so Disconnect is carried out here: its calls are refused.
pub const DESKTOP_OFF_SETTING_KEY: &str = "settings.aiClaudeDesktopOff";

/// Whether a client is Claude Desktop: its chat (`claude-ai`) or its local agent mode, which
/// runs the same extension (`local-agent-mode-<extension name>`).
pub fn is_claude_desktop(client: &str) -> bool {
    client == "claude-ai" || client.starts_with("local-agent-mode-")
}

/// What Claude Desktop is told while it is disconnected.
const DESKTOP_OFF_MESSAGE: &str = "Claude Desktop is disconnected from InstitutionalCharts. To use it again, open InstitutionalCharts → Connect AI → Claude Desktop → Connect.";
/// How long the window may take to carry out one chart request.
const BRIDGE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long one connection may take to send its request line.
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const ACTIVITY_KEPT: usize = 50;
/// How long writing one answer back may take.
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// A client's self-reported name is shown in the panel and a toast: kept short.
const CLIENT_NAME_MAX_CHARS: usize = presence::NAME_MAX_CHARS;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub at: i64,
    pub client: String,
    pub tool: String,
    pub ok: bool,
    pub summary: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStatus {
    /// Whether this operating system can offer AI access at all.
    pub supported: bool,
    pub enabled: bool,
    pub listening: bool,
    pub socket: String,
    /// The command an AI client runs to connect (this executable with `--mcp`).
    pub command: String,
    /// Debug runs with their own data directory: the environment the command needs.
    pub env: Option<(String, String)>,
    pub error: Option<String>,
    pub activity: Vec<Activity>,
    /// AI clients connected now (each holds a presence connection; see `presence.rs`).
    pub clients: Vec<LiveClient>,
    /// The last client that was connected, after it left.
    pub last_seen: Option<LastSeen>,
    /// Each client's own last connection, newest first (see `presence::Clients::seen`).
    pub seen: Vec<LastSeen>,
    /// The revision of `clients` and `last_seen` (as in `ai:clients`).
    pub clients_rev: u64,
    /// The address web chat apps (Gemini, Grok) use (`relay.rs`), in a build that has a relay.
    pub relay: RelayStatus,
    /// The user disconnected Claude Desktop: its calls are refused until Connect.
    pub claude_desktop_off: bool,
}

/// Where the chat apps' address stands (see `relay.rs`).
#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RelayStatus {
    /// This build has a relay: chat apps can be connected.
    pub available: bool,
    /// The user connected a chat app (on until Disconnect).
    pub on: bool,
    /// "off" | "connecting" | "connected" | "refused"
    pub state: String,
    /// The address to give the chat app, once made.
    pub address: Option<String>,
    pub problem: Option<String>,
}

pub struct AiService {
    app: AppHandle,
    socket: PathBuf,
    /// One switch at a time: start, stop and the saved choice change together, so a quick
    /// on-off can never leave a listener running behind an "off".
    lifecycle: Mutex<()>,
    listening: Mutex<Option<CancellationToken>>,
    error: Mutex<Option<String>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    next: AtomicU64,
    activity: Mutex<VecDeque<Activity>>,
    presence: presence::Live,
    data_dir: PathBuf,
    /// The user's choice: keep the relay connection while AI access is on.
    relay_on: AtomicBool,
    relay: Mutex<Option<CancellationToken>>,
    /// The connection's state and its latest problem.
    relay_state: Arc<Mutex<(String, Option<String>)>>,
    /// Claude Desktop disconnected by the user (see `DESKTOP_OFF_SETTING_KEY`).
    desktop_off: AtomicBool,
    /// Cancelled on Disconnect: ends Claude Desktop's held presence connections.
    desktop_cut: Mutex<CancellationToken>,
}

impl AiService {
    pub fn new(app: AppHandle, data_dir: &std::path::Path) -> AiService {
        AiService {
            app,
            socket: socket_path(data_dir),
            lifecycle: Mutex::new(()),
            listening: Mutex::new(None),
            error: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            activity: Mutex::new(VecDeque::new()),
            presence: presence::Live::default(),
            data_dir: data_dir.to_path_buf(),
            relay_on: AtomicBool::new(false),
            relay: Mutex::new(None),
            relay_state: Arc::new(Mutex::new(("off".into(), None))),
            desktop_off: AtomicBool::new(false),
            desktop_cut: Mutex::new(CancellationToken::new()),
        }
    }

    /// The saved choice, read once at start.
    pub fn init_desktop_off(&self, off: bool) {
        self.desktop_off.store(off, Ordering::SeqCst);
    }

    /// Disconnect (`off`) or reconnect Claude Desktop: save the choice (`save`), then refuse or
    /// accept its calls; disconnecting also ends its connections now.
    pub fn set_desktop_off(
        &self,
        off: bool,
        save: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        save()?;
        self.desktop_off.store(off, Ordering::SeqCst);
        if off {
            let cut = std::mem::take(&mut *self.desktop_cut.lock().unwrap());
            cut.cancel();
        }
        Ok(())
    }

    /// What an AI client runs: this executable (with `--mcp`) and, in debug runs with their own
    /// data directory, the environment variable it needs.
    pub fn client(&self) -> (String, Option<(String, String)>) {
        let command = client_command(std::env::var_os("APPIMAGE"), std::env::current_exe().ok());
        let env = crate::util::data_dir_override().map(|d| {
            (
                "INSTITUTIONALCHARTS_DATA_DIR".into(),
                d.display().to_string(),
            )
        });
        (command, env)
    }

    pub fn status(&self, enabled: bool) -> AiStatus {
        let (command, env) = self.client();
        let present = self.presence.snapshot();
        AiStatus {
            supported: true,
            enabled,
            listening: self.listening.lock().unwrap().is_some(),
            socket: self.socket.display().to_string(),
            command,
            env,
            error: self.error.lock().unwrap().clone(),
            activity: self.activity.lock().unwrap().iter().cloned().collect(),
            clients: present.clients,
            last_seen: present.last_seen,
            seen: present.seen,
            clients_rev: present.rev,
            relay: self.relay_status(),
            claude_desktop_off: self.desktop_off.load(Ordering::SeqCst),
        }
    }

    /// Where the chat apps' address stands.
    pub fn relay_status(&self) -> RelayStatus {
        #[cfg(unix)]
        let (base, path) = (
            super::relay::relay_base(),
            super::relay::identity_path(&self.data_dir),
        );
        #[cfg(not(unix))]
        let base: Option<String> = None;
        let on = self.relay_on.load(Ordering::SeqCst);
        let (state, problem) = self.relay_state.lock().unwrap().clone();
        #[cfg(unix)]
        let address = base.as_deref().and_then(|b| {
            std::fs::read_to_string(&path)
                .ok()
                .and_then(|t| serde_json::from_str::<super::relay::Identity>(&t).ok())
                .map(|id| id.mcp_url(b))
        });
        #[cfg(not(unix))]
        let address = None;
        RelayStatus {
            available: base.is_some(),
            on,
            state: if self.relay.lock().unwrap().is_some() {
                state
            } else {
                "off".into()
            },
            address: if on { address } else { None },
            problem,
        }
    }

    /// The saved choice, read once at start (before `start`).
    pub fn init_relay(&self, on: bool) {
        self.relay_on.store(on, Ordering::SeqCst);
    }

    /// Save the choice (`save`) and connect to the relay or leave it, as one step. On: the
    /// address is made the first time (and kept); the connection runs while AI access is on.
    pub fn set_relay(
        self: &Arc<Self>,
        on: bool,
        save: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let _one = self.lifecycle.lock().unwrap();
        if on {
            #[cfg(unix)]
            {
                if super::relay::relay_base().is_none() {
                    return Err(
                        "this build of InstitutionalCharts has no address service for chat apps"
                            .into(),
                    );
                }
                super::relay::load_or_create(&super::relay::identity_path(&self.data_dir))?;
            }
            #[cfg(not(unix))]
            return Err(super::UNSUPPORTED.to_string());
        }
        save()?;
        self.relay_on.store(on, Ordering::SeqCst);
        if on {
            if self.listening.lock().unwrap().is_some() {
                self.start_relay_locked();
            }
        } else {
            self.stop_relay_locked();
        }
        Ok(())
    }

    /// A new address: the old one stops working (chat apps that had it must be given the new one).
    #[cfg(unix)]
    pub fn renew_relay(self: &Arc<Self>) -> Result<(), String> {
        let _one = self.lifecycle.lock().unwrap();
        super::relay::renew(&super::relay::identity_path(&self.data_dir))?;
        if self.relay.lock().unwrap().is_some() {
            self.stop_relay_locked();
            self.start_relay_locked();
        }
        Ok(())
    }

    #[cfg(unix)]
    fn start_relay_locked(self: &Arc<Self>) {
        if !self.relay_on.load(Ordering::SeqCst) || self.relay.lock().unwrap().is_some() {
            return;
        }
        let Some(base) = super::relay::relay_base() else {
            return;
        };
        let id = match super::relay::load_or_create(&super::relay::identity_path(&self.data_dir)) {
            Ok(id) => id,
            Err(e) => {
                *self.relay_state.lock().unwrap() = ("off".into(), Some(e));
                return;
            }
        };
        let token = CancellationToken::new();
        *self.relay.lock().unwrap() = Some(token.clone());
        *self.relay_state.lock().unwrap() = ("connecting".into(), None);
        // Each chat app is listed as connected while this connection runs.
        let weak = Arc::downgrade(self);
        let off = token.clone();
        let announce: super::relay::Announce = Arc::new(move |hello| {
            let Some(this) = weak.upgrade() else { return };
            let off = off.clone();
            tauri::async_runtime::spawn(async move {
                // An in-memory pipe stands for the presence connection: held until `off`.
                let (pipe, _other_end) = tokio::io::duplex(64);
                let (r, w) = tokio::io::split(pipe);
                this.presence
                    .hold(&hello, None, r, w, off, |c| this.clients_changed(c))
                    .await;
            });
        });
        let weak = Arc::downgrade(self);
        let state = self.relay_state.clone();
        let report = move |s: &'static str, problem: Option<String>| {
            let changed = {
                let mut st = state.lock().unwrap();
                let changed = st.0 != s || st.1 != problem;
                *st = (s.into(), problem);
                changed
            };
            if changed {
                if let Some(this) = weak.upgrade() {
                    let _ = this
                        .app
                        .emit_to(crate::MAIN, "ai:relay", this.relay_status());
                }
            }
        };
        tauri::async_runtime::spawn(super::relay::run(
            base,
            id,
            self.socket.clone(),
            announce,
            token,
            report,
        ));
    }

    #[cfg(not(unix))]
    fn start_relay_locked(self: &Arc<Self>) {}

    fn stop_relay_locked(&self) {
        if let Some(token) = self.relay.lock().unwrap().take() {
            token.cancel();
            tracing::info!("relay connection closed");
        }
        *self.relay_state.lock().unwrap() = ("off".into(), None);
        let _ = self
            .app
            .emit_to(crate::MAIN, "ai:relay", self.relay_status());
    }

    /// Save the user's choice (`save`) and switch the listener to match, as one step. A
    /// failure to listen is reported in the status, not as an error: the choice stands.
    pub fn set_enabled<E>(
        self: &Arc<Self>,
        enabled: bool,
        save: impl FnOnce() -> Result<(), E>,
    ) -> Result<AiStatus, E> {
        let _one = self.lifecycle.lock().unwrap();
        save()?;
        if enabled {
            if let Err(e) = self.start_locked() {
                tracing::warn!(%e, "AI access could not be switched on");
            }
        } else {
            self.stop_locked();
        }
        Ok(self.status(enabled))
    }

    /// Start accepting AI connections. Must run inside the Tokio runtime.
    pub fn start(self: &Arc<Self>) -> Result<(), String> {
        let _one = self.lifecycle.lock().unwrap();
        self.start_locked()
    }

    /// Stop accepting AI connections and remove the socket.
    pub fn stop(&self) {
        let _one = self.lifecycle.lock().unwrap();
        self.stop_locked();
    }

    fn start_locked(self: &Arc<Self>) -> Result<(), String> {
        if self.listening.lock().unwrap().is_some() {
            return Ok(());
        }
        let result = self.bind();
        *self.error.lock().unwrap() = result.as_ref().err().cloned();
        let mut listener = result?;
        let token = CancellationToken::new();
        *self.listening.lock().unwrap() = Some(token.clone());
        tracing::info!(socket = %self.socket.display(), "AI access on");
        self.start_relay_locked();
        let this = self.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::select! {
                    _ = token.cancelled() => break,
                    accepted = listener.accept() => match accepted {
                        Ok(stream) => {
                            let token = token.clone();
                            let this = this.clone();
                            tauri::async_runtime::spawn(async move { this.serve(stream, token).await });
                        }
                        Err(e) => {
                            tracing::warn!(%e, "AI connection could not be accepted");
                            tokio::time::sleep(Duration::from_millis(200)).await;
                        }
                    },
                }
            }
        });
        Ok(())
    }

    fn stop_locked(&self) {
        self.stop_relay_locked();
        if let Some(token) = self.listening.lock().unwrap().take() {
            token.cancel();
            #[cfg(unix)]
            let _ = std::fs::remove_file(&self.socket);
            tracing::info!("AI access off");
        }
        *self.error.lock().unwrap() = None;
    }

    #[cfg(unix)]
    fn bind(&self) -> Result<Listener, String> {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::symlink_metadata(&self.socket) {
            use std::os::unix::fs::FileTypeExt;
            // Only a socket is ever removed here: anything else at that path is not ours.
            if !meta.file_type().is_socket() {
                return Err(format!(
                    "{} exists and is not a socket; move it away to allow AI access",
                    self.socket.display()
                ));
            }
            // A live socket belongs to another running InstitutionalCharts on the same data;
            // a dead one is left over from a crash.
            if transport::in_use(&self.socket) {
                return Err(
                    "another InstitutionalCharts window is already accepting AI connections".into(),
                );
            }
            std::fs::remove_file(&self.socket).map_err(|e| {
                format!(
                    "could not remove the old socket {}: {e}",
                    self.socket.display()
                )
            })?;
        }
        let listener = Listener::bind(&self.socket)
            .map_err(|e| format!("could not open {}: {e}", self.socket.display()))?;
        // Only this user may connect (the peer check in `serve` enforces it as well).
        std::fs::set_permissions(&self.socket, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("could not restrict {}: {e}", self.socket.display()))?;
        Ok(listener)
    }

    /// The named pipe is created exclusively, so a second app on the same data is refused
    /// here; only this user can open it (`transport.rs`).
    #[cfg(windows)]
    fn bind(&self) -> Result<Listener, String> {
        Listener::bind(&self.socket).map_err(|e| {
            if e.kind() == std::io::ErrorKind::PermissionDenied {
                "another InstitutionalCharts window is already accepting AI connections".into()
            } else {
                format!("could not open the AI connection: {e}")
            }
        })
    }

    async fn serve(self: Arc<Self>, stream: ServerStream, token: CancellationToken) {
        // Same user only (see `presence::same_user_peer`; on Windows the pipe's security
        // descriptor already admits only this user, and the hello carries the pid).
        #[cfg(unix)]
        let peer_pid = match presence::same_user_peer(&stream) {
            Ok(pid) => pid,
            Err(e) => {
                tracing::warn!("{e}");
                return;
            }
        };
        #[cfg(not(unix))]
        let peer_pid = None;
        let (read, mut write) = tokio::io::split(stream);
        let mut reader = BufReader::new(read).take(MAX_LINE_BYTES as u64);
        let mut line = String::new();
        let response = match tokio::time::timeout(READ_TIMEOUT, reader.read_line(&mut line)).await {
            Ok(Ok(n)) if n > 0 => {
                // A presence hello holds its connection for the client's lifetime instead
                // of asking for anything (see `presence.rs`).
                if let Some(hello) = presence::parse_hello(&line) {
                    let desktop = is_claude_desktop(&hello.client.name);
                    if desktop && self.desktop_off.load(Ordering::SeqCst) {
                        // Refused: the MCP side waits longer before it tries again.
                        let _ = tokio::time::timeout(WRITE_TIMEOUT, async {
                            let _ = write.write_all(presence::REFUSED_LINE.as_bytes()).await;
                            let _ = write.shutdown().await;
                        })
                        .await;
                        return;
                    }
                    // Claude Desktop's connection also ends when the user disconnects it.
                    let own = desktop.then(|| {
                        let cut = self.desktop_cut.lock().unwrap().clone();
                        let both = token.child_token();
                        let end = both.clone();
                        tauri::async_runtime::spawn(async move {
                            tokio::select! {
                                _ = cut.cancelled() => end.cancel(),
                                _ = end.cancelled() => {}
                            }
                        });
                        both
                    });
                    let off = own.clone().unwrap_or(token);
                    self.presence
                        .hold(&hello, peer_pid, reader.into_inner(), write, off, |c| {
                            self.clients_changed(c)
                        })
                        .await;
                    // Ends the watcher above once the connection is over.
                    if let Some(own) = own {
                        own.cancel();
                    }
                    return;
                }
                match serde_json::from_str::<Request>(&line) {
                    Ok(req)
                        if self.desktop_off.load(Ordering::SeqCst)
                            && req.client.as_deref().is_some_and(is_claude_desktop) =>
                    {
                        Response::Error {
                            message: DESKTOP_OFF_MESSAGE.into(),
                            details: Value::Null,
                        }
                    }
                    Ok(req) => {
                        // The MCP process sends one line and then only waits: its end closing
                        // means the assistant gave up (its own time limit), so the work stops
                        // rather than drawing something nobody is waiting for.
                        let mut rest = reader.into_inner();
                        let gone = async move {
                            let mut byte = [0u8; 1];
                            loop {
                                match rest.read(&mut byte).await {
                                    Ok(0) | Err(_) => break,
                                    Ok(_) => {}
                                }
                            }
                        };
                        tokio::select! {
                            _ = token.cancelled() => Response::Error { message: "AI access was switched off".into(), details: Value::Null },
                            _ = gone => {
                                tracing::info!("AI request abandoned by its client");
                                return;
                            }
                            r = self.handle(req) => r,
                        }
                    }
                    Err(e) => Response::Error {
                        message: format!("malformed request: {e}"),
                        details: Value::Null,
                    },
                }
            }
            _ => return,
        };
        let mut out = serde_json::to_string(&response).unwrap_or_else(|_| {
            r#"{"status":"error","message":"the answer could not be encoded"}"#.into()
        });
        out.push('\n');
        let _ = tokio::time::timeout(WRITE_TIMEOUT, async {
            let _ = write.write_all(out.as_bytes()).await;
            let _ = write.shutdown().await;
        })
        .await;
    }

    /// Tell the window who is connected now.
    fn clients_changed(&self, now: Clients) {
        let _ = self.app.emit_to(crate::MAIN, "ai:clients", now);
    }

    async fn handle(&self, req: Request) -> Response {
        let client = req
            .client
            .clone()
            .map(|c| {
                c.trim()
                    .chars()
                    .take(CLIENT_NAME_MAX_CHARS)
                    .collect::<String>()
            })
            .filter(|c| !c.is_empty())
            .unwrap_or_else(|| "AI assistant".into());
        let Some(state) = self.app.try_state::<AppState>() else {
            return Response::Error {
                message: "InstitutionalCharts is still starting; try again".into(),
                details: Value::Null,
            };
        };
        let outcome = tools::call(self, &state, &req.tool, req.args).await;
        let (ok, summary) = match &outcome {
            Ok(done) => (true, done.summary.clone()),
            Err(e) => (false, e.message.clone()),
        };
        self.record(Activity {
            at: now_ms(),
            client,
            tool: req.tool,
            ok,
            summary,
        });
        match outcome {
            Ok(done) => Response::Ok {
                result: done.result,
            },
            Err(e) => Response::Error {
                message: e.message,
                details: e.details,
            },
        }
    }

    fn record(&self, entry: Activity) {
        {
            let mut log = self.activity.lock().unwrap();
            log.push_front(entry.clone());
            log.truncate(ACTIVITY_KEPT);
        }
        tracing::info!(client = %entry.client, tool = %entry.tool, ok = entry.ok, "{}", entry.summary);
        let _ = self.app.emit_to(crate::MAIN, "ai:activity", entry);
    }

    /// Ask the window to carry out one chart operation on its active chart.
    pub async fn chart(&self, op: &str, args: Value) -> Result<Value, String> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        // However this ends (answer, timeout, or the request dropped because access was
        // switched off or the client left), the entry goes.
        struct Forget<'a>(&'a AiService, u64);
        impl Drop for Forget<'_> {
            fn drop(&mut self) {
                self.0.pending.lock().unwrap().remove(&self.1);
            }
        }
        let _forget = Forget(self, id);
        let sent = self.app.emit_to(
            crate::MAIN,
            "ai:request",
            serde_json::json!({ "id": id, "op": op, "args": args }),
        );
        if let Err(e) = sent {
            return Err(format!("the chart window could not be reached: {e}"));
        }
        match tokio::time::timeout(BRIDGE_TIMEOUT, rx).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => Err("the chart window dropped the request".into()),
            Err(_) => Err("the chart window did not answer in time".into()),
        }
    }

    /// The window's answer to `chart`.
    pub fn reply(&self, id: u64, answer: Result<Value, String>) {
        if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
            let _ = tx.send(answer);
        }
    }
}

/// The command an AI client runs to start `--mcp`. Inside an AppImage the running executable
/// lives in the image's temporary mount (`$APPDIR`, gone once the app closes); the AppImage
/// runtime sets `APPIMAGE` to the "(Absolute) path to AppImage file (with symlinks resolved)"
/// (docs.appimage.org, packaging guide, environment variables), which is what stays.
fn client_command(appimage: Option<std::ffi::OsString>, exe: Option<PathBuf>) -> String {
    appimage
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or(exe)
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "institutionalcharts".into())
}

impl Drop for AiService {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::{client_command, is_claude_desktop};
    use std::path::PathBuf;

    #[test]
    fn claude_desktop_is_told_by_its_client_names() {
        assert!(is_claude_desktop("claude-ai"));
        assert!(is_claude_desktop("local-agent-mode-InstitutionalCharts"));
        for other in [
            "codex-mcp-client",
            "claude-code",
            "Claude",
            "claude-ai-x",
            "",
        ] {
            assert!(!is_claude_desktop(other), "{other}");
        }
    }

    #[test]
    fn an_appimage_is_named_by_its_file_not_its_temporary_mount() {
        let exe = Some(PathBuf::from(
            "/tmp/.mount_InstiXYZ/usr/bin/institutionalcharts",
        ));
        assert_eq!(
            client_command(
                Some("/home/u/Apps/InstitutionalCharts.AppImage".into()),
                exe.clone()
            ),
            "/home/u/Apps/InstitutionalCharts.AppImage"
        );
        // Not an AppImage (or a value that is not an absolute path): the executable itself.
        assert_eq!(
            client_command(None, Some(PathBuf::from("/usr/bin/institutionalcharts"))),
            "/usr/bin/institutionalcharts"
        );
        assert_eq!(
            client_command(Some("".into()), exe.clone()),
            "/tmp/.mount_InstiXYZ/usr/bin/institutionalcharts"
        );
        assert_eq!(
            client_command(Some("rel/x.AppImage".into()), exe),
            "/tmp/.mount_InstiXYZ/usr/bin/institutionalcharts"
        );
        assert_eq!(client_command(None, None), "institutionalcharts");
    }
}
