//! The one HTTP client every venue shares. Requests go out only through a [`Gate`] permit.

use crate::error::{MarketError, Result};
use crate::ratelimit::Gate;
use reqwest::header::HeaderMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub const USER_AGENT: &str = concat!(
    "InstitutionalCharts/",
    env!("CARGO_PKG_VERSION"),
    " (open-source desktop charting)"
);

#[derive(Debug, Default)]
pub struct HttpStats {
    pub bytes_in: AtomicU64,
    pub network_errors: AtomicU64,
    pub http_errors: AtomicU64,
}

pub struct RawResponse {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl RawResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }

    pub fn json<T: serde::de::DeserializeOwned>(&self) -> Result<T> {
        serde_json::from_slice(&self.body).map_err(MarketError::decode)
    }

    pub fn text_snippet(&self) -> String {
        String::from_utf8_lossy(&self.body[..self.body.len().min(300)]).into_owned()
    }
}

pub struct Http {
    client: reqwest::Client,
    pub stats: HttpStats,
}

impl Http {
    pub fn new() -> Result<Http> {
        crate::install_crypto_provider();
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(20))
            .pool_idle_timeout(Duration::from_secs(60))
            .build()
            .map_err(MarketError::network)?;
        Ok(Http {
            client,
            stats: HttpStats::default(),
        })
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }

    /// Send `build()` once a permit of `weight` is granted. Transport failures (DNS, reset,
    /// timeout) are retried twice with backoff, each retry taking a fresh permit; any HTTP
    /// status is returned to the venue, which owns the meaning of its error codes.
    pub async fn send(
        &self,
        gate: &Gate,
        weight: u32,
        cancel: &CancellationToken,
        build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder,
    ) -> Result<RawResponse> {
        let mut attempt = 0u32;
        loop {
            let _permit = gate.acquire(weight, cancel).await?;
            let sent = tokio::select! {
                r = build(&self.client).send() => r,
                _ = cancel.cancelled() => return Err(MarketError::Cancelled),
            };
            let outcome = match sent {
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let headers = resp.headers().clone();
                    match resp.bytes().await {
                        Ok(body) => {
                            self.stats
                                .bytes_in
                                .fetch_add(body.len() as u64, Ordering::Relaxed);
                            if status >= 400 {
                                self.stats.http_errors.fetch_add(1, Ordering::Relaxed);
                            }
                            Ok(RawResponse {
                                status,
                                headers,
                                body: body.to_vec(),
                            })
                        }
                        Err(e) => Err(MarketError::network(e)),
                    }
                }
                Err(e) => Err(MarketError::network(e)),
            };
            match outcome {
                Err(MarketError::Network { message }) if attempt < 2 => {
                    self.stats.network_errors.fetch_add(1, Ordering::Relaxed);
                    tracing::warn!(gate = gate.name, %message, attempt, "transport error, retrying");
                    attempt += 1;
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(500 * 2u64.pow(attempt))) => {}
                        _ = cancel.cancelled() => return Err(MarketError::Cancelled),
                    }
                }
                Err(e) => {
                    if matches!(e, MarketError::Network { .. }) {
                        self.stats.network_errors.fetch_add(1, Ordering::Relaxed);
                    }
                    return Err(e);
                }
                Ok(r) => return Ok(r),
            }
        }
    }
}

/// Parse a decimal string or number field; exchanges send both.
pub fn num(v: &serde_json::Value) -> Option<f64> {
    match v {
        serde_json::Value::String(s) => s.parse().ok(),
        serde_json::Value::Number(n) => n.as_f64(),
        _ => None,
    }
}

pub fn int(v: &serde_json::Value) -> Option<i64> {
    match v {
        serde_json::Value::String(s) => s.parse().ok(),
        serde_json::Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        _ => None,
    }
}
