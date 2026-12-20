// Typed wrappers over the Rust commands (src-tauri/src/commands.rs). Every market-data
// request goes through the Rust side: the page itself has no network access (see the CSP).
import { invoke, Channel } from '@tauri-apps/api/core';
import type { PriceRule } from './format';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export interface Bar {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
}

export interface History {
    bars: Bar[];
    exhausted: boolean;
}

export type MarketKind = 'spot' | 'perpetual' | 'futures';

export interface Instrument {
    venue: string;
    symbol: string;
    display: string;
    base: string;
    quote: string;
    kind: MarketKind;
    settle: string | null;
    linear: boolean | null;
    /** Which prices the instrument trades at (absent when the exchange's list did not say). */
    priceRule?: PriceRule | null;
    listedAt: number | null;
    expiresAt: number | null;
}

export interface VenueInfo {
    id: string;
    exchange: string;
    name: string;
    historyNote: string;
    pageLimit: number;
    timeframes: string[];
}

export interface BootPayload {
    version: string;
    dataDir: string;
    logPath: string;
    recoveredFrom: string | null;
    /** The CandleDesk database (this app's former name) that could not be carried over. */
    legacyFailed: string | null;
    schemaVersion: number;
    kv: Record<string, string>;
    venues: VenueInfo[];
    selftest: string | null;
}

export type StreamStatus =
    | { state: 'connecting' }
    | { state: 'live' }
    | { state: 'reconnecting'; attempt: number; retryInMs: number; reason: string };

export type StreamMsg =
    | ({ type: 'bar'; closed: boolean } & Bar)
    | { type: 'status'; status: StreamStatus };

export type Condition = 'crossing' | 'crossingUp' | 'crossingDown';
export type Frequency = 'once' | 'recurring';

export interface Alert {
    id: number;
    instrument: string;
    condition: Condition;
    price: number;
    frequency: Frequency;
    cooldownMs: number;
    enabled: boolean;
    sound: boolean;
    note: string;
    createdAt: number;
    lastTriggeredAt: number | null;
    triggerCount: number;
}

export interface AlertEvent {
    id: number;
    alertId: number | null;
    instrument: string;
    condition: Condition;
    level: number;
    direction: 'up' | 'down';
    price: number;
    at: number;
    late: boolean;
    note: string;
}

export interface GateSnapshot {
    name: string;
    used: number;
    capacity: number;
    requests: number;
    weight: number;
    throttledWaits: number;
    rateLimited: number;
    blockedMs: number;
}

export interface NetStats {
    gates: GateSnapshot[];
    bytesIn: number;
    networkErrors: number;
    httpErrors: number;
    droppedBars: number;
    historyCalls: number;
    streams: {
        topics: number;
        endpointsConnected: number;
        connects: number;
        disconnects: number;
        framesIn: number;
        barsIn: number;
        barsDropped: number;
        serverErrors: number;
        resyncs: number;
        refused: number;
    };
    /** Watchlist ticker feeds. */
    tickers: {
        connections: number;
        connects: number;
        framesIn: number;
        tickersIn: number;
        subscribeFrames: number;
        snapshots: number;
        topics: number;
    };
}

/** The typed error every command fails with. */
export interface CmdError {
    kind: string;
    message: string;
    retryAfterMs?: number;
}

export function isCmdError(e: unknown): e is CmdError {
    return typeof e === 'object' && e !== null && typeof (e as CmdError).kind === 'string' && typeof (e as CmdError).message === 'string';
}

/** A command failure as an Error (Vela logs and reports `Error`s). */
export class BackendError extends Error {
    constructor(readonly detail: CmdError) {
        super(detail.message);
        this.name = 'BackendError';
    }
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    try {
        return await invoke<T>(cmd, args);
    } catch (e) {
        throw isCmdError(e) ? new BackendError(e) : e instanceof Error ? e : new Error(String(e));
    }
}

/** One AI tool call, as the App panel lists it. */
export interface AiActivity {
    at: number;
    client: string;
    tool: string;
    ok: boolean;
    summary: string;
}

export interface AiStatus {
    /** Whether this operating system can offer AI access at all. */
    supported: boolean;
    enabled: boolean;
    listening: boolean;
    socket: string;
    /** This executable: an AI client runs it with `--mcp`. */
    command: string;
    /** Debug runs with their own data directory: the variable the command needs. */
    env: [string, string] | null;
    error: string | null;
    activity: AiActivity[];
    /** AI clients connected now: each holds a live connection opened after its MCP handshake.
     *  Never filled from configuration. */
    clients: AiClient[];
    /** The last client that was connected, after it left. */
    lastSeen: AiLastSeen | null;
    /** Each client's own last connection (by `client`), newest first. */
    seen: AiLastSeen[];
    /** The revision of `clients`/`lastSeen`, as in `ai:clients`. */
    clientsRev: number;
    /** The address ChatGPT, Gemini and Grok use (the relay). */
    relay: AiRelay;
    /** The user disconnected Claude Desktop: InstitutionalCharts refuses its calls until Connect. */
    claudeDesktopOff: boolean;
}

/** The chat apps' address: `available` when this build has a relay; `on` once a chat app was
 *  connected (until Disconnect). */
export interface AiRelay {
    available: boolean;
    on: boolean;
    state: 'off' | 'connecting' | 'connected' | 'refused';
    address: string | null;
    problem: string | null;
}

/** Claude Desktop's configuration file and whether it lists InstitutionalCharts. */
export interface AiDesktopConfig {
    path: string | null;
    state: 'noFile' | 'absent' | 'current' | 'different' | 'invalid';
    problem: string | null;
    /** The entry, ready to paste by hand. */
    snippet: string;
}

/** Where each assistant Connect AI sets up stands. */
export interface AiAssistants {
    claudeCode: {
        installed: boolean;
        claude: string | null;
        /** In Claude Code's user configuration: with this executable (`current`) or another. */
        listed: 'absent' | 'current' | 'different' | 'unknown';
        /** The command, for the copy fallback. */
        command: string;
    };
    /** `running`: null where it cannot be told. */
    claudeDesktop: { installed: boolean; running: boolean | null; config: AiDesktopConfig };
    /** The ChatGPT desktop app: its MCP configuration (`~/.codex/config.toml`) lists this
     *  executable (`current`) or another (`other`). `running`: null where it cannot be told. */
    chatgpt: { installed: boolean; running: boolean | null; listed: 'no' | 'current' | 'other' | 'invalid'; path: string | null };
}

/** What Connect / Disconnect did. */
export interface AiConnected {
    status: AiStatus;
    assistants: AiAssistants;
    message: string;
}

/** An AI client connected now, as it introduced itself (`clientInfo`). */
export interface AiClient {
    id: number;
    /** `clientInfo.name` as the client sent it (for example `claude-code`). */
    client: string;
    /** What to show: its `clientInfo.title` when sent, else its name. */
    name: string;
    version: string;
    /** When it connected (ms). */
    since: number;
    pid: number | null;
}

export interface AiLastSeen {
    /** `clientInfo.name` as the client sent it. */
    client: string;
    name: string;
    version: string;
    /** When it disconnected (ms). */
    at: number;
}

/** `ai:clients`: sent on every connect and disconnect. */
export interface AiClients {
    clients: AiClient[];
    lastSeen: AiLastSeen | null;
    seen: AiLastSeen[];
    /** Goes up with every change: a snapshot with a lower one is older. */
    rev: number;
}

export const api = {
    boot: () => call<BootPayload>('boot'),
    kvSet: (key: string, value: string | null) => call<void>('kv_set', { key, value }),
    drawingsAll: () => call<Record<string, string>>('drawings_all'),
    drawingsSet: (instrument: string, data: string | null) => call<void>('drawings_set', { instrument, data }),
    instruments: (venue: string) => call<Instrument[]>('instruments', { venue }),
    history: (venue: string, symbol: string, tf: string, range: { from?: number; to?: number; limit?: number }) =>
        call<History>('history', { venue, symbol, tf, range }),
    cancelStale: (keep: Array<[string, string, string]>) => call<void>('cancel_stale', { keep }),
    async subscribe(venue: string, symbol: string, tf: string, onMsg: (m: StreamMsg) => void): Promise<number> {
        const channel = new Channel<StreamMsg>();
        channel.onmessage = onMsg;
        return call<number>('subscribe', { venue, symbol, tf, onEvent: channel });
    },
    unsubscribe: (id: number) => call<void>('unsubscribe', { id }),
    alerts: () => call<Alert[]>('alerts_list'),
    alertSave: (alert: Alert) => call<Alert>('alert_save', { alert }),
    alertDelete: (id: number) => call<boolean>('alert_delete', { id }),
    alertEvents: (limit = 200) => call<AlertEvent[]>('alert_events', { limit }),
    alertEventsClear: () => call<void>('alert_events_clear'),
    alertFeeds: () => call<{ statuses: Record<string, StreamStatus>; lastPrices: Record<string, number> }>('alert_feeds'),
    netStats: () => call<NetStats>('net_stats'),
    quotesListen(onBatch: (batch: QuoteMsg[]) => void): Promise<void> {
        const channel = new Channel<QuoteMsg[]>();
        channel.onmessage = onBatch;
        return call<void>('quotes_listen', { onBatch: channel });
    },
    quotesSet: (instruments: string[]) => call<string[]>('quotes_set', { instruments }),
    aiStatus: () => call<AiStatus>('ai_status'),
    aiSetEnabled: (enabled: boolean) => call<AiStatus>('ai_set_enabled', { enabled }),
    aiAssistants: () => call<AiAssistants>('ai_assistants'),
    aiConnect: (assistant: 'claudeCode' | 'claudeDesktop' | 'chatgpt' | 'gemini' | 'grok') => call<AiConnected>('ai_connect', { assistant }),
    aiDisconnect: (assistant: 'claudeCode' | 'claudeDesktop' | 'chatgpt' | 'gemini' | 'grok') => call<AiConnected>('ai_disconnect', { assistant }),
    aiRelayRenew: () => call<AiStatus>('ai_relay_renew'),
    aiReply: (id: number, ok: boolean, result: unknown) => call<void>('ai_reply', { id, ok, result: result ?? null }),
    selftestSnapshot: (name: string) => call<void>('selftest_snapshot', { name }),
    selftestWrite: (name: string, text?: string, bytes?: number[]) => call<void>('selftest_write', { name, text: text ?? null, bytes: bytes ?? null }),
};

/** The exchange's own 24h ticker (fields it does not publish are null). */
export interface Ticker {
    last: number;
    reference: number | null;
    change: number | null;
    high: number | null;
    low: number | null;
    baseVolume: number | null;
    quoteVolume: number | null;
    time: number;
}

export type QuoteMsg = { type: 'ticker'; instrument: string; ticker: Ticker } | { type: 'status'; venue: string; status: StreamStatus };

export interface AlertFired {
    event: AlertEvent;
    sound: boolean;
    alert: Alert | null;
}

export const events = {
    onAlertFired: (cb: (p: AlertFired) => void): Promise<UnlistenFn> => listen<AlertFired>('alert-fired', (e) => cb(e.payload)),
    onAlertFeed: (cb: (p: { instrument: string; status: StreamStatus }) => void): Promise<UnlistenFn> =>
        listen<{ instrument: string; status: StreamStatus }>('alert-feed', (e) => cb(e.payload)),
    onAiClients: (cb: (p: AiClients) => void): Promise<UnlistenFn> => listen<AiClients>('ai:clients', (e) => cb(e.payload)),
    onAiRelay: (cb: (p: AiRelay) => void): Promise<UnlistenFn> => listen<AiRelay>('ai:relay', (e) => cb(e.payload)),
};
