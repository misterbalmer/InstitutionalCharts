//! The MCP server over HTTP, for chat apps that only reach MCP servers over HTTPS (ChatGPT,
//! Gemini, Grok). `institutionalcharts --mcp-http` serves it on 127.0.0.1, for development
//! and testing through a temporary tunnel; how users will reach it is not decided yet.
//!
//! `--mcp-http` listens on 127.0.0.1 only. A tunnel the user starts (for testing, a Cloudflare Quick
//! Tunnel) gives it a public HTTPS address; only that one host name is accepted (rmcp's own
//! DNS-rebinding check on the `Host` header), and only requests to a long random path
//! (`/mcp/<secret>`) reach the server: anything else is 404. Whoever has the full address
//! can read the open chart and draw on it, so it is printed for the user alone, changes on
//! every start, and the server stops when this process stops.
//!
//! The protocol work is rmcp's Streamable HTTP service; every tool call is forwarded to the
//! running app over its AI socket, exactly as `--mcp` does (`mcp.rs`).

use super::endpoint;
use super::mcp::Bridge;
use bytes::Bytes;
use http_body_util::{BodyExt, Empty};
use hyper::body::Incoming;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto;
use hyper_util::service::TowerToHyperService;
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use std::net::SocketAddr;
use std::sync::Arc;

/// What `--mcp-http` was asked for.
#[derive(Debug, PartialEq)]
pub struct Options {
    pub port: u16,
    /// The public host name the tunnel gave (for example `abc.trycloudflare.com`).
    pub public_host: Option<String>,
}

pub const DEFAULT_PORT: u16 = 8765;

/// `--port N` and `--public-host NAME`, in any order.
pub fn parse(args: &[String]) -> Result<Options, String> {
    let mut o = Options {
        port: DEFAULT_PORT,
        public_host: None,
    };
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--port" => {
                let v = it.next().ok_or("--port needs a number")?;
                o.port = v
                    .parse()
                    .map_err(|_| format!("--port: {v:?} is not a port number"))?;
            }
            "--public-host" => {
                let v = it.next().ok_or("--public-host needs a host name")?;
                let host = v
                    .trim()
                    .trim_start_matches("https://")
                    .trim_end_matches('/')
                    .to_ascii_lowercase();
                if host.is_empty()
                    || !host
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
                {
                    return Err(format!("--public-host: {v:?} is not a host name"));
                }
                o.public_host = Some(host);
            }
            other => return Err(format!("unknown option {other:?}")),
        }
    }
    Ok(o)
}

/// A secret for the path: 32 random bytes from the kernel, as hex.
pub fn secret() -> std::io::Result<String> {
    use std::io::Read;
    let mut bytes = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Whether `path` is the server's own path (`/mcp/<secret>`, nothing more).
pub fn path_ok(path: &str, secret: &str) -> bool {
    path.strip_prefix("/mcp/") == Some(secret)
}

/// The hosts accepted in the `Host` header: local names, and the tunnel's when given.
pub fn allowed_hosts(public_host: Option<&str>) -> Vec<String> {
    let mut hosts = vec!["localhost".to_string(), "127.0.0.1".to_string()];
    hosts.extend(public_host.map(str::to_string));
    hosts
}

/// Run until stopped (Ctrl+C). Returns the process exit code.
pub fn run(args: &[String]) -> i32 {
    let o = match parse(args) {
        Ok(o) => o,
        Err(e) => {
            eprintln!("institutionalcharts --mcp-http: {e}\nusage: institutionalcharts --mcp-http [--port N] [--public-host NAME]");
            return 2;
        }
    };
    let Some(dir) = endpoint::data_dir() else {
        eprintln!("institutionalcharts --mcp-http: no data directory on this system");
        return 1;
    };
    let secret = match secret() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("institutionalcharts --mcp-http: no random source: {e}");
            return 1;
        }
    };
    let bridge = Bridge::new(endpoint::socket_path(&dir));
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("institutionalcharts --mcp-http: {e}");
            return 1;
        }
    };
    runtime.block_on(serve(o, secret, bridge))
}

/// The MCP service over HTTP for `bridge`, accepting the `Host` names in `hosts`.
pub fn mcp_service(
    bridge: Bridge,
    hosts: Vec<String>,
) -> StreamableHttpService<Bridge, LocalSessionManager> {
    let config = StreamableHttpServerConfig::default()
        // Sessions for clients on the 2025 protocol revisions (Gemini, Grok): their name comes
        // only in `initialize`, and the session carries it to every later call, so the app
        // can show which assistant is connected. Clients on 2026-07-28 (ChatGPT) send their
        // name with each request and are served without a session (SEP-2567). Each answer
        // is a short stream that ends with the result; no keep-alive pings are sent.
        .with_legacy_session_mode(true)
        .with_sse_keep_alive(None)
        .with_allowed_hosts(hosts);
    StreamableHttpService::new(
        move || Ok(bridge.clone()),
        Arc::new(LocalSessionManager::default()),
        config,
    )
}

/// Serve one HTTP connection: requests to
/// `/mcp/<secret>` reach `mcp`, anything else is 404.
pub async fn serve_conn<IO>(
    io: IO,
    mcp: StreamableHttpService<Bridge, LocalSessionManager>,
    secret: Arc<String>,
) where
    IO: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let svc = hyper::service::service_fn(move |req: Request<Incoming>| {
        let mcp = TowerToHyperService::new(mcp.clone());
        let ok = path_ok(req.uri().path(), &secret);
        async move {
            if !ok {
                let mut r = Response::new(Empty::<Bytes>::new().boxed());
                *r.status_mut() = StatusCode::NOT_FOUND;
                return Ok::<_, std::convert::Infallible>(r);
            }
            use hyper::service::Service as _;
            mcp.call(req).await
        }
    });
    let _ = auto::Builder::new(TokioExecutor::new())
        .serve_connection(TokioIo::new(io), svc)
        .await;
}

async fn serve(o: Options, secret: String, bridge: Bridge) -> i32 {
    let mcp = mcp_service(bridge, allowed_hosts(o.public_host.as_deref()));
    let addr = SocketAddr::from(([127, 0, 0, 1], o.port));
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("institutionalcharts --mcp-http: cannot listen on {addr}: {e}");
            return 1;
        }
    };
    println!("InstitutionalCharts MCP over HTTP (for testing) on http://{addr}");
    match &o.public_host {
        Some(h) => println!("Address for the chat app (keep it private):\n  https://{h}/mcp/{secret}"),
        None => println!(
            "No --public-host given: only local requests are accepted.\nLocal address: http://{addr}/mcp/{secret}"
        ),
    }
    println!("Stop with Ctrl+C; the address stops working then.");
    let secret = Arc::new(secret);
    loop {
        // Ctrl+C ends the process (the default signal action), and with it the server.
        let (stream, _) = match listener.accept().await {
            Ok(x) => x,
            Err(e) => {
                eprintln!("accept failed: {e}");
                continue;
            }
        };
        tokio::spawn(serve_conn(stream, mcp.clone(), secret.clone()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn options_are_a_port_and_the_tunnel_host() {
        assert_eq!(
            parse(&[]).unwrap(),
            Options {
                port: DEFAULT_PORT,
                public_host: None
            }
        );
        let o = parse(&s(&[
            "--public-host",
            "https://Abc-1.trycloudflare.com/",
            "--port",
            "9000",
        ]))
        .unwrap();
        assert_eq!(o.port, 9000);
        assert_eq!(o.public_host.as_deref(), Some("abc-1.trycloudflare.com"));
        assert!(parse(&s(&["--port", "x"])).is_err());
        assert!(parse(&s(&["--public-host", "evil.com/path"])).is_err());
        assert!(parse(&s(&["--public-host"])).is_err());
        assert!(parse(&s(&["--other"])).is_err());
    }

    #[test]
    fn only_the_secret_path_reaches_the_server() {
        let k = "ab12";
        assert!(path_ok("/mcp/ab12", k));
        assert!(!path_ok("/mcp/ab12/", k));
        assert!(!path_ok("/mcp/ab1", k));
        assert!(!path_ok("/mcp/", k));
        assert!(!path_ok("/", k));
        assert!(!path_ok("/mcp", k));
        assert!(!path_ok("/x/mcp/ab12", k));
    }

    #[test]
    fn secrets_are_long_and_differ() {
        let a = secret().unwrap();
        let b = secret().unwrap();
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn only_local_names_and_the_tunnel_host_are_accepted() {
        assert_eq!(allowed_hosts(None), ["localhost", "127.0.0.1"]);
        assert_eq!(
            allowed_hosts(Some("abc.trycloudflare.com")),
            ["localhost", "127.0.0.1", "abc.trycloudflare.com"]
        );
    }
}
