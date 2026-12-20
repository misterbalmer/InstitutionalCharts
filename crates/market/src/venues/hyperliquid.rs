//! Hyperliquid: perpetuals (the main dex plus builder-deployed HIP-3 dexes) and spot.
//!
//! Sources (read 2026-12-07): hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api —
//! info-endpoint ("Only the most recent 5000 candles are available"; HIP-3 coins are
//! `dex:COIN`), info-endpoint/perpetuals (`allPerpMetas`), info-endpoint/spot (spot candles
//! use `PURR/USDC` or `@{index}`), rate-limits-and-user-limits (1200 weight / min per IP;
//! info requests weigh 20; candleSnapshot adds weight per 60 items returned; 10 WebSocket
//! connections, 1000 subscriptions), websocket/timeouts-and-heartbeats (60 s idle close).
//! Measured 2026-12-07: `allPerpMetas` lists 11 dexes; delisted markets carry `isDelisted`.
//!
//! History strategy: only the newest 5,000 candles exist and every returned item costs
//! weight, so the cheapest complete walk is one window for the first screen, then ONE
//! request for everything older (`startTime = 0`), after which the series is exhausted.

use crate::error::{MarketError, Result};
use crate::http::{int, num, Http};
use crate::model::{Bar, Instrument, MarketKind, VenueId};
use crate::precision::PriceRule;
use crate::ratelimit::{Gate, Window};
use crate::timeframe::Timeframe;
use crate::venues::{now_ms, Page};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub const INFO: &str = "https://api.hyperliquid.xyz/info";
pub const WS: &str = "wss://api.hyperliquid.xyz/ws";
/// Rows per `candleSnapshot` answer at most (documented "5000 candles"; measured).
pub const SNAPSHOT_CAP: usize = 5_000;
const BASE_WEIGHT: u32 = 20;

pub struct Hyperliquid {
    pub gate: Arc<Gate>,
}

impl Hyperliquid {
    /// Every perp dex's universe, in order and including delisted assets (`allPerpMetas`):
    /// the `pac` feed identifies an asset by its position in its dex's universe.
    pub async fn perp_universes(
        &self,
        http: &Http,
        cancel: &CancellationToken,
    ) -> Result<Vec<Vec<String>>> {
        let metas = self
            .post(http, json!({"type": "allPerpMetas"}), cancel)
            .await?;
        Ok(metas
            .as_array()
            .into_iter()
            .flatten()
            .map(|m| {
                m.get("universe")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .map(|a| {
                        a.get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string()
                    })
                    .collect()
            })
            .collect())
    }

    pub fn new() -> Hyperliquid {
        Hyperliquid {
            gate: Gate::new("Hyperliquid", &[Window::new(600, 60_000)], 3),
        }
    }

    async fn post(&self, http: &Http, body: Value, cancel: &CancellationToken) -> Result<Value> {
        let resp = http
            .send(&self.gate, BASE_WEIGHT, cancel, |c| {
                c.post(INFO).json(&body)
            })
            .await?;
        if resp.status == 429 {
            let d = Duration::from_secs(30);
            self.gate.note_rate_limited(d);
            return Err(MarketError::RateLimited {
                exchange: "Hyperliquid".into(),
                retry_after_ms: d.as_millis() as u64,
            });
        }
        if resp.status >= 400 {
            return Err(MarketError::Http {
                status: resp.status,
                message: resp.text_snippet(),
            });
        }
        resp.json()
    }

    pub async fn instruments(
        &self,
        http: &Http,
        venue: VenueId,
        cancel: &CancellationToken,
    ) -> Result<Vec<Instrument>> {
        let mut out = Vec::new();
        if venue == VenueId::HyperliquidPerp {
            let metas = self
                .post(http, json!({"type": "allPerpMetas"}), cancel)
                .await?;
            for (dex_index, meta) in metas.as_array().into_iter().flatten().enumerate() {
                for a in meta
                    .get("universe")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    if a.get("isDelisted").and_then(Value::as_bool) == Some(true) {
                        continue;
                    }
                    let Some(name) = a.get("name").and_then(Value::as_str) else {
                        continue;
                    };
                    let sz = a.get("szDecimals").and_then(Value::as_i64).unwrap_or(0);
                    let (dex, coin) = match name.split_once(':') {
                        Some((d, c)) => (Some(d), c),
                        None => (None, name),
                    };
                    let display = match dex {
                        Some(d) => format!("{coin}-USD Perpetual ({d} dex)"),
                        None => format!("{coin}-USD Perpetual"),
                    };
                    let _ = dex_index;
                    out.push(Instrument {
                        venue,
                        symbol: name.to_string(),
                        display,
                        base: coin.to_string(),
                        quote: "USD".into(),
                        kind: MarketKind::Perpetual,
                        settle: Some("USDC".into()),
                        linear: Some(true),
                        // "Tick and lot size": 5 significant figures, at most 6 − szDecimals decimals.
                        price_rule: Some(PriceRule::SignificantFigures {
                            figures: 5,
                            max_decimals: (6 - sz).max(0) as u32,
                        }),
                        listed_at: None,
                        expires_at: None,
                    });
                }
            }
        } else {
            let meta = self.post(http, json!({"type": "spotMeta"}), cancel).await?;
            let tokens = meta
                .get("tokens")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let token = |idx: i64| {
                tokens
                    .iter()
                    .find(|t| t.get("index").and_then(Value::as_i64) == Some(idx))
            };
            for p in meta
                .get("universe")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let Some(name) = p.get("name").and_then(Value::as_str) else {
                    continue;
                };
                let pair = p.get("tokens").and_then(Value::as_array);
                let (Some(b), Some(q)) = (
                    pair.and_then(|t| t.first())
                        .and_then(Value::as_i64)
                        .and_then(token),
                    pair.and_then(|t| t.get(1))
                        .and_then(Value::as_i64)
                        .and_then(token),
                ) else {
                    continue;
                };
                let base = b
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("?")
                    .to_string();
                let quote = q
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("?")
                    .to_string();
                let sz = b.get("szDecimals").and_then(Value::as_i64).unwrap_or(0);
                out.push(Instrument {
                    venue,
                    symbol: name.to_string(),
                    display: format!("{base}/{quote}"),
                    base,
                    quote,
                    kind: MarketKind::Spot,
                    settle: None,
                    linear: None,
                    // Spot: 5 significant figures, at most 8 − szDecimals decimals.
                    price_rule: Some(PriceRule::SignificantFigures {
                        figures: 5,
                        max_decimals: (8 - sz).max(0) as u32,
                    }),
                    listed_at: None,
                    expires_at: None,
                });
            }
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
        let interval = tf
            .rest_interval(venue)
            .ok_or_else(|| MarketError::Unsupported {
                message: format!("{venue} has no {tf:?} candles"),
            })?;
        let (start, end_time, final_page) = match end {
            // First screen: a window of `limit` candles up to now.
            None => {
                let now = now_ms();
                (now - (limit as i64 + 1) * tf.nominal_ms(), now, false)
            }
            // Anything older: all that remains, in one request. The API selects candles by
            // CLOSE time in [startTime, endTime) (measured 2026-12-07), so `endTime = e`
            // would drop the candle opening at `e`; overshoot by two intervals and trim.
            // Final only if the answer is below the per-response cap (checked below).
            Some(e) => (0, e + 2 * tf.nominal_ms(), true),
        };
        let mut rows = self
            .snapshot(http, symbol, interval, start, end_time, cancel)
            .await?;
        let mut final_page = final_page;
        if rows.is_empty() && !final_page {
            // No trade in the whole first window (an illiquid market): take everything that
            // exists instead, which also settles the question of anything older.
            rows = self
                .snapshot(http, symbol, interval, 0, end_time, cancel)
                .await?;
            final_page = true;
        }
        // The API answers at most SNAPSHOT_CAP rows: the newest ones in the range. A full
        // answer from `startTime = 0` may still leave older candles (measured 2026-12-07:
        // 1h BTC retained 5,003 candles while each answer stopped at 5,000), so it is not
        // the end: the walk asks again from the oldest row returned.
        if rows.len() >= SNAPSHOT_CAP {
            final_page = false;
        }
        let mut bars: Vec<Bar> = rows.iter().filter_map(parse_candle).collect();
        if let Some(e) = end {
            bars.retain(|b| b.time <= e);
        }
        Ok(Page {
            bars,
            exhausted: final_page,
            raw_rows: rows.len(),
        })
    }

    async fn snapshot(
        &self,
        http: &Http,
        coin: &str,
        interval: &str,
        start: i64,
        end: i64,
        cancel: &CancellationToken,
    ) -> Result<Vec<Value>> {
        let req = json!({"type": "candleSnapshot", "req": {"coin": coin, "interval": interval, "startTime": start, "endTime": end}});
        let data = self.post(http, req, cancel).await?;
        let rows = data.as_array().cloned().unwrap_or_default();
        // Size-dependent cost: the documented extra weight per 60 items returned.
        self.gate.charge_extra((rows.len() as u32).div_ceil(60));
        Ok(rows)
    }
}

pub fn parse_candle(c: &Value) -> Option<Bar> {
    Some(Bar {
        time: int(c.get("t")?)?,
        open: num(c.get("o")?)?,
        high: num(c.get("h")?)?,
        low: num(c.get("l")?)?,
        close: num(c.get("c")?)?,
        volume: num(c.get("v")?)?,
    })
}

pub fn subscription(symbol: &str, tf: Timeframe, venue: VenueId) -> Option<Value> {
    Some(json!({"type": "candle", "coin": symbol, "interval": tf.rest_interval(venue)?}))
}

/// Parse a candle push into `(coin, interval, bar)`. Hyperliquid sends no "closed" flag:
/// a candle is final once the next one opens.
pub fn parse_ws(v: &Value) -> Option<(String, String, Bar, bool)> {
    if v.get("channel").and_then(Value::as_str) != Some("candle") {
        return None;
    }
    let d = v.get("data")?;
    Some((
        d.get("s")?.as_str()?.to_string(),
        d.get("i")?.as_str()?.to_string(),
        parse_candle(d)?,
        false,
    ))
}

impl Default for Hyperliquid {
    fn default() -> Self {
        Self::new()
    }
}
