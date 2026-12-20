//! The facade the desktop app talks to: instruments, history pages, live candle streams,
//! request cancellation and network statistics.

use crate::error::{MarketError, Result};
use crate::http::Http;
use crate::model::{Bar, Instrument, VenueId};
use crate::stream::{Hub, HubStats};
use crate::timeframe::Timeframe;
use crate::venues::{now_ms, Venues};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// The most bars one history call may return (bounds memory per call; the chart pages).
pub const MAX_BARS_PER_CALL: u32 = 20_000;
const INSTRUMENTS_TTL: Duration = Duration::from_secs(30 * 60);

/// A series: one instrument at one timeframe.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct SeriesKey {
    pub venue: VenueId,
    pub symbol: String,
    pub tf: Timeframe,
}

/// Which bars to return. `to` is an inclusive upper bound on open time (now when absent),
/// `from` an inclusive lower bound; `limit` caps the count, keeping the NEWEST bars.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct HistoryRange {
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub limit: Option<u32>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub bars: Vec<Bar>,
    /// The exchange has nothing older than the oldest bar returned.
    pub exhausted: bool,
}

type SharedHistory = Shared<BoxFuture<'static, Result<History>>>;

#[derive(Default)]
struct InstrumentSlot {
    list: Option<(Instant, Arc<Vec<Instrument>>)>,
}

pub struct MarketService {
    pub http: Http,
    pub venues: Venues,
    pub hub: Hub,
    /// Watchlist quotes from the exchanges' ticker feeds.
    pub tickers: Arc<crate::tickers::TickerFeeds>,
    instruments: HashMap<VenueId, tokio::sync::Mutex<InstrumentSlot>>,
    inflight: Mutex<HashMap<(SeriesKey, HistoryRange), SharedHistory>>,
    series_tokens: Mutex<HashMap<SeriesKey, CancellationToken>>,
    pub dropped_bars: AtomicU64,
    pub history_calls: AtomicU64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GateSnapshot {
    pub name: String,
    pub used: u32,
    pub capacity: u32,
    pub requests: u64,
    pub weight: u64,
    pub throttled_waits: u64,
    pub rate_limited: u64,
    pub blocked_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetStats {
    pub gates: Vec<GateSnapshot>,
    pub bytes_in: u64,
    pub network_errors: u64,
    pub http_errors: u64,
    pub dropped_bars: u64,
    pub history_calls: u64,
    pub streams: HubStats,
    pub tickers: crate::tickers::TickerStats,
}

impl MarketService {
    pub fn new() -> Result<Arc<MarketService>> {
        Ok(Arc::new_cyclic(|weak| MarketService {
            http: Http::new().expect("HTTP client"),
            venues: Venues::new(),
            hub: Hub::new(weak.clone()),
            tickers: crate::tickers::TickerFeeds::new(weak.clone()),
            instruments: VenueId::ALL
                .into_iter()
                .map(|v| (v, tokio::sync::Mutex::new(InstrumentSlot::default())))
                .collect(),
            inflight: Mutex::new(HashMap::new()),
            series_tokens: Mutex::new(HashMap::new()),
            dropped_bars: AtomicU64::new(0),
            history_calls: AtomicU64::new(0),
        }))
    }

    /// Every listed instrument of a venue. Cached for 30 minutes; concurrent callers share
    /// one download. A failed download is not cached.
    pub async fn instruments(&self, venue: VenueId) -> Result<Arc<Vec<Instrument>>> {
        let mut slot = self.instruments[&venue].lock().await;
        if let Some((at, list)) = &slot.list {
            if at.elapsed() < INSTRUMENTS_TTL {
                return Ok(list.clone());
            }
        }
        let list = Arc::new(
            self.venues
                .instruments(&self.http, venue, &CancellationToken::new())
                .await?,
        );
        slot.list = Some((Instant::now(), list.clone()));
        Ok(list)
    }

    /// Install an instrument list obtained elsewhere (the app's disk cache), as if it had
    /// been downloaded `age` ago. Never replaces a fresher list.
    pub async fn seed_instruments(&self, venue: VenueId, list: Vec<Instrument>, age: Duration) {
        let mut slot = self.instruments[&venue].lock().await;
        let at = Instant::now().checked_sub(age).unwrap_or_else(Instant::now);
        if slot.list.as_ref().is_none_or(|(t, _)| *t < at) {
            slot.list = Some((at, Arc::new(list)));
        }
    }

    /// The cached list, whatever its age (offline fallback), without downloading.
    pub async fn cached_instruments(&self, venue: VenueId) -> Option<Arc<Vec<Instrument>>> {
        self.instruments[&venue]
            .lock()
            .await
            .list
            .as_ref()
            .map(|(_, l)| l.clone())
    }

    pub async fn instrument(&self, venue: VenueId, symbol: &str) -> Result<Instrument> {
        self.instruments(venue)
            .await?
            .iter()
            .find(|i| i.symbol == symbol)
            .cloned()
            .ok_or_else(|| MarketError::UnknownInstrument {
                venue: venue.id().into(),
                symbol: symbol.into(),
            })
    }

    fn series_token(&self, key: &SeriesKey) -> CancellationToken {
        self.series_tokens
            .lock()
            .unwrap()
            .entry(key.clone())
            .or_default()
            .clone()
    }

    /// Drop every queued or in-flight history request of a series not in `keep`: the
    /// charts moved on, so the exchange is never asked for data nobody will show.
    pub fn cancel_except(&self, keep: &[SeriesKey]) {
        let mut tokens = self.series_tokens.lock().unwrap();
        tokens.retain(|k, t| {
            let kept = keep.contains(k);
            if !kept {
                t.cancel();
            }
            kept
        });
    }

    /// Bars of a series. Identical concurrent calls share one walk.
    pub async fn history(self: &Arc<Self>, key: SeriesKey, range: HistoryRange) -> Result<History> {
        let fut = {
            let mut inflight = self.inflight.lock().unwrap();
            if let Some(f) = inflight.get(&(key.clone(), range)) {
                f.clone()
            } else {
                let svc = self.clone();
                let k = key.clone();
                let token = self.series_token(&key);
                let handle = tokio::spawn(async move { svc.walk(&k, range, &token).await });
                let f: SharedHistory =
                    async move { handle.await.unwrap_or(Err(MarketError::Cancelled)) }
                        .boxed()
                        .shared();
                inflight.insert((key.clone(), range), f.clone());
                f
            }
        };
        let out = fut.await;
        self.inflight.lock().unwrap().remove(&(key, range));
        out
    }

    /// A history walk outside the coalescing map, with a caller-owned cancel token
    /// (stream resyncs, whose lifetime is the topic's rather than the chart's).
    pub async fn history_uncoalesced(
        &self,
        key: &SeriesKey,
        range: HistoryRange,
        cancel: &CancellationToken,
    ) -> Result<History> {
        self.walk(key, range, cancel).await
    }

    /// Walk backward page by page from `range.to` until `limit` bars are collected, `from`
    /// is reached, or the venue proves there is nothing older.
    async fn walk(
        &self,
        key: &SeriesKey,
        range: HistoryRange,
        cancel: &CancellationToken,
    ) -> Result<History> {
        self.history_calls.fetch_add(1, Ordering::Relaxed);
        let tf_ms = key.tf.nominal_ms();
        let limit = match (range.limit, range.from) {
            (Some(l), _) => l,
            // A `from`-bounded fetch (a tail or a gap heal): enough pages to reach `from`.
            (None, Some(from)) => {
                let span = range.to.unwrap_or_else(now_ms).saturating_sub(from).max(0);
                ((span / tf_ms) as u32).saturating_add(3)
            }
            (None, None) => 500,
        }
        .clamp(1, MAX_BARS_PER_CALL);
        let page_max = Venues::page_limit(key.venue);
        let mut cursor = range.to;
        let mut out: Vec<Bar> = Vec::new();
        let mut exhausted = false;
        loop {
            let want = (limit as usize)
                .saturating_sub(out.len())
                .min(page_max as usize) as u32;
            if want == 0 {
                break;
            }
            let page = self
                .venues
                .page(
                    &self.http,
                    key.venue,
                    &key.symbol,
                    key.tf,
                    cursor,
                    want,
                    cancel,
                )
                .await?;
            let mut bars = self.validate(key.tf, page.bars);
            if let Some(c) = cursor {
                bars.retain(|b| b.time <= c);
            }
            if let Some(first) = out.first() {
                bars.retain(|b| b.time < first.time);
            }
            if bars.is_empty() {
                // Only the venue can prove exhaustion (each sets it from its own semantics);
                // an empty answer alone may be a quiet stretch.
                exhausted = page.exhausted;
                break;
            }
            let oldest = bars[0].time;
            bars.extend(out);
            out = bars;
            if page.exhausted {
                exhausted = true;
                break;
            }
            if range.from.is_some_and(|f| oldest <= f) {
                break;
            }
            // No backward progress would loop forever: stop.
            if cursor.is_some_and(|c| oldest > c) {
                break;
            }
            cursor = Some(oldest - 1);
        }
        if let Some(f) = range.from {
            out.retain(|b| b.time >= f);
        }
        // A venue's final page can hold more than was asked (Hyperliquid answers with every
        // candle it still has): keep it all rather than drop bars and fetch them again.
        // Whatever is trimmed means history is NOT exhausted for the caller.
        let keep = if exhausted {
            MAX_BARS_PER_CALL as usize
        } else {
            limit as usize
        };
        if out.len() > keep {
            out.drain(..out.len() - keep);
            exhausted = false;
        }
        Ok(History {
            bars: out,
            exhausted,
        })
    }

    /// Sort, de-duplicate and drop bars that fail the sanity checks (counted, never fixed).
    pub fn validate(&self, tf: Timeframe, mut bars: Vec<Bar>) -> Vec<Bar> {
        let before = bars.len();
        let tf_ms = tf.nominal_ms();
        bars.retain(|b| b.is_valid() && (!tf.epoch_aligned() || b.time % tf_ms == 0));
        bars.sort_by_key(|b| b.time);
        bars.dedup_by_key(|b| b.time);
        let dropped = before - bars.len();
        if dropped > 0 {
            self.dropped_bars
                .fetch_add(dropped as u64, Ordering::Relaxed);
            tracing::warn!(dropped, ?tf, "dropped invalid or duplicate bars");
        }
        bars
    }

    pub fn net_stats(&self) -> NetStats {
        NetStats {
            gates: self
                .venues
                .gates()
                .iter()
                .map(|g| GateSnapshot {
                    name: g.name.to_string(),
                    used: g.used(),
                    capacity: g.capacity(),
                    requests: g.stats.requests.load(Ordering::Relaxed),
                    weight: g.stats.weight.load(Ordering::Relaxed),
                    throttled_waits: g.stats.throttled_waits.load(Ordering::Relaxed),
                    rate_limited: g.stats.rate_limited.load(Ordering::Relaxed),
                    blocked_ms: g.blocked_for().map(|d| d.as_millis() as u64).unwrap_or(0),
                })
                .collect(),
            bytes_in: self.http.stats.bytes_in.load(Ordering::Relaxed),
            network_errors: self.http.stats.network_errors.load(Ordering::Relaxed),
            http_errors: self.http.stats.http_errors.load(Ordering::Relaxed),
            dropped_bars: self.dropped_bars.load(Ordering::Relaxed),
            history_calls: self.history_calls.load(Ordering::Relaxed),
            streams: self.hub.stats(),
            tickers: self.tickers.stats(),
        }
    }
}
