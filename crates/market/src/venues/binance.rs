//! Binance: spot (`data-api.binance.vision`, the market-data-only host), USD-M futures
//! (`fapi`) and COIN-M futures (`dapi`).
//!
//! Sources (read 2026-12-07): developers.binance.com — spot REST "Market data endpoints",
//! spot "Limits"/rest-api, USD-M and COIN-M "General info", "Important CM/UM Integration
//! Notice" (2026-06: UM and CM share one 2400/min IP weight), USD-M WebSocket "Connect"
//! and "Important WebSocket Change Notice" (klines only on the routed `/market` path).
//! Kline weights were measured from `X-MBX-USED-WEIGHT-1M` on 2026-12-07: spot 2 flat;
//! futures 1 (<100), 2 (<500), 5 (<=1000), 10 (<=1500).
//!
//! Volume: spot and USD-M rows carry base volume in column 5. COIN-M column 5 counts
//! CONTRACTS; column 7 is the base-asset volume, which is what we report.

use crate::error::{MarketError, Result};
use crate::http::{int, num, Http, RawResponse};
use crate::model::{Bar, Instrument, MarketKind, Ticker, VenueId};
use crate::precision::PriceRule;
use crate::ratelimit::{Gate, Window};
use crate::timeframe::Timeframe;
use crate::venues::Page;
use serde_json::Value;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio_util::sync::CancellationToken;

pub const SPOT_REST: &str = "https://data-api.binance.vision";
pub const USDM_REST: &str = "https://fapi.binance.com";
pub const COINM_REST: &str = "https://dapi.binance.com";
pub const SPOT_WS: &str = "wss://data-stream.binance.vision/stream";
pub const USDM_WS: &str = "wss://fstream.binance.com/market/stream";
pub const COINM_WS: &str = "wss://dstream.binance.com/stream";

/// The documented per-IP limits the used-weight headers are compared against.
const SPOT_SERVER_LIMIT: u32 = 6_000;
const FUTURES_SERVER_LIMIT: u32 = 2_400;
/// Stop starting requests once the IP's used weight (ours + anything else on this network)
/// reaches this fraction of the server limit, until the minute rolls over.
const BACKOFF_FRACTION: f64 = 0.7;

pub struct Binance {
    pub spot_gate: Arc<Gate>,
    pub futures_gate: Arc<Gate>,
}

impl Binance {
    /// The REST snapshot of the exchange's 24hr ticker statistics ("24hr Ticker Price Change
    /// Statistics": spot `GET /api/v3/ticker/24hr?type=MINI`, USDⓈ-M `GET /fapi/v1/ticker/24hr`,
    /// COIN-M `GET /dapi/v1/ticker/24hr`). It complements the `!miniTicker@arr` streams,
    /// which carry only the symbols that changed in the last second, so an instrument that
    /// has not traded lately still has its figures from the start.
    ///
    /// Weights: spot is documented as 2 for 1–20 symbols, 40 for 21–100 and 80 for all. The
    /// futures pages were not retrievable, so their all-symbols weight was measured from
    /// `X-MBX-USED-WEIGHT-1M` on 2026-12-07: 40 on USDⓈ-M and 40 on COIN-M.
    pub async fn tickers_24h(
        &self,
        http: &Http,
        venue: VenueId,
        symbols: Option<&[String]>,
        cancel: &CancellationToken,
    ) -> Result<Vec<(String, Ticker)>> {
        let (url, weight) = match venue {
            VenueId::BinanceSpot => match symbols {
                Some(s) if !s.is_empty() && s.len() <= 100 => {
                    let list = s
                        .iter()
                        .map(|x| format!("%22{x}%22"))
                        .collect::<Vec<_>>()
                        .join(",");
                    (
                        format!("{SPOT_REST}/api/v3/ticker/24hr?type=MINI&symbols=%5B{list}%5D"),
                        if s.len() <= 20 { 2 } else { 40 },
                    )
                }
                _ => (format!("{SPOT_REST}/api/v3/ticker/24hr?type=MINI"), 80),
            },
            VenueId::BinanceUsdm => (format!("{USDM_REST}/fapi/v1/ticker/24hr"), 40),
            _ => (format!("{COINM_REST}/dapi/v1/ticker/24hr"), 40),
        };
        let body = self.get(http, venue, weight, url, cancel).await?;
        let coin_m = venue == VenueId::BinanceCoinm;
        let f = |v: &Value, k: &str| v.get(k).and_then(num);
        let mut out = Vec::new();
        for t in body.as_array().into_iter().flatten() {
            let (Some(sym), Some(last)) =
                (t.get("symbol").and_then(Value::as_str), f(t, "lastPrice"))
            else {
                continue;
            };
            let open = f(t, "openPrice");
            out.push((
                sym.to_string(),
                Ticker {
                    last,
                    reference: open,
                    change: open.filter(|o| *o > 0.0).map(|o| last / o - 1.0),
                    high: f(t, "highPrice"),
                    low: f(t, "lowPrice"),
                    // COIN-M counts `volume` in contracts and reports the base asset in
                    // `baseVolume`; its turnover in USD is not published.
                    base_volume: if coin_m {
                        f(t, "baseVolume")
                    } else {
                        f(t, "volume")
                    },
                    quote_volume: if coin_m { None } else { f(t, "quoteVolume") },
                    time: t.get("closeTime").and_then(Value::as_i64).unwrap_or(0),
                },
            ));
        }
        Ok(out)
    }

    pub fn new() -> Binance {
        Binance {
            // Our own budget: a fifth of the IP limit for spot, under half for futures —
            // a chart app never needs more, and the rest stays free for other software.
            spot_gate: Gate::new("Binance Spot", &[Window::new(1_200, 60_000)], 4),
            futures_gate: Gate::new("Binance Futures", &[Window::new(1_000, 60_000)], 4),
        }
    }

    fn gate(&self, venue: VenueId) -> &Gate {
        match venue {
            VenueId::BinanceSpot => &self.spot_gate,
            _ => &self.futures_gate,
        }
    }

    fn base(venue: VenueId) -> &'static str {
        match venue {
            VenueId::BinanceSpot => SPOT_REST,
            VenueId::BinanceUsdm => USDM_REST,
            _ => COINM_REST,
        }
    }

    fn klines_path(venue: VenueId) -> &'static str {
        match venue {
            VenueId::BinanceSpot => "/api/v3/klines",
            VenueId::BinanceUsdm => "/fapi/v1/klines",
            _ => "/dapi/v1/klines",
        }
    }

    pub fn page_limit(venue: VenueId) -> u32 {
        // Futures: 1000 rows cost 5 weight (200 rows/weight) against 10 for 1500.
        let _ = venue;
        1_000
    }

    fn kline_weight(venue: VenueId, limit: u32) -> u32 {
        match venue {
            VenueId::BinanceSpot => 2,
            _ => match limit {
                0..=99 => 1,
                100..=499 => 2,
                500..=1000 => 5,
                _ => 10,
            },
        }
    }

    async fn get(
        &self,
        http: &Http,
        venue: VenueId,
        weight: u32,
        url: String,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let gate = self.gate(venue);
        let resp = http.send(gate, weight, cancel, |c| c.get(&url)).await?;
        self.feedback(gate, venue, &resp);
        if resp.status == 429 || resp.status == 418 {
            let secs = resp
                .header("retry-after")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(60);
            let d = Duration::from_secs(secs.max(1));
            if resp.status == 418 {
                gate.ban_for(d);
                return Err(MarketError::Banned {
                    exchange: "Binance".into(),
                    retry_after_ms: d.as_millis() as u64,
                });
            }
            gate.note_rate_limited(d);
            return Err(MarketError::RateLimited {
                exchange: "Binance".into(),
                retry_after_ms: d.as_millis() as u64,
            });
        }
        let body: Value = resp.json().map_err(|_| MarketError::Http {
            status: resp.status,
            message: resp.text_snippet(),
        })?;
        if resp.status >= 400 {
            let code = body.get("code").map(|c| c.to_string()).unwrap_or_default();
            let msg = body
                .get("msg")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            return Err(MarketError::Exchange {
                exchange: "Binance".into(),
                code,
                message: msg,
            });
        }
        Ok(body)
    }

    /// Respect the IP-wide weight the server reports, not only our own count.
    fn feedback(&self, gate: &Gate, venue: VenueId, resp: &RawResponse) {
        let Some(used) = resp
            .header("x-mbx-used-weight-1m")
            .and_then(|v| v.parse::<u32>().ok())
        else {
            return;
        };
        let limit = if venue == VenueId::BinanceSpot {
            SPOT_SERVER_LIMIT
        } else {
            FUTURES_SERVER_LIMIT
        };
        if used as f64 >= limit as f64 * BACKOFF_FRACTION {
            let now_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            let to_next_minute = 60_000 - (now_ms % 60_000) + 250;
            tracing::warn!(
                used,
                limit,
                "Binance IP weight high; pausing until the minute rolls over"
            );
            gate.pause_for(Duration::from_millis(to_next_minute));
        }
    }

    pub async fn instruments(
        &self,
        http: &Http,
        venue: VenueId,
        cancel: &CancellationToken,
    ) -> Result<Vec<Instrument>> {
        let base = Self::base(venue);
        let (url, weight) = match venue {
            VenueId::BinanceSpot => (
                format!("{base}/api/v3/exchangeInfo?symbolStatus=TRADING&showPermissionSets=false"),
                20,
            ),
            VenueId::BinanceUsdm => (format!("{base}/fapi/v1/exchangeInfo"), 1),
            _ => (format!("{base}/dapi/v1/exchangeInfo"), 1),
        };
        let body = self.get(http, venue, weight, url, cancel).await?;
        let symbols = body
            .get("symbols")
            .and_then(Value::as_array)
            .ok_or_else(|| MarketError::decode("exchangeInfo without symbols"))?;
        let mut out = Vec::with_capacity(symbols.len());
        for s in symbols {
            let str_of = |k: &str| s.get(k).and_then(Value::as_str).unwrap_or("").to_string();
            let status = if venue == VenueId::BinanceCoinm {
                str_of("contractStatus")
            } else {
                str_of("status")
            };
            if status != "TRADING" {
                continue;
            }
            let symbol = str_of("symbol");
            let base_asset = str_of("baseAsset");
            let quote = str_of("quoteAsset");
            let tick = s
                .get("filters")
                .and_then(Value::as_array)
                .and_then(|f| {
                    f.iter().find(|x| {
                        x.get("filterType").and_then(Value::as_str) == Some("PRICE_FILTER")
                    })
                })
                .and_then(|f| f.get("tickSize"))
                .and_then(num)
                .filter(|t| *t > 0.0);
            let (kind, expires_at, listed_at, settle, linear) = if venue == VenueId::BinanceSpot {
                (MarketKind::Spot, None, None, None, None)
            } else {
                let ct = str_of("contractType");
                if ct.is_empty() {
                    continue;
                }
                let perpetual = ct.contains("PERPETUAL");
                let delivery = s
                    .get("deliveryDate")
                    .and_then(int)
                    .filter(|d| *d > 0 && *d < 4_000_000_000_000);
                (
                    if perpetual {
                        MarketKind::Perpetual
                    } else {
                        MarketKind::Futures
                    },
                    if perpetual { None } else { delivery },
                    s.get("onboardDate").and_then(int).filter(|d| *d > 0),
                    Some(str_of("marginAsset")),
                    Some(venue == VenueId::BinanceUsdm),
                )
            };
            let display = match kind {
                MarketKind::Spot => format!("{base_asset}/{quote}"),
                MarketKind::Perpetual => format!("{base_asset}/{quote} Perpetual"),
                MarketKind::Futures => format!(
                    "{base_asset}/{quote} {}",
                    symbol.rsplit('_').next().unwrap_or("")
                ),
            };
            out.push(Instrument {
                venue,
                symbol,
                display,
                base: base_asset,
                quote,
                kind,
                settle,
                linear,
                price_rule: tick.map(|tick| PriceRule::Tick { tick }),
                listed_at,
                expires_at,
            });
        }
        Ok(out)
    }

    /// The newest `limit` candles opening at or before `end` (now when `None`), ascending.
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
        let limit = limit.clamp(1, Self::page_limit(venue));
        let mut url = format!(
            "{}{}?symbol={}&interval={}&limit={}",
            Self::base(venue),
            Self::klines_path(venue),
            symbol,
            interval,
            limit
        );
        if let Some(e) = end {
            url.push_str(&format!("&endTime={e}"));
        }
        let body = match self
            .get(http, venue, Self::kline_weight(venue, limit), url, cancel)
            .await
        {
            Err(MarketError::Exchange { code, .. }) if code == "-1121" => {
                return Err(MarketError::UnknownInstrument {
                    venue: venue.id().into(),
                    symbol: symbol.into(),
                })
            }
            other => other?,
        };
        let rows = body
            .as_array()
            .ok_or_else(|| MarketError::decode("klines: not an array"))?;
        let vol_col = if venue == VenueId::BinanceCoinm { 7 } else { 5 };
        let bars = rows
            .iter()
            .filter_map(|r| parse_row(r, vol_col))
            .collect::<Vec<_>>();
        // `endTime` + `limit` returns the newest `limit` rows at or before endTime; fewer
        // means nothing older exists (count-based, so quiet gaps never shorten a page).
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

/// Stream name for a kline topic (`btcusdt@kline_1m`).
pub fn stream_name(symbol: &str, tf: Timeframe, venue: VenueId) -> Option<String> {
    Some(format!(
        "{}@kline_{}",
        symbol.to_ascii_lowercase(),
        tf.rest_interval(venue)?
    ))
}

/// Parse a combined-stream kline event into `(symbol, interval, bar, closed)`.
pub fn parse_ws(v: &Value, venue: VenueId) -> Option<(String, String, Bar, bool)> {
    let data = v.get("data").unwrap_or(v);
    let k = data.get("k")?;
    let vol = if venue == VenueId::BinanceCoinm {
        k.get("q")?
    } else {
        k.get("v")?
    };
    let bar = Bar {
        time: int(k.get("t")?)?,
        open: num(k.get("o")?)?,
        high: num(k.get("h")?)?,
        low: num(k.get("l")?)?,
        close: num(k.get("c")?)?,
        volume: num(vol)?,
    };
    Some((
        k.get("s")?.as_str()?.to_string(),
        k.get("i")?.as_str()?.to_string(),
        bar,
        k.get("x").and_then(Value::as_bool).unwrap_or(false),
    ))
}

impl Default for Binance {
    fn default() -> Self {
        Self::new()
    }
}
