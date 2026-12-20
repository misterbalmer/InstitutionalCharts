// AI assistants: the shared live state (the switch, connected clients, activity), the
// "AI assistants" section of the InstitutionalCharts panel, and the pieces the Connect AI flow
// (ai-connect.ts) builds from. Off until the user turns it on.
import { Checkbox } from '@luxalgo/vela-ui/checkbox';
import { api, events, type AiActivity, type AiClients, type AiStatus } from './ipc';
import { el, clear, button } from './dom';

/** Raised on `window` for every AI tool call (main.ts forwards the Rust event). */
export const AI_ACTIVITY_EVENT = 'cd-ai-activity';

export type Toast = (message: string, kind: 'success' | 'error') => void;

const TOOL_WORDS: Record<string, string> = {
    chart_get_context: 'read the chart',
    chart_get_candles: 'read candles',
    chart_list_drawings: 'listed drawings',
    chart_find_candidates: 'found candidates',
    chart_drawing_tools: 'looked up drawing tools',
    chart_open: 'opened a chart',
    drawings_create: 'drew',
    drawings_remove: 'removed drawings',
};

/** An assistant is offered only once its whole connection flow (Connect through the first
 *  drawing) has been tested with the real app: flip its flag then. Until then nothing about it
 *  is shown to users. */
export const CLAUDE_CODE_TESTED = true;
export const CLAUDE_DESKTOP_TESTED = true;
/** ChatGPT: its desktop app, which starts InstitutionalCharts itself from its own MCP
 *  configuration (`~/.codex/config.toml`). */
export const CHATGPT_TESTED = true;
/** Gemini and Grok each drew a verified native Short Position from their ordinary web chat
 *  (2026-12-19). They can only reach a public address, so they are offered only by a build
 *  that has a relay (`flagsFor`). */
export const GEMINI_TESTED = true;
export const GROK_TESTED = true;

export interface AssistantFlags {
    claudeCode: boolean;
    claudeDesktop: boolean;
    chatgpt: boolean;
    gemini: boolean;
    grok: boolean;
}

export const TESTED: AssistantFlags = {
    claudeCode: CLAUDE_CODE_TESTED,
    claudeDesktop: CLAUDE_DESKTOP_TESTED,
    chatgpt: CHATGPT_TESTED,
    gemini: GEMINI_TESTED,
    grok: GROK_TESTED,
};

/** What is offered with this build and status: the web chat apps that need the relay address
 *  only when the build has one. */
export function flagsFor(status: AiStatus | null, flags: AssistantFlags = TESTED): AssistantFlags {
    const relay = !!status?.relay?.available;
    return { ...flags, gemini: flags.gemini && relay, grok: flags.grok && relay };
}

/** The chat apps offered (the main picker). Claude Code is a developer tool: offered
 *  separately, under "For developers". */
export function supportedAssistants(flags: AssistantFlags = TESTED): { names: string[] } {
    const all: Array<[keyof AssistantFlags, string]> = [
        ['claudeDesktop', 'Claude Desktop'],
        ['chatgpt', 'ChatGPT'],
        ['gemini', 'Gemini'],
        ['grok', 'Grok'],
    ];
    return { names: all.filter(([k]) => flags[k]).map(([, n]) => n) };
}

/** A shell word: left bare when safe, single-quoted otherwise. */
function sh(word: string): string {
    return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** The one command that adds InstitutionalCharts to Claude Code for every project (user
 *  scope, stored in ~/.claude.json), as Claude Code's MCP documentation gives it. */
export function claudeCodeCommand(s: Pick<AiStatus, 'command' | 'env'>): string {
    const env = s.env ? ` -e ${s.env[0]}=${sh(s.env[1])}` : '';
    return `claude mcp add --scope user${env} institutionalcharts -- ${sh(s.command)} --mcp`;
}

export function clock(ms: number, now = Date.now()): string {
    const d = new Date(ms);
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return new Date(now).toDateString() === d.toDateString() ? hm : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${hm}`;
}

export type Connection =
    | { kind: 'loading' | 'unsupported' | 'off' | 'starting' | 'error' | 'waiting'; text: string }
    | { kind: 'connected'; text: string };

/** Where the connection stands. "Connected" comes only from a live presence connection a
 *  client opened after its MCP handshake, never from configuration. */
export function connection(s: AiStatus | null, now = Date.now()): Connection {
    if (!s) return { kind: 'loading', text: '' };
    if (!s.supported) return { kind: 'unsupported', text: 'Not available on this operating system yet: it works on Linux and macOS.' };
    if (!s.enabled) return { kind: 'off', text: 'AI assistants are switched off.' };
    if (s.error) return { kind: 'error', text: `Not available: ${s.error}` };
    if (!s.listening) return { kind: 'starting', text: 'Starting…' };
    if (s.clients.length) {
        return { kind: 'connected', text: `Connected: ${s.clients.map((c) => (c.version ? `${c.name} ${c.version}` : c.name)).join(', ')}` };
    }
    if (s.lastSeen) {
        const who = s.lastSeen.version ? `${s.lastSeen.name} ${s.lastSeen.version}` : s.lastSeen.name;
        return { kind: 'waiting', text: `Not connected — last connected ${who} at ${clock(s.lastSeen.at, now)}` };
    }
    return { kind: 'waiting', text: 'Not connected yet.' };
}

/** The name users know a client by: ChatGPT's desktop app runs its MCP servers through its
 *  Codex engine (which introduces itself as Codex). */
export function shownClient(name: string): string {
    if (/^(codex|codex-mcp-client)$/i.test(name)) return 'ChatGPT';
    return name;
}

export function activityLine(a: AiActivity): string {
    return `${clock(a.at)} · ${shownClient(a.client)} · ${a.ok ? a.summary : `${TOOL_WORDS[a.tool] ?? a.tool} failed: ${a.summary}`}`;
}

/** The AI state the panel section and the Connect AI flow share: one switch request at a time,
 *  the connected clients (`ai:clients`) and the activity, followed while anyone listens. */
export class AiStore {
    status: AiStatus | null = null;
    /** A switch request is on its way: the box shows `want` and stays locked. */
    pending = false;
    want = false;
    private asked = 0;
    private started = false;
    private readonly listeners = new Set<() => void>();
    // The newest client snapshot by the app's own revision: an older one, whether an event
    // or a status answer, never undoes it.
    private latestClients: AiClients | null = null;
    // Activity numbered as it arrives, so an answer to an older request never undoes it.
    private activitySeq = 0;
    private recentActivity: Array<{ seq: number; a: AiActivity }> = [];

    constructor(
        private readonly load: () => Promise<AiStatus> = () => api.aiStatus(),
        private readonly toggle: (on: boolean) => Promise<AiStatus> = (on) => api.aiSetEnabled(on),
    ) {}

    subscribe(fn: () => void): () => void {
        this.start();
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    private emit(): void {
        for (const fn of this.listeners) fn();
    }

    private start(): void {
        if (this.started) return;
        this.started = true;
        window.addEventListener(AI_ACTIVITY_EVENT, (e) => this.applyActivity((e as CustomEvent<AiActivity>).detail));
        void events.onAiClients((p) => this.applyClients(p)).catch(() => {});
        void events.onAiRelay((r) => this.applyRelay(r)).catch(() => {});
        this.refresh();
    }

    /** `ai:clients`: who is connected now. */
    applyClients(p: AiClients): void {
        if (this.latestClients && p.rev < this.latestClients.rev) return;
        this.latestClients = p;
        if (!this.status) return;
        this.status = { ...this.status, clients: p.clients, lastSeen: p.lastSeen, seen: p.seen, clientsRev: p.rev };
        this.emit();
    }

    /** `ai:relay`: the chat apps' address connected, dropped or changed. */
    applyRelay(r: AiStatus['relay']): void {
        if (!this.status) return;
        this.status = { ...this.status, relay: r };
        this.emit();
    }

    /** One AI tool call. */
    applyActivity(a: AiActivity): void {
        this.activitySeq++;
        this.recentActivity = [{ seq: this.activitySeq, a }, ...this.recentActivity].slice(0, 50);
        if (!this.status) return;
        this.status = { ...this.status, activity: [a, ...this.status.activity].slice(0, 50) };
        this.emit();
    }

    /** Take a status the app read at the moment `at` marks: a newer client snapshot and the
     *  activity that arrived since win over it. */
    private adopt(s: AiStatus, at: { activity: number }): void {
        let next = s;
        const known = this.latestClients;
        if (known && known.rev > s.clientsRev) next = { ...next, clients: known.clients, lastSeen: known.lastSeen, seen: known.seen, clientsRev: known.rev };
        else this.latestClients = { clients: s.clients, lastSeen: s.lastSeen, seen: s.seen, rev: s.clientsRev };
        if (this.activitySeq !== at.activity) {
            const newer = this.recentActivity
                .filter((r) => r.seq > at.activity)
                .map((r) => r.a)
                .filter((a) => !next.activity.some((b) => b.at === a.at && b.tool === a.tool && b.client === a.client && b.summary === a.summary));
            next = { ...next, activity: [...newer, ...next.activity].slice(0, 50) };
        }
        this.status = next;
    }

    /** Take the status a command answered with (asked at the moment the call started). */
    track<T extends { status: AiStatus }>(call: Promise<T>): Promise<T> {
        const at = this.marks();
        return call.then((r) => {
            this.adopt(r.status, at);
            this.emit();
            return r;
        });
    }

    private marks(): { activity: number } {
        return { activity: this.activitySeq };
    }

    refresh(): Promise<void> {
        const at = this.marks();
        return this.load().then(
            (s) => {
                this.adopt(s, at);
                this.emit();
            },
            () => {},
        );
    }

    setEnabled(on: boolean, toast: Toast): Promise<void> {
        const mine = ++this.asked;
        const at = this.marks();
        this.pending = true;
        this.want = on;
        this.emit();
        return this.toggle(on).then(
            (next) => {
                if (mine !== this.asked) return;
                this.pending = false;
                this.adopt(next, at);
                this.emit();
                if (next.error) toast(`AI access: ${next.error}`, 'error');
            },
            (e: unknown) => {
                if (mine !== this.asked) return;
                this.pending = false;
                this.emit();
                toast(`AI access: ${e instanceof Error ? e.message : String(e)}`, 'error');
            },
        );
    }
}

export const aiStore = new AiStore();

/** The "Allow AI assistants" switch (the same setting wherever it is shown). */
export function aiSwitch(id: string, toast: Toast): HTMLElement {
    const s = aiStore.status;
    const box = new Checkbox({
        id,
        checked: aiStore.pending ? aiStore.want : (s?.enabled ?? false),
        disabled: aiStore.pending || (s ? !s.supported : false),
        onCheckedChange: (on) => aiStore.setEnabled(on, toast),
    });
    return el('div', { class: 'cd-check' }, [box.el, el('label', { for: id }, ['Allow AI assistants to read the open chart and draw on it'])]);
}

export function copyText(text: string, toast: Toast): void {
    void navigator.clipboard.writeText(text).then(
        () => toast('Copied', 'success'),
        () => toast('Could not copy', 'error'),
    );
}

/** The panel's section, live while it is on screen: the switch, the connection, the way into
 *  the Connect AI flow and what assistants did lately. */
export function aiSection(toast: Toast, openConnect: () => void): { el: HTMLElement; refresh(): void; destroy(): void } {
    const root = el('div', { class: 'cd-ai' });

    const render = (): void => {
        clear(root);
        const s = aiStore.status;
        const c = connection(s);
        root.append(
            aiSwitch('cd-ai-enabled', toast),
            el('p', { class: 'cd-muted' }, [
                'Ask your own AI assistant about the chart in plain language; its drawings appear here as ordinary drawings in an “AI assistant” group. Assistants read candles through this app and can remove only their own drawings. No trading, no accounts. What an assistant reads goes to its provider, under that provider’s terms; InstitutionalCharts itself sends nothing anywhere.',
            ]),
        );
        if (c.kind === 'unsupported') {
            root.append(el('p', { class: 'cd-muted' }, [c.text]));
            return;
        }
        if (c.text && c.kind !== 'off') root.append(el('p', { class: c.kind === 'connected' ? 'cd-up' : c.kind === 'error' ? 'cd-down' : 'cd-muted' }, [c.text]));
        root.append(
            el('div', { class: 'cd-row' }, [button(c.kind === 'connected' ? 'Connect AI: steps and status…' : 'Connect AI…', openConnect, { primary: c.kind !== 'connected' })]),
            el('p', { class: 'cd-muted' }, [supportedAssistants(flagsFor(aiStore.status)).names.length ? `Supported: ${supportedAssistants(flagsFor(aiStore.status)).names.join(', ')}.` : '']),
        );
        if (s?.activity.length) {
            root.append(el('p', { class: 'cd-muted' }, ['Recent assistant activity:']));
            root.append(el('ul', { class: 'cd-list cd-ai-log' }, s.activity.slice(0, 8).map((a) => el('li', { class: a.ok ? '' : 'cd-down' }, [activityLine(a)]))));
        }
    };

    const off = aiStore.subscribe(render);
    render();
    return { el: root, refresh: () => aiStore.refresh(), destroy: off };
}
