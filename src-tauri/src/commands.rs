//! The IPC surface the window calls. Every command is async (it runs on the Tokio runtime,
//! which the market hub's tasks need) and fails with a typed `CmdError`.

use crate::alerts::AlertService;
use crate::util::now_ms;
use institutionalcharts_alerts::Alert;
use institutionalcharts_market::service::{
    History, HistoryRange, NetStats, SeriesKey, MAX_BARS_PER_CALL,
};
use institutionalcharts_market::stream::{StreamEvent, StreamStatus};
use institutionalcharts_market::{Instrument, MarketError, MarketService, Timeframe, VenueId};
use institutionalcharts_store::{AlertEvent, Store, StoreError};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::State;
use tokio::sync::broadcast::error::RecvError;

/// Instrument lists on disk younger than this are used without asking the exchange.
const INSTRUMENTS_DISK_TTL_MS: i64 = 6 * 3_600_000;

pub struct AppState {
    pub ai: Arc<crate::ai::service::AiService>,
    pub market: Arc<MarketService>,
    pub store: Arc<Store>,
    pub alerts: Arc<AlertService>,
    pub quotes: Arc<crate::quotes::QuoteBoard>,
    pub data_dir: String,
    /// The CandleDesk database that could not be carried over on the first start.
    pub legacy_failed: Option<String>,
    pub log_path: String,
    pub subs: Mutex<HashMap<u64, tokio::task::JoinHandle<()>>>,
    pub next_sub: AtomicU64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CmdError {
    pub kind: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
}

impl CmdError {
    fn invalid(message: impl Into<String>) -> CmdError {
        CmdError {
            kind: "invalid".into(),
            message: message.into(),
            retry_after_ms: None,
        }
    }
}

impl From<MarketError> for CmdError {
    fn from(e: MarketError) -> Self {
        let kind = serde_json::to_value(&e)
            .ok()
            .and_then(|v| v.get("kind").and_then(|k| k.as_str()).map(String::from))
            .unwrap_or_else(|| "market".into());
        let retry_after_ms = match &e {
            MarketError::RateLimited { retry_after_ms, .. } => Some(*retry_after_ms),
            _ => None,
        };
        CmdError {
            kind,
            message: e.to_string(),
            retry_after_ms,
        }
    }
}

impl From<StoreError> for CmdError {
    fn from(e: StoreError) -> Self {
        CmdError {
            kind: "store".into(),
            message: e.to_string(),
            retry_after_ms: None,
        }
    }
}

type CmdResult<T> = Result<T, CmdError>;

fn venue_of(id: &str) -> CmdResult<VenueId> {
    VenueId::from_id(id).ok_or_else(|| CmdError::invalid(format!("unknown venue {id}")))
}

fn series_of(venue: &str, symbol: &str, tf: &str) -> CmdResult<SeriesKey> {
    let venue = venue_of(venue)?;
    let tf =
        Timeframe::parse(tf).ok_or_else(|| CmdError::invalid(format!("unknown timeframe {tf}")))?;
    if tf.rest_interval(venue).is_none() {
        return Err(CmdError {
            kind: "unsupportedTimeframe".into(),
            message: format!("{} has no {tf:?} candles", venue.display_name()),
            retry_after_ms: None,
        });
    }
    Ok(SeriesKey {
        venue,
        symbol: symbol.to_string(),
        tf,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VenueInfo {
    id: &'static str,
    exchange: &'static str,
    name: &'static str,
    history_note: &'static str,
    page_limit: u32,
    timeframes: Vec<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootPayload {
    version: &'static str,
    data_dir: String,
    log_path: String,
    recovered_from: Option<String>,
    legacy_failed: Option<String>,
    schema_version: i64,
    kv: HashMap<String, String>,
    venues: Vec<VenueInfo>,
    /// Debug builds started with `INSTITUTIONALCHARTS_SELFTEST`: the self-test suites to run
    /// (`INSTITUTIONALCHARTS_SELFTEST_SUITES`, comma-separated; default "all").
    selftest: Option<String>,
}

#[tauri::command]
pub async fn boot(state: State<'_, AppState>) -> CmdResult<BootPayload> {
    // A reload of the page leaves the previous page's streams behind: end them.
    for (_, task) in state.subs.lock().unwrap().drain() {
        task.abort();
    }
    state.quotes.set(Vec::new());
    let venues = VenueId::ALL
        .into_iter()
        .map(|v| VenueInfo {
            id: v.id(),
            exchange: v.exchange().display_name(),
            name: v.display_name(),
            history_note: v.history_note(),
            page_limit: institutionalcharts_market::venues::Venues::page_limit(v),
            timeframes: Timeframe::supported(v)
                .into_iter()
                .map(|t| t.source_label())
                .collect(),
        })
        .collect();
    Ok(BootPayload {
        version: env!("CARGO_PKG_VERSION"),
        data_dir: state.data_dir.clone(),
        log_path: state.log_path.clone(),
        recovered_from: state
            .store
            .recovered_from
            .as_ref()
            .map(|p| p.display().to_string()),
        legacy_failed: state.legacy_failed.clone(),
        schema_version: state.store.schema_version()?,
        // Settings only: the `cache.*` rows (instrument lists, daily candles) are the Rust
        // side's own and would make every start ship megabytes the page never reads.
        kv: state
            .store
            .kv_all()?
            .into_iter()
            .filter(|(k, _)| !k.starts_with("cache."))
            .collect(),
        venues,
        selftest: crate::util::selftest_dir().map(|_| {
            std::env::var("INSTITUTIONALCHARTS_SELFTEST_SUITES").unwrap_or_else(|_| "all".into())
        }),
    })
}

/// Debug self-test only: write one report file (text, or raw bytes for a screenshot) into
/// the `INSTITUTIONALCHARTS_SELFTEST` directory. Refused in every other run.
#[tauri::command]
pub async fn selftest_write(
    name: String,
    text: Option<String>,
    bytes: Option<Vec<u8>>,
) -> CmdResult<()> {
    let Some(dir) = crate::util::selftest_dir() else {
        return Err(CmdError::invalid("not a self-test run"));
    };
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        || name.starts_with('.')
    {
        return Err(CmdError::invalid("bad file name"));
    }
    std::fs::create_dir_all(&dir).map_err(|e| CmdError::invalid(e.to_string()))?;
    let data = bytes.unwrap_or_else(|| text.unwrap_or_default().into_bytes());
    std::fs::write(dir.join(name), data).map_err(|e| CmdError::invalid(e.to_string()))?;
    Ok(())
}

#[tauri::command]
pub async fn kv_set(
    state: State<'_, AppState>,
    key: String,
    value: Option<String>,
) -> CmdResult<()> {
    if key.is_empty() || key.len() > 200 {
        return Err(CmdError::invalid("bad key"));
    }
    Ok(state.store.kv_set(&key, value.as_deref())?)
}

#[tauri::command]
pub async fn drawings_get(
    state: State<'_, AppState>,
    instrument: String,
) -> CmdResult<Option<String>> {
    Ok(state.store.drawings_get(&instrument)?)
}

#[tauri::command]
pub async fn drawings_all(state: State<'_, AppState>) -> CmdResult<HashMap<String, String>> {
    Ok(state.store.drawings_all()?.into_iter().collect())
}

#[tauri::command]
pub async fn drawings_set(
    state: State<'_, AppState>,
    instrument: String,
    data: Option<String>,
) -> CmdResult<()> {
    if instrument.split_once(':').is_none() {
        return Err(CmdError::invalid("drawings must name venue:symbol"));
    }
    Ok(state.store.drawings_set(&instrument, data.as_deref())?)
}

/// The shape of the cached instrument lists: lists written by an older build (which lack
/// price rules) are downloaded again rather than used.
const INSTRUMENTS_CACHE_FORMAT: u32 = 2;

#[derive(Serialize, Deserialize)]
struct CachedList {
    #[serde(default)]
    format: u32,
    at: i64,
    list: Vec<Instrument>,
}

#[tauri::command]
pub async fn instruments(
    state: State<'_, AppState>,
    venue: String,
) -> CmdResult<Arc<Vec<Instrument>>> {
    let v = venue_of(&venue)?;
    let key = format!("cache.instruments.{venue}");
    if state.market.cached_instruments(v).await.is_none() {
        // Cold start: a recent copy on disk spares the exchange a full listing per launch.
        if let Some(cached) = state
            .store
            .kv_get(&key)?
            .and_then(|s| serde_json::from_str::<CachedList>(&s).ok())
        {
            let age = now_ms() - cached.at;
            if cached.format == INSTRUMENTS_CACHE_FORMAT
                && (0..INSTRUMENTS_DISK_TTL_MS).contains(&age)
            {
                state
                    .market
                    .seed_instruments(v, cached.list, Duration::from_millis(age as u64))
                    .await;
            }
        }
    }
    let fresh_before = state.market.cached_instruments(v).await;
    match state.market.instruments(v).await {
        Ok(list) => {
            let downloaded = fresh_before.as_ref().is_none_or(|f| !Arc::ptr_eq(f, &list));
            if downloaded {
                let json = serde_json::to_string(&CachedList {
                    format: INSTRUMENTS_CACHE_FORMAT,
                    at: now_ms(),
                    list: list.to_vec(),
                })
                .unwrap_or_default();
                if let Err(e) = state.store.kv_set(&key, Some(&json)) {
                    tracing::warn!(%e, "could not cache instruments");
                }
            }
            Ok(list)
        }
        Err(e) => {
            // Offline: an old list still lets the user find and open instruments.
            if let Some(cached) = state
                .store
                .kv_get(&key)?
                .and_then(|s| serde_json::from_str::<CachedList>(&s).ok())
            {
                tracing::warn!(%venue, %e, "instrument download failed; using the cached list");
                return Ok(Arc::new(cached.list));
            }
            Err(e.into())
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RangeArg {
    from: Option<i64>,
    to: Option<i64>,
    limit: Option<u32>,
}

#[tauri::command]
pub async fn history(
    state: State<'_, AppState>,
    venue: String,
    symbol: String,
    tf: String,
    range: RangeArg,
) -> CmdResult<History> {
    let key = series_of(&venue, &symbol, &tf)?;
    let limit = range.limit.map(|l| l.min(MAX_BARS_PER_CALL));
    Ok(state
        .market
        .history(
            key,
            HistoryRange {
                from: range.from,
                to: range.to,
                limit,
            },
        )
        .await?)
}

#[tauri::command]
pub async fn cancel_stale(
    state: State<'_, AppState>,
    keep: Vec<(String, String, String)>,
) -> CmdResult<()> {
    let keep: Vec<SeriesKey> = keep
        .iter()
        .filter_map(|(v, s, t)| series_of(v, s, t).ok())
        .collect();
    state.market.cancel_except(&keep);
    Ok(())
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum StreamMsg {
    #[serde(rename_all = "camelCase")]
    Bar {
        time: i64,
        open: f64,
        high: f64,
        low: f64,
        close: f64,
        volume: f64,
        closed: bool,
    },
    Status {
        status: StreamStatus,
    },
}

#[tauri::command]
pub async fn subscribe(
    state: State<'_, AppState>,
    venue: String,
    symbol: String,
    tf: String,
    on_event: Channel<StreamMsg>,
) -> CmdResult<u64> {
    let key = series_of(&venue, &symbol, &tf)?;
    let (mut sub, last, status) = state
        .market
        .hub
        .subscribe(key)
        .ok_or_else(|| CmdError::invalid("no live stream for this series"))?;
    let id = state.next_sub.fetch_add(1, Ordering::Relaxed) + 1;
    let task = tokio::spawn(async move {
        let send_bar = |u: institutionalcharts_market::BarUpdate| {
            let b = u.bar;
            on_event.send(StreamMsg::Bar {
                time: b.time,
                open: b.open,
                high: b.high,
                low: b.low,
                close: b.close,
                volume: b.volume,
                closed: u.closed,
            })
        };
        if on_event.send(StreamMsg::Status { status }).is_err() {
            return;
        }
        if let Some(u) = last {
            if send_bar(u).is_err() {
                return;
            }
        }
        loop {
            let sent = match sub.rx.recv().await {
                Ok(StreamEvent::Bar(u)) => send_bar(u),
                Ok(StreamEvent::Status(s)) => on_event.send(StreamMsg::Status { status: s }),
                Err(RecvError::Lagged(n)) => {
                    tracing::warn!(n, "chart stream lagged");
                    Ok(())
                }
                Err(RecvError::Closed) => break,
            };
            if sent.is_err() {
                break; // the window is gone
            }
        }
    });
    state.subs.lock().unwrap().insert(id, task);
    Ok(id)
}

#[tauri::command]
pub async fn unsubscribe(state: State<'_, AppState>, id: u64) -> CmdResult<()> {
    if let Some(task) = state.subs.lock().unwrap().remove(&id) {
        task.abort();
    }
    Ok(())
}

#[tauri::command]
pub async fn alerts_list(state: State<'_, AppState>) -> CmdResult<Vec<Alert>> {
    Ok(state.store.alerts()?)
}

#[tauri::command]
pub async fn alert_save(state: State<'_, AppState>, mut alert: Alert) -> CmdResult<Alert> {
    if !(alert.price.is_finite() && alert.price > 0.0) {
        return Err(CmdError::invalid(
            "The alert price must be a positive number.",
        ));
    }
    // The level must be a price the exchange can print: on its tick grid (Binance, Bybit,
    // OKX) or within its significant-figure rule (Hyperliquid). It is stored in canonical
    // form, so the engine compares exact exchange prices.
    match state.alerts.price_rule(&alert.instrument).await {
        Some(rule) => {
            let nearest = rule.round(alert.price);
            if !rule.is_valid(alert.price) {
                let d = rule.decimals_at(nearest) as usize;
                return Err(CmdError::invalid(format!(
                    "{} is not a valid price on this market. The nearest valid price is {nearest:.d$}.",
                    alert.price
                )));
            }
            alert.price = nearest;
        }
        None => {
            tracing::warn!(instrument = %alert.instrument, "no price rule known; alert level saved as entered")
        }
    }
    let saved = state.store.alert_save(&alert)?;
    state.alerts.upsert(saved.clone());
    Ok(saved)
}

#[tauri::command]
pub async fn alert_delete(state: State<'_, AppState>, id: i64) -> CmdResult<bool> {
    let removed = state.store.alert_delete(id)?;
    state.alerts.remove(id);
    Ok(removed)
}

#[tauri::command]
pub async fn alert_events(
    state: State<'_, AppState>,
    limit: Option<i64>,
) -> CmdResult<Vec<AlertEvent>> {
    Ok(state
        .store
        .alert_events(limit.unwrap_or(200).clamp(1, 2_000))?)
}

#[tauri::command]
pub async fn alert_events_clear(state: State<'_, AppState>) -> CmdResult<()> {
    Ok(state.store.alert_events_clear()?)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertFeeds {
    statuses: HashMap<String, StreamStatus>,
    last_prices: HashMap<String, f64>,
}

#[tauri::command]
pub async fn alert_feeds(state: State<'_, AppState>) -> CmdResult<AlertFeeds> {
    let statuses = state.alerts.statuses();
    let last_prices = statuses
        .keys()
        .filter_map(|k| state.alerts.last_price(k).map(|p| (k.clone(), p)))
        .collect();
    Ok(AlertFeeds {
        statuses,
        last_prices,
    })
}

#[tauri::command]
pub async fn net_stats(state: State<'_, AppState>) -> CmdResult<NetStats> {
    Ok(state.market.net_stats())
}

/// Debug self-test only: save the window's rendered page (every canvas included) as a PNG
/// in the `INSTITUTIONALCHARTS_SELFTEST` directory. Linux only (WebKitGTK snapshot).
#[tauri::command]
pub async fn selftest_snapshot(window: tauri::WebviewWindow, name: String) -> CmdResult<()> {
    let Some(dir) = crate::util::selftest_dir() else {
        return Err(CmdError::invalid("not a self-test run"));
    };
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        || name.starts_with('.')
    {
        return Err(CmdError::invalid("bad file name"));
    }
    let path = dir.join(name);
    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        window
            .with_webview(move |wv| {
                use webkit2gtk::WebViewExt;
                let view = wv.inner();
                view.snapshot(
                    webkit2gtk::SnapshotRegion::Visible,
                    webkit2gtk::SnapshotOptions::NONE,
                    None::<&gio::Cancellable>,
                    move |res| {
                        let out = res.map_err(|e| e.to_string()).and_then(|surface| {
                            let img = cairo::ImageSurface::try_from(surface)
                                .map_err(|_| "not an image surface".to_string())?;
                            let mut f = std::fs::File::create(&path).map_err(|e| e.to_string())?;
                            img.write_to_png(&mut f).map_err(|e| e.to_string())
                        });
                        let _ = tx.send(out);
                    },
                );
            })
            .map_err(|e| CmdError::invalid(e.to_string()))?;
        rx.await
            .map_err(|e| CmdError::invalid(e.to_string()))?
            .map_err(CmdError::invalid)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (window, path);
        Err(CmdError::invalid(
            "window snapshots are implemented for Linux only",
        ))
    }
}

/// Watchlist quotes: register the window's channel (batches every 300 ms).
#[tauri::command]
pub async fn quotes_listen(
    state: State<'_, AppState>,
    on_batch: Channel<Vec<crate::quotes::QuoteMsg>>,
) -> CmdResult<()> {
    state.quotes.listen(on_batch);
    Ok(())
}

/// Watchlist quotes: stream exactly these instruments. Returns those that cannot be streamed.
#[tauri::command]
pub async fn quotes_set(
    state: State<'_, AppState>,
    instruments: Vec<String>,
) -> CmdResult<Vec<String>> {
    if instruments.len() > 2_000 {
        return Err(CmdError::invalid("too many instruments"));
    }
    Ok(state.quotes.set(instruments))
}

fn ai_enabled(state: &AppState) -> bool {
    state
        .store
        .kv_get(crate::ai::service::SETTING_KEY)
        .ok()
        .flatten()
        .as_deref()
        == Some("true")
}

/// AI assistants: whether they may connect, how, and what they did lately.
#[tauri::command]
pub async fn ai_status(state: State<'_, AppState>) -> CmdResult<crate::ai::service::AiStatus> {
    Ok(state.ai.status(ai_enabled(&state)))
}

/// Switch AI access on or off (remembered). Off removes the socket at once.
#[tauri::command]
pub async fn ai_set_enabled(
    state: State<'_, AppState>,
    enabled: bool,
) -> CmdResult<crate::ai::service::AiStatus> {
    // The choice and the listener change together, one switch at a time (`set_enabled`).
    let store = state.store.clone();
    let status = state.ai.set_enabled(enabled, move || {
        store.kv_set(crate::ai::service::SETTING_KEY, enabled.then_some("true"))
    })?;
    Ok(status)
}

/// The assistants the Connect AI dialog can set up, and where each stands (read-only).
#[tauri::command]
pub async fn ai_assistants(
    state: State<'_, AppState>,
) -> CmdResult<crate::ai::assistants::Assistants> {
    let (command, env) = state.ai.client();
    tauri::async_runtime::spawn_blocking(move || crate::ai::assistants::status(&command, &env))
        .await
        .map_err(|e| CmdError::invalid(e.to_string()))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConnected {
    pub status: crate::ai::service::AiStatus,
    pub assistants: crate::ai::assistants::Assistants,
    pub message: String,
}

/// Connect AI: switch AI access on (the click is the user's consent) and set the assistant up
/// (`claudeCode`, `claudeDesktop`, `chatgpt`). An error carries what went wrong, with the assistant's own
/// output.
#[tauri::command]
pub async fn ai_connect(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    assistant: String,
) -> CmdResult<AiConnected> {
    if assistant == "claudeDesktop" {
        return connect_claude_desktop(&app, &state).await;
    }
    if WEB_ASSISTANTS.contains(&assistant.as_str()) {
        return connect_web(&state, &assistant).await;
    }
    let was_on = ai_enabled(&state);
    let set = |on: bool| {
        let store = state.store.clone();
        state.ai.set_enabled(on, move || {
            store.kv_set(crate::ai::service::SETTING_KEY, on.then_some("true"))
        })
    };
    set(true)?;
    let (command, env) = state.ai.client();
    let done = tauri::async_runtime::spawn_blocking(move || {
        crate::ai::assistants::connect(&assistant, &command, &env)
            .map(|m| (m, crate::ai::assistants::status(&command, &env)))
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    let message = match done {
        Ok(m) => m,
        Err(e) => {
            // A failed setup leaves AI access as it was before this Connect.
            if !was_on {
                set(false)?;
            }
            return Err(CmdError::invalid(e));
        }
    };
    Ok(AiConnected {
        status: state.ai.status(ai_enabled(&state)),
        assistants: message.1,
        message: message.0,
    })
}

/// Claude Desktop, the official way: open the app's Desktop Extension (`institutionalcharts.mcpb`,
/// an MCP Bundle built with Anthropic's `mcpb` tool) with the system, so Claude Desktop shows
/// its own Install dialog; the user clicks Install and the tools are there, with no restart
/// and no file of Claude Desktop's to edit. An entry an earlier version wrote into Claude
/// Desktop's configuration file is taken out first, so the tools are not there twice.
async fn connect_claude_desktop(
    app: &tauri::AppHandle,
    state: &AppState,
) -> CmdResult<AiConnected> {
    use tauri::Manager;
    use tauri_plugin_opener::OpenerExt;
    let bundle = app
        .path()
        .resolve(
            crate::ai::assistants::DESKTOP_EXTENSION,
            tauri::path::BaseDirectory::Resource,
        )
        .ok()
        .filter(|p| p.is_file())
        .ok_or_else(|| CmdError::invalid("the Claude Desktop extension is missing from this installation of InstitutionalCharts; reinstall it"))?;
    let (command, env) = state.ai.client();
    let was_on = ai_enabled(state);
    let store = state.store.clone();
    state.ai.set_enabled(true, move || {
        store.kv_set(crate::ai::service::SETTING_KEY, Some("true"))
    })?;
    // Connect undoes a Disconnect: Claude Desktop's calls are accepted again.
    let store = state.store.clone();
    state
        .ai
        .set_desktop_off(false, move || {
            store
                .kv_set(crate::ai::service::DESKTOP_OFF_SETTING_KEY, None)
                .map_err(|e| e.to_string())
        })
        .map_err(CmdError::invalid)?;
    let opened = crate::ai::assistants::open_desktop_extension(&bundle).unwrap_or_else(|| {
        app.opener()
            .open_path(bundle.display().to_string(), None::<&str>)
            .map_err(|e| e.to_string())
    });
    if let Err(e) = opened {
        // Nothing is left switched on that was off before.
        if !was_on {
            let store = state.store.clone();
            let _ = state.ai.set_enabled(false, move || {
                store.kv_set(crate::ai::service::SETTING_KEY, None)
            });
        }
        return Err(CmdError::invalid(format!("Claude Desktop’s Install dialog could not be opened: {e}. Open Claude Desktop → Settings → Extensions → Advanced settings → Install Extension… and choose {}", bundle.display())));
    }
    // The extension replaces the entry earlier versions wrote (once it is on its way).
    let earlier =
        tauri::async_runtime::spawn_blocking(crate::ai::assistants::remove_desktop_config_entry)
            .await
            .map_err(|e| CmdError::invalid(e.to_string()))?;
    let assistants =
        tauri::async_runtime::spawn_blocking(move || crate::ai::assistants::status(&command, &env))
            .await
            .map_err(|e| CmdError::invalid(e.to_string()))?;
    let mut message =
        "Claude Desktop should now show its Install dialog for InstitutionalCharts: click Install."
            .to_string();
    if earlier {
        message.push_str(" The entry an earlier version added to Claude Desktop’s configuration file was removed: quit Claude Desktop completely and reopen it, so it stops using that entry.");
    }
    Ok(AiConnected {
        status: state.ai.status(ai_enabled(state)),
        assistants,
        message,
    })
}

/// The chat apps that reach the app through a relay address (`ai/relay.rs`), offered only by a
/// build that has one.
const WEB_ASSISTANTS: [&str; 2] = ["gemini", "grok"];

/// Gemini, Grok: AI access on and the relay address on (made once, kept). The chat
/// app's own settings take the address: its page in Connect AI shows it and the steps.
async fn connect_web(state: &AppState, assistant: &str) -> CmdResult<AiConnected> {
    let was_on = ai_enabled(state);
    let store = state.store.clone();
    state.ai.set_enabled(true, move || {
        store.kv_set(crate::ai::service::SETTING_KEY, Some("true"))
    })?;
    let store = state.store.clone();
    if let Err(e) = state.ai.set_relay(true, move || {
        store
            .kv_set(crate::ai::service::RELAY_SETTING_KEY, Some("true"))
            .map_err(|e| e.to_string())
    }) {
        // Nothing is left switched on that was off before.
        if !was_on {
            let store = state.store.clone();
            let _ = state.ai.set_enabled(false, move || {
                store.kv_set(crate::ai::service::SETTING_KEY, None)
            });
        }
        return Err(CmdError::invalid(e));
    }
    let (command, env) = state.ai.client();
    let assistants =
        tauri::async_runtime::spawn_blocking(move || crate::ai::assistants::status(&command, &env))
            .await
            .map_err(|e| CmdError::invalid(e.to_string()))?;
    let name = if assistant == "gemini" {
        "Gemini"
    } else {
        "Grok"
    };
    Ok(AiConnected {
        status: state.ai.status(ai_enabled(state)),
        assistants,
        message: format!(
            "Your InstitutionalCharts address is ready: add it in {name} as shown below."
        ),
    })
}

/// A new address for the chat apps: the old one stops working.
#[tauri::command]
pub async fn ai_relay_renew(state: State<'_, AppState>) -> CmdResult<crate::ai::service::AiStatus> {
    #[cfg(unix)]
    {
        state.ai.renew_relay().map_err(CmdError::invalid)?;
        Ok(state.ai.status(ai_enabled(&state)))
    }
    #[cfg(not(unix))]
    {
        let _ = state;
        Err(CmdError::invalid(crate::ai::UNSUPPORTED))
    }
}

/// Take InstitutionalCharts out of the assistant's configuration (AI access stays as it is).
#[tauri::command]
pub async fn ai_disconnect(
    state: State<'_, AppState>,
    assistant: String,
) -> CmdResult<AiConnected> {
    if WEB_ASSISTANTS.contains(&assistant.as_str()) {
        let store = state.store.clone();
        state
            .ai
            .set_relay(false, move || {
                store
                    .kv_set(crate::ai::service::RELAY_SETTING_KEY, None)
                    .map_err(|e| e.to_string())
            })
            .map_err(CmdError::invalid)?;
        let (command, env) = state.ai.client();
        let assistants = tauri::async_runtime::spawn_blocking(move || {
            crate::ai::assistants::status(&command, &env)
        })
        .await
        .map_err(|e| CmdError::invalid(e.to_string()))?;
        return Ok(AiConnected {
            status: state.ai.status(ai_enabled(&state)),
            assistants,
            message: "The address is switched off: Gemini and Grok can no longer reach InstitutionalCharts. Remove the InstitutionalCharts connector in the chat app’s settings too. Connect switches the same address on again.".into(),
        });
    }
    if assistant == "claudeDesktop" {
        // Claude Desktop keeps its extension itself: Disconnect is carried out here.
        let store = state.store.clone();
        state
            .ai
            .set_desktop_off(true, move || {
                store
                    .kv_set(crate::ai::service::DESKTOP_OFF_SETTING_KEY, Some("true"))
                    .map_err(|e| e.to_string())
            })
            .map_err(CmdError::invalid)?;
    }
    let (command, env) = state.ai.client();
    let (message, assistants) = tauri::async_runtime::spawn_blocking(move || {
        crate::ai::assistants::disconnect(&assistant, &command, &env)
            .map(|m| (m, crate::ai::assistants::status(&command, &env)))
    })
    .await
    .map_err(|e| CmdError::invalid(e.to_string()))?
    .map_err(CmdError::invalid)?;
    Ok(AiConnected {
        status: state.ai.status(ai_enabled(&state)),
        assistants,
        message,
    })
}

/// The window's answer to a chart request from an AI tool (`ai:request`).
#[tauri::command]
pub async fn ai_reply(
    state: State<'_, AppState>,
    id: u64,
    ok: bool,
    result: serde_json::Value,
) -> CmdResult<()> {
    let answer = if ok {
        Ok(result)
    } else {
        Err(result
            .as_str()
            .map(String::from)
            .unwrap_or_else(|| result.to_string()))
    };
    state.ai.reply(id, answer);
    Ok(())
}
