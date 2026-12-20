//! The seven AI tools, carried out by the running app.
//!
//! Market data comes from the app's own `MarketService` (the same exchange connections, rate
//! gates and bar validation the charts use); chart reads and drawings go through the window
//! (`AiService::chart`), where Vela's public drawing API does the work, so what the assistant
//! draws is an ordinary Vela drawing, saved with the instrument's drawings like any other.
//!
//! The input types are shared with the stdio MCP server (`mcp.rs`), which publishes their
//! JSON Schemas to the AI client: one definition for both sides.

use super::service::AiService;
use crate::commands::AppState;
use crate::util::now_ms;
use institutionalcharts_market::levels;
use institutionalcharts_market::precision::PriceRule;
use institutionalcharts_market::service::{HistoryRange, SeriesKey};
use institutionalcharts_market::{Instrument, MarketKind, Timeframe, VenueId};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

/// Drawings one call may create.
pub const MAX_DRAWINGS_PER_CALL: usize = 30;
/// Candles one call may return.
pub const MAX_CANDLES: u32 = 1_000;
const DEFAULT_CANDLES: u32 = 200;
const LABEL_MAX_CHARS: usize = 60;
/// A native drawing's text (a note's or a callout's is its content, so it may run longer).
const NATIVE_TEXT_MAX_CHARS: usize = 500;
/// Anchors one native drawing may have (Vela's longest path holds 512 points).
pub const MAX_ANCHORS: usize = 512;
/// Settings one native drawing may carry, and their size as JSON.
const MAX_SETTINGS: usize = 40;
const MAX_SETTINGS_BYTES: usize = 16 * 1024;
const TOOL_ID_MAX_CHARS: usize = 64;
const CANDLE_TIMEOUT: Duration = Duration::from_secs(20);
/// How long resolving the chart's instrument may take (it may load the exchange's list).
/// With the candle read or the two window round trips, a call stays well inside the MCP
/// process's own limit, so the app never carries on with work the assistant gave up on.
const INSTRUMENT_TIMEOUT: Duration = Duration::from_secs(10);
/// No exchange here quotes anything near this; a larger "price" is a mistake.
const MAX_PRICE: f64 = 1e12;
/// The earliest time a drawing may be anchored at (no exchange here lists anything older).
const EARLIEST_MS: i64 = 1_230_768_000_000; // 2009-01-01

pub struct Done {
    pub result: Value,
    pub summary: String,
}

#[derive(Debug)]
pub struct Failure {
    pub message: String,
    pub details: Value,
}

impl Failure {
    fn new(message: impl Into<String>) -> Failure {
        Failure {
            message: message.into(),
            details: Value::Null,
        }
    }
    fn with(message: impl Into<String>, details: Value) -> Failure {
        Failure {
            message: message.into(),
            details,
        }
    }
}

// The tools' inputs live with the MCP server (`institutionalcharts-mcp`), which shows
// their schemas to AI clients.
pub use institutionalcharts_mcp::args::*;

// ── dispatch ─────────────────────────────────────────────────────────────────────────────

pub async fn call(
    ai: &AiService,
    state: &AppState,
    tool: &str,
    args: Value,
) -> Result<Done, Failure> {
    match tool {
        "chart_get_context" => context(ai, state).await,
        "chart_get_candles" => candles(ai, state, parse(args)?).await,
        "chart_list_drawings" => list(ai, state).await,
        "chart_find_candidates" => find_candidates(ai, state, parse(args)?).await,
        "chart_drawing_tools" => drawing_tools(ai, state, parse(args)?).await,
        "chart_open" => {
            let req = parse(args)?;
            match tokio::time::timeout(OPEN_TOTAL, open_chart(ai, state, req)).await {
                Ok(done) => done,
                Err(_) => Err(Failure::new(format!(
                    "chart_open did not finish within {} s; read the chart with chart_get_context before drawing",
                    OPEN_TOTAL.as_secs()
                ))),
            }
        }
        "drawings_create" | "drawings_remove" => {
            let what = if tool == "drawings_create" {
                "drawn"
            } else {
                "removed"
            };
            if let Some(problem) = missing_expect(&args) {
                // Name the chart that is open, so the agent can check it is the one meant.
                let a = active(ai, state).await?;
                return Err(Failure::with(
                    format!("nothing was {what}: {problem}"),
                    json!({ "chart": chart_json(&a) }),
                ));
            }
            if tool == "drawings_create" {
                create(ai, state, parse(args)?).await
            } else {
                remove(ai, state, parse(args)?).await
            }
        }
        other => Err(Failure::new(format!("unknown tool {other}"))),
    }
}

/// Why a drawing call's `expect` does not name a chart (both the instrument and the
/// timeframe, as chart_get_context gives them), or None when it does.
pub fn missing_expect(args: &Value) -> Option<String> {
    let Some(expect) = args.get("expect").filter(|e| !e.is_null()) else {
        return Some("expect is required: pass the instrument and timeframe of the chart you read with chart_get_context (drawings go only on the chart the user has open)".into());
    };
    let given = |k: &str| {
        expect
            .get(k)
            .and_then(Value::as_str)
            .is_some_and(|v| !v.trim().is_empty())
    };
    let missing: Vec<&str> = ["instrument", "timeframe"]
        .into_iter()
        .filter(|k| !given(k))
        .collect();
    if missing.is_empty() {
        None
    } else {
        Some(format!(
            "expect needs the {} of the chart you read with chart_get_context (drawings go only on the chart the user has open)",
            missing.join(" and the ")
        ))
    }
}

fn parse<T: for<'de> Deserialize<'de> + Default>(args: Value) -> Result<T, Failure> {
    if args.is_null() {
        return Ok(T::default());
    }
    serde_json::from_value(args).map_err(|e| Failure::new(format!("invalid arguments: {e}")))
}

// ── the active chart ─────────────────────────────────────────────────────────────────────

/// What the window reports about its active chart (`ai-bridge.ts`, op `context`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChartReport {
    instrument: Option<String>,
    /// Vela's timeframe string (`240`, `1D`).
    timeframe: String,
    visible_range: Option<Range>,
    #[serde(default)]
    drawings: DrawingCounts,
    #[serde(default)]
    cells: Vec<CellReport>,
    /// The chart's last bar load, once chart_open has watched it.
    #[serde(default)]
    load: Option<LoadReport>,
}

/// The active chart's bar load as the window saw it (Vela's `load:start` / `load:end`,
/// `data:unavailable`, `data:unresolved`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoadReport {
    #[serde(default)]
    pending: bool,
    #[serde(default)]
    bars: Option<u64>,
    /// The market the last load ended on (or was refused for), in the chart's own form.
    #[serde(default)]
    symbol: Option<String>,
    #[serde(default)]
    timeframe: Option<String>,
    #[serde(default)]
    problem: Option<String>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
struct Range {
    from: i64,
    to: i64,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DrawingCounts {
    total: u32,
    by_assistant: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CellReport {
    instrument: Option<String>,
    timeframe: String,
    active: bool,
}

/// The active chart, resolved against the exchange's instrument list.
struct Active {
    report: ChartReport,
    venue: VenueId,
    instrument: Instrument,
    tf: Timeframe,
}

async fn bridge(ai: &AiService, op: &str, args: Value) -> Result<Value, Failure> {
    ai.chart(op, args).await.map_err(Failure::new)
}

async fn active(ai: &AiService, state: &AppState) -> Result<Active, Failure> {
    let raw = bridge(ai, "context", Value::Null).await?;
    let report: ChartReport = serde_json::from_value(raw)
        .map_err(|e| Failure::new(format!("the chart window answered unexpectedly: {e}")))?;
    let key = report
        .instrument
        .clone()
        .ok_or_else(|| Failure::new("the active chart shows no instrument yet"))?;
    let (venue, symbol) = split_instrument(&key)?;
    let instrument = resolve_instrument(state, venue, &symbol).await?;
    let tf = Timeframe::parse(&report.timeframe).ok_or_else(|| {
        Failure::new(format!(
            "the chart's timeframe {} is not known",
            report.timeframe
        ))
    })?;
    Ok(Active {
        report,
        venue,
        instrument,
        tf,
    })
}

/// The instrument from the exchange's list (loaded once, then cached by the market service).
async fn resolve_instrument(
    state: &AppState,
    venue: VenueId,
    symbol: &str,
) -> Result<Instrument, Failure> {
    let key = format!("{}:{symbol}", venue.id());
    tokio::time::timeout(INSTRUMENT_TIMEOUT, state.market.instrument(venue, symbol))
        .await
        .map_err(|_| {
            Failure::new(format!(
                "{key}: the exchange's instrument list did not load in time; try again"
            ))
        })?
        .map_err(|e| Failure::new(format!("{key}: {e}")))
}

fn split_instrument(key: &str) -> Result<(VenueId, String), Failure> {
    let bad = || {
        Failure::new(format!(
            "{key} is not an instrument: use venue:SYMBOL as chart_get_context names it, for example binance_spot:BTCUSDT"
        ))
    };
    let (venue, symbol) = key.split_once(':').ok_or_else(bad)?;
    let venue = VenueId::from_id(venue).ok_or_else(bad)?;
    if symbol.is_empty() {
        return Err(bad());
    }
    Ok((venue, symbol.to_string()))
}

/// A timeframe the way traders write it: `15m`, `4h`, `1D`, `1W`, `1M`.
pub fn tf_label(tf: Timeframe) -> String {
    let m = tf.minutes();
    let (n, unit) = if m % 43_200 == 0 {
        (m / 43_200, "M")
    } else if m % 10_080 == 0 {
        (m / 10_080, "W")
    } else if m % 1_440 == 0 {
        (m / 1_440, "D")
    } else if m % 60 == 0 {
        (m / 60, "h")
    } else {
        (m, "m")
    };
    format!("{n}{unit}")
}

fn market_word(kind: MarketKind) -> &'static str {
    match kind {
        MarketKind::Spot => "spot",
        MarketKind::Perpetual => "perpetual",
        MarketKind::Futures => "dated futures",
    }
}

pub fn iso(ms: i64) -> String {
    jiff::Timestamp::from_millisecond(ms)
        .map(|t| t.to_string())
        .unwrap_or_else(|_| ms.to_string())
}

/// A price written with the digits the exchange uses for it.
pub fn fmt_price(rule: Option<PriceRule>, p: f64) -> String {
    match rule {
        Some(r) => format!("{:.*}", r.decimals_at(p) as usize, p),
        None => trim_number(format!("{p:.10}")),
    }
}

fn trim_number(s: String) -> String {
    if s.contains('.') {
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    } else {
        s
    }
}

fn chart_json(a: &Active) -> Value {
    let i = &a.instrument;
    let rule = i.price_rule;
    json!({
        "instrument": format!("{}:{}", a.venue.id(), i.symbol),
        "exchange": a.venue.exchange().display_name(),
        "venue": a.venue.display_name(),
        "market": market_word(i.kind),
        "symbol": i.symbol,
        "display": i.display,
        "timeframe": tf_label(a.tf),
        "priceRule": rule,
        "visibleRange": a.report.visible_range.map(|r| json!({ "from": iso(r.from), "to": iso(r.to) })),
    })
}

// ── chart_get_context ────────────────────────────────────────────────────────────────────

async fn context(ai: &AiService, state: &AppState) -> Result<Done, Failure> {
    let a = active(ai, state).await?;
    Ok(context_of(&a))
}

/// chart_get_context's answer for the chart `a`.
fn context_of(a: &Active) -> Done {
    let timeframes: Vec<String> = Timeframe::supported(a.venue)
        .into_iter()
        .map(tf_label)
        .collect();
    let others: Vec<Value> = a
        .report
        .cells
        .iter()
        .filter(|c| !c.active)
        .map(|c| {
            json!({
                "instrument": c.instrument,
                "timeframe": Timeframe::parse(&c.timeframe).map(tf_label).unwrap_or_else(|| c.timeframe.clone()),
            })
        })
        .collect();
    let chart = chart_json(a);
    let summary = format!("read the chart: {} {}", a.instrument.symbol, tf_label(a.tf));
    Done {
        result: json!({
            "chart": chart,
            "timeframesAvailable": timeframes,
            "drawings": a.report.drawings,
            "otherCharts": others,
            "now": iso(now_ms()),
            "timesAre": "UTC; a candle's time is its open time",
        }),
        summary,
    }
}

// ── chart_open ───────────────────────────────────────────────────────────────────────────

/// How long chart_open waits for the new chart's candles, and how often it looks.
const OPEN_TIMEOUT: Duration = Duration::from_secs(15);
const OPEN_POLL: Duration = Duration::from_millis(250);
/// Most one read of the chart may take while waiting, and most a whole chart_open may take
/// (round trips included), well inside the MCP client's 45 s.
const POLL_CAP: Duration = Duration::from_secs(3);
const OPEN_TOTAL: Duration = Duration::from_secs(30);

/// The instrument (venue and symbol) and the timeframe chart_open is asked for, each if given.
type OpenTargets = (Option<(VenueId, String)>, Option<Timeframe>);

/// What chart_open is asked to open: the instrument (venue and symbol) and the timeframe,
/// each when given; checked before anything is switched.
fn open_targets(req: &OpenChart) -> Result<OpenTargets, Failure> {
    let instrument = req
        .instrument
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let timeframe = req
        .timeframe
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if instrument.is_none() && timeframe.is_none() {
        return Err(Failure::new(
            "nothing was switched: give an instrument or a timeframe to open (or both)",
        ));
    }
    let instrument = instrument.map(split_instrument).transpose()?;
    let timeframe = timeframe
        .map(|t| {
            Timeframe::parse(t).ok_or_else(|| {
                Failure::new(format!(
                    "nothing was switched: {t:?} is not a timeframe; use one of chart_get_context's timeframesAvailable (for example 1h, 4h, 1D)"
                ))
            })
        })
        .transpose()?;
    Ok((instrument, timeframe))
}

/// Why `venue` cannot show `tf`, with the timeframes it publishes; None when it can.
fn timeframe_problem(venue: VenueId, tf: Timeframe) -> Option<String> {
    if tf.rest_interval(venue).is_some() {
        return None;
    }
    let available: Vec<String> = Timeframe::supported(venue)
        .into_iter()
        .map(tf_label)
        .collect();
    Some(format!(
        "{} does not publish {} candles; timeframes it publishes: {}",
        venue.display_name(),
        tf_label(tf),
        available.join(", ")
    ))
}

/// Symbols of a venue's list close to one it does not have: those it starts, then those
/// containing it, then those sharing its first three letters (at most five).
fn close_symbols<'a>(symbols: impl Iterator<Item = &'a str>, asked: &str) -> Vec<String> {
    let asked = asked.trim().to_uppercase();
    if asked.is_empty() {
        return Vec::new();
    }
    let head: String = asked.chars().take(3).collect();
    let mut scored: Vec<(u8, usize, String)> = symbols
        .filter_map(|s| {
            let u = s.to_uppercase();
            let score = if u.starts_with(&asked) || asked.starts_with(&u) {
                0
            } else if u.contains(&asked) {
                1
            } else if head.chars().count() == 3 && u.starts_with(&head) {
                2
            } else {
                return None;
            };
            Some((score, u.len().abs_diff(asked.len()), s.to_string()))
        })
        .collect();
    scored.sort();
    scored.into_iter().take(5).map(|(_, _, s)| s).collect()
}

/// Whether the chart now shows what chart_open asked for, with its candles.
#[derive(Debug, Clone, PartialEq)]
enum Verdict {
    Ready,
    Waiting,
    Failed(String),
}

fn load_verdict(
    key: &str,
    tf: Timeframe,
    load: Option<&LoadReport>,
    want_key: &str,
    want_tf: Timeframe,
) -> Verdict {
    // A refusal of the asked instrument fails at once; if the chart then fell back to
    // another timeframe (Vela's ChartCell does), say so.
    if let Some(l) = load.filter(|l| l.symbol.as_deref() == Some(want_key)) {
        if let Some(problem) = &l.problem {
            let mut reason = problem.clone();
            if key == want_key && tf != want_tf {
                reason.push_str(&format!("; the chart fell back to {}", tf_label(tf)));
            }
            return Verdict::Failed(reason);
        }
    }
    if key != want_key || tf != want_tf {
        return Verdict::Waiting;
    }
    let Some(l) = load else {
        return Verdict::Ready; // no load watched: the chart was already there
    };
    // The load must have ENDED on the asked market: Vela's load:end carries the market as
    // it is when it fires (load:start may still carry a superseded one).
    let ended_here = l.symbol.as_deref() == Some(want_key)
        && l.timeframe.as_deref().and_then(Timeframe::parse) == Some(want_tf);
    if l.pending || !ended_here {
        Verdict::Waiting
    } else if l.bars == Some(0) {
        Verdict::Failed("the chart loaded no candles for it".into())
    } else {
        Verdict::Ready
    }
}

/// The charts other than the active one whose instrument or timeframe changed (charts
/// linked to it in the layout follow its switch).
fn changed_cells(before: &[CellReport], after: &[CellReport]) -> Vec<Value> {
    let tf = |t: &str| {
        Timeframe::parse(t)
            .map(tf_label)
            .unwrap_or_else(|| t.to_string())
    };
    before
        .iter()
        .zip(after.iter())
        .filter(|(b, a)| {
            !a.active
                && (b.instrument != a.instrument
                    || Timeframe::parse(&b.timeframe) != Timeframe::parse(&a.timeframe))
        })
        .map(|(b, a)| {
            json!({
                "instrument": a.instrument,
                "timeframe": tf(&a.timeframe),
                "was": { "instrument": b.instrument, "timeframe": tf(&b.timeframe) },
            })
        })
        .collect()
}

/// Poll the chart until it is ready, failed or `timeout` passed; failures carry the chart
/// as it is now.
async fn wait_for_chart<F, Fut>(
    timeout: Duration,
    every: Duration,
    what: &str,
    mut poll: F,
) -> Result<Value, Failure>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<(Verdict, Value), Failure>>,
{
    let start = std::time::Instant::now();
    let mut last = Value::Null;
    loop {
        // A slow read counts as still waiting, so the deadline holds whatever the window does.
        let (verdict, chart) = match tokio::time::timeout(POLL_CAP, poll()).await {
            Ok(read) => read?,
            Err(_) => (Verdict::Waiting, last.clone()),
        };
        last = chart.clone();
        match verdict {
            Verdict::Ready => return Ok(chart),
            Verdict::Failed(reason) => {
                return Err(Failure::with(
                    format!("the chart could not open {what}: {reason}"),
                    json!({ "chart": chart }),
                ))
            }
            Verdict::Waiting if start.elapsed() >= timeout => {
                return Err(Failure::with(
                    format!(
                        "the chart did not finish loading {what} within {} s; it now shows the chart below. Tell the user, and draw nothing until chart_get_context shows the chart you need",
                        timeout.as_secs()
                    ),
                    json!({ "chart": chart }),
                ))
            }
            Verdict::Waiting => tokio::time::sleep(every).await,
        }
    }
}

/// chart_get_context's answer for the chart chart_open opened.
fn opened_payload(mut context: Value, switched: bool) -> Value {
    if let Some(o) = context.as_object_mut() {
        o.insert("switched".into(), json!(switched));
        let note = if switched {
            "The user's chart now shows this instrument and timeframe: say so in your reply (for example 'I switched your chart to BTC/USDT 1D'). Draw with expect set to this chart."
        } else {
            "The chart already showed this instrument and timeframe; nothing was switched. Draw with expect set to this chart."
        };
        o.insert("note".into(), json!(note));
    }
    context
}

/// The instrument, or a refusal naming the venue's close matches.
async fn resolve_or_suggest(
    state: &AppState,
    venue: VenueId,
    symbol: &str,
    now: &Active,
) -> Result<Instrument, Failure> {
    match resolve_instrument(state, venue, symbol).await {
        Ok(i) => Ok(i),
        Err(f) => {
            let close =
                match tokio::time::timeout(INSTRUMENT_TIMEOUT, state.market.instruments(venue))
                    .await
                {
                    Ok(Ok(list)) => close_symbols(list.iter().map(|i| i.symbol.as_str()), symbol),
                    _ => Vec::new(),
                };
            let key = format!("{}:{symbol}", venue.id());
            let close_keys: Vec<String> = close
                .iter()
                .map(|s| format!("{}:{s}", venue.id()))
                .collect();
            Err(Failure::with(
                format!(
                    "nothing was switched: {key} is not an instrument on {} ({}){}",
                    venue.display_name(),
                    f.message,
                    if close_keys.is_empty() {
                        String::new()
                    } else {
                        format!("; close matches: {}", close_keys.join(", "))
                    }
                ),
                json!({ "closeMatches": close_keys, "chart": chart_json(now) }),
            ))
        }
    }
}

async fn open_chart(ai: &AiService, state: &AppState, req: OpenChart) -> Result<Done, Failure> {
    let (want_instrument, want_tf) = open_targets(&req)?;
    let before = active(ai, state).await?;
    let venue = want_instrument.as_ref().map_or(before.venue, |(v, _)| *v);
    let symbol = match &want_instrument {
        Some((v, s)) => resolve_or_suggest(state, *v, s, &before).await?.symbol,
        None => before.instrument.symbol.clone(),
    };
    let tf = want_tf.unwrap_or(before.tf);
    if let Some(problem) = timeframe_problem(venue, tf) {
        let hint = if want_tf.is_none() {
            "; pass one of them as timeframe"
        } else {
            ""
        };
        return Err(Failure::with(
            format!("nothing was switched: {problem}{hint}"),
            json!({ "chart": chart_json(&before) }),
        ));
    }
    let key = format!("{}:{symbol}", venue.id());
    let what = format!("{symbol} {}", tf_label(tf));
    let new_instrument = key != instrument_key(&before);
    let new_tf = tf != before.tf;
    if new_instrument || new_tf {
        // The window switches the ACTIVE chart through Vela's own setSymbol / setTimeframe,
        // the path its symbol search and timeframe picker take. Charts linked to it in the
        // layout follow, as on any switch (VelaWorkspace.propagateMarket); every instrument
        // keeps its own drawings. The answer lists every chart that changed.
        bridge(
            ai,
            "open",
            json!({
                "instrument": new_instrument.then(|| key.clone()),
                "timeframe": new_tf.then(|| tf.source_label()),
            }),
        )
        .await?;
        let key = &key;
        wait_for_chart(OPEN_TIMEOUT, OPEN_POLL, &what, || async move {
            let a = active(ai, state).await?;
            let verdict = load_verdict(&instrument_key(&a), a.tf, a.report.load.as_ref(), key, tf);
            Ok((verdict, chart_json(&a)))
        })
        .await?;
    }
    let after = active(ai, state).await?;
    let mut result = opened_payload(context_of(&after).result, new_instrument || new_tf);
    let also = changed_cells(&before.report.cells, &after.report.cells);
    if !also.is_empty() {
        result["alsoChanged"] = json!(also);
        result["alsoChangedAre"] = json!("Charts linked to the active one in the user's layout followed the switch (as they do when the user switches): tell the user these changed too.");
    }
    Ok(Done {
        result,
        summary: if new_instrument || new_tf {
            format!("opened {what}")
        } else {
            format!("{what} was already open")
        },
    })
}

// ── chart_get_candles ────────────────────────────────────────────────────────────────────

async fn candles(ai: &AiService, state: &AppState, req: GetCandles) -> Result<Done, Failure> {
    // Only what was left out comes from the active chart.
    let (venue, symbol, tf) = match (&req.instrument, &req.timeframe) {
        (Some(i), Some(t)) => {
            let (v, s) = split_instrument(i)?;
            (v, s, parse_tf(t)?)
        }
        _ => {
            let a = active(ai, state).await?;
            let (v, s) = match &req.instrument {
                Some(i) => split_instrument(i)?,
                None => (a.venue, a.instrument.symbol.clone()),
            };
            let tf = match &req.timeframe {
                Some(t) => parse_tf(t)?,
                None => a.tf,
            };
            (v, s, tf)
        }
    };
    if tf.rest_interval(venue).is_none() {
        let offered: Vec<String> = Timeframe::supported(venue)
            .into_iter()
            .map(tf_label)
            .collect();
        return Err(Failure::with(
            format!("{} has no {} candles", venue.display_name(), tf_label(tf)),
            json!({ "timeframesAvailable": offered }),
        ));
    }
    let instrument = resolve_instrument(state, venue, &symbol).await?;
    let count = req.count.unwrap_or(DEFAULT_CANDLES).clamp(1, MAX_CANDLES);
    let key = SeriesKey {
        venue,
        symbol: symbol.clone(),
        tf,
    };
    // Its own cancel token: a chart moving to another market must not cancel this read.
    let token = tokio_util::sync::CancellationToken::new();
    let history = tokio::time::timeout(
        CANDLE_TIMEOUT,
        state.market.history_uncoalesced(
            &key,
            HistoryRange {
                from: None,
                to: None,
                limit: Some(count),
            },
            &token,
        ),
    )
    .await
    .map_err(|_| {
        token.cancel();
        Failure::new("the exchange did not answer in time")
    })?
    .map_err(|e| Failure::new(format!("the exchange refused: {e}")))?;
    let rule = instrument.price_rule;
    let now = now_ms();
    let forming = history
        .bars
        .last()
        .is_some_and(|b| candle_close_ms(tf, b.time) > now);
    let rows: Vec<Value> = history
        .bars
        .iter()
        .map(|b| {
            json!([
                iso(b.time),
                fmt_price(rule, b.open),
                fmt_price(rule, b.high),
                fmt_price(rule, b.low),
                fmt_price(rule, b.close),
                trim_number(format!("{:.8}", b.volume)),
            ])
        })
        .collect();
    let summary = format!("read {} {} candles of {}", rows.len(), tf_label(tf), symbol);
    Ok(Done {
        result: json!({
            "instrument": format!("{}:{}", venue.id(), symbol),
            "exchange": venue.exchange().display_name(),
            "venue": venue.display_name(),
            "display": instrument.display,
            "timeframe": tf_label(tf),
            "priceRule": rule,
            "columns": ["time (UTC, candle open)", "open", "high", "low", "close", "volume (base asset)"],
            "candles": rows,
            "lastCandleForming": forming,
            "historyExhausted": history.exhausted,
        }),
        summary,
    })
}

fn parse_tf(raw: &str) -> Result<Timeframe, Failure> {
    Timeframe::parse(raw).ok_or_else(|| {
        Failure::new(format!(
            "{raw} is not a timeframe: write it as 15m, 1h, 4h, 1D, 1W or 1M"
        ))
    })
}

// ── chart_list_drawings ──────────────────────────────────────────────────────────────────

async fn list(ai: &AiService, state: &AppState) -> Result<Done, Failure> {
    let a = active(ai, state).await?;
    let mut raw = bridge(ai, "list", Value::Null).await?;
    let rule = a.instrument.price_rule;
    if let Some(items) = raw.get_mut("drawings").and_then(Value::as_array_mut) {
        for d in items.iter_mut() {
            present_drawing(d, rule);
        }
    }
    let n = raw
        .get("drawings")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    Ok(Done {
        result: json!({ "chart": chart_json(&a), "drawings": raw["drawings"] }),
        summary: format!(
            "listed {} on {} {}",
            plural(n, "drawing"),
            a.instrument.symbol,
            tf_label(a.tf)
        ),
    })
}

/// A drawing as the assistant reads it, the same in a list and a create's read-back:
/// ISO times and exchange-formatted prices, a position's levels included.
fn present_drawing(d: &mut Value, rule: Option<PriceRule>) {
    present_anchors(d, rule);
    present_position(d, rule);
}

/// A time the chart reports, in whole milliseconds. A drawing placed by hand may carry a
/// fractional millisecond (Vela interpolates between bars).
fn time_ms(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| {
        v.as_f64()
            .filter(|f| f.is_finite() && f.abs() <= 9.0e15)
            .map(|f| f.round() as i64)
    })
}

/// Anchors as the assistant reads them: ISO times and exchange-formatted prices.
fn present_anchors(d: &mut Value, rule: Option<PriceRule>) {
    if let Some(anchors) = d.get_mut("anchors").and_then(Value::as_array_mut) {
        for p in anchors.iter_mut() {
            let time = p.get("time").and_then(time_ms);
            let price = p.get("price").and_then(Value::as_f64);
            let role = p.get("role").cloned();
            let axes = p.get("axes").and_then(Value::as_str).map(String::from);
            let mut out = json!({
                "time": time.map(iso),
                "price": price.map(|v| fmt_price(rule, v)),
            });
            // A native tool's anchor carries its slot: its role, and the axes the tool reads.
            // Where only the time matters, the price is just the handle's place: left out.
            if let Some(o) = out.as_object_mut() {
                if let Some(r) = role {
                    o.insert("role".into(), r);
                }
                if let Some(ax) = axes {
                    if ax == "time" {
                        o.remove("price");
                    }
                    o.insert("axes".into(), json!(ax));
                }
            }
            *p = out;
        }
    }
}

// ── drawings_create ──────────────────────────────────────────────────────────────────────

/// A drawing the window can place as given: times in epoch ms, prices on the grid.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Placed {
    kind: DrawingKind,
    /// `[time, price]` per anchor; a missing time is chosen by the window (a level's label
    /// spot, a zone's open end, a position's right edge), and so is a missing price on an
    /// anchor whose price the tool ignores.
    points: Vec<(Option<i64>, Option<f64>)>,
    label: Option<String>,
    role: Role,
    /// position, native: the Vela type id the window creates.
    tool: Option<String>,
    /// position, native: settings by key, checked against the tool in the window.
    settings: Option<serde_json::Map<String, Value>>,
    /// position: the side asked for (the read-back must show it).
    side: Option<Side>,
}

impl Placed {
    /// A position whose entry time was left out (`type: position` without `from`).
    fn needs_start(&self) -> bool {
        self.kind == DrawingKind::Position && self.points.first().is_some_and(|(t, _)| t.is_none())
    }
}

pub fn parse_time(t: &TimeArg) -> Result<i64, String> {
    let ms = match t {
        TimeArg::Millis(ms) => *ms,
        TimeArg::Number(f) => {
            if !f.is_finite() || f.fract() != 0.0 || f.abs() > 9.0e15 {
                return Err(format!("{f} is not a time in whole epoch milliseconds"));
            }
            *f as i64
        }
        TimeArg::Text(s) => {
            let s = s.trim();
            if let Ok(ts) = s.parse::<jiff::Timestamp>() {
                ts.as_millisecond()
            } else if let Ok(dt) = s.parse::<jiff::civil::DateTime>() {
                dt.to_zoned_datetime(jiff::tz::TimeZone::UTC)
                    .map_err(|e| format!("{s}: {e}"))?
                    .timestamp()
                    .as_millisecond()
            } else if let Ok(d) = s.parse::<jiff::civil::Date>() {
                d.to_zoned_datetime(jiff::tz::TimeZone::UTC)
                    .map_err(|e| format!("{s}: {e}"))?
                    .timestamp()
                    .as_millisecond()
            } else {
                return Err(format!(
                    "{s} is not a time: use ISO 8601 such as 2026-12-01 or 2026-12-01T04:00:00Z, or epoch milliseconds"
                ));
            }
        }
    };
    let latest = now_ms() + 366 * 86_400_000;
    if !(EARLIEST_MS..=latest).contains(&ms) {
        return Err(format!("{} is outside the charted years", iso(ms)));
    }
    Ok(ms)
}

/// Check one drawing and bring it into the form the window places. Every problem is
/// reported; nothing is guessed or rounded.
pub fn place(
    spec: &DrawingSpec,
    rule: Option<PriceRule>,
    symbol: &str,
) -> Result<Placed, Vec<String>> {
    let mut problems = Vec::new();
    let mut price = |name: &str, v: Option<f64>| -> Option<f64> {
        match v {
            None => {
                problems.push(format!("{name} is required"));
                None
            }
            Some(p) if !p.is_finite() || p <= 0.0 || p > MAX_PRICE => {
                problems.push(format!("{name} {p} is not a price"));
                None
            }
            Some(p) => {
                if let Some(r) = rule {
                    if !r.is_valid(p) {
                        let nearest = r.round(p);
                        problems.push(format!(
                            "{name} {p} is not a price {symbol} trades at; the nearest valid price is {}",
                            fmt_price(rule, nearest)
                        ));
                        return None;
                    }
                }
                Some(p)
            }
        }
    };
    let mut times: Vec<String> = Vec::new();
    let mut other: Vec<String> = Vec::new();
    let mut time = |name: &str, v: &Option<TimeArg>, required: bool| -> Option<i64> {
        match v {
            None => {
                if required {
                    times.push(format!("{name} is required"));
                }
                None
            }
            Some(t) => match parse_time(t) {
                Ok(ms) => Some(ms),
                Err(e) => {
                    times.push(format!("{name}: {e}"));
                    None
                }
            },
        }
    };
    let points = match spec.kind {
        DrawingKind::Level => {
            let p = price("price", spec.price);
            let t = time("from", &spec.from, false);
            vec![(t, p)]
        }
        DrawingKind::Zone => {
            let top = price("top", spec.top);
            let bottom = price("bottom", spec.bottom);
            let from = time("from", &spec.from, false);
            let to = time("to", &spec.to, false);
            if let (Some(a), Some(b)) = (top, bottom) {
                if a <= b {
                    problems.push(format!("top {a} must be above bottom {b}"));
                }
            }
            if let (Some(a), Some(b)) = (from, to) {
                if b <= a {
                    times.push("to must be after from".into());
                }
            }
            vec![(from, top), (to, bottom)]
        }
        DrawingKind::Trendline => {
            let p1 = price("from_price", spec.from_price);
            let p2 = price("to_price", spec.to_price);
            let t1 = time("from", &spec.from, true);
            let t2 = time("to", &spec.to, true);
            if let (Some(a), Some(b)) = (t1, t2) {
                if b <= a {
                    times.push("to must be after from".into());
                }
            }
            vec![(t1, p1), (t2, p2)]
        }
        DrawingKind::Vline => {
            let t = time("time", &spec.time, true);
            vec![(t, None)]
        }
        DrawingKind::Text => {
            let p = price("price", spec.price);
            let t = time("time", &spec.time, true);
            vec![(t, p)]
        }
        DrawingKind::Position => {
            let entry = price("entry", spec.entry);
            let stop = price("stop", spec.stop);
            let target = price("target", spec.target);
            // Omitted: the entry starts at the chart's latest candle (filled in before drawing).
            let from = time("from", &spec.from, false);
            let to = time("to", &spec.to, false);
            match spec.side {
                None => other.push("side is required: long or short".into()),
                Some(side) => {
                    if let (Some(e), Some(s), Some(t)) = (entry, stop, target) {
                        if let Some(p) = position_order_problem(side, e, s, t, rule) {
                            other.push(p);
                        }
                    }
                }
            }
            if let (Some(a), Some(b)) = (from, to) {
                if b <= a {
                    other.push("to must be after from".into());
                }
            }
            // Vela's position: entry at its start, stop and target at its right edge.
            vec![(from, entry), (to, stop), (to, target)]
        }
        DrawingKind::Native => {
            let anchors = spec.anchors.as_deref().unwrap_or_default();
            if anchors.is_empty() {
                other.push(
                    "anchors are required (chart_drawing_tools gives each tool's slots)".into(),
                );
            } else if anchors.len() > MAX_ANCHORS {
                other.push(format!(
                    "at most {MAX_ANCHORS} anchors (got {})",
                    anchors.len()
                ));
            }
            let mut points = Vec::with_capacity(anchors.len());
            for (j, a) in anchors.iter().take(MAX_ANCHORS).enumerate() {
                if a.time.is_none() && a.price.is_none() {
                    other.push(format!("anchors[{j}] needs a time, a price or both"));
                }
                let t = time(&format!("anchors[{j}].time"), &a.time, false);
                let p = a
                    .price
                    .and_then(|v| price(&format!("anchors[{j}].price"), Some(v)));
                points.push((t, p));
            }
            if spec.tool.as_deref() == Some(POSITION_TOOL) {
                other.extend(native_position_problems(&points, spec.side, rule));
            }
            points
        }
    };
    match spec.kind {
        DrawingKind::Position | DrawingKind::Native => {
            other.extend(stray_fields(spec));
            if let Some(map) = &spec.settings {
                if map.len() > MAX_SETTINGS {
                    other.push(format!(
                        "at most {MAX_SETTINGS} settings (got {})",
                        map.len()
                    ));
                }
                if serde_json::to_string(map).map_or(0, |j| j.len()) > MAX_SETTINGS_BYTES {
                    other.push(format!(
                        "settings are larger than {MAX_SETTINGS_BYTES} bytes"
                    ));
                }
            }
        }
        _ => {}
    }
    let tool = match spec.kind {
        DrawingKind::Position => Some(POSITION_TOOL.to_string()),
        DrawingKind::Native => match spec.tool.as_deref().map(str::trim) {
            None | Some("") => {
                other.push("tool is required: a type id from chart_drawing_tools".into());
                None
            }
            Some(t)
                if t.chars().count() > TOOL_ID_MAX_CHARS || t.chars().any(char::is_whitespace) =>
            {
                other.push(format!(
                    "tool {t:?} is not a type id: use the `type` chart_drawing_tools gives (for example fibretracement)"
                ));
                None
            }
            Some(t) => Some(t.to_string()),
        },
        _ => None,
    };
    let label = spec
        .label
        .as_deref()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from);
    let max_label = match spec.kind {
        DrawingKind::Position | DrawingKind::Native => NATIVE_TEXT_MAX_CHARS,
        _ => LABEL_MAX_CHARS,
    };
    if let Some(l) = &label {
        if l.chars().count() > max_label {
            problems.push(format!("label is longer than {max_label} characters"));
        }
    }
    if label.is_some() && tool.as_deref() == Some(POSITION_TOOL) {
        problems.push(
            "a position takes no label (takesLabel: false): leave label out and name the plan in your reply".into(),
        );
    }
    if spec.kind == DrawingKind::Text && label.is_none() {
        problems.push("label is required for text".into());
    }
    problems.extend(times);
    problems.extend(other);
    if !problems.is_empty() {
        return Err(problems);
    }
    let native = matches!(spec.kind, DrawingKind::Position | DrawingKind::Native);
    let mut settings = if native { spec.settings.clone() } else { None };
    // Vela's position shows "Loss · Size" by default, computed from its placeholder account
    // (10000) and risk (1%): hidden unless the user gave their own balance or risk.
    if tool.as_deref() == Some(POSITION_TOOL) {
        let given = |k: &str| settings.as_ref().is_some_and(|m| m.contains_key(k));
        if !given("accountBalance") && !given("riskPercent") && !given("showLossSize") {
            settings
                .get_or_insert_with(serde_json::Map::new)
                .insert("showLossSize".into(), json!(false));
        }
    }
    Ok(Placed {
        kind: spec.kind,
        points,
        label,
        role: spec.role.unwrap_or(Role::Neutral),
        tool,
        settings,
        side: if native { spec.side } else { None },
    })
}

/// A refused call in one line: each problem by drawing, then which drawings were not drawn
/// only because of those.
fn refusal_message(problems: &[(usize, Vec<String>)], total: usize) -> String {
    let said: Vec<String> = problems
        .iter()
        .flat_map(|(i, list)| list.iter().map(move |m| format!("drawing {i}: {m}")))
        .collect();
    let refused: Vec<usize> = problems.iter().map(|(i, _)| *i).collect();
    let rest: Vec<usize> = (0..total).filter(|i| !refused.contains(i)).collect();
    let list = |ids: &[usize]| -> String {
        let run = ids.len() > 2 && ids.windows(2).all(|w| w[1] == w[0] + 1);
        if run {
            format!("{}-{}", ids[0], ids[ids.len() - 1])
        } else {
            ids.iter()
                .map(usize::to_string)
                .collect::<Vec<_>>()
                .join(", ")
        }
    };
    let mut out = format!("nothing was drawn: {}", said.join("; "));
    if !rest.is_empty() {
        let because = if refused.len() == 1 {
            format!("drawing {}", refused[0])
        } else {
            format!("drawings {}", list(&refused))
        };
        if rest.len() == 1 {
            out.push_str(&format!(
                "; drawing {} was not drawn because of {because}",
                rest[0]
            ));
        } else {
            out.push_str(&format!(
                "; drawings {} were not drawn because of {because}",
                list(&rest)
            ));
        }
    }
    out
}

/// Vela's type id of the Long/Short Position tool.
pub const POSITION_TOOL: &str = "position";

/// Why entry, stop and target do not make a `side` position (None when they do).
fn position_order_problem(
    side: Side,
    entry: f64,
    stop: f64,
    target: f64,
    rule: Option<PriceRule>,
) -> Option<String> {
    let f = |p| fmt_price(rule, p);
    let ok = match side {
        Side::Short => target < entry && entry < stop,
        Side::Long => stop < entry && entry < target,
    };
    (!ok).then(|| match side {
        Side::Short => format!(
            "a short needs target < entry < stop (got target {}, entry {}, stop {}); for a long, send side long",
            f(target),
            f(entry),
            f(stop)
        ),
        Side::Long => format!(
            "a long needs stop < entry < target (got stop {}, entry {}, target {}); for a short, send side short",
            f(stop),
            f(entry),
            f(target)
        ),
    })
}

/// A native `position`: anchors are entry, stop, target; the stop and target must sit on
/// either side of the entry, on the side asked for if one is, and end after it starts.
fn native_position_problems(
    points: &[(Option<i64>, Option<f64>)],
    side: Option<Side>,
    rule: Option<PriceRule>,
) -> Vec<String> {
    let mut out = Vec::new();
    if points.len() != 3 {
        out.push(format!(
            "a position has 3 anchors: entry {{time, price}}, stop {{time, price}}, target {{time, price}} (got {}); or send type position with side, entry, stop, target, from and to",
            points.len()
        ));
        return out;
    }
    let (e, s, t) = (points[0], points[1], points[2]);
    if let (Some(ep), Some(sp), Some(tp)) = (e.1, s.1, t.1) {
        let side = side.unwrap_or(if tp < ep { Side::Short } else { Side::Long });
        if let Some(p) = position_order_problem(side, ep, sp, tp, rule) {
            out.push(p);
        }
    } else {
        out.push("a position's entry, stop and target each need a price".into());
    }
    if let Some(et) = e.0 {
        if [s.0, t.0].into_iter().flatten().any(|x| x <= et) {
            out.push(
                "the stop and target times (the box's right edge) must be after the entry time"
                    .into(),
            );
        }
    } else {
        out.push("anchors[0] (entry) needs a time".into());
    }
    out
}

/// Fields of the five simple kinds sent with a position or native item: refused, so a
/// mistaken item is explained rather than half drawn.
fn stray_fields(spec: &DrawingSpec) -> Vec<String> {
    let native = spec.kind == DrawingKind::Native;
    let mut used = Vec::new();
    let mut check = |name: &str, present: bool| {
        if present {
            used.push(name.to_string());
        }
    };
    check("price", spec.price.is_some());
    check("top", spec.top.is_some());
    check("bottom", spec.bottom.is_some());
    check("from_price", spec.from_price.is_some());
    check("to_price", spec.to_price.is_some());
    check("time", spec.time.is_some());
    if native {
        check("from", spec.from.is_some());
        check("to", spec.to.is_some());
        check("entry", spec.entry.is_some());
        check("stop", spec.stop.is_some());
        check("target", spec.target.is_some());
    } else {
        check("tool", spec.tool.is_some());
        check("anchors", spec.anchors.is_some());
    }
    if native && spec.side.is_some() && spec.tool.as_deref() != Some(POSITION_TOOL) {
        check("side", true);
    }
    if used.is_empty() {
        return Vec::new();
    }
    vec![if native {
        format!(
            "{} not used by a native item: give its points as anchors",
            used.join(", ")
        )
    } else {
        format!(
            "{} not used by a position: give side, entry, stop, target, from and to",
            used.join(", ")
        )
    }]
}

fn instrument_key(a: &Active) -> String {
    format!("{}:{}", a.venue.id(), a.instrument.symbol)
}

/// The assistant's idea of the chart must still be the chart: otherwise nothing is done
/// (`what`: "drawn", "removed") and the chart as it is now is returned.
fn check_expect(a: &Active, expect: &Expect, what: &str) -> Result<(), Failure> {
    let key = instrument_key(a);
    let instrument_moved = expect.instrument.as_ref().is_some_and(|i| i != &key);
    let tf_moved = match &expect.timeframe {
        Some(t) => Timeframe::parse(t) != Some(a.tf),
        None => false,
    };
    if instrument_moved || tf_moved {
        return Err(Failure::with(
            format!(
                "nothing was {what}: the chart now shows {key} {}, not what you expected; read it again",
                tf_label(a.tf)
            ),
            json!({ "chart": chart_json(a) }),
        ));
    }
    Ok(())
}

async fn create(ai: &AiService, state: &AppState, req: CreateDrawings) -> Result<Done, Failure> {
    if req.drawings.is_empty() || req.drawings.len() > MAX_DRAWINGS_PER_CALL {
        return Err(Failure::new(format!(
            "send 1 to {MAX_DRAWINGS_PER_CALL} drawings per call (got {})",
            req.drawings.len()
        )));
    }
    let a = active(ai, state).await?;
    let key = instrument_key(&a);
    check_expect(&a, &req.expect, "drawn")?;
    let rule = a.instrument.price_rule;
    let mut placed = Vec::new();
    let mut problems = Vec::new();
    for (i, spec) in req.drawings.iter().enumerate() {
        match place(spec, rule, &a.instrument.symbol) {
            Ok(p) => placed.push(p),
            Err(list) => problems.push(json!({ "drawing": i, "problems": list })),
        }
    }
    if !problems.is_empty() {
        let lines: Vec<(usize, Vec<String>)> = problems
            .iter()
            .map(|p| {
                let i = p["drawing"].as_u64().unwrap_or_default() as usize;
                let list = p["problems"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(Value::as_str)
                            .map(String::from)
                            .collect()
                    })
                    .unwrap_or_default();
                (i, list)
            })
            .collect();
        return Err(Failure::with(
            refusal_message(&lines, req.drawings.len()),
            json!({ "drawings": problems, "priceRule": rule }),
        ));
    }
    // A position given without `from` starts at the chart's latest candle: the user named
    // its prices, and the entry is now.
    if placed.iter().any(Placed::needs_start) {
        let Some(bar) = latest_bar(state, &a).await else {
            return Err(Failure::new(
                "the chart's latest candle could not be read to start the position; give `from` (the entry time) or try again",
            ));
        };
        for p in placed.iter_mut().filter(|p| p.needs_start()) {
            p.points[0].0 = Some(bar.time);
        }
    }
    // A vertical line's price only pins its drag handle (so does the price of a native
    // anchor whose tool reads only its time): the middle of the call's prices, on the
    // exchange grid, or with no price in the call the chart's latest close.
    let needs_handle = placed.iter().any(|p| {
        p.kind == DrawingKind::Vline
            || (p.kind == DrawingKind::Native && p.points.iter().any(|(_, price)| price.is_none()))
    });
    let ref_price = if !needs_handle {
        None
    } else {
        match handle_price(&placed, rule) {
            Some(p) => Some(p),
            None => latest_bar(state, &a).await.map(|b| b.close),
        }
    };
    let answer = bridge(
        ai,
        "create",
        json!({
            "instrument": key,
            "timeframe": a.report.timeframe,
            "drawings": placed,
            "refPrice": ref_price,
        }),
    )
    .await?;
    let created = answer
        .get("created")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    // Read-back: every drawing must be on the chart where it was asked for.
    let mut verified_all = created.len() == placed.len();
    let mut drawn = Vec::new();
    for (asked, got) in placed.iter().zip(created.iter()) {
        let mismatches = verify(asked, got);
        let ok = mismatches.is_empty();
        verified_all &= ok;
        let mut item = got.clone();
        present_drawing(&mut item, rule);
        if let Some(o) = item.as_object_mut() {
            if let Some(note) = sizing_note(asked) {
                o.insert("sizing".into(), json!(note));
            }
            o.insert("verified".into(), json!(ok));
            if !ok {
                o.insert("mismatches".into(), json!(mismatches));
            }
        }
        drawn.push(item);
    }
    let appeared = what_appeared(&drawn);
    let summary = format!(
        "drew {} on {} {}{}",
        plural(drawn.len(), "drawing"),
        a.instrument.symbol,
        tf_label(a.tf),
        if verified_all {
            ""
        } else {
            " (not all verified)"
        }
    );
    Ok(Done {
        result: json!({
            "chart": chart_json(&a),
            "drawn": drawn,
            "allVerified": verified_all,
            "appeared": appeared,
            "byAssistantOnChart": answer.get("byAssistant"),
            "note": "Drawn as ordinary chart drawings in the 'AI assistant' group; the user can move, edit or delete them, and Ctrl+Z undoes them one by one.",
        }),
        summary,
    })
}

/// What a read-back put on the chart, by native tool in the order drawn, for the reply:
/// "4 drawings: 2 × Horizontal Line, 1 × Rectangle, 1 × Long/Short Position".
fn what_appeared(drawn: &[Value]) -> String {
    let mut counts: Vec<(String, usize)> = Vec::new();
    for d in drawn {
        let name = d
            .get("toolLabel")
            .or_else(|| d.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("drawing")
            .to_string();
        match counts.iter_mut().find(|(n, _)| *n == name) {
            Some((_, c)) => *c += 1,
            None => counts.push((name, 1)),
        }
    }
    let parts: Vec<String> = counts.iter().map(|(n, c)| format!("{c} × {n}")).collect();
    format!("{}: {}", plural(drawn.len(), "drawing"), parts.join(", "))
}

/// The middle of the prices a call gives, on the exchange grid (None without prices).
pub fn handle_price(placed: &[Placed], rule: Option<PriceRule>) -> Option<f64> {
    let prices = placed
        .iter()
        .flat_map(|p| p.points.iter().filter_map(|(_, price)| *price));
    let (lo, hi) = prices.fold(None, |acc: Option<(f64, f64)>, p| {
        Some(acc.map_or((p, p), |(lo, hi)| (lo.min(p), hi.max(p))))
    })?;
    let mid = (lo + hi) / 2.0;
    Some(rule.map_or(mid, |r| r.round(mid)))
}

/// The active chart's latest candle (it may still be forming), if it can be had quickly.
async fn latest_bar(
    state: &AppState,
    a: &Active,
) -> Option<institutionalcharts_market::model::Bar> {
    let key = SeriesKey {
        venue: a.venue,
        symbol: a.instrument.symbol.clone(),
        tf: a.tf,
    };
    let token = tokio_util::sync::CancellationToken::new();
    let read = state.market.history_uncoalesced(
        &key,
        HistoryRange {
            from: None,
            to: None,
            limit: Some(1),
        },
        &token,
    );
    match tokio::time::timeout(Duration::from_secs(5), read).await {
        Ok(Ok(page)) => page.bars.last().cloned(),
        _ => {
            token.cancel();
            None
        }
    }
}

/// How the drawing read back from the chart differs from what was asked (empty: as asked).
/// Every anchor that was asked for must be exactly where it was asked for; anchors the window
/// chose (a zone's open end, the handle of a vertical line) only have to exist.
pub fn verify(asked: &Placed, got: &Value) -> Vec<String> {
    let mut out = Vec::new();
    // Anchor by anchor, in order: one the chart cannot report as a whole-millisecond time
    // and a price fails the check rather than shifting the others.
    let anchors: Vec<(Option<i64>, Option<f64>)> = got
        .get("anchors")
        .and_then(Value::as_array)
        .map(|v| {
            v.iter()
                .map(|p| {
                    (
                        p.get("time").and_then(time_ms),
                        p.get("price").and_then(Value::as_f64),
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let native = asked.tool.is_some();
    if native {
        let tool = asked.tool.as_deref().unwrap_or_default();
        if got.get("type").and_then(Value::as_str) != Some(tool) {
            out.push(format!(
                "the chart holds a {} where a {tool} was asked for",
                got.get("type").and_then(Value::as_str).unwrap_or("nothing")
            ));
        }
        if anchors.len() != asked.points.len() {
            out.push(format!(
                "{} anchors on the chart, {} asked for",
                anchors.len(),
                asked.points.len()
            ));
        }
    } else {
        if got.get("kind") != Some(&json!(asked.kind)) {
            out.push(format!(
                "the chart holds a {} drawing",
                got.get("type").unwrap_or(&Value::Null)
            ));
        }
        if anchors.len() < asked.points.len() {
            out.push(format!(
                "{} anchors on the chart, {} asked for",
                anchors.len(),
                asked.points.len()
            ));
        }
    }
    let got_label = got.get("label").and_then(Value::as_str);
    if (!native || asked.label.is_some()) && got_label != asked.label.as_deref() {
        out.push(format!(
            "its text reads {got_label:?}, not {:?}",
            asked.label
        ));
    }
    for (j, ((t, p), (gt, gp))) in asked.points.iter().zip(anchors.iter()).enumerate() {
        let ok = gt.is_some()
            && gp.is_some()
            && t.is_none_or(|t| Some(t) == *gt)
            && p.is_none_or(|p| gp.is_some_and(|gp| (p - gp).abs() <= f64::EPSILON * p.abs()));
        if !ok {
            out.push(format!("anchor {j} is not where it was asked for"));
        }
    }
    if let Some(settings) = &asked.settings {
        let back = got.get("settings");
        for (k, v) in settings {
            let g = back.and_then(|b| b.get(k));
            if !g.is_some_and(|g| same_value(v, g)) {
                out.push(format!(
                    "setting {k} reads {} on the chart, not {v}",
                    g.unwrap_or(&Value::Null)
                ));
            }
        }
    }
    if let Some(side) = asked.side {
        let got_side = got.pointer("/position/side");
        if got_side != Some(&json!(side)) {
            out.push(format!(
                "the position reads as {}, not {}",
                got_side.unwrap_or(&Value::Null),
                json!(side)
            ));
        }
    }
    out
}

/// JSON values equal, numbers to a relative 1e-9 (a setting the tool derives, like a
/// position's size, comes back through floating point).
fn same_value(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => match (x.as_f64(), y.as_f64()) {
            (Some(x), Some(y)) => (x - y).abs() <= 1e-9 * x.abs().max(y.abs()).max(1.0),
            _ => x == y,
        },
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(a, b)| same_value(a, b))
        }
        (Value::Object(x), Value::Object(y)) => x
            .iter()
            .all(|(k, v)| y.get(k).is_some_and(|w| same_value(v, w))),
        _ => a == b,
    }
}

/// A position's read-back with exchange-formatted prices and ISO times.
/// For a position drawn without the user's account balance and risk %: the size and money at
/// risk the chart shows come from Vela's placeholder defaults, not from the user.
fn sizing_note(asked: &Placed) -> Option<String> {
    let is_position = asked.kind == DrawingKind::Position
        || (asked.kind == DrawingKind::Native && asked.tool.as_deref() == Some(POSITION_TOOL));
    if !is_position {
        return None;
    }
    let set = |k: &str| asked.settings.as_ref().is_some_and(|s| s.contains_key(k));
    let unset: Vec<&str> = ["accountBalance", "riskPercent"]
        .into_iter()
        .filter(|k| !set(k))
        .collect();
    if unset.is_empty() {
        return None;
    }
    let hidden = asked.settings.as_ref().and_then(|s| s.get("showLossSize")) == Some(&json!(false))
        && unset.len() == 2;
    Some(format!(
        "{} not set by the user: the position size and money at risk Vela computes come from its placeholder defaults (account balance 10000, risk 1%), not from the user's account.{} Do not quote them; ask the user for their own values if sizing matters.",
        unset.join(" and "),
        if hidden {
            " So the Loss · Size label is hidden (showLossSize false)."
        } else {
            ""
        }
    ))
}

fn present_position(d: &mut Value, rule: Option<PriceRule>) {
    let Some(p) = d.get_mut("position").and_then(Value::as_object_mut) else {
        return;
    };
    for k in ["entry", "stop", "target"] {
        if let Some(v) = p.get(k).and_then(Value::as_f64) {
            p.insert(k.into(), json!(fmt_price(rule, v)));
        }
    }
    for k in ["from", "to"] {
        if let Some(v) = p.get(k).and_then(time_ms) {
            p.insert(k.into(), json!(iso(v)));
        }
    }
}

fn plural(n: usize, word: &str) -> String {
    if n == 1 {
        format!("1 {word}")
    } else {
        format!("{n} {word}s")
    }
}

// ── chart_find_candidates ────────────────────────────────────────────────────────────────

/// Closed candles each timeframe's analysis reads (pivots need history, ATR(14) a little).
const CANDIDATE_BARS: u32 = 500;
const DEFAULT_PER_SIDE: u32 = 5;
const MAX_PER_SIDE: u32 = 20;
const MAX_CANDIDATE_TIMEFRAMES: usize = 4;
/// A zone price has closed through more often than this is chop, returned only on request.
const MAX_CROSSINGS: u32 = 2;

/// Pivot strength per timeframe: bars that must be lower (higher) on each side of a swing.
fn pivot_strength(tf: Timeframe) -> (usize, usize) {
    match tf {
        Timeframe::W1 | Timeframe::Mo1 | Timeframe::Mo3 => (2, 2),
        _ => (3, 3),
    }
}

/// The definitions the candidates follow, returned with them so the assistant can explain them.
const METHOD: &str = "Computed by InstitutionalCharts from each timeframe's CLOSED exchange candles (the forming one is left out; months and quarters close by the calendar, UTC). \
support_resistance: a pivot high (low) is a candle whose high (low) is strictly above (below) the L candles before it and at least as high (low) as the R after it; L/R = 2/2 on weekly, monthly and quarterly candles and 3/3 on all others; it is confirmed when the R-th candle after it closes. \
Its zone is the pivot price +/- max(2 price steps, 0.10 x ATR(14) at confirmation), with ATR as Wilder's average true range, edges widened outward onto the exchange's price grid. \
Zones of the same side whose prices lie within twice that width of the cluster's median merge: the zone is centred on the median pivot price and widened to cover every member (touches = how many swings). \
role is the zone's side of referencePrice, the newest price read (the same for every timeframe). crossings counts how often a CLOSE has gone through the zone since it was confirmed (wicks and closes inside it do not count); flipped = the last close OUTSIDE the zone is on the other side from where the zone formed (a broken swing low acting as resistance, a broken swing high as support; role, taken at referencePrice, can differ while a candle is forming); status intact = never closed through. \
prior_high_low: the last closed candle's high and low. \
fair_value_gaps: candles a, b, c with c.low > a.high (bullish, gap a.high to c.low) or c.high < a.low (bearish), at least max(2 price steps, 0.10 x ATR(14)) tall; partial or filled by later wicks; overlapping unfilled gaps of one direction merge (touches = how many). \
By default zones closed through more than twice and filled gaps are left out (include_weak returns them). \
These are candidates by explicit rules, not certainties: choose the ones that answer the user and draw them with drawings_create using the prices given.";

async fn closed_bars(
    state: &AppState,
    venue: VenueId,
    symbol: &str,
    tf: Timeframe,
) -> Result<(Vec<institutionalcharts_market::Bar>, Option<(i64, f64)>), Failure> {
    let key = SeriesKey {
        venue,
        symbol: symbol.to_string(),
        tf,
    };
    let token = tokio_util::sync::CancellationToken::new();
    let page = tokio::time::timeout(
        CANDLE_TIMEOUT,
        state.market.history_uncoalesced(
            &key,
            HistoryRange {
                from: None,
                to: None,
                limit: Some(CANDIDATE_BARS + 1),
            },
            &token,
        ),
    )
    .await
    .map_err(|_| {
        token.cancel();
        Failure::new(format!(
            "{} candles: the exchange did not answer in time",
            tf_label(tf)
        ))
    })?
    .map_err(|e| {
        Failure::new(format!(
            "{} candles: the exchange refused: {e}",
            tf_label(tf)
        ))
    })?;
    let now = now_ms();
    let mut bars = page.bars;
    // The newest price there is (the forming candle's close), before it is set aside.
    let latest = bars.last().map(|b| (b.time, b.close));
    // Closed candles only: a forming candle's high and low are not final.
    while bars
        .last()
        .is_some_and(|b| candle_close_ms(tf, b.time) > now)
    {
        bars.pop();
    }
    Ok((bars, latest))
}

/// When a candle that opened at `open` closes. Months and quarters follow the calendar
/// (UTC), so a 31-day month's candle is not taken as closed on its 31st day, nor February's
/// as still forming on 1 March.
pub fn candle_close_ms(tf: Timeframe, open: i64) -> i64 {
    use jiff::ToSpan;
    let months = match tf {
        Timeframe::Mo1 => 1,
        Timeframe::Mo3 => 3,
        _ => return open + tf.nominal_ms(),
    };
    let utc = jiff::tz::TimeZone::UTC;
    jiff::Timestamp::from_millisecond(open)
        .ok()
        .and_then(|t| utc.to_datetime(t).checked_add(months.months()).ok())
        .and_then(|dt| dt.to_zoned_datetime(utc).ok())
        .map(|z| z.timestamp().as_millisecond())
        .unwrap_or(open + tf.nominal_ms())
}

fn candidate_json(c: &levels::Candidate, rule: Option<PriceRule>) -> Value {
    let mut v = serde_json::to_value(c).unwrap_or(Value::Null);
    if let Some(o) = v.as_object_mut() {
        for k in ["price", "top", "bottom"] {
            if let Some(p) = o.get(k).and_then(Value::as_f64) {
                o.insert(k.into(), json!(fmt_price(rule, p)));
            }
        }
        for k in ["formedAt", "confirmedAt", "lastCrossedAt", "filledAt"] {
            if let Some(t) = o.get(k).and_then(Value::as_i64) {
                o.insert(k.into(), json!(iso(t)));
            }
        }
        if let Some(d) = o.get("distanceAtr").and_then(Value::as_f64) {
            o.insert("distanceAtr".into(), json!((d * 100.0).round() / 100.0));
        }
        o.remove("series");
    }
    v
}

/// A measurement (not a price) to six significant digits, whatever its size.
fn sig6(v: f64) -> String {
    if !v.is_finite() || v == 0.0 {
        return v.to_string();
    }
    let decimals = (5 - v.abs().log10().floor() as i32).max(0) as usize;
    format!("{v:.decimals$}")
}

/// Nearest first, at most `n` per side of the reference price.
fn nearest_per_side(list: Vec<levels::Candidate>, n: usize) -> Vec<levels::Candidate> {
    let (mut above, mut at, mut below) = (Vec::new(), Vec::new(), Vec::new());
    for c in list {
        match c.role {
            levels::Role::Resistance => above.push(c),
            levels::Role::AtPrice => at.push(c),
            levels::Role::Support => below.push(c),
        }
    }
    // `analyze` sorts each role by distance to the last close already.
    above.truncate(n);
    at.truncate(n);
    below.truncate(n);
    above.into_iter().chain(at).chain(below).collect()
}

async fn find_candidates(
    ai: &AiService,
    state: &AppState,
    req: FindCandidates,
) -> Result<Done, Failure> {
    let (venue, symbol) = match &req.instrument {
        Some(i) => split_instrument(i)?,
        None => {
            let a = active(ai, state).await?;
            (a.venue, a.instrument.symbol.clone())
        }
    };
    let instrument = resolve_instrument(state, venue, &symbol).await?;
    let rule = instrument.price_rule;
    let raw_tfs = req
        .timeframes
        .clone()
        .unwrap_or_else(|| vec!["1D".into(), "1W".into()]);
    if raw_tfs.is_empty() || raw_tfs.len() > MAX_CANDIDATE_TIMEFRAMES {
        return Err(Failure::new(format!(
            "give 1 to {MAX_CANDIDATE_TIMEFRAMES} timeframes"
        )));
    }
    let mut tfs = Vec::new();
    for t in &raw_tfs {
        let tf = parse_tf(t)?;
        if tf.rest_interval(venue).is_none() {
            let offered: Vec<String> = Timeframe::supported(venue)
                .into_iter()
                .map(tf_label)
                .collect();
            return Err(Failure::with(
                format!("{} has no {} candles", venue.display_name(), tf_label(tf)),
                json!({ "timeframesAvailable": offered }),
            ));
        }
        if !tfs.contains(&tf) {
            tfs.push(tf);
        }
    }
    let concepts = req
        .concepts
        .clone()
        .unwrap_or_else(|| vec![Concept::SupportResistance, Concept::PriorHighLow]);
    let include_weak = req.include_weak.unwrap_or(false);
    let per_side = req
        .per_side
        .unwrap_or(DEFAULT_PER_SIDE)
        .clamp(1, MAX_PER_SIDE) as usize;

    // Every timeframe's candles at once: within the call's time budget whatever the count.
    let reads =
        futures::future::join_all(tfs.iter().map(|&tf| closed_bars(state, venue, &symbol, tf)))
            .await;

    struct Found {
        tf: Timeframe,
        last_close: Option<f64>,
        atr: Option<f64>,
        bars: usize,
        list: Vec<levels::Candidate>,
    }
    // One price for every timeframe's roles and distances: the newest one any read saw (a
    // weekly series' last close can be days old).
    let reference = reads
        .iter()
        .filter_map(|r| r.as_ref().ok().and_then(|(_, latest)| *latest))
        .max_by_key(|(t, _)| *t)
        .map(|(_, p)| p);
    let mut found = Vec::new();
    let mut failed = Vec::new();
    for (&tf, read) in tfs.iter().zip(reads) {
        // One timeframe the exchange could not serve does not cost the others.
        let bars = match read {
            Ok((bars, _)) => bars,
            Err(e) => {
                failed.push(json!({ "timeframe": tf_label(tf), "error": e.message }));
                continue;
            }
        };
        let (left, right) = pivot_strength(tf);
        let params = levels::Params {
            pivot_left: left,
            pivot_right: right,
            series: Some(tf_label(tf)),
            reference,
            ..levels::Params::default()
        };
        // The candle length `analyze` falls back on for the newest bar (every older bar is
        // timed by the next one's open): its real, calendar length.
        let bar_ms = bars
            .last()
            .map_or(tf.nominal_ms(), |b| candle_close_ms(tf, b.time) - b.time);
        let an = levels::analyze(&bars, bar_ms, rule, &params);
        let keep = |c: &levels::Candidate| {
            include_weak
                || match c.status {
                    levels::Status::Intact | levels::Status::Open | levels::Status::Partial => true,
                    levels::Status::Crossed => c.crossings <= MAX_CROSSINGS,
                    levels::Status::Filled => false,
                }
        };
        let mut list = Vec::new();
        if concepts.contains(&Concept::SupportResistance) {
            list.extend(nearest_per_side(
                an.zones.into_iter().filter(keep).collect(),
                per_side,
            ));
        }
        if concepts.contains(&Concept::PriorHighLow) {
            list.extend(an.prior.into_iter().filter(keep));
        }
        if concepts.contains(&Concept::FairValueGaps) {
            list.extend(nearest_per_side(
                an.fvgs.into_iter().filter(keep).collect(),
                per_side,
            ));
        }
        found.push(Found {
            tf,
            last_close: an.last_close,
            atr: an.atr,
            bars: bars.len(),
            list,
        });
    }

    // Confluence: the same side's candidates of another timeframe whose ranges overlap.
    let mut out = Vec::new();
    let mut total = 0;
    for f in &found {
        let mut items = Vec::new();
        for c in &f.list {
            let mut v = candidate_json(c, rule);
            let with: Vec<String> = found
                .iter()
                .filter(|g| g.tf != f.tf)
                .filter(|g| {
                    g.list
                        .iter()
                        .any(|o| o.role == c.role && o.bottom <= c.top && c.bottom <= o.top)
                })
                .map(|g| tf_label(g.tf))
                .collect();
            if let Some(o) = v.as_object_mut() {
                o.insert("timeframe".into(), json!(tf_label(f.tf)));
                if !with.is_empty() {
                    o.insert("confluenceWith".into(), json!(with));
                }
            }
            items.push(v);
        }
        total += items.len();
        out.push(json!({
            "timeframe": tf_label(f.tf),
            "closedCandlesRead": f.bars,
            "lastClose": f.last_close.map(|p| fmt_price(rule, p)),
            "atr14": f.atr.map(sig6),
            "candidates": items,
        }));
    }
    if found.is_empty() {
        return Err(Failure::with(
            "no timeframe could be analysed",
            json!({ "failed": failed }),
        ));
    }
    let key = format!("{}:{}", venue.id(), instrument.symbol);
    let labels: Vec<String> = found.iter().map(|f| tf_label(f.tf)).collect();
    Ok(Done {
        summary: format!(
            "found {} on {} {}",
            plural(total, "candidate"),
            instrument.symbol,
            labels.join(" + ")
        ),
        result: json!({
            "instrument": key,
            "display": instrument.display,
            "priceRule": rule,
            "referencePrice": reference.map(|p| fmt_price(rule, p)),
            "byTimeframe": out,
            "failed": failed,
            "method": METHOD,
        }),
    })
}

// ── chart_drawing_tools ──────────────────────────────────────────────────────────────────

/// The chart's drawing tools as the window reads them from Vela's registry (`ai-bridge.ts`,
/// op `tools`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Catalogue {
    supported: bool,
    tools: Vec<Value>,
    #[serde(default)]
    not_creatable: Vec<Value>,
}

/// What matching and the examples need of one catalogue entry.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolInfo {
    #[serde(rename = "type")]
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub shown_as: Option<String>,
    /// Where the tool sits in the toolbar: its menu and section labels.
    #[serde(default)]
    pub toolbar: Vec<String>,
    pub anchors: AnchorInfo,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub variants: Vec<Variant>,
    /// Its settings; the matcher reads only the icon choices (`glyph`).
    #[serde(default)]
    pub settings: Vec<SettingBrief>,
    /// Why the tool cannot be created from code (it is in the toolbar all the same).
    #[serde(default)]
    pub reason: Option<String>,
}

impl ToolInfo {
    /// A toolbar tool that cannot be created from code: searchable, so a query for it says
    /// why instead of "not available".
    fn not_creatable(entry: &Value) -> ToolInfo {
        let text = |k: &str| {
            entry
                .get(k)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        ToolInfo {
            id: text("type"),
            label: text("label"),
            shown_as: None,
            toolbar: Vec::new(),
            anchors: AnchorInfo {
                min: 0,
                slots: Vec::new(),
                more: None,
            },
            text: String::new(),
            variants: Vec::new(),
            settings: Vec::new(),
            reason: Some(text("reason")),
        }
    }
}

/// A word about a request that names a tool the chart does not have, beside its related
/// tools.
pub fn query_note(query: &str) -> Option<&'static str> {
    let w = words(query);
    let visible = w.iter().any(|x| x == "vrvp" || x == "vpvr")
        || (w.iter().any(|x| x == "visible") && w.iter().any(|x| x == "profile"));
    visible.then_some(
        "This chart has no Visible Range Volume Profile. Its only volume profile tool is Fixed Range Volume Profile, drawn between two times you choose: tell the user and ask before drawing it instead.",
    )
}

/// Related tools as a related list shows them: no examples.
fn related_brief(pool: &[(Value, ToolInfo)], matches: &[ToolMatch]) -> Vec<Value> {
    matches
        .iter()
        .map(|m| {
            let (d, i) = &pool[m.index];
            let mut r = json!({ "type": i.id, "label": i.label, "toolbar": i.toolbar, "group": d.get("group") });
            if let Some(reason) = &i.reason {
                r["notCreatable"] = json!(reason);
            }
            r
        })
        .collect()
}

/// The answer when no tool is named by the query, only related ones: no examples, and the
/// instruction to ask first.
fn related_result(query: &str, pool: &[(Value, ToolInfo)], matches: &[ToolMatch]) -> Value {
    let related = related_brief(pool, matches);
    let mut out = json!({
        "query": query,
        "matches": [],
        "related": related,
        "message": format!("No toolbar tool is named {query:?}. These are related; tell the user and ask before drawing any of them. Never draw one of them, or anything else, in place of what was asked without asking."),
    });
    if let Some(note) = query_note(query) {
        out["note"] = json!(note);
    }
    out
}

/// Every tool a query may find, creatable ones first, each with the detail it returns.
fn search_pool(cat: &Catalogue) -> Vec<(Value, ToolInfo)> {
    let creatable = cat.tools.iter().filter_map(|t| {
        let info: ToolInfo = serde_json::from_value(t.clone()).ok()?;
        Some((t.clone(), info))
    });
    let blocked = cat.not_creatable.iter().map(|e| {
        let info = ToolInfo::not_creatable(e);
        let mut detail = e.clone();
        detail["creatable"] = json!(false);
        detail["message"] = json!(format!(
            "{} is in the chart's toolbar but cannot be created from code: {}. Tell the user so BEFORE drawing anything in its place, and ask what they want instead.",
            info.label,
            info.reason.as_deref().unwrap_or("no reason given")
        ));
        (detail, info)
    });
    creatable.chain(blocked).collect()
}

#[derive(Debug, Clone, Deserialize)]
pub struct AnchorInfo {
    pub min: usize,
    #[serde(default)]
    pub slots: Vec<SlotInfo>,
    /// The axes of each anchor past the listed slots (a path's further points).
    #[serde(default)]
    pub more: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SlotInfo {
    #[serde(default)]
    pub role: String,
    pub axes: String,
}

/// A choice the tool makes from its anchors (a position's direction): matched in a query,
/// never sent as a setting.
#[derive(Debug, Clone, Deserialize)]
pub struct Variant {
    pub key: String,
    pub options: Vec<VariantOption>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SettingBrief {
    pub key: String,
    #[serde(default)]
    pub options: Vec<Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct VariantOption {
    pub value: String,
    pub label: String,
}

/// A tool a query names, and the variant it names if any (`("direction", "short")`).
/// `exact`: the query names the tool; otherwise it only shares words with it (related).
/// `setting`: a setting the request asks for by name (an icon's `("glyph", "★")`).
#[derive(Debug, Clone, PartialEq)]
pub struct ToolMatch {
    pub index: usize,
    pub variant: Option<(String, String)>,
    pub setting: Option<(String, String)>,
    pub exact: bool,
}

/// Words a query may use for a tool that its label does not contain.
const ALIASES: &[(&str, &str)] = &[
    ("rr", "position"),
    ("tp", "position"),
    ("sl", "position"),
    ("trade", "position"),
    ("trades", "position"),
    ("fvg", "fair value gap"),
    ("ob", "order block"),
    ("rect", "rectangle"),
    ("hs", "head shoulders"),
    ("vp", "volume profile"),
    ("frvp", "fixed range volume profile"),
    // A visible-range profile is another tool than the fixed-range one: related only.
    ("vrvp", "visible range volume profile"),
    ("vpvr", "visible range volume profile"),
    ("poc", "volume profile"),
    ("corrective", "correction"),
    ("five", "5"),
    ("three", "3"),
    // The measuring tool: Date & Price Range (the Measurements menu's other tools come
    // back as related).
    ("ruler", "date price range measurements"),
    ("measure", "date price range measurements"),
    ("measurement", "date price range measurements"),
    ("measurements", "date price range measurements"),
];

/// Phrases a query may use for a tool, replaced before it is split into words (longest
/// first). A side of the book only qualifies liquidity: it names no tool.
const PHRASES: &[(&str, &str)] = &[
    ("linear regression channel", "linear regression"),
    ("regression channel", "linear regression"),
    ("extended trend line", "extended line"),
    ("extended trendline", "extended line"),
    ("support line", "horizontal line"),
    ("resistance line", "horizontal line"),
    ("support level", "horizontal line"),
    ("resistance level", "horizontal line"),
    ("fibonacci levels", "fib retracement"),
    ("fib levels", "fib retracement"),
    ("risk to reward", "position"),
    ("risk/reward", "position"),
    ("risk-reward", "position"),
    ("risk reward", "position"),
    ("reward/risk", "position"),
    ("long/short", "position"),
    ("take-profit", "position"),
    ("take profit", "position"),
    ("stop-loss", "position"),
    ("stop loss", "position"),
    ("r:r", "position"),
    ("sell-side", " "),
    ("sell side", " "),
    ("buy-side", " "),
    ("buy side", " "),
];

/// Words a request may use for a tool beside its label, by type id: a plain zone, box or
/// square is a Rectangle.
const SYNONYMS: &[(&str, &[&str])] = &[("box", &["zone", "square"])];

/// The tool whose glyph setting the words for its symbols choose (Vela's icon choices are
/// symbols with no names), and those words: "star icon" is the Icon with ★.
const ICON_TOOL: &str = "iconstamp";
const GLYPH_WORDS: &[(&str, &str)] = &[
    ("star", "★"),
    ("heart", "❤"),
    ("diamond", "◆"),
    ("dot", "●"),
    ("circle", "●"),
    ("triangle", "▲"),
    ("arrow", "➤"),
    ("flag", "⚑"),
    ("cross", "✕"),
    ("plus", "✚"),
];

/// Words after which the rest of a request is the text a drawing says, not what to draw.
const SAYS: &[&str] = &["saying", "says", "reading", "reads"];

/// Words that ask for text on the chart. With no tool named, they name Text; after one of
/// them, "that" starts the text ("a note that the trend is up").
const TEXT_WORDS: &[&str] = &[
    "write", "label", "labelled", "labeled", "text", "note", "callout", "comment", "signpost",
    "caption", "annotate",
];
const TEXT_TOOL: &str = "text";

/// Tool words beside which buy and sell are a position's side.
const POSITION_WORDS: &[&str] = &["position", "trade", "trades", "tp", "sl"];

/// Words dropped before a label is looked for as a phrase ("head and shoulders").
const STOP: &[&str] = &["a", "an", "the", "and", "of", "my"];

/// Words that say how or where to draw, not what: drawing verbs, fillers, prepositions,
/// places on the chart (a low, a candle), times. A request may hold any of them around the
/// tool's name and still name only that tool.
const GENERIC: &[&str] = &[
    "draw",
    "add",
    "put",
    "place",
    "mark",
    "use",
    "using",
    "write",
    "sketch",
    "show",
    "create",
    "make",
    "plot",
    "insert",
    "please",
    "me",
    "i",
    "want",
    "need",
    "can",
    "you",
    "could",
    "would",
    "is",
    "are",
    "be",
    "it",
    "its",
    "this",
    "these",
    "that",
    "there",
    "here",
    "now",
    "then",
    "also",
    "just",
    "as",
    "so",
    "new",
    "at",
    "on",
    "from",
    "to",
    "with",
    "in",
    "into",
    "onto",
    "for",
    "by",
    "between",
    "through",
    "starting",
    "start",
    "ending",
    "end",
    "pointing",
    "passing",
    "reaching",
    "centred",
    "centered",
    "bulging",
    "around",
    "under",
    "above",
    "below",
    "along",
    "over",
    "out",
    "up",
    "down",
    "near",
    "across",
    "before",
    "after",
    "resting",
    "sitting",
    "first",
    "last",
    "next",
    "previous",
    "week",
    "weeks",
    "day",
    "days",
    "today",
    "yesterday",
    "low",
    "lows",
    "high",
    "highs",
    "close",
    "open",
    "candle",
    "candles",
    "swing",
    "swings",
    "wick",
    "wicks",
    "rally",
    "decline",
    "sell",
    "buy",
    "off",
    "side",
    "move",
    "chart",
    "tool",
    "drawing",
    "object",
    "label",
    "labelled",
    "labeled",
    "saying",
    "says",
    "say",
    "utc",
];

/// Month names and their short forms: a date, not a tool.
const MONTHS: &[&str] = &[
    "jan",
    "january",
    "feb",
    "february",
    "mar",
    "march",
    "apr",
    "april",
    "may",
    "jun",
    "june",
    "jul",
    "july",
    "aug",
    "august",
    "sep",
    "sept",
    "september",
    "oct",
    "october",
    "nov",
    "november",
    "dec",
    "december",
];

/// Words that introduce the tool to draw with: "use the brush", "with the highlighter".
const INSTRUMENTAL: &[&str] = &["use", "using", "with"];

/// Most tools one query names, and most related tools returned beside them.
const MAX_MATCHES: usize = 8;
const MAX_RELATED: usize = 5;

fn words(s: &str) -> Vec<String> {
    s.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(String::from)
        .collect()
}

/// A number, or a word that is only a number with a unit ("45k").
fn is_number(w: &str) -> bool {
    w.starts_with(|c: char| c.is_ascii_digit())
}

/// A word of the request that says nothing about which tool.
fn is_generic(w: &str) -> bool {
    w.chars().count() == 1
        || is_number(w)
        || GENERIC.contains(&w)
        || MONTHS.contains(&w)
        || STOP.contains(&w)
}

/// The same word, or its plural.
fn same_word(q: &str, w: &str) -> bool {
    q == w
        || q.strip_suffix('s') == Some(w)
        || q.strip_suffix("es") == Some(w)
        || w.strip_suffix('s') == Some(q)
}

/// The last part of a compound ("sonic" in "Supersonic", "line" in "Polyline").
fn compound_word(q: &str, w: &str) -> bool {
    q.len() >= 4 && w.len() > q.len() && w.ends_with(q)
}

/// One word starting the other: an abbreviation ("fib" for "Fibonacci") or a longer form,
/// never only a plural ("zone" does not start "zones" here).
fn part_word(q: &str, w: &str) -> bool {
    q.len() >= 3 && w.len() >= 3 && !same_word(q, w) && (w.starts_with(q) || q.starts_with(w))
}

fn word_matches(q: &str, w: &str) -> bool {
    same_word(q, w) || compound_word(q, w) || part_word(q, w)
}

/// Text in quotes is what a drawing should say, not what to draw: double quotes, curly
/// quotes, and single quotes around words ('buy here'), not apostrophes (week's).
fn without_quotes(s: &str) -> (String, bool) {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut quoted: Option<char> = None;
    let mut any = false;
    for (i, &c) in chars.iter().enumerate() {
        let before = i.checked_sub(1).map(|j| chars[j]);
        let after = chars.get(i + 1).copied();
        let word = |c: Option<char>| c.is_some_and(char::is_alphanumeric);
        match (quoted, c) {
            (None, '"') | (None, '“') => quoted = Some(if c == '"' { '"' } else { '”' }),
            (None, '\'') | (None, '‘')
                if !word(before) && after.is_some_and(|a| !a.is_whitespace()) =>
            {
                quoted = Some(if c == '\'' { '\'' } else { '’' })
            }
            (Some(q), _) if c == q && (q == '"' || q == '”' || !word(after)) => {
                quoted = None;
                any = true;
                out.push(' ');
            }
            (Some(_), _) => {}
            (None, _) => out.push(c),
        }
    }
    (out, any)
}

/// Whether `label` occurs in `seq` as a phrase, each word as written or in its plural.
fn holds_phrase(seq: &[String], label: &[String]) -> bool {
    !label.is_empty()
        && seq.len() >= label.len()
        && seq
            .windows(label.len())
            .any(|w| w.iter().zip(label).all(|(q, l)| same_word(q, l)))
}

/// A request read for what it names.
struct Query {
    /// Its words, aliases expanded (generic ones too).
    tokens: Vec<String>,
    /// The words that say which tool.
    sig: Vec<String>,
    /// It asks for text: a text word, or quoted or "saying" text.
    wants_text: bool,
    /// A symbol written in the request (★).
    glyph: Option<String>,
    /// One price and nothing that places a second point or a time: a horizontal line.
    single_price: bool,
}

fn read_query(query: &str) -> Query {
    let (mut text, quoted) = without_quotes(&query.to_lowercase());
    let glyph = GLYPH_WORDS
        .iter()
        .map(|(_, g)| *g)
        .chain(["☆", "▼", "♦"])
        .find(|g| text.contains(g))
        .map(String::from);
    // What follows "saying", a colon, or "that" after a text word is the text itself.
    let mut said = quoted;
    let raw: Vec<String> = text.split_whitespace().map(String::from).collect();
    let mut cut = raw.len();
    for (i, w) in raw.iter().enumerate() {
        let bare = w.trim_matches(|c: char| !c.is_alphanumeric());
        let after_text_word = raw[..i]
            .iter()
            .any(|p| TEXT_WORDS.contains(&p.trim_matches(|c: char| !c.is_alphanumeric())));
        if SAYS.contains(&bare) || (bare == "that" && after_text_word) {
            cut = i;
            break;
        }
        // After a text word, a colon starts the text ("add a note: the trend is up"); a
        // heading ("Note: draw a trend line", "Two things: …") is not one. The colon stays
        // with the word before it, which is still part of the request.
        let text_word_here = raw[..=i]
            .iter()
            .any(|p| TEXT_WORDS.contains(&p.trim_matches(|c: char| !c.is_alphanumeric())));
        if w.ends_with(':') && i > 0 && text_word_here {
            cut = i + 1;
            break;
        }
    }
    if cut < raw.len() {
        said = true;
        text = raw[..cut].join(" ");
        text = text.trim_end_matches(':').to_string();
    }
    for (phrase, tool) in PHRASES {
        text = text.replace(phrase, &format!(" {tool} "));
    }
    // Numbers: whole prices ("45,000", "45k") and dates (a month and its day).
    let pieces: Vec<String> = text
        .split(|c: char| c.is_whitespace() || matches!(c, '–' | '—' | '/' | '-'))
        .map(|w| w.trim_matches(|c: char| !c.is_alphanumeric()).to_string())
        .filter(|w| !w.is_empty())
        .collect();
    let month = |w: &str| MONTHS.contains(&w);
    let dated = pieces.iter().any(|w| month(w));
    let prices = pieces
        .iter()
        .enumerate()
        .filter(|(i, w)| is_number(w) && !(*i > 0 && month(&pieces[i - 1])))
        .count();
    let split = words(&text);
    let placed = split
        .iter()
        .any(|w| matches!(w.as_str(), "from" | "to" | "between" | "through" | "and"));
    let mut tokens: Vec<String> = Vec::new();
    for (i, w) in split.iter().enumerate() {
        let beside_position = split.len() == 1
            || (i > 0 && POSITION_WORDS.contains(&split[i - 1].as_str()))
            || split
                .get(i + 1)
                .is_some_and(|n| POSITION_WORDS.contains(&n.as_str()));
        match w.as_str() {
            "buy" if beside_position => tokens.push("long".into()),
            "sell" if beside_position => tokens.push("short".into()),
            _ => match ALIASES.iter().find(|(a, _)| a == w) {
                Some((_, full)) => tokens.extend(words(full)),
                None => tokens.push(w.clone()),
            },
        }
    }
    if glyph.is_some() {
        tokens.push("icon".into());
    }
    let sig = tokens.iter().filter(|w| !is_generic(w)).cloned().collect();
    let wants_text = said || tokens.iter().any(|w| TEXT_WORDS.contains(&w.as_str()));
    Query {
        tokens,
        sig,
        wants_text,
        glyph,
        single_price: prices == 1 && !dated && !placed,
    }
}

/// Whether a request holds no word that says which tool (only drawing words, places,
/// dates, prices and quoted text).
pub fn names_no_tool_words(query: &str) -> bool {
    read_query(query).sig.is_empty()
}

/// What the agent is told when no tool matches a request.
pub fn no_match_message(query: &str, no_tool_words: bool) -> String {
    if no_tool_words {
        format!("No toolbar tool is named in that request ({query:?}); ask the user which tool they mean (or, if they meant text on the chart, use Text or Note). Draw nothing until they say.")
    } else {
        format!("No drawing tool on this chart matches {query:?}. Tell the user it is not available, BEFORE drawing anything else, and offer what exists (or ask which they mean); never imitate it with other drawings silently.")
    }
}

/// The tools a query names, then the tools it is only related to (`exact: false`).
///
/// Quoted text, and what follows "saying", "says", a colon, or "that" after a text word
/// ("a note that the trend is up"), is what a drawing should say and is not read. A tool is
/// named when:
/// - the request holds its whole toolbar label of two words or more as a phrase (plurals
///   allowed: "trend lines"), as in "draw a parallel channel along the price path";
/// - every word of the request that is not generic (drawing verbs, fillers, places on the
///   chart, dates, numbers) is a word of the tool: its label as shown and in English, its
///   type id, its variants (a position's Long and Short), a few synonyms (a zone, box or
///   square is a Rectangle; the words for an icon's symbols), its toolbar menu and section
///   ("Patterns", "Harmonics") or its inputs (a position's entry, stop and target). A word's
///   start or end counts ("fib" finds "Fib", "sonic" "Supersonic"), but a plural or singular
///   only completes a one-word label ("rectangles"), never one word of a longer label
///   ("zone" does not name Fib Time Zones);
/// - the request draws "with the" or "using the" one-word tool ("use the brush");
/// - the request has no word naming a tool and asks for text (write, label, quoted text):
///   Text.
///
/// So a one-word label inside a longer request is named only when the request's other words
/// are generic: "bull flag", "ascending triangle" and "wedge pattern" name nothing. Named
/// tools come longest phrase first, then by words matched in the label itself, exactly, with
/// the fewest label words left over; a single price with no second point puts a horizontal
/// line first. A tool whose label lies inside a longer named label is dropped; one that
/// needs its menu, inputs or a word's start yields to one whose own words cover the request,
/// and a tool named after its menu (Gann Box, Fib Channel) to one that is not, unless the
/// request says that name; those yielding become related. Related tools share words with the
/// request without being named; they come back alone when nothing is named, else (at most
/// five) after the named ones.
pub fn match_tools(tools: &[ToolInfo], query: &str) -> Vec<ToolMatch> {
    let q = read_query(query);
    let tokens = &q.tokens;
    let sig: Vec<&String> = q.sig.iter().collect();
    let seq: Vec<String> = tokens
        .iter()
        .filter(|w| !STOP.contains(&w.as_str()))
        .cloned()
        .collect();
    // The one-word tools drawn "with the …".
    let instrumental: Vec<&String> = tokens
        .iter()
        .enumerate()
        .filter(|(i, _)| *i > 0 && INSTRUMENTAL.contains(&tokens[i - 1].as_str()))
        .map(|(_, w)| w)
        .chain(
            tokens
                .windows(3)
                .filter(|w| INSTRUMENTAL.contains(&w[0].as_str()) && STOP.contains(&w[1].as_str()))
                .map(|w| &w[2]),
        )
        .collect();
    let glyphs_of = |t: &ToolInfo| -> Vec<String> {
        if t.id != ICON_TOOL {
            return Vec::new();
        }
        t.settings
            .iter()
            .filter(|s| s.key == "glyph")
            .flat_map(|s| s.options.iter().filter_map(Value::as_str).map(String::from))
            .collect()
    };
    struct Scored {
        index: usize,
        phrase: bool,
        /// Its own words cover every significant word of the request.
        own_words: bool,
        /// Its label starts with its menu's name, which the request does not say.
        menu_named: bool,
        horizontal: bool,
        label_len: usize,
        rank: (usize, usize, usize, usize, usize),
    }
    let mut named: Vec<Scored> = Vec::new();
    let mut related: Vec<((usize, usize), bool, usize)> = Vec::new();
    for (i, t) in tools.iter().enumerate() {
        let label = words(&t.label);
        let mut own = label.clone();
        if let Some(s) = &t.shown_as {
            own.extend(words(s));
        }
        own.push(t.id.to_lowercase());
        for v in &t.variants {
            for o in &v.options {
                own.extend(words(&o.label));
                own.push(o.value.to_lowercase());
            }
        }
        if let Some((_, more)) = SYNONYMS.iter().find(|(id, _)| *id == t.id) {
            own.extend(more.iter().map(|w| w.to_string()));
        }
        let glyphs = glyphs_of(t);
        let glyph_words: Vec<&str> = GLYPH_WORDS
            .iter()
            .filter(|(_, g)| glyphs.iter().any(|x| x == g))
            .map(|(w, _)| *w)
            .collect();
        let menu: Vec<String> = t.toolbar.iter().flat_map(|l| words(l)).collect();
        let roles: Vec<String> = t
            .anchors
            .slots
            .iter()
            .flat_map(|s| words(&s.role))
            .collect();
        // A plural or singular completes only a one-word label (or a synonym).
        let one_word = label.len() == 1;
        // A section said exactly ("pitchforks", "elliott waves") counts as the tool's own
        // word; a menu button's name (Lines, Text) does not.
        let section: Vec<String> = t.toolbar.iter().skip(1).flat_map(|l| words(l)).collect();
        let own_same = |w: &str| {
            own.iter().chain(section.iter()).any(|o| o == w)
                || (one_word && same_word(w, &label[0]))
                || SYNONYMS
                    .iter()
                    .filter(|(id, _)| *id == t.id)
                    .any(|(_, s)| s.iter().any(|o| same_word(w, o)))
        };
        // Every significant word in the tool's own words or, failing that, its menu and
        // section, its symbols or its inputs. Inputs only qualify a tool already named by
        // its own words or its menu ("short position with entry, stop, target"); a request
        // made of input and menu words alone ("text box") names nothing.
        let (mut via_other, mut inexact, mut compound, mut own_hits, mut via_roles, mut all) =
            (0, 0, 0, 0, 0, true);
        for w in &sig {
            if own_same(w) {
                own_hits += 1;
            } else if own.iter().any(|o| compound_word(w, o)) {
                own_hits += 1;
                compound += 1;
            } else if own.iter().any(|o| part_word(w, o)) {
                own_hits += 1;
                inexact += 1;
            } else if menu.iter().any(|o| word_matches(w, o)) || glyph_words.contains(&w.as_str()) {
                via_other += 1;
            } else if roles.iter().any(|o| word_matches(w, o)) {
                via_other += 1;
                via_roles += 1;
            } else {
                all = false;
            }
        }
        let all = !sig.is_empty() && all && (own_hits > 0 || via_roles == 0);
        // Label words the request leaves out (a label's own numbers aside), and the
        // label's words it repeats, its numbers too ("elliott 5 waves"; a correction's
        // three waves are its ABC).
        let leftover = label
            .iter()
            .filter(|l| !is_number(l) && l.chars().count() > 1)
            .filter(|l| !sig.iter().any(|w| word_matches(w, l)))
            .count();
        let echo = tokens
            .iter()
            .filter(|w| is_number(w) && label.contains(w))
            .count()
            + usize::from(label.iter().any(|l| l == "abc") && tokens.iter().any(|w| w == "3"));
        let phrase = (label.len() >= 2 && holds_phrase(&seq, &label))
            || (one_word && instrumental.iter().any(|w| same_word(w, &label[0])));
        if phrase || all {
            let menu_named = label.len() >= 2
                && menu.iter().any(|m| word_matches(&label[0], m))
                && !tokens.iter().any(|w| word_matches(w, &label[0]));
            let horizontal = t.anchors.slots.len() == 1 && t.anchors.slots[0].axes == "price";
            named.push(Scored {
                index: i,
                phrase,
                own_words: all && via_other == 0 && inexact == 0,
                menu_named,
                horizontal,
                label_len: label.len(),
                rank: (via_other, inexact, usize::MAX - echo, compound, leftover),
            });
            continue;
        }
        let hits = sig
            .iter()
            .filter(|w| {
                w.len() >= 3
                    && own
                        .iter()
                        .chain(menu.iter())
                        .chain(roles.iter())
                        .any(|o| word_matches(w, o))
            })
            .count();
        if hits > 0 {
            // Words of the tool's own name first, then any shared word.
            related.push(((usize::MAX - own_hits, usize::MAX - hits), false, i));
        }
    }
    let mut demote = |named: &mut Vec<Scored>, keep: &dyn Fn(&Scored) -> bool| {
        named.retain(|n| {
            let k = keep(n);
            if !k {
                related.push(((0, 0), false, n.index));
            }
            k
        });
    };
    // A tool that needs its menu, its inputs or a word's start to cover the request yields to
    // one whose own whole words cover it: "trend line" names Trend Line, not Trend Angle
    // (in the Lines menu); "draw a line" does not name Linear Regression ("line" only starts
    // "linear"). The yielding tool is related.
    if named.iter().any(|n| n.own_words) {
        demote(&mut named, &|n| {
            n.phrase || (n.rank.0 == 0 && n.rank.1 == 0)
        });
    }
    // A tool named after its menu yields when the request does not say that name: "draw a
    // box" is a Rectangle, not a Gann Box.
    if named.iter().any(|n| !n.menu_named) {
        demote(&mut named, &|n| !n.menu_named);
    }
    // A label inside a longer named phrase is that phrase's part, not a tool asked for.
    let phrases: Vec<(usize, Vec<String>)> = named
        .iter()
        .filter(|n| n.phrase)
        .map(|n| (n.index, words(&tools[n.index].label)))
        .collect();
    named.retain(|n| {
        let mine = words(&tools[n.index].label);
        !phrases.iter().any(|(j, longer)| {
            *j != n.index && longer.len() > mine.len() && mine.iter().all(|w| longer.contains(w))
        })
    });
    named.sort_by_key(|n| {
        (
            !n.phrase,
            if n.phrase {
                usize::MAX - n.label_len
            } else {
                0
            },
            !(q.single_price && n.horizontal),
            n.rank,
            n.index,
        )
    });
    // Asked for text with no word naming a tool: Text.
    if named.is_empty() && q.wants_text && sig.is_empty() {
        if let Some(i) = tools.iter().position(|t| t.id == TEXT_TOOL) {
            related.retain(|r| r.2 != i);
            named.push(Scored {
                index: i,
                phrase: false,
                own_words: false,
                menu_named: false,
                horizontal: false,
                label_len: 1,
                rank: (0, 0, 0, 0, 0),
            });
        }
    }
    let variant_of = |t: &ToolInfo| -> Option<(String, String)> {
        t.variants.iter().find_map(|v| {
            v.options
                .iter()
                .find(|o| {
                    sig.iter()
                        .any(|w| **w == o.value.to_lowercase() || words(&o.label).contains(w))
                })
                .map(|o| (v.key.clone(), o.value.clone()))
        })
    };
    let setting_of = |t: &ToolInfo| -> Option<(String, String)> {
        let glyphs = glyphs_of(t);
        q.glyph
            .clone()
            .or_else(|| {
                sig.iter().find_map(|w| {
                    GLYPH_WORDS
                        .iter()
                        .find(|(g, _)| *g == w.as_str())
                        .map(|(_, c)| c.to_string())
                })
            })
            .filter(|g| glyphs.contains(g))
            .map(|g| ("glyph".to_string(), g))
    };
    let mut out: Vec<ToolMatch> = named
        .iter()
        .take(MAX_MATCHES)
        .map(|n| ToolMatch {
            index: n.index,
            variant: variant_of(&tools[n.index]),
            setting: setting_of(&tools[n.index]),
            exact: true,
        })
        .collect();
    // Related: those in the first named tool's menu first, then most shared words.
    let menu = out.first().map(|m| tools[m.index].toolbar.first().cloned());
    for r in related.iter_mut() {
        r.1 = !(menu.is_some() && menu.clone().flatten() == tools[r.2].toolbar.first().cloned());
    }
    related.sort_by_key(|r| (r.1, r.0, r.2));
    let mut seen = std::collections::HashSet::new();
    related.retain(|r| seen.insert(r.2));
    let cap = if out.is_empty() {
        MAX_MATCHES
    } else {
        MAX_RELATED
    };
    out.extend(related.into_iter().take(cap).map(|(_, _, i)| ToolMatch {
        index: i,
        variant: None,
        setting: None,
        exact: false,
    }));
    out
}

/// The exchange grid in words.
fn grid_words(rule: Option<PriceRule>) -> String {
    match rule {
        Some(PriceRule::Tick { tick }) => format!("a whole multiple of the tick size {}", trim_number(format!("{tick:.12}"))),
        Some(PriceRule::SignificantFigures { figures, max_decimals }) => format!(
            "at most {figures} significant figures and at most {max_decimals} decimals (whole numbers are always valid)"
        ),
        None => "the exchange states no price grid for this market".into(),
    }
}

/// A grid price as a JSON number with the exchange's digits.
fn price_json(rule: Option<PriceRule>, p: f64) -> Value {
    fmt_price(rule, p)
        .parse::<f64>()
        .map_or(Value::Null, |v| json!(v))
}

/// A drawings_create call for `item` on the chart `expect` names: examples are whole calls.
pub fn create_call(expect: &Expect, item: Value) -> Value {
    json!({ "expect": expect, "drawings": [item] })
}

/// The open chart as drawings_create's `expect` names it.
fn expect_of(a: &Active) -> Expect {
    Expect {
        instrument: Some(instrument_key(a)),
        timeframe: Some(tf_label(a.tf)),
    }
}

/// The recent candles the examples are built from (the newest may be forming).
pub struct ExampleBars<'a> {
    pub bars: &'a [institutionalcharts_market::Bar],
    pub bar_ms: i64,
}

/// A position item for `side` from the latest close: the stop beyond the recent swing (or 1 %
/// away), the target at twice the risk, every price on the grid.
pub fn position_example(side: Side, src: &ExampleBars, rule: Option<PriceRule>) -> Option<Value> {
    let last = src.bars.last()?;
    let recent = &src.bars[src.bars.len().saturating_sub(30)..];
    let hi = recent.iter().map(|b| b.high).fold(f64::MIN, f64::max);
    let lo = recent.iter().map(|b| b.low).fold(f64::MAX, f64::min);
    let entry = last.close;
    let up = |p: f64| rule.map_or(p, |r| r.ceil(p));
    let down = |p: f64| rule.map_or(p, |r| r.floor(p));
    let (stop, target) = match side {
        Side::Short => {
            let stop = if hi > entry { hi } else { up(entry * 1.01) };
            (stop, down(entry - 2.0 * (stop - entry)))
        }
        Side::Long => {
            let stop = if lo < entry { lo } else { down(entry * 0.99) };
            (stop, up(entry + 2.0 * (entry - stop)))
        }
    };
    if !target.is_finite() || target <= 0.0 {
        return None;
    }
    Some(json!({
        "type": "position",
        "side": side,
        "entry": price_json(rule, entry),
        "stop": price_json(rule, stop),
        "target": price_json(rule, target),
        "from": iso(last.time),
        "to": iso(last.time + 20 * src.bar_ms),
    }))
}

/// A native item for `tool` on recent candles: the tool's fewest anchors, spread over the
/// last candles, alternately on lows and highs (every price on the grid, because candles
/// are), with only the axes each slot reads.
pub fn native_example(
    tool: &ToolInfo,
    src: &ExampleBars,
    rule: Option<PriceRule>,
) -> Option<Value> {
    let n = tool.anchors.min.max(1);
    let len = src.bars.len();
    if len < 2 {
        return None;
    }
    let step = ((len - 1) / n).clamp(1, 8);
    let mut anchors = Vec::with_capacity(n);
    for j in 0..n {
        let back = (n - 1 - j) * step;
        let bar = &src.bars[len - 1 - back.min(len - 1)];
        let axes = tool
            .anchors
            .slots
            .get(j)
            .map(|s| s.axes.as_str())
            .or(tool.anchors.more.as_deref())
            .unwrap_or("time+price");
        let price = if j % 2 == 0 { bar.low } else { bar.high };
        anchors.push(match axes {
            "time" => json!({ "time": iso(bar.time) }),
            _ => json!({ "time": iso(bar.time), "price": price_json(rule, price) }),
        });
    }
    let mut item = json!({ "type": "native", "tool": tool.id, "anchors": anchors });
    if tool.text == "content" {
        item["label"] = json!(tool.label);
    }
    Some(item)
}

async fn recent_bars(state: &AppState, a: &Active, n: u32) -> Vec<institutionalcharts_market::Bar> {
    let key = SeriesKey {
        venue: a.venue,
        symbol: a.instrument.symbol.clone(),
        tf: a.tf,
    };
    let token = tokio_util::sync::CancellationToken::new();
    let read = state.market.history_uncoalesced(
        &key,
        HistoryRange {
            from: None,
            to: None,
            limit: Some(n),
        },
        &token,
    );
    match tokio::time::timeout(Duration::from_secs(10), read).await {
        Ok(Ok(page)) => page.bars,
        _ => {
            token.cancel();
            Vec::new()
        }
    }
}

const ANCHORS_ARE: &str = "Give anchors in the order of the tool's slots. axes says what a slot reads: time+price needs both; time needs only the time (leave the price out; the app places the handle); price needs only the price (a time is optional and only places the handle). min and max count the anchors the drawing stores; `more` is what each anchor past the listed slots reads. A variant (such as a position's direction) follows from the anchors and is not a setting. \
Tools that read only a time from you (Fair Value Gap, Order Block, Anchored VWAP, Linear Regression, Fixed Range Volume Profile) compute their prices themselves from the OPEN chart's own candles at that time, on the chart's timeframe (the tool's hint says which candle to anchor: the middle candle of a gap, the candle that forms a block); Liquidity reads the candle at its time and takes its high or low, whichever the anchor's price is nearer. \
Such a tool cannot be given prices from elsewhere: if the user's levels come from another timeframe, tell them before drawing anything, and offer to open that timeframe with chart_open (switch only if the user named it or agrees) or another object.";

/// A catalogue entry as the short list shows it: whether it takes a label is always said.
fn brief_of(t: &Value) -> Value {
    json!({ "type": t["type"], "label": t["label"], "group": t["group"], "takesLabel": t["takesLabel"] })
}

async fn drawing_tools(
    ai: &AiService,
    state: &AppState,
    req: DrawingTools,
) -> Result<Done, Failure> {
    let raw = bridge(ai, "tools", Value::Null).await?;
    let cat: Catalogue = serde_json::from_value(raw)
        .map_err(|e| Failure::new(format!("the chart window answered unexpectedly: {e}")))?;
    if !cat.supported {
        return Err(Failure::new(
            "this chart cannot create drawings from code right now; tell the user that nothing can be drawn",
        ));
    }
    let brief: Vec<Value> = cat.tools.iter().map(brief_of).collect();
    let query = req
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty());
    let Some(query) = query else {
        return Ok(Done {
            summary: format!("listed {}", plural(brief.len(), "drawing tool")),
            result: json!({
                "tools": brief,
                "count": brief.len(),
                "notCreatable": cat.not_creatable,
                "next": "Call chart_drawing_tools again with query (the tool the user asked for, in their words or the label) for its anchors, settings, units and a ready drawings_create example.",
            }),
        });
    };
    let pool = search_pool(&cat);
    let known: Vec<ToolInfo> = pool.iter().map(|(_, i)| i.clone()).collect();
    let matches = match_tools(&known, query);
    if matches.is_empty() {
        return Ok(Done {
            summary: format!("no drawing tool matches {query:?}"),
            result: json!({
                "query": query,
                "matches": [],
                "message": no_match_message(query, names_no_tool_words(query)),
                "tools": brief,
                "notCreatable": cat.not_creatable,
            }),
        });
    }
    if !matches.iter().any(|m| m.exact) {
        return Ok(Done {
            summary: format!("no drawing tool is named {query:?}"),
            result: related_result(query, &pool, &matches),
        });
    }
    let a = active(ai, state).await?;
    let rule = a.instrument.price_rule;
    let bars = recent_bars(state, &a, 60).await;
    let src = ExampleBars {
        bars: &bars,
        bar_ms: a.tf.nominal_ms(),
    };
    let symbol = a.instrument.symbol.clone();
    let expect = expect_of(&a);
    // An example is offered only if drawings_create's own checks accept it as it is.
    let accepted = |item: Value| -> Option<Value> {
        let spec: DrawingSpec = serde_json::from_value(item.clone()).ok()?;
        place(&spec, rule, &symbol).ok().map(|_| item)
    };
    let (named, related): (Vec<ToolMatch>, Vec<ToolMatch>) =
        matches.into_iter().partition(|m| m.exact);
    let mut out = Vec::new();
    for m in &named {
        let (detail, info) = &pool[m.index];
        let mut detail = detail.clone();
        if let Some((key, value)) = &m.variant {
            detail["asked"] = json!({ key: value });
        }
        if let Some((key, value)) = &m.setting {
            detail["asked"] = json!({ key: value });
        }
        if info.reason.is_some() {
            // In the toolbar, not creatable from code: the detail says why.
        } else if info.id == POSITION_TOOL {
            let asked = m.variant.as_ref().map(|(_, v)| v.as_str());
            let mut examples = serde_json::Map::new();
            let order = if asked == Some("long") {
                [Side::Long, Side::Short]
            } else {
                [Side::Short, Side::Long]
            };
            for side in order {
                if let Some(e) = position_example(side, &src, rule).and_then(&accepted) {
                    examples.insert(
                        json!(side).as_str().unwrap_or_default().to_string(),
                        create_call(&expect, e),
                    );
                }
            }
            detail["create"] = json!({
                "how": "drawings_create item {type: position, side, entry, stop, target, from, to, settings?}: entry is the entry price at time `from`, stop the stop-loss, target the take-profit, `to` the box's right edge. A short needs target < entry < stop, a long stop < entry < target. It becomes Vela's native position with anchors [entry {from, entry}, stop {to, stop}, target {to, target}], the same editable object as the toolbar's Long/Short Position. Its accountBalance and riskPercent settings are optional; Vela's defaults (10000, 1%) are placeholders: set them only from the user's own values, and never quote the size or money at risk they produce. A position is a visual plan, never an order.",
                "examples": examples,
            });
        } else {
            let example = native_example(info, &src, rule)
                .map(|mut e| {
                    if let Some((key, value)) = &m.setting {
                        e["settings"] = json!({ key: value });
                    }
                    e
                })
                .and_then(&accepted)
                .map(|e| create_call(&expect, e));
            detail["create"] = json!({
                "how": "drawings_create item {type: native, tool, anchors, settings?, label?}, sent with expect (the open chart)",
                "example": example,
            });
        }
        out.push(detail);
    }
    let i = &a.instrument;
    Ok(Done {
        summary: format!(
            "described {} for {query:?}",
            plural(out.len(), "drawing tool")
        ),
        result: json!({
            "query": query,
            "chart": chart_json(&a),
            "units": {
                "time": "ISO 8601 in UTC (2026-12-01T04:00:00Z) or epoch milliseconds; a candle's time is its open time",
                "price": format!("{} per {} (quote currency), on {}'s exchange grid: {}", i.quote, i.base, i.symbol, grid_words(rule)),
            },
            "anchorsAre": ANCHORS_ARE,
            "matches": out,
            "related": related_brief(&pool, &related),
            "relatedAre": "Tools that share words with the request but are not what it names: never draw one of them in place of a match without asking the user.",
            "expect": expect,
            "examplesAre": "Whole drawings_create calls on the chart the user has open (expect names it), built from its latest candles: send one as it is, or adjust its times and prices (keep prices on the grid and taken from candles). They draw only on that chart.",
        }),
    })
}

// ── drawings_remove ──────────────────────────────────────────────────────────────────────

async fn remove(ai: &AiService, state: &AppState, req: RemoveDrawings) -> Result<Done, Failure> {
    let all = req.all.unwrap_or(false);
    let mut ids = req.ids.unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    ids.retain(|id| seen.insert(id.clone()));
    if !all && ids.is_empty() {
        return Err(Failure::new("nothing removed: give ids, or all: true"));
    }
    if req.expect.instrument.is_none() || req.expect.timeframe.is_none() {
        return Err(Failure::new(
            "nothing removed: expect needs the instrument and the timeframe of the chart the ids came from",
        ));
    }
    let a = active(ai, state).await?;
    check_expect(&a, &req.expect, "removed")?;
    let answer = bridge(
        ai,
        "remove",
        json!({
            "instrument": instrument_key(&a),
            "timeframe": a.report.timeframe,
            "ids": ids,
            "all": all,
        }),
    )
    .await?;
    let removed = answer
        .get("removed")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    Ok(Done {
        summary: format!("removed {}", plural(removed, "drawing")),
        result: answer,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tick(t: f64) -> Option<PriceRule> {
        Some(PriceRule::Tick { tick: t })
    }

    fn spec(kind: DrawingKind) -> DrawingSpec {
        DrawingSpec {
            kind,
            price: None,
            top: None,
            bottom: None,
            from: None,
            to: None,
            from_price: None,
            to_price: None,
            time: None,
            label: None,
            role: None,
            side: None,
            entry: None,
            stop: None,
            target: None,
            tool: None,
            anchors: None,
            settings: None,
        }
    }

    #[test]
    fn times_parse_in_utc() {
        let d = parse_time(&TimeArg::Text("2026-12-01".into())).unwrap();
        assert_eq!(iso(d), "2026-12-01T00:00:00Z");
        let dt = parse_time(&TimeArg::Text("2026-12-01T04:00:00".into())).unwrap();
        assert_eq!(dt - d, 4 * 3_600_000);
        let z = parse_time(&TimeArg::Text("2026-12-01T05:00:00+01:00".into())).unwrap();
        assert_eq!(z, dt);
        assert_eq!(parse_time(&TimeArg::Millis(d)).unwrap(), d);
        assert!(parse_time(&TimeArg::Text("yesterday".into())).is_err());
        assert!(parse_time(&TimeArg::Millis(0)).is_err());
    }

    #[test]
    fn prices_off_the_exchange_grid_are_refused_with_the_nearest_valid_one() {
        let mut s = spec(DrawingKind::Level);
        s.price = Some(91_234.567);
        let err = place(&s, tick(0.01), "BTCUSDT").unwrap_err();
        assert!(
            err[0].contains("nearest valid price is 91234.57"),
            "{err:?}"
        );
        s.price = Some(91_234.57);
        let ok = place(&s, tick(0.01), "BTCUSDT").unwrap();
        assert_eq!(ok.points, vec![(None, Some(91_234.57))]);
    }

    #[test]
    fn a_zone_needs_top_above_bottom_and_reports_every_problem() {
        let mut s = spec(DrawingKind::Zone);
        s.top = Some(100.0);
        s.bottom = Some(101.0);
        s.from = Some(TimeArg::Text("not a time".into()));
        let err = place(&s, tick(0.5), "X").unwrap_err();
        assert_eq!(err.len(), 2, "{err:?}");
        s.bottom = Some(99.5);
        s.from = Some(TimeArg::Text("2026-11-01".into()));
        let ok = place(&s, tick(0.5), "X").unwrap();
        assert_eq!(ok.points[1], (None, Some(99.5)));
        assert_eq!(ok.role, Role::Neutral);
    }

    #[test]
    fn text_needs_a_label_and_trendlines_need_both_ends() {
        let mut t = spec(DrawingKind::Text);
        t.price = Some(10.0);
        t.time = Some(TimeArg::Text("2026-11-01".into()));
        assert!(place(&t, None, "X").is_err());
        t.label = Some("note".into());
        assert!(place(&t, None, "X").is_ok());
        let mut l = spec(DrawingKind::Trendline);
        l.from_price = Some(1.0);
        l.to_price = Some(2.0);
        l.from = Some(TimeArg::Text("2026-11-02".into()));
        assert!(place(&l, None, "X").is_err());
        l.to = Some(TimeArg::Text("2026-11-01".into()));
        assert!(place(&l, None, "X").is_err(), "to before from");
        l.to = Some(TimeArg::Text("2026-11-03".into()));
        assert!(place(&l, None, "X").is_ok());
    }

    #[test]
    fn timeframes_read_as_traders_write_them() {
        assert_eq!(tf_label(Timeframe::parse("240").unwrap()), "4h");
        assert_eq!(tf_label(Timeframe::parse("1D").unwrap()), "1D");
        assert_eq!(tf_label(Timeframe::parse("W").unwrap()), "1W");
        assert_eq!(tf_label(Timeframe::parse("15").unwrap()), "15m");
    }

    #[test]
    fn prices_keep_the_exchange_digits() {
        assert_eq!(fmt_price(tick(0.01), 91_000.0), "91000.00");
        let hl = Some(PriceRule::SignificantFigures {
            figures: 5,
            max_decimals: 6,
        });
        assert_eq!(fmt_price(hl, 91_234.0), "91234");
        assert_eq!(fmt_price(hl, 1.23456), "1.2346");
        assert_eq!(fmt_price(None, 1.5), "1.5");
    }

    #[test]
    fn float_epoch_and_price_bounds() {
        assert_eq!(
            parse_time(&TimeArg::Number(1.7646048e12)).unwrap(),
            1_764_604_800_000
        );
        assert!(parse_time(&TimeArg::Number(1.7646048e12 + 0.5)).is_err());
        assert!(parse_time(&TimeArg::Number(f64::NAN)).is_err());
        let mut l = spec(DrawingKind::Level);
        l.price = Some(1e300);
        assert!(place(&l, None, "X").is_err());
        l.price = Some(1e12);
        assert!(place(&l, None, "X").is_ok());
    }

    fn cand(id: &str, role: levels::Role, price: f64) -> levels::Candidate {
        levels::Candidate {
            id: id.into(),
            rule: levels::Rule::PivotHigh,
            kind: levels::Kind::Zone,
            price: Some(price),
            top: price + 0.5,
            bottom: price - 0.5,
            formed_at: 1_764_604_800_000,
            confirmed_at: 1_764_864_000_000,
            role,
            status: levels::Status::Intact,
            crossings: 0,
            last_crossed_at: None,
            filled_at: None,
            touches: 2,
            flipped: false,
            distance_atr: Some(1.23456),
            series: Some("1D".into()),
        }
    }

    #[test]
    fn candidates_are_presented_in_exchange_format() {
        let v = candidate_json(
            &cand("ph-1", levels::Role::Resistance, 48766.96),
            tick(0.01),
        );
        assert_eq!(v["price"], "48766.96");
        assert_eq!(v["top"], "48767.46");
        assert_eq!(v["bottom"], "48766.46");
        assert_eq!(v["formedAt"], "2025-12-01T16:00:00Z");
        assert_eq!(v["distanceAtr"], 1.23);
        assert_eq!(v["rule"], "pivot_high");
        assert!(v.get("series").is_none());
    }

    #[test]
    fn nearest_per_side_keeps_each_side_separately() {
        use levels::Role::*;
        let list = vec![
            cand("r1", Resistance, 10.0),
            cand("r2", Resistance, 11.0),
            cand("r3", Resistance, 12.0),
            cand("s1", Support, 9.0),
            cand("s2", Support, 8.0),
        ];
        let ids: Vec<String> = nearest_per_side(list, 2)
            .into_iter()
            .map(|c| c.id)
            .collect();
        assert_eq!(ids, ["r1", "r2", "s1", "s2"]);
        assert_eq!(pivot_strength(Timeframe::D1), (3, 3));
        assert_eq!(pivot_strength(Timeframe::W1), (2, 2));
    }

    #[test]
    fn monthly_candles_close_by_the_calendar() {
        let ms = |s: &str| s.parse::<jiff::Timestamp>().unwrap().as_millisecond();
        assert_eq!(
            candle_close_ms(Timeframe::Mo1, ms("2026-01-01T00:00:00Z")),
            ms("2026-02-01T00:00:00Z")
        );
        assert_eq!(
            candle_close_ms(Timeframe::Mo1, ms("2026-02-01T00:00:00Z")),
            ms("2026-03-01T00:00:00Z")
        );
        assert_eq!(
            candle_close_ms(Timeframe::Mo3, ms("2026-10-01T00:00:00Z")),
            ms("2027-01-01T00:00:00Z")
        );
        assert_eq!(
            candle_close_ms(Timeframe::D1, ms("2026-12-11T00:00:00Z")),
            ms("2026-12-12T00:00:00Z")
        );
    }

    #[test]
    fn measurements_keep_six_significant_digits() {
        assert_eq!(sig6(3614.10260234), "3614.10");
        assert_eq!(sig6(0.000012345678), "0.0000123457");
        assert_eq!(sig6(123456789.0), "123456789");
    }

    fn at(s: &str) -> Option<TimeArg> {
        Some(TimeArg::Text(s.into()))
    }

    fn native(tool: &str, anchors: Vec<(Option<&str>, Option<f64>)>) -> DrawingSpec {
        let mut s = spec(DrawingKind::Native);
        s.tool = Some(tool.into());
        s.anchors = Some(
            anchors
                .into_iter()
                .map(|(t, p)| AnchorArg {
                    time: t.and_then(at),
                    price: p,
                })
                .collect(),
        );
        s
    }

    #[test]
    fn every_native_anchor_price_must_be_on_the_grid() {
        let s = native(
            "fibretracement",
            vec![
                (Some("2026-11-01"), Some(100.25)),
                (Some("2026-11-05"), Some(101.3)),
            ],
        );
        let err = place(&s, tick(0.25), "X").unwrap_err();
        assert_eq!(err.len(), 1, "{err:?}");
        assert!(
            err[0].contains("anchors[1].price 101.3")
                && err[0].contains("nearest valid price is 101.25"),
            "{err:?}"
        );
        let ok = place(
            &native(
                "fibretracement",
                vec![
                    (Some("2026-11-01"), Some(100.25)),
                    (Some("2026-11-05"), Some(101.25)),
                ],
            ),
            tick(0.25),
            "X",
        )
        .unwrap();
        assert_eq!(ok.tool.as_deref(), Some("fibretracement"));
        assert_eq!(ok.points[1].1, Some(101.25));
    }

    #[test]
    fn an_unknown_tool_is_left_to_the_chart_and_anchors_may_omit_an_axis() {
        // Only the chart knows its tools: Rust checks times and prices, the window the tool.
        let ok = place(
            &native(
                "acme.range",
                vec![(Some("2026-11-01"), None), (None, Some(5.0))],
            ),
            tick(0.5),
            "X",
        )
        .unwrap();
        assert_eq!(ok.tool.as_deref(), Some("acme.range"));
        assert_eq!(ok.points[0].1, None);
        assert_eq!(ok.points[1].0, None);
        assert!(place(&native("acme.range", vec![(None, None)]), None, "X").is_err());
        assert!(place(
            &native("two words", vec![(Some("2026-11-01"), Some(1.0))]),
            None,
            "X"
        )
        .is_err());
        assert!(place(&native("x", vec![]), None, "X").is_err());
    }

    fn position(side: Side, entry: f64, stop: f64, target: f64) -> DrawingSpec {
        let mut s = spec(DrawingKind::Position);
        s.side = Some(side);
        s.entry = Some(entry);
        s.stop = Some(stop);
        s.target = Some(target);
        s.from = at("2026-11-01T00:00:00Z");
        s.to = at("2026-11-03T00:00:00Z");
        s
    }

    #[test]
    fn a_short_needs_target_below_entry_below_stop() {
        let ok = place(&position(Side::Short, 100.0, 110.0, 80.0), tick(0.5), "X").unwrap();
        assert_eq!(ok.tool.as_deref(), Some(POSITION_TOOL));
        assert_eq!(ok.side, Some(Side::Short));
        let from = parse_time(&TimeArg::Text("2026-11-01".into())).unwrap();
        let to = from + 2 * 86_400_000;
        assert_eq!(
            ok.points,
            vec![
                (Some(from), Some(100.0)),
                (Some(to), Some(110.0)),
                (Some(to), Some(80.0))
            ]
        );
        let err = place(&position(Side::Short, 100.0, 90.0, 120.0), tick(0.5), "X").unwrap_err();
        assert!(
            err[0].contains("a short needs target < entry < stop"),
            "{err:?}"
        );
        let err = place(&position(Side::Long, 100.0, 110.0, 80.0), tick(0.5), "X").unwrap_err();
        assert!(
            err[0].contains("a long needs stop < entry < target"),
            "{err:?}"
        );
        assert!(place(&position(Side::Long, 100.0, 90.0, 120.0), tick(0.5), "X").is_ok());
        // Off-grid prices are refused per input, with the nearest valid one.
        let err = place(&position(Side::Short, 100.2, 110.0, 80.0), tick(0.5), "X").unwrap_err();
        assert!(
            err[0].contains("entry 100.2") && err[0].contains("100.0"),
            "{err:?}"
        );
        let mut no_side = position(Side::Short, 100.0, 110.0, 80.0);
        no_side.side = None;
        assert!(place(&no_side, None, "X").unwrap_err()[0].contains("side is required"));
        let mut stray = position(Side::Short, 100.0, 110.0, 80.0);
        stray.price = Some(100.0);
        assert!(place(&stray, None, "X").unwrap_err()[0].contains("price not used by a position"));
    }

    #[test]
    fn a_native_position_is_checked_like_one() {
        let short = native(
            POSITION_TOOL,
            vec![
                (Some("2026-11-01"), Some(100.0)),
                (Some("2026-11-02"), Some(110.0)),
                (Some("2026-11-02"), Some(80.0)),
            ],
        );
        assert!(place(&short, tick(0.5), "X").is_ok());
        let mut wrong = short.clone();
        wrong.side = Some(Side::Long);
        assert!(place(&wrong, tick(0.5), "X").unwrap_err()[0].contains("a long needs"));
        let flat = native(
            POSITION_TOOL,
            vec![
                (Some("2026-11-01"), Some(100.0)),
                (Some("2026-11-02"), Some(80.0)),
                (Some("2026-11-02"), Some(80.0)),
            ],
        );
        assert!(place(&flat, tick(0.5), "X").is_err());
        let two = native(
            POSITION_TOOL,
            vec![
                (Some("2026-11-01"), Some(100.0)),
                (Some("2026-11-02"), Some(80.0)),
            ],
        );
        assert!(place(&two, None, "X").unwrap_err()[0].contains("3 anchors"));
    }

    fn info(id: &str, label: &str, variants: Vec<Variant>) -> ToolInfo {
        ToolInfo {
            id: id.into(),
            label: label.into(),
            shown_as: None,
            toolbar: Vec::new(),
            anchors: AnchorInfo {
                min: 2,
                slots: Vec::new(),
                more: None,
            },
            text: "none".into(),
            variants,
            settings: Vec::new(),
            reason: None,
        }
    }

    fn catalogue_sample() -> Vec<ToolInfo> {
        let side = Variant {
            key: "direction".into(),
            options: vec![
                VariantOption {
                    value: "long".into(),
                    label: "Long".into(),
                },
                VariantOption {
                    value: "short".into(),
                    label: "Short".into(),
                },
            ],
        };
        vec![
            info("trendline", "Trend Line", vec![]),
            info("schiffpitchfork", "Schiff Pitchfork", vec![]),
            info("pitchfork", "Pitchfork", vec![]),
            info("fibretracement", "Fib Retracement", vec![]),
            info("fibextension", "Fib Extension", vec![]),
            info("parallelchannel", "Parallel Channel", vec![]),
            info("position", "Long/Short Position", vec![side]),
            info("fairvaluegap", "Fair Value Gap", vec![]),
        ]
    }

    #[test]
    fn queries_find_tools_by_the_toolbar_label_and_name_the_side() {
        let tools = catalogue_sample();
        let ids = |q: &str| -> Vec<String> {
            match_tools(&tools, q)
                .into_iter()
                .filter(|m| m.exact)
                .map(|m| tools[m.index].id.clone())
                .collect()
        };
        let short = match_tools(&tools, "Short Position");
        assert_eq!(short.len(), 1);
        assert_eq!(tools[short[0].index].id, "position");
        assert_eq!(short[0].variant, Some(("direction".into(), "short".into())));
        let long = match_tools(&tools, "a long position please");
        assert_eq!(long[0].variant, Some(("direction".into(), "long".into())));
        assert_eq!(ids("Long/Short Position"), ["position"]);
        assert_eq!(ids("position"), ["position"]);
        assert_eq!(ids("fib retracement"), ["fibretracement"]);
        assert_eq!(ids("fibonacci retracement"), ["fibretracement"]);
        assert_eq!(ids("fib"), ["fibretracement", "fibextension"]);
        assert_eq!(ids("parallel channel"), ["parallelchannel"]);
        assert_eq!(ids("pitchfork"), ["pitchfork", "schiffpitchfork"]);
        // Without the Pitchforks section, a plural completes only the one-word label.
        assert_eq!(ids("pitchforks"), ["pitchfork"]);
        assert_eq!(ids("FVG"), ["fairvaluegap"]);
        assert!(ids("unicorn").is_empty());
        assert!(ids("the").is_empty());
    }

    fn bars() -> Vec<institutionalcharts_market::Bar> {
        (0..40)
            .map(|i| {
                let base = 100.0 + (i % 7) as f64;
                institutionalcharts_market::Bar {
                    time: 1_764_604_800_000 + i * 3_600_000,
                    open: base,
                    high: base + 1.5,
                    low: base - 1.25,
                    close: base + 0.25,
                    volume: 1.0,
                }
            })
            .collect()
    }

    #[test]
    fn examples_pass_the_create_checks_as_they_are() {
        let b = bars();
        let src = ExampleBars {
            bars: &b,
            bar_ms: 3_600_000,
        };
        for side in [Side::Short, Side::Long] {
            let item = position_example(side, &src, tick(0.25)).unwrap();
            let spec: DrawingSpec = serde_json::from_value(item.clone()).unwrap();
            let placed = place(&spec, tick(0.25), "X").unwrap();
            assert_eq!(placed.side, Some(side), "{item}");
        }
        let mut path = info("polyline", "Polyline", vec![]);
        path.anchors.more = Some("time+price".into());
        let mut hline = info("hline", "Horizontal Line", vec![]);
        hline.anchors = AnchorInfo {
            min: 1,
            slots: vec![SlotInfo {
                role: "p".into(),
                axes: "price".into(),
            }],
            more: None,
        };
        let mut vline = info("vline", "Vertical Line", vec![]);
        vline.anchors = AnchorInfo {
            min: 1,
            slots: vec![SlotInfo {
                role: "p".into(),
                axes: "time".into(),
            }],
            more: None,
        };
        let mut note = info("note", "Note", vec![]);
        note.text = "content".into();
        for t in [path, hline, vline.clone(), note] {
            let item = native_example(&t, &src, tick(0.25)).unwrap();
            let spec: DrawingSpec = serde_json::from_value(item.clone()).unwrap();
            assert!(place(&spec, tick(0.25), "X").is_ok(), "{item}");
        }
        let v = native_example(&vline, &src, tick(0.25)).unwrap();
        assert!(v["anchors"][0].get("price").is_none(), "{v}");
    }

    #[test]
    fn the_read_back_must_be_the_native_tool_where_it_was_asked_for() {
        let mut s = position(Side::Short, 100.0, 110.0, 80.0);
        let mut settings = serde_json::Map::new();
        settings.insert("riskPercent".into(), json!(0.5));
        s.settings = Some(settings);
        let asked = place(&s, tick(0.5), "X").unwrap();
        let from = asked.points[0].0.unwrap();
        let to = asked.points[1].0.unwrap();
        let got = json!({
            "id": "dw-7", "type": "position", "label": null,
            "anchors": [
                { "time": from, "price": 100.0, "role": "entry", "axes": "time+price" },
                { "time": to, "price": 110.0, "role": "stop", "axes": "time+price" },
                { "time": to, "price": 80.0, "role": "target", "axes": "time+price" }
            ],
            "settings": { "riskPercent": 0.5 },
            "position": { "side": "short", "entry": 100.0, "stop": 110.0, "target": 80.0, "from": from, "to": to }
        });
        assert!(
            verify(&asked, &got).is_empty(),
            "{:?}",
            verify(&asked, &got)
        );
        let mut boxed = got.clone();
        boxed["type"] = json!("box");
        assert!(verify(&asked, &boxed)[0].contains("a box where a position was asked for"));
        let mut long = got.clone();
        long["position"]["side"] = json!("long");
        assert!(!verify(&asked, &long).is_empty());
        let mut moved = got.clone();
        moved["anchors"][2]["price"] = json!(80.5);
        assert!(verify(&asked, &moved)
            .iter()
            .any(|m| m.contains("anchor 2")));
        let mut risk = got;
        risk["settings"]["riskPercent"] = json!(1);
        assert!(verify(&asked, &risk)
            .iter()
            .any(|m| m.contains("riskPercent")));
    }

    /// Every tool of the toolbar as the catalogue describes it (label, menu and section,
    /// anchors, variants): shared with `app/test/ai-bridge.test.ts`, which checks it against
    /// Vela's own registry and toolbar layout, so a tool Vela adds fails until it is here.
    const TOOLBAR_JSON: &str = include_str!("../../../app/test/fixtures/toolbar-tools.json");

    /// The acceptance checklist: the toolbar label expected, and the user's request.
    const REQUESTS_TSV: &str = include_str!("../../../app/test/fixtures/acceptance-requests.tsv");

    fn toolbar() -> Vec<ToolInfo> {
        serde_json::from_str(TOOLBAR_JSON).expect("toolbar-tools.json")
    }

    #[test]
    fn every_toolbar_label_finds_its_own_tool_first() {
        let tools = toolbar();
        assert!(tools.len() >= 79);
        for t in &tools {
            let m = match_tools(&tools, &t.label);
            assert!(!m.is_empty() && m[0].exact, "{}", t.label);
            assert_eq!(tools[m[0].index].id, t.id, "{}", t.label);
            let m = match_tools(&tools, &t.id);
            assert_eq!(tools[m[0].index].id, t.id, "{}", t.id);
        }
    }

    fn open_req(instrument: Option<&str>, timeframe: Option<&str>) -> OpenChart {
        OpenChart {
            instrument: instrument.map(String::from),
            timeframe: timeframe.map(String::from),
        }
    }

    #[test]
    fn chart_open_checks_its_arguments_before_switching_anything() {
        let err = |r: OpenChart| open_targets(&r).unwrap_err().message;
        assert!(err(open_req(None, None)).contains("an instrument or a timeframe"));
        assert!(err(open_req(Some("BTCUSDT"), None)).contains("venue:SYMBOL"));
        assert!(err(open_req(Some("nowhere:BTCUSDT"), None)).contains("venue:SYMBOL"));
        let e = err(open_req(None, Some("7x")));
        assert!(e.contains("7x") && e.contains("timeframesAvailable"), "{e}");
        let (inst, tf) = open_targets(&open_req(Some("binance_spot:BTCUSDT"), Some("1D"))).unwrap();
        assert_eq!(inst, Some((VenueId::BinanceSpot, "BTCUSDT".to_string())));
        assert_eq!(tf, Some(Timeframe::D1));
        assert_eq!(
            open_targets(&open_req(None, Some("4h"))).unwrap(),
            (None, Some(Timeframe::H4))
        );
        // A timeframe the venue does not publish: refused with the ones it does.
        let p =
            timeframe_problem(VenueId::BinanceSpot, Timeframe::D2).expect("2D is not on Binance");
        assert!(
            p.contains("2D") && p.contains("1D") && p.contains("4h"),
            "{p}"
        );
        assert_eq!(timeframe_problem(VenueId::BinanceSpot, Timeframe::D1), None);
        // An unknown symbol: close matches from the venue's list.
        let list = ["BTCUSDT", "BTCUSDC", "ETHUSDT", "WBTCUSDT", "SOLUSDT"];
        let close = close_symbols(list.iter().copied(), "BTCUSD");
        assert!(
            close.contains(&"BTCUSDT".to_string()) && close.contains(&"BTCUSDC".to_string()),
            "{close:?}"
        );
        assert!(!close.contains(&"SOLUSDT".to_string()));
        assert!(close_symbols(list.iter().copied(), "btc")[..2].contains(&"BTCUSDT".to_string()));
        assert!(close_symbols(list.iter().copied(), "ZZZ").is_empty());
    }

    fn load(
        pending: bool,
        bars: Option<u64>,
        symbol: &str,
        tf: &str,
        problem: Option<&str>,
    ) -> LoadReport {
        LoadReport {
            pending,
            bars,
            symbol: Some(symbol.into()),
            timeframe: Some(tf.into()),
            problem: problem.map(String::from),
        }
    }

    #[test]
    fn chart_open_answers_only_once_the_new_chart_has_loaded() {
        let (key, tf) = ("binance_spot:ETHUSDT", Timeframe::D1);
        let v = |now: &str, now_tf: Timeframe, l: Option<LoadReport>| {
            load_verdict(now, now_tf, l.as_ref(), key, tf)
        };
        // The load Vela ended on the asked market (its timeframe in the chart's own form).
        assert_eq!(
            v(key, tf, Some(load(false, Some(300), key, "D", None))),
            Verdict::Ready
        );
        assert_eq!(
            v(key, tf, Some(load(false, Some(300), key, "1D", None))),
            Verdict::Ready
        );
        // Still loading, or the last load that ended was the old market's: wait.
        assert_eq!(
            v(
                key,
                tf,
                Some(load(true, None, "binance_spot:BTCUSDT", "240", None))
            ),
            Verdict::Waiting
        );
        assert_eq!(
            v(
                key,
                tf,
                Some(load(false, Some(500), "binance_spot:BTCUSDT", "240", None))
            ),
            Verdict::Waiting
        );
        assert_eq!(
            v(key, tf, Some(load(false, Some(500), key, "240", None))),
            Verdict::Waiting
        );
        // The chart's market is not the asked one yet: wait.
        assert_eq!(
            v(
                "binance_spot:BTCUSDT",
                Timeframe::H4,
                Some(load(false, Some(300), key, "D", None))
            ),
            Verdict::Waiting
        );
        // Ended with no candles: fail.
        assert!(matches!(
            v(key, tf, Some(load(false, Some(0), key, "D", None))),
            Verdict::Failed(_)
        ));
        // Refused, and the chart fell back to another timeframe: fail at once, saying so.
        match v(
            key,
            Timeframe::D1,
            Some(load(
                false,
                Some(0),
                key,
                "W",
                Some("the exchange publishes no 1W candles for ETHUSDT"),
            )),
        ) {
            Verdict::Failed(r) => assert!(r.contains("no 1W candles"), "{r}"),
            other => panic!("{other:?}"),
        }
        let fell_back = load_verdict(
            key,
            Timeframe::D1,
            Some(&load(false, Some(0), key, "W", Some("no 1W candles"))),
            key,
            Timeframe::W1,
        );
        match fell_back {
            Verdict::Failed(r) => assert!(r.contains("fell back to 1D"), "{r}"),
            other => panic!("{other:?}"),
        }
        // A refusal of another market (an earlier one) does not count.
        assert_eq!(
            v(key, tf, Some(load(false, Some(300), key, "D", None))),
            Verdict::Ready
        );
        // No load watched (the chart was already there): the state alone decides.
        assert_eq!(v(key, tf, None), Verdict::Ready);
    }

    #[test]
    fn chart_open_reports_every_chart_it_changed() {
        let cell = |i: &str, t: &str, active: bool| CellReport {
            instrument: Some(i.into()),
            timeframe: t.into(),
            active,
        };
        let before = vec![
            cell("binance_spot:BTCUSDT", "240", true),
            cell("binance_spot:BTCUSDT", "60", false),
            cell("bybit_linear:SOLUSDT", "D", false),
        ];
        let after = vec![
            cell("binance_spot:ETHUSDT", "D", true),
            cell("binance_spot:ETHUSDT", "60", false),
            cell("bybit_linear:SOLUSDT", "D", false),
        ];
        let changed = changed_cells(&before, &after);
        assert_eq!(
            changed,
            vec![
                json!({ "instrument": "binance_spot:ETHUSDT", "timeframe": "1h", "was": { "instrument": "binance_spot:BTCUSDT", "timeframe": "1h" } })
            ]
        );
        assert!(changed_cells(&before, &before).is_empty());
    }

    #[test]
    fn an_assistant_position_hides_the_placeholder_loss_and_size() {
        let p = position(Side::Short, 54_000.0, 56_000.0, 44_000.0);
        let placed = place(&p, tick(0.01), "BTCUSDT").unwrap();
        assert_eq!(
            placed.settings.as_ref().and_then(|s| s.get("showLossSize")),
            Some(&json!(false))
        );
        assert!(sizing_note(&placed)
            .unwrap()
            .contains("Loss · Size label is hidden"));
        // The user's own sizing shows.
        for key in ["riskPercent", "accountBalance"] {
            let mut p = position(Side::Short, 54_000.0, 56_000.0, 44_000.0);
            let mut m = serde_json::Map::new();
            m.insert(
                key.into(),
                json!(if key == "riskPercent" { 0.5 } else { 25_000.0 }),
            );
            p.settings = Some(m);
            let placed = place(&p, tick(0.01), "BTCUSDT").unwrap();
            assert_eq!(
                placed.settings.as_ref().and_then(|s| s.get("showLossSize")),
                None,
                "{key}"
            );
        }
        // Asked for explicitly: kept.
        let mut p = position(Side::Short, 54_000.0, 56_000.0, 44_000.0);
        let mut m = serde_json::Map::new();
        m.insert("showLossSize".into(), json!(true));
        p.settings = Some(m);
        let placed = place(&p, tick(0.01), "BTCUSDT").unwrap();
        assert_eq!(
            placed.settings.as_ref().and_then(|s| s.get("showLossSize")),
            Some(&json!(true))
        );
    }

    #[tokio::test]
    async fn chart_open_times_out_with_the_chart_as_it_is_now() {
        let now = json!({ "instrument": "binance_spot:ETHUSDT", "timeframe": "1D" });
        let failure = wait_for_chart(
            std::time::Duration::from_millis(60),
            std::time::Duration::from_millis(5),
            "BTCUSDT 1D",
            || {
                let now = now.clone();
                async move { Ok((Verdict::Waiting, now)) }
            },
        )
        .await
        .unwrap_err();
        assert!(
            failure
                .message
                .contains("did not finish loading BTCUSDT 1D"),
            "{}",
            failure.message
        );
        assert_eq!(failure.details["chart"], now);
        let failed = wait_for_chart(
            std::time::Duration::from_secs(5),
            std::time::Duration::from_millis(5),
            "BTCUSDT 1D",
            || async {
                Ok((
                    Verdict::Failed("no data source serves it".into()),
                    json!({}),
                ))
            },
        )
        .await
        .unwrap_err();
        assert!(
            failed.message.contains("no data source serves it"),
            "{}",
            failed.message
        );
        let mut polls = 0;
        let ok = wait_for_chart(
            std::time::Duration::from_secs(5),
            std::time::Duration::from_millis(1),
            "BTCUSDT 1D",
            || {
                polls += 1;
                let v = if polls < 3 {
                    Verdict::Waiting
                } else {
                    Verdict::Ready
                };
                async move { Ok((v, json!({}))) }
            },
        )
        .await;
        assert!(ok.is_ok());
    }

    #[test]
    fn chart_open_returns_the_context_of_the_chart_it_opened() {
        let ctx = json!({ "chart": { "instrument": "binance_spot:BTCUSDT", "timeframe": "1D" }, "timeframesAvailable": ["1D"], "otherCharts": [] });
        let out = opened_payload(ctx.clone(), true);
        assert_eq!(out["switched"], json!(true));
        assert!(out["note"]
            .as_str()
            .unwrap()
            .contains("I switched your chart"));
        assert_eq!(opened_payload(ctx.clone(), false)["switched"], json!(false));
        for k in ["chart", "timeframesAvailable", "otherCharts"] {
            assert_eq!(out[k], ctx[k], "{k}");
        }
        let schema = serde_json::to_value(schemars::schema_for!(OpenChart)).unwrap();
        assert!(
            schema["properties"]["instrument"].is_object()
                && schema["properties"]["timeframe"].is_object()
        );
    }

    /// The tools the text names as examples of `takesLabel: false`.
    const NO_LABEL_EXAMPLES: &str = "a Fib retracement, a linear regression channel, a position";

    #[test]
    fn a_position_takes_no_label_and_says_so_plainly() {
        for kind in [DrawingKind::Position, DrawingKind::Native] {
            let mut p = position(Side::Short, 54_000.0, 56_000.0, 44_000.0);
            p.kind = kind;
            if kind == DrawingKind::Native {
                p.tool = Some(POSITION_TOOL.into());
                p.anchors = Some(vec![
                    AnchorArg {
                        time: Some(TimeArg::Text("2026-12-01T00:00:00Z".into())),
                        price: Some(54_000.0),
                    },
                    AnchorArg {
                        time: Some(TimeArg::Text("2026-12-02T00:00:00Z".into())),
                        price: Some(56_000.0),
                    },
                    AnchorArg {
                        time: Some(TimeArg::Text("2026-12-02T00:00:00Z".into())),
                        price: Some(44_000.0),
                    },
                ]);
            }
            p.label = Some("Short plan".into());
            let problems = place(&p, tick(0.01), "BTCUSDT").unwrap_err();
            assert!(
                problems
                    .iter()
                    .any(|m| m.contains("a position takes no label")
                        && m.contains("leave label out")),
                "{kind:?}: {problems:?}"
            );
        }
        // One line: what to fix, then why the others were not drawn.
        let msg = refusal_message(
            &[(
                0,
                vec!["a position takes no label (takesLabel: false): leave label out".into()],
            )],
            9,
        );
        assert!(!msg.contains('\n'));
        assert!(
            msg.starts_with("nothing was drawn: drawing 0: a position takes no label"),
            "{msg}"
        );
        assert!(
            msg.ends_with("drawings 1-8 were not drawn because of drawing 0"),
            "{msg}"
        );
        let msg = refusal_message(
            &[(1, vec!["x".into()]), (3, vec!["y".into(), "z".into()])],
            4,
        );
        assert_eq!(msg, "nothing was drawn: drawing 1: x; drawing 3: y; drawing 3: z; drawings 0, 2 were not drawn because of drawings 1, 3");
        assert_eq!(
            refusal_message(&[(0, vec!["x".into()])], 1),
            "nothing was drawn: drawing 0: x"
        );
        // The docs the agent reads say it.
        let doc = schema_doc::<DrawingSpec>();
        assert!(doc.contains("A position takes no label"), "{doc}");
    }

    fn schema_doc<T: schemars::JsonSchema>() -> String {
        serde_json::to_string(&schemars::schema_for!(T)).unwrap()
    }

    #[test]
    fn the_no_label_examples_are_tools_that_take_none() {
        let tools = toolbar();
        let id_of = |name: &str| -> &str {
            match name {
                "a Fib retracement" => "fibretracement",
                "a linear regression channel" => "regressionchannel",
                "a position" => POSITION_TOOL,
                other => panic!("unknown example {other}"),
            }
        };
        for name in NO_LABEL_EXAMPLES.split(", ") {
            let t = tools.iter().find(|t| t.id == id_of(name)).unwrap();
            assert_eq!(t.text, "none", "{name}");
        }
        let doc = schema_doc::<DrawingSpec>();
        assert!(doc.contains(&format!("({NO_LABEL_EXAMPLES})")), "{doc}");
        // Channels and pitchforks other than the regression channel do take one.
        for id in [
            "parallelchannel",
            "disjointchannel",
            "flattopbottom",
            "pitchfork",
        ] {
            assert_ne!(
                tools.iter().find(|t| t.id == id).unwrap().text,
                "none",
                "{id}"
            );
        }
    }

    #[test]
    fn a_better_timeframe_is_offered_not_switched_to() {
        assert!(ANCHORS_ARE.contains("offer to open that timeframe with chart_open (switch only if the user named it or agrees)"));
        assert!(!ANCHORS_ARE.contains("say you switched it"));
    }

    #[test]
    fn examples_carry_a_label_only_on_tools_that_show_text() {
        let src = ExampleBars {
            bars: &bars(),
            bar_ms: 3_600_000,
        };
        let tools = toolbar();
        assert_eq!(tools.len(), 79);
        for t in &tools {
            let Some(e) = native_example(t, &src, tick(0.01)) else {
                continue;
            };
            match t.text.as_str() {
                "none" | "label" => assert!(e.get("label").is_none(), "{}: {e}", t.id),
                "content" => assert!(e.get("label").is_some(), "{}: {e}", t.id),
                other => panic!("{}: text {other}", t.id),
            }
        }
        let brief = brief_of(
            &json!({ "type": "fibretracement", "label": "Fib Retracement", "group": "fib", "takesLabel": false, "text": "none" }),
        );
        assert_eq!(brief["takesLabel"], json!(false));
        let brief = brief_of(
            &json!({ "type": "note", "label": "Note", "group": "text", "takesLabel": true }),
        );
        assert_eq!(brief["takesLabel"], json!(true));
    }

    #[test]
    fn drawings_create_needs_the_chart_it_was_read_from() {
        // The schema the agent sees marks expect required, as drawings_remove's.
        let schema = serde_json::to_value(schemars::schema_for!(CreateDrawings)).unwrap();
        let required: Vec<&str> = schema["required"]
            .as_array()
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        assert!(required.contains(&"expect"), "{schema}");
        let item = json!({ "type": "level", "price": 50000, "label": "x" });
        for (args, word) in [
            (json!({ "drawings": [item] }), "expect"),
            (json!({ "expect": {}, "drawings": [item] }), "instrument"),
            (
                json!({ "expect": { "instrument": "binance_spot:BTCUSDT" }, "drawings": [item] }),
                "timeframe",
            ),
            (
                json!({ "expect": { "timeframe": "1D" }, "drawings": [item] }),
                "instrument",
            ),
            (
                json!({ "expect": { "instrument": "", "timeframe": "1D" }, "drawings": [item] }),
                "instrument",
            ),
            (Value::Null, "expect"),
        ] {
            let problem = missing_expect(&args).unwrap_or_else(|| panic!("{args} accepted"));
            assert!(problem.contains(word), "{args}: {problem}");
            assert!(problem.contains("chart_get_context"), "{problem}");
        }
        let full = json!({ "expect": { "instrument": "binance_spot:BTCUSDT", "timeframe": "1D" }, "drawings": [item] });
        assert_eq!(missing_expect(&full), None);
        let parsed: CreateDrawings = serde_json::from_value(full).unwrap();
        assert_eq!(parsed.expect.timeframe.as_deref(), Some("1D"));
    }

    #[test]
    fn every_example_is_a_whole_call_on_the_live_chart() {
        let expect = Expect {
            instrument: Some("binance_spot:BTCUSDT".into()),
            timeframe: Some("1D".into()),
        };
        let src = ExampleBars {
            bars: &bars(),
            bar_ms: 3_600_000,
        };
        let item = position_example(Side::Short, &src, tick(0.01)).unwrap();
        let call = create_call(&expect, item.clone());
        assert_eq!(
            call["expect"],
            json!({ "instrument": "binance_spot:BTCUSDT", "timeframe": "1D" })
        );
        assert_eq!(call["drawings"], json!([item]));
        assert_eq!(missing_expect(&call), None);
        let parsed: CreateDrawings = serde_json::from_value(call).unwrap();
        assert_eq!(parsed.drawings.len(), 1);
    }

    #[test]
    fn position_sizing_defaults_are_flagged_unless_the_user_gave_them() {
        let mut p = position(Side::Short, 54_000.0, 56_000.0, 44_000.0);
        let placed = place(&p, tick(0.01), "BTCUSDT").unwrap();
        let note = sizing_note(&placed).expect("defaults flagged");
        assert!(
            note.contains("placeholder") && note.contains("10000") && note.contains("1%"),
            "{note}"
        );
        let mut settings = serde_json::Map::new();
        settings.insert("riskPercent".into(), json!(0.5));
        p.settings = Some(settings.clone());
        let placed = place(&p, tick(0.01), "BTCUSDT").unwrap();
        assert!(sizing_note(&placed).unwrap().contains("accountBalance"));
        settings.insert("accountBalance".into(), json!(25_000));
        p.settings = Some(settings);
        let placed = place(&p, tick(0.01), "BTCUSDT").unwrap();
        assert_eq!(sizing_note(&placed), None);
        let fib = native(
            "fibretracement",
            vec![
                (Some("2026-12-01T00:00:00Z"), Some(100.0)),
                (Some("2026-12-02T00:00:00Z"), Some(110.0)),
            ],
        );
        let level = place(&fib, tick(0.01), "BTCUSDT").unwrap();
        assert_eq!(sizing_note(&level), None);
    }

    #[test]
    fn volume_profile_words_name_the_fixed_range_profile() {
        let tools = toolbar();
        for q in [
            "volume profile",
            "POC volume profile",
            "fixed range volume profile",
            "draw the POC volume profile from Dec 1 to Dec 10",
            "frvp",
            "vp",
        ] {
            assert_eq!(first(&tools, q).0, "fixedrangevp", "{q}");
        }
        assert!(!named(&tools, "session volume profile").1);
        // A visible-range profile is another tool: only related, with a note to ask first.
        for q in [
            "vrvp",
            "vpvr",
            "VPVR",
            "visible range volume profile",
            "draw a vrvp",
        ] {
            let m = match_tools(&tools, q);
            assert!(m.iter().all(|m| !m.exact), "{q}: {m:?}");
            assert_eq!(
                m.first().map(|m| tools[m.index].id.as_str()),
                Some("fixedrangevp"),
                "{q}"
            );
            let note = query_note(q).unwrap_or_else(|| panic!("{q}: no note"));
            assert!(
                note.contains("Fixed Range Volume Profile") && note.contains("ask"),
                "{note}"
            );
        }
        assert_eq!(query_note("volume profile"), None);
    }

    #[test]
    fn every_acceptance_request_names_its_tool_first() {
        let tools = toolbar();
        let mut checked = 0;
        for line in REQUESTS_TSV.lines().filter(|l| !l.trim().is_empty()) {
            let (label, request) = line.split_once('\t').expect("label<TAB>request");
            let m = match_tools(&tools, request);
            let first = m.first().map(|m| (tools[m.index].label.as_str(), m.exact));
            assert_eq!(
                first,
                Some((label, true)),
                "{request}: {:?}",
                m.iter()
                    .map(|m| (&tools[m.index].label, m.exact))
                    .collect::<Vec<_>>()
            );
            checked += 1;
        }
        assert_eq!(checked, 79);
        let short = &match_tools(
            &tools,
            "Draw a short position with entry 54,000, stop 56,000 and target 44,000.",
        )[0];
        assert_eq!(short.variant, Some(("direction".into(), "short".into())));
        let star = &match_tools(&tools, "Put a star icon at the Dec 10 high.")[0];
        assert_eq!(star.setting, Some(("glyph".into(), "★".into())));
    }

    /// The first tool a query names, with its variant and setting, and every tool it names.
    fn first(tools: &[ToolInfo], q: &str) -> (String, Vec<String>, Option<String>, Option<String>) {
        let m = match_tools(tools, q);
        assert!(
            m.first().is_some_and(|m| m.exact),
            "{q} names nothing: {m:?}"
        );
        (
            tools[m[0].index].id.clone(),
            m.iter()
                .filter(|m| m.exact)
                .map(|m| tools[m.index].id.clone())
                .collect(),
            m[0].variant.as_ref().map(|(_, v)| v.clone()),
            m[0].setting.as_ref().map(|(_, v)| v.clone()),
        )
    }

    #[test]
    fn a_zone_or_box_is_a_rectangle_and_plurals_only_complete_phrases() {
        let tools = toolbar();
        for q in [
            "draw a zone",
            "draw a zone at 45k–46k",
            "zone",
            "draw a box",
            "box",
            "draw a square",
        ] {
            let (id, all, _, _) = first(&tools, q);
            assert_eq!(id, "box", "{q}");
            for not in ["fibtimezones", "gannbox", "gannsquare"] {
                assert!(!all.contains(&not.to_string()), "{q} named {not}: {all:?}");
            }
        }
        // Related, so the agent can still offer them.
        assert!(match_tools(&tools, "draw a box")
            .iter()
            .any(|m| !m.exact && tools[m.index].id == "gannbox"));
        assert_eq!(first(&tools, "gann square").0, "gannsquare");
        assert_eq!(first(&tools, "gann box").0, "gannbox");
        assert_eq!(first(&tools, "Draw Fib time zones").0, "fibtimezones");
        assert_eq!(first(&tools, "rectangles").0, "box");
        // A lone singular does not name a tool whose longer label holds its plural.
        assert!(
            !named(&tools, "time zone").1,
            "{:?}",
            named(&tools, "time zone")
        );
    }

    #[test]
    fn requests_without_tool_words_ask_or_take_text() {
        let tools = toolbar();
        for q in [
            "write 'buy here'",
            "write ‘buy here’",
            "add a label at the Dec 5 low",
            "write \"top\" at the high",
            "label the Dec 5 low",
        ] {
            assert_eq!(first(&tools, q).0, "text", "{q}");
        }
        // Single quotes around words are text; apostrophes are not quotes.
        for q in [
            "add a note 'sonic boom' at the high",
            "add a note ‘sonic boom’",
        ] {
            let (id, all, _, _) = first(&tools, q);
            assert_eq!(id, "note", "{q}");
            assert!(!all.iter().any(|t| t.contains("sonic")), "{q}: {all:?}");
        }
        assert_eq!(
            first(
                &tools,
                "Draw a Fib retracement from last week's high to last week’s low"
            )
            .0,
            "fibretracement"
        );
        // Nothing but drawing words: the agent asks which tool.
        for q in [
            "draw at the Dec 5 low",
            "please put it there",
            "draw something",
        ] {
            assert!(match_tools(&tools, q).iter().all(|m| !m.exact), "{q}");
        }
        assert!(names_no_tool_words("draw at the Dec 5 low"));
        assert!(!names_no_tool_words("draw a supply zone"));
        let msg = no_match_message("draw at the Dec 5 low", true);
        assert!(
            msg.starts_with("No toolbar tool is named in that request"),
            "{msg}"
        );
        assert!(
            msg.contains("ask the user which tool") && msg.contains("Text or Note"),
            "{msg}"
        );
        assert!(!msg.contains("not available"));
        assert!(no_match_message("draw a gizmo", false).contains("not available"));
    }

    #[test]
    fn unquoted_text_after_saying_is_content() {
        let tools = toolbar();
        for q in [
            "write a note that the trend is up",
            "add a note saying the trend is up",
            "add a note: the trend is up",
            "put a note at the high that says the fib channel broke",
        ] {
            let (id, all, _, _) = first(&tools, q);
            assert_eq!(id, "note", "{q}");
            assert!(!all.iter().any(|t| t.contains("fib")), "{q}: {all:?}");
        }
        assert_eq!(
            first(&tools, "add a callout saying gann box").1,
            ids(&["callout"])
        );
        // A colon after no text word, or a heading, does not start text.
        for q in [
            "Note: draw a trend line",
            "Two things: draw a trend line and a fib",
        ] {
            let (id, all, _, _) = first(&tools, q);
            assert_eq!(id, "trendline", "{q}: {all:?}");
            assert!(!all.contains(&"note".to_string()), "{q}: {all:?}");
        }
        // A time is not a colon introducing text.
        assert_eq!(
            first(&tools, "draw a trend line from 04:00 to 08:00").0,
            "trendline"
        );
    }

    #[test]
    fn first_picks_follow_what_the_request_says() {
        let tools = toolbar();
        for q in [
            "elliott 5 waves",
            "elliott wave",
            "elliott five waves",
            "impulse wave",
            "elliott impulse",
        ] {
            assert_eq!(first(&tools, q).0, "elliottimpulse", "{q}");
        }
        for q in [
            "elliott abc",
            "elliott 3 waves",
            "elliott correction",
            "elliott three waves",
            "corrective wave",
        ] {
            assert_eq!(first(&tools, q).0, "elliottcorrection", "{q}");
        }
        for q in [
            "draw a line at 45k",
            "draw a line at 45,000",
            "draw support line at 45k",
            "resistance line",
            "support line",
            "draw a resistance line at 51,100",
        ] {
            assert_eq!(first(&tools, q).0, "hline", "{q}");
        }
        assert_eq!(
            first(&tools, "draw a line from the Dec 5 low to the Dec 11 low").0,
            "trendline"
        );
        assert_eq!(first(&tools, "draw a line from 45k to 46k").0, "trendline");
        assert_eq!(
            first(&tools, "draw an extended trend line").0,
            "extendedline"
        );
        assert_eq!(first(&tools, "extended trendline").0, "extendedline");
        let (id, all, _, _) = first(&tools, "draw a square");
        assert_eq!(id, "box");
        assert!(!all.contains(&"gannsquare".to_string()));
    }

    #[test]
    fn trading_and_icon_aliases() {
        let tools = toolbar();
        // Plain levels are not Fibonacci levels.
        for q in [
            "levels",
            "key levels",
            "daily levels",
            "draw the key levels",
            "draw last week's high and low levels",
            "price levels",
            "weekly levels",
        ] {
            let m = match_tools(&tools, q);
            assert!(
                m.iter()
                    .all(|m| !m.exact && tools[m.index].id != "fibretracement"),
                "{q}: {m:?}"
            );
        }
        for q in ["fib levels", "draw the fib levels", "fibonacci levels"] {
            assert_eq!(first(&tools, q).0, "fibretracement", "{q}");
        }
        for (q, side) in [
            ("tp", None),
            ("sl", None),
            ("take profit", None),
            ("stop loss", None),
            ("trade", None),
            ("short trade", Some("short")),
            ("long trade", Some("long")),
            ("buy trade", Some("long")),
            ("sell trade", Some("short")),
            (
                "draw a short trade with tp at 44k and sl at 56k",
                Some("short"),
            ),
            ("stop loss 56k take profit 44k long", Some("long")),
        ] {
            let (id, all, variant, _) = first(&tools, q);
            assert_eq!((id.as_str(), all.len()), (POSITION_TOOL, 1), "{q}: {all:?}");
            assert_eq!(variant.as_deref(), side, "{q}");
        }
        for (q, glyph) in [
            ("star", "★"),
            ("heart", "❤"),
            ("diamond", "◆"),
            ("★", "★"),
            ("❤", "❤"),
            ("put a ♦ at the high", "♦"),
            ("star icon", "★"),
            ("arrow icon", "➤"),
            ("put a heart on the Dec 5 low", "❤"),
        ] {
            let (id, all, _, setting) = first(&tools, q);
            assert_eq!((id.as_str(), all.len()), ("iconstamp", 1), "{q}: {all:?}");
            assert_eq!(setting.as_deref(), Some(glyph), "{q}");
        }
        // The toolbar's own tools keep their words.
        let (id, all, _, _) = first(&tools, "draw an arrow");
        assert!(
            id == "arrow" && !all.contains(&ICON_TOOL.to_string()),
            "{all:?}"
        );
        assert_eq!(first(&tools, "circle").1, ids(&["circle"]));
        assert_eq!(
            first(&tools, "put a flag on the Dec 5 low").1,
            ids(&["flagmark"])
        );
        assert_eq!(first(&tools, "icon").3, None);
    }

    /// The tools a query names (exact), or when it names none, the related ones.
    fn named(tools: &[ToolInfo], q: &str) -> (Vec<String>, bool) {
        let m = match_tools(tools, q);
        let exact = m.first().is_some_and(|m| m.exact);
        (
            m.into_iter()
                .filter(|m| m.exact == exact)
                .map(|m| tools[m.index].id.clone())
                .collect(),
            exact,
        )
    }

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_one_word_label_inside_a_longer_request_is_not_the_tool_asked_for() {
        let tools = toolbar();
        // Chart patterns and phrases that only contain a tool's one-word label.
        for q in [
            "draw a bull flag",
            "mark the bear flag",
            "ascending triangle",
            "draw a symmetrical triangle breakout",
            "wedge pattern",
            "falling wedge",
            "the bat signal",
            "crab walk",
            "shark fin",
            "comment section",
            "ray of light",
            "arrow of time",
            "curve fitting",
            "circle of fifths",
            "text box",
            "cup and handle",
        ] {
            let (found, exact) = named(&tools, q);
            assert!(!exact, "{q} named {found:?}");
        }
        assert!(named(&tools, "draw a bull flag")
            .0
            .contains(&"flagmark".to_string()));
        // A longer label wins and the labels inside it are dropped.
        let (found, exact) = named(&tools, "draw a parallel channel along the price path");
        assert!(exact);
        assert_eq!(found, ids(&["parallelchannel"]));
        assert_eq!(
            named(&tools, "head and shoulders top"),
            (ids(&["headshoulders"]), true)
        );
        assert_eq!(
            named(&tools, "add a price note saying hi").0[0],
            "pricenote"
        );
        assert!(!named(&tools, "add a price note saying hi")
            .0
            .contains(&"note".to_string()));
        assert_eq!(
            named(&tools, "put an arrow mark up under the low").0[0],
            "arrowmarkup"
        );
        assert!(!named(&tools, "put an arrow mark up under the low")
            .0
            .contains(&"arrow".to_string()));
        // A one-word label with nothing but generic words around it is named.
        for (q, id) in [
            ("draw a flag on the Dec 5 low", "flagmark"),
            ("put a note at 51,100 saying \"top\"", "note"),
            ("draw a triangle", "triangle"),
            ("use the brush", "freehand"),
            ("highlight it with the highlighter", "highlighter"),
        ] {
            let (found, exact) = named(&tools, q);
            assert!(exact && found[0] == id, "{q}: {found:?}");
        }
    }

    #[test]
    fn toolbar_menus_and_sections_name_their_tools() {
        let tools = toolbar();
        // A menu word does not name a tool whose own label another tool matches better.
        assert_eq!(named(&tools, "trend line"), (ids(&["trendline"]), true));
        assert_eq!(named(&tools, "add text"), (ids(&["text"]), true));
        assert!(!named(&tools, "draw a line")
            .0
            .contains(&"regressionchannel".to_string()));
        let m = match_tools(&tools, "trend line");
        assert!(m
            .iter()
            .any(|x| !x.exact && tools[x.index].id == "trendangle"));
        let harmonics = ids(&["gartley", "bat", "butterfly", "crab", "shark", "cypher"]);
        for q in [
            "harmonic",
            "harmonics",
            "harmonic pattern",
            "harmonic patterns",
        ] {
            assert_eq!(named(&tools, q), (harmonics.clone(), true), "{q}");
        }
        for q in ["measure", "ruler", "measurement", "measure the move"] {
            let m = match_tools(&tools, q);
            assert_eq!(tools[m[0].index].id, "datepricerange", "{q}");
            assert!(
                m[0].exact && m.iter().filter(|m| m.exact).count() == 1,
                "{q}: {m:?}"
            );
            assert!(
                m.iter()
                    .any(|x| !x.exact && tools[x.index].id == POSITION_TOOL),
                "{q}: position is related"
            );
        }
        for q in [
            "regression channel",
            "linear regression channel",
            "linear regression",
        ] {
            assert_eq!(named(&tools, q), (ids(&["regressionchannel"]), true), "{q}");
        }
        let (mut elliott, exact) = named(&tools, "elliott");
        elliott.sort();
        assert!(exact);
        assert_eq!(elliott, ids(&["elliottcorrection", "elliottimpulse"]));
        assert_eq!(named(&tools, "elliott waves").0.len(), 2);
        let forks = ids(&[
            "pitchfork",
            "schiffpitchfork",
            "insidepitchfork",
            "modifiedschiffpitchfork",
        ]);
        for q in ["pitchfork", "pitchforks"] {
            let (mut found, exact) = named(&tools, q);
            assert!(exact);
            assert_eq!(found[0], "pitchfork");
            found.sort();
            let mut want = forks.clone();
            want.sort();
            assert_eq!(found, want, "{q}");
        }
        let (mut gann, _) = named(&tools, "gann");
        gann.sort();
        assert_eq!(gann, ids(&["gannbox", "gannfan", "gannsquare"]));
        let (geometry, exact) = named(&tools, "geometry");
        assert!(exact && geometry.len() == 5, "{geometry:?}");
        let (sonic, _) = named(&tools, "sonic");
        assert_eq!(
            sonic,
            ids(&["sonic", "goldensonic", "supersonic", "goldensupersonic"])
        );
        assert_eq!(named(&tools, "fib").0.len(), MAX_MATCHES);
        assert_eq!(named(&tools, "fib").0[0], "fibretracement");
    }

    #[test]
    fn related_tools_are_never_offered_as_the_one_asked_for() {
        let tools = toolbar();
        assert_eq!(named(&tools, "liquidity"), (vec!["liquidity".into()], true));
        assert_eq!(
            named(&tools, "sell-side liquidity"),
            (vec!["liquidity".into()], true)
        );
        assert_eq!(
            named(&tools, "buy-side liquidity"),
            (vec!["liquidity".into()], true)
        );
        let (ids, exact) = named(&tools, "Mark the liquidity resting below the Dec 5 low");
        assert_eq!((ids, exact), (vec!["liquidity".into()], true));
        // No tool is named: what shares words comes back as related only.
        let (ids, exact) = named(&tools, "supply zone");
        assert!(!exact && ids.contains(&"box".to_string()), "{ids:?}");
        let (ids, exact) = named(&tools, "session volume profile");
        assert!(
            !exact && ids.contains(&"fixedrangevp".to_string()),
            "{ids:?}"
        );
        assert!(match_tools(&tools, "sell-side liquidity")
            .iter()
            .all(|m| m.variant.is_none()));
        let pool: Vec<(Value, ToolInfo)> = tools
            .iter()
            .map(|t| (json!({ "group": "x" }), t.clone()))
            .collect();
        let r = related_result("supply zone", &pool, &match_tools(&tools, "supply zone"));
        assert_eq!(r["matches"], json!([]));
        assert!(r["related"].as_array().is_some_and(|a| !a.is_empty()));
        assert!(r["related"][0].get("create").is_none());
        assert!(r["message"]
            .as_str()
            .unwrap()
            .contains("ask before drawing"));
    }

    #[test]
    fn trading_words_name_the_position_and_its_side() {
        let tools = toolbar();
        for (q, side) in [
            ("short position", Some("short")),
            ("long position", Some("long")),
            ("short", Some("short")),
            ("long", Some("long")),
            ("Short", Some("short")),
            ("buy position", Some("long")),
            ("sell position", Some("short")),
            ("risk reward", None),
            ("risk/reward", None),
            ("risk/reward short", Some("short")),
            ("Long/Short Position", None),
        ] {
            let m: Vec<ToolMatch> = match_tools(&tools, q)
                .into_iter()
                .filter(|m| m.exact)
                .collect();
            assert_eq!(m.len(), 1, "{q}: {m:?}");
            assert_eq!(tools[m[0].index].id, POSITION_TOOL, "{q}");
            assert_eq!(m[0].variant.as_ref().map(|(_, v)| v.as_str()), side, "{q}");
        }
        assert!(match_tools(&tools, "buy")
            .iter()
            .filter(|m| m.exact)
            .all(|m| tools[m.index].id == POSITION_TOOL));
    }

    #[test]
    fn a_tool_that_cannot_be_created_is_found_with_its_reason() {
        let cat = Catalogue {
            supported: true,
            tools: vec![json!({
                "type": "trendline", "label": "Trend Line", "group": "lines",
                "anchors": { "min": 2, "max": 2, "slots": [] }, "text": "label", "settings": []
            })],
            not_creatable: vec![
                json!({ "type": "acme.spiral", "label": "Golden Spiral", "reason": "it needs a renderer" }),
            ],
        };
        let pool = search_pool(&cat);
        let known: Vec<ToolInfo> = pool.iter().map(|(_, i)| i.clone()).collect();
        let m = match_tools(&known, "golden spiral");
        assert_eq!(m.len(), 1);
        let (detail, info) = &pool[m[0].index];
        assert_eq!(info.reason.as_deref(), Some("it needs a renderer"));
        assert_eq!(detail["creatable"], false);
        assert!(detail["message"]
            .as_str()
            .unwrap()
            .contains("cannot be created from code: it needs a renderer"));
        assert_eq!(tools_of(&pool, "trend line"), ["trendline"]);
    }

    fn tools_of(pool: &[(Value, ToolInfo)], q: &str) -> Vec<String> {
        let known: Vec<ToolInfo> = pool.iter().map(|(_, i)| i.clone()).collect();
        match_tools(&known, q)
            .into_iter()
            .map(|m| known[m.index].id.clone())
            .collect()
    }

    #[test]
    fn list_and_create_read_backs_share_one_format_and_round_fractional_times() {
        // A drawing placed by hand: Vela may store a fractional millisecond.
        let mut d = json!({
            "id": "dw-3", "type": "position", "toolLabel": "Long/Short Position", "label": null,
            "anchors": [
                { "time": 1_764_604_800_000.4_f64, "price": 100.0, "role": "entry", "axes": "time+price" },
                { "time": 1_764_691_200_000.6_f64, "price": 110.0, "role": "stop", "axes": "time+price" },
                { "time": 1_764_691_200_000.6_f64, "price": 80.0, "role": "target", "axes": "time+price" }
            ],
            "settings": { "riskPercent": 0.5 },
            "position": { "side": "short", "entry": 100.0, "stop": 110.0, "target": 80.0,
                          "from": 1_764_604_800_000.4_f64, "to": 1_764_691_200_000.6_f64 }
        });
        present_drawing(&mut d, tick(0.01));
        assert_eq!(d["anchors"][0]["time"], "2025-12-01T16:00:00Z");
        assert_eq!(d["anchors"][1]["time"], "2025-12-02T16:00:00.001Z");
        assert_eq!(d["anchors"][2]["price"], "80.00");
        assert_eq!(d["position"]["entry"], "100.00");
        assert_eq!(d["position"]["from"], "2025-12-01T16:00:00Z");
        assert_eq!(d["settings"]["riskPercent"], 0.5);
        let mut v = json!({ "anchors": [{ "time": 1_764_604_800_000_i64, "price": 7.5, "role": "p", "axes": "time" }] });
        present_drawing(&mut v, tick(0.5));
        assert!(v["anchors"][0].get("price").is_none());
        assert_eq!(time_ms(&json!(1.5e12)), Some(1_500_000_000_000));
    }

    #[test]
    fn a_handle_price_is_on_the_exchange_grid() {
        let mut a = spec(DrawingKind::Level);
        a.price = Some(100.25);
        let mut b = spec(DrawingKind::Level);
        b.price = Some(101.0);
        let placed = vec![
            place(&a, tick(0.25), "X").unwrap(),
            place(&b, tick(0.25), "X").unwrap(),
        ];
        // The middle, 100.625, is off the 0.25 grid.
        let h = handle_price(&placed, tick(0.25)).unwrap();
        assert!(tick(0.25).unwrap().is_valid(h), "{h}");
        let mut v = spec(DrawingKind::Vline);
        v.time = at("2026-11-01");
        assert_eq!(handle_price(&[place(&v, None, "X").unwrap()], None), None);
    }
}
