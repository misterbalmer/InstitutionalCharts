//! Live end-to-end probe against the real public APIs (not run in CI: it needs network).
//!
//!     cargo run -p institutionalcharts-market --example live_probe [venue-id ...]
//!
//! For each venue: instruments; the first 1m screen; a 1D walk back to the first candle the
//! exchange has; a deep 1m walk across page boundaries; and live 1m candles over WebSocket.
//! Every series is checked for order, duplicates, grid alignment and gaps; nothing is
//! "repaired". Ends with the request and weight accounting of every rate gate.

use institutionalcharts_market::venues::{fmt_date, now_ms};
use institutionalcharts_market::*;
use std::time::Duration;

fn check(name: &str, bars: &[Bar], tf: Timeframe) -> (usize, usize) {
    let step = tf.nominal_ms();
    let mut gaps = 0;
    let mut missing = 0;
    for w in bars.windows(2) {
        assert!(
            w[1].time > w[0].time,
            "{name}: not strictly ascending at {}",
            w[0].time
        );
        if tf.epoch_aligned() {
            let d = w[1].time - w[0].time;
            assert_eq!(d % step, 0, "{name}: off-grid step {d}");
            if d > step {
                gaps += 1;
                missing += (d / step - 1) as usize;
            }
        }
    }
    for b in bars {
        assert!(b.is_valid(), "{name}: invalid bar {b:?}");
    }
    (gaps, missing)
}

async fn probe(
    svc: &std::sync::Arc<MarketService>,
    venue: VenueId,
    symbol: Option<&str>,
) -> Result<()> {
    println!("\n=== {} ({}) ===", venue.display_name(), venue.id());
    let list = svc.instruments(venue).await?;
    let symbol = match symbol {
        Some(s) => s.to_string(),
        None => list
            .iter()
            .find(|i| i.base == "BTC")
            .or(list.first())
            .map(|i| i.symbol.clone())
            .unwrap_or_default(),
    };
    let inst = list.iter().find(|i| i.symbol == symbol).cloned();
    println!(
        "instruments: {}; {} -> {:?}",
        list.len(),
        symbol,
        inst.as_ref().map(|i| (&i.display, i.kind, i.price_rule))
    );
    if inst.is_none() {
        println!("!! symbol not listed");
    }

    let key = |tf| SeriesKey {
        venue,
        symbol: symbol.clone(),
        tf,
    };

    // First screen.
    let t = std::time::Instant::now();
    let h = svc
        .history(
            key(Timeframe::M1),
            HistoryRange {
                limit: Some(500),
                ..Default::default()
            },
        )
        .await?;
    let (g, m) = check("1m first", &h.bars, Timeframe::M1);
    let last = h.bars.last().map(|b| b.time).unwrap_or(0);
    println!(
        "1m first screen: {} bars in {} ms, newest {} s old, gaps {g} ({m} missing minutes), exhausted {}",
        h.bars.len(),
        t.elapsed().as_millis(),
        (now_ms() - last) / 1000,
        h.exhausted
    );

    // Deep 1m walk across page boundaries, ending 2 days ago.
    let to = now_ms() - 2 * 86_400_000;
    let t = std::time::Instant::now();
    let h = svc
        .history(
            key(Timeframe::M1),
            HistoryRange {
                to: Some(to),
                limit: Some(4_000),
                ..Default::default()
            },
        )
        .await?;
    let (g, m) = check("1m deep", &h.bars, Timeframe::M1);
    println!(
        "1m deep walk to {}: {} bars in {} ms, gaps {g} ({m} missing), newest<=to {}, exhausted {}",
        fmt_date(to),
        h.bars.len(),
        t.elapsed().as_millis(),
        h.bars.last().is_none_or(|b| b.time <= to),
        h.exhausted
    );

    // 1D to genesis (bounded by MAX_BARS_PER_CALL; walk until exhausted).
    let t = std::time::Instant::now();
    let mut all: Vec<Bar> = Vec::new();
    let mut to = None;
    let mut calls = 0;
    let exhausted = loop {
        calls += 1;
        let h = svc
            .history(
                key(Timeframe::D1),
                HistoryRange {
                    to,
                    limit: Some(2_000),
                    ..Default::default()
                },
            )
            .await?;
        let mut bars = h.bars;
        if let Some(first) = all.first() {
            assert!(
                bars.last().is_none_or(|b| b.time < first.time),
                "overlap between calls"
            );
        }
        let oldest = bars.first().map(|b| b.time);
        bars.extend(all);
        all = bars;
        if h.exhausted || oldest.is_none() || calls > 20 {
            break h.exhausted;
        }
        to = oldest.map(|o| o - 1);
    };
    let (g, m) = check("1D", &all, Timeframe::D1);
    println!(
        "1D to genesis: {} bars in {calls} calls / {} ms, first {} , gaps {g} ({m} missing days), exhausted {exhausted}",
        all.len(),
        t.elapsed().as_millis(),
        all.first().map(|b| fmt_date(b.time)).unwrap_or_default()
    );

    // Live.
    let Some((mut sub, _, status)) = svc.hub.subscribe(key(Timeframe::M1)) else {
        println!("!! no stream for this series");
        return Ok(());
    };
    println!("stream status at subscribe: {status:?}");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
    let mut n = 0;
    let mut statuses = vec![];
    let mut sample = None;
    while let Ok(Ok(ev)) = tokio::time::timeout_at(deadline, sub.rx.recv()).await {
        match ev {
            StreamEvent::Bar(u) => {
                n += 1;
                sample = Some(u);
                if n >= 6 {
                    break;
                }
            }
            StreamEvent::Status(s) => statuses.push(s),
        }
    }
    println!("live: {n} updates, statuses {statuses:?}, last {sample:?}");
    Ok(())
}

#[tokio::main]
async fn main() {
    let svc = MarketService::new().unwrap();
    let wanted: Vec<String> = std::env::args().skip(1).collect();
    let targets: &[(VenueId, Option<&str>)] = &[
        (VenueId::BinanceSpot, Some("BTCUSDT")),
        (VenueId::BinanceUsdm, Some("BTCUSDT")),
        (VenueId::BinanceCoinm, Some("BTCUSD_PERP")),
        (VenueId::BybitSpot, Some("BTCUSDT")),
        (VenueId::BybitLinear, Some("BTCUSDT")),
        (VenueId::BybitInverse, Some("BTCUSD")),
        (VenueId::OkxSpot, Some("BTC-USDT")),
        (VenueId::OkxSwap, Some("BTC-USDT-SWAP")),
        (VenueId::OkxFutures, None),
        (VenueId::HyperliquidPerp, Some("BTC")),
        (VenueId::HyperliquidPerp, Some("xyz:TSLA")),
        (VenueId::HyperliquidSpot, Some("@107")),
    ];
    let mut failures = 0;
    for (venue, sym) in targets {
        if !wanted.is_empty() && !wanted.iter().any(|w| w == venue.id()) {
            continue;
        }
        if let Err(e) = probe(&svc, *venue, *sym).await {
            failures += 1;
            println!("!! {} failed: {e}", venue.id());
        }
    }
    let stats = svc.net_stats();
    println!("\n=== accounting ===");
    for g in &stats.gates {
        println!(
            "{:<18} requests {:>4}  weight {:>5}  in-window {:>5}/{:<5}  throttled {:>3}  429s {}",
            g.name, g.requests, g.weight, g.used, g.capacity, g.throttled_waits, g.rate_limited
        );
    }
    println!(
        "bytes in {} KiB, network errors {}, http errors {}, dropped bars {}, history calls {}",
        stats.bytes_in / 1024,
        stats.network_errors,
        stats.http_errors,
        stats.dropped_bars,
        stats.history_calls
    );
    println!("streams {:?}", stats.streams);
    println!("failures: {failures}");
}
