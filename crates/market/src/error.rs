use serde::Serialize;

/// Every failure a market-data call can end in. Serialized for the UI as
/// `{ kind, message, retryAfterMs? }`.
#[derive(Debug, Clone, thiserror::Error, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MarketError {
    /// The exchange asked us to slow down (429, OKX 50011, Bybit 10006). The request was
    /// not served; the gate is paused until `retry_after_ms` has passed.
    #[error("{exchange} rate limit reached; retrying is paused for {retry_after_ms} ms")]
    #[serde(rename_all = "camelCase")]
    RateLimited {
        exchange: String,
        retry_after_ms: u64,
    },
    /// The exchange blocked this IP (Binance 418, Bybit 403). Nothing is sent until the ban
    /// ends: hammering a banned endpoint only extends the ban.
    #[error("{exchange} has temporarily blocked requests from this network; retry in {retry_after_ms} ms")]
    #[serde(rename_all = "camelCase")]
    Banned {
        exchange: String,
        retry_after_ms: u64,
    },
    #[error("network error: {message}")]
    Network { message: String },
    #[error("HTTP {status}: {message}")]
    Http { status: u16, message: String },
    /// The exchange answered with an error code of its own.
    #[error("{exchange} error {code}: {message}")]
    Exchange {
        exchange: String,
        code: String,
        message: String,
    },
    #[error("unexpected response: {message}")]
    Decode { message: String },
    #[error("{message}")]
    Unsupported { message: String },
    #[error("unknown instrument {symbol} on {venue}")]
    UnknownInstrument { venue: String, symbol: String },
    /// Dropped before it was sent because no chart needs it any more.
    #[error("request cancelled")]
    Cancelled,
}

impl MarketError {
    pub fn decode(e: impl std::fmt::Display) -> Self {
        MarketError::Decode {
            message: e.to_string(),
        }
    }

    pub fn network(e: impl std::fmt::Display) -> Self {
        MarketError::Network {
            message: e.to_string(),
        }
    }

    /// Worth retrying soon (as opposed to a permanent refusal).
    pub fn is_transient(&self) -> bool {
        matches!(
            self,
            MarketError::RateLimited { .. }
                | MarketError::Network { .. }
                | MarketError::Http {
                    status: 500..=599,
                    ..
                }
        )
    }
}

pub type Result<T> = std::result::Result<T, MarketError>;
