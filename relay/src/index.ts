// The address chat apps (ChatGPT, Gemini, Grok) use to reach a user's InstitutionalCharts.
//
// Those apps reach MCP servers only at a public HTTPS address, and a desktop app has none. So
// InstitutionalCharts keeps one outgoing WebSocket to this relay (`/app/<address>`), and the
// chat app's MCP requests to `https://<relay>/mcp/<address>` are passed through that
// connection to the app, which answers them with its own MCP server (rmcp's Streamable HTTP
// service) and sends each answer back the same way.
//
// * One Durable Object per address (Cloudflare's per-name coordination point), holding the
//   app's connection with the WebSocket Hibernation API: idle, it costs nothing.
// * The address is 32 random bytes the app makes once and keeps; whoever has it can use the
//   chart, as with any MCP server URL. Only the app holding the key it registered with first
//   (its SHA-256 is stored) can take the address's app side.
// * Nothing is stored but that hash; requests and answers pass through memory only.

import { DurableObject } from 'cloudflare:workers';

export interface Env {
    CHART: DurableObjectNamespace<ChartRelay>;
}

/** 32 bytes, base64url without padding. */
const ADDRESS = /^[A-Za-z0-9_-]{43}$/;
/** The app's request lines are at most 4 MiB (its AI socket's limit); so are bodies here. */
const MAX_BODY = 4 * 1024 * 1024;
/** A tool call that reads candles can take a while; the app's own limits are shorter. */
const ANSWER_TIMEOUT_MS = 120_000;
/** Request headers the MCP server reads (Streamable HTTP). */
const REQUEST_HEADERS = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
/** Answer headers the chat app needs. */
const ANSWER_HEADERS = ['content-type', 'mcp-session-id'];

const text = (status: number, body: string, headers: Record<string, string> = {}): Response =>
    new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers } });

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const m = /^\/(app|mcp)\/([^/]+)$/.exec(new URL(request.url).pathname);
        if (!m || !ADDRESS.test(m[2]!)) return text(404, 'Not found');
        return env.CHART.getByName(m[2]!).fetch(request);
    },
} satisfies ExportedHandler<Env>;

/** What the relay sends the app, and what the app answers (one JSON text message each). */
interface Ask {
    t: 'req';
    id: string;
    method: string;
    headers: [string, string][];
    body: string;
}
interface Answer {
    t: 'res';
    id: string;
    status: number;
    headers: [string, string][];
    body: string;
}

async function sha256(s: string): Promise<string> {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sameText(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

export class ChartRelay extends DurableObject<Env> {
    /** Requests waiting for the app's answer (in memory: an open request keeps the object awake). */
    private waiting = new Map<string, { done: (r: Response) => void; timer: ReturnType<typeof setTimeout> }>();

    async fetch(request: Request): Promise<Response> {
        return new URL(request.url).pathname.startsWith('/app/') ? this.app(request) : this.mcp(request);
    }

    /** The app's own connection. */
    private async app(request: Request): Promise<Response> {
        if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return text(426, 'Expected a WebSocket upgrade', { Upgrade: 'websocket' });
        const key = /^Bearer (\S{43,128})$/.exec(request.headers.get('Authorization') ?? '')?.[1];
        if (!key) return text(401, 'Missing key');
        const hash = await sha256(key);
        const known = await this.ctx.storage.get<string>('appKeySha256');
        if (known && !sameText(known, hash)) return text(403, 'This address belongs to another InstitutionalCharts');
        if (!known) await this.ctx.storage.put('appKeySha256', hash);
        // One app per address: a newer connection (after a network change) replaces the older.
        for (const ws of this.ctx.getWebSockets()) ws.close(4000, 'replaced by a newer connection');
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server!);
        return new Response(null, { status: 101, webSocket: client });
    }

    /** A chat app's MCP request: passed to the app, its answer passed back. */
    private async mcp(request: Request): Promise<Response> {
        // No server-initiated stream (a GET may be refused with 405, per Streamable HTTP).
        if (request.method !== 'POST' && request.method !== 'DELETE') return text(405, 'Method not allowed', { Allow: 'POST, DELETE' });
        const app = this.ctx.getWebSockets()[0];
        if (!app) return text(503, 'InstitutionalCharts is not reachable: open it, and check that AI access is on (Connect AI).');
        if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) return text(413, 'Request too large');
        const body = await request.text();
        if (body.length > MAX_BODY) return text(413, 'Request too large');
        const headers: [string, string][] = [];
        for (const h of REQUEST_HEADERS) {
            const v = request.headers.get(h);
            if (v !== null) headers.push([h, v]);
        }
        const id = crypto.randomUUID();
        const ask: Ask = { t: 'req', id, method: request.method, headers, body };
        return new Promise<Response>((done) => {
            const timer = setTimeout(() => {
                this.waiting.delete(id);
                done(text(504, 'InstitutionalCharts did not answer in time.'));
            }, ANSWER_TIMEOUT_MS);
            this.waiting.set(id, { done, timer });
            try {
                app.send(JSON.stringify(ask));
            } catch {
                clearTimeout(timer);
                this.waiting.delete(id);
                done(text(503, 'InstitutionalCharts is not reachable right now.'));
            }
        });
    }

    async webSocketMessage(_ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
        if (typeof message !== 'string') return;
        let a: Answer;
        try {
            a = JSON.parse(message) as Answer;
        } catch {
            return;
        }
        if (a?.t !== 'res' || typeof a.id !== 'string') return;
        const w = this.waiting.get(a.id);
        if (!w) return;
        this.waiting.delete(a.id);
        clearTimeout(w.timer);
        const headers = new Headers({ 'cache-control': 'no-store' });
        for (const [k, v] of Array.isArray(a.headers) ? a.headers : []) if (ANSWER_HEADERS.includes(String(k).toLowerCase())) headers.set(k, String(v));
        const status = Number.isInteger(a.status) && a.status >= 200 && a.status <= 599 ? a.status : 502;
        w.done(new Response(status === 202 || status === 204 ? null : String(a.body ?? ''), { status, headers }));
    }

    async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
        this.failWaiting();
        // Reply to complete the closing handshake (codes 1005/1006 cannot be sent back).
        try {
            ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
        } catch {
            /* already closed */
        }
    }

    async webSocketError(): Promise<void> {
        this.failWaiting();
    }

    private failWaiting(): void {
        if (this.ctx.getWebSockets().length > 1) return; // another (newer) app connection carries on
        for (const [id, w] of this.waiting) {
            clearTimeout(w.timer);
            w.done(text(503, 'InstitutionalCharts disconnected before answering.'));
            this.waiting.delete(id);
        }
    }
}
