//! Watchlist quotes: the exchanges' own 24h tickers from their purpose-built ticker feeds
//! (see `institutionalcharts_market::tickers`), relayed to the window in one batch every 300 ms.
//! No candles and no history requests are used for watchlists.

use institutionalcharts_market::tickers::TickerEvent;
use institutionalcharts_market::{MarketService, StreamStatus, Ticker, VenueId};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::sync::broadcast::error::RecvError;

const FLUSH_EVERY: Duration = Duration::from_millis(300);

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum QuoteMsg {
    #[serde(rename_all = "camelCase")]
    Ticker { instrument: String, ticker: Ticker },
    /// Connection state of a venue's ticker feed.
    #[serde(rename_all = "camelCase")]
    Status { venue: String, status: StreamStatus },
}

pub struct QuoteBoard {
    market: Arc<MarketService>,
    pending: Arc<Mutex<HashMap<String, QuoteMsg>>>,
    listener: Arc<Mutex<Option<Channel<Vec<QuoteMsg>>>>>,
    started: Mutex<bool>,
}

pub fn parse_key(key: &str) -> Option<(VenueId, String)> {
    let (venue, symbol) = key.split_once(':')?;
    if symbol.is_empty() {
        return None;
    }
    Some((VenueId::from_id(venue)?, symbol.to_string()))
}

impl QuoteBoard {
    pub fn new(market: Arc<MarketService>) -> Arc<QuoteBoard> {
        Arc::new(QuoteBoard {
            market,
            pending: Arc::new(Mutex::new(HashMap::new())),
            listener: Arc::new(Mutex::new(None)),
            started: Mutex::new(false),
        })
    }

    /// The window that receives quote batches (a reload replaces it).
    pub fn listen(&self, channel: Channel<Vec<QuoteMsg>>) {
        *self.listener.lock().unwrap() = Some(channel);
        let mut started = self.started.lock().unwrap();
        if *started {
            return;
        }
        *started = true;
        // Coalesce: the newest ticker per instrument and status per venue wins.
        let mut events = self.market.tickers.events();
        let pending = self.pending.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                match events.recv().await {
                    Ok(TickerEvent::Tickers(rows)) => {
                        let mut p = pending.lock().unwrap();
                        for (venue, symbol, t) in rows.iter() {
                            let instrument = format!("{}:{symbol}", venue.id());
                            p.insert(
                                instrument.clone(),
                                QuoteMsg::Ticker {
                                    instrument,
                                    ticker: *t,
                                },
                            );
                        }
                    }
                    Ok(TickerEvent::Status(venue, status)) => {
                        pending.lock().unwrap().insert(
                            format!("status:{}", venue.id()),
                            QuoteMsg::Status {
                                venue: venue.id().to_string(),
                                status,
                            },
                        );
                    }
                    Err(RecvError::Lagged(n)) => tracing::warn!(n, "watchlist quotes lagged"),
                    Err(RecvError::Closed) => break,
                }
            }
        });
        let pending = self.pending.clone();
        let listener = self.listener.clone();
        tauri::async_runtime::spawn(async move {
            let mut tick = tokio::time::interval(FLUSH_EVERY);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                let batch: Vec<QuoteMsg> = {
                    let mut p = pending.lock().unwrap();
                    if p.is_empty() {
                        continue;
                    }
                    p.drain().map(|(_, v)| v).collect()
                };
                let ch = listener.lock().unwrap().clone();
                if let Some(ch) = ch {
                    if ch.send(batch).is_err() {
                        *listener.lock().unwrap() = None;
                    }
                }
            }
        });
    }

    /// Watch exactly `instruments` (the window sends its whole set). Returns the ones that
    /// cannot be streamed (unknown, or over a connection's topic limit).
    pub fn set(&self, instruments: Vec<String>) -> Vec<String> {
        let mut refused = Vec::new();
        let mut want = Vec::new();
        for key in instruments {
            match parse_key(&key) {
                Some(k) => want.push(k),
                None => refused.push(key),
            }
        }
        for (v, s) in self.market.tickers.watch(want) {
            refused.push(format!("{}:{s}", v.id()));
        }
        refused
    }
}
