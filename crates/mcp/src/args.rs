//! The tools' inputs. Their JSON Schemas (with these doc comments) are what an AI client sees;
//! the app parses the same types when it carries a call out.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

// ── inputs (their JSON Schemas are what the AI client sees) ─────────────────────────────

#[derive(Debug, Default, Serialize, Deserialize, JsonSchema)]
pub struct GetCandles {
    /// The instrument as `venue:SYMBOL`, exactly as chart_get_context names it (for example
    /// `binance_spot:BTCUSDT` or `bybit_linear:ETHUSDT`). Omit for the active chart's instrument.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instrument: Option<String>,
    /// Candle timeframe, for example `15m`, `1h`, `4h`, `1D`, `1W` or `1M` (lower-case m is
    /// minutes, upper-case M months). Omit for the active chart's timeframe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeframe: Option<String>,
    /// How many of the most recent candles to return, 1 to 1000. Default 200.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<u32>,
}

/// A time: ISO 8601 (`2026-12-01`, `2026-12-01T04:00:00Z`; no offset means UTC) or epoch
/// milliseconds.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum TimeArg {
    Millis(i64),
    /// Epoch milliseconds written as a JSON float (`1.7646e12`); must be a whole number.
    Number(f64),
    Text(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum DrawingKind {
    /// A plain horizontal price level across the chart (Vela's Horizontal Line). Needs
    /// `price`. For a named chart object (liquidity, an order block, a fair value gap, a
    /// Fibonacci tool, a channel, a pattern) use that native tool instead, and for a position `type: position`
    /// (chart_drawing_tools).
    Level,
    /// A plain shaded price zone (Vela's Rectangle), never a stand-in for a named tool such
    /// as a fair value gap or an order block. Needs `top` and `bottom`; `from` is where it starts (the candle
    /// that formed it, or the visible range's start if that is long ago), `to` where it ends
    /// (omit to run it to the right edge). Its label is centred in the zone.
    Zone,
    /// A line between two points. Needs `from`, `from_price`, `to`, `to_price`.
    Trendline,
    /// A vertical line at a time. Needs `time`.
    Vline,
    /// A text note at a time and price. Needs `time`, `price` and `label`.
    Text,
    /// The chart's native Long/Short Position tool (Vela type `position`), the same editable
    /// object as the toolbar's. Needs `side` (`long` or `short`), `entry`, `stop` and
    /// `target`; `from` is the entry time (omit it to start at the chart's latest candle) and
    /// `to` where the box ends (omit for 30 candles after `from`). A short needs target < entry < stop, a long stop < entry < target. Optional
    /// `settings` (for example `showPrices`). A position takes no label: leave `label` out
    /// (it is refused). Leave `accountBalance` and `riskPercent` unset
    /// unless the user gave them: Vela's defaults (10000 and 1%) are placeholders.
    Position,
    /// Any tool in the chart's drawing toolbar, by its Vela type id from
    /// chart_drawing_tools: needs `tool` and `anchors` (in the tool's slot order); optional
    /// `settings` (keys from chart_drawing_tools) and `label` (the text, for tools that
    /// carry one, at most 500 characters).
    Native,
}

/// A position's direction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    /// Profits when price rises: stop < entry < target.
    Long,
    /// Profits when price falls: target < entry < stop.
    Short,
}

/// One point of a native drawing. Give what the tool's slot uses (chart_drawing_tools
/// `axes`): `time+price` both, `time` only the time, `price` only the price (a time then
/// only places the handle).
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct AnchorArg {
    /// The time (ISO 8601 UTC or epoch ms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time: Option<TimeArg>,
    /// The price, in the quote currency, on the instrument's exchange grid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price: Option<f64>,
}

/// The colour role; InstitutionalCharts picks the colour.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// Drawn red.
    Resistance,
    /// Drawn green.
    Support,
    /// A point of interest, drawn gold.
    Interest,
    /// Drawn grey.
    Neutral,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct DrawingSpec {
    /// What to draw.
    #[serde(rename = "type")]
    pub kind: DrawingKind,
    /// level, text: the price. It must be a price the exchange can quote (on the instrument's
    /// tick grid); prices read from candles always are.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price: Option<f64>,
    /// zone: the upper price.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top: Option<f64>,
    /// zone: the lower price.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bottom: Option<f64>,
    /// zone, trendline: the start time; level: where its handle sits (for example the candle
    /// that made the high). A zone's label is centred between its start and end, so a zone
    /// that formed long before the visible range would show its label off-screen: start such
    /// a zone at the visible range's start (chart_get_context `visibleRange.from`) and say
    /// when it formed in the label or your answer. If visibleRange is null, use the time it
    /// formed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<TimeArg>,
    /// zone: the end time (omit to run to the right edge); trendline: the end time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<TimeArg>,
    /// trendline: the price at `from`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_price: Option<f64>,
    /// trendline: the price at `to`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_price: Option<f64>,
    /// vline, text: the time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time: Option<TimeArg>,
    /// A short label shown on the drawing (at most 60 characters), for example "Weekly high".
    /// Only for drawings that carry text: the simple kinds, and native tools whose
    /// chart_drawing_tools entry says `takesLabel: true`. Leave it out for a tool with
    /// `takesLabel: false` (a Fib retracement, a linear regression channel, a position): it
    /// is refused there. A position takes no label.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// The colour role of level, zone, trendline, vline and text. Default neutral. (A
    /// position or native tool starts from the tool's own factory look: use `settings`.)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<Role>,
    /// position: `long` or `short`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side: Option<Side>,
    /// position: the entry price (on the exchange grid).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<f64>,
    /// position: the stop-loss price (on the exchange grid).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop: Option<f64>,
    /// position: the take-profit price (on the exchange grid).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<f64>,
    /// native: the Vela type id, exactly as chart_drawing_tools gives it (for example
    /// `fibretracement`, `parallelchannel`, `position`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    /// native: the anchors, in the order of the tool's slots (chart_drawing_tools).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchors: Option<Vec<AnchorArg>>,
    /// native, position: the tool's settings by key, as chart_drawing_tools lists them (for
    /// example `{"showPrices": true}` or `{"style.lineColor": "#2962ff"}`). Unknown keys are
    /// refused with the valid ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<serde_json::Map<String, Value>>,
}

/// Which drawing tools to describe.
#[derive(Debug, Default, Serialize, Deserialize, JsonSchema)]
pub struct DrawingTools {
    /// The tool the user asked for, in their words or the toolbar's: "short position",
    /// "fib retracement", "parallel channel", "pitchfork", or a type id such as `position`.
    /// Matching tools come back in full: anchors, units, settings and a ready example. Omit
    /// to list every tool briefly (type, label, group).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
}

/// What the assistant expects the active chart to show; a mismatch draws nothing.
#[derive(Debug, Default, Clone, Serialize, Deserialize, JsonSchema)]
pub struct Expect {
    /// `venue:SYMBOL` as chart_get_context named it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instrument: Option<String>,
    /// The chart's timeframe as chart_get_context named it (for example `4h`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeframe: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize, JsonSchema)]
pub struct OpenChart {
    /// The instrument to open as `venue:SYMBOL`, as chart_get_context and chart_get_candles
    /// name it (for example `binance_spot:BTCUSDT`). Omit to keep the open instrument.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instrument: Option<String>,
    /// The timeframe to open, one of chart_get_context's `timeframesAvailable` (for example
    /// `1D`). Omit to keep the open timeframe. Give at least one of the two.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeframe: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize, JsonSchema)]
pub struct CreateDrawings {
    /// Required: the chart you read with chart_get_context, its instrument and timeframe.
    /// Drawings go only on the chart the user has open; if it is not this one (the user has
    /// switched since, or you meant another instrument or timeframe), nothing is drawn and
    /// the current chart is returned.
    pub expect: Expect,
    /// 1 to 30 drawings, in any mix of types (types may repeat: two levels, a zone and a
    /// position are four drawings). They are checked together: if any is invalid, nothing
    /// is drawn and each problem is named, so the corrected call can be sent again whole.
    pub drawings: Vec<DrawingSpec>,
}

#[derive(Debug, Default, Serialize, Deserialize, JsonSchema)]
pub struct RemoveDrawings {
    /// The chart the ids came from, as chart_get_context named it. Required: drawing ids
    /// are numbered per instrument, so the same id on another chart is another drawing. If
    /// the chart has changed, nothing is removed and the current chart is returned.
    pub expect: Expect,
    /// Ids of drawings you made (drawings_create and chart_list_drawings return them).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ids: Option<Vec<String>>,
    /// Remove every drawing in the active chart's "AI assistant" group. Drawings outside
    /// that group, the user's own included, are never removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all: Option<bool>,
}

/// What to look for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Concept {
    /// Zones around confirmed swing highs and lows (pivots), merged when close together.
    SupportResistance,
    /// The previous closed candle's high and low (prior day, prior week, ...).
    PriorHighLow,
    /// Three-candle fair value gaps (imbalances).
    FairValueGaps,
}

#[derive(Debug, Default, Serialize, Deserialize, JsonSchema)]
pub struct FindCandidates {
    /// The instrument as `venue:SYMBOL`. Omit for the active chart's instrument.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instrument: Option<String>,
    /// Timeframes to analyse, each from its own closed candles, for example `["1D", "1W"]`
    /// (the default). The candidates can be drawn on any chart timeframe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeframes: Option<Vec<String>>,
    /// Which concepts; default support_resistance and prior_high_low.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub concepts: Option<Vec<Concept>>,
    /// Also return zones price has closed through more than twice (choppy) and filled gaps.
    /// Default false. Zones closed through once or twice, flipped ones included, are always
    /// returned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_weak: Option<bool>,
    /// At most this many candidates per timeframe, concept and side (above / below
    /// referencePrice; at the price counts separately), nearest first. Default 5, at most 20.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub per_side: Option<u32>,
}
