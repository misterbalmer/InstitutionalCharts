//! Venue adapters behind one dispatch surface. Each adapter owns its endpoints, rate
//! gates, response parsing and the meaning of its error codes; none keeps per-chart state.

pub mod binance;
pub mod bybit;
pub mod hyperliquid;
pub mod okx;

use crate::error::Result;
use crate::http::Http;
use crate::model::{Bar, Exchange, Instrument, VenueId};
use crate::ratelimit::Gate;
use crate::timeframe::Timeframe;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// One backward page: bars opening at or before the requested end, ascending.
#[derive(Debug, Clone)]
pub struct Page {
    pub bars: Vec<Bar>,
    /// The venue proved that nothing older exists.
    pub exhausted: bool,
    /// Rows the exchange returned before validation (diagnostics).
    pub raw_rows: usize,
}

pub struct Venues {
    pub binance: binance::Binance,
    pub bybit: bybit::Bybit,
    pub okx: okx::Okx,
    pub hyperliquid: hyperliquid::Hyperliquid,
}

impl Venues {
    pub fn new() -> Venues {
        Venues {
            binance: binance::Binance::new(),
            bybit: bybit::Bybit::new(),
            okx: okx::Okx::new(),
            hyperliquid: hyperliquid::Hyperliquid::new(),
        }
    }

    pub async fn instruments(
        &self,
        http: &Http,
        venue: VenueId,
        cancel: &CancellationToken,
    ) -> Result<Vec<Instrument>> {
        match venue.exchange() {
            Exchange::Binance => self.binance.instruments(http, venue, cancel).await,
            Exchange::Bybit => self.bybit.instruments(http, venue, cancel).await,
            Exchange::Okx => self.okx.instruments(http, venue, cancel).await,
            Exchange::Hyperliquid => self.hyperliquid.instruments(http, venue, cancel).await,
        }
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
        match venue.exchange() {
            Exchange::Binance => {
                self.binance
                    .page(http, venue, symbol, tf, end, limit, cancel)
                    .await
            }
            Exchange::Bybit => {
                self.bybit
                    .page(http, venue, symbol, tf, end, limit, cancel)
                    .await
            }
            Exchange::Okx => {
                self.okx
                    .page(http, venue, symbol, tf, end, limit, cancel)
                    .await
            }
            Exchange::Hyperliquid => {
                self.hyperliquid
                    .page(http, venue, symbol, tf, end, limit, cancel)
                    .await
            }
        }
    }

    /// Largest page one request returns.
    pub fn page_limit(venue: VenueId) -> u32 {
        match venue.exchange() {
            Exchange::Binance => binance::Binance::page_limit(venue),
            Exchange::Bybit => 1_000,
            Exchange::Okx => 300,
            Exchange::Hyperliquid => 5_000,
        }
    }

    pub fn gates(&self) -> Vec<Arc<Gate>> {
        vec![
            self.binance.spot_gate.clone(),
            self.binance.futures_gate.clone(),
            self.bybit.gate.clone(),
            self.okx.candles_gate.clone(),
            self.okx.history_gate.clone(),
            self.okx.instruments_gate.clone(),
            self.hyperliquid.gate.clone(),
        ]
    }
}

impl Default for Venues {
    fn default() -> Self {
        Self::new()
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// `26 Dec 2025` for a UTC epoch-ms instant.
pub fn fmt_date(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    // Civil-from-days (H. Hinnant), proleptic Gregorian.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    format!("{d} {} {y}", MONTHS[(m - 1) as usize])
}

#[cfg(test)]
mod tests {
    #[test]
    fn formats_dates() {
        assert_eq!(super::fmt_date(1_766_707_200_000), "26 Dec 2025");
        assert_eq!(super::fmt_date(0), "1 Jan 1970");
        assert_eq!(super::fmt_date(951_782_400_000), "29 Feb 2000");
    }
}
