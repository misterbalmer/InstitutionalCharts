//! Support/resistance and point-of-interest *candidates* computed from candles.
//!
//! Pure and deterministic: the same bars, rule and parameters always give the same
//! candidates, in the same order, with the same ids. Nothing here fetches, caches or
//! keeps state.
//!
//! **Input contract.** `bars` are CONFIRMED (closed) candles only, oldest first, one series
//! (one instrument, one timeframe). The caller strips the forming candle before calling;
//! every "after confirmation" test below scans later *closed* bars, and the reference close
//! `C` is the last bar's close. `bar_ms` is the bar duration in milliseconds; a bar opened at
//! `t` closes at `t + bar_ms`.
//!
//! **Prices.** Every output price lies on the instrument's exchange grid ([`PriceRule`]).
//! Prices taken from candles (pivot prices, prior highs/lows, gap edges) are emitted
//! bit-identical to the candle. Zone edges derived from ATR are snapped OUTWARD (top up with
//! [`PriceRule::ceil`], bottom down with [`PriceRule::floor`]) so a zone never shrinks. With
//! no rule (`None`) nothing is snapped and the "minimum ticks" floors are zero.
//!
//! **Crossings (pivot zones and prior levels).** Status is not "any close through the
//! zone": the closes of the bars strictly after the confirmation bar are walked, tracking
//! which side of the zone price is on, starting from the origin side (highs: below the zone;
//! lows: above). A close strictly above `top` sets the side to above, strictly below `bottom`
//! to below; a close inside the zone (or a wick alone) changes nothing. Each change of side
//! is one crossing. `status` is `intact` with no crossing, else `crossed`; `flipped` means
//! the final side differs from the origin side (broken support now overhead, or broken
//! resistance now underneath). `role` is the position against `Params::reference` when given, else the last close.
//!
//! **Robustness.** Empty or short input yields empty results; [`analyze`] returns an empty
//! [`Analysis`] when any bar carries a non-finite open/high/low/close, or when the rule is a
//! tick rule with a non-positive or non-finite tick. Nothing here panics.
//!
//! The indicator definitions (true range, Wilder ATR, pivot comparisons) mirror the Vela
//! chart library's own indicator code so the numbers agree with what users see on the chart.

use serde::{Deserialize, Serialize};

use crate::model::Bar;
use crate::precision::PriceRule;

/// Tuning parameters. [`Params::default`] gives L/R 3/3, ATR 14, 10 % of ATR, 2 ticks.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Params {
    /// Bars to the left of a pivot (strictly lower highs / strictly higher lows).
    pub pivot_left: usize,
    /// Bars to the right of a pivot (lower-or-equal highs / higher-or-equal lows).
    pub pivot_right: usize,
    /// ATR length (Wilder).
    pub atr_len: usize,
    /// Pivot-zone half-width as a fraction of ATR.
    pub zone_atr_frac: f64,
    /// Minimum half-width of a pivot zone, and minimum fair-value-gap size, in exchange steps.
    pub min_ticks: u32,
    /// Minimum fair-value-gap size as a fraction of ATR.
    pub fvg_min_atr_frac: f64,
    /// Optional caller-chosen name of the input series (e.g. `"prior day"`, `"prior week"`),
    /// copied onto every candidate as `series`. Not part of any id.
    pub series: Option<String>,
    /// Reference price for `role`, `distance_atr` and the output order. `None` (or a
    /// non-finite value) uses the series' own last close. Pass the live price to make roles
    /// agree across timeframes; [`Analysis::last_close`] still reports the series' close.
    pub reference: Option<f64>,
}

impl Default for Params {
    fn default() -> Self {
        Params {
            pivot_left: 3,
            pivot_right: 3,
            atr_len: 14,
            zone_atr_frac: 0.10,
            min_ticks: 2,
            fvg_min_atr_frac: 0.10,
            series: None,
            reference: None,
        }
    }
}

/// Which rule produced a candidate.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Rule {
    PivotHigh,
    PivotLow,
    PriorHigh,
    PriorLow,
    FvgBullish,
    FvgBearish,
}

/// A single price (`level`, top == bottom) or a price range (`zone`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Level,
    Zone,
}

/// Position relative to the last close `C`. Declared top-to-bottom of the price ladder,
/// which is also the output sort order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    /// `bottom > C`.
    Resistance,
    /// `bottom <= C <= top`.
    AtPrice,
    /// `top < C`.
    Support,
}

/// State from the bars after confirmation. Pivot and prior candidates are `intact` (no
/// crossing) or `crossed` (at least one); fair value gaps are `open`, `partial` or `filled`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Intact,
    Crossed,
    Open,
    Partial,
    Filled,
}

/// One support/resistance or point-of-interest candidate.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    /// Deterministic id from the rule and the bar open time (ms) that formed it:
    /// `ph-<t>`, `pl-<t>`, `prior-high-<t>`, `prior-low-<t>`, `fvg-bull-<t>`, `fvg-bear-<t>`.
    /// Merged candidates use their earliest member's time.
    pub id: String,
    pub rule: Rule,
    pub kind: Kind,
    /// Exact candle price for pivots and prior levels (merged pivots: the median); `None`
    /// for fair value gaps.
    pub price: Option<f64>,
    pub top: f64,
    pub bottom: f64,
    /// Open time (ms) of the bar that formed it (earliest member when merged).
    pub formed_at: i64,
    /// Close time (ms) of the bar that confirmed it (latest member when merged).
    pub confirmed_at: i64,
    pub role: Role,
    pub status: Status,
    /// Times the closes after confirmation changed side of the candidate (see module docs).
    /// Always 0 for fair value gaps.
    pub crossings: u32,
    /// Open time of the bar whose close made the last crossing.
    pub last_crossed_at: Option<i64>,
    /// Open time of the FIRST bar that filled the gap (status `filled`).
    pub filled_at: Option<i64>,
    /// Number of merged members (1 when unmerged).
    pub touches: u32,
    /// Pivots and prior levels: the side of price after the last crossing differs from the
    /// origin side (a high now below price, a low now above). Always false for gaps.
    pub flipped: bool,
    /// Distance from `C` to the nearest edge (0 when `C` is inside), in ATRs at the last bar.
    /// `None` when that ATR is undefined or not positive.
    pub distance_atr: Option<f64>,
    /// [`Params::series`], verbatim.
    pub series: Option<String>,
}

/// Everything [`analyze`] computes for one series.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    /// `C`, the last bar's close.
    pub last_close: Option<f64>,
    /// ATR at the last bar.
    pub atr: Option<f64>,
    /// Merged pivot zones.
    pub zones: Vec<Candidate>,
    /// Prior-period high and low levels.
    pub prior: Vec<Candidate>,
    /// Fair value gaps (merged).
    pub fvgs: Vec<Candidate>,
}

/// A confirmed swing point.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pivot {
    /// `true` for a pivot high, `false` for a pivot low.
    pub high: bool,
    /// Index of the pivot bar.
    pub index: usize,
    /// The pivot bar's high (pivot high) or low (pivot low), exact.
    pub price: f64,
    /// Open time of the pivot bar.
    pub time: i64,
    /// Index of the confirming bar, `index + right`.
    pub confirmed_index: usize,
    /// Close time of the confirming bar: its open time + `bar_ms`.
    pub confirmed_at: i64,
}

/// A pivot zone before role/status assessment, from [`pivot_zones`] or [`merge_zones`].
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Zone {
    pub high: bool,
    /// Centre: the pivot price, or the median of merged members.
    pub price: f64,
    /// Half-width before snapping.
    pub half: f64,
    pub top: f64,
    pub bottom: f64,
    pub formed_at: i64,
    pub confirmed_at: i64,
    pub confirmed_index: usize,
    pub touches: u32,
}

fn finite(b: &Bar) -> bool {
    b.open.is_finite() && b.high.is_finite() && b.low.is_finite() && b.close.is_finite()
}

fn rule_usable(rule: Option<PriceRule>) -> bool {
    match rule {
        Some(PriceRule::Tick { tick }) => tick.is_finite() && tick > 0.0,
        _ => true,
    }
}

fn step(rule: Option<PriceRule>, price: f64) -> f64 {
    rule.map_or(0.0, |r| r.step_at(price))
}

fn snap_down(rule: Option<PriceRule>, p: f64) -> f64 {
    rule.map_or(p, |r| r.floor(p))
}

fn snap_up(rule: Option<PriceRule>, p: f64) -> f64 {
    rule.map_or(p, |r| r.ceil(p))
}

/// Zone bottoms never reach zero or below: a bottom `<= 0` is raised to one grid step at
/// `price` (the smallest positive valid price at that magnitude), or to `price` itself with
/// no rule or when the candle is at or below that step.
fn clamp_bottom(rule: Option<PriceRule>, bottom: f64, price: f64) -> f64 {
    if bottom > 0.0 {
        return bottom;
    }
    match rule {
        Some(r) => r.step_at(price).min(price),
        None => price,
    }
}

/// Close time of bar `i`: the next bar's open time when there is one (exact for calendar
/// months and quarters), else `time[i] + bar_ms`.
fn close_time(bars: &[Bar], i: usize, bar_ms: i64) -> i64 {
    match bars.get(i + 1) {
        Some(next) => next.time,
        None => bars[i].time.saturating_add(bar_ms),
    }
}

/// The reference price: `params_ref` when finite, else `last_close`.
fn reference_or(params_ref: Option<f64>, last_close: f64) -> f64 {
    params_ref.filter(|v| v.is_finite()).unwrap_or(last_close)
}

/// True range: `TR[0] = high - low`; `TR[i] = max(high - low, |high - prevClose|,
/// |low - prevClose|)`. NaN inputs give NaN (never silently dropped).
pub fn true_range(bars: &[Bar]) -> Vec<f64> {
    bars.iter()
        .enumerate()
        .map(|(i, b)| {
            let hl = b.high - b.low;
            if i == 0 {
                return hl;
            }
            let pc = bars[i - 1].close;
            let a = (b.high - pc).abs();
            let c = (b.low - pc).abs();
            if hl.is_nan() || a.is_nan() || c.is_nan() {
                f64::NAN
            } else {
                hl.max(a).max(c)
            }
        })
        .collect()
}

/// Wilder ATR of length `len`, one entry per bar. The seed is the simple mean of the first
/// `len` true ranges, available at index `len - 1`; afterwards
/// `atr[i] = (atr[i-1] * (len - 1) + TR[i]) / len`. `None` before index `len - 1`, for
/// `len == 0`, and wherever the value is not finite.
pub fn atr(bars: &[Bar], len: usize) -> Vec<Option<f64>> {
    let mut out = vec![None; bars.len()];
    if len == 0 || bars.len() < len {
        return out;
    }
    let tr = true_range(bars);
    let n = len as f64;
    let mut prev = tr[..len].iter().sum::<f64>() / n;
    out[len - 1] = Some(prev).filter(|v| v.is_finite());
    for i in len..bars.len() {
        prev = (prev * (n - 1.0) + tr[i]) / n;
        out[i] = Some(prev).filter(|v| v.is_finite());
    }
    out
}

/// Pivots with `left`/`right` bars, oldest first (highs and lows interleaved by index, a
/// high before a low on the same bar).
///
/// Pivot high at `i`: `high[i] > high[i-k]` for every `k` in `1..=left` (strict on the left)
/// and `high[i] >= high[i+k]` for every `k` in `1..=right` (non-strict on the right), so a
/// flat top is reported once, at its first bar. Pivot low: the same with lows and `<`/`<=`.
/// Confirmed at the close of bar `i + right`: `confirmed_at` = open time of the bar after
/// `i + right` when present (exact for calendar months), else `time[i + right] + bar_ms`.
/// NaN prices never form or confirm a pivot.
pub fn pivots(bars: &[Bar], left: usize, right: usize, bar_ms: i64) -> Vec<Pivot> {
    let mut out = Vec::new();
    let n = bars.len();
    if n <= left + right {
        return out;
    }
    for i in left..n - right {
        let ci = i + right;
        let confirmed_at = close_time(bars, ci, bar_ms);
        let h = bars[i].high;
        if (1..=left).all(|k| h > bars[i - k].high) && (1..=right).all(|k| h >= bars[i + k].high) {
            out.push(Pivot {
                high: true,
                index: i,
                price: h,
                time: bars[i].time,
                confirmed_index: ci,
                confirmed_at,
            });
        }
        let l = bars[i].low;
        if (1..=left).all(|k| l < bars[i - k].low) && (1..=right).all(|k| l <= bars[i + k].low) {
            out.push(Pivot {
                high: false,
                index: i,
                price: l,
                time: bars[i].time,
                confirmed_index: ci,
                confirmed_at,
            });
        }
    }
    out
}

/// One zone per pivot. Half-width `h = max(min_ticks × step at the pivot price,
/// zone_atr_frac × ATR at the confirming bar)`, or just the step floor when that ATR is
/// undefined. Zone `[p - h, p + h]` snapped outward to the grid, bottom clamped above zero
/// (see `clamp_bottom`); `price` stays the exact pivot price. The ATR is the one at the
/// confirming bar, so later bars never change a zone (no look-ahead).
pub fn pivot_zones(
    pivots: &[Pivot],
    atr: &[Option<f64>],
    rule: Option<PriceRule>,
    params: &Params,
) -> Vec<Zone> {
    pivots
        .iter()
        .map(|p| {
            let floor_h = params.min_ticks as f64 * step(rule, p.price);
            let half = match atr.get(p.confirmed_index).copied().flatten() {
                Some(a) => floor_h.max(params.zone_atr_frac * a),
                None => floor_h,
            };
            Zone {
                high: p.high,
                price: p.price,
                half,
                top: snap_up(rule, p.price + half),
                bottom: clamp_bottom(rule, snap_down(rule, p.price - half), p.price),
                formed_at: p.time,
                confirmed_at: p.confirmed_at,
                confirmed_index: p.confirmed_index,
                touches: 1,
            }
        })
        .collect()
}

/// Merge zones of the same side (highs with highs, lows with lows).
///
/// Deterministic greedy clustering: each side is sorted by (price, formed_at); a zone joins
/// the current cluster when its centre is within `2 × max(largest member h, h_this)` of the
/// cluster's running MEDIAN (unrounded), so a cluster cannot drift by chaining neighbours.
/// The merged centre `price` is the median of member prices (even count: the mean of the two
/// middle prices, rounded to the nearest valid price so it stays on the grid); half-width =
/// the largest member half-width. Edges are `median ± h` snapped outward, then widened to
/// cover every member's own zone (members' edges are already on the grid), bottom clamped
/// above zero. `touches` = member count, `formed_at` = earliest member,
/// `confirmed_at`/`confirmed_index` = latest member. A single-member cluster is returned
/// unchanged. Output: highs then lows, each by price ascending.
pub fn merge_zones(zones: &[Zone], rule: Option<PriceRule>) -> Vec<Zone> {
    let mut out = Vec::new();
    for side in [true, false] {
        let mut z: Vec<Zone> = zones.iter().filter(|z| z.high == side).copied().collect();
        z.sort_by(|a, b| {
            a.price
                .total_cmp(&b.price)
                .then(a.formed_at.cmp(&b.formed_at))
        });
        let mut cluster: Vec<Zone> = Vec::new();
        for zone in z {
            if !cluster.is_empty() {
                let max_h = cluster.iter().map(|m| m.half).fold(zone.half, f64::max);
                if (zone.price - median(&cluster)).abs() > 2.0 * max_h {
                    out.push(fold(&cluster, rule));
                    cluster.clear();
                }
            }
            cluster.push(zone);
        }
        if !cluster.is_empty() {
            out.push(fold(&cluster, rule));
        }
    }
    out
}

/// Median price of a price-sorted, non-empty cluster (even count: mean of the middle two).
fn median(members: &[Zone]) -> f64 {
    let m = members.len();
    if m % 2 == 1 {
        members[m / 2].price
    } else {
        (members[m / 2 - 1].price + members[m / 2].price) / 2.0
    }
}

/// Collapse a price-sorted, non-empty cluster into one zone.
fn fold(members: &[Zone], rule: Option<PriceRule>) -> Zone {
    if members.len() == 1 {
        return members[0];
    }
    let m = members.len();
    let price = if m % 2 == 1 {
        members[m / 2].price
    } else {
        let mid = median(members);
        rule.map_or(mid, |r| r.round(mid))
    };
    let half = members.iter().map(|z| z.half).fold(0.0, f64::max);
    let latest = members
        .iter()
        .max_by_key(|z| (z.confirmed_index, z.confirmed_at))
        .copied()
        .unwrap_or(members[0]);
    let top = members
        .iter()
        .map(|z| z.top)
        .fold(snap_up(rule, price + half), f64::max);
    let bottom = members.iter().map(|z| z.bottom).fold(
        clamp_bottom(rule, snap_down(rule, price - half), price),
        f64::min,
    );
    Zone {
        high: members[0].high,
        price,
        half,
        top,
        bottom,
        formed_at: members.iter().map(|z| z.formed_at).min().unwrap_or(0),
        confirmed_at: latest.confirmed_at,
        confirmed_index: latest.confirmed_index,
        touches: m as u32,
    }
}

fn role_of(top: f64, bottom: f64, close: f64) -> Role {
    if bottom > close {
        Role::Resistance
    } else if top < close {
        Role::Support
    } else {
        Role::AtPrice
    }
}

/// Distance from `close` to the nearest edge, 0 inside.
fn distance(top: f64, bottom: f64, close: f64) -> f64 {
    if close > top {
        close - top
    } else if close < bottom {
        bottom - close
    } else {
        0.0
    }
}

fn distance_atr(top: f64, bottom: f64, close: f64, atr_last: Option<f64>) -> Option<f64> {
    atr_last
        .filter(|a| *a > 0.0)
        .map(|a| distance(top, bottom, close) / a)
}

/// Side-of-zone walk over the closes of the bars after index `after`. Starts on the origin
/// side (`origin_high`: below the zone; else above); a close `> top` sets above, `< bottom`
/// sets below, a close inside leaves the side unchanged. Returns
/// `(crossings, last_crossed_at, flipped)`.
fn crossings(
    bars: &[Bar],
    after: usize,
    top: f64,
    bottom: f64,
    origin_high: bool,
) -> (u32, Option<i64>, bool) {
    let origin_above = !origin_high;
    let mut above = origin_above;
    let mut count = 0u32;
    let mut last = None;
    for b in bars.iter().skip(after + 1) {
        let side = if b.close > top {
            true
        } else if b.close < bottom {
            false
        } else {
            continue;
        };
        if side != above {
            above = side;
            count += 1;
            last = Some(b.time);
        }
    }
    (count, last, above != origin_above)
}

fn crossing_status(crossings: u32) -> Status {
    if crossings == 0 {
        Status::Intact
    } else {
        Status::Crossed
    }
}

/// Assess pivot zones into candidates (rule `pivot_high`/`pivot_low`, kind `zone`, id
/// `ph-<formed_at>` / `pl-<formed_at>`), sorted by [`sort_candidates`]. `role`,
/// `distance_atr` and the order use `reference` when finite, else the last close.
pub fn zone_candidates(
    bars: &[Bar],
    zones: &[Zone],
    atr_last: Option<f64>,
    series: Option<&str>,
    reference: Option<f64>,
) -> Vec<Candidate> {
    let Some(close) = bars.last().map(|b| reference_or(reference, b.close)) else {
        return Vec::new();
    };
    let mut out: Vec<Candidate> = zones
        .iter()
        .map(|z| {
            let (n, last_crossed_at, flipped) =
                crossings(bars, z.confirmed_index, z.top, z.bottom, z.high);
            Candidate {
                id: format!("{}-{}", if z.high { "ph" } else { "pl" }, z.formed_at),
                rule: if z.high {
                    Rule::PivotHigh
                } else {
                    Rule::PivotLow
                },
                kind: Kind::Zone,
                price: Some(z.price),
                top: z.top,
                bottom: z.bottom,
                formed_at: z.formed_at,
                confirmed_at: z.confirmed_at,
                role: role_of(z.top, z.bottom, close),
                status: crossing_status(n),
                crossings: n,
                last_crossed_at,
                filled_at: None,
                touches: z.touches,
                flipped,
                distance_atr: distance_atr(z.top, z.bottom, close, atr_last),
                series: series.map(str::to_owned),
            }
        })
        .collect();
    sort_candidates(&mut out, close);
    out
}

/// Prior-period levels: the high and the low of the previous closed bar, which (inputs being
/// closed bars only) is the LAST bar. Exact candle prices, kind `level`, ids
/// `prior-high-<t>` / `prior-low-<t>`, confirmed at that bar's close (`time + bar_ms`).
/// Role is relative to `reference` when finite, else `C` (the same bar's close, so the high
/// is resistance or at price and the low support or at price); with no later bars there are
/// no crossings, so the status is always `intact`. Name the series (prior day, prior week)
/// through [`Params::series`].
pub fn prior(
    bars: &[Bar],
    bar_ms: i64,
    atr_last: Option<f64>,
    series: Option<&str>,
    reference: Option<f64>,
) -> Vec<Candidate> {
    let Some(last) = bars.last() else {
        return Vec::new();
    };
    let close = reference_or(reference, last.close);
    let after = bars.len() - 1;
    let mut out: Vec<Candidate> = [(true, last.high), (false, last.low)]
        .into_iter()
        .map(|(high, p)| {
            let (n, last_crossed_at, flipped) = crossings(bars, after, p, p, high);
            Candidate {
                id: format!("prior-{}-{}", if high { "high" } else { "low" }, last.time),
                rule: if high {
                    Rule::PriorHigh
                } else {
                    Rule::PriorLow
                },
                kind: Kind::Level,
                price: Some(p),
                top: p,
                bottom: p,
                formed_at: last.time,
                confirmed_at: last.time.saturating_add(bar_ms),
                role: role_of(p, p, close),
                status: crossing_status(n),
                crossings: n,
                last_crossed_at,
                filled_at: None,
                touches: 1,
                flipped,
                distance_atr: distance_atr(p, p, close, atr_last),
                series: series.map(str::to_owned),
            }
        })
        .collect();
    sort_candidates(&mut out, close);
    out
}

#[derive(Clone, Copy)]
struct Gap {
    bull: bool,
    top: f64,
    bottom: f64,
    formed_at: i64,
    /// `c` index of the earliest member (status is scanned after it).
    first_c: usize,
    /// `c` index of the latest member (confirmation).
    last_c: usize,
    touches: u32,
    status: Status,
    filled_at: Option<i64>,
}

/// Fill status of a gap `[bottom, top]` from the bars after index `after`.
fn gap_status(
    bars: &[Bar],
    after: usize,
    bull: bool,
    top: f64,
    bottom: f64,
) -> (Status, Option<i64>) {
    let mut status = Status::Open;
    for later in bars.iter().skip(after + 1) {
        let (fill, part) = if bull {
            (later.low <= bottom, later.low < top)
        } else {
            (later.high >= top, later.high > bottom)
        };
        if fill {
            return (Status::Filled, Some(later.time));
        }
        if part {
            status = Status::Partial;
        }
    }
    (status, None)
}

/// Fair value gaps over candles `a = i-2`, `b = i-1`, `c = i`.
///
/// Bullish when `c.low > a.high`, zone `[a.high, c.low]`; bearish when `c.high < a.low`,
/// zone `[c.high, a.low]`. Edges are candle prices, emitted exactly. Skipped when the size is
/// below `max(min_ticks × step at the bottom edge, fvg_min_atr_frac × ATR at c)` (just the
/// step floor when that ATR is undefined), with a float tolerance of 1e-6 step so a gap of
/// exactly the minimum is kept. `formed_at`/id time = open time of `b`; `confirmed_at` =
/// close of `c` (the next bar's open when present, else `c.time + bar_ms`).
///
/// Status of a gap from the bars after its `c`: a bullish gap is `filled` once a low is
/// <= bottom (`filled_at` = that bar's open time, the first such bar), `partial` if some low
/// is < top but none reached bottom, else `open`; bearish symmetric with highs (>= top
/// fills, > bottom partial).
///
/// Merging: each raw gap's status is computed first from the bars after its own `c`. Filled
/// gaps are never merged (each stays its own `filled` candidate), so a later gap can never
/// revive a filled region. Overlapping (or edge-touching) `open`/`partial` gaps of the same
/// direction merge into their union: sorted by (bottom, top, c), chained while the next
/// bottom is <= the running top; `touches` = member count, `formed_at`/id = earliest member,
/// confirmation = latest member. The merged status is recomputed over the union from the bars
/// after the EARLIEST member's `c`, so any trade into any part of the union counts.
pub fn fvgs(
    bars: &[Bar],
    atr: &[Option<f64>],
    bar_ms: i64,
    rule: Option<PriceRule>,
    params: &Params,
) -> Vec<Candidate> {
    let Some(close) = bars.last().map(|b| reference_or(params.reference, b.close)) else {
        return Vec::new();
    };
    let atr_last = atr.last().copied().flatten();
    let mut raw: Vec<Gap> = Vec::new();
    for i in 2..bars.len() {
        let (a, b, c) = (&bars[i - 2], &bars[i - 1], &bars[i]);
        let (bull, bottom, top) = if c.low > a.high {
            (true, a.high, c.low)
        } else if c.high < a.low {
            (false, c.high, a.low)
        } else {
            continue;
        };
        let st = step(rule, bottom);
        let floor_size = params.min_ticks as f64 * st;
        let min = match atr.get(i).copied().flatten() {
            Some(v) => floor_size.max(params.fvg_min_atr_frac * v),
            None => floor_size,
        };
        if top - bottom < min - st * 1e-6 {
            continue;
        }
        let (status, filled_at) = gap_status(bars, i, bull, top, bottom);
        raw.push(Gap {
            bull,
            top,
            bottom,
            formed_at: b.time,
            first_c: i,
            last_c: i,
            touches: 1,
            status,
            filled_at,
        });
    }
    let mut gaps: Vec<Gap> = Vec::new();
    for bull in [true, false] {
        let mut side: Vec<Gap> = Vec::new();
        for g in raw.iter().filter(|g| g.bull == bull) {
            let copy = *g;
            if g.status == Status::Filled {
                gaps.push(copy);
            } else {
                side.push(copy);
            }
        }
        side.sort_by(|x, y| {
            x.bottom
                .total_cmp(&y.bottom)
                .then(x.top.total_cmp(&y.top))
                .then(x.first_c.cmp(&y.first_c))
        });
        let mut merged: Vec<Gap> = Vec::new();
        for g in side {
            match merged.last_mut() {
                Some(m) if g.bottom <= m.top => {
                    m.top = m.top.max(g.top);
                    m.formed_at = m.formed_at.min(g.formed_at);
                    m.first_c = m.first_c.min(g.first_c);
                    m.last_c = m.last_c.max(g.last_c);
                    m.touches += 1;
                }
                _ => merged.push(g),
            }
        }
        for mut g in merged {
            if g.touches > 1 {
                (g.status, g.filled_at) = gap_status(bars, g.first_c, g.bull, g.top, g.bottom);
            }
            gaps.push(g);
        }
    }
    let mut out: Vec<Candidate> = gaps
        .into_iter()
        .map(|g| Candidate {
            id: format!(
                "fvg-{}-{}",
                if g.bull { "bull" } else { "bear" },
                g.formed_at
            ),
            rule: if g.bull {
                Rule::FvgBullish
            } else {
                Rule::FvgBearish
            },
            kind: Kind::Zone,
            price: None,
            top: g.top,
            bottom: g.bottom,
            formed_at: g.formed_at,
            confirmed_at: close_time(bars, g.last_c, bar_ms),
            role: role_of(g.top, g.bottom, close),
            status: g.status,
            crossings: 0,
            last_crossed_at: None,
            filled_at: g.filled_at,
            touches: g.touches,
            flipped: false,
            distance_atr: distance_atr(g.top, g.bottom, close, atr_last),
            series: params.series.clone(),
        })
        .collect();
    sort_candidates(&mut out, close);
    out
}

/// Deterministic order: role (resistance, at price, support), then price distance from
/// `close` (the reference price) to the nearest edge ascending, then id.
pub fn sort_candidates(c: &mut [Candidate], close: f64) {
    c.sort_by(|a, b| {
        a.role
            .cmp(&b.role)
            .then_with(|| {
                distance(a.top, a.bottom, close).total_cmp(&distance(b.top, b.bottom, close))
            })
            .then_with(|| a.id.cmp(&b.id))
    });
}

/// Compute every candidate for one series of CONFIRMED bars (oldest first; strip the
/// forming candle before calling). See the module docs for the contract.
pub fn analyze(bars: &[Bar], bar_ms: i64, rule: Option<PriceRule>, params: &Params) -> Analysis {
    if bars.is_empty() || !bars.iter().all(finite) || !rule_usable(rule) {
        return Analysis::default();
    }
    let atr_v = atr(bars, params.atr_len);
    let atr_last = atr_v.last().copied().flatten();
    let series = params.series.as_deref();
    let piv = pivots(bars, params.pivot_left, params.pivot_right, bar_ms);
    let zones = merge_zones(&pivot_zones(&piv, &atr_v, rule, params), rule);
    Analysis {
        last_close: bars.last().map(|b| b.close),
        atr: atr_last,
        zones: zone_candidates(bars, &zones, atr_last, series, params.reference),
        prior: prior(bars, bar_ms, atr_last, series, params.reference),
        fvgs: fvgs(bars, &atr_v, bar_ms, rule, params),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = 86_400_000;
    const T0: i64 = 1_700_000_000_000;
    const TICK_01: PriceRule = PriceRule::Tick { tick: 0.01 };
    const TICK_05: PriceRule = PriceRule::Tick { tick: 0.5 };
    const HL: PriceRule = PriceRule::SignificantFigures {
        figures: 5,
        max_decimals: 6,
    };

    fn bar(i: usize, o: f64, h: f64, l: f64, c: f64) -> Bar {
        Bar {
            time: T0 + i as i64 * DAY,
            open: o,
            high: h,
            low: l,
            close: c,
            volume: 1.0,
        }
    }

    /// Bars from (high, low, close); open = previous close (or close for the first).
    fn hlc(rows: &[(f64, f64, f64)]) -> Vec<Bar> {
        rows.iter()
            .enumerate()
            .map(|(i, &(h, l, c))| {
                let o = if i == 0 { c } else { rows[i - 1].2 };
                bar(i, o, h, l, c)
            })
            .collect()
    }

    fn t(i: usize) -> i64 {
        T0 + i as i64 * DAY
    }

    fn params(l: usize, r: usize, atr_len: usize) -> Params {
        Params {
            pivot_left: l,
            pivot_right: r,
            atr_len,
            ..Params::default()
        }
    }

    #[test]
    fn true_range_and_wilder_atr_by_hand() {
        let bars = hlc(&[
            (10.0, 8.0, 9.0),   // TR 2
            (11.0, 9.5, 10.5),  // max(1.5, 2, 0.5) = 2
            (10.5, 9.0, 9.5),   // max(1.5, 0, 1.5) = 1.5
            (13.0, 10.0, 12.0), // max(3, 3.5, 0.5) = 3.5
            (12.5, 12.0, 12.0), // max(0.5, 0.5, 0) = 0.5
        ]);
        assert_eq!(true_range(&bars), vec![2.0, 2.0, 1.5, 3.5, 0.5]);
        let a = atr(&bars, 3);
        // Seed at index 2 = (2 + 2 + 1.5) / 3; then (prev*2 + tr)/3.
        let seed = 5.5 / 3.0;
        let a3 = (seed * 2.0 + 3.5) / 3.0;
        let a4 = (a3 * 2.0 + 0.5) / 3.0;
        assert_eq!(a, vec![None, None, Some(seed), Some(a3), Some(a4)]);
        // Exact fractions: 11/6, 43/18, 95/54.
        assert!((seed - 11.0 / 6.0).abs() < 1e-15);
        assert!((a3 - 43.0 / 18.0).abs() < 1e-15);
        assert!((a4 - 95.0 / 54.0).abs() < 1e-15);
        assert_eq!(atr(&bars, 6), vec![None; 5]);
        assert_eq!(atr(&bars, 0), vec![None; 5]);
        assert!(atr(&[], 14).is_empty());
    }

    #[test]
    fn pivots_strict_left_non_strict_right_and_flat_tops() {
        // Flat top at 1..=2: only the first bar is the pivot high.
        let bars = hlc(&[
            (1.0, 0.5, 0.8),
            (3.0, 2.0, 2.5),
            (3.0, 2.0, 2.5),
            (1.0, 0.5, 0.8),
            (2.0, 0.9, 1.5),
        ]);
        let p = pivots(&bars, 1, 1, DAY);
        let highs: Vec<usize> = p.iter().filter(|p| p.high).map(|p| p.index).collect();
        assert_eq!(highs, vec![1]);
        // Lows: index 3 (0.5 < 2.0 left, <= 0.9 right). Flat bottom 1..=2 at 2.0 is not a low
        // (left of 1 is lower).
        let lows: Vec<usize> = p.iter().filter(|p| !p.high).map(|p| p.index).collect();
        assert_eq!(lows, vec![3]);
        // Equal on the LEFT kills the pivot: highs 2, 3, 3, 1 with L=2.
        let bars = hlc(&[
            (2.0, 1.0, 1.5),
            (3.0, 1.0, 1.5),
            (3.0, 1.0, 1.5),
            (1.0, 0.0, 0.5),
        ]);
        assert!(pivots(&bars, 2, 1, DAY).iter().all(|p| !p.high));
        // Confirmation: close of bar i + R.
        let bars = hlc(&[
            (1.0, 0.0, 0.5),
            (2.0, 1.0, 1.5),
            (5.0, 2.0, 3.0),
            (4.0, 2.5, 3.0),
            (3.0, 2.2, 2.5),
            (2.0, 1.0, 1.5),
        ]);
        let p: Vec<Pivot> = pivots(&bars, 2, 2, DAY)
            .into_iter()
            .filter(|p| p.high)
            .collect();
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].index, 2);
        assert_eq!(p[0].price, 5.0);
        assert_eq!(p[0].confirmed_index, 4);
        assert_eq!(p[0].confirmed_at, t(4) + DAY);
        assert!(pivots(&bars[..4], 2, 2, DAY).is_empty());
    }

    fn one_pivot(price: f64, atr_at: Option<f64>) -> (Vec<Pivot>, Vec<Option<f64>>) {
        let p = Pivot {
            high: true,
            index: 0,
            price,
            time: t(0),
            confirmed_index: 1,
            confirmed_at: t(1) + DAY,
        };
        (vec![p], vec![None, atr_at])
    }

    #[test]
    fn zone_snapping_tick_rules() {
        let pr = Params::default();
        // 0.01 tick, ATR 1.234: h = max(0.02, 0.1234) = 0.1234 -> [100.1066, 100.3534]
        // snapped outward to [100.10, 100.36]; the pivot price is untouched.
        let (p, a) = one_pivot(100.23, Some(1.234));
        let z = pivot_zones(&p, &a, Some(TICK_01), &pr)[0];
        assert_eq!((z.bottom, z.top, z.price), (100.10, 100.36, 100.23));
        // No ATR: h = 2 ticks exactly; edges already on the grid, kept exact.
        let (p, a) = one_pivot(100.01, None);
        let z = pivot_zones(&p, &a, Some(TICK_01), &pr)[0];
        assert_eq!((z.bottom, z.top), (99.99, 100.03));
        // 0.5 tick, ATR 13: h = max(1.0, 1.3) = 1.3 -> [98.7, 101.3] -> [98.5, 101.5].
        let (p, a) = one_pivot(100.0, Some(13.0));
        let z = pivot_zones(&p, &a, Some(TICK_05), &pr)[0];
        assert_eq!((z.bottom, z.top), (98.5, 101.5));
        assert!(TICK_05.is_valid(z.bottom) && TICK_05.is_valid(z.top));
    }

    #[test]
    fn zone_snapping_significant_figures() {
        let pr = Params::default();
        // 5 sig figs at 47673: step 1. ATR 1234.5 -> h = 123.45 -> [47549.55, 47796.45]
        // -> [47549, 47797].
        let (p, a) = one_pivot(47673.0, Some(1234.5));
        let z = pivot_zones(&p, &a, Some(HL), &pr)[0];
        assert_eq!((z.bottom, z.top, z.price), (47549.0, 47797.0, 47673.0));
        // Across a decade: 9999.8 (step 0.1), no ATR: h = 0.2 -> [9999.6, 10000.0].
        let (p, a) = one_pivot(9999.8, None);
        let z = pivot_zones(&p, &a, Some(HL), &pr)[0];
        assert_eq!((z.bottom, z.top), (9999.6, 10000.0));
        // Small price: 1.2345 step 0.0001, ATR 0.0333 -> h 0.00333 -> [1.23117, 1.23783]
        // -> [1.2311, 1.2379].
        let (p, a) = one_pivot(1.2345, Some(0.0333));
        let z = pivot_zones(&p, &a, Some(HL), &pr)[0];
        assert_eq!((z.bottom, z.top), (1.2311, 1.2379));
        assert!(HL.is_valid(z.bottom) && HL.is_valid(z.top));
        assert!(z.bottom <= 1.2345 - z.half && z.top >= 1.2345 + z.half);
    }

    fn zone(high: bool, price: f64, half: f64, i: usize) -> Zone {
        Zone {
            high,
            price,
            half,
            top: price + half,
            bottom: price - half,
            formed_at: t(i),
            confirmed_at: t(i + 2) + DAY,
            confirmed_index: i + 2,
            touches: 1,
        }
    }

    #[test]
    fn merge_median_coverage_and_sides() {
        let zs = [
            zone(true, 100.0, 1.0, 5),
            zone(true, 101.0, 1.0, 1),  // 1.0 from median 100: joins
            zone(true, 102.5, 0.5, 9),  // 2.0 from median 100.5: joins (<= 2h)
            zone(true, 110.0, 1.0, 3),  // separate
            zone(false, 101.0, 1.0, 7), // other side never merges with highs
        ];
        let m = merge_zones(&zs, Some(TICK_05));
        assert_eq!(m.len(), 3);
        let a = m[0];
        assert!(a.high);
        assert_eq!(a.price, 101.0); // median of 100, 101, 102.5
        assert_eq!(a.half, 1.0);
        // median ± h = [100, 102], widened to cover members [99, 101] and [102, 103].
        assert_eq!((a.bottom, a.top), (99.0, 103.0));
        assert_eq!(a.touches, 3);
        assert_eq!(a.formed_at, t(1));
        assert_eq!(a.confirmed_index, 11);
        assert_eq!(a.confirmed_at, t(11) + DAY);
        assert_eq!(m[1].price, 110.0);
        assert_eq!(m[1].touches, 1);
        assert!(!m[2].high);
    }

    #[test]
    fn merge_measures_from_the_median_so_clusters_cannot_drift() {
        // Neighbours 1.5 apart with h = 1: pure chaining would swallow all five.
        let zs: Vec<Zone> = [100.0, 101.5, 103.0, 104.5, 106.0]
            .iter()
            .enumerate()
            .map(|(i, &p)| zone(false, p, 1.0, i))
            .collect();
        let m = merge_zones(&zs, Some(TICK_05));
        let got: Vec<(f64, u32, f64, f64)> = m
            .iter()
            .map(|z| (z.price, z.touches, z.bottom, z.top))
            .collect();
        // [100, 101.5]: median 100.75 -> 101.0 on the 0.5 grid; [100, 102] widened to the
        // members' [99, 102.5]. 103 is 2.25 from 100.75 > 2: a new cluster.
        assert_eq!(
            got,
            vec![
                (101.0, 2, 99.0, 102.5),
                (104.0, 2, 102.0, 105.5), // 103.75 -> 104.0, members [102, 105.5]
                (106.0, 1, 105.0, 107.0),
            ]
        );
        // Every member's own zone is covered by some merged zone.
        for member in &zs {
            assert!(m
                .iter()
                .any(|z| z.bottom <= member.bottom && z.top >= member.top));
        }
    }

    #[test]
    fn zone_bottoms_never_reach_zero() {
        let pr = Params::default();
        // Crashed micro-cap on a 0.0001 tick: h = 0.1 × 0.01 = 0.001 > price.
        let (p, a) = one_pivot(0.0002, Some(0.01));
        let z = pivot_zones(&p, &a, Some(PriceRule::Tick { tick: 0.0001 }), &pr)[0];
        assert_eq!((z.bottom, z.top), (0.0001, 0.0012));
        // Hyperliquid 5 sig figs / 6 decimals at 0.000123: step 1e-6.
        let (p, a) = one_pivot(0.000123, Some(0.01));
        let z = pivot_zones(&p, &a, Some(HL), &pr)[0];
        assert_eq!(z.bottom, 0.000001);
        assert!(HL.is_valid(z.bottom) && HL.is_valid(z.top));
        // Merged zones keep a positive bottom too.
        let mut b = z;
        b.price = 0.000124;
        b.formed_at += DAY;
        let m = merge_zones(&[z, b], Some(HL));
        assert_eq!(m.len(), 1);
        assert!(m[0].bottom > 0.0 && HL.is_valid(m[0].bottom));
    }

    /// Pivot high at index 2 (high 110, L=R=2), confirmed at bar 4; later bars set up.
    fn resistance_series(later: &[(f64, f64, f64)]) -> Vec<Bar> {
        let mut rows = vec![
            (100.0, 95.0, 98.0),
            (105.0, 97.0, 103.0),
            (110.0, 100.0, 104.0),
            (106.0, 99.0, 100.0),
            (104.0, 96.0, 97.0),
        ];
        rows.extend_from_slice(later);
        hlc(&rows)
    }

    fn analyze_tick(bars: &[Bar]) -> Analysis {
        // ATR length larger than the series keeps h at 2 ticks: zone [109.98, 110.02].
        analyze(bars, DAY, Some(TICK_01), &params(2, 2, 50))
    }

    #[test]
    fn wick_above_resistance_does_not_cross() {
        let a = analyze_tick(&resistance_series(&[
            (112.0, 101.0, 108.0),
            (107.0, 95.0, 96.0),
        ]));
        let z = a.zones.iter().find(|z| z.rule == Rule::PivotHigh).unwrap();
        assert_eq!(z.id, format!("ph-{}", t(2)));
        assert_eq!((z.bottom, z.top, z.price), (109.98, 110.02, Some(110.0)));
        assert_eq!(z.role, Role::Resistance);
        assert_eq!(z.status, Status::Intact);
        assert_eq!((z.crossings, z.last_crossed_at), (0, None));
        assert!(!z.flipped);
        assert_eq!(z.confirmed_at, t(4) + DAY);
        assert_eq!(a.atr, None);
        assert_eq!(z.distance_atr, None);
    }

    fn ph(a: &Analysis) -> &Candidate {
        a.zones
            .iter()
            .find(|z| z.id == format!("ph-{}", t(2)))
            .unwrap()
    }

    #[test]
    fn close_above_then_back_below_is_two_crossings() {
        // Zone [109.98, 110.02]. Closes 111 (bar 5: up, crossing 1), 112 (still above),
        // 110.0 (inside: no change), 101 (bar 8: back below, crossing 2).
        let a = analyze_tick(&resistance_series(&[
            (111.5, 104.0, 111.0),
            (113.0, 108.0, 112.0),
            (112.0, 109.0, 110.0),
            (110.5, 100.0, 101.0),
        ]));
        let z = ph(&a);
        assert_eq!(z.role, Role::Resistance);
        assert_eq!(z.status, Status::Crossed);
        assert_eq!((z.crossings, z.last_crossed_at), (2, Some(t(8))));
        assert!(!z.flipped);
    }

    #[test]
    fn pivot_high_closed_above_is_flipped_support() {
        // One close above, then closes inside the zone and a wick below: still one crossing.
        let a = analyze_tick(&resistance_series(&[
            (115.0, 104.0, 114.0),
            (116.0, 109.0, 110.01),
            (116.0, 108.0, 110.02),
            (116.0, 110.5, 115.0),
        ]));
        let z = ph(&a);
        assert_eq!(z.role, Role::Support);
        assert!(z.flipped);
        assert_eq!(z.status, Status::Crossed);
        assert_eq!((z.crossings, z.last_crossed_at), (1, Some(t(5))));
    }

    fn pivot_low_series(later: &[(f64, f64, f64)]) -> Vec<Bar> {
        let mut rows = vec![
            (105.0, 100.0, 103.0),
            (104.0, 98.0, 99.0),
            (103.0, 95.0, 101.0), // pivot low 95 (L=R=2), zone [94.98, 95.02]
            (104.0, 97.0, 102.0),
            (106.0, 99.0, 104.0), // confirmation bar
        ];
        rows.extend_from_slice(later);
        hlc(&rows)
    }

    fn pl(a: &Analysis) -> &Candidate {
        a.zones
            .iter()
            .find(|z| z.id == format!("pl-{}", t(2)))
            .unwrap()
    }

    #[test]
    fn pivot_low_closed_below_is_flipped_resistance() {
        let a = analyze_tick(&pivot_low_series(&[
            (100.0, 92.0, 93.0), // bar 5 closes below 94.98: crossing 1
            (96.0, 90.0, 91.0),
        ]));
        let z = pl(&a);
        assert_eq!((z.bottom, z.top), (94.98, 95.02));
        assert_eq!(z.role, Role::Resistance);
        assert_eq!(z.status, Status::Crossed);
        assert_eq!((z.crossings, z.last_crossed_at), (1, Some(t(5))));
        assert!(z.flipped);
    }

    #[test]
    fn pivot_low_down_then_back_up_is_not_flipped() {
        let a = analyze_tick(&pivot_low_series(&[
            (100.0, 92.0, 93.0), // bar 5 below: crossing 1
            (96.0, 93.0, 95.0),  // inside: no change
            (99.0, 94.0, 98.0),  // bar 7 above: crossing 2
        ]));
        let z = pl(&a);
        assert_eq!(z.role, Role::Support);
        assert_eq!(z.status, Status::Crossed);
        assert_eq!((z.crossings, z.last_crossed_at), (2, Some(t(7))));
        assert!(!z.flipped);
        // A wick below with closes staying above never crosses.
        let a = analyze_tick(&pivot_low_series(&[
            (100.0, 90.0, 99.0),
            (101.0, 94.0, 100.0),
        ]));
        let z = pl(&a);
        assert_eq!(
            (z.status, z.crossings, z.flipped),
            (Status::Intact, 0, false)
        );
    }

    #[test]
    fn prior_high_and_low() {
        let bars = hlc(&[(10.0, 9.0, 9.5), (12.25, 9.75, 11.0)]);
        let a = analyze(
            &bars,
            DAY,
            Some(TICK_01),
            &Params {
                series: Some("prior day".into()),
                ..Params::default()
            },
        );
        assert_eq!(a.last_close, Some(11.0));
        assert_eq!(a.prior.len(), 2);
        let h = &a.prior[0];
        assert_eq!(h.id, format!("prior-high-{}", t(1)));
        assert_eq!(h.rule, Rule::PriorHigh);
        assert_eq!(h.kind, Kind::Level);
        assert_eq!((h.price, h.top, h.bottom), (Some(12.25), 12.25, 12.25));
        assert_eq!(h.role, Role::Resistance);
        assert_eq!(h.status, Status::Intact);
        assert_eq!(
            (h.crossings, h.last_crossed_at, h.flipped),
            (0, None, false)
        );
        assert_eq!(a.prior[1].crossings, 0);
        assert_eq!(h.confirmed_at, t(1) + DAY);
        assert_eq!(h.series.as_deref(), Some("prior day"));
        let l = &a.prior[1];
        assert_eq!(
            (l.rule, l.price, l.role),
            (Rule::PriorLow, Some(9.75), Role::Support)
        );
        // Close on the high: at price.
        let bars = hlc(&[(12.0, 11.0, 12.0)]);
        let a = analyze(&bars, DAY, None, &Params::default());
        assert_eq!(a.prior[0].role, Role::AtPrice);
        assert_eq!(a.prior[0].rule, Rule::PriorHigh);
    }

    #[test]
    fn fair_value_gaps_detection_filter_and_status() {
        let pr = params(2, 2, 50); // no ATR: min size = 2 ticks of 0.01
        let bars = hlc(&[
            (100.0, 99.0, 99.5),    // 0 a
            (102.0, 99.8, 101.8),   // 1 b
            (103.0, 100.5, 102.5),  // 2 c: low 100.5 > a.high 100 -> bull [100, 100.5]
            (103.5, 100.51, 103.0), // 3: c for a=1: low 100.51 > 102? no. partial (low < 100.5? no)
            (104.0, 103.01, 103.5), // 4: a=2 high 103, low 103.01 -> 0.01 gap: below 2 ticks
            (103.6, 100.3, 101.0),  // 5: low 100.3 < 100.5 -> partial for gap 1
        ]);
        let atr_v = atr(&bars, pr.atr_len);
        let g = fvgs(&bars, &atr_v, DAY, Some(TICK_01), &pr);
        assert_eq!(g.len(), 1);
        let f = &g[0];
        assert_eq!(f.id, format!("fvg-bull-{}", t(1)));
        assert_eq!((f.bottom, f.top, f.price), (100.0, 100.5, None));
        assert_eq!(f.status, Status::Partial);
        assert_eq!(f.filled_at, None);
        assert_eq!(f.confirmed_at, t(2) + DAY);
        assert_eq!(f.role, Role::Support);
        // Exactly 2 ticks is kept despite float subtraction (103.02 - 103.0).
        let mut b2 = bars.clone();
        b2[4].low = 103.02;
        b2[5].low = 100.0; // fills the first gap
        let g = fvgs(&b2, &atr(&b2, 50), DAY, Some(TICK_01), &pr);
        let first = g
            .iter()
            .find(|f| f.id == format!("fvg-bull-{}", t(1)))
            .unwrap();
        assert_eq!(
            (first.status, first.filled_at),
            (Status::Filled, Some(t(5)))
        );
        let second = g
            .iter()
            .find(|f| f.id == format!("fvg-bull-{}", t(3)))
            .unwrap();
        assert_eq!((second.bottom, second.top), (103.0, 103.02));
        assert_eq!(second.status, Status::Filled);
        // ATR filter: with ATR available, 0.1 * ATR above the gap size drops it.
        let big = Params {
            fvg_min_atr_frac: 10.0,
            ..params(2, 2, 2)
        };
        assert!(fvgs(&bars, &atr(&bars, 2), DAY, Some(TICK_01), &big).is_empty());
    }

    #[test]
    fn bearish_gaps_and_merging() {
        let bars = hlc(&[
            (110.0, 108.0, 108.5), // 0
            (108.5, 104.0, 104.5), // 1
            (106.0, 103.0, 103.5), // 2: high 106 < 108 -> bear [106, 108]
            (104.0, 100.0, 100.5), // 3: high 104 < a(1).low 104? no (not <)
            (103.5, 99.0, 99.5),   // 4: high 103.5 < a(2).low 103? no
            (101.0, 98.0, 100.0),  // 5: high 101 < a(3).low 100? no
        ]);
        let pr = params(2, 2, 50);
        let g = fvgs(&bars, &atr(&bars, 50), DAY, Some(TICK_05), &pr);
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].rule, Rule::FvgBearish);
        assert_eq!((g[0].bottom, g[0].top), (106.0, 108.0));
        assert_eq!(g[0].status, Status::Open);
        assert_eq!(g[0].role, Role::Resistance);
        // Overlap: gaps [100, 101] (c=2) and [100.5, 102] (c=3 with a=1 high 100.5).
        let ov = [
            bar(0, 99.5, 100.0, 99.0, 99.5),
            bar(1, 99.5, 100.5, 99.5, 100.4),
            bar(2, 100.4, 104.0, 101.0, 103.5), // bull [100, 101]
            bar(3, 103.5, 105.0, 102.0, 104.0), // bull [100.5, 102]
            bar(4, 104.0, 106.0, 103.0, 105.0), // a=2 high 104 vs 103: none
        ];
        let g = fvgs(&ov, &atr(&ov, 50), DAY, Some(TICK_05), &pr);
        assert_eq!(g.len(), 1);
        assert_eq!((g[0].bottom, g[0].top, g[0].touches), (100.0, 102.0, 2));
        assert_eq!(g[0].id, format!("fvg-bull-{}", t(1)));
        assert_eq!(g[0].confirmed_at, t(3) + DAY);
        assert_eq!(g[0].status, Status::Open);
    }

    #[test]
    fn empty_short_and_nan_input() {
        let pr = Params::default();
        assert_eq!(analyze(&[], DAY, Some(TICK_01), &pr), Analysis::default());
        let one = hlc(&[(10.0, 9.0, 9.5)]);
        let a = analyze(&one, DAY, Some(TICK_01), &pr);
        assert!(a.zones.is_empty() && a.fvgs.is_empty());
        assert_eq!(a.prior.len(), 2);
        assert_eq!(a.atr, None);
        let mut nan = resistance_series(&[]);
        nan[3].high = f64::NAN;
        assert_eq!(analyze(&nan, DAY, Some(TICK_01), &pr), Analysis::default());
        assert_eq!(
            analyze(&one, DAY, Some(PriceRule::Tick { tick: 0.0 }), &pr),
            Analysis::default()
        );
        // Component functions tolerate NaN without panicking.
        let _ = pivots(&nan, 1, 1, DAY);
        let _ = fvgs(&nan, &atr(&nan, 3), DAY, Some(TICK_01), &pr);
        assert!(atr(&nan, 3).iter().skip(3).all(Option::is_none));
    }

    /// A deterministic pseudo-random walk on a 0.5 grid.
    fn walk(n: usize) -> Vec<Bar> {
        let mut s: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut price = 1000.0;
        (0..n)
            .map(|i| {
                s ^= s << 13;
                s ^= s >> 7;
                s ^= s << 17;
                let o = price;
                let c = o + ((s % 41) as f64 - 20.0) * 0.5;
                let h = o.max(c) + ((s >> 8) % 9) as f64 * 0.5;
                let l = o.min(c) - ((s >> 16) % 9) as f64 * 0.5;
                price = c;
                bar(i, o, h, l, c)
            })
            .collect()
    }

    #[test]
    fn deterministic_sorted_and_on_grid() {
        let bars = walk(300);
        let pr = params(3, 3, 14);
        for rule in [TICK_05, HL] {
            let a = analyze(&bars, DAY, Some(rule), &pr);
            let b = analyze(&bars, DAY, Some(rule), &pr);
            assert_eq!(a, b);
            assert_eq!(
                serde_json::to_string(&a).unwrap(),
                serde_json::to_string(&b).unwrap()
            );
            assert!(!a.zones.is_empty() && !a.fvgs.is_empty());
            let c = a.last_close.unwrap();
            for list in [&a.zones, &a.prior, &a.fvgs] {
                for x in list.iter() {
                    assert!(rule.is_valid(x.top) && rule.is_valid(x.bottom), "{x:?}");
                    assert!(x.bottom <= x.top);
                    if let Some(p) = x.price {
                        assert!(rule.is_valid(p) && x.bottom <= p && p <= x.top);
                    }
                }
                for w in list.windows(2) {
                    let ka = (w[0].role, distance(w[0].top, w[0].bottom, c));
                    let kb = (w[1].role, distance(w[1].top, w[1].bottom, c));
                    assert!(ka.0 < kb.0 || (ka.0 == kb.0 && ka.1 <= kb.1));
                }
            }
            // Unmerged pivot zones keep the exact candle price.
            for z in a.zones.iter().filter(|z| z.touches == 1) {
                let i = ((z.formed_at - T0) / DAY) as usize;
                let src = if z.rule == Rule::PivotHigh {
                    bars[i].high
                } else {
                    bars[i].low
                };
                assert_eq!(z.price.unwrap().to_bits(), src.to_bits());
            }
        }
    }

    #[test]
    fn reference_price_drives_role_distance_and_order() {
        let bars = resistance_series(&[]);
        let base = params(2, 2, 2);
        let own = analyze(&bars, DAY, Some(TICK_01), &base);
        let z = own
            .zones
            .iter()
            .find(|z| z.id == format!("ph-{}", t(2)))
            .unwrap();
        assert_eq!(z.role, Role::Resistance);
        let live = analyze(
            &bars,
            DAY,
            Some(TICK_01),
            &Params {
                reference: Some(111.0),
                ..base.clone()
            },
        );
        assert_eq!(live.last_close, Some(97.0)); // still the series' own close
        let z = live
            .zones
            .iter()
            .find(|z| z.id == format!("ph-{}", t(2)))
            .unwrap();
        assert_eq!(z.role, Role::Support);
        let atr_last = live.atr.unwrap();
        assert_eq!(z.distance_atr, Some((111.0 - z.top) / atr_last));
        assert!(live.prior.iter().all(|p| p.role == Role::Support));
        assert!(live
            .zones
            .iter()
            .all(|z| z.role != Role::Resistance || z.bottom > 111.0));
        // A non-finite reference falls back to the last close.
        let nan = analyze(
            &bars,
            DAY,
            Some(TICK_01),
            &Params {
                reference: Some(f64::NAN),
                ..base
            },
        );
        assert_eq!(nan, own);
    }

    #[test]
    fn filled_gap_is_not_revived_by_a_later_overlapping_gap() {
        let bars = [
            bar(0, 99.5, 100.0, 99.0, 99.5),
            bar(1, 99.5, 103.0, 99.5, 102.5),
            bar(2, 102.5, 104.0, 101.0, 103.5), // bull [100, 101]
            bar(3, 100.4, 100.5, 99.5, 100.4),  // low 99.5 fills it
            bar(4, 100.4, 103.0, 100.4, 102.8),
            bar(5, 102.8, 104.0, 102.0, 103.5), // a=3 high 100.5 < 102: bull [100.5, 102]
            bar(6, 103.5, 104.5, 103.0, 104.0),
        ];
        let g = fvgs(
            &bars,
            &atr(&bars, 50),
            DAY,
            Some(TICK_05),
            &params(2, 2, 50),
        );
        assert_eq!(g.len(), 2);
        let old = g
            .iter()
            .find(|f| f.id == format!("fvg-bull-{}", t(1)))
            .unwrap();
        assert_eq!((old.bottom, old.top, old.touches), (100.0, 101.0, 1));
        assert_eq!((old.status, old.filled_at), (Status::Filled, Some(t(3))));
        let new = g
            .iter()
            .find(|f| f.id == format!("fvg-bull-{}", t(4)))
            .unwrap();
        assert_eq!((new.bottom, new.top, new.touches), (100.5, 102.0, 1));
        assert_eq!(new.status, Status::Open);
    }

    #[test]
    fn confirmation_uses_the_next_bar_open_for_calendar_bars() {
        // Month-like bars of uneven length; bar_ms (30 days) is only the fallback.
        let month = 30 * DAY;
        let opens = [0, 31, 59, 90, 120, 151, 181];
        let rows = [
            (100.0, 95.0, 98.0),
            (105.0, 97.0, 103.0),
            (110.0, 100.0, 104.0), // pivot high (L=R=2), confirmed by bar 4
            (106.0, 99.0, 100.0),
            (104.0, 96.0, 97.0),
            (103.0, 90.0, 91.0),
            (95.0, 85.0, 86.0),
        ];
        let bars: Vec<Bar> = rows
            .iter()
            .zip(opens)
            .map(|(&(h, l, c), d)| Bar {
                time: T0 + d * DAY,
                open: c,
                high: h,
                low: l,
                close: c,
                volume: 1.0,
            })
            .collect();
        let p = pivots(&bars, 2, 2, month);
        let ph = p.iter().find(|p| p.high).unwrap();
        assert_eq!(ph.confirmed_at, T0 + 151 * DAY); // open of bar 5, not 120 + 30 days
                                                     // Confirmed by the last bar: fall back to open + bar_ms.
        let p = pivots(&bars[..5], 2, 2, month);
        assert_eq!(
            p.iter().find(|p| p.high).unwrap().confirmed_at,
            T0 + 150 * DAY
        );
        // FVG: bear gap at c = 6 (high 95 < a(4).low 96) is confirmed at its open + bar_ms;
        // with one more bar it is that bar's open.
        let g = fvgs(&bars, &atr(&bars, 50), month, None, &params(2, 2, 50));
        let f = g.iter().find(|f| f.rule == Rule::FvgBearish).unwrap();
        assert_eq!(f.confirmed_at, T0 + 181 * DAY + month);
        let mut more = bars.clone();
        more.push(Bar {
            time: T0 + 212 * DAY,
            ..bars[6]
        });
        let g = fvgs(&more, &atr(&more, 50), month, None, &params(2, 2, 50));
        let f = g
            .iter()
            .find(|f| f.id == format!("fvg-bear-{}", T0 + 151 * DAY))
            .unwrap();
        assert_eq!(f.confirmed_at, T0 + 212 * DAY);
    }

    #[test]
    fn zone_width_uses_atr_at_confirmation_only() {
        // ATR(2) at the confirmation bar sets the width; violent later bars change the
        // last-bar ATR but not the zone (no look-ahead).
        let pr = params(2, 2, 2);
        let before = analyze(&resistance_series(&[]), DAY, Some(TICK_01), &pr);
        let after = analyze(
            &resistance_series(&[(105.0, 60.0, 70.0), (80.0, 50.0, 55.0)]),
            DAY,
            Some(TICK_01),
            &pr,
        );
        assert_ne!(before.atr, after.atr);
        let id = format!("ph-{}", t(2));
        let zb = before.zones.iter().find(|z| z.id == id).unwrap();
        let za = after.zones.iter().find(|z| z.id == id).unwrap();
        assert_eq!((zb.bottom, zb.top, zb.price), (za.bottom, za.top, za.price));
        // By hand: TR = 5, 8, 10, 7, 8; ATR(2) seed 6.5 at bar 1, then 8.25, 7.625, 7.8125
        // at the confirming bar 4 -> h = 0.78125 -> [109.21875, 110.78125] snapped outward.
        assert_eq!((zb.bottom, zb.top), (109.21, 110.79));
    }

    #[test]
    fn close_back_inside_after_a_crossing_is_at_price_and_flipped() {
        // Zone [109.98, 110.02]: close 111 crosses up (bar 5), then a close inside.
        let a = analyze_tick(&resistance_series(&[
            (111.5, 104.0, 111.0),
            (111.0, 109.0, 110.0),
        ]));
        let z = ph(&a);
        assert_eq!(z.role, Role::AtPrice);
        assert_eq!(z.status, Status::Crossed);
        assert_eq!((z.crossings, z.last_crossed_at), (1, Some(t(5))));
        assert!(z.flipped);
    }

    #[test]
    fn serde_shape_is_camel_case() {
        let bars = hlc(&[(10.0, 9.0, 9.5), (12.0, 9.5, 11.0)]);
        let a = analyze(&bars, DAY, Some(TICK_01), &Params::default());
        let j = serde_json::to_value(&a).unwrap();
        assert!(j.get("lastClose").is_some());
        let p = &j["prior"][0];
        assert_eq!(p["rule"], "prior_high");
        assert_eq!(p["kind"], "level");
        assert_eq!(p["role"], "resistance");
        assert!(p.get("distanceAtr").is_some() && p.get("confirmedAt").is_some());
    }
}
