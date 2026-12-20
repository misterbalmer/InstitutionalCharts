//! The address web chat apps (Gemini, Grok) use to reach this app, in a build that has a relay.
//!
//! Those apps connect to MCP servers only at a public HTTPS address (their custom connectors /
//! apps), and a desktop app has none. So the app keeps one outgoing WebSocket to the
//! InstitutionalCharts relay (`relay/`, a Cloudflare Worker): the chat app's MCP requests to
//! `https://<relay>/mcp/<address>` arrive over it, are answered here by the app's own MCP
//! server (rmcp's Streamable HTTP service, `http::mcp_service`, every tool call going to the
//! app over its AI socket as `--mcp` does), and each answer goes back the same way.
//!
//! The address is made once and kept in the data folder (`ai-relay.json`, this user only), so
//! the chat app's saved connector keeps working after a restart. The key beside it proves to
//! the relay that this app owns the address. Nothing runs unless AI access is on and the user
//! connected a chat app (Connect AI).

use super::http;
use super::mcp::Bridge;
use super::presence::{Hello, HelloClient, HELLO_OP};
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest, Message};
use tokio_util::sync::CancellationToken;

/// Saved in the data folder: the address and its key.
pub const FILE_NAME: &str = "ai-relay.json";
/// How long one answer may take here (the relay waits 120 s).
const ANSWER_TIMEOUT: Duration = Duration::from_secs(110);
/// A ping this often keeps the connection known to be alive (the relay answers pings itself).
const PING_EVERY: Duration = Duration::from_secs(30);
const RETRY_FIRST: Duration = Duration::from_secs(1);
const RETRY_MAX: Duration = Duration::from_secs(60);
/// The largest request the relay passes on (as the app's AI socket).
const MAX_MESSAGE: usize = 8 * 1024 * 1024;

/// The relay this build uses: set when the app is built (`INSTITUTIONALCHARTS_RELAY_URL`, for
/// example `https://relay.example.org`); debug builds may also take it from the environment,
/// for a relay running locally. `None`: chat apps cannot be connected with this build.
pub fn relay_base() -> Option<String> {
    let runtime = if cfg!(debug_assertions) {
        std::env::var("INSTITUTIONALCHARTS_RELAY_URL").ok()
    } else {
        None
    };
    runtime
        .or_else(|| option_env!("INSTITUTIONALCHARTS_RELAY_URL").map(str::to_string))
        .map(|u| u.trim().trim_end_matches('/').to_string())
        .filter(|u| valid_base(u))
}

/// `https://host[:port]`, or `http://` for a local relay (development).
fn valid_base(u: &str) -> bool {
    let local = |rest: &str| rest.starts_with("127.0.0.1") || rest.starts_with("localhost");
    match (u.strip_prefix("https://"), u.strip_prefix("http://")) {
        (Some(rest), _) => !rest.is_empty() && !rest.contains('/'),
        (_, Some(rest)) => local(rest) && !rest.contains('/'),
        _ => false,
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Identity {
    pub address: String,
    pub key: String,
}

impl Identity {
    /// The address the chat app is given.
    pub fn mcp_url(&self, base: &str) -> String {
        format!("{base}/mcp/{}", self.address)
    }
    /// Where the app connects.
    pub fn app_url(&self, base: &str) -> String {
        let ws = base
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        format!("{ws}/app/{}", self.address)
    }
}

/// 32 random bytes from the operating system, base64url without padding (43 characters).
fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("no random source: {e}"))?;
    Ok(base64url(&bytes))
}

pub fn base64url(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        let chars = chunk.len() + 1;
        for i in 0..chars {
            out.push(A[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

fn valid_token(s: &str) -> bool {
    s.len() == 43
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn identity_path(data_dir: &Path) -> PathBuf {
    data_dir.join(FILE_NAME)
}

/// The saved identity; made and saved (this user only) the first time.
pub fn load_or_create(path: &Path) -> Result<Identity, String> {
    if let Ok(text) = std::fs::read_to_string(path) {
        if let Ok(id) = serde_json::from_str::<Identity>(&text) {
            if valid_token(&id.address) && valid_token(&id.key) {
                return Ok(id);
            }
        }
        tracing::warn!(file = %path.display(), "the saved chat-app address is unreadable; a new one is made");
    }
    let id = Identity {
        address: random_token()?,
        key: random_token()?,
    };
    save(path, &id)?;
    Ok(id)
}

/// A new address (the old one stops working: whoever had it can no longer reach the app).
pub fn renew(path: &Path) -> Result<Identity, String> {
    let id = Identity {
        address: random_token()?,
        key: random_token()?,
    };
    save(path, &id)?;
    Ok(id)
}

fn save(path: &Path, id: &Identity) -> Result<(), String> {
    let text = serde_json::to_string_pretty(id).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    use std::io::Write;
    let mut f = opts
        .open(&tmp)
        .map_err(|e| format!("could not save {}: {e}", tmp.display()))?;
    f.write_all(text.as_bytes())
        .and_then(|_| f.sync_all())
        .map_err(|e| format!("could not save {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("could not save {}: {e}", path.display()))
}

/// What a relayed request looks like (one JSON text message each way; see `relay/src/index.ts`).
#[derive(Debug, Deserialize)]
struct Ask {
    t: String,
    id: String,
    method: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    #[serde(default)]
    body: String,
}

#[derive(Debug, Serialize)]
struct Answer {
    t: &'static str,
    id: String,
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

/// Called with each chat app's introduction (once per client name and connection).
pub type Announce = Arc<dyn Fn(Hello) + Send + Sync>;

/// Keep the connection to the relay until `stop`: reconnecting after any break, waiting
/// longer each time (up to a minute). `state` is told every change.
pub async fn run(
    base: String,
    id: Identity,
    socket: PathBuf,
    announce: Announce,
    stop: CancellationToken,
    state: impl Fn(&'static str, Option<String>) + Send + Sync + 'static,
) {
    let seen: Arc<Mutex<HashSet<String>>> = Arc::default();
    let hello = {
        let seen = seen.clone();
        move |name: String, version: String, title: Option<String>| {
            if seen.lock().unwrap().insert(name.clone()) {
                announce(Hello {
                    op: HELLO_OP.into(),
                    client: HelloClient {
                        name,
                        version,
                        title,
                    },
                    pid: None,
                });
            }
        }
    };
    let bridge = Bridge::new(socket).with_announce(Arc::new(hello));
    let mcp = http::mcp_service(bridge, http::allowed_hosts(None));
    let mut wait = RETRY_FIRST;
    loop {
        state("connecting", None);
        let outcome = tokio::select! {
            _ = stop.cancelled() => return,
            o = session(&base, &id, &mcp, &state) => o,
        };
        match outcome {
            Ended::Refused(why) => {
                tracing::warn!(%why, "the relay refused this app's address");
                state("refused", Some(why));
                return;
            }
            Ended::Broken { why, was_up } => {
                if was_up {
                    wait = RETRY_FIRST;
                }
                tracing::info!(%why, retry_in = ?wait, "relay connection ended");
                state("connecting", Some(why));
            }
        }
        tokio::select! {
            _ = stop.cancelled() => return,
            _ = tokio::time::sleep(wait) => {}
        }
        wait = (wait * 2).min(RETRY_MAX);
    }
}

enum Ended {
    Refused(String),
    Broken { why: String, was_up: bool },
}

type Mcp = rmcp::transport::streamable_http_server::StreamableHttpService<
    Bridge,
    rmcp::transport::streamable_http_server::session::local::LocalSessionManager,
>;

async fn session(
    base: &str,
    id: &Identity,
    mcp: &Mcp,
    state: &(impl Fn(&'static str, Option<String>) + Send + Sync),
) -> Ended {
    let mut request = match id.app_url(base).into_client_request() {
        Ok(r) => r,
        Err(e) => return Ended::Refused(format!("bad relay address: {e}")),
    };
    let h = request.headers_mut();
    if let Ok(v) = format!("Bearer {}", id.key).parse() {
        h.insert("authorization", v);
    }
    if let Ok(v) = format!("InstitutionalCharts/{}", env!("CARGO_PKG_VERSION")).parse() {
        h.insert("user-agent", v);
    }
    let config = tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    let ws = match tokio_tungstenite::connect_async_with_config(request, Some(config), false).await
    {
        Ok((ws, _)) => ws,
        Err(tungstenite::Error::Http(r)) if matches!(r.status().as_u16(), 401 | 403) => {
            return Ended::Refused(
                "the relay says this address belongs to another InstitutionalCharts".into(),
            )
        }
        Err(e) => {
            return Ended::Broken {
                why: e.to_string(),
                was_up: false,
            }
        }
    };
    tracing::info!("relay connected: chat apps can reach this app");
    state("connected", None);
    let (mut write, mut read) = ws.split();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Message>(64);
    let mut ping = tokio::time::interval(PING_EVERY);
    ping.tick().await;
    let mut awaiting_pong = false;
    let why = loop {
        tokio::select! {
            out = rx.recv() => {
                let Some(m) = out else { break "closed".to_string() };
                if let Err(e) = write.send(m).await { break e.to_string(); }
            }
            _ = ping.tick() => {
                if awaiting_pong { break "the relay stopped answering".into(); }
                awaiting_pong = true;
                if let Err(e) = write.send(Message::Ping(Vec::new().into())).await { break e.to_string(); }
            }
            msg = read.next() => match msg {
                None => break "closed by the relay".into(),
                Some(Err(e)) => break e.to_string(),
                Some(Ok(Message::Pong(_))) => awaiting_pong = false,
                Some(Ok(Message::Close(c))) => break c.map(|c| format!("closed by the relay: {}", c.reason)).unwrap_or_else(|| "closed by the relay".into()),
                Some(Ok(Message::Text(t))) => {
                    awaiting_pong = false;
                    match serde_json::from_str::<Ask>(t.as_str()) {
                        Ok(ask) if ask.t == "req" => {
                            let mcp = mcp.clone();
                            let tx = tx.clone();
                            tokio::spawn(async move {
                                let answer = answer(&mcp, ask).await;
                                if let Ok(text) = serde_json::to_string(&answer) {
                                    let _ = tx.send(Message::Text(text.into())).await;
                                }
                            });
                        }
                        _ => tracing::debug!("relay message ignored"),
                    }
                }
                Some(Ok(_)) => {}
            }
        }
    };
    let _ = write.close().await;
    Ended::Broken { why, was_up: true }
}

/// Answer one relayed request with the MCP service, its whole body collected.
async fn answer(mcp: &Mcp, ask: Ask) -> Answer {
    let fail = |id: String, status: u16, why: &str| Answer {
        t: "res",
        id,
        status,
        headers: vec![("content-type".into(), "text/plain; charset=utf-8".into())],
        body: why.into(),
    };
    let mut req = hyper::Request::builder()
        .method(ask.method.as_str())
        .uri("/mcp")
        .header("host", "127.0.0.1");
    for (k, v) in &ask.headers {
        if matches!(
            k.to_ascii_lowercase().as_str(),
            "content-type" | "accept" | "mcp-session-id" | "mcp-protocol-version" | "last-event-id"
        ) {
            req = req.header(k.as_str(), v.as_str());
        }
    }
    let Ok(req) = req.body(Full::new(bytes::Bytes::from(ask.body))) else {
        return fail(ask.id, 400, "malformed request");
    };
    let response = mcp.handle(req).await;
    let (parts, body) = response.into_parts();
    let headers = parts
        .headers
        .iter()
        .filter(|(k, _)| matches!(k.as_str(), "content-type" | "mcp-session-id"))
        .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string())))
        .collect();
    match tokio::time::timeout(ANSWER_TIMEOUT, body.collect()).await {
        Ok(Ok(b)) => Answer {
            t: "res",
            id: ask.id,
            status: parts.status.as_u16(),
            headers,
            body: String::from_utf8_lossy(&b.to_bytes()).into_owned(),
        },
        Ok(Err(_)) => fail(ask.id, 500, "the answer could not be read"),
        Err(_) => fail(ask.id, 504, "InstitutionalCharts did not answer in time"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_matches_the_standard() {
        assert_eq!(base64url(b""), "");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"fo"), "Zm8");
        assert_eq!(base64url(b"foo"), "Zm9v");
        assert_eq!(base64url(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
        assert_eq!(base64url(&[0u8; 32]).len(), 43);
    }

    #[test]
    fn relay_addresses() {
        assert!(valid_base("https://relay.example.org"));
        assert!(valid_base("http://127.0.0.1:8787"));
        assert!(!valid_base("http://relay.example.org"));
        assert!(!valid_base("https://relay.example.org/x"));
        assert!(!valid_base("ftp://x"));
        let id = Identity {
            address: "a".repeat(43),
            key: "k".repeat(43),
        };
        assert_eq!(
            id.mcp_url("https://r.example"),
            format!("https://r.example/mcp/{}", "a".repeat(43))
        );
        assert_eq!(
            id.app_url("https://r.example"),
            format!("wss://r.example/app/{}", "a".repeat(43))
        );
        assert_eq!(
            id.app_url("http://127.0.0.1:8787"),
            format!("ws://127.0.0.1:8787/app/{}", "a".repeat(43))
        );
    }

    #[test]
    fn the_address_is_made_once_and_kept() {
        let dir = std::env::temp_dir().join(format!("ic-relay-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = identity_path(&dir);
        let _ = std::fs::remove_file(&path);
        let a = load_or_create(&path).unwrap();
        assert!(valid_token(&a.address) && valid_token(&a.key) && a.address != a.key);
        assert_eq!(load_or_create(&path).unwrap(), a);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let b = renew(&path).unwrap();
        assert_ne!(a.address, b.address);
        assert_eq!(load_or_create(&path).unwrap(), b);
        std::fs::write(&path, "not json").unwrap();
        assert_ne!(load_or_create(&path).unwrap(), b);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
