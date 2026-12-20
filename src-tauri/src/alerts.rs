//! The background alert service: owns the evaluation engine, one live 1-minute candle feed
//! per instrument that has an enabled alert (shared with any chart showing the same series),
//! the trigger side effects (history row, desktop notification, event to the window) and
//! the catch-up for the time the app was not running.
//!
//! Feeds run in Rust, independent of the window: alerts keep working while another
//! instrument is on screen, while the window is hidden in the tray, or minimized.

use crate::util::now_ms;
use institutionalcharts_alerts::{Alert, Engine, Movement, Trigger};
use institutionalcharts_market::service::{HistoryRange, MarketService, SeriesKey};
use institutionalcharts_market::stream::{StreamEvent, StreamStatus};
use institutionalcharts_market::{BarUpdate, PriceRule, Timeframe, VenueId};
use institutionalcharts_store::{AlertEvent, Store};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::broadcast::error::RecvError;
use tokio::task::JoinHandle;

/// How often the engine's last prices are saved (for the catch-up after a restart).
const SAVE_PRICES_EVERY: Duration = Duration::from_secs(30);
/// Downtime longer than this is checked on 1-hour candles instead of 1-minute ones.
const CATCHUP_MINUTE_SPAN_MS: i64 = 3 * 86_400_000;
/// Downtime longer than this is not checked at all (the alert fires on the next live cross).
const CATCHUP_MAX_SPAN_MS: i64 = 90 * 86_400_000;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FiredPayload {
    pub event: AlertEvent,
    pub sound: bool,
    pub alert: Option<Alert>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedStatusPayload {
    pub instrument: String,
    pub status: StreamStatus,
}

pub struct AlertService {
    engine: Mutex<Engine>,
    store: Arc<Store>,
    market: Arc<MarketService>,
    app: AppHandle,
    feeds: Mutex<HashMap<String, JoinHandle<()>>>,
    statuses: Mutex<HashMap<String, StreamStatus>>,
}

pub fn split_instrument(key: &str) -> Option<(VenueId, String)> {
    let (venue, symbol) = key.split_once(':')?;
    Some((VenueId::from_id(venue)?, symbol.to_string()))
}

impl AlertService {
    pub fn start(
        app: AppHandle,
        store: Arc<Store>,
        market: Arc<MarketService>,
    ) -> Arc<AlertService> {
        let svc = Arc::new(AlertService {
            engine: Mutex::new(Engine::new()),
            store,
            market,
            app,
            feeds: Mutex::new(HashMap::new()),
            statuses: Mutex::new(HashMap::new()),
        });
        {
            let mut engine = svc.engine.lock().unwrap();
            match svc.store.alerts() {
                Ok(list) => list.into_iter().for_each(|a| engine.upsert(a)),
                Err(e) => tracing::error!(%e, "could not load alerts"),
            }
        }
        let saved: HashMap<String, (f64, i64)> = svc
            .store
            .last_prices()
            .unwrap_or_default()
            .into_iter()
            .map(|(i, p, at)| (i, (p, at)))
            .collect();
        let watched: Vec<String> = svc.engine.lock().unwrap().watched().cloned().collect();
        for key in watched {
            let resume = saved.get(&key).copied();
            svc.spawn_feed(key, resume);
        }
        let normaliser = svc.clone();
        tauri::async_runtime::spawn(async move { normaliser.normalise_levels().await });
        let saver = svc.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(SAVE_PRICES_EVERY).await;
                saver.save_prices();
            }
        });
        svc
    }

    pub fn save_prices(&self) {
        let prices: Vec<(String, f64, i64)> = {
            let engine = self.engine.lock().unwrap();
            let now = now_ms();
            engine
                .watched()
                .filter_map(|k| engine.last_price(k).map(|p| (k.clone(), p, now)))
                .collect()
        };
        if prices.is_empty() {
            return;
        }
        if let Err(e) = self.store.save_last_prices(&prices) {
            tracing::warn!(%e, "could not save last prices");
        }
    }

    pub fn statuses(&self) -> HashMap<String, StreamStatus> {
        self.statuses.lock().unwrap().clone()
    }

    pub fn last_price(&self, instrument: &str) -> Option<f64> {
        self.engine.lock().unwrap().last_price(instrument)
    }

    /// After a create/edit/delete: make the set of feeds match the instruments that have an
    /// enabled alert.
    fn reconcile(self: &Arc<Self>) {
        let watched: Vec<String> = self.engine.lock().unwrap().watched().cloned().collect();
        let mut feeds = self.feeds.lock().unwrap();
        feeds.retain(|k, task| {
            let keep = watched.contains(k);
            if !keep {
                task.abort(); // drops the hub subscription: it lingers briefly, then unsubscribes
                self.statuses.lock().unwrap().remove(k);
                self.engine.lock().unwrap().forget(k);
            }
            keep
        });
        let missing: Vec<String> = watched
            .into_iter()
            .filter(|k| !feeds.contains_key(k))
            .collect();
        drop(feeds);
        for key in missing {
            self.spawn_feed(key, None);
        }
        if let Err(e) = self.store.prune_last_prices() {
            tracing::warn!(%e, "could not prune last prices");
        }
    }

    /// The exchange's price rule for an instrument key (`venue:symbol`), from its instrument
    /// list. `None` when the list cannot be had (offline) or does not state a rule.
    pub async fn price_rule(&self, instrument: &str) -> Option<PriceRule> {
        let (venue, symbol) = split_instrument(instrument)?;
        let list = self.market.instruments(venue).await.ok()?;
        list.iter().find(|i| i.symbol == symbol)?.price_rule
    }

    /// Bring every stored alert level onto its exchange's price grid. Levels saved before
    /// prices were validated may carry float noise (`47634.83272940075`) or sit between two
    /// ticks; each is moved to the nearest price the exchange can print.
    async fn normalise_levels(self: &Arc<Self>) {
        let alerts = match self.store.alerts() {
            Ok(list) => list,
            Err(e) => return tracing::warn!(%e, "could not read alerts to normalise them"),
        };
        for mut alert in alerts {
            let Some(rule) = self.price_rule(&alert.instrument).await else {
                continue;
            };
            let level = rule.round(alert.price);
            if level == alert.price {
                continue;
            }
            tracing::info!(id = alert.id, instrument = %alert.instrument, from = alert.price, to = level, "alert level moved onto the exchange's price grid");
            alert.price = level;
            match self.store.alert_save(&alert) {
                Ok(saved) => self.upsert(saved),
                Err(e) => tracing::warn!(%e, id = alert.id, "could not save the normalised alert"),
            }
        }
    }

    pub fn upsert(self: &Arc<Self>, alert: Alert) {
        self.engine.lock().unwrap().upsert(alert);
        self.reconcile();
    }

    pub fn remove(self: &Arc<Self>, id: i64) {
        self.engine.lock().unwrap().remove(id);
        self.reconcile();
    }

    fn spawn_feed(self: &Arc<Self>, key: String, resume: Option<(f64, i64)>) {
        let Some((venue, symbol)) = split_instrument(&key) else {
            tracing::warn!(%key, "alert on an unknown instrument key");
            return;
        };
        let svc = self.clone();
        let k = key.clone();
        let task =
            tauri::async_runtime::spawn(
                async move { svc.run_feed(k, venue, symbol, resume).await },
            );
        // The runtime's JoinHandle wraps tokio's; abort through it.
        let tauri::async_runtime::JoinHandle::Tokio(handle) = task;
        self.feeds.lock().unwrap().insert(key, handle);
    }

    async fn run_feed(
        self: Arc<Self>,
        key: String,
        venue: VenueId,
        symbol: String,
        resume: Option<(f64, i64)>,
    ) {
        let series = SeriesKey {
            venue,
            symbol,
            tf: Timeframe::M1,
        };
        // Subscribe FIRST, so nothing that trades during the catch-up below is missed: the
        // receiver buffers it.
        let Some((mut sub, last, status)) = self.market.hub.subscribe(series.clone()) else {
            tracing::warn!(%key, "no live feed for this instrument");
            return;
        };
        self.set_status(&key, status);
        // The candle currently forming as far as this feed knows: (open time, high, low).
        let mut current: Option<(i64, f64, f64)> = None;
        let started = now_ms();
        if let Some((price, at)) = resume {
            current = self.catch_up(&key, &series, price, at).await;
        }
        if let Some(l) = last {
            self.observe(&key, &mut current, started, l);
        }
        loop {
            match sub.rx.recv().await {
                Ok(StreamEvent::Bar(u)) => self.observe(&key, &mut current, started, u),
                Ok(StreamEvent::Status(s)) => self.set_status(&key, s),
                Err(RecvError::Lagged(n)) => tracing::warn!(%key, n, "alert feed lagged"),
                Err(RecvError::Closed) => break,
            }
        }
    }

    fn set_status(&self, key: &str, status: StreamStatus) {
        self.statuses
            .lock()
            .unwrap()
            .insert(key.to_string(), status.clone());
        let _ = self.app.emit(
            "alert-feed",
            FeedStatusPayload {
                instrument: key.to_string(),
                status,
            },
        );
    }

    /// Evaluate one candle update. Updates of a candle older than the current one (late
    /// revisions) are not re-evaluated: their range was seen when they were current, or by
    /// the resync, which replays candles in order.
    ///
    /// A candle that opened before this feed started (`started`) and that the feed has not
    /// tracked yet is only a reference price: its high and low may have been reached
    /// before the alert existed, so they prove nothing. Its later updates count only
    /// their new extremes. (The time before a restart is the catch-up's job, reported late.)
    fn observe(
        self: &Arc<Self>,
        key: &str,
        current: &mut Option<(i64, f64, f64)>,
        started: i64,
        u: BarUpdate,
    ) {
        let b = u.bar;
        match classify(*current, started, b.time) {
            Step::Ignore => {}
            Step::Seed => {
                *current = Some((b.time, b.high, b.low));
                self.engine.lock().unwrap().seed(key, b.close);
            }
            Step::Evaluate(prev) => {
                let (h, l) = match prev {
                    Some((h, l)) => (h.max(b.high), l.min(b.low)),
                    None => (b.high, b.low),
                };
                *current = Some((b.time, h, l));
                let triggers = self.engine.lock().unwrap().observe_candle(
                    key,
                    prev,
                    b.high,
                    b.low,
                    b.close,
                    now_ms(),
                );
                if !triggers.is_empty() {
                    self.fire(triggers);
                }
            }
        }
    }

    /// The app was not running from `at` until now: check the candles of that stretch for
    /// crossings of the levels, from the last price it saw. Returns the forming candle's
    /// state so the live feed continues exactly where the history ends.
    async fn catch_up(
        self: &Arc<Self>,
        key: &str,
        series: &SeriesKey,
        price: f64,
        at: i64,
    ) -> Option<(i64, f64, f64)> {
        let span = now_ms() - at;
        if span <= 0 || span > CATCHUP_MAX_SPAN_MS {
            return None;
        }
        let tf = if span <= CATCHUP_MINUTE_SPAN_MS {
            Timeframe::M1
        } else {
            Timeframe::H1
        };
        let from = at - at.rem_euclid(tf.nominal_ms());
        let s = SeriesKey {
            venue: series.venue,
            symbol: series.symbol.clone(),
            tf,
        };
        let limit = ((span / tf.nominal_ms()) + 3) as u32;
        let range = HistoryRange {
            from: Some(from),
            to: None,
            limit: Some(limit),
        };
        let history = match self.market.history(s, range).await {
            Ok(h) => h,
            Err(e) => {
                tracing::warn!(%key, %e, "alert catch-up failed; live evaluation resumes from the next price");
                return None;
            }
        };
        let bars = history.bars;
        let last = *bars.last()?;
        let lo = bars.iter().map(|b| b.low).fold(f64::INFINITY, f64::min);
        let hi = bars
            .iter()
            .map(|b| b.high)
            .fold(f64::NEG_INFINITY, f64::max);
        {
            let mut engine = self.engine.lock().unwrap();
            engine.seed(key, price);
        }
        let triggers = self.engine.lock().unwrap().apply(
            key,
            Movement {
                from: price,
                lo,
                hi,
                to: last.close,
                at: now_ms(),
            },
            true,
        );
        if !triggers.is_empty() {
            tracing::info!(%key, n = triggers.len(), "crossings found for the time the app was closed");
            self.fire(triggers);
        }
        // Continue the forming candle on the timeframe the live feed uses (1 minute).
        if tf == Timeframe::M1 {
            Some((last.time, last.high, last.low))
        } else {
            None
        }
    }

    fn fire(self: &Arc<Self>, triggers: Vec<Trigger>) {
        let events = match self.store.record_triggers(&triggers) {
            Ok(ev) => ev,
            Err(e) => {
                tracing::error!(%e, "could not record alert triggers");
                Vec::new()
            }
        };
        for (t, ev) in triggers.iter().zip(events) {
            let alert = self.engine.lock().unwrap().get(t.alert_id).cloned();
            let sound = alert.as_ref().is_some_and(|a| a.sound);
            let (title, body) = notification_text(&ev);
            // The window plays the chime (WebAudio): notification sound hints are ignored by
            // several Linux notification daemons, and playing both would double it.
            if let Err(e) = self
                .app
                .notification()
                .builder()
                .title(title)
                .body(body)
                .show()
            {
                tracing::warn!(%e, "desktop notification failed");
            }
            tracing::info!(alert = t.alert_id, instrument = %t.instrument, level = t.level, price = t.price, late = t.late, "alert triggered");
            let _ = self.app.emit(
                "alert-fired",
                FiredPayload {
                    event: ev,
                    sound,
                    alert,
                },
            );
        }
    }
}

/// What one candle update means to an alert feed (see `AlertService::observe`).
#[derive(Debug, PartialEq)]
enum Step {
    /// A revision of a candle older than the one being tracked.
    Ignore,
    /// A candle that opened before the feed started: a reference price only.
    Seed,
    /// Evaluate; `Some((high, low))` = the same candle's extremes seen so far.
    Evaluate(Option<(f64, f64)>),
}

fn classify(current: Option<(i64, f64, f64)>, started: i64, time: i64) -> Step {
    match current {
        Some((t, _, _)) if time < t => Step::Ignore,
        Some((t, h, l)) if time == t => Step::Evaluate(Some((h, l))),
        _ if time < started => Step::Seed,
        _ => Step::Evaluate(None),
    }
}

pub fn fmt_price(p: f64) -> String {
    // Shortest round-trip form, without float noise like 0.30000000000000004.
    let s = format!("{p}");
    if s.len() > 14 {
        let t = format!("{p:.10}");
        t.trim_end_matches('0').trim_end_matches('.').to_string()
    } else {
        s
    }
}

pub fn notification_text(ev: &AlertEvent) -> (String, String) {
    let (venue, symbol) = ev
        .instrument
        .split_once(':')
        .unwrap_or(("", &ev.instrument));
    let venue_name = VenueId::from_id(venue)
        .map(|v| v.display_name())
        .unwrap_or(venue);
    let verb = match ev.direction {
        institutionalcharts_alerts::Direction::Up => "crossed above",
        institutionalcharts_alerts::Direction::Down => "crossed below",
    };
    let title = format!("{symbol} {verb} {}", fmt_price(ev.level));
    let mut body = format!("{venue_name} · last {}", fmt_price(ev.price));
    if ev.late {
        body.push_str(" · happened while InstitutionalCharts was closed");
    }
    if !ev.note.is_empty() {
        body.push('\n');
        body.push_str(&ev.note);
    }
    (title, body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candles_from_before_the_feed_started_are_only_a_reference() {
        let start = 1_000_000;
        // Resync delivers the previous and the forming candle, both opened before start:
        // neither range may count (an alert created now must not fire on them).
        assert_eq!(classify(None, start, start - 120_000), Step::Seed);
        assert_eq!(
            classify(Some((start - 120_000, 10.0, 9.0)), start, start - 60_000),
            Step::Seed
        );
        // Later updates of that forming candle count only beyond what was already seen.
        assert_eq!(
            classify(Some((start - 60_000, 10.0, 9.0)), start, start - 60_000),
            Step::Evaluate(Some((10.0, 9.0)))
        );
        // A candle that opened after the start is evaluated in full.
        assert_eq!(
            classify(Some((start - 60_000, 10.0, 9.0)), start, start + 1_000),
            Step::Evaluate(None)
        );
        // Late revisions of older candles are ignored.
        assert_eq!(
            classify(Some((start + 60_000, 10.0, 9.0)), start, start),
            Step::Ignore
        );
    }

    #[test]
    fn prices_print_cleanly() {
        assert_eq!(fmt_price(100_000.0), "100000");
        assert_eq!(fmt_price(0.1 + 0.2), "0.3");
        assert_eq!(fmt_price(0.000_012_34), "0.00001234");
    }

    #[test]
    fn instrument_keys() {
        assert_eq!(
            split_instrument("hyperliquid_perp:xyz:TSLA"),
            Some((VenueId::HyperliquidPerp, "xyz:TSLA".into()))
        );
        assert_eq!(split_instrument("nope:BTC"), None);
    }
}
