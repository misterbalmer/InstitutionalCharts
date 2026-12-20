# InstitutionalCharts

InstitutionalCharts is the free, open-source charting application within the Institutional
Konsole ecosystem: desktop charts for crypto markets. Real-time candles and full history
for spot, perpetual and dated futures markets, with drawings, indicators, watchlists and
local price alerts. Linux is the currently supported platform (64-bit x86: Ubuntu 22.04+,
Debian 12+, Fedora 36+).

There is no account, no subscription, no API key, no telemetry and no InstitutionalCharts
server. The app talks only to the exchanges' public market-data APIs, from your computer.

## Features

* **11 markets on 4 exchanges:**
  * Binance spot, USDⓈ-M and COIN-M futures
  * Bybit spot, linear and inverse
  * OKX spot, perpetual swaps and expiry futures
  * Hyperliquid perpetuals (HIP-3 included) and spot

  Search shows exchange and market for every instrument, so `BTCUSDT` spot and
  `BTCUSDT` perpetual are never confused.
* **History to the start.** Scroll left and older candles keep loading until the
  exchange has no more: no duplicates, no gaps the exchange does not have, no jump in
  the view, and live updates continue. Each exchange's limits are documented (Hyperliquid
  keeps only its last 5,000 candles per timeframe), and the app tells you when you reach
  the start.
* **Live candles** over one shared WebSocket per exchange endpoint, with automatic
  reconnection and gap repair from the exchange's own data.
* **Charting** by [Vela](https://velacharts.dev):
  * timeframes, zoom and pan, volume, crosshair;
  * chart types and indicators;
  * drawing tools, multi-chart layouts, themes.
* **Drawings saved per instrument** (exchange + market + symbol), restored when you
  come back.
* **Watchlists**: named lists with sections, sorting, gainers/losers, a details pane and
  keyboard control. Prices are each exchange's own 24h ticker (last, 24h change, 24h
  range, 24h turnover where the exchange publishes it), from its purpose-built ticker
  feed. No candles or history are requested for watchlists.
* **Price alerts:**
  * crossing, crossing up or crossing down; once or every time (with a minimum interval);
  * edit, disable, delete; desktop notification and optional sound; trigger history;
  * they run while you look at other charts and while the window is minimized or closed
    to the tray;
  * they are checked on 1-minute highs and lows, so spikes count;
  * after a restart, the time the app was closed is checked and crossings are reported
    as late.
* **Everything stays on your computer** in one SQLite file: settings, layouts,
  indicators, drawings, watchlists, alerts.
* **Ask your own AI assistant** (optional, off by default). Press **Connect AI**, pick
  Claude Desktop or ChatGPT (or, for developers, Claude Code) and press
  **Connect**: the app
  sets it up for you. Then ask
  about the chart in plain words, for example "draw a short position on my chart". The
  assistant reads real candles through this app, can switch your chart (and tells you when
  it does), and draws with the same tools as the drawing toolbar: see
  [Connect your AI assistant](#connect-your-ai-assistant).

## Install

Download the `.deb` (Ubuntu / Debian) or `.rpm` (Fedora) from the
[releases page](https://github.com/misterbalmer/InstitutionalCharts/releases), or build them
yourself: [docs/BUILDING.md](docs/BUILDING.md).

```sh
sudo apt install ./InstitutionalCharts_<version>_amd64.deb      # Ubuntu / Debian
sudo dnf install ./InstitutionalCharts-<version>-1.x86_64.rpm   # Fedora
```

### Upgrading from CandleDesk

InstitutionalCharts was called CandleDesk before version 0.2.0. Installing it upgrades
CandleDesk in place:

* The `.deb` and `.rpm` packages replace the `candle-desk` package (the package manager
  removes it).
* On its first start, InstitutionalCharts copies CandleDesk's settings, layouts, drawings,
  watchlists, alerts and alert history into its own data folder. The CandleDesk folder is
  read, never changed: you can delete it yourself once you are happy with the upgrade.
  On Linux it is `~/.local/share/io.github.candledesk`.
* A shortcut you pinned to the dock or taskbar points to the old launcher: pin
  InstitutionalCharts again.

## Connect your AI assistant

InstitutionalCharts can let your AI assistant look at the chart you have open and draw on
it. You ask in plain words ("draw last week's high and low"), and the drawing
appears on your chart. It is off until you connect an assistant.

### Connecting takes one click

1. Press **Connect AI** in the top bar.
2. Pick your assistant.
3. Press **Connect**.

Pressing **Connect** is your permission for that assistant to read the open chart and draw
on it. The app then does the setup itself:

* it switches on AI access (you can switch it off again in the InstitutionalCharts panel);
* for **Claude Code**, it runs Claude Code's own setup command for you. It finds Claude Code
  even when it was installed with npm, pnpm, bun or nvm;
* for **Claude Desktop**, it opens InstitutionalCharts' Claude Desktop extension, and Claude
  Desktop shows its own Install dialog;
* for **ChatGPT**, it adds InstitutionalCharts to the ChatGPT desktop app's own list of MCP
  servers (the same entry as ChatGPT's Settings → MCP servers → Add server).

Then it shows only the step your assistant itself needs, and says **Connected** once the
assistant has really connected, with its name and version. If the setup fails, nothing is
left switched on that was off before, and you see why.

**Disconnect** on the same page takes InstitutionalCharts out of that assistant again.

### Claude Desktop

* **What you do once:** press **Connect AI → Claude Desktop → Connect**, then click
  **Install** in the dialog Claude Desktop shows. No restart is needed. If no dialog
  appears, open Claude Desktop → Settings → Extensions → Advanced settings → **Install Extension…** and choose
  `institutionalcharts.mcpb` from InstitutionalCharts' installation folder.
* **What you do on later launches:** nothing. Claude Desktop starts the extension by itself
  every time it opens. InstitutionalCharts only has to be running with AI access on.
* **In a chat:** the first time Claude wants to use InstitutionalCharts, it asks. Choose
  **Always allow**. If Claude does not seem to see the tools, click **+** in the message box,
  open **Connectors** and switch **InstitutionalCharts** on.
* **To remove it:** Claude Desktop → Settings → Extensions → InstitutionalCharts.
* Versions up to 0.5.3 added InstitutionalCharts to Claude Desktop's settings file instead;
  Connect removes that entry, so the tools are not listed twice.

### ChatGPT

This is for ChatGPT's desktop app, which can start local MCP servers
itself. ChatGPT in the browser cannot reach your computer.

* **What you do once:** press **Connect AI → ChatGPT → Connect**. If ChatGPT is open,
  restart it: in ChatGPT open Settings → **MCP servers** and click **Restart**, or quit and
  reopen it.
* **What you do on later launches:** nothing. ChatGPT starts InstitutionalCharts by itself
  every time it opens. InstitutionalCharts only has to be running with AI access on.
* **In a chat:** if ChatGPT asks to use an InstitutionalCharts tool, allow it. Typing `/mcp`
  in the message box lists the servers ChatGPT is connected to.
* **Where it is stored:** ChatGPT's MCP configuration, `~/.codex/config.toml`, which the
  ChatGPT desktop app shares with Codex. Only the `institutionalcharts` entry is written;
  the file is backed up once before the first change. **Disconnect** removes the entry.

### Gemini and Grok chat

Postponed. Their chat apps run on the web and can only reach a public internet address
that stays the same; Google and xAI offer no way to reach a program on your computer. A
proof of concept drew a native position from both; they will be offered once there is
demand or a simpler route.

### Claude Code

* **What you do once:** press **Connect AI → Claude Code → Connect**. Then start Claude Code
  (run `claude` in a terminal). If a Claude Code session is already open, type `/mcp` there
  and reconnect.
* **What you do on later launches:** nothing more. Every new Claude Code session, in any
  folder, has InstitutionalCharts' tools. InstitutionalCharts only has to be running.
* **Permission:** the first time it uses a tool, Claude Code asks for your permission.
  Allow it, or allow every InstitutionalCharts tool at once with `/permissions` and the rule
  `mcp__institutionalcharts`.
* If Claude Code is not installed, the app says so (see code.claude.com) and also shows the
  setup command, so you can run it yourself once Claude Code is installed.

### Other assistants

Only assistants whose whole setup has been tested are listed. Other assistants that support
MCP (Cursor, Gemini CLI and others) will be listed once their setup has been tested. Codex
shares ChatGPT's configuration, so Connect AI → ChatGPT sets it up too.

### What the assistant can do

The assistant has eight tools. It can:

* **read the open chart**: the exchange, instrument, timeframe, price rule and drawings;
* **switch your chart** to another instrument or timeframe when your request needs it, and
  it tells you when it does. Charts linked to it in your layout follow, as when you switch
  yourself, and it names those too. Each instrument keeps its own drawings;
* **read real candles** of any instrument and any timeframe the exchange publishes;
* **find support, resistance and points of interest**: computed by InstitutionalCharts
  from closed candles by fixed, documented rules (swing zones, the previous candle's high and
  low, fair value gaps). The assistant chooses among them and explains its choice; it does
  not invent the prices. The same candles always give the same results;
* **use every tool of the drawing toolbar**: lines, channels, pitchforks, Fibonacci, Gann,
  patterns, Elliott waves, harmonics, the Long/Short Position, measurements, volume tools,
  brushes, arrows, shapes, text and icons. It looks the tool up by the name you see in the
  toolbar. What it draws is the same object you would draw yourself, which you can select,
  edit and delete. If it cannot make the object you asked for, it tells you before drawing
  anything else;
* **list the chart's drawings**, and **remove its own drawings** (never yours).

### Example requests

* "Draw last week's high and low on my chart."
* "Draw a short position on my chart."
* "Draw a short position with entry 54,000, stop 56,000 and target 44,000."
* "Show daily and weekly resistance on my chart and mark the points of interest."
* "Open ETH/USDT on the 4h chart and draw a parallel channel along the last two swing lows."
* "Remove the drawings you made."

### Trade ideas are drawings, not advice

When you ask for a trade idea, the assistant is told to:

* give **one** entry plan (a limit at a stated price, or an entry on a stated
  confirmation) and draw the position for that plan;
* not call anything "high probability" unless the tools gave it evidence, and then say what
  the evidence is;
* never assume your account size or risk. A position shows no money at risk or position
  size unless you gave your own balance or risk (the 10,000 and 1% the drawing tool starts
  with are placeholders).

A position drawing is a plan drawn on the chart, never an order. There is no trading in
InstitutionalCharts, and nothing it shows is financial advice.

### Safety

* **Exact prices only.** Every price is checked against the exchange's tick or
  significant-figure rule. A request with a wrong price draws nothing and tells the
  assistant the nearest valid price.
* **The right chart only.** The assistant must say which instrument and timeframe it means
  to draw on; if your chart shows something else, nothing is drawn.
* **Drawings are checked.** After drawing, the app reads its drawings back from the chart
  and tells the assistant whether each one landed as asked.
* **Your drawings are safe.** The assistant's drawings go in an "AI assistant" drawing
  group, and it can remove only drawings in that group. You can move, edit or delete its
  drawings like any other, and Ctrl+Z undoes them one by one.
* **Your drawing tools keep your settings.** The assistant draws with its own colours and
  does not change the settings your next drawing starts with.
* **No trading, no accounts, no keys.** The assistant runs under your own account with its
  provider. What it reads goes to that provider under their terms, as with anything you show
  it; InstitutionalCharts itself sends nothing.
* **Only your own programs** can connect, through a private local connection: a socket in
  the app's data folder. It exists only while
  AI access is on. Recent requests are listed in the panel.

## Known limitations

* **Alerts need InstitutionalCharts running.** Quitting it, putting the computer to sleep or
  losing the network pauses them. On return, missed candles are checked:
  * up to 90 days after a restart;
  * any length of disconnect while running.

  Crossings found then are reported late.
* **Hyperliquid** history is limited by the exchange to its most recent 5,000 candles
  per timeframe.
* **Only exchange-published timeframes** are offered. InstitutionalCharts never builds candles the
  exchange did not publish.
* **Notification sound** is played by the app itself; notification daemons that ignore
  sound hints stay silent.
* **System tray:** some Linux desktops (GNOME without the AppIndicator extension) show
  no tray icon. Closing the window then quits.
* **Chart legend** shows the venue id (e.g. `BINANCE_SPOT`) rather than its display
  name.
* **Market data terms:** data is licensed by each exchange for your personal,
  non-commercial use; see [docs/EXCHANGES.md](docs/EXCHANGES.md).

## Documentation

* [Architecture and decisions](docs/ARCHITECTURE.md)
* [Exchanges, limits, API references and data terms](docs/EXCHANGES.md)
* [Building](docs/BUILDING.md)
* [Contributing](CONTRIBUTING.md)

## Privacy

No telemetry, analytics, crash reporting or update pings. Network traffic goes only to:

* Binance: `data-api.binance.vision`, `data-stream.binance.vision`, `fapi`/`fstream`,
  `dapi`/`dstream.binance.com`
* Bybit: `api.bybit.com`, `stream.bybit.com`
* OKX: `openapi.okx.com`, `ws.okx.com`
* Hyperliquid: `api.hyperliquid.xyz`

The optional AI access (off by default) adds no network traffic: assistants connect
through a local socket, and only while you have it switched on.

The web page inside the app has no network access at all (strict Content-Security-Policy).
All requests go through the Rust core, whose per-exchange counters are visible under
InstitutionalCharts → Network.

## License

Apache-2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE). Charts by Vela™ by LuxAlgo®,
Apache-2.0, with its attribution mark kept on every chart. InstitutionalCharts is not affiliated
with LuxAlgo or any exchange. Nothing it shows is financial advice.
