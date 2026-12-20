//! OKX V5: spot, perpetual swaps and expiry futures.
//!
//! Sources (read 2026-12-07): okx.com/docs-v5/en — "GET / Candlesticks" (latest 1,440 rows,
//! 40 requests / 2 s per IP), "GET / Candlesticks history" (recent years, 20 / 2 s per IP),
//! "Get instruments" (20 / 2 s per IP + instType), WebSocket "Connect" (3 connections / s
//! per IP, 480 subscribe/unsubscribe ops per hour per connection, `ping` within 30 s),
//! "WS / Candlesticks channel" (on `/ws/v5/business`), and the changelog (port 8443 retired
//! 2026-10-31; production REST host `openapi.okx.com`). Measured: `after` is exclusive.
//!
//! Volume: SPOT `vol` is base currency. For SWAP/FUTURES `vol` counts CONTRACTS and
//! `volCcy` is base currency, which is what we report. Daily and longer bars use the `utc`
//! variants (UTC-midnight opens); the plain ones open on Hong Kong time.

use crate::error::{MarketError, Result};
use crate::http::{int, num, Http};
use crate::model::{Bar, Instrument, MarketKind, VenueId};
use crate::precision::PriceRule;
use crate::ratelimit::{Gate, Window};
use crate::timeframe::Timeframe;
use crate::venues::{fmt_date, now_ms, Page};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub const REST: &str = "https://openapi.okx.com";
pub const WS_BUSINESS: &str = "wss://ws.okx.com/ws/v5/business";
/// `/market/candles` only reaches this many rows back.
const RECENT_ROWS: i64 = 1_440;
const PAGE: u32 = 300;

pub struct Okx {
    pub candles_gate: Arc<Gate>,
    pub history_gate: Arc<Gate>,
    pub instruments_gate: Arc<Gate>,
}

impl Okx {
    pub fn new() -> Okx {
        Okx {
            candles_gate: Gate::new("OKX candles", &[Window::new(16, 2_000)], 3),
            history_gate: Gate::new("OKX history", &[Window::new(8, 2_000)], 3),
            instruments_gate: Gate::new("OKX instruments", &[Window::new(6, 2_000)], 2),
        }
    }

    async fn get(
        &self,
        http: &Http,
        gate: &Gate,
        url: String,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let resp = http.send(gate, 1, cancel, |c| c.get(&url)).await?;
        let body: Option<Value> = resp.json().ok();
        let code = body
            .as_ref()
            .and_then(|b| b.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if resp.status == 429 || code == "50011" {
            let d = Duration::from_secs(2);
            gate.note_rate_limited(d);
            return Err(MarketError::RateLimited {
                exchange: "OKX".into(),
                retry_after_ms: 2_000,
            });
        }
        let Some(body) = body else {
            return Err(MarketError::Http {
                status: resp.status,
                message: resp.text_snippet(),
            });
        };
        if code != "0" {
            let msg = body
                .get("msg")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            return Err(MarketError::Exchange {
                exchange: "OKX".into(),
                code: code.to_string(),
                message: msg,
            });
        }
        Ok(body.get("data").cloned().unwrap_or(Value::Array(vec![])))
    }

    pub async fn instruments(
        &self,
        http: &Http,
        venue: VenueId,
        cancel: &CancellationToken,
    ) -> Result<Vec<Instrument>> {
        let inst_type = match venue {
            VenueId::OkxSpot => "SPOT",
            VenueId::OkxSwap => "SWAP",
            _ => "FUTURES",
        };
        let data = self
            .get(
                http,
                &self.instruments_gate,
                format!("{REST}/api/v5/public/instruments?instType={inst_type}"),
                cancel,
            )
            .await?;
        let mut out = Vec::new();
        for s in data.as_array().into_iter().flatten() {
            let str_of = |k: &str| s.get(k).and_then(Value::as_str).unwrap_or("").to_string();
            if str_of("state") != "live" {
                continue;
            }
            let symbol = str_of("instId");
            let tick = s.get("tickSz").and_then(num).filter(|t| *t > 0.0);
            let (base, quote, kind) = if venue == VenueId::OkxSpot {
                (str_of("baseCcy"), str_of("quoteCcy"), MarketKind::Spot)
            } else {
                // `uly` is BASE-QUOTE (`instFamily` may carry a product suffix such as
                // `_UM_XPERP`).
                let uly = str_of("uly");
                let mut it = uly.splitn(2, '-');
                let b = it.next().unwrap_or("").to_string();
                let q = it.next().unwrap_or("").to_string();
                (
                    b,
                    q,
                    if venue == VenueId::OkxSwap {
                        MarketKind::Perpetual
                    } else {
                        MarketKind::Futures
                    },
                )
            };
            if base.is_empty() {
                continue;
            }
            let expires = s.get("expTime").and_then(int).filter(|t| *t > 0);
            let display = match kind {
                MarketKind::Spot => format!("{base}/{quote}"),
                MarketKind::Perpetual => format!("{base}/{quote} Perpetual"),
                MarketKind::Futures => {
                    let xperp = if str_of("ruleType") == "xperp" {
                        " XPERP"
                    } else {
                        ""
                    };
                    format!(
                        "{base}/{quote}{xperp} {}",
                        expires.map(fmt_date).unwrap_or_default()
                    )
                }
            };
            out.push(Instrument {
                venue,
                symbol,
                display,
                base,
                quote,
                kind,
                settle: (venue != VenueId::OkxSpot).then(|| str_of("settleCcy")),
                linear: (venue != VenueId::OkxSpot).then(|| str_of("ctType") == "linear"),
                price_rule: tick.map(|tick| PriceRule::Tick { tick }),
                listed_at: s.get("listTime").and_then(int).filter(|t| *t > 0),
                expires_at: if kind == MarketKind::Futures {
                    expires
                } else {
                    None
                },
            });
        }
        Ok(out)
    }

    pub async fn page(
        &self,
        http: &Http,
        venue: VenueId,
        symbol: &str,
        tf: Timeframe,
        end: Option<i64>,
        limit: u32,
        cancel: &CancellationToken,
    ) -> Result<Page> {
        let bar = tf
            .rest_interval(venue)
            .ok_or_else(|| MarketError::Unsupported {
                message: format!("{venue} has no {tf:?} candles"),
            })?;
        let limit = limit.clamp(1, PAGE);
        // The recent endpoint has its own, larger budget but only reaches back 1,440 rows;
        // a page that could cross that edge goes to the history endpoint.
        let recent_floor = now_ms() - (RECENT_ROWS - limit as i64 - 2) * tf.nominal_ms();
        let recent = end.is_none_or(|e| e >= recent_floor);
        let first = self
            .fetch(http, venue, symbol, bar, end, limit, recent, cancel)
            .await?;
        if !recent || first.len() >= limit as usize {
            // Only the history endpoint can prove there is nothing older.
            let exhausted = !recent && first.len() < limit as usize;
            let raw_rows = first.len();
            return Ok(Page {
                bars: first,
                exhausted,
                raw_rows,
            });
        }
        // The recent window ran out before `limit` rows: continue below it on the history
        // endpoint in the same call, so a short recent page never reads as "no more data"
        // and never makes the caller ask the same question again.
        let below = first.first().map_or(end, |b| Some(b.time - 1));
        let older = self
            .fetch(
                http,
                venue,
                symbol,
                bar,
                below,
                limit - first.len() as u32,
                false,
                cancel,
            )
            .await?;
        let exhausted = older.len() < (limit as usize - first.len());
        let raw_rows = first.len() + older.len();
        let mut bars = older;
        bars.extend(first);
        Ok(Page {
            bars,
            exhausted,
            raw_rows,
        })
    }

    /// One request; ascending bars at or before `end`.
    async fn fetch(
        &self,
        http: &Http,
        venue: VenueId,
        symbol: &str,
        bar: &str,
        end: Option<i64>,
        limit: u32,
        recent: bool,
        cancel: &CancellationToken,
    ) -> Result<Vec<Bar>> {
        let (path, gate) = if recent {
            ("/api/v5/market/candles", &self.candles_gate)
        } else {
            ("/api/v5/market/history-candles", &self.history_gate)
        };
        let mut url = format!("{REST}{path}?instId={symbol}&bar={bar}&limit={limit}");
        if let Some(e) = end {
            url.push_str(&format!("&after={}", e + 1)); // `after` is exclusive: keep `end` itself
        }
        let data = match self.get(http, gate, url, cancel).await {
            Err(MarketError::Exchange { code, .. }) if code == "51001" => {
                return Err(MarketError::UnknownInstrument {
                    venue: venue.id().into(),
                    symbol: symbol.into(),
                })
            }
            other => other?,
        };
        let vol_col = if venue == VenueId::OkxSpot { 5 } else { 6 };
        let mut bars: Vec<Bar> = data
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|r| parse_row(r, vol_col))
            .collect();
        bars.reverse();
        Ok(bars)
    }
}

fn parse_row(r: &Value, vol_col: usize) -> Option<Bar> {
    let a = r.as_array()?;
    Some(Bar {
        time: int(a.first()?)?,
        open: num(a.get(1)?)?,
        high: num(a.get(2)?)?,
        low: num(a.get(3)?)?,
        close: num(a.get(4)?)?,
        volume: num(a.get(vol_col)?)?,
    })
}

pub fn channel(tf: Timeframe, venue: VenueId) -> Option<String> {
    Some(format!("candle{}", tf.rest_interval(venue)?))
}

/// Parse a candle push into `[(instId, bar-name, bar, closed)]`.
pub fn parse_ws(v: &Value, venue: VenueId) -> Vec<(String, String, Bar, bool)> {
    let Some(arg) = v.get("arg") else {
        return vec![];
    };
    let (Some(ch), Some(inst)) = (
        arg.get("channel").and_then(Value::as_str),
        arg.get("instId").and_then(Value::as_str),
    ) else {
        return vec![];
    };
    let Some(interval) = ch.strip_prefix("candle") else {
        return vec![];
    };
    let vol_col = if venue == VenueId::OkxSpot { 5 } else { 6 };
    v.get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|r| {
            let bar = parse_row(r, vol_col)?;
            let closed = r.get(8).and_then(Value::as_str) == Some("1");
            Some((inst.to_string(), interval.to_string(), bar, closed))
        })
        .collect()
}

impl Default for Okx {
    fn default() -> Self {
        Self::new()
    }
}
