//! Live candles. One reference-counted TOPIC per series, shared by every consumer (charts,
//! alerts), and one actor per exchange endpoint owning the WebSocket connection.
//!
//! Guarantees:
//! - one exchange subscription per series, whatever the number of consumers;
//! - unsubscribing lingers briefly, so rapid switching back and forth costs no churn;
//! - subscribe/unsubscribe frames are batched and paced inside each venue's message limits;
//! - a silent or failed connection is replaced, with jittered exponential backoff;
//! - after every (re)subscription the recent candles are re-read over REST, so a candle that
//!   closed while the stream was down still ends with the exchange's final values;
//! - bars are validated and never travel backwards past the previous candle.

use crate::model::{Bar, BarUpdate};
use crate::service::{HistoryRange, MarketService, SeriesKey};
use crate::wsproto::{Endpoint, Frame};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, mpsc};
use tokio::time::{sleep, sleep_until, Instant};
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

const LINGER: Duration = Duration::from_secs(20);
const IDLE_CLOSE: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const BACKOFF_MAX: Duration = Duration::from_secs(30);
const RESYNC_MAX_BARS: u32 = 1_000;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum StreamStatus {
    Connecting,
    Live,
    #[serde(rename_all = "camelCase")]
    Reconnecting {
        attempt: u32,
        retry_in_ms: u64,
        reason: String,
    },
}

#[derive(Clone, Debug)]
pub enum StreamEvent {
    Bar(BarUpdate),
    Status(StreamStatus),
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubStats {
    pub topics: usize,
    pub endpoints_connected: u64,
    pub connects: u64,
    pub disconnects: u64,
    pub frames_in: u64,
    pub bars_in: u64,
    pub bars_dropped: u64,
    pub server_errors: u64,
    pub resyncs: u64,
    pub refused: u64,
}

struct Topic {
    tx: broadcast::Sender<StreamEvent>,
    refs: usize,
    epoch: u64,
    last: Option<BarUpdate>,
    status: StreamStatus,
    cancel: CancellationToken,
}

enum Cmd {
    Add(SeriesKey),
    Remove(SeriesKey),
}

#[derive(Default)]
struct Counters {
    connected: AtomicU64,
    connects: AtomicU64,
    disconnects: AtomicU64,
    frames_in: AtomicU64,
    bars_in: AtomicU64,
    bars_dropped: AtomicU64,
    server_errors: AtomicU64,
    resyncs: AtomicU64,
    refused: AtomicU64,
}

pub struct HubInner {
    svc: Weak<MarketService>,
    topics: Mutex<HashMap<SeriesKey, Topic>>,
    endpoints: Mutex<HashMap<Endpoint, mpsc::UnboundedSender<Cmd>>>,
    counters: Counters,
}

pub struct Hub {
    inner: Arc<HubInner>,
}

/// A consumer's handle on a topic; dropping it releases the subscription.
pub struct Subscription {
    pub key: SeriesKey,
    pub rx: broadcast::Receiver<StreamEvent>,
    hub: Arc<HubInner>,
}

impl Drop for Subscription {
    fn drop(&mut self) {
        HubInner::release(&self.hub, &self.key);
    }
}

impl Hub {
    pub fn new(svc: Weak<MarketService>) -> Hub {
        Hub {
            inner: Arc::new(HubInner {
                svc,
                topics: Mutex::new(HashMap::new()),
                endpoints: Mutex::new(HashMap::new()),
                counters: Counters::default(),
            }),
        }
    }

    /// Subscribe to a series. Returns the handle, the latest known candle (if the topic was
    /// already live) and the topic's connection status.
    pub fn subscribe(
        &self,
        key: SeriesKey,
    ) -> Option<(Subscription, Option<BarUpdate>, StreamStatus)> {
        let endpoint = Endpoint::of(key.venue);
        endpoint.topic_id(key.venue, &key.symbol, key.tf)?;
        let mut topics = self.inner.topics.lock().unwrap();
        let (rx, last, status, fresh) = match topics.get_mut(&key) {
            Some(t) => {
                t.refs += 1;
                t.epoch += 1; // cancels a pending linger removal
                (t.tx.subscribe(), t.last, t.status.clone(), false)
            }
            None => {
                let on_endpoint = topics
                    .keys()
                    .filter(|k| Endpoint::of(k.venue) == endpoint)
                    .count();
                if on_endpoint >= endpoint.max_topics() {
                    tracing::warn!(endpoint = %endpoint.name(), limit = endpoint.max_topics(), "subscription refused: connection is full");
                    self.inner.counters.refused.fetch_add(1, Ordering::Relaxed);
                    return None;
                }
                let (tx, rx) = broadcast::channel(512);
                topics.insert(
                    key.clone(),
                    Topic {
                        tx,
                        refs: 1,
                        epoch: 0,
                        last: None,
                        status: StreamStatus::Connecting,
                        cancel: CancellationToken::new(),
                    },
                );
                (rx, None, StreamStatus::Connecting, true)
            }
        };
        drop(topics);
        if fresh {
            self.inner.send(endpoint, Cmd::Add(key.clone()));
        }
        Some((
            Subscription {
                key,
                rx,
                hub: self.inner.clone(),
            },
            last,
            status,
        ))
    }

    pub fn stats(&self) -> HubStats {
        let c = &self.inner.counters;
        HubStats {
            topics: self.inner.topics.lock().unwrap().len(),
            endpoints_connected: c.connected.load(Ordering::Relaxed),
            connects: c.connects.load(Ordering::Relaxed),
            disconnects: c.disconnects.load(Ordering::Relaxed),
            frames_in: c.frames_in.load(Ordering::Relaxed),
            bars_in: c.bars_in.load(Ordering::Relaxed),
            bars_dropped: c.bars_dropped.load(Ordering::Relaxed),
            server_errors: c.server_errors.load(Ordering::Relaxed),
            resyncs: c.resyncs.load(Ordering::Relaxed),
            refused: c.refused.load(Ordering::Relaxed),
        }
    }

    /// Series with at least one consumer (or still lingering).
    pub fn active_series(&self) -> Vec<SeriesKey> {
        self.inner.topics.lock().unwrap().keys().cloned().collect()
    }
}

impl HubInner {
    fn send(self: &Arc<Self>, endpoint: Endpoint, cmd: Cmd) {
        let mut eps = self.endpoints.lock().unwrap();
        let tx = eps.entry(endpoint).or_insert_with(|| {
            let (tx, rx) = mpsc::unbounded_channel();
            tokio::spawn(run_endpoint(endpoint, self.clone(), rx));
            tx
        });
        let _ = tx.send(cmd);
    }

    fn release(self: &Arc<Self>, key: &SeriesKey) {
        let epoch = {
            let mut topics = self.topics.lock().unwrap();
            let Some(t) = topics.get_mut(key) else { return };
            t.refs = t.refs.saturating_sub(1);
            if t.refs > 0 {
                return;
            }
            t.epoch += 1;
            t.epoch
        };
        let hub = self.clone();
        let key = key.clone();
        tokio::spawn(async move {
            sleep(LINGER).await;
            let removed = {
                let mut topics = hub.topics.lock().unwrap();
                match topics.get(&key) {
                    Some(t) if t.refs == 0 && t.epoch == epoch => {
                        t.cancel.cancel();
                        topics.remove(&key);
                        true
                    }
                    _ => false,
                }
            };
            if removed {
                hub.send(Endpoint::of(key.venue), Cmd::Remove(key));
            }
        });
    }

    fn set_status(&self, keys: impl Iterator<Item = SeriesKey>, status: StreamStatus) {
        let mut topics = self.topics.lock().unwrap();
        for k in keys {
            if let Some(t) = topics.get_mut(&k) {
                if t.status != status {
                    t.status = status.clone();
                    let _ = t.tx.send(StreamEvent::Status(status.clone()));
                }
            }
        }
    }

    /// Validate and publish one candle. `authoritative_forming` is false for REST resync
    /// bars, which must not overwrite a newer streamed value of the forming candle.
    fn deliver(&self, key: &SeriesKey, bar: Bar, closed: bool, authoritative_forming: bool) {
        let tf_ms = key.tf.nominal_ms();
        let ok = bar.is_valid() && (!key.tf.epoch_aligned() || bar.time % tf_ms == 0);
        let mut topics = self.topics.lock().unwrap();
        let Some(t) = topics.get_mut(key) else { return };
        if !ok {
            self.counters.bars_dropped.fetch_add(1, Ordering::Relaxed);
            tracing::warn!(?key, ?bar, "dropped invalid streamed bar");
            return;
        }
        let mut closed = closed;
        if let Some(last) = t.last {
            if bar.time < last.bar.time {
                // A late final value of an earlier candle: a revision, never a new tip.
                closed = true;
            } else if bar.time == last.bar.time && !authoritative_forming && !last.closed {
                return;
            }
        }
        self.counters.bars_in.fetch_add(1, Ordering::Relaxed);
        let update = BarUpdate { bar, closed };
        if t.last.is_none_or(|l| bar.time >= l.bar.time) {
            t.last = Some(update);
        }
        let _ = t.tx.send(StreamEvent::Bar(update));
    }

    /// Re-read the candles since the last one seen (or the last few) over REST.
    fn spawn_resync(self: &Arc<Self>, key: SeriesKey) {
        let Some(svc) = self.svc.upgrade() else {
            return;
        };
        let (since, cancel) = {
            let topics = self.topics.lock().unwrap();
            let Some(t) = topics.get(&key) else { return };
            (t.last.map(|l| l.bar.time), t.cancel.clone())
        };
        let hub = self.clone();
        self.counters.resyncs.fetch_add(1, Ordering::Relaxed);
        tokio::spawn(async move {
            let range = match since {
                Some(t) => HistoryRange {
                    from: Some(t),
                    to: None,
                    limit: Some(RESYNC_MAX_BARS),
                },
                None => HistoryRange {
                    from: None,
                    to: None,
                    limit: Some(3),
                },
            };
            let res = tokio::select! {
                r = svc.history_uncoalesced(&key, range, &cancel) => r,
                _ = cancel.cancelled() => return,
            };
            match res {
                Ok(h) => {
                    let n = h.bars.len();
                    for (i, b) in h.bars.into_iter().enumerate() {
                        hub.deliver(&key, b, i + 1 < n, false);
                    }
                }
                Err(e) => tracing::warn!(?key, %e, "stream resync failed"),
            }
        });
    }
}

fn jitter(max_ms: u64) -> u64 {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    if max_ms == 0 {
        0
    } else {
        n % max_ms
    }
}

fn backoff(attempt: u32) -> Duration {
    let base = Duration::from_millis(1_000u64.saturating_mul(1u64 << attempt.min(5)));
    let d = base.min(BACKOFF_MAX);
    d + Duration::from_millis(jitter(d.as_millis() as u64 / 2 + 1))
}

/// The actor of one endpoint. It owns at most one connection, holds it while any topic
/// wants it, and converges the exchange-side subscription set to the wanted set.
async fn run_endpoint(
    endpoint: Endpoint,
    hub: Arc<HubInner>,
    mut rx: mpsc::UnboundedReceiver<Cmd>,
) {
    let mut desired: HashMap<String, SeriesKey> = HashMap::new();
    let apply = |cmd: Cmd, desired: &mut HashMap<String, SeriesKey>| match cmd {
        Cmd::Add(k) => {
            if let Some(id) = endpoint.topic_id(k.venue, &k.symbol, k.tf) {
                desired.insert(id, k);
            }
        }
        Cmd::Remove(k) => {
            if let Some(id) = endpoint.topic_id(k.venue, &k.symbol, k.tf) {
                desired.remove(&id);
            }
        }
    };
    let mut attempt: u32 = 0;
    let mut next_id: u64 = 0;
    loop {
        while desired.is_empty() {
            match rx.recv().await {
                Some(cmd) => apply(cmd, &mut desired),
                None => return,
            }
        }
        hub.set_status(desired.values().cloned(), StreamStatus::Connecting);
        let connected = tokio::time::timeout(
            CONNECT_TIMEOUT,
            tokio_tungstenite::connect_async(endpoint.url()),
        )
        .await;
        let ws = match connected {
            Ok(Ok((ws, _))) => ws,
            other => {
                let reason = match other {
                    Ok(Err(e)) => e.to_string(),
                    _ => "connect timed out".to_string(),
                };
                attempt += 1;
                let wait = backoff(attempt);
                tracing::warn!(endpoint = %endpoint.name(), %reason, ?wait, "WebSocket connect failed");
                hub.set_status(
                    desired.values().cloned(),
                    StreamStatus::Reconnecting {
                        attempt,
                        retry_in_ms: wait.as_millis() as u64,
                        reason,
                    },
                );
                let until = Instant::now() + wait;
                loop {
                    tokio::select! {
                        _ = sleep_until(until) => break,
                        cmd = rx.recv() => match cmd { Some(c) => apply(c, &mut desired), None => return },
                    }
                }
                continue;
            }
        };
        hub.counters.connects.fetch_add(1, Ordering::Relaxed);
        hub.counters.connected.fetch_add(1, Ordering::Relaxed);
        tracing::info!(endpoint = %endpoint.name(), topics = desired.len(), "WebSocket connected");
        let (mut sink, mut stream) = ws.split();
        let connected_at = Instant::now();
        let mut active: HashSet<String> = HashSet::new();
        let mut outbox: VecDeque<String> = VecDeque::new();
        let mut next_send = Instant::now();
        let mut last_rx = Instant::now();
        let mut empty_since: Option<Instant> = None;
        let mut ops: VecDeque<Instant> = VecDeque::new();
        let mut live_announced = false;
        let heartbeat = endpoint.heartbeat();
        let mut next_beat = Instant::now()
            + heartbeat
                .as_ref()
                .map_or(Duration::from_secs(3600), |h| h.1);
        let mut converge = true;

        let reason: String = loop {
            if converge {
                converge = false;
                let want: HashSet<String> = desired.keys().cloned().collect();
                let mut add: Vec<String> = want.difference(&active).cloned().collect();
                let mut remove: Vec<String> = active.difference(&want).cloned().collect();
                add.sort();
                remove.sort();
                if let Some(limit) = endpoint.ops_per_hour() {
                    while ops
                        .front()
                        .is_some_and(|t| t.elapsed() > Duration::from_secs(3600))
                    {
                        ops.pop_front();
                    }
                    let needed = add.len().div_ceil(50) + remove.len().div_ceil(50);
                    if ops.len() + needed > limit - 20 {
                        // Out of subscription operations on this connection: a fresh one
                        // subscribes everything in one batched operation.
                        break "subscription operation budget reached; reconnecting".to_string();
                    }
                    if !remove.is_empty() && ops.len() + needed > limit / 2 {
                        // Spend the remaining budget on what matters: stale topics stay
                        // subscribed (their pushes are ignored) rather than unsubscribed.
                        remove.clear();
                    }
                }
                for f in endpoint.control_frames(&remove, false, &mut next_id) {
                    outbox.push_back(f);
                    ops.push_back(Instant::now());
                }
                for id in &remove {
                    active.remove(id);
                }
                for f in endpoint.control_frames(&add, true, &mut next_id) {
                    outbox.push_back(f);
                    ops.push_back(Instant::now());
                }
                for id in &add {
                    active.insert(id.clone());
                    if live_announced {
                        if let Some(k) = desired.get(id) {
                            hub.set_status(std::iter::once(k.clone()), StreamStatus::Live);
                            hub.spawn_resync(k.clone());
                        }
                    }
                }
                if desired.is_empty() {
                    empty_since.get_or_insert_with(Instant::now);
                } else {
                    empty_since = None;
                }
            }
            if !live_announced && outbox.is_empty() {
                live_announced = true;
                hub.set_status(desired.values().cloned(), StreamStatus::Live);
                for k in desired.values() {
                    hub.spawn_resync(k.clone());
                }
            }
            let watchdog = Instant::now() + Duration::from_secs(1);
            tokio::select! {
                msg = stream.next() => {
                    match msg {
                        Some(Ok(Message::Text(text))) => {
                            last_rx = Instant::now();
                            hub.counters.frames_in.fetch_add(1, Ordering::Relaxed);
                            match endpoint.parse(&text) {
                                Frame::Candles(rows) => {
                                    for (id, bar, closed) in rows {
                                        if let Some(k) = desired.get(&id) {
                                            hub.deliver(k, bar, closed, true);
                                        }
                                    }
                                }
                                Frame::Error(e) => {
                                    hub.counters.server_errors.fetch_add(1, Ordering::Relaxed);
                                    tracing::warn!(endpoint = %endpoint.name(), error = %e, "server reported an error");
                                }
                                Frame::Control => {}
                            }
                        }
                        Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) | Some(Ok(Message::Binary(_))) | Some(Ok(Message::Frame(_))) => {
                            last_rx = Instant::now();
                            // The library queued the pong; push it out now.
                            if let Err(e) = sink.flush().await { break format!("flush failed: {e}"); }
                        }
                        Some(Ok(Message::Close(frame))) => break format!("closed by server: {frame:?}"),
                        Some(Err(e)) => break format!("read error: {e}"),
                        None => break "stream ended".to_string(),
                    }
                }
                cmd = rx.recv() => match cmd {
                    Some(c) => {
                        apply(c, &mut desired);
                        // Take every command already queued (a watchlist adds hundreds at
                        // once), so they converge into a few batched frames, not one each.
                        while let Ok(c) = rx.try_recv() {
                            apply(c, &mut desired);
                        }
                        converge = true;
                    }
                    None => { let _ = sink.close().await; return; }
                },
                _ = sleep_until(next_send), if !outbox.is_empty() => {
                    let frame = outbox.pop_front().unwrap();
                    if let Err(e) = sink.send(Message::Text(frame.into())).await { break format!("send failed: {e}"); }
                    next_send = Instant::now() + endpoint.send_spacing();
                }
                _ = sleep_until(next_beat), if heartbeat.is_some() => {
                    let (frame, every) = heartbeat.clone().unwrap();
                    if let Err(e) = sink.send(Message::Text(frame.into())).await { break format!("heartbeat failed: {e}"); }
                    next_beat = Instant::now() + every;
                }
                _ = sleep_until(watchdog) => {
                    if last_rx.elapsed() > endpoint.idle_timeout() {
                        break format!("no data for {}s", last_rx.elapsed().as_secs());
                    }
                    if empty_since.is_some_and(|t| t.elapsed() > IDLE_CLOSE) && outbox.is_empty() {
                        let _ = sink.close().await;
                        hub.counters.connected.fetch_sub(1, Ordering::Relaxed);
                        tracing::info!(endpoint = %endpoint.name(), "WebSocket closed: no subscriptions left");
                        attempt = 0;
                        break String::new();
                    }
                }
            }
        };
        if reason.is_empty() {
            continue; // closed on purpose, nothing wanted
        }
        hub.counters.connected.fetch_sub(1, Ordering::Relaxed);
        hub.counters.disconnects.fetch_add(1, Ordering::Relaxed);
        if connected_at.elapsed() > Duration::from_secs(60) {
            attempt = 0;
        }
        attempt += 1;
        // The first retry after a healthy connection is quick; repeated failures back off.
        let wait = if attempt == 1 {
            Duration::from_millis(500 + jitter(1_000))
        } else {
            backoff(attempt - 1)
        };
        tracing::warn!(endpoint = %endpoint.name(), %reason, ?wait, "WebSocket disconnected");
        hub.set_status(
            desired.values().cloned(),
            StreamStatus::Reconnecting {
                attempt,
                retry_in_ms: wait.as_millis() as u64,
                reason,
            },
        );
        let until = Instant::now() + wait;
        loop {
            tokio::select! {
                _ = sleep_until(until) => break,
                cmd = rx.recv() => match cmd { Some(c) => apply(c, &mut desired), None => return },
            }
        }
    }
}
