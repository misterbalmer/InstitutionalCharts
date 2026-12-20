//! InstitutionalCharts market data: instruments, candle history and live candles from the public
//! market-data APIs of Binance, Bybit, OKX and Hyperliquid. No keys, no accounts.

// Venue adapters are explicit about every input of a page request (venue, symbol,
// timeframe, cursor, size, cancellation, client); bundling them would hide nothing.
#![allow(clippy::too_many_arguments)]

pub mod error;
pub mod http;
pub mod levels;
pub mod model;
pub mod precision;
pub mod ratelimit;
pub mod service;
pub mod stream;
pub mod tickers;
pub mod timeframe;
pub mod venues;
pub mod wsproto;

pub use error::{MarketError, Result};
pub use model::{Bar, BarUpdate, Exchange, Instrument, MarketKind, Ticker, VenueId};
pub use precision::PriceRule;
pub use service::{History, HistoryRange, MarketService, NetStats, SeriesKey};
pub use stream::{StreamEvent, StreamStatus, Subscription};
pub use timeframe::Timeframe;

/// Select the `ring` TLS backend for rustls once per process (reqwest and tungstenite
/// both use the process default).
pub fn install_crypto_provider() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        // rustls 0.23.48 deprecates `ring` for lacking post-quantum key exchange. Only
        // public market data crosses these connections, and `ring` keeps the Windows and
        // macOS builds free of the cmake/nasm toolchain aws-lc-rs needs (see docs/adr).
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}
