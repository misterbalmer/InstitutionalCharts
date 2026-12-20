//! Presence, the app's side: which AI clients are connected now. The protocol and the MCP
//! server's side (`spawn_presence`) are in `institutionalcharts-mcp`.

pub use institutionalcharts_mcp::presence::*;
use serde::Serialize;

/// Trim, drop control characters and cut to `max` characters.
fn clean(text: &str, max: usize) -> String {
    text.chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(max)
        .collect()
}

/// A client connected now.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveClient {
    pub id: u64,
    /// `clientInfo.name` as sent (cleaned): the client's own identifier, such as
    /// `claude-code`, which tells the Connect AI flow which assistant this is.
    pub client: String,
    /// The client's `clientInfo.title` when it sent one, else its `name`, as sent.
    pub name: String,
    pub version: String,
    /// When its hello arrived (ms since the epoch).
    pub since: i64,
    /// The MCP server process carrying it.
    pub pid: Option<u32>,
}

/// The last client that was connected, after it left.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastSeen {
    /// `clientInfo.name` as sent (cleaned), as on [`LiveClient::client`].
    pub client: String,
    pub name: String,
    pub version: String,
    /// When it disconnected (ms since the epoch).
    pub at: i64,
}

/// What the window is told on every change (`ai:clients`).
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clients {
    pub clients: Vec<LiveClient>,
    pub last_seen: Option<LastSeen>,
    /// The last time each client (by `client`) left, newest first: each assistant's own
    /// "last connected".
    pub seen: Vec<LastSeen>,
    /// Goes up with every change: the window keeps the newest snapshot whatever order
    /// snapshots reach it in.
    pub rev: u64,
}

/// The live clients and the last one seen.
#[derive(Debug, Default)]
pub struct Registry {
    clients: Vec<LiveClient>,
    last_seen: Option<LastSeen>,
    seen: Vec<LastSeen>,
    next: u64,
    rev: u64,
}

impl Registry {
    /// List a client; `None` when [`MAX_CLIENTS`] are already listed.
    pub fn add(&mut self, hello: &Hello, pid: Option<u32>, now: i64) -> Option<u64> {
        if self.clients.len() >= MAX_CLIENTS {
            return None;
        }
        let shown = hello
            .client
            .title
            .as_deref()
            .map(|t| clean(t, NAME_MAX_CHARS))
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| clean(&hello.client.name, NAME_MAX_CHARS));
        self.next += 1;
        let id = self.next;
        self.clients.push(LiveClient {
            id,
            client: clean(&hello.client.name, NAME_MAX_CHARS),
            name: if shown.is_empty() {
                "AI assistant".into()
            } else {
                shown
            },
            version: clean(&hello.client.version, VERSION_MAX_CHARS),
            since: now,
            pid: pid.or(hello.pid),
        });
        self.rev += 1;
        Some(id)
    }

    /// The client's connection closed. Returns whether it was listed.
    pub fn remove(&mut self, id: u64, now: i64) -> bool {
        let Some(i) = self.clients.iter().position(|c| c.id == id) else {
            return false;
        };
        let gone = self.clients.remove(i);
        let left = LastSeen {
            client: gone.client,
            name: gone.name,
            version: gone.version,
            at: now,
        };
        self.seen.retain(|s| s.client != left.client);
        self.seen.insert(0, left.clone());
        self.seen.truncate(MAX_CLIENTS);
        self.last_seen = Some(left);
        self.rev += 1;
        true
    }

    pub fn snapshot(&self) -> Clients {
        Clients {
            clients: self.clients.clone(),
            last_seen: self.last_seen.clone(),
            seen: self.seen.clone(),
            rev: self.rev,
        }
    }
}

/// The app side: who is connected, and holding each presence connection until it ends.
#[derive(Debug, Default)]
pub struct Live {
    registry: std::sync::Mutex<Registry>,
    /// A full list was logged; logged again only once the list has dropped below the cap.
    full_logged: std::sync::atomic::AtomicBool,
}

/// What became of one presence connection.
#[derive(Debug, PartialEq, Eq)]
pub enum Held {
    /// Listed, then removed when the connection ended or access was switched off.
    Listed,
    /// The list was full: told so and closed.
    Refused,
}

impl Live {
    pub fn snapshot(&self) -> Clients {
        self.registry.lock().unwrap().snapshot()
    }

    /// List the client while its connection stays open: until the MCP server closes it (its
    /// client quit) or `off` is cancelled (AI access switched off). `changed` is told the new
    /// list on every change. `write` is held until then: dropping it would tell the MCP side
    /// the app left. The peer must already have passed the same-user check.
    pub async fn hold<R, W>(
        &self,
        hello: &Hello,
        peer_pid: Option<u32>,
        mut rest: R,
        mut write: W,
        off: tokio_util::sync::CancellationToken,
        changed: impl Fn(Clients),
    ) -> Held
    where
        R: tokio::io::AsyncRead + Unpin,
        W: tokio::io::AsyncWrite + Unpin,
    {
        use std::sync::atomic::Ordering;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let now = crate::util::now_ms;
        // Each change and its snapshot are taken under one lock, so revisions match contents.
        let added = {
            let mut registry = self.registry.lock().unwrap();
            registry
                .add(hello, peer_pid, now())
                .map(|id| (id, registry.snapshot()))
        };
        let Some((id, listed)) = added else {
            if !self.full_logged.swap(true, Ordering::Relaxed) {
                tracing::warn!(max = MAX_CLIENTS, "AI client refused: too many connected");
            }
            // Say why before closing: the MCP side then waits longer before trying again.
            let _ = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                let _ = write.write_all(REFUSED_LINE.as_bytes()).await;
                let _ = write.shutdown().await;
            })
            .await;
            return Held::Refused;
        };
        // Cut short for the log: the name is the client's own word.
        let name = clean(&hello.client.name, NAME_MAX_CHARS);
        tracing::info!(client = %name, "AI client connected");
        changed(listed);
        let gone = async move {
            let mut buf = [0u8; 256];
            loop {
                match rest.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        };
        tokio::select! {
            _ = off.cancelled() => {}
            _ = gone => {}
        }
        let removed = {
            let mut registry = self.registry.lock().unwrap();
            let removed = registry.remove(id, now()).then(|| registry.snapshot());
            if registry.clients.len() < MAX_CLIENTS {
                self.full_logged.store(false, Ordering::Relaxed);
            }
            removed
        };
        if let Some(left) = removed {
            tracing::info!(client = %name, "AI client disconnected");
            changed(left);
        }
        drop(write);
        Held::Listed
    }
}

/// The peer's process id when it runs as this same user; `Err` (and the connection is to be
/// refused) otherwise. The socket's file mode already says so; the kernel's word on the peer
/// makes it independent of the directory's permissions.
#[cfg(unix)]
pub fn same_user_peer(stream: &tokio::net::UnixStream) -> Result<Option<u32>, String> {
    let me = unsafe { libc::geteuid() };
    match stream.peer_cred() {
        Ok(cred) if cred.uid() == me => Ok(cred.pid().and_then(|p| u32::try_from(p).ok())),
        Ok(cred) => Err(format!(
            "AI connection from another user (uid {}) refused",
            cred.uid()
        )),
        Err(e) => Err(format!(
            "AI connection without peer credentials refused: {e}"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hello(name: &str, version: &str, title: Option<&str>) -> Hello {
        Hello {
            op: HELLO_OP.into(),
            client: HelloClient {
                name: name.into(),
                version: version.into(),
                title: title.map(Into::into),
            },
            pid: Some(7),
        }
    }

    #[test]
    fn hello_lines_are_told_apart_from_tool_calls() {
        let line = serde_json::to_string(&hello("claude-code", "2.1.0", None)).unwrap();
        assert_eq!(
            line,
            r#"{"op":"hello","client":{"name":"claude-code","version":"2.1.0","title":null},"pid":7}"#
        );
        assert_eq!(
            parse_hello(&line),
            Some(hello("claude-code", "2.1.0", None))
        );
        // Minimal hello: version, title and pid are optional.
        let min = parse_hello(r#"{"op":"hello","client":{"name":"x"}}"#).unwrap();
        assert_eq!(min.client.version, "");
        assert_eq!(min.pid, None);
        // A tool call, another op, or garbage is not a hello.
        assert!(parse_hello(r#"{"tool":"chart_get_context","args":{}}"#).is_none());
        assert!(parse_hello(r#"{"op":"bye","client":{"name":"x"}}"#).is_none());
        assert!(parse_hello("not json").is_none());
    }

    #[test]
    fn clients_are_listed_until_they_leave_and_the_last_is_remembered() {
        let mut r = Registry::default();
        let a = r
            .add(&hello("claude-code", "2.1.0", None), Some(42), 1_000)
            .unwrap();
        let b = r.add(&hello("x", "1", Some("Codex")), None, 2_000).unwrap();
        let s = r.snapshot();
        assert_eq!(s.clients.len(), 2);
        assert_eq!(s.clients[0].name, "claude-code");
        assert_eq!(s.clients[0].pid, Some(42), "the kernel's pid wins");
        assert_eq!(s.clients[1].name, "Codex", "the title is shown when sent");
        assert_eq!(s.clients[1].pid, Some(7));
        assert_eq!(s.last_seen, None);
        assert!(r.remove(a, 3_000));
        assert!(!r.remove(a, 3_100), "removed once");
        let s = r.snapshot();
        assert_eq!(s.clients.len(), 1);
        assert_eq!(
            s.last_seen,
            Some(LastSeen {
                client: "claude-code".into(),
                name: "claude-code".into(),
                version: "2.1.0".into(),
                at: 3_000
            })
        );
        assert!(r.remove(b, 4_000));
        assert_eq!(r.snapshot().last_seen.unwrap().name, "Codex");
        // Each client keeps its own last connection, newest first, by its clientInfo.name.
        let seen = r.snapshot().seen;
        assert_eq!(
            seen.iter().map(|s| s.client.as_str()).collect::<Vec<_>>(),
            ["x", "claude-code"]
        );
        assert_eq!(seen[0].name, "Codex");
        // A client that comes back and leaves again replaces its entry.
        let c = r
            .add(&hello("claude-code", "2.2.0", None), None, 5_000)
            .unwrap();
        assert_eq!(r.snapshot().clients[0].client, "claude-code");
        assert!(r.remove(c, 6_000));
        let seen = r.snapshot().seen;
        assert_eq!(seen.len(), 2);
        assert_eq!(
            (
                seen[0].client.as_str(),
                seen[0].version.as_str(),
                seen[0].at
            ),
            ("claude-code", "2.2.0", 6_000)
        );
        // Every change raised the revision; a refused remove did not.
        assert_eq!(r.snapshot().rev, 6);
    }

    #[test]
    fn a_refused_client_backs_off_and_an_unreachable_app_is_retried_soon() {
        use std::time::Duration;
        let mut wait = RETRY;
        let mut seen = vec![];
        for _ in 0..7 {
            wait = next_retry(true, wait);
            seen.push(wait.as_secs());
        }
        assert_eq!(seen, [6, 12, 24, 48, 60, 60, 60]);
        assert_eq!(next_retry(false, Duration::from_secs(60)), RETRY);
        assert!(REFUSED_LINE.ends_with('\n'));
        assert!(serde_json::from_str::<serde_json::Value>(REFUSED_LINE).is_ok());
    }

    #[cfg(unix)]
    mod held {
        use super::*;
        use std::sync::{Arc, Mutex};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::UnixStream;
        use tokio_util::sync::CancellationToken;

        /// One presence connection as `serve` handles it: peer check, hello, then `hold`.
        async fn serve_one(
            live: Arc<Live>,
            server: UnixStream,
            off: CancellationToken,
            seen: Arc<Mutex<Vec<(usize, u64)>>>,
        ) -> Held {
            let pid = same_user_peer(&server).expect("same user");
            assert_eq!(
                pid,
                Some(std::process::id()),
                "the kernel names our own process"
            );
            let (read, write) = server.into_split();
            let mut reader = tokio::io::BufReader::new(read);
            let mut line = String::new();
            tokio::io::AsyncBufReadExt::read_line(&mut reader, &mut line)
                .await
                .unwrap();
            let hello = parse_hello(&line).expect("a hello");
            live.hold(&hello, pid, reader, write, off, move |c| {
                seen.lock().unwrap().push((c.clients.len(), c.rev))
            })
            .await
        }

        async fn say_hello(client: &mut UnixStream) {
            let mut line = serde_json::to_string(&hello("claude-code", "2.1.0", None)).unwrap();
            line.push('\n');
            client.write_all(line.as_bytes()).await.unwrap();
        }

        async fn until(live: &Live, n: usize) {
            for _ in 0..200 {
                if live.snapshot().clients.len() == n {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            panic!("never reached {n} clients");
        }

        #[tokio::test]
        async fn listed_while_open_and_removed_at_eof() {
            let live = Arc::new(Live::default());
            let seen = Arc::new(Mutex::new(vec![]));
            let (mut client, server) = UnixStream::pair().unwrap();
            let task = tokio::spawn(serve_one(
                live.clone(),
                server,
                CancellationToken::new(),
                seen.clone(),
            ));
            say_hello(&mut client).await;
            until(&live, 1).await;
            let c = &live.snapshot().clients[0];
            assert_eq!(
                (c.name.as_str(), c.version.as_str()),
                ("claude-code", "2.1.0")
            );
            drop(client); // the MCP server exits
            assert_eq!(task.await.unwrap(), Held::Listed);
            let s = live.snapshot();
            assert!(s.clients.is_empty());
            assert_eq!(s.last_seen.unwrap().name, "claude-code");
            assert_eq!(*seen.lock().unwrap(), vec![(1, 1), (0, 2)]);
        }

        #[tokio::test]
        async fn snapshots_sent_on_changes_carry_increasing_revisions() {
            let live = Arc::new(Live::default());
            let off = CancellationToken::new();
            let seen = Arc::new(Mutex::new(vec![]));
            let mut tasks = vec![];
            let mut clients = vec![];
            for _ in 0..4 {
                let (mut client, server) = UnixStream::pair().unwrap();
                tasks.push(tokio::spawn(serve_one(
                    live.clone(),
                    server,
                    off.clone(),
                    seen.clone(),
                )));
                say_hello(&mut client).await;
                clients.push(client);
            }
            until(&live, 4).await;
            off.cancel(); // all leave together
            for t in tasks {
                assert_eq!(t.await.unwrap(), Held::Listed);
            }
            let seen = seen.lock().unwrap().clone();
            assert_eq!(seen.len(), 8);
            let mut revs: Vec<u64> = seen.iter().map(|s| s.1).collect();
            revs.sort_unstable();
            assert_eq!(
                revs,
                (1..=8).collect::<Vec<_>>(),
                "each change has its own revision"
            );
            // The snapshot with the highest revision is the final state: nobody listed.
            assert_eq!(seen.iter().max_by_key(|s| s.1).unwrap().0, 0);
            assert_eq!(live.snapshot().rev, 8);
        }

        #[tokio::test]
        async fn switching_access_off_drops_clients_and_closes_their_connections() {
            let live = Arc::new(Live::default());
            let off = CancellationToken::new();
            let seen = Arc::new(Mutex::new(vec![]));
            let (mut client, server) = UnixStream::pair().unwrap();
            let task = tokio::spawn(serve_one(live.clone(), server, off.clone(), seen));
            say_hello(&mut client).await;
            until(&live, 1).await;
            off.cancel();
            assert_eq!(task.await.unwrap(), Held::Listed);
            assert!(live.snapshot().clients.is_empty());
            // The MCP side sees the app close the connection (and will retry).
            let mut byte = [0u8; 1];
            assert_eq!(client.read(&mut byte).await.unwrap(), 0);
        }

        #[tokio::test]
        async fn a_full_list_refuses_with_a_reason_and_logs_again_after_dropping_below() {
            use std::sync::atomic::Ordering;
            let live = Arc::new(Live::default());
            let off = CancellationToken::new();
            for _ in 0..MAX_CLIENTS {
                live.registry
                    .lock()
                    .unwrap()
                    .add(&hello("c", "1", None), None, 0);
            }
            let seen = Arc::new(Mutex::new(vec![]));
            let (mut client, server) = UnixStream::pair().unwrap();
            let task = tokio::spawn(serve_one(live.clone(), server, off.clone(), seen.clone()));
            say_hello(&mut client).await;
            assert_eq!(task.await.unwrap(), Held::Refused);
            let mut answer = String::new();
            client.read_to_string(&mut answer).await.unwrap();
            assert_eq!(answer, REFUSED_LINE);
            assert!(live.full_logged.load(Ordering::Relaxed));
            // One client leaves: the list is below the cap, a later overload is logged again.
            let first = live.snapshot().clients[0].id;
            live.registry.lock().unwrap().remove(first, 1);
            let (mut client, server) = UnixStream::pair().unwrap();
            let task = tokio::spawn(serve_one(live.clone(), server, off.clone(), seen));
            say_hello(&mut client).await;
            until(&live, MAX_CLIENTS).await;
            drop(client);
            assert_eq!(task.await.unwrap(), Held::Listed);
            assert!(!live.full_logged.load(Ordering::Relaxed));
        }
    }

    #[test]
    fn the_list_is_capped_and_names_are_cleaned() {
        let mut r = Registry::default();
        for _ in 0..MAX_CLIENTS {
            assert!(r.add(&hello("c", "1", None), None, 0).is_some());
        }
        assert!(r.add(&hello("c", "1", None), None, 0).is_none());
        let mut r = Registry::default();
        let long = "n".repeat(500);
        let id = r
            .add(
                &hello(&format!("  {long}\u{7}"), &"9".repeat(100), None),
                None,
                0,
            )
            .unwrap();
        let c = &r.snapshot().clients[0];
        assert_eq!(c.id, id);
        assert_eq!(c.name.chars().count(), NAME_MAX_CHARS);
        assert_eq!(c.version.chars().count(), VERSION_MAX_CHARS);
        r.add(&hello(" \n ", "", Some("   ")), None, 0).unwrap();
        assert_eq!(r.snapshot().clients[1].name, "AI assistant");
    }
}
