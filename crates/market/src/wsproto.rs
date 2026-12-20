//! The WebSocket dialect of each endpoint: URL, subscribe frames, heartbeat, pacing and
//! payload parsing. The hub (`stream.rs`) is venue-neutral and asks this module.

use crate::model::{Bar, VenueId};
use crate::timeframe::Timeframe;
use crate::venues::{binance, bybit, hyperliquid, okx};
use serde_json::{json, Value};
use std::time::Duration;

/// One WebSocket endpoint. Hyperliquid serves perps and spot on one socket; every other
/// venue has its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Endpoint {
    Binance(VenueId),
    Bybit(VenueId),
    Okx(VenueId),
    Hyperliquid,
}

/// What a parsed frame meant.
pub enum Frame {
    Candles(Vec<(String, Bar, bool)>),
    /// The server rejected a subscription or reported an error.
    Error(String),
    /// Acks, pongs and other control traffic.
    Control,
}

impl Endpoint {
    pub fn of(venue: VenueId) -> Endpoint {
        use VenueId::*;
        match venue {
            BinanceSpot | BinanceUsdm | BinanceCoinm => Endpoint::Binance(venue),
            BybitSpot | BybitLinear | BybitInverse => Endpoint::Bybit(venue),
            OkxSpot | OkxSwap | OkxFutures => Endpoint::Okx(venue),
            HyperliquidPerp | HyperliquidSpot => Endpoint::Hyperliquid,
        }
    }

    pub fn name(self) -> String {
        match self {
            Endpoint::Binance(v) | Endpoint::Bybit(v) | Endpoint::Okx(v) => {
                v.display_name().to_string()
            }
            Endpoint::Hyperliquid => "Hyperliquid".into(),
        }
    }

    pub fn url(self) -> &'static str {
        match self {
            Endpoint::Binance(VenueId::BinanceSpot) => binance::SPOT_WS,
            Endpoint::Binance(VenueId::BinanceUsdm) => binance::USDM_WS,
            Endpoint::Binance(_) => binance::COINM_WS,
            Endpoint::Bybit(VenueId::BybitSpot) => bybit::WS_SPOT,
            Endpoint::Bybit(VenueId::BybitLinear) => bybit::WS_LINEAR,
            Endpoint::Bybit(_) => bybit::WS_INVERSE,
            Endpoint::Okx(_) => okx::WS_BUSINESS,
            Endpoint::Hyperliquid => hyperliquid::WS,
        }
    }

    /// The id a topic carries in frames, so pushes can be routed back to it.
    pub fn topic_id(self, venue: VenueId, symbol: &str, tf: Timeframe) -> Option<String> {
        match self {
            Endpoint::Binance(_) => binance::stream_name(symbol, tf, venue),
            Endpoint::Bybit(_) => bybit::topic(symbol, tf, venue),
            Endpoint::Okx(_) => Some(format!("{}|{}", okx::channel(tf, venue)?, symbol)),
            Endpoint::Hyperliquid => {
                Some(format!("candle|{}|{}", symbol, tf.rest_interval(venue)?))
            }
        }
    }

    /// Topics per subscribe frame (Bybit spot allows 10 args; the rest is our own bound on
    /// frame size).
    fn batch(self) -> usize {
        match self {
            Endpoint::Binance(_) => 100,
            Endpoint::Bybit(_) => 10,
            Endpoint::Okx(_) => 50,
            Endpoint::Hyperliquid => 1,
        }
    }

    /// Spacing between frames we send. Binance spot drops a connection above 5 incoming
    /// messages / s (pongs included), futures above 10; Hyperliquid allows 2000 / min.
    pub fn send_spacing(self) -> Duration {
        match self {
            Endpoint::Binance(VenueId::BinanceSpot) => Duration::from_millis(300),
            Endpoint::Binance(_) => Duration::from_millis(150),
            Endpoint::Hyperliquid => Duration::from_millis(60),
            _ => Duration::from_millis(100),
        }
    }

    /// Subscribe (or unsubscribe) frames for `ids`, batched.
    pub fn control_frames(self, ids: &[String], subscribe: bool, next_id: &mut u64) -> Vec<String> {
        let mut out = Vec::new();
        for chunk in ids.chunks(self.batch()) {
            *next_id += 1;
            let frame = match self {
                Endpoint::Binance(_) => json!({
                    "method": if subscribe { "SUBSCRIBE" } else { "UNSUBSCRIBE" },
                    "params": chunk,
                    "id": *next_id,
                }),
                Endpoint::Bybit(_) => json!({
                    "req_id": next_id.to_string(),
                    "op": if subscribe { "subscribe" } else { "unsubscribe" },
                    "args": chunk,
                }),
                Endpoint::Okx(_) => json!({
                    "id": next_id.to_string(),
                    "op": if subscribe { "subscribe" } else { "unsubscribe" },
                    "args": chunk.iter().filter_map(|id| id.split_once('|')).map(|(ch, inst)| json!({"channel": ch, "instId": inst})).collect::<Vec<_>>(),
                }),
                Endpoint::Hyperliquid => {
                    let Some((coin, interval)) = chunk[0]
                        .strip_prefix("candle|")
                        .and_then(|r| r.rsplit_once('|'))
                    else {
                        continue;
                    };
                    json!({
                        "method": if subscribe { "subscribe" } else { "unsubscribe" },
                        "subscription": {"type": "candle", "coin": coin, "interval": interval},
                    })
                }
            };
            out.push(frame.to_string());
        }
        out
    }

    /// Our heartbeat frame and its period. Binance pings us (the client answers with
    /// pongs automatically), so it needs none.
    pub fn heartbeat(self) -> Option<(String, Duration)> {
        match self {
            Endpoint::Binance(_) => None,
            Endpoint::Bybit(_) => Some((r#"{"op":"ping"}"#.into(), Duration::from_secs(20))),
            Endpoint::Okx(_) => Some(("ping".into(), Duration::from_secs(20))),
            Endpoint::Hyperliquid => Some((r#"{"method":"ping"}"#.into(), Duration::from_secs(30))),
        }
    }

    /// Silence after which the connection is presumed dead and replaced. Every endpoint
    /// produces traffic well inside this (candle pushes, pongs to our pings, server pings).
    pub fn idle_timeout(self) -> Duration {
        match self {
            // Binance pings every 20 s (spot) / 3 min (futures) and pushes klines every 2 s.
            Endpoint::Binance(_) => Duration::from_secs(60),
            _ => Duration::from_secs(50),
        }
    }

    /// Most series one connection carries. Binance documents 1,024 streams per connection
    /// and Hyperliquid 1,000 subscriptions per IP; Bybit and OKX document no figure, so a
    /// conservative one is used. A subscription past it is refused, never sent.
    pub fn max_topics(self) -> usize {
        match self {
            Endpoint::Binance(_) => 1_000,
            Endpoint::Hyperliquid => 900,
            Endpoint::Bybit(_) | Endpoint::Okx(_) => 500,
        }
    }

    /// OKX allows 480 subscribe/unsubscribe operations per hour per connection.
    pub fn ops_per_hour(self) -> Option<usize> {
        matches!(self, Endpoint::Okx(_)).then_some(480)
    }

    pub fn parse(self, text: &str) -> Frame {
        if text == "pong" {
            return Frame::Control;
        }
        let Ok(v) = serde_json::from_str::<Value>(text) else {
            return Frame::Control;
        };
        match self {
            Endpoint::Binance(venue) => {
                if let Some(err) = v.get("error") {
                    return Frame::Error(err.to_string());
                }
                match binance::parse_ws(&v, venue) {
                    Some((s, i, bar, closed)) => Frame::Candles(vec![(
                        format!("{}@kline_{}", s.to_ascii_lowercase(), i),
                        bar,
                        closed,
                    )]),
                    None => Frame::Control,
                }
            }
            Endpoint::Bybit(venue) => {
                if v.get("success").and_then(Value::as_bool) == Some(false) {
                    return Frame::Error(
                        v.get("ret_msg").map(|m| m.to_string()).unwrap_or_default(),
                    );
                }
                let rows = bybit::parse_ws(&v, venue);
                if rows.is_empty() {
                    return Frame::Control;
                }
                Frame::Candles(
                    rows.into_iter()
                        .map(|(s, i, bar, closed)| (format!("kline.{i}.{s}"), bar, closed))
                        .collect(),
                )
            }
            Endpoint::Okx(venue) => {
                if v.get("event").and_then(Value::as_str) == Some("error") {
                    return Frame::Error(format!(
                        "{} {}",
                        v.get("code").map(|c| c.to_string()).unwrap_or_default(),
                        v.get("msg").map(|c| c.to_string()).unwrap_or_default()
                    ));
                }
                let rows = okx::parse_ws(&v, venue);
                if rows.is_empty() {
                    return Frame::Control;
                }
                Frame::Candles(
                    rows.into_iter()
                        .map(|(inst, bar_name, bar, closed)| {
                            (format!("candle{bar_name}|{inst}"), bar, closed)
                        })
                        .collect(),
                )
            }
            Endpoint::Hyperliquid => {
                if v.get("channel").and_then(Value::as_str) == Some("error") {
                    return Frame::Error(v.get("data").map(|d| d.to_string()).unwrap_or_default());
                }
                match hyperliquid::parse_ws(&v) {
                    Some((coin, interval, bar, closed)) => {
                        Frame::Candles(vec![(format!("candle|{coin}|{interval}"), bar, closed)])
                    }
                    None => Frame::Control,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn topic_ids_round_trip_through_parsing() {
        let e = Endpoint::of(VenueId::BinanceUsdm);
        let id = e
            .topic_id(VenueId::BinanceUsdm, "BTCUSDT", Timeframe::M1)
            .unwrap();
        let frame = r#"{"stream":"btcusdt@kline_1m","data":{"e":"kline","s":"BTCUSDT","k":{"t":1700000000000,"s":"BTCUSDT","i":"1m","o":"1","h":"2","l":"0.5","c":"1.5","v":"10","q":"15","x":false}}}"#;
        let Frame::Candles(rows) = e.parse(frame) else {
            panic!()
        };
        assert_eq!(rows[0].0, id);
        assert_eq!(rows[0].1.volume, 10.0);

        // COIN-M reports base volume from `q`.
        let e = Endpoint::of(VenueId::BinanceCoinm);
        let Frame::Candles(rows) = e.parse(frame) else {
            panic!()
        };
        assert_eq!(rows[0].1.volume, 15.0);

        let e = Endpoint::of(VenueId::BybitInverse);
        let id = e
            .topic_id(VenueId::BybitInverse, "BTCUSD", Timeframe::H1)
            .unwrap();
        let frame = r#"{"topic":"kline.60.BTCUSD","data":[{"start":1700000000000,"end":1700003599999,"interval":"60","open":"1","close":"1.5","high":"2","low":"0.5","volume":"5000","turnover":"0.3","confirm":true,"timestamp":1}],"ts":1,"type":"snapshot"}"#;
        let Frame::Candles(rows) = e.parse(frame) else {
            panic!()
        };
        assert_eq!(rows[0].0, id);
        assert_eq!(
            rows[0].1.volume, 0.3,
            "inverse volume is reported in base coin (turnover)"
        );
        assert!(rows[0].2);

        let e = Endpoint::of(VenueId::OkxSwap);
        let id = e
            .topic_id(VenueId::OkxSwap, "BTC-USDT-SWAP", Timeframe::D1)
            .unwrap();
        assert_eq!(id, "candle1Dutc|BTC-USDT-SWAP");
        let frame = r#"{"arg":{"channel":"candle1Dutc","instId":"BTC-USDT-SWAP"},"data":[["1700000000000","1","2","0.5","1.5","123","1.23","1845","0"]]}"#;
        let Frame::Candles(rows) = e.parse(frame) else {
            panic!()
        };
        assert_eq!(rows[0].0, id);
        assert_eq!(
            rows[0].1.volume, 1.23,
            "swap volume is reported in base currency (volCcy)"
        );

        let e = Endpoint::Hyperliquid;
        let id = e
            .topic_id(VenueId::HyperliquidPerp, "xyz:TSLA", Timeframe::M5)
            .unwrap();
        let frame = r#"{"channel":"candle","data":{"t":1700000000000,"T":1700000299999,"s":"xyz:TSLA","i":"5m","o":"1","c":"1.5","h":"2","l":"0.5","v":"3","n":4}}"#;
        let Frame::Candles(rows) = e.parse(frame) else {
            panic!()
        };
        assert_eq!(rows[0].0, id);
    }

    #[test]
    fn frames_respect_batch_limits() {
        let ids: Vec<String> = (0..25).map(|i| format!("kline.1.S{i}")).collect();
        let mut n = 0;
        let frames = Endpoint::of(VenueId::BybitSpot).control_frames(&ids, true, &mut n);
        assert_eq!(
            frames.len(),
            3,
            "Bybit spot takes at most 10 args per subscribe"
        );
        let frames = Endpoint::Hyperliquid.control_frames(&["candle|BTC|1m".into()], true, &mut n);
        assert_eq!(
            frames[0],
            r#"{"method":"subscribe","subscription":{"coin":"BTC","interval":"1m","type":"candle"}}"#
        );
    }
}
