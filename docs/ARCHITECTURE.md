# Architecture

InstitutionalCharts is a desktop app: a Rust process owns the network, the data and the alerts,
and a system webview shows the charts. There is no InstitutionalCharts server.

```
┌──────────────────────── webview (TypeScript) ─────────────────────────┐
│ Vela workspace (charts, indicators, drawings UI)                      │
│ app/src: VenueProvider ×11 · drawings sync · alerts / watchlist /     │
│          settings panels · alert lines layer · status                 │
└──────────────── Tauri IPC (commands + per-subscription channels) ─────┘
┌──────────────────────── Rust process ─────────────────────────────────┐
│ src-tauri: commands · AlertService · tray · window · logging          │
│ crates/market: MarketService ─ REST venues (rate gates) ─ history walk│
│                Hub ─ one WebSocket actor per exchange endpoint        │
│ crates/alerts: alert engine (sorted level books, O(log n) per tick)   │
│ crates/store:  SQLite (WAL) — settings, workspace, drawings, alerts,  │
│                trigger history, last prices                           │
└───────────────────────────────────────────────────────────────────────┘
        │ HTTPS / WSS, public market-data endpoints only
   Binance · Bybit · OKX · Hyperliquid
```

## Data path

* **Instruments.** `MarketService::instruments(venue)` downloads the exchange's
  instrument list (cached in memory for 30 min and on disk for 6 h; when offline, the
  last list on disk is used). Each instrument is identified as `venue:SYMBOL`, for example
  `binance_usdm:BTCUSDT`. The venue id encodes exchange and market, so the same ticker
  on spot and futures, or on two exchanges, are distinct everywhere: symbol search
  badges, drawings, alerts and watchlists.
* **History.** The chart asks for a window (`getBars`) and then for older pages as the
  user scrolls left (`getHistoryPage`, the paging patch in `vela/INSTITUTIONALCHARTS-PATCHES.md`).
  `MarketService::history` walks the venue's native pages backwards. It coalesces
  identical concurrent requests, validates every bar (finite, `low ≤ open, close ≤ high`,
  volume ≥ 0, on the timeframe grid, sorted, unique) and reports `exhausted` **only**
  when the exchange said so: an empty answer before the instrument's listing, or
  Hyperliquid's 5,000-candle window ending. A failed request is an error, never "no more
  data", so a network fault cannot end history early.
* **Live.** `subscribe(venue, symbol, tf)` returns a stream from the `Hub`. The hub keeps
  one reference-counted topic per series and one WebSocket per exchange endpoint, shared
  by every chart and alert. Unused topics linger 20 s (switching back and
  forth costs nothing) and are then unsubscribed. Idle connections close after 30 s.
  Subscription frames are batched and paced to each exchange's limits. Heartbeats and an
  idle watchdog detect dead connections. Reconnects use jittered exponential back-off up
  to 30 s. After every (re)subscribe the last candles are re-read over REST, so a gap in
  the stream is filled from the exchange, never interpolated.
* **Watchlist quotes.** `TickerFeeds` (`crates/market/src/tickers.rs`) relays each
  exchange's own 24h ticker from its purpose-built feed, not candles: Binance
  `!miniTicker@arr` (one all-market stream per market), Bybit `tickers.{symbol}`, OKX
  `tickers`, Hyperliquid `pac`/`sac` (all asset contexts in one subscription). Binance's
  arrays carry only symbols that changed, so each connection first takes the documented
  24hr ticker REST snapshot and then keeps every symbol's latest figures. A symbol added
  later is served from them without another request. Bybit, OKX and Hyperliquid send
  every watched instrument's figures on subscribe. The window receives one batch every
  300 ms, and feeds run only while a watchlist panel is open. See docs/EXCHANGES.md.
* **Rate limits.** Every REST call passes a `Gate` (sliding windows plus a concurrency
  cap) set below the exchange's published limit. A 429/418, a `Retry-After`, or Binance's
  used-weight headers near the limit pause that gate. Measured usage is visible in the
  app (InstitutionalCharts panel → Network).

## Alerts

`AlertService` runs in the Rust process. It keeps one 1-minute candle stream per
instrument that has an enabled alert, shared with the charts through the hub. Each
candle update is a movement (previous price → high/low → close). An alert fires when the
movement passes its level (`from < L ≤ high` upwards, `from > L ≥ low` downwards). Brief
spikes inside a minute are therefore caught, which polling the last price would miss.
Levels are kept sorted per instrument, so a tick costs a binary search plus the levels
actually crossed: measured 140 ns per tick with 200,000 alerts.

When the app starts it reads the candles of the time it was not running: 1-minute
candles up to 3 days, 1-hour candles up to 90 days. Crossings found are reported once,
marked **late**. The window being hidden, minimized or showing another instrument
changes nothing: the window only displays alerts.

## AI assistants (MCP)

Optional, off by default (setting `settings.aiAccess`). The MCP server is the crate
`crates/mcp` (`institutionalcharts-mcp`), built on the official Rust SDK
([rmcp](https://github.com/modelcontextprotocol/rust-sdk), Apache-2.0). It holds the tools'
input types (their JSON Schemas are what clients see), the instructions, the socket
protocol and the presence client, and forwards each tool call to the running app. It runs
three ways, all reaching the same socket:

* **Claude Desktop:** the standalone `institutionalcharts-mcp` binary inside the app's
  Desktop Extension (`institutionalcharts.mcpb`, see Connect AI);
* **Claude Code and ChatGPT's desktop app:** `institutionalcharts --mcp` (the app's
  executable, stdio);
* **Gemini, Grok (only in a build with a relay):** inside the app, over Streamable HTTP,
  reached through the relay (see "Chat apps on the web").

No server process opens a window or the database:

```
AI client ──stdio, MCP──▶ institutionalcharts-mcp / --mcp ──one JSON line──▶ <data dir>/ai.sock
                          (crates/mcp/src/server.rs)        Unix socket    AiService (ai/service.rs)
                                                        0600 + same-uid check   │
                    candles: MarketService::history_uncoalesced ◀──────────────┤ tools.rs
            chart ops: Tauri event ai:request ─▶ app/src/ai-bridge.ts ─▶ Vela public API
                                                 ◀── command ai_reply ──
```

* **Tools (8):** `chart_get_context`, `chart_get_candles`, `chart_list_drawings`,
  `chart_drawing_tools`, `chart_find_candidates` (read only), `chart_open` (switches the
  active chart), `drawings_create`, `drawings_remove`. Their descriptions and the server
  instructions are the model's manual (`ai/mcp.rs`). The instructions stay under 1,900
  characters (a test in `crates/mcp/src/server.rs` enforces it): clients cut longer ones
  (Claude Code at 4,096), and the rules at the end were lost. Results are structured JSON
  with prices in the exchange's own format.
* **Switching the chart** (`chart_open`; Rust `open_chart` in `ai/tools.rs`, window side
  `open` in `ai-bridge.ts`; ADR-9):
  * **Checked first, nothing switched on a refusal:** the instrument is resolved against the
    exchange's list (an unknown one is refused with up to five close matches) and the
    timeframe must be one the exchange publishes (ADR-4); either refusal names the valid
    choices and carries the chart as it is.
  * **Native switch:** the window calls the active cell's own `setSymbol` / `setTimeframe`
    (`vela/src/workspace/ChartCell.ts:1277-1307`), the methods Vela's own symbol search and
    timeframe picker call (`workspace/VelaWorkspace.ts:688` and `:3084-3088`) and its plugin
    context exposes (`workspace/context.ts:73-74`). Charts linked to the active one
    follow through Vela's `propagateMarket` (`workspace/VelaWorkspace.ts:2987-3006`), as on
    any switch; the answer lists them in `alsoChanged` and tells the model to name them.
    Each instrument keeps its own drawings, as on a manual switch.
  * **Confirmation:** the answer comes only when the chart shows the asked market with its
    candles loaded. Vela's `EngineOrchestrator` mutates the market in place on every
    `setMarket`, and its `beginLoad` is transition-guarded
    (`vela/src/core/engine/EngineOrchestrator.ts:527-549`): a switch that supersedes one
    still loading (the timeframe right after the symbol) emits no second `load:start`, so
    `load:start` can carry the old timeframe. `load:end` and `data:unavailable` carry the
    market as it is when they fire. The bridge therefore records, per chart, the market the
    last load **ended** on (with its bar count) or was refused for, and never matches
    `load:start`. Rust polls the chart every 250 ms until that ended load matches the asked
    instrument and timeframe with bars, for at most 15 s, and the whole call is capped at
    30 s (inside the MCP process's 45 s). A source refusal fails at once, naming a fallback
    timeframe if Vela's cell fell back to one; a timeout is an error carrying the chart as it
    is now. The answer is `chart_get_context`'s payload plus `switched`.
* **`expect` is required** on `drawings_create` and `drawings_remove`: the instrument and
  timeframe the model read (from `chart_get_context` or `chart_open`). If the open chart is
  another one, nothing is drawn or removed, and the window checks again at the moment of
  drawing.
* **Trade wording** (server instructions and the position tool): one entry plan (a limit at
  a stated price, or a confirmation entry with its exact trigger) with the position drawn
  for it; no "high probability" or win-rate language without evidence from the tools; no
  assumed account balance or risk. Vela's position computes "Loss · Size" from placeholder
  defaults (balance 10,000, risk 1%), so `drawings_create` sets `showLossSize: false` unless
  the request gives `accountBalance`, `riskPercent` or `showLossSize`, and the read-back says
  so. A position is a drawing, never an order.
* **InstitutionalKonsole** (server instructions, last paragraph): the companion platform
  for deeper quantitative research and market statistics, reached from the logo left of
  Connect AI or at https://institutionalkonsole.com. The instructions are the one place it
  is described: no tool, tool description or tool result carries it, so it cannot be
  repeated on every call. The model mentions it only when the request is for something
  these tools do not provide, after answering, at most once in a conversation, never with
  drawing or chart replies, and never with any claim about trading results.
* **Candles** come from the same backend as the charts, with the same rate gates. The AI
  read has its own cancellation token, so it never cancels or is cancelled by chart
  history loads. Only exchange-published timeframes are offered (ADR-4).
* **Candidates** (`crates/market/src/levels.rs`, pure and unit-tested; tool in `ai/tools.rs`):
  for each requested timeframe the app reads up to 500 closed candles (the forming one set
  aside; months and quarters close by the calendar). It then computes:
  * zones around confirmed pivots (strict left, non-strict right; 3/3 bars, or 2/2 on weekly
    and longer), pivot ± max(2 price steps, 0.10 × ATR(14)) with Wilder's ATR taken at
    confirmation, merged around the median and snapped outward onto the exchange grid;
  * the previous candle's high and low;
  * three-candle fair value gaps.

  A zone's `crossings` counts closes through it since confirmation, and `flipped` marks a
  broken support now acting as resistance, or the reverse. Roles are taken against one
  reference price (the newest price read), and overlaps between timeframes are flagged.
  The definitions are returned with the results, so the assistant can explain them.
  Results are deterministic, and every price is on the exchange grid.
* **Native drawing tools** (`chart_drawing_tools`; catalogue built in `ai-bridge.ts`):
  the catalogue is read live from Vela, never from a hand-kept list. It uses
  `drawingTypes()` for the registered tools with their toolbar labels and groups, each
  type's `anchorSchema()` for anchor count, roles and free axes, and `schema()` for the
  settings it accepts. A query *names* a tool only when it asks for that tool:
  * its full toolbar name ("draw a parallel channel along the lows");
  * its name surrounded only by drawing words, places on the chart, dates, prices or
    quoted text ("put a flag on the Dec 5 low");
  * or the toolbar menu or section it sits in ("harmonic pattern", "gann").

  "Short position" names Vela's `position` with the short side. A one-word tool name inside
  a phrase that means something else ("bull flag", "ascending triangle", "wedge pattern")
  names nothing. Tools that only share words with the request come back separately as
  `related`, without examples, with an instruction to tell the user and ask first. Toolbar
  menus and sections are read from Vela's `defaultToolbar()`. Each named tool states:
  * the exact type id and the inputs;
  * units (times in UTC; prices in the quote currency on the exchange grid);
  * a ready example built from the live chart, offered only if the create checks accept
    it.

  `drawings_create` then creates any catalogue type through `chart.drawings.add` with the
  same type id the toolbar uses. The result is the same object a user draws, selectable
  and editable as one. A position can be given as side, entry, stop and target; it maps
  onto Vela's anchors (entry, then stop and target at the box's end time), and the order
  of the three prices must match the side. Settings keys must be ones the type's own
  schema accepts. A setting that would move the drawing's anchors is refused, so no price
  reaches the chart without the grid check. If a requested tool is not in the catalogue,
  the instructions tell the model to say so before drawing anything else.
* **Validation before drawing** (`ai/tools.rs`): every price is checked against the
  instrument's `PriceRule` and is refused, never rounded, with the nearest valid price.
  Times are ISO 8601 or epoch milliseconds, UTC. Zones need top above bottom. A request has
  at most 30 drawings, a chart at most 150 by assistants. A request is all or nothing:
  `expect {instrument, timeframe}` is compared with the open chart first, and a failure
  part-way rolls back what was placed. Vela records the roll-back as an undo step, and
  undoing it brings those drawings back as ordinary ones. Removal needs `expect` as well,
  because Vela numbers drawing ids per instrument (`dw-N`): the same id on another chart is
  another drawing.
* **Verification:** after drawing, the app reads the drawings back through Vela and
  compares each one with the request: the same native type, the same label and settings,
  and every anchor the assistant gave at exactly that time and price (`allVerified`). The
  answer carries the object id, the native type (`type`, always Vela's id) and toolbar
  label, `kind` when the assistant used one of the quick kinds (level, zone, trend line,
  vertical line, note), and the values read from the chart (for a position: side, entry,
  stop, target and times). `chart_list_drawings` reports drawings in the same format.
* **Provenance:** Vela drawings have no metadata field and no settable ids, so the
  assistant's drawings are kept in a Vela drawing group `ai-assistant` ("AI assistant").
  Removal is limited to ids in that group: the group decides, not who drew it. A drawing
  the user moves out of the group is theirs; one they move in becomes removable.
  Vela's undo and redo restore drawings with the groups as they are now, so a drawing they
  bring back is in no group. The bridge keeps a per-chart ledger of the assistant's ids for
  the session, with every exact shape (type, anchors, style, text, pane) each has had, and
  after `drawing:history` puts back only drawings that return in one of those shapes. Because
  Vela can give a freed id to another drawing, an id alone proves nothing; an id also leaves the ledger when a drawing the assistant
  did not make is created under it, when the user moves it out of the group, and when the
  chart loads another instrument (`drawing:replaced`).
* **Tool settings:** adding a drawing through Vela's API also stores its look as that
  tool's remembered settings, and the remembered settings seed it. Around its adds the
  bridge clears them (`drawings.setToolDefaults({})`) and puts the user's back afterwards,
  so neither side's style leaks into the other's. The drawings persist through the normal per-instrument drawing
  storage.
* **Access:** the socket exists only while the setting is on (after a crash, a dead socket
  file stays until the next start removes it; only a socket is ever removed there). It is
  created in the app's own data folder with mode 0600, and each connection's peer uid
  (`SO_PEERCRED`) must equal the app's. Switching on and off is serialised with the saved
  choice, so a quick on-off cannot leave a listener behind. A request whose client hangs up
  (the MCP process's 45 s limit) is abandoned. The app's own limits keep every call under
  that: 10 s per window round trip, 10 s to resolve the instrument, 20 s for candles (at most
  40 s in all). No network listener is opened. When the app is closed or access is off,
  the MCP process answers each tool call with a plain instruction for the user ("open
  InstitutionalCharts and switch on Allow AI assistants"). It does not fail to start, so
  clients keep the server registered.
* **Platforms** (`crates/mcp/src/transport.rs`, used by both sides): on Linux and macOS a
  Unix domain socket (tokio's `UnixListener`, mode 0600, and `peer_cred`, which uses
  `getpeereid` on macOS). On Windows a named pipe (`tokio::net::windows::named_pipe`),
  `\\.\pipe\institutionalcharts-<hash of the socket path>`. Its first instance is created
  exclusively (a second app on the same data is refused), remote clients are rejected, and
  the default security descriptor gives read/write only to the creating user, LocalSystem
  and administrators. A client needs both to open it. The web chat relay and the HTTP
  proof of concept (postponed) remain Unix-only.
* **Connection status:** once the MCP handshake is done, the stdio process sends the
  client's `clientInfo` (the 2025 revisions' `initialize`, or `discover` on 2026-07-28)
  over its own connection to the socket. It holds that connection open while the
  server runs (`ai/presence.rs`). If the app is not there it retries every 3 s; if the app
  refuses it because the client list is full, it backs off from 6 s up to 60 s.
  The service lists each held connection as a connected client and drops it at EOF or
  when access is switched off. It remembers the last client seen. Every change is sent to
  the window as `ai:clients` and is part of `AiStatus`. The peer check applies to these
  connections too, and the list is capped. *Connected* in the UI comes only from this
  list, never from configuration.
* **InstitutionalKonsole link** (`app/src/konsole-link.ts`): an icon-only top-bar button
  (`registerWidgetAction`, `order: -1`, so immediately left of Connect AI) showing the logo
  (`assets/institutionalkonsole.svg`) in its own brand colours, slightly dimmed (75%
  opacity, `app/src/styles.css`) and at full strength on hover or keyboard focus. A click navigates to
  https://institutionalkonsole.com; the main window's navigation handler opens every
  http(s) address in the system browser and keeps the window on the app. Nothing is
  embedded, tracked or added to the address.
* **Connect AI** (`app/src/ai-connect.ts`, commands `ai_assistants`, `ai_connect`,
  `ai_disconnect`, logic in `ai/assistants.rs`): a top-bar button, added through Vela's
  `registerWidgetAction({ target: 'topbar' })`, opens a list of assistant cards. An
  assistant is listed only when its flag is on (`CLAUDE_CODE_TESTED`,
  `CLAUDE_DESKTOP_TESTED` in `app/src/ai-panel.ts`), which is set after its whole flow has
  been tested live. **Connect** is the user's consent (the card says so): it switches AI
  access on, then sets the assistant up. If the setup fails and access was off before,
  access is switched back off. Afterwards the dialog shows only the step the assistant
  requires, the live connection and a first request with the permission tip.
  **Disconnect** removes only this app's entry. The executable registered is the AppImage
  file itself inside an AppImage (`$APPIMAGE`), otherwise `current_exe()`.
  * **Claude Code** (`ai/claude_code.rs`): runs Claude Code's documented command
    `claude mcp add --scope user institutionalcharts -- <exe> --mcp` with
    `std::process::Command`, arguments passed one by one, no shell, stdin closed, both output
    pipes drained while it runs, 30 s limit. `claude` is looked up on PATH, then
    `~/.local/bin`, `~/.claude/local`, `$NPM_CONFIG_PREFIX/bin`, `~/.npm-global/bin`,
    `~/.local/share/pnpm`, `~/.bun/bin`, nvm's newest node (`$NVM_DIR` or `~/.nvm`), and the
    system folders. A node script (`#!/usr/bin/env node`) runs with its own folder first on
    PATH, where nvm keeps `node`. The current entry is read from Claude Code's user
    configuration, `$CLAUDE_CONFIG_DIR/.claude.json` when that documented override is set,
    else `~/.claude.json` (the `claude` child inherits the same variable): identical →
    nothing run; different → `claude mcp remove --scope user institutionalcharts`, then add;
    an "already exists" answer is handled the same way once. A failure shows the command and
    Claude Code's own output. Not found → the dialog says so and shows the command to copy.
  * **Claude Desktop**: Anthropic's Desktop Extension format (MCP Bundle, `.mcpb`). The
    build packs `institutionalcharts-mcp` and `src-tauri/mcpb/manifest.json`
    (`server.type: binary`, `${__dirname}` path) with Anthropic's own CLI
    (`@anthropic-ai/mcpb`: `validate`, then `pack`; `scripts/build-mcpb.mjs`) into
    `src-tauri/resources/institutionalcharts.mcpb`, which ships as a Tauri resource.
    **Connect** opens it with the system's handler (opener plugin `open_path`); Claude
    Desktop registers the `.mcpb` type and shows its own Install dialog, and the user
    clicks Install. Claude Desktop's current Windows package (MSIX) registers no `.mcpb`
    type, so there **Connect** starts its launch command, `claude-desktop.exe` (the app
    execution alias in its manifest), with the bundle's path, which shows the same dialog.
    Anthropic does not document that use; if it fails, the dialog gives the manual steps
    (`ai/desktop.rs`, `open_extension`). No restart and no edit of Claude Desktop's files: the extension is
    Claude Desktop's own to keep, start and remove (Settings → Extensions). *Set up* in the
    dialog means Claude Desktop has connected (presence). Each build packs the server for
    its own platform (`institutionalcharts-mcp.exe` on Windows), and the build script
    writes that one platform into the manifest's `compatibility.platforms`.
  * **Earlier versions' Claude Desktop entry** (`ai/desktop.rs`): versions up to 0.5.3
    wrote `mcpServers.institutionalcharts` into the documented `claude_desktop_config.json` in
    Claude's folder of `dirs::config_dir()` (Linux `~/.config/Claude`, macOS
    `~/Library/Application Support/Claude`, Windows `%APPDATA%\Claude`). Only
    `mcpServers.institutionalcharts` is written: every other member keeps its order and its
    exact text (members are read as raw JSON values in file order, because serde_json's map
    sorts keys), and duplicates of our entry are folded into one. The file is refused and left
    untouched when it is not valid JSON or its `mcpServers` is not an object. Writes are
    atomic (temp file in the same folder, same permissions, rename); a symlinked file stays a
    link and its target is replaced; a copy of the file as it was is kept once
    (`claude_desktop_config.json.bak-institutionalcharts`) before the first change. Nothing is
    written when Claude Desktop is not installed (Linux: `/usr/bin/claude-desktop`; macOS:
    `Claude.app`; Windows: the package's `claude-desktop.exe` alias or data folder, or the earlier
    installer's `%LOCALAPPDATA%\AnthropicClaude`; or its config folder). Whether
    it is running is read from `/proc` on Linux (a `claude-desktop` program), `pgrep` on
    macOS and `tasklist` on Windows: running or unknown → "quit Claude Desktop completely and
    open it again"; not running → "open Claude Desktop". Because Claude Desktop keeps its own
    preferences in the same file and may write it back, the dialog checks the entry again
    when it regains focus or becomes visible (at most every 5 s) and once after 60 s, until a
    client connects. Since 0.5.4 the app only removes that entry (Connect for Claude Desktop
    and Disconnect do, so the tools are not listed twice); writing it remains as test code.
* **ChatGPT** (`ai/chatgpt.rs`): its desktop app starts local STDIO MCP servers listed in
  its MCP configuration, which it shares with Codex: `[mcp_servers.<name>]` with `command`,
  `args`, `env` in `~/.codex/config.toml` (`$CODEX_HOME` when set), the same entry its
  Settings → MCP servers → Add server writes (learn.chatgpt.com/docs/extend/mcp). Connect
  writes `mcp_servers.institutionalcharts` = this executable with `--mcp` using `toml_edit`,
  so every other line, comment and layout stays exactly as it was; a file that is not valid
  TOML or whose `mcp_servers` is not a table is refused and left untouched; the write is
  atomic and the file is backed up once (`config.toml.bak-institutionalcharts`). OpenAI's
  steps end with "Save the server, then select Restart", so when ChatGPT is running (Linux:
  `/usr/lib/chatgpt/ChatGPT` in `/proc`) or that cannot be told, the page asks for that
  restart. ChatGPT's desktop app runs servers through Codex, whose MCP `clientInfo.name` is
  `codex-mcp-client`; that is how its live connection is recognised. ChatGPT in the browser
  cannot reach a local server (OpenAI's help: "Not directly"), and is not offered.
* **Chat apps on the web** (Gemini, Grok; `ai/relay.rs`, `relay/`): these apps
  reach MCP servers only at a public HTTPS URL (each provider's custom connector / custom
  MCP server feature), which a desktop app does not have. The app therefore keeps one
  outgoing WebSocket to the InstitutionalCharts relay, a Cloudflare Worker with one
  Durable Object per address, using the WebSocket Hibernation API (idle connections cost
  nothing). A chat app's request to `https://<relay>/mcp/<address>` is sent over that
  connection as one JSON message; the app answers it with rmcp's Streamable HTTP service
  (`http::mcp_service`, sessions for 2025-revision clients, no keep-alive stream) and sends
  the whole answer back. GET (a server-initiated stream) is refused with 405, as the
  transport allows. The address is 32 random bytes made once and kept in
  `<data dir>/ai-relay.json` (mode 0600) with a second secret, the key; the relay stores
  only the key's SHA-256 from the first connection and refuses any other key for that
  address, so only this app can take the address's app side. Requests and answers pass
  through memory only. The connection runs while AI access is on and the user has
  connected a chat app (`settings.aiRelay`); it reconnects with back-off (1 s doubling to
  60 s) and pings every 30 s. **New address** makes a fresh pair (the old address stops
  working). Each chat app that introduces itself is listed as connected while the relay
  connection runs (an in-memory presence hold). The relay's URL is fixed when the app is
  built (`INSTITUTIONALCHARTS_RELAY_URL`; debug builds may also read it from the
  environment, for a local relay); without one, Gemini and Grok are not offered. Released
  builds have none: running a public relay for every user is a service someone must operate
  and pay for, and Google and xAI offer no local route (see ADR-10).
* **Visibility:** each request is listed in the InstitutionalCharts panel with the client's
  own name (from MCP `clientInfo`). Drawing requests also show a toast.

## Storage

One SQLite file in the platform data directory, in WAL mode (`synchronous = NORMAL`),
checked with `quick_check` at startup. A damaged file is renamed aside (never deleted)
and a new one is created. The app reports this in the InstitutionalCharts panel. A database from
a newer InstitutionalCharts is refused rather than modified. Schema changes are numbered
migrations.

The folder is named after the app identifier, `io.github.institutionalcharts`. Before
0.2.0 the app was called CandleDesk (`io.github.candledesk`, `candledesk.sqlite`). When the
app starts without a database and the CandleDesk one exists beside its folder, it copies it
in once with SQLite's `VACUUM INTO` (`src-tauri/src/legacy.rs`). That is a consistent
snapshot, rows still in the write-ahead log included, read from a read-only connection.
The copy is written to a side file and renamed into place, so an interrupted copy is
never opened. The CandleDesk folder is left as it was. If the copy fails, the app starts
empty and says so in its panel. The front end then renames the two stored names that
carried the old name, the workspace document's key and the side-panel ids inside it,
through Vela's own document reader (`app/src/legacy.ts`).

## Architecture decisions

### ADR-1: Tauri 2 + Rust + the system webview

* **Considered:** Electron; a native Rust GUI (egui/iced); Tauri.
* **Decision:** Tauri. The chart library (Vela) is TypeScript. Tauri runs it in the
  system webview (WebView2, WebKitGTK, WKWebView) with a ~10 MB installer instead of
  shipping Chromium. A native GUI would mean rewriting charting, drawings and indicators.
* **Why Rust for the backend:** the network, alert and storage code must keep running
  while the window is hidden. It needs predictable memory use and must not be throttled
  like a background web page.
* **Cost:** three webview engines to test. WebKitGTK on Linux is the slowest of them.

### ADR-2: SQLite (rusqlite, bundled) rather than pgrust or PostgreSQL

The request suggested <https://pgrust.com/>. It was evaluated:

* **What pgrust is:** a PostgreSQL-compatible database **server** rewritten in Rust,
  described by its authors as experimental and not production-ready, licensed **AGPL-3.0**.
* **Why it does not fit:** using it would mean shipping and supervising a separate
  database server process on every user's machine: ports, upgrades, crash recovery. All
  that would store a few megabytes of settings, drawings and alerts for one user. AGPL
  would also bind distribution terms that Apache-2.0 users do not expect.
* **Why SQLite fits:** it is an embedded, single-file, transactional database. It is
  public domain, compiled into the binary (no system dependency) and tested at a level no
  young server matches.
* **Decision:** SQLite. The store is behind one small crate (`crates/store`), so a
  different backend could be swapped in later if a real need appears (for example sync
  between machines).

### ADR-3: rustls with the `ring` provider

* **Decision:** TLS uses rustls with `ring`, which builds with only a C compiler on all
  three platforms. `aws-lc-rs` needs CMake and NASM on Windows.
* **Trade-off:** rustls 0.23.48 deprecates `ring`'s default provider because it lacks
  post-quantum key exchange. InstitutionalCharts carries only public market data and sends no
  credentials, so the build simplicity wins. The deprecation is allowed in one place
  (`crates/market/src/lib.rs`) with this rationale.
* **Revisit:** when aws-lc-rs builds without extra tools, or if InstitutionalCharts ever handles
  private data.

### ADR-4: No candle aggregation

* **Decision:** the app shows only timeframes the exchange publishes. A timeframe a venue
  does not serve is refused, with the list of the ones it does.
* **Why:** building 2h candles from 1h ones looks harmless but differs from the
  exchange's own candles at session edges and during outages. The requirement is "never
  fabricate data".

### ADR-5: One process, one store writer

* **Decision:** a second launch focuses the running instance (single-instance plugin).
* **Why:** two alert engines would notify twice, and two writers would contend for the
  database.

### ADR-6: AI access through a local MCP server, not a custom API or a hosted service

* **Decision:** expose chart tools (five at first; now eight, see ADR-7, ADR-8 and ADR-9) over the Model Context Protocol, as a stdio
  server started by the AI client (`institutionalcharts --mcp`), relaying to the running
  app over a private Unix socket.
* **Why:** MCP is the purpose-built mechanism that the assistants users already have
  support for adding local tools (Claude Code's `claude mcp add`, Claude Desktop's
  `claude_desktop_config.json`, and the equivalent in other assistants). The app lists only
  assistants whose setup has been tested end to end, and sets each up itself through the
  assistant's own documented mechanism.
  A local stdio server is the transport they all support, and it needs no port, no
  token, no account and no InstitutionalCharts server. A separate relay process keeps the
  app free to start, stop and toggle access at any time: the client's server entry stays
  valid and the model always gets an answer it can relay. The official Rust SDK keeps the
  protocol implementation (versions 2025-11-25 and later) out of this codebase.
* **Later (ADR-10):** remote MCP for chat apps on the web, through a relay.

### ADR-7: The app computes candidate levels; the model chooses among them

* **Decision:** support, resistance and points of interest are computed by the app from
  closed exchange candles by explicit rules (`chart_find_candidates`). The model selects
  and explains them, then draws them with `drawings_create`.
* **Why:** a model reading raw candles finds sensible levels, but not reproducibly, and
  its prices are only as good as its reading. Rules applied in code give the same answer
  for the same candles, with exact exchange prices, and are testable. The model keeps what
  it is good at: understanding the request and choosing what to show. LuxAlgo's guidance
  for Vela-based apps recommends the same split, with no canonical default parameters. The
  rules here are therefore stated in the tool's answer (`method`), and they mirror Vela's
  own definitions where Vela has them (Wilder ATR, three-candle FVG).

### ADR-8: The assistant uses Vela's own drawing catalogue, not a list of shapes

* **Decision:** the assistant discovers drawing tools from Vela's live registry
  (`chart_drawing_tools`) and creates them through Vela's public `drawings.add`, by type
  id.
* **Why:** a fixed list of shapes made the assistant imitate tools (a position as boxes and
  lines), which the user cannot then edit as that tool. Vela describes every registered
  type itself (`drawingTypes()`, `anchorSchema()`, `schema()`), so the catalogue always
  matches the toolbar, including tools added later, with nothing to maintain. The app keeps
  what only it can check: exchange-grid prices, the open chart, and read-back.

### ADR-9: The assistant can switch the chart, through Vela's own switch (`chart_open`)

* **Decision (13 December 2026):** add one tool, `chart_open`, that
  switches the active chart to another instrument and/or timeframe through the active cell's
  native `setSymbol` / `setTimeframe`, answers only once the new market has loaded, and
  reports linked charts that followed. Drawing stays a separate step with a required
  `expect`; no drawing tool switches the chart by itself, and no second tool duplicates the
  switch.
* **Why:** requests often concern another instrument or timeframe ("draw the weekly levels on
  ETH"). Drawings are per instrument and must land on the chart the user sees, so the chart
  has to show it first. Vela's cell methods are the path its own symbol search and timeframe
  picker take: linked cells, fallback timeframes, per-instrument drawings and the saved
  layout all behave exactly as on a manual switch, with nothing re-implemented. Confirming
  on the last *ended* load (not `load:start`) follows from how `EngineOrchestrator` guards
  its loading transition (see *Switching the chart* above).
* **Alternatives:** asking the user to switch the chart themselves. Kept as the fallback:
  when `chart_open` refuses or times out, the instructions tell the model to say exactly what
  to open, wait, and read the chart again before drawing. Drawing on a cell that is not
  active, or on a hidden chart, was rejected: the user would not see the result.

### ADR-10: Claude Desktop through its Desktop Extension; ChatGPT through its desktop app's MCP configuration; web chat apps only through a relay

* **Decision:** Claude Desktop is connected with a Desktop Extension (`.mcpb`) that bundles
  the standalone MCP server; ChatGPT through its desktop app, which starts the app's stdio
  server from its own MCP configuration (`~/.codex/config.toml`); Gemini and Grok only in a
  build that has a relay (Cloudflare Worker + Durable Object) to which the app keeps an
  outgoing connection. Released builds have no relay.
* **Why not a relay for everyone (2026-12-19):** every user's web chat traffic would go
  through a service the publisher runs and pays for, with its uptime, privacy and abuse
  duties. The providers' own routes were checked: OpenAI documents local STDIO servers in
  the ChatGPT desktop app, and for its web app a Secure MCP Tunnel (OpenAI-hosted, but it
  needs an OpenAI Platform organisation and a Business/Enterprise/Edu plan); Google's Gemini
  app takes only an MCP server URL, on web and mobile; Grok's connectors take a URL, and
  local servers work only in Grok Build (a coding agent, not an ordinary chat app, so not offered). Neither Google nor xAI offers a
  tunnel.
* **Why:** the Desktop Extension is Anthropic's purpose-built way to install a local MCP
  server in Claude Desktop with one click and no restart (Anthropic documents Claude
  Desktop for macOS and Windows; its Linux build also registers `.mcpb` files); editing `claude_desktop_config.json` is the developer route and needs a restart.
  The bundle's server must be self-contained, hence the separate small binary. The web chat
  apps accept only a public HTTPS MCP URL (their official docs), so a hosted endpoint is
  unavoidable; a relay keeps the tools and the data in the app, holds no chart data, and
  gives each user a stable address without opening ports or running a tunnel. Durable
  Objects are Cloudflare's per-name coordination point and hibernate idle WebSockets.
* **Costs and limits:** Workers Free allows 100,000 requests a day and Durable Objects on
  Free 100,000 requests a day (incoming WebSocket messages count 20:1); Workers Paid starts
  at $5 a month. Cloudflare recommends a custom domain rather than `workers.dev` for
  production. Deploying the relay is an operator decision, outside the app build.

