# Contributing

Thank you for helping. A few rules keep InstitutionalCharts trustworthy:

1. **Never fabricate data.** No interpolated, aggregated or "filled" candles. If an
   exchange does not publish something, the app says so.
2. **Respect the exchanges.**
   * Every new request goes through a rate `Gate` set below the published limit.
   * Every candle stream goes through the shared `Hub`, and every watchlist ticker through
     `TickerFeeds`. Do not open sockets elsewhere.
   * Before building something custom, check the exchange's documentation for a
     purpose-built endpoint or stream, and cite it.
   * Cite the exchange documentation (with the date read) in the venue module.
3. **No telemetry, no accounts, no InstitutionalCharts server, no shared data caches** (see the
   terms section of docs/EXCHANGES.md).
4. **Vela changes** go in `vela/` only when unavoidable. Mark each modified file and list
   the change in `vela/INSTITUTIONALCHARTS-PATCHES.md`.

Before submitting a change:

```sh
npm run typecheck && npm test
cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
```

For exchange code, also run the live probe for the venues you touched
(`cargo run -p institutionalcharts-market --example live_probe -- <venue ids>`, and for watchlist
quotes `--example quote_probe -- <venue id> <count> <seconds>`) and include its summary
with the change.
