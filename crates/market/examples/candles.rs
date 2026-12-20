//! Print an instrument's 1-minute candles over a time window as JSON lines (needs network),
//! for checking app behaviour (alert triggers) against the exchange's own record.
//!
//!     cargo run -p institutionalcharts-market --example candles -- venue:SYMBOL FROM_MS TO_MS
//!
//! Each line: {"time":…,"open":…,"high":…,"low":…,"close":…}. `time` is the open time.

use institutionalcharts_market::service::{HistoryRange, SeriesKey};
use institutionalcharts_market::*;

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (Some(target), Some(from), Some(to)) = (args.first(), args.get(1), args.get(2)) else {
        eprintln!("usage: candles venue:SYMBOL FROM_MS TO_MS");
        std::process::exit(2);
    };
    let (v, symbol) = target.split_once(':').expect("venue:SYMBOL");
    let venue = VenueId::from_id(v).expect("known venue");
    let svc = MarketService::new()?;
    let key = SeriesKey {
        venue,
        symbol: symbol.to_string(),
        tf: Timeframe::M1,
    };
    let h = svc
        .history(
            key,
            HistoryRange {
                from: from.parse().ok(),
                to: to.parse().ok(),
                limit: None,
            },
        )
        .await?;
    for b in h.bars {
        println!(
            "{{\"time\":{},\"open\":{},\"high\":{},\"low\":{},\"close\":{}}}",
            b.time, b.open, b.high, b.low, b.close
        );
    }
    Ok(())
}
