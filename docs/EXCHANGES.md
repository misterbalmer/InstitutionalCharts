# Exchanges, markets and data sources

InstitutionalCharts uses only the exchanges' **public, unauthenticated** market-data APIs. It
sends no API key, account or personal data. Every request goes from the user's own
computer directly to the exchange.

## Market matrix

| Venue id | Exchange · market | Instruments | REST candles | Live candles (WebSocket) | Page size | History available |
|---|---|---|---|---|---|---|
| `binance_spot` | Binance Spot | `GET data-api.binance.vision/api/v3/exchangeInfo` | `/api/v3/klines` | `data-stream.binance.vision/stream` (`<sym>@kline_<i>`) | 1,000 | From listing (BTCUSDT: 17 Aug 2017) |
| `binance_usdm` | Binance USDⓈ-M futures (perpetual + quarterly) | `fapi.binance.com/fapi/v1/exchangeInfo` | `/fapi/v1/klines` | `fstream.binance.com` | 1,000 | From listing (first: 8 Sep 2019) |
| `binance_coinm` | Binance COIN-M futures (perpetual + quarterly) | `dapi.binance.com/dapi/v1/exchangeInfo` | `/dapi/v1/klines` | `dstream.binance.com` | 1,000 | From listing (first: 11 Aug 2020) |
| `bybit_spot` | Bybit spot | `api.bybit.com/v5/market/instruments-info` | `/v5/market/kline` | `stream.bybit.com/v5/public/spot` | 1,000 | From listing (5 Jul 2021) |
| `bybit_linear` | Bybit USDT/USDC perpetuals + dated futures | same, `category=linear` | same | `…/v5/public/linear` | 1,000 | From listing (BTCUSDT: 25 Mar 2020) |
| `bybit_inverse` | Bybit inverse perpetuals + futures | same, `category=inverse` | same | `…/v5/public/inverse` | 1,000 | From listing (14 Nov 2018) |
| `okx_spot` | OKX spot | `openapi.okx.com/api/v5/public/instruments` | `/api/v5/market/candles` (recent) + `/history-candles` | `ws.okx.com/ws/v5/business` | 300 | From listing (BTC-USDT: 11 Jan 2018) |
| `okx_swap` | OKX perpetual swaps (linear + inverse) | same, `instType=SWAP` | same | same | 300 | From listing (1 Jan 2020) |
| `okx_futures` | OKX expiry futures | same, `instType=FUTURES` | same | same | 300 | From listing |
| `hyperliquid_perp` | Hyperliquid perpetuals, including HIP-3 builder markets | `api.hyperliquid.xyz/info` `allPerpMetas` | `/info` `candleSnapshot` | `api.hyperliquid.xyz/ws` (`candle`) | 5,000 | **The most recent 5,000 candles per timeframe only** |
| `hyperliquid_spot` | Hyperliquid spot | `/info` `spotMeta` | same | same | 5,000 | Same 5,000-candle limit |

**Timeframes:** only those the exchange publishes are shown (ADR-4 in
[ARCHITECTURE.md](ARCHITECTURE.md)). No candle is built or interpolated by the app.
Typically: 1m–30m, 1h–12h, 1D, 3D (where offered), 1W, 1M.

**History limits shown to users:** the symbol's history note appears in the
"start of history reached" message:
* Hyperliquid: "serves only the most recent 5,000 candles of each timeframe". 1h
  candles reach back about 7 months, 1m candles about 3.5 days. Older data exists only in
  Hyperliquid's S3 node archives, which InstitutionalCharts does not use.
* Hyperliquid 1D BTC: the first candles (from 19 Aug 2020) are zero-volume reference
  prices published by the exchange before trading began. They are shown as published.

**Verified live:** for every venue, history was
walked to its start and compared row for row with the raw responses, with zero gaps,
duplicates or dropped bars.

## Rate limits (what InstitutionalCharts allows itself)

Each gate is set **below** the published limit. A 429/418, a `Retry-After`, or Binance's
`X-MBX-USED-WEIGHT-*` headers near the limit pause that gate early.

| Gate | Published limit (per IP) | InstitutionalCharts budget |
|---|---|---|
| Binance Spot (`data-api.binance.vision`) | 6,000 weight / min | 1,200 weight / min, 4 concurrent |
| Binance Futures (fapi, dapi) | 2,400 weight / min | 1,000 weight / min, 4 concurrent |
| Bybit | 600 requests / 5 s | 100 requests / 5 s, 4 concurrent |
| OKX candles | 40 / 2 s | 16 / 2 s |
| OKX history-candles | 20 / 2 s | 8 / 2 s |
| OKX instruments | 20 / 2 s | 6 / 2 s |
| Hyperliquid `/info` | 1,200 weight / min (candleSnapshot: 20 + 1 per 60 rows) | 600 weight / min, 3 concurrent |

WebSocket limits respected:
* subscriptions are batched per frame (Binance 100, Bybit 10, OKX 50, Hyperliquid 1) and
  paced (300/150/60/100 ms);
* OKX's 480 subscribe/unsubscribe operations per hour per connection are budgeted;
* heartbeats are sent at each exchange's interval (Bybit and OKX 20 s, Hyperliquid 30 s);
* one connection per endpoint is shared by all charts and alerts. Watchlists use the
  ticker feeds below (at most one connection per market, one for all of OKX and one for
  Hyperliquid), only while a watchlist panel is open.

## Watchlist tickers (exchange-native 24h figures)

Watchlists show each exchange's own 24h ticker, from the feed it publishes for that
purpose. No candles and no history are requested. Researched in the official
documentation and checked live on 2026-12-07.

| Exchange | Feed | Figures for instruments that are not trading | Requests |
|---|---|---|---|
| Binance spot, USDⓈ-M, COIN-M | `!miniTicker@arr` on `data-stream.binance.vision`, `fstream.binance.com/market`, `dstream.binance.com`: every symbol that changed, once a second | 24hr ticker REST snapshot when the connection opens. Every symbol's latest figures are then kept, so symbols added later need no request. | Spot `GET /api/v3/ticker/24hr?type=MINI` (weight 2 for ≤20 symbols, 40 for ≤100, 80 for all). `GET /fapi/v1/ticker/24hr` and `/dapi/v1/ticker/24hr` (all symbols, weight 40 each, measured from `X-MBX-USED-WEIGHT-1M`). At most one futures snapshot a minute. |
| Bybit spot, linear, inverse | `tickers.{symbol}`: snapshot on subscribe, then deltas (spot: snapshots) | the subscribe snapshot | none; subscribe frames of 10 topics, 150 ms apart |
| OKX spot, swaps, futures | `tickers` channel per `instId` on `ws.okx.com/ws/v5/public` (an instType-wide subscription is rejected, error 60018) | pushed on subscribe, including instruments without trades | none; frames of 50, the 480 operations / hour / connection budget kept |
| Hyperliquid perps, spot | `pac` / `sac`: every asset context of every dex in one subscription (base64 + raw DEFLATE), a snapshot then diffs about every 3 s | the first message | `allPerpMetas` (weight 20) to name `pac` positions, at most once a minute |

What each column shows:

| | Binance | Bybit | OKX | Hyperliquid |
|---|---|---|---|---|
| Last | `c` | `lastPrice` | `last` | `markPx` (mark price, no last trade is published in asset contexts) |
| 24h reference | `o` (open of the rolling 24h) | `prevPrice24h` | `open24h` | `prevDayPx` |
| Chg% 24h | `(c − o) / o` | `price24hPcnt` | `(last − open24h) / open24h` | `(markPx − prevDayPx) / prevDayPx` |
| 24h high / low | `h` / `l` | `highPrice24h` / `lowPrice24h` | `high24h` / `low24h` | not published (shown as —) |
| Volume (base) | `v` (COIN-M: `q`) | `volume24h` (inverse: `turnover24h`) | spot `vol24h`, derivatives `volCcy24h` | `dayBaseVlm` |
| Turnover (quote) | `q` (COIN-M: not published) | `turnover24h` (inverse: `volume24h`, USD) | spot `volCcy24h`, derivatives not published | `dayNtlVlm` |

Hyperliquid's `prevDayPx` is not described in its documentation. Compared live, it
matches neither the UTC-day open nor the trade price 24 hours earlier. It is the
reference Hyperliquid itself uses for 24h change, so the column is labelled as its
24h change against the previous-day price.

Measured (`quote_probe`, 300 instruments per venue, 2026-12-07): every venue had
figures for all watched instruments within 3 s (Bybit spot and linear: 10 s, paced by
the 10-topic frames). The REST cost was one request on Binance and Hyperliquid perps
and none elsewhere.

## Price precision (what prices are valid, and how they are shown)

InstitutionalCharts follows each exchange's own price grid everywhere a price appears or is entered:
the watchlist, the chart axis, alert levels picked on the chart, the alert editor (its step,
its digits and its validation), the stored alert level and the alert engine's comparison.

| Exchange | Rule | Source field |
|---|---|---|
| Binance (spot, USDⓈ-M, COIN-M) | multiples of the tick size | `exchangeInfo` → `PRICE_FILTER.tickSize` |
| Bybit V5 | multiples of the tick size | `instruments-info` → `priceFilter.tickSize` |
| OKX V5 | multiples of the tick size | `instruments` → `tickSz` |
| Hyperliquid | at most 5 significant figures and at most `MAX_DECIMALS − szDecimals` decimals (6 for perps, 8 for spot); integers always valid | `allPerpMetas` / `spotMeta` → `szDecimals` |

Hyperliquid's rule is quoted from its documentation, "Tick and lot size": "Prices can have up to
5 significant figures, but no more than `MAX_DECIMALS - szDecimals` decimal places where
`MAX_DECIMALS` is 6 for perps and 8 for spot", and "Integer prices are always allowed,
regardless of the number of significant figures." Its tick therefore depends on the price:
1 at 47,673, 0.1 at 1,457.2, 0.0001 at 1.2345.

The rule travels with each instrument as `priceRule` (`crates/market/src/precision.rs`, mirrored
in `app/src/format.ts`, both tested with the documentation's examples). Prices are shown with
exactly the exchange's digits, trailing zeros included. A price picked on the chart starts at
the nearest valid price. A typed alert price snaps to the nearest valid price. The backend
refuses an invalid level and stores the canonical value, so the engine compares exact exchange
prices. Alert levels stored by earlier builds are moved to the nearest valid price at start
(logged). On a Hyperliquid chart the axis takes its tick from the latest 1-minute close, and a
whole-number tick reads without decimals (`50,029`, as the exchange quotes it). In the alert
editor the steppers move by the tick at the current price. On Hyperliquid, stepping down from
a power of ten moves by that price's step (10000 → 9999), which is also a valid price.

## API references

* Binance Spot market data: <https://developers.binance.com/docs/binance-spot-api-docs/rest-api/market-data-endpoints>
  · limits <https://developers.binance.com/docs/binance-spot-api-docs/rest-api/limits>
  · streams <https://developers.binance.com/docs/binance-spot-api-docs/web-socket-streams>
* Binance USDⓈ-M: <https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Kline-Candlestick-Data>
* Binance COIN-M: <https://developers.binance.com/docs/derivatives/coin-margined-futures/market-data/rest-api/Kline-Candlestick-Data>
* Bybit v5: <https://bybit-exchange.github.io/docs/v5/market/kline>
  · <https://bybit-exchange.github.io/docs/v5/market/instrument>
  · <https://bybit-exchange.github.io/docs/v5/rate-limit>
  · <https://bybit-exchange.github.io/docs/v5/websocket/public/kline>
* OKX v5: <https://www.okx.com/docs-v5/en/#public-data-rest-api-get-candlesticks>
  (and `get-candlesticks-history`, `get-instruments`, `ws-candlesticks-channel`)
* Hyperliquid: <https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint>
  · <https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits>
  · <https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket/subscriptions>

* Watchlist tickers:
  Binance spot streams <https://developers.binance.com/docs/binance-spot-api-docs/web-socket-streams>
  (All Market Mini Tickers Stream) and market data endpoints (24hr ticker price change statistics, above)
  · USDⓈ-M <https://developers.binance.com/docs/derivatives/usds-margined-futures/websocket-market-streams/All-Market-Mini-Tickers-Stream>
  · COIN-M <https://developers.binance.com/docs/derivatives/coin-margined-futures/websocket-market-streams/All-Market-Mini-Tickers-Stream>
  · Bybit <https://bybit-exchange.github.io/docs/v5/websocket/public/ticker>
  · OKX <https://www.okx.com/docs-v5/en/> (WebSocket `tickers` channel, `GET /api/v5/market/tickers`)
  · Hyperliquid WebSocket subscriptions (above).

## Market-data terms (research, not legal advice)

Reviewed December 2026. Summary: **personal, non-commercial use by each user, fetched
by that user, is what the terms allow.** InstitutionalCharts is built for exactly that use:

* no server;
* no redistribution of data between users;
* no fees, ads or data sales;
* no exchange logos;
* a visible notice in the app (InstitutionalCharts panel → Market data).

| Exchange | Document | What it says (relevant parts) |
|---|---|---|
| OKX | [API Agreement](https://www.okx.com/en-us/help/okx-api-agreement), US version, last updated 28 Jul 2026 | Applies to public endpoints "whether accessed with or without authentication". Market Data may be used "solely for your own personal, non-commercial trading and account management purposes". It is prohibited to "redistribute, publish, display, or otherwise make Market Data available to any third party" or to build a "competing data product, market data service, … price feed, or analytics platform" without written consent. Scraping must not exceed "what is reasonably necessary for your personal trading use". |
| Binance (spot via `data-api.binance.vision`) | [Binance Vision Dataset Terms](https://data.binance.vision/Binance_Vision-Terms_of_Use.pdf), v1.0, 26 Aug 2026 | Data from "data.binance.vision and associated endpoints" is licensed **CC BY-NC-SA 4.0**. Commercial use needs an enterprise licence. Redistributed derivative works need attribution to Binance Vision under the same licence. Rate limits must be obeyed. The name "Binance" must not be used "to market … consumer-facing software". |
| Binance (futures) | Binance Terms of Use | The terms page could not be read automatically; **not reviewed**. |
| Bybit | [API Terms & Conditions](https://bybit.nl/en/help-center/article/API-Terms) | Excerpts seen in search results: "You or your API Client shall not commercially exploit the APIs". Benchmarking or monitoring use is prohibited. **The full text could not be retrieved; not fully reviewed.** |
| Hyperliquid | hyperliquid.xyz/terms | Returned HTTP 403 to automated retrieval; **not reviewed**. |

Consequences for the project:

1. **InstitutionalCharts must stay non-commercial** in how it uses data: no paid tier, no
   hosted relay, no selling of data or "signals" built on it. A commercial fork would
   need data licences from the exchanges.
2. **No cache sharing:** caches stay on each user's machine. Never add a feature that
   uploads candles to a shared server.
3. **Branding:** exchange names appear only to identify the data source, with a
   non-affiliation statement. Do not use exchange names or logos in marketing (Binance
   §8.3, OKX §9.5).
4. The unread terms (Bybit in full, Hyperliquid, Binance futures) **should be reviewed
   by a person** before a public release.
