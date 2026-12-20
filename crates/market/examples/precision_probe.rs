//! Live check of the exchange price rules against real exchange data (needs network).
//!
//!     cargo run -p institutionalcharts-market --example precision_probe [venue:SYMBOL ...]
//!
//! For each instrument: its price rule from the instrument list, then its latest 1-minute
//! candles (`limit` only, as the chart's tick lookup asks for them). Every open, high, low
//! and close the exchange printed must be a valid price under the rule, and the rule's
//! rounding must leave it unchanged. Prints the digits InstitutionalCharts shows at the last price.

use institutionalcharts_market::service::{HistoryRange, SeriesKey};
use institutionalcharts_market::*;

const DEFAULT: &[&str] = &[
    "binance_spot:BTCUSDT",
    "binance_spot:PEPEUSDT",
    "binance_usdm:ETHUSDT",
    "bybit_spot:SHIBUSDT",
    "bybit_linear:DOGEUSDT",
    "okx_spot:BTC-USDT",
    "okx_swap:PEPE-USDT-SWAP",
    "hyperliquid_perp:BTC",
    "hyperliquid_perp:ETH",
    "hyperliquid_perp:kPEPE",
    "hyperliquid_spot:@142",
    "hyperliquid_spot:PURR/USDC",
];

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let targets: Vec<String> = if args.is_empty() {
        DEFAULT.iter().map(|s| s.to_string()).collect()
    } else {
        args
    };
    let svc = MarketService::new()?;
    let mut failures = 0;
    for t in &targets {
        let Some((v, sym)) = t.split_once(':') else {
            continue;
        };
        let Some(venue) = VenueId::from_id(v) else {
            println!("{t}: unknown venue");
            continue;
        };
        let list = svc.instruments(venue).await?;
        let Some(inst) = list.iter().find(|i| i.symbol == sym) else {
            println!("{t}: not listed");
            failures += 1;
            continue;
        };
        let Some(rule) = inst.price_rule else {
            println!("{t}: no price rule");
            failures += 1;
            continue;
        };
        let key = SeriesKey {
            venue,
            symbol: sym.to_string(),
            tf: Timeframe::M1,
        };
        let h = svc
            .history(
                key,
                HistoryRange {
                    from: None,
                    to: None,
                    limit: Some(
                        std::env::var("PROBE_LIMIT")
                            .ok()
                            .and_then(|v| v.parse().ok())
                            .unwrap_or(500),
                    ),
                },
            )
            .await?;
        let mut checked = 0;
        let mut bad = Vec::new();
        for b in &h.bars {
            for p in [b.open, b.high, b.low, b.close] {
                checked += 1;
                if !rule.is_valid(p) || rule.round(p) != p {
                    bad.push(p);
                }
            }
        }
        let last = h.bars.last().map(|b| b.close).unwrap_or(f64::NAN);
        let d = rule.decimals_at(last) as usize;
        println!(
            "{t:<28} {rule:?}\n    bars {:>3}, prices {checked:>4}, off-grid {:>2}; last {last} -> shown {last:.d$} (step {})",
            h.bars.len(),
            bad.len(),
            rule.step_at(last)
        );
        if !bad.is_empty() {
            failures += 1;
            println!("    OFF-GRID: {:?}", &bad[..bad.len().min(8)]);
        }
    }
    println!("\n{} instruments, {failures} failing", targets.len());
    if failures > 0 {
        std::process::exit(1);
    }
    Ok(())
}
