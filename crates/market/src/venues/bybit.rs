//! Bybit V5: spot, linear (USDT/USDC perpetuals and futures) and inverse contracts.
//!
//! Sources (read 2026-12-07): bybit-exchange.github.io/docs/v5 — market/kline,
//! market/instrument, rate-limit (600 requests / 5 s per IP; a 403 "access too frequent"
//! means stop everything for at least 10 minutes), ws/connect, websocket/public/kline.
//! Measured on 2026-12-07: `start`/`end` include the candle containing them, `limit` above
//! 1000 is clamped, rows come newest first, and a range plus `limit` returns the NEWEST rows.
//!
//! Volume: spot and linear `volume` is in base coin. Inverse `volume` counts USD (quote),
//! so for inverse we report `turnover`, which is in base coin.

use crate::error::{MarketError, Result};
use crate::http::{int, num, Http};
use crate::model::{Bar, Instrument, MarketKind, VenueId};
use crate::precision::PriceRule;
use crate::ratelimit::{Gate, Window};
use crate::timeframe::Timeframe;
use crate::venues::{fmt_date, Page};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub const REST: &str = "https://api.bybit.com";
pub const WS_SPOT: &str = "wss://stream.bybit.com/v5/public/spot";
pub const WS_LINEAR: &str = "wss://stream.bybit.com/v5/public/linear";
pub const WS_INVERSE: &str = "wss://stream.bybit.com/v5/public/inverse";

pub struct Bybit {
    pub gate: Arc<Gate>,
}

pub fn category(venue: VenueId) -> &'static str {
    match venue {
        VenueId::BybitSpot => "spot",
        VenueId::BybitLinear => "linear",
        _ => "inverse",
    }
}

impl Bybit {
    pub fn new() -> Bybit {
        // Documented: 600 per 5 s per IP. We use a sixth and never more than 4 in flight.
        Bybit {
            gate: Gate::new("Bybit", &[Window::new(100, 5_000)], 4),
        }
    }

    async fn get(&self, http: &Http, url: String, cancel: &CancellationToken) -> Result<Value> {
        let resp = http.send(&self.gate, 1, cancel, |c| c.get(&url)).await?;
        if resp.status == 403 {
            let d = Duration::from_secs(600);
            self.gate.ban_for(d);
            return Err(MarketError::Banned {
                exchange: "Bybit".into(),
                retry_after_ms: d.as_millis() as u64,
            });
        }
        if resp.status == 429 {
            let d = Duration::from_secs(5);
            self.gate.note_rate_limited(d);
            return Err(MarketError::RateLimited {
                exchange: "Bybit".into(),
                retry_after_ms: d.as_millis() as u64,
            });
        }
        if resp.status >= 400 {
            return Err(MarketError::Http {
                status: resp.status,
                message: resp.text_snippet(),
            });
        }
        let body: Value = resp.json()?;
        let code = body.get("retCode").and_then(Value::as_i64).unwrap_or(-1);
        if code == 10006 {
            let d = Duration::from_secs(1);
            self.gate.note_rate_limited(d);
            return Err(MarketError::RateLimited {
                exchange: "Bybit".into(),
                retry_after_ms: 1_000,
            });
        }
        if code != 0 {
            return Err(MarketError::Exchange {
                exchange: "Bybit".into(),
                code: code.to_string(),
                message: body
                    .get("retMsg")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            });
        }
        body.get("result")
            .cloned()
            .ok_or_else(|| MarketError::decode("Bybit: no result"))
    }

    pub async fn instruments(
        &self,
        http: &Http,
        venue: VenueId,
        cancel: &CancellationToken,
    ) -> Result<Vec<Instrument>> {
        let cat = category(venue);
        let mut out = Vec::new();
        let mut cursor = String::new();
        // Spot is not paginated; linear/inverse page with `nextPageCursor`. The guard bounds
        // a misbehaving cursor.
        for _ in 0..20 {
            let mut url = format!("{REST}/v5/market/instruments-info?category={cat}");
            if venue != VenueId::BybitSpot {
                url.push_str("&limit=1000");
                if !cursor.is_empty() {
                    url.push_str(&format!("&cursor={cursor}"));
                }
            }
            let result = self.get(http, url, cancel).await?;
            for s in result
                .get("list")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let str_of = |k: &str| s.get(k).and_then(Value::as_str).unwrap_or("").to_string();
                if str_of("status") != "Trading" {
                    continue;
                }
                let symbol = str_of("symbol");
                let base = str_of("baseCoin");
                let quote = str_of("quoteCoin");
                let tick = s
                    .get("priceFilter")
                    .and_then(|p| p.get("tickSize"))
                    .and_then(num)
                    .filter(|t| *t > 0.0);
                let ct = str_of("contractType");
                let kind = match (venue, ct.as_str()) {
                    (VenueId::BybitSpot, _) => MarketKind::Spot,
                    (_, "LinearPerpetual" | "InversePerpetual") => MarketKind::Perpetual,
                    (_, "LinearFutures" | "InverseFutures") => MarketKind::Futures,
                    _ => continue, // options or an unknown class: not served here
                };
                let delivery = s.get("deliveryTime").and_then(int).filter(|d| *d > 0);
                let display = match kind {
                    MarketKind::Spot => format!("{base}/{quote}"),
                    MarketKind::Perpetual => format!("{base}/{quote} Perpetual"),
                    MarketKind::Futures => format!(
                        "{base}/{quote} {}",
                        delivery.map(fmt_date).unwrap_or_default()
                    ),
                };
                out.push(Instrument {
                    venue,
                    symbol,
                    display,
                    base,
                    quote,
                    kind,
                    settle: (venue != VenueId::BybitSpot).then(|| str_of("settleCoin")),
                    linear: (venue != VenueId::BybitSpot).then_some(venue == VenueId::BybitLinear),
                    price_rule: tick.map(|tick| PriceRule::Tick { tick }),
                    listed_at: s.get("launchTime").and_then(int).filter(|t| *t > 0),
                    expires_at: if kind == MarketKind::Futures {
                        delivery
                    } else {
                        None
                    },
                });
            }
            cursor = result
                .get("nextPageCursor")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if venue == VenueId::BybitSpot || cursor.is_empty() {
                break;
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
        let limit = limit.clamp(1, 1_000);
        let mut url = format!(
            "{REST}/v5/market/kline?category={}&symbol={symbol}&interval={interval}&limit={limit}",
            category(venue)
        );
        if let Some(e) = end {
            url.push_str(&format!("&end={e}"));
        }
        let result = match self.get(http, url, cancel).await {
            Err(MarketError::Exchange { code, message, .. })
                if code == "10001" && message.to_lowercase().contains("symbol") =>
            {
                return Err(MarketError::UnknownInstrument {
                    venue: venue.id().into(),
                    symbol: symbol.into(),
                })
            }
            other => other?,
        };
        let rows = result
            .get("list")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let vol_col = if venue == VenueId::BybitInverse { 6 } else { 5 };
        let mut bars: Vec<Bar> = rows.iter().filter_map(|r| parse_row(r, vol_col)).collect();
        bars.reverse();
        let exhausted = rows.len() < limit as usize;
        Ok(Page {
            bars,
            exhausted,
            raw_rows: rows.len(),
        })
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

pub fn topic(symbol: &str, tf: Timeframe, venue: VenueId) -> Option<String> {
    Some(format!("kline.{}.{}", tf.rest_interval(venue)?, symbol))
}

/// Parse a kline push into `[(symbol, interval, bar, closed)]` (one message may carry several).
pub fn parse_ws(v: &Value, venue: VenueId) -> Vec<(String, String, Bar, bool)> {
    let Some(topic) = v.get("topic").and_then(Value::as_str) else {
        return vec![];
    };
    let mut parts = topic.splitn(3, '.');
    let (Some("kline"), Some(interval), Some(symbol)) = (parts.next(), parts.next(), parts.next())
    else {
        return vec![];
    };
    let vol_key = if venue == VenueId::BybitInverse {
        "turnover"
    } else {
        "volume"
    };
    v.get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|d| {
            let bar = Bar {
                time: int(d.get("start")?)?,
                open: num(d.get("open")?)?,
                high: num(d.get("high")?)?,
                low: num(d.get("low")?)?,
                close: num(d.get("close")?)?,
                volume: num(d.get(vol_key)?)?,
            };
            Some((
                symbol.to_string(),
                interval.to_string(),
                bar,
                d.get("confirm").and_then(Value::as_bool).unwrap_or(false),
            ))
        })
        .collect()
}

impl Default for Bybit {
    fn default() -> Self {
        Self::new()
    }
}
