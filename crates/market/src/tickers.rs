//! Watchlist quotes from each exchange's purpose-built ticker feed: the exchange's own 24h
//! figures, with no candles and no history requests.
//!
//! | Exchange | Feed | First figures for quiet instruments |
//! |---|---|---|
//! | Binance spot, USDⓈ-M, COIN-M | `!miniTicker@arr`: every symbol that changed, each second, one stream per market | the documented 24hr ticker REST snapshot, once per connection (and for symbols added later) |
//! | Bybit spot, linear, inverse | `tickers.{symbol}`: snapshot on subscribe, then deltas (spot: snapshots) | the subscribe snapshot |
//! | OKX (all markets, one public connection) | `tickers` channel per `instId` | pushed on subscribe |
//! | Hyperliquid perps / spot | `pac` / `sac`: every asset context, snapshot first, then diffs (base64 + raw DEFLATE) | the first message |
//!
//! Sources: Binance "All Market Mini Tickers Stream" (spot, USDⓈ-M, COIN-M) and "24hr Ticker
//! Price Change Statistics"; Bybit V5 "Ticker" and "Connect" (10 args per spot subscribe
//! request, 21,000-character args limit, ping every 20 s); OKX V5 overview (3 connection
//! requests / s per IP, 480 subscribe operations / hour per connection, 64 KB per request,
//! disconnect after 30 s without data); Hyperliquid "Subscriptions" and "Rate limits"
//! (1,000 subscriptions, 2,000 messages / min, 10 connections per IP). Behaviour checked
//! live on 2026-12-07: Bybit and OKX push on subscribe, including instruments that do not
//! trade; Binance arrays omit unchanged symbols; OKX rejects an instType-wide `tickers`
//! subscription (60018); Hyperliquid's first `pac`/`sac` message holds every asset.

use crate::http::num;
use crate::model::{Ticker, VenueId};
use crate::service::MarketService;
use crate::stream::StreamStatus;
use crate::venues::{bybit, hyperliquid};
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, watch};
use tokio::time::{sleep, sleep_until, Instant};
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

pub const OKX_PUBLIC_WS: &str = "wss://ws.okx.com/ws/v5/public";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const BACKOFF_MAX: Duration = Duration::from_secs(30);
/// The most per-symbol ticker topics one Bybit or OKX connection carries (neither
/// documents a count; Bybit's 21,000-character args limit allows about 1,000).
const MAX_SYMBOL_TOPICS: usize = 500;
/// A Binance futures snapshot covers every symbol (weight 40): at most one a minute for
/// symbols added to a watchlist after the connection's first snapshot.
const FUTURES_SNAPSHOT_EVERY: Duration = Duration::from_secs(60);

#[derive(Clone, Debug)]
pub enum TickerEvent {
    Tickers(Arc<Vec<(VenueId, String, Ticker)>>),
    Status(VenueId, StreamStatus),
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TickerStats {
    pub connections: u64,
    pub connects: u64,
    pub frames_in: u64,
    pub tickers_in: u64,
    pub subscribe_frames: u64,
    pub snapshots: u64,
    pub topics: u64,
}

#[derive(Default)]
struct Counters {
    connections: AtomicU64,
    connects: AtomicU64,
    frames_in: AtomicU64,
    tickers_in: AtomicU64,
    subscribe_frames: AtomicU64,
    snapshots: AtomicU64,
    topics: AtomicU64,
}

/// One connection's worth of ticker feed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Feed {
    Binance(VenueId),
    Bybit(VenueId),
    Okx,
    Hyperliquid,
}

impl Feed {
    fn of(v: VenueId) -> Feed {
        match v {
            VenueId::BinanceSpot | VenueId::BinanceUsdm | VenueId::BinanceCoinm => Feed::Binance(v),
            VenueId::BybitSpot | VenueId::BybitLinear | VenueId::BybitInverse => Feed::Bybit(v),
            VenueId::OkxSpot | VenueId::OkxSwap | VenueId::OkxFutures => Feed::Okx,
            VenueId::HyperliquidPerp | VenueId::HyperliquidSpot => Feed::Hyperliquid,
        }
    }

    fn covers(self, v: VenueId) -> bool {
        Feed::of(v) == self
    }

    fn url(self) -> &'static str {
        match self {
            Feed::Binance(VenueId::BinanceSpot) => {
                "wss://data-stream.binance.vision/stream?streams=!miniTicker@arr"
            }
            Feed::Binance(VenueId::BinanceUsdm) => {
                "wss://fstream.binance.com/market/stream?streams=!miniTicker@arr"
            }
            Feed::Binance(_) => "wss://dstream.binance.com/stream?streams=!miniTicker@arr",
            Feed::Bybit(VenueId::BybitSpot) => bybit::WS_SPOT,
            Feed::Bybit(VenueId::BybitLinear) => bybit::WS_LINEAR,
            Feed::Bybit(_) => bybit::WS_INVERSE,
            Feed::Okx => OKX_PUBLIC_WS,
            Feed::Hyperliquid => hyperliquid::WS,
        }
    }

    fn name(self) -> String {
        match self {
            Feed::Binance(v) | Feed::Bybit(v) => format!("{v} tickers"),
            Feed::Okx => "OKX tickers".into(),
            Feed::Hyperliquid => "Hyperliquid asset contexts".into(),
        }
    }

    fn heartbeat(self) -> Option<(&'static str, Duration)> {
        match self {
            // Binance pings us; tungstenite answers.
            Feed::Binance(_) => None,
            Feed::Bybit(_) => Some((r#"{"op":"ping"}"#, Duration::from_secs(20))),
            Feed::Okx => Some(("ping", Duration::from_secs(20))),
            Feed::Hyperliquid => Some((r#"{"method":"ping"}"#, Duration::from_secs(30))),
        }
    }

    fn send_spacing(self) -> Duration {
        match self {
            Feed::Hyperliquid => Duration::from_millis(60),
            _ => Duration::from_millis(150),
        }
    }
}

/// Which instruments are wanted, per venue.
type Wanted = Arc<HashMap<VenueId, HashSet<String>>>;

pub struct TickerFeeds {
    svc: Weak<MarketService>,
    tx: broadcast::Sender<TickerEvent>,
    wanted: watch::Sender<Wanted>,
    running: Mutex<HashSet<Feed>>,
    counters: Arc<Counters>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn backoff(attempt: u32) -> Duration {
    Duration::from_millis(1_000u64.saturating_mul(1u64 << attempt.min(5))).min(BACKOFF_MAX)
}

impl TickerFeeds {
    pub fn new(svc: Weak<MarketService>) -> Arc<TickerFeeds> {
        let (tx, _) = broadcast::channel(256);
        let (wanted, _) = watch::channel(Arc::new(HashMap::new()));
        Arc::new(TickerFeeds {
            svc,
            tx,
            wanted,
            running: Mutex::new(HashSet::new()),
            counters: Arc::new(Counters::default()),
        })
    }

    pub fn events(&self) -> broadcast::Receiver<TickerEvent> {
        self.tx.subscribe()
    }

    /// Stream exactly these instruments. Returns those that cannot be streamed (over a
    /// connection's topic limit).
    pub fn watch(
        self: &Arc<Self>,
        instruments: impl IntoIterator<Item = (VenueId, String)>,
    ) -> Vec<(VenueId, String)> {
        let mut map: HashMap<VenueId, HashSet<String>> = HashMap::new();
        let mut refused = Vec::new();
        let mut per_feed: HashMap<Feed, usize> = HashMap::new();
        for (v, s) in instruments {
            let f = Feed::of(v);
            if matches!(f, Feed::Bybit(_) | Feed::Okx) {
                let n = per_feed.entry(f).or_default();
                if *n >= MAX_SYMBOL_TOPICS {
                    refused.push((v, s));
                    continue;
                }
                *n += 1;
            }
            map.entry(v).or_default().insert(s);
        }
        let feeds: HashSet<Feed> = map.keys().map(|v| Feed::of(*v)).collect();
        self.wanted.send_replace(Arc::new(map));
        let mut running = self.running.lock().unwrap();
        for f in feeds {
            if running.insert(f) {
                let me = self.clone();
                tokio::spawn(async move { me.run(f).await });
            }
        }
        refused
    }

    pub fn stats(&self) -> TickerStats {
        let c = &self.counters;
        TickerStats {
            connections: c.connections.load(Ordering::Relaxed),
            connects: c.connects.load(Ordering::Relaxed),
            frames_in: c.frames_in.load(Ordering::Relaxed),
            tickers_in: c.tickers_in.load(Ordering::Relaxed),
            subscribe_frames: c.subscribe_frames.load(Ordering::Relaxed),
            snapshots: c.snapshots.load(Ordering::Relaxed),
            topics: c.topics.load(Ordering::Relaxed),
        }
    }

    fn wanted_of(&self, feed: Feed) -> HashMap<VenueId, HashSet<String>> {
        self.wanted
            .borrow()
            .iter()
            .filter(|(v, _)| feed.covers(**v))
            .map(|(v, s)| (*v, s.clone()))
            .collect()
    }

    fn status(&self, wanted: &HashMap<VenueId, HashSet<String>>, s: StreamStatus) {
        for v in wanted.keys() {
            let _ = self.tx.send(TickerEvent::Status(*v, s.clone()));
        }
    }

    fn emit(&self, rows: Vec<(VenueId, String, Ticker)>) {
        if rows.is_empty() {
            return;
        }
        self.counters
            .tickers_in
            .fetch_add(rows.len() as u64, Ordering::Relaxed);
        let _ = self.tx.send(TickerEvent::Tickers(Arc::new(rows)));
    }

    /// The actor of one feed: holds its connection while anything on it is wanted.
    async fn run(self: Arc<Self>, feed: Feed) {
        let mut rx = self.wanted.subscribe();
        let mut attempt = 0u32;
        loop {
            while self.wanted_of(feed).values().all(HashSet::is_empty) {
                if rx.changed().await.is_err() {
                    return;
                }
            }
            let wanted = self.wanted_of(feed);
            self.status(&wanted, StreamStatus::Connecting);
            let connected = tokio::time::timeout(
                CONNECT_TIMEOUT,
                tokio_tungstenite::connect_async(feed.url()),
            )
            .await;
            let reason = match connected {
                Ok(Ok((ws, _))) => {
                    self.counters.connects.fetch_add(1, Ordering::Relaxed);
                    self.counters.connections.fetch_add(1, Ordering::Relaxed);
                    tracing::info!(feed = %feed.name(), "ticker feed connected");
                    let started = Instant::now();
                    let r = self.session(feed, ws, &mut rx).await;
                    self.counters.connections.fetch_sub(1, Ordering::Relaxed);
                    if started.elapsed() > Duration::from_secs(60) {
                        attempt = 0;
                    }
                    match r {
                        None => continue, // nothing wanted any more: closed cleanly
                        Some(reason) => reason,
                    }
                }
                Ok(Err(e)) => e.to_string(),
                Err(_) => "connect timed out".into(),
            };
            attempt += 1;
            let wait = backoff(attempt);
            tracing::warn!(feed = %feed.name(), %reason, ?wait, "ticker feed disconnected");
            self.status(
                &self.wanted_of(feed),
                StreamStatus::Reconnecting {
                    attempt,
                    retry_in_ms: wait.as_millis() as u64,
                    reason,
                },
            );
            sleep(wait).await;
        }
    }

    /// One connection. Returns `None` when closed because nothing is wanted, otherwise the
    /// reason it ended.
    async fn session(
        &self,
        feed: Feed,
        ws: tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        rx: &mut watch::Receiver<Wanted>,
    ) -> Option<String> {
        let (mut sink, mut stream) = ws.split();
        let mut state = SessionState::new(feed);
        let mut outbox: VecDeque<String> = VecDeque::new();
        let mut next_send = Instant::now();
        let mut last_rx = Instant::now();
        let mut ops_hour: VecDeque<Instant> = VecDeque::new();
        let beat = feed.heartbeat();
        let mut next_beat = Instant::now() + beat.map_or(Duration::from_secs(3600), |b| b.1);
        let mut converge = true;
        let mut live = false;
        let cancel = CancellationToken::new();
        let _guard = cancel.clone().drop_guard();
        let (snap_tx, mut snap_rx) =
            tokio::sync::mpsc::unbounded_channel::<Vec<(VenueId, String, Ticker)>>();
        let mut snapshot_due: Option<(VenueId, Option<Vec<String>>)> = None;
        let mut last_futures_snapshot: HashMap<VenueId, Instant> = HashMap::new();
        let mut deferred_snapshot: Option<(VenueId, Instant)> = None;

        loop {
            if converge {
                converge = false;
                let wanted = self.wanted_of(feed);
                if wanted.values().all(HashSet::is_empty) {
                    let _ = sink.close().await;
                    return None;
                }
                let (frames, added) = state.converge(&wanted);
                for f in frames {
                    outbox.push_back(f);
                    if feed == Feed::Okx {
                        ops_hour.push_back(Instant::now());
                    }
                }
                while ops_hour
                    .front()
                    .is_some_and(|t| t.elapsed() > Duration::from_secs(3600))
                {
                    ops_hour.pop_front();
                }
                if ops_hour.len() > 460 {
                    return Some(
                        "OKX subscription budget for this connection reached; reconnecting".into(),
                    );
                }
                self.counters
                    .topics
                    .store(state.topic_count() as u64, Ordering::Relaxed);
                // Binance: the stream only carries symbols that change, so a newly watched
                // symbol gets the figures this connection already holds (from its snapshot
                // and every array since: they cover every symbol, watched or not). Only a
                // symbol never seen on this connection needs the REST snapshot.
                if let Feed::Binance(v) = feed {
                    let (known, added): (Vec<String>, Vec<String>) = added
                        .into_iter()
                        .partition(|s| state.partial.contains_key(&(v, s.clone())));
                    self.emit(
                        known
                            .into_iter()
                            .map(|s| {
                                let t = state.partial[&(v, s.clone())];
                                (v, s, t)
                            })
                            .collect(),
                    );
                    if !added.is_empty() {
                        let spot = v == VenueId::BinanceSpot;
                        let allowed = spot
                            || last_futures_snapshot
                                .get(&v)
                                .is_none_or(|t| t.elapsed() >= FUTURES_SNAPSHOT_EVERY);
                        if allowed {
                            last_futures_snapshot.insert(v, Instant::now());
                            snapshot_due = Some((
                                v,
                                if spot && added.len() <= 100 {
                                    Some(added)
                                } else {
                                    None
                                },
                            ));
                        } else {
                            // Within the minute of the last full snapshot: take the next one
                            // when the minute is up (the stream may fill these in first).
                            deferred_snapshot = last_futures_snapshot
                                .get(&v)
                                .map(|t| (v, *t + FUTURES_SNAPSHOT_EVERY));
                        }
                    }
                }
                if !live && outbox.is_empty() {
                    live = true;
                    self.status(&wanted, StreamStatus::Live);
                }
            }
            if let Some((v, symbols)) = snapshot_due.take() {
                if let Some(svc) = self.svc.upgrade() {
                    let tx = snap_tx.clone();
                    let cancel = cancel.clone();
                    self.counters.snapshots.fetch_add(1, Ordering::Relaxed);
                    tokio::spawn(async move {
                        match svc
                            .venues
                            .binance
                            .tickers_24h(&svc.http, v, symbols.as_deref(), &cancel)
                            .await
                        {
                            Ok(rows) => {
                                let _ = tx.send(rows.into_iter().map(|(s, t)| (v, s, t)).collect());
                            }
                            Err(e) => {
                                tracing::warn!(venue = %v, error = %e, "24hr ticker snapshot failed")
                            }
                        }
                    });
                }
            }
            if !live && outbox.is_empty() {
                live = true;
                self.status(&self.wanted_of(feed), StreamStatus::Live);
            }
            let watchdog = Instant::now() + Duration::from_secs(1);
            tokio::select! {
                msg = stream.next() => match msg {
                    Some(Ok(Message::Text(text))) => {
                        last_rx = Instant::now();
                        self.counters.frames_in.fetch_add(1, Ordering::Relaxed);
                        let wanted = self.wanted.borrow().clone();
                        match state.parse(&text, &wanted) {
                            Parsed::Rows(rows) => self.emit(rows),
                            Parsed::Error(e) => tracing::warn!(feed = %feed.name(), error = %e, "ticker feed reported an error"),
                            Parsed::NeedUniverse => {
                                if let Some(svc) = self.svc.upgrade() {
                                    if state.universe_stale() {
                                        match svc.venues.hyperliquid.perp_universes(&svc.http, &cancel).await {
                                            Ok(u) => state.set_universes(u),
                                            Err(e) => tracing::warn!(error = %e, "Hyperliquid perp universes unavailable"),
                                        }
                                    }
                                    // Re-read the snapshot with the names now known.
                                    if let Parsed::Rows(rows) = state.parse(&text, &wanted) {
                                        self.emit(rows);
                                    }
                                }
                            }
                            Parsed::Nothing => {}
                        }
                    }
                    Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) | Some(Ok(Message::Binary(_))) | Some(Ok(Message::Frame(_))) => {
                        last_rx = Instant::now();
                        if let Err(e) = sink.flush().await { return Some(format!("flush failed: {e}")); }
                    }
                    Some(Ok(Message::Close(f))) => return Some(format!("closed by server: {f:?}")),
                    Some(Err(e)) => return Some(format!("read error: {e}")),
                    None => return Some("stream ended".into()),
                },
                Some(rows) = snap_rx.recv() => {
                    let wanted = self.wanted.borrow().clone();
                    let mut out = Vec::new();
                    for (v, s, t) in rows {
                        // Keep whichever is newer: the snapshot or a stream array since.
                        let key = (v, s);
                        if state.partial.get(&key).is_some_and(|old| old.time > t.time) {
                            continue;
                        }
                        state.partial.insert(key.clone(), t);
                        if wanted.get(&v).is_some_and(|w| w.contains(&key.1)) {
                            out.push((v, key.1, t));
                        }
                    }
                    self.emit(out);
                }
                changed = rx.changed() => {
                    if changed.is_err() { return None; }
                    converge = true;
                }
                _ = sleep_until(next_send), if !outbox.is_empty() => {
                    let f = outbox.pop_front().unwrap();
                    self.counters.subscribe_frames.fetch_add(1, Ordering::Relaxed);
                    if let Err(e) = sink.send(Message::Text(f.into())).await { return Some(format!("send failed: {e}")); }
                    next_send = Instant::now() + feed.send_spacing();
                }
                _ = sleep_until(next_beat), if beat.is_some() => {
                    let (frame, every) = beat.unwrap();
                    if let Err(e) = sink.send(Message::Text(frame.into())).await { return Some(format!("heartbeat failed: {e}")); }
                    next_beat = Instant::now() + every;
                }
                _ = sleep_until(deferred_snapshot.map_or(watchdog, |d| d.1)), if deferred_snapshot.is_some() => {
                    let (v, _) = deferred_snapshot.take().unwrap();
                    // Only if a watched symbol still has no figures (a snapshot in flight
                    // or the stream may have supplied them meanwhile).
                    let missing = self
                        .wanted_of(feed)
                        .get(&v)
                        .is_some_and(|w| w.iter().any(|s| !state.partial.contains_key(&(v, s.clone()))));
                    if missing {
                        last_futures_snapshot.insert(v, Instant::now());
                        snapshot_due = Some((v, None));
                    }
                }
                _ = sleep_until(watchdog) => {
                    if last_rx.elapsed() > Duration::from_secs(60) {
                        return Some(format!("no data for {}s", last_rx.elapsed().as_secs()));
                    }
                }
            }
        }
    }
}

enum Parsed {
    Rows(Vec<(VenueId, String, Ticker)>),
    Error(String),
    /// Hyperliquid named a perp asset position we cannot map yet.
    NeedUniverse,
    Nothing,
}

/// Per-connection subscription state and partial tickers (deltas and diffs merge into it).
struct SessionState {
    feed: Feed,
    /// Subscribed topics: per-symbol feeds (venue, symbol); Hyperliquid: "pac"/"sac".
    active: HashSet<(VenueId, String)>,
    partial: HashMap<(VenueId, String), Ticker>,
    next_id: u64,
    /// Hyperliquid: perp universes by dex name ("" is the first dex).
    universes: HashMap<String, Vec<String>>,
    universes_at: Option<Instant>,
}

fn f(v: &Value, k: &str) -> Option<f64> {
    v.get(k).and_then(num)
}

impl SessionState {
    fn new(feed: Feed) -> SessionState {
        SessionState {
            feed,
            active: HashSet::new(),
            partial: HashMap::new(),
            next_id: 0,
            universes: HashMap::new(),
            universes_at: None,
        }
    }

    fn topic_count(&self) -> usize {
        self.active.len()
    }

    /// Frames that bring the exchange-side subscriptions to `wanted`, and the instruments
    /// newly wanted (for a Binance snapshot).
    fn converge(
        &mut self,
        wanted: &HashMap<VenueId, HashSet<String>>,
    ) -> (Vec<String>, Vec<String>) {
        match self.feed {
            Feed::Binance(v) => {
                // One all-market stream (in the URL); nothing to subscribe.
                let want: HashSet<(VenueId, String)> = wanted
                    .get(&v)
                    .into_iter()
                    .flatten()
                    .map(|s| (v, s.clone()))
                    .collect();
                let added: Vec<String> = want
                    .difference(&self.active)
                    .map(|(_, s)| s.clone())
                    .collect();
                self.active = want;
                (Vec::new(), added)
            }
            Feed::Hyperliquid => {
                let mut want = HashSet::new();
                for (v, syms) in wanted {
                    if syms.is_empty() {
                        continue;
                    }
                    let ch = if *v == VenueId::HyperliquidPerp {
                        "pac"
                    } else {
                        "sac"
                    };
                    want.insert((*v, ch.to_string()));
                }
                let mut frames = Vec::new();
                for (_, ch) in want.difference(&self.active) {
                    frames.push(
                        json!({"method": "subscribe", "subscription": {"type": ch}}).to_string(),
                    );
                }
                for (_, ch) in self.active.difference(&want) {
                    frames.push(
                        json!({"method": "unsubscribe", "subscription": {"type": ch}}).to_string(),
                    );
                }
                self.active = want;
                (frames, Vec::new())
            }
            Feed::Bybit(_) | Feed::Okx => {
                let want: HashSet<(VenueId, String)> = wanted
                    .iter()
                    .flat_map(|(v, s)| s.iter().map(move |x| (*v, x.clone())))
                    .collect();
                let mut add: Vec<_> = want.difference(&self.active).cloned().collect();
                let mut remove: Vec<_> = self.active.difference(&want).cloned().collect();
                add.sort();
                remove.sort();
                let mut frames = Vec::new();
                for (list, op) in [(&remove, "unsubscribe"), (&add, "subscribe")] {
                    let batch = if self.feed == Feed::Okx { 50 } else { 10 };
                    for chunk in list.chunks(batch) {
                        self.next_id += 1;
                        let frame = if self.feed == Feed::Okx {
                            json!({"id": self.next_id.to_string(), "op": op, "args": chunk.iter().map(|(_, s)| json!({"channel": "tickers", "instId": s})).collect::<Vec<_>>()})
                        } else {
                            json!({"req_id": self.next_id.to_string(), "op": op, "args": chunk.iter().map(|(_, s)| format!("tickers.{s}")).collect::<Vec<_>>()})
                        };
                        frames.push(frame.to_string());
                    }
                }
                for k in &remove {
                    self.partial.remove(k);
                }
                self.active = want;
                (frames, Vec::new())
            }
        }
    }

    fn parse(&mut self, text: &str, wanted: &HashMap<VenueId, HashSet<String>>) -> Parsed {
        if text == "pong" {
            return Parsed::Nothing;
        }
        let Ok(v) = serde_json::from_str::<Value>(text) else {
            return Parsed::Nothing;
        };
        let is_wanted = |venue: VenueId, s: &str| wanted.get(&venue).is_some_and(|w| w.contains(s));
        match self.feed {
            Feed::Binance(venue) => {
                let coin_m = venue == VenueId::BinanceCoinm;
                let arr = v.get("data").unwrap_or(&v);
                let mut rows = Vec::new();
                for t in arr.as_array().into_iter().flatten() {
                    let (Some(s), Some(last)) = (t.get("s").and_then(Value::as_str), f(t, "c"))
                    else {
                        continue;
                    };
                    let open = f(t, "o");
                    let ticker = Ticker {
                        last,
                        reference: open,
                        change: open.filter(|o| *o > 0.0).map(|o| last / o - 1.0),
                        high: f(t, "h"),
                        low: f(t, "l"),
                        // COIN-M: `v` counts contracts, `q` is the base asset.
                        base_volume: if coin_m { f(t, "q") } else { f(t, "v") },
                        quote_volume: if coin_m { None } else { f(t, "q") },
                        time: t.get("E").and_then(Value::as_i64).unwrap_or_else(now_ms),
                    };
                    // Every symbol is kept, watched or not: a symbol watched later starts
                    // from these figures without another snapshot.
                    self.partial.insert((venue, s.to_string()), ticker);
                    if is_wanted(venue, s) {
                        rows.push((venue, s.to_string(), ticker));
                    }
                }
                Parsed::Rows(rows)
            }
            Feed::Bybit(venue) => {
                if v.get("op").is_some() {
                    if v.get("success").and_then(Value::as_bool) == Some(false) {
                        return Parsed::Error(
                            v.get("ret_msg").map(|m| m.to_string()).unwrap_or_default(),
                        );
                    }
                    return Parsed::Nothing;
                }
                let Some(d) = v.get("data") else {
                    return Parsed::Nothing;
                };
                let Some(s) = d.get("symbol").and_then(Value::as_str) else {
                    return Parsed::Nothing;
                };
                let snapshot = v.get("type").and_then(Value::as_str) == Some("snapshot");
                let key = (venue, s.to_string());
                let t = self.partial.entry(key.clone()).or_default();
                if snapshot {
                    *t = Ticker::default();
                }
                let inverse = venue == VenueId::BybitInverse;
                if let Some(x) = f(d, "lastPrice") {
                    t.last = x;
                }
                if let Some(x) = f(d, "prevPrice24h") {
                    t.reference = Some(x);
                }
                if let Some(x) = f(d, "price24hPcnt") {
                    t.change = Some(x);
                }
                if let Some(x) = f(d, "highPrice24h") {
                    t.high = Some(x);
                }
                if let Some(x) = f(d, "lowPrice24h") {
                    t.low = Some(x);
                }
                // Inverse contracts: `volume24h` counts USD contracts, `turnover24h` the coin.
                if let Some(x) = f(d, "volume24h") {
                    if inverse {
                        t.quote_volume = Some(x)
                    } else {
                        t.base_volume = Some(x)
                    }
                }
                if let Some(x) = f(d, "turnover24h") {
                    if inverse {
                        t.base_volume = Some(x)
                    } else {
                        t.quote_volume = Some(x)
                    }
                }
                t.time = v.get("ts").and_then(Value::as_i64).unwrap_or_else(now_ms);
                if t.last > 0.0 && is_wanted(venue, s) {
                    return Parsed::Rows(vec![(venue, s.to_string(), *t)]);
                }
                Parsed::Nothing
            }
            Feed::Okx => {
                if let Some(ev) = v.get("event").and_then(Value::as_str) {
                    if ev == "error" {
                        return Parsed::Error(format!(
                            "{} {}",
                            v.get("code").map(|c| c.to_string()).unwrap_or_default(),
                            v.get("msg").map(|m| m.to_string()).unwrap_or_default()
                        ));
                    }
                    return Parsed::Nothing;
                }
                let mut rows = Vec::new();
                for d in v
                    .get("data")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let (Some(s), Some(last)) =
                        (d.get("instId").and_then(Value::as_str), f(d, "last"))
                    else {
                        continue;
                    };
                    let venue = match d.get("instType").and_then(Value::as_str) {
                        Some("SPOT") => VenueId::OkxSpot,
                        Some("SWAP") => VenueId::OkxSwap,
                        Some("FUTURES") => VenueId::OkxFutures,
                        _ => continue,
                    };
                    if !is_wanted(venue, s) {
                        continue;
                    }
                    let open = f(d, "open24h");
                    let spot = venue == VenueId::OkxSpot;
                    rows.push((
                        venue,
                        s.to_string(),
                        Ticker {
                            last,
                            reference: open,
                            change: open.filter(|o| *o > 0.0).map(|o| last / o - 1.0),
                            high: f(d, "high24h"),
                            low: f(d, "low24h"),
                            // Spot: `vol24h` base, `volCcy24h` quote. Swaps and futures:
                            // `vol24h` counts contracts and `volCcy24h` is the base coin.
                            base_volume: if spot {
                                f(d, "vol24h")
                            } else {
                                f(d, "volCcy24h")
                            },
                            quote_volume: if spot { f(d, "volCcy24h") } else { None },
                            time: d
                                .get("ts")
                                .and_then(num)
                                .map(|x| x as i64)
                                .unwrap_or_else(now_ms),
                        },
                    ));
                }
                Parsed::Rows(rows)
            }
            Feed::Hyperliquid => {
                let channel = v.get("channel").and_then(Value::as_str).unwrap_or("");
                if channel != "pac" && channel != "sac" {
                    if channel == "error" {
                        return Parsed::Error(
                            v.get("data").map(|d| d.to_string()).unwrap_or_default(),
                        );
                    }
                    return Parsed::Nothing;
                }
                let Some(data) = v.get("data").and_then(Value::as_str).and_then(inflate) else {
                    return Parsed::Error(format!("{channel}: payload could not be decoded"));
                };
                let now = now_ms();
                let mut rows = Vec::new();
                let mut merge =
                    |venue: VenueId,
                     name: &str,
                     ctx: &Value,
                     rows: &mut Vec<(VenueId, String, Ticker)>| {
                        let key = (venue, name.to_string());
                        let t = self.partial.entry(key).or_default();
                        if let Some(x) = f(ctx, "markPx") {
                            t.last = x;
                        }
                        if let Some(x) = f(ctx, "prevDayPx") {
                            t.reference = (x > 0.0).then_some(x);
                        }
                        if let Some(x) = f(ctx, "dayBaseVlm") {
                            t.base_volume = Some(x);
                        }
                        if let Some(x) = f(ctx, "dayNtlVlm") {
                            t.quote_volume = Some(x);
                        }
                        t.change = t
                            .reference
                            .filter(|r| *r > 0.0 && t.last > 0.0)
                            .map(|r| t.last / r - 1.0);
                        t.time = now;
                        if t.last > 0.0 && wanted.get(&venue).is_some_and(|w| w.contains(name)) {
                            rows.push((venue, name.to_string(), *t));
                        }
                    };
                if channel == "sac" {
                    for (name, ctx) in data.as_object().into_iter().flatten() {
                        merge(VenueId::HyperliquidSpot, name, ctx, &mut rows);
                    }
                    return Parsed::Rows(rows);
                }
                // pac: [[dex, [ctx by universe position]], …]
                for pair in data.as_array().into_iter().flatten() {
                    let dex = pair.get(0).and_then(Value::as_str).unwrap_or("");
                    let ctxs = pair
                        .get(1)
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let Some(names) = self.universes.get(dex).cloned() else {
                        return Parsed::NeedUniverse;
                    };
                    if ctxs.len() > names.len() {
                        return Parsed::NeedUniverse;
                    }
                    for (i, ctx) in ctxs.iter().enumerate() {
                        if ctx.as_object().is_some_and(|o| o.is_empty()) {
                            continue;
                        }
                        merge(VenueId::HyperliquidPerp, &names[i], ctx, &mut rows);
                    }
                }
                Parsed::Rows(rows)
            }
        }
    }

    fn universe_stale(&self) -> bool {
        self.universes_at
            .is_none_or(|t| t.elapsed() > Duration::from_secs(60))
    }

    /// Hyperliquid: name each dex's universe ("" for the first; HIP-3 assets carry `dex:`).
    fn set_universes(&mut self, universes: Vec<Vec<String>>) {
        self.universes_at = Some(Instant::now());
        self.universes.clear();
        for names in universes {
            let dex = names
                .iter()
                .find_map(|n| n.split_once(':').map(|(d, _)| d.to_string()))
                .unwrap_or_default();
            self.universes.insert(dex, names);
        }
    }
}

/// Hyperliquid `pac`/`sac` payloads: base64 of raw DEFLATE of JSON.
fn inflate(b64: &str) -> Option<Value> {
    let raw = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    let mut out = String::new();
    flate2::read::DeflateDecoder::new(&raw[..])
        .read_to_string(&mut out)
        .ok()?;
    serde_json::from_str(&out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;

    fn wanted(v: VenueId, syms: &[&str]) -> HashMap<VenueId, HashSet<String>> {
        HashMap::from([(v, syms.iter().map(|s| s.to_string()).collect())])
    }

    #[test]
    fn binance_mini_ticker_array_keeps_only_wanted_symbols() {
        let mut st = SessionState::new(Feed::Binance(VenueId::BinanceUsdm));
        let text = r#"{"stream":"!miniTicker@arr","data":[{"e":"24hrMiniTicker","E":5,"s":"BTCUSDT","c":"110","o":"100","h":"120","l":"90","v":"2","q":"220"},{"s":"ETHUSDT","c":"1","o":"1","h":"1","l":"1","v":"1","q":"1"}]}"#;
        let Parsed::Rows(rows) = st.parse(text, &wanted(VenueId::BinanceUsdm, &["BTCUSDT"])) else {
            panic!()
        };
        assert_eq!(rows.len(), 1);
        let t = rows[0].2;
        assert!((t.change.unwrap() - 0.1).abs() < 1e-12);
        assert_eq!(
            (t.base_volume, t.quote_volume, t.time),
            (Some(2.0), Some(220.0), 5)
        );
    }

    #[test]
    fn bybit_delta_merges_into_the_snapshot() {
        let mut st = SessionState::new(Feed::Bybit(VenueId::BybitLinear));
        let w = wanted(VenueId::BybitLinear, &["BTCUSDT"]);
        st.parse(r#"{"topic":"tickers.BTCUSDT","type":"snapshot","ts":1,"data":{"symbol":"BTCUSDT","lastPrice":"100","prevPrice24h":"90","price24hPcnt":"0.111","highPrice24h":"101","lowPrice24h":"89","volume24h":"5","turnover24h":"500"}}"#, &w);
        let Parsed::Rows(rows) = st.parse(r#"{"topic":"tickers.BTCUSDT","type":"delta","ts":2,"data":{"symbol":"BTCUSDT","lastPrice":"102"}}"#, &w) else { panic!() };
        let t = rows[0].2;
        assert_eq!(
            (t.last, t.reference, t.high, t.quote_volume),
            (102.0, Some(90.0), Some(101.0), Some(500.0))
        );
    }

    #[test]
    fn okx_derivative_volume_is_the_coin_and_turnover_is_not_invented() {
        let mut st = SessionState::new(Feed::Okx);
        let w = wanted(VenueId::OkxSwap, &["BTC-USDT-SWAP"]);
        let Parsed::Rows(rows) = st.parse(r#"{"arg":{"channel":"tickers","instId":"BTC-USDT-SWAP"},"data":[{"instType":"SWAP","instId":"BTC-USDT-SWAP","last":"110","open24h":"100","high24h":"111","low24h":"99","vol24h":"1000","volCcy24h":"10","ts":"7"}]}"#, &w) else { panic!() };
        let t = rows[0].2;
        assert_eq!(
            (t.base_volume, t.quote_volume, t.time),
            (Some(10.0), None, 7)
        );
    }

    #[test]
    fn hyperliquid_pac_maps_positions_to_names_and_merges_diffs() {
        let mut st = SessionState::new(Feed::Hyperliquid);
        let w = wanted(VenueId::HyperliquidPerp, &["ETH", "xyz:TSLA"]);
        let enc = |j: &str| {
            let mut e =
                flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
            e.write_all(j.as_bytes()).unwrap();
            base64::engine::general_purpose::STANDARD.encode(e.finish().unwrap())
        };
        let first = json!({"channel": "pac", "data": enc(r#"[["",[{"markPx":"1","prevDayPx":"1"},{"markPx":"110","prevDayPx":"100","dayNtlVlm":"5"}]],["xyz",[{"markPx":"200","prevDayPx":"0.0"}]]]"#)}).to_string();
        assert!(matches!(st.parse(&first, &w), Parsed::NeedUniverse));
        st.set_universes(vec![
            vec!["BTC".into(), "ETH".into()],
            vec!["xyz:TSLA".into()],
        ]);
        let Parsed::Rows(rows) = st.parse(&first, &w) else {
            panic!()
        };
        assert_eq!(rows.len(), 2);
        let eth = rows.iter().find(|r| r.1 == "ETH").unwrap().2;
        assert!((eth.change.unwrap() - 0.1).abs() < 1e-12);
        let tsla = rows.iter().find(|r| r.1 == "xyz:TSLA").unwrap().2;
        assert_eq!(tsla.change, None); // no previous-day price yet: no change invented
        let diff =
            json!({"channel": "pac", "data": enc(r#"[["",[{},{"markPx":"121"}]]]"#)}).to_string();
        let Parsed::Rows(rows) = st.parse(&diff, &w) else {
            panic!()
        };
        assert_eq!((rows[0].2.last, rows[0].2.quote_volume), (121.0, Some(5.0)));
    }

    #[test]
    fn okx_subscriptions_are_batched_and_diffed() {
        let mut st = SessionState::new(Feed::Okx);
        let many: Vec<String> = (0..120).map(|i| format!("X{i}-USDT")).collect();
        let w = HashMap::from([(
            VenueId::OkxSpot,
            many.iter().cloned().collect::<HashSet<_>>(),
        )]);
        let (frames, _) = st.converge(&w);
        assert_eq!(frames.len(), 3); // 50 + 50 + 20
        let (frames, _) = st.converge(&w);
        assert!(frames.is_empty());
    }
}
