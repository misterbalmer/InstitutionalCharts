//! Exchange-neutral model shared by every venue adapter and by the desktop app.

use serde::{Deserialize, Serialize};
use std::fmt;

/// The four exchanges. Rate limits, IP bans and connection budgets are counted per
/// exchange (Binance futures additionally share one weight pool between USD-M and COIN-M).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Exchange {
    Binance,
    Bybit,
    Okx,
    Hyperliquid,
}

impl Exchange {
    pub const ALL: [Exchange; 4] = [
        Exchange::Binance,
        Exchange::Bybit,
        Exchange::Okx,
        Exchange::Hyperliquid,
    ];

    pub fn display_name(self) -> &'static str {
        match self {
            Exchange::Binance => "Binance",
            Exchange::Bybit => "Bybit",
            Exchange::Okx => "OKX",
            Exchange::Hyperliquid => "Hyperliquid",
        }
    }
}

/// One market segment of one exchange. Its snake-case name is the chart provider id
/// (`binance_usdm:BTCUSDT`), so an instrument's identity is always venue + native symbol:
/// `BTCUSDT` on Binance spot, Binance USD-M and Bybit linear are three different series.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VenueId {
    BinanceSpot,
    BinanceUsdm,
    BinanceCoinm,
    BybitSpot,
    BybitLinear,
    BybitInverse,
    OkxSpot,
    OkxSwap,
    OkxFutures,
    HyperliquidPerp,
    HyperliquidSpot,
}

impl VenueId {
    pub const ALL: [VenueId; 11] = [
        VenueId::BinanceSpot,
        VenueId::BinanceUsdm,
        VenueId::BinanceCoinm,
        VenueId::BybitSpot,
        VenueId::BybitLinear,
        VenueId::BybitInverse,
        VenueId::OkxSpot,
        VenueId::OkxSwap,
        VenueId::OkxFutures,
        VenueId::HyperliquidPerp,
        VenueId::HyperliquidSpot,
    ];

    pub fn exchange(self) -> Exchange {
        use VenueId::*;
        match self {
            BinanceSpot | BinanceUsdm | BinanceCoinm => Exchange::Binance,
            BybitSpot | BybitLinear | BybitInverse => Exchange::Bybit,
            OkxSpot | OkxSwap | OkxFutures => Exchange::Okx,
            HyperliquidPerp | HyperliquidSpot => Exchange::Hyperliquid,
        }
    }

    /// The provider id used on the chart side and in persisted keys. Never change one:
    /// saved drawings, alerts and watchlists are keyed by it.
    pub fn id(self) -> &'static str {
        use VenueId::*;
        match self {
            BinanceSpot => "binance_spot",
            BinanceUsdm => "binance_usdm",
            BinanceCoinm => "binance_coinm",
            BybitSpot => "bybit_spot",
            BybitLinear => "bybit_linear",
            BybitInverse => "bybit_inverse",
            OkxSpot => "okx_spot",
            OkxSwap => "okx_swap",
            OkxFutures => "okx_futures",
            HyperliquidPerp => "hyperliquid_perp",
            HyperliquidSpot => "hyperliquid_spot",
        }
    }

    pub fn from_id(id: &str) -> Option<VenueId> {
        VenueId::ALL.into_iter().find(|v| v.id() == id)
    }

    pub fn display_name(self) -> &'static str {
        use VenueId::*;
        match self {
            BinanceSpot => "Binance Spot",
            BinanceUsdm => "Binance USD\u{24C8}-M Futures",
            BinanceCoinm => "Binance COIN-M Futures",
            BybitSpot => "Bybit Spot",
            BybitLinear => "Bybit USDT/USDC Contracts",
            BybitInverse => "Bybit Inverse Contracts",
            OkxSpot => "OKX Spot",
            OkxSwap => "OKX Perpetual Swaps",
            OkxFutures => "OKX Expiry Futures",
            HyperliquidPerp => "Hyperliquid Perpetuals",
            HyperliquidSpot => "Hyperliquid Spot",
        }
    }

    /// What the venue's history endpoint can reach back to, for the UI's
    /// "start of available history" notice.
    pub fn history_note(self) -> &'static str {
        use VenueId::*;
        match self {
            HyperliquidPerp | HyperliquidSpot => {
                "Hyperliquid serves only the most recent 5,000 candles of each timeframe."
            }
            OkxSpot | OkxSwap | OkxFutures => {
                "OKX serves candle history back to each instrument's listing (1-second candles: last 3 months)."
            }
            _ => "History is available back to the instrument's listing.",
        }
    }
}

impl fmt::Display for VenueId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.id())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MarketKind {
    Spot,
    Perpetual,
    /// A dated (delivery) future.
    Futures,
}

/// One tradable instrument, as the exchange lists it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Instrument {
    pub venue: VenueId,
    /// The exchange-native identifier used in every API call (`BTCUSDT`, `BTC-USDT-SWAP`,
    /// `@107`, `xyz:TSLA`). Unique within its venue.
    pub symbol: String,
    /// Human label (`BTC/USDT`, `HYPE/USDC`, `BTC/USD 26 Dec 2025`).
    pub display: String,
    pub base: String,
    pub quote: String,
    pub kind: MarketKind,
    /// Derivatives: the settlement / margin asset.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settle: Option<String>,
    /// Derivatives: `false` for inverse (coin-margined) contracts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linear: Option<bool>,
    /// Which prices the instrument trades at (see `precision`). `None` when the exchange's
    /// list did not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_rule: Option<crate::precision::PriceRule>,
    /// Listing time (ms), when the exchange states it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub listed_at: Option<i64>,
    /// Dated futures: delivery time (ms).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

/// One OHLCV candle. `time` is the bar OPEN time in epoch milliseconds (UTC). Volume is
/// always in BASE-asset units, whatever unit the exchange counts natively (contracts, USD):
/// see each adapter's volume note.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Bar {
    pub time: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: f64,
}

impl Bar {
    /// The checks every bar must pass before it reaches the chart. A bar that fails is
    /// dropped (and counted), never repaired: a fabricated value would be worse than a gap.
    pub fn is_valid(&self) -> bool {
        let finite = [self.open, self.high, self.low, self.close, self.volume]
            .iter()
            .all(|v| v.is_finite());
        if !finite || self.time <= 0 {
            return false;
        }
        // A small relative tolerance absorbs decimal-to-float rounding only.
        let tol = self.high.abs().max(1e-12) * 1e-9;
        self.volume >= 0.0
            && self.low <= self.high + tol
            && self.high + tol >= self.open.max(self.close)
            && self.low - tol <= self.open.min(self.close)
            && self.low >= 0.0
    }
}

/// A live candle update from a stream: the forming (or just-closed) candle.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BarUpdate {
    #[serde(flatten)]
    pub bar: Bar,
    /// The exchange marked this candle final.
    pub closed: bool,
}

/// An exchange's own 24-hour ticker, as its purpose-built ticker feed reports it. Every
/// figure is the exchange's; nothing is derived from candles. Fields an exchange does not
/// publish for a market are `None` (never estimated).
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ticker {
    /// Last price. Hyperliquid publishes no last-trade price in its asset contexts: there it
    /// is the mark price (the price its own 24h change is computed from).
    pub last: f64,
    /// The exchange's 24h reference: open of its rolling 24h window (Binance `o`, OKX
    /// `open24h`), price 24 hours ago (Bybit `prevPrice24h`) or Hyperliquid `prevDayPx`.
    pub reference: Option<f64>,
    /// The exchange's 24h change, as a fraction (0.0123 = +1.23 %).
    pub change: Option<f64>,
    pub high: Option<f64>,
    pub low: Option<f64>,
    /// 24h volume in the base asset.
    pub base_volume: Option<f64>,
    /// 24h volume in the quote currency (turnover), when the exchange reports it.
    pub quote_volume: Option<f64>,
    /// Exchange timestamp of the figures (ms), or receipt time when none is given.
    pub time: i64,
}
