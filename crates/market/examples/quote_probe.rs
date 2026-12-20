//! Diagnostic: watch N instruments of one venue through the ticker feeds and report how
//! many have figures after T seconds, with the requests and frames it cost.
//! `cargo run -p institutionalcharts-market --example quote_probe -- binance_usdm 300 15 [staged]`
//! `staged` first watches one instrument for 4 s, as a small list does before a big one.
use institutionalcharts_market::tickers::TickerEvent;
use institutionalcharts_market::{MarketService, VenueId};
use std::collections::HashSet;
use std::time::{Duration, Instant};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let venue = VenueId::from_id(args.get(1).map_or("binance_usdm", |s| s)).ok_or("venue")?;
    let n: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(300);
    let secs: u64 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(15);
    let svc = MarketService::new()?;
    let list = svc.instruments(venue).await?;
    let before = svc.net_stats();
    let mut events = svc.tickers.events();
    let want: Vec<(VenueId, String)> = list
        .iter()
        .take(n)
        .map(|i| (venue, i.symbol.clone()))
        .collect();
    if args.get(4).is_some_and(|a| a == "staged") {
        svc.tickers.watch(want.iter().take(1).cloned());
        tokio::time::sleep(Duration::from_secs(4)).await;
    }
    let refused = svc.tickers.watch(want.clone());
    let mut seen = HashSet::new();
    let t0 = Instant::now();
    let mut marks = vec![1u64, 3, 5, secs];
    marks.dedup();
    for m in marks {
        let until = t0 + Duration::from_secs(m);
        while let Ok(Ok(ev)) = tokio::time::timeout_at(until.into(), events.recv()).await {
            if let TickerEvent::Tickers(rows) = ev {
                for (_, s, _) in rows.iter() {
                    seen.insert(s.clone());
                }
            }
        }
        let s = svc.net_stats();
        let reqs: u64 = s.gates.iter().map(|g| g.requests).sum::<u64>()
            - before.gates.iter().map(|g| g.requests).sum::<u64>();
        println!(
            "{m:>3}s: {}/{} with figures | REST requests {reqs} | {:?}",
            seen.len(),
            want.len() - refused.len(),
            s.tickers
        );
    }
    let missing: Vec<_> = want
        .iter()
        .filter(|(_, s)| !seen.contains(s))
        .map(|(_, s)| s.as_str())
        .take(8)
        .collect();
    println!("missing (first 8): {missing:?}; refused {}", refused.len());
    Ok(())
}
