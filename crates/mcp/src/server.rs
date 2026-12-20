//! `institutionalcharts --mcp`: the MCP server an AI client starts (stdio).
//!
//! It holds no state and no market connection. Each tool call is forwarded to the running
//! InstitutionalCharts over its AI socket (`endpoint.rs`) and the app's answer is returned as
//! the tool result. When the app is not running, or AI access is switched off, every tool
//! says so in words the assistant can pass on, so the user knows what to do; the client never
//! sees a dead server.
//!
//! The protocol work (both MCP revisions, 2025-11-25 and 2026-07-28) is the official Rust
//! SDK's, rmcp.

use crate::args::{
    CreateDrawings, DrawingTools, FindCandidates, GetCandles, OpenChart, RemoveDrawings,
};
use crate::endpoint::{self, Request, Response, MAX_LINE_BYTES};
use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::service::RequestContext;
use rmcp::{tool, tool_handler, tool_router, ErrorData, RoleServer, ServerHandler, ServiceExt};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

/// How long one tool call may take end to end (a deep candle read included).
const CALL_TIMEOUT: Duration = Duration::from_secs(45);

const NOT_RUNNING: &str = "InstitutionalCharts is not running, or AI access is switched off. \
Ask the user to open InstitutionalCharts and switch on 'Allow AI assistants' in the InstitutionalCharts panel (the app's own panel in the right sidebar), then try again.";

/// Told each client's `clientInfo` (name, version, title) once it has introduced itself.
pub type OnClient = std::sync::Arc<dyn Fn(String, String, Option<String>) + Send + Sync>;

#[derive(Clone)]
pub struct Bridge {
    socket: PathBuf,
    /// Where a client is announced; `None`: this process's own presence connection
    /// (`presence::spawn_presence`), as an MCP server started by one client does.
    on_client: Option<OnClient>,
}

impl Bridge {
    /// The bridge to the app listening on `socket`.
    pub fn new(socket: PathBuf) -> Self {
        Self {
            socket,
            on_client: None,
        }
    }

    /// Announce clients through `f` instead (a server inside the app, serving many clients).
    pub fn with_announce(mut self, f: OnClient) -> Self {
        self.on_client = Some(f);
        self
    }

    fn announce(&self, name: String, version: String, title: Option<String>) {
        match &self.on_client {
            Some(f) => f(name, version, title),
            None => crate::presence::spawn_presence(name, version, title),
        }
    }

    async fn forward(
        &self,
        tool: &str,
        args: Value,
        ctx: &RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let client = ctx.client_info().map(|i| match i.title {
            Some(title) if !title.is_empty() => title,
            _ => i.name,
        });
        let request = Request {
            tool: tool.into(),
            args,
            client,
        };
        let answer = tokio::time::timeout(CALL_TIMEOUT, exchange(&self.socket, &request)).await;
        Ok(match answer {
            Err(_) => CallToolResult::structured_error(json!({
                "error": "InstitutionalCharts did not answer in time; try again."
            })),
            Ok(Err(ExchangeError::Unreachable)) => {
                CallToolResult::structured_error(json!({ "error": NOT_RUNNING }))
            }
            Ok(Err(ExchangeError::Broken(e))) => CallToolResult::structured_error(json!({
                "error": format!("the connection to InstitutionalCharts failed: {e}")
            })),
            Ok(Ok(Response::Ok { result })) => CallToolResult::structured(result),
            Ok(Ok(Response::Error { message, details })) => {
                let mut body = json!({ "error": message });
                if !details.is_null() {
                    body["details"] = details;
                }
                CallToolResult::structured_error(body)
            }
        })
    }
}

enum ExchangeError {
    /// No app is listening (not running, or AI access off).
    Unreachable,
    Broken(String),
}

async fn exchange(socket: &std::path::Path, request: &Request) -> Result<Response, ExchangeError> {
    let stream = crate::transport::connect(socket)
        .await
        .map_err(|_| ExchangeError::Unreachable)?;
    let (read, mut write) = tokio::io::split(stream);
    let mut line =
        serde_json::to_string(request).map_err(|e| ExchangeError::Broken(e.to_string()))?;
    line.push('\n');
    write
        .write_all(line.as_bytes())
        .await
        .map_err(|e| ExchangeError::Broken(e.to_string()))?;
    let mut reader = BufReader::new(read).take(MAX_LINE_BYTES as u64);
    let mut answer = String::new();
    let n = reader
        .read_line(&mut answer)
        .await
        .map_err(|e| ExchangeError::Broken(e.to_string()))?;
    if n == 0 {
        return Err(ExchangeError::Broken(
            "the app closed the connection".into(),
        ));
    }
    serde_json::from_str(&answer).map_err(|e| ExchangeError::Broken(e.to_string()))
}

#[tool_router]
impl Bridge {
    /// What the user has on screen: the active chart's exchange, market, instrument, timeframe,
    /// price rule (tick size or significant figures), visible date range and drawing counts.
    /// Drawings go only on this chart: for another instrument or timeframe, open it with
    /// chart_open first.
    #[tool(
        name = "chart_get_context",
        annotations(
            title = "Read the open chart",
            read_only_hint = true,
            destructive_hint = false,
            open_world_hint = false
        )
    )]
    async fn chart_get_context(
        &self,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        self.forward("chart_get_context", json!({}), &ctx).await
    }

    /// Real OHLCV candles from the exchange, through InstitutionalCharts' own connection: any
    /// instrument and any timeframe the exchange publishes (for example the daily and weekly
    /// candles of the instrument whose 4h chart is open). Prices carry the exchange's digits;
    /// the last candle may still be forming (`lastCandleForming`).
    #[tool(
        name = "chart_get_candles",
        annotations(
            title = "Read candles",
            read_only_hint = true,
            destructive_hint = false,
            open_world_hint = false
        )
    )]
    async fn chart_get_candles(
        &self,
        Parameters(args): Parameters<GetCandles>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        self.forward("chart_get_candles", to_value(&args), &ctx)
            .await
    }

    /// Every drawing on the active chart, the user's and the assistant's (`byAssistant`), with
    /// its id, type, label and anchors. Use it to see what is already marked and to check your
    /// work.
    #[tool(
        name = "chart_list_drawings",
        annotations(
            title = "List the chart's drawings",
            read_only_hint = true,
            destructive_hint = false,
            open_world_hint = false
        )
    )]
    async fn chart_list_drawings(
        &self,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        self.forward("chart_list_drawings", json!({}), &ctx).await
    }

    /// Support/resistance and points of interest computed by InstitutionalCharts from closed
    /// exchange candles of the timeframes you name (default 1D and 1W): zones around
    /// confirmed swing highs and lows, the prior candle's high and low, and optionally fair
    /// value gaps. Each candidate has exact prices on the exchange's grid, its rule, when it
    /// formed and was confirmed, how often price has closed through it and whether it has
    /// flipped sides, how many swings it merges, and overlap with other timeframes. The same
    /// candles always give the same candidates. Use
    /// it for levels and zones, choose the ones that answer the user, and draw them with
    /// drawings_create using these prices.
    #[tool(
        name = "chart_find_candidates",
        annotations(
            title = "Find support, resistance and points of interest",
            read_only_hint = true,
            destructive_hint = false,
            open_world_hint = false
        )
    )]
    async fn chart_find_candidates(
        &self,
        Parameters(args): Parameters<FindCandidates>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        self.forward("chart_find_candidates", to_value(&args), &ctx)
            .await
    }

    /// Switch the user's ACTIVE chart to another instrument and/or timeframe, the way the
    /// app's symbol search and timeframe picker do: charts linked to it in the layout follow,
    /// as on any switch, and the answer lists them in `alsoChanged`; every instrument keeps
    /// its own drawings. Checked first: an unknown
    /// instrument or a timeframe the exchange does not publish switches nothing and names
    /// the valid ones. Answers once the chart shows the new market with its candles loaded,
    /// with the same payload as chart_get_context plus `switched`; if it does not load in
    /// time it is an error carrying the chart as it is now. This changes what the user sees:
    /// use it only when the user's request names that instrument or timeframe, or after
    /// they agree, and say so in your reply.
    #[tool(
        name = "chart_open",
        annotations(
            title = "Open an instrument or timeframe on the chart",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn chart_open(
        &self,
        Parameters(args): Parameters<OpenChart>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        self.forward("chart_open", to_value(&args), &ctx).await
    }

    /// The chart's native drawing tools, live from its toolbar (every tool the user can pick,
    /// with its toolbar label and Vela type id). With `query` (the object the user asked for,
    /// in their words: "short position", "fib retracement", "parallel channel") it returns
    /// each matching tool in full: its exact type id, its anchors (roles, how many, which of
    /// time and price each reads), whether it takes a label (`takesLabel`), the settings it
    /// accepts, the units and price grid, and a
    /// drawings_create item built from the live chart that is valid as it is. Call it before
    /// drawing a native tool (a position and the simple kinds of drawings_create need no lookup). If nothing matches, the object cannot be drawn: tell the
    /// user so before drawing anything else.
    #[tool(
        name = "chart_drawing_tools",
        annotations(
            title = "Discover the chart's drawing tools",
            read_only_hint = true,
            destructive_hint = false,
            open_world_hint = false
        )
    )]
    async fn chart_drawing_tools(
        &self,
        Parameters(args): Parameters<DrawingTools>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        self.forward("chart_drawing_tools", to_value(&args), &ctx)
            .await
    }

    /// Draw on the user's open chart, as the same native, editable objects the user's
    /// toolbar makes. Simple kinds: labelled horizontal levels, shaded zones, trendlines,
    /// vertical lines and text notes. `position`: IS the native Long/Short Position (side,
    /// entry, stop, target, from, to). `native`: any toolbar tool by its type id from
    /// chart_drawing_tools, with anchors and settings. When the user gives the prices (a
    /// position's entry, stop and target, a level's price, a zone's top and bottom), draw
    /// them directly: chart_get_context, then this call, with no tool lookup and no candles.
    /// 1 to 30 drawings of any mix per call. Prices come from the user, candles or
    /// candidates and must be on the instrument's exchange grid; anything invalid draws
    /// nothing and each problem is explained (which input, why, the valid alternative). `label` only on
    /// drawings that carry text: the simple kinds, and native tools whose
    /// chart_drawing_tools entry says `takesLabel: true` (refused otherwise; a position takes
    /// no label). Returns a read-back
    /// of each drawing as now on the chart (id, native type, anchors, settings; a
    /// position's side, entry, stop, target and times), with `verified`, and the chart it was
    /// drawn on (`chart`). `expect` is required (the instrument and timeframe from
    /// chart_get_context or chart_open): it draws only on the chart the user has open, and
    /// if that is not the expected chart nothing is drawn. Never imitate a tool with other drawings: if the
    /// requested tool is missing or refused, tell the user before drawing a substitute.
    #[tool(
        name = "drawings_create",
        annotations(
            title = "Draw on the chart",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn drawings_create(
        &self,
        Parameters(args): Parameters<CreateDrawings>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        self.forward("drawings_create", to_value(&args), &ctx).await
    }

    /// Remove drawings in the active chart's "AI assistant" group, by id or all of them.
    /// Drawings outside that group (the user's own) are never removed. Pass `expect` with the
    /// chart the ids came from: ids are numbered per instrument.
    #[tool(
        name = "drawings_remove",
        annotations(
            title = "Remove assistant drawings",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn drawings_remove(
        &self,
        Parameters(args): Parameters<RemoveDrawings>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        self.forward("drawings_remove", to_value(&args), &ctx).await
    }
}

#[tool_handler(
    name = "institutionalcharts",
    instructions = "InstitutionalCharts is the user's desktop charting application (crypto markets on Binance, Bybit, OKX and Hyperliquid). \
These tools read the chart the user has open and draw on it. \
Start with chart_get_context to learn the instrument and timeframe on screen. \
When the user gives every price (a long or short position's entry, stop and target; a level's price; a zone's top and bottom), take the direct route: chart_get_context, then ONE drawings_create call with all the drawings (1 to 30, any mix), and reply from its read-back. A position needs only side, entry, stop and target (it starts at the latest candle unless the user names a time). No tool lookup and no candles are needed for these. \
For support, resistance and points of interest, call chart_find_candidates (for example timeframes 1D and 1W while the chart shows 4h): \
it computes them from closed exchange candles by explicit rules, with exact prices; choose among them and explain your choice. \
Read real candles with chart_get_candles when the user asks you to find, check or interpret levels or price action (any timeframe the exchange publishes); \
every price you draw comes from the user's request, from candles or from candidates (or is computed from those, such as a position's target at a stated risk:reward), and is never guessed. \
Draw with drawings_create, always passing `expect` with the instrument and timeframe you read (it is required). Label only drawings that carry text: give a short label to the simple kinds, and to a native tool only when its chart_drawing_tools entry says takesLabel: true; never send a label to a tool with takesLabel: false (a Fib retracement, a linear regression channel, a position), which refuses it. A position takes no label (whether drawn as type position or native): name the plan in your reply instead. \
Drawings go only on the chart the user has open. Switch only when the user's request names another instrument or timeframe, or after asking them; never switch just because a tool works better elsewhere (offer it instead). If the request names another instrument or timeframe, call chart_open with it, then draw with `expect` set to the chart chart_open returned; switching changes what the user sees, so say so in your reply (for example 'I switched your chart to BTC/USDT 1D'), and name any linked charts it lists in `alsoChanged`, which followed the switch. If chart_open fails or cannot open it, tell the user exactly what to open (for example 'open BTC/USDT on 1D'), wait for them, then call chart_get_context again and draw only once it shows that chart. To read another instrument without switching, chart_get_candles and chart_find_candidates take any instrument. Drawings belong to the instrument and appear on all its timeframes. \
Report only what the read-back confirms: name the chart from its `chart`, check `allVerified`, and never claim a drawing that was refused or not verified. \
A long or short position is drawn directly as `type: position`, which IS the native Long/Short Position; levels, zones, trendlines, vertical lines and notes are drawn directly too. Whenever the request names any OTHER chart object (liquidity, an order block, a fair value gap, a Fibonacci tool, a channel, a pitchfork, a pattern...), FIRST call chart_drawing_tools with the object's name as query (for example 'liquidity'): it names the chart's native tool, its exact inputs, how its anchors are read, and a valid example. Then create that native object (type native with the tool's id), the same editable object the user's toolbar makes; the simple level and zone kinds are plain lines and boxes, never stand-ins for a named tool. \
If the requested object is not in the catalogue, cannot be created from code, or cannot show what the user asked (drawings_create refuses it, or the tool computes its prices from the chart's candles and the user's prices do not fit), SAY SO to the user and stop: explain, and ask before drawing any substitute. Never draw a substitute first and explain afterwards, and never imitate a native tool with boxes, lines or text. \
A harmonic pattern (Gartley, Bat, Butterfly, Crab, Shark, Cypher) draws on any 5 points and checks its own ratios: draw it on the points the user asked for, never refuse or adjust them, and report the read-back's pattern.valid as the chart's verdict (with pattern.failed, the ratios out of band, when it is false). Tools that compute their prices from the chart's candles (fair value gap, order block, liquidity, anchored VWAP, linear regression, volume profile) recompute them on the chart's timeframe and the read-back does not carry those prices: never state computed prices as confirmed; say the chart shows them. \
Drawings you make are ordinary chart drawings in an 'AI assistant' group; drawings_remove only ever removes drawings in that group, and needs `expect` too, because drawing ids are numbered per instrument. \
When proposing a trade plan, give ONE entry plan (either an entry at a stated price, or a confirmation entry with its exact trigger) and draw the position for that plan. Describe entries as plan levels ('entry at 3,350', 'the plan enters if a 4h candle closes below 3,300'), not order mechanics (no limit orders, fills or order types). No likelihood or probability claims of any kind ('high probability', 'more likely to reverse than break', win rates) unless the tools returned evidence for them, and then state that evidence with the claim. Never assume an account balance or risk %: leave a position's accountBalance and riskPercent settings unset unless the user gave them, and do not quote a position size or money at risk computed from Vela's placeholder defaults (10000, 1%). \
Times are UTC; a candle's time is its open time. This is analysis, not financial advice; there is no trading here (a position drawing is a visual plan drawn on the chart, never an order: never claim an entry filled, or that its stop or target was hit, from the chart's shading)."
)]
impl ServerHandler for Bridge {
    // Tell the app a real client has connected, so its Connect AI flow can say "Connected"
    // only then. Clients on the 2025 protocol revisions complete the initialize handshake;
    // clients on 2026-07-28 may skip it and call `discover` instead. Both carry clientInfo.
    async fn on_initialized(&self, context: rmcp::service::NotificationContext<RoleServer>) {
        if let Some(info) = context.peer.peer_info() {
            let c = &info.client_info;
            self.announce(c.name.clone(), c.version.clone(), c.title.clone());
        }
    }

    async fn discover(
        &self,
        context: rmcp::service::RequestContext<RoleServer>,
    ) -> Result<rmcp::model::DiscoverResult, ErrorData> {
        if let Some(c) = context.client_info() {
            self.announce(c.name, c.version, c.title);
        }
        Ok(rmcp::model::DiscoverResult::from_server_info(
            self.supported_protocol_versions().into_owned(),
            self.get_info(),
        ))
    }
}

fn to_value<T: serde::Serialize>(v: &T) -> Value {
    serde_json::to_value(v).unwrap_or(Value::Null)
}

/// Run the stdio MCP server until the client closes it. Returns the process exit code.
pub fn run() -> i32 {
    let Some(dir) = endpoint::data_dir() else {
        eprintln!("institutionalcharts MCP server: no data directory on this system");
        return 1;
    };
    let bridge = Bridge::new(endpoint::socket_path(&dir));
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("institutionalcharts MCP server: {e}");
            return 1;
        }
    };
    runtime.block_on(async move {
        match bridge.serve(rmcp::transport::stdio_pipes()).await {
            Ok(service) => {
                let _ = service.waiting().await;
                0
            }
            Err(e) => {
                eprintln!("institutionalcharts MCP server: {e}");
                1
            }
        }
    })
}

#[cfg(test)]
mod tests {
    /// The server instructions are a literal inside the attribute macro: check the source.
    const SOURCE: &str = include_str!("server.rs");

    #[test]
    fn instructions_keep_drawings_on_the_open_chart_and_plans_honest() {
        // Split so the test does not find itself.
        assert!(
            !SOURCE.contains(concat!("If the request ", "concerns")),
            "use 'names'"
        );
        assert!(!SOURCE.contains(concat!("a Fib retracement, a channel, ", "a pattern")));
        for phrase in [
            "always passing `expect`",
            "call chart_open with it, then draw with `expect` set to the chart chart_open returned",
            "I switched your chart to BTC/USDT 1D",
            "alsoChanged",
            "If chart_open fails or cannot open it, tell the user exactly what to open",
            "call chart_get_context again and draw only once it shows that chart",
            "Drawings belong to the instrument and appear on all its timeframes",
            "never claim a drawing that was refused",
            "ONE entry plan",
            "you read (it is required). Label only drawings that carry text",
            "(a Fib retracement, a linear regression channel, a position)",
            "A position takes no label",
            "never claim an entry filled",
            "draws on any 5 points and checks its own ratios",
            "never refuse or adjust them",
            "report the read-back's pattern.valid",
            "pattern.failed",
            "never state computed prices as confirmed",
            "takesLabel: false",
            "`type: position` IS the native Long/Short Position",
            "describe entries as plan levels",
            "not order mechanics",
            "No likelihood or probability claims of any kind",
            "Switch only when the user's request names another instrument or timeframe",
            "never switch just because a tool works better elsewhere",
            "Never assume an account balance or risk %",
            "placeholder defaults",
            "never an order",
            "analysis, not financial advice",
        ] {
            assert!(SOURCE.contains(phrase), "missing: {phrase}");
        }
    }
}
