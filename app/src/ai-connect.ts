// "Connect AI": a topbar button (Vela's registerWidgetAction) that opens a list of assistants.
// Connect on one sets it up from here (AI access on, then the assistant's own setup: Claude
// Code's `claude mcp add`; for Claude Desktop its Desktop Extension, which Claude Desktop
// installs from its own dialog; for ChatGPT its desktop app's MCP configuration) and shows only the steps the assistant itself requires, with
// the live state. Only assistants whose flow has been tested
// are offered (the flags in ai-panel.ts). "Connected" appears only once the client has really
// connected (a presence connection after its MCP handshake), never from configuration.
import { registerIcon, registerWidgetAction } from '@vela/plugin';
import { Dialog } from '@luxalgo/vela-ui/dialog';
import { api, type AiAssistants, type AiStatus } from './ipc';
import { el, clear, button, confirmAction } from './dom';
import { TESTED, activityLine, flagsFor, aiStore, clock, connection, copyText, type AssistantFlags, type Toast } from './ai-panel';

export const CONNECT_AI_ACTION_ID = 'institutionalcharts.connect-ai';

/** The first request suggested once an assistant is connected. */
export const FIRST_REQUEST = 'Draw a short position on my chart';

/** The Claude Code permission rule that allows every InstitutionalCharts tool. */
export const PERMISSION_RULE = 'mcp__institutionalcharts';

export type Assistant = 'claudeCode' | 'claudeDesktop' | 'chatgpt' | 'gemini' | 'grok';

export const ASSISTANTS: Record<Assistant, { name: string; blurb: string }> = {
    claudeCode: { name: 'Claude Code', blurb: 'Anthropic’s assistant in your terminal.' },
    claudeDesktop: { name: 'Claude Desktop', blurb: 'Anthropic’s Claude app for your desktop.' },
    chatgpt: { name: 'ChatGPT', blurb: 'OpenAI’s ChatGPT app for your desktop.' },
    gemini: { name: 'Gemini', blurb: 'Google’s Gemini, in your browser at gemini.google.com.' },
    grok: { name: 'Grok', blurb: 'xAI’s Grok, in your browser at grok.com.' },
};

/** Chat apps that run on the internet: they reach InstitutionalCharts through a relay address
 *  (`relay.rs`, only in a build that has one), which the user adds in the chat app once. */
export const WEB: readonly Assistant[] = ['gemini', 'grok'];

export const isWeb = (a: Assistant): boolean => WEB.includes(a);

registerIcon(
    'cd-ai-plug',
    '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2v5M15 2v5M6 7h12v4a6 6 0 0 1-12 0zM12 17v5"/></svg>',
);

registerWidgetAction({
    id: CONNECT_AI_ACTION_ID,
    target: 'topbar',
    label: 'Connect AI',
    icon: 'cd-ai-plug',
    align: 'right',
    mobile: 'menu',
    run: (ctx) => openConnectAi(ctx.host, (m, k) => ctx.toast(m, k)),
});

/** The chat apps in the main picker, in order: ordinary chat apps whose whole journey has
 *  been demonstrated (their flags). */
export const MAIN: readonly Assistant[] = ['claudeDesktop', 'chatgpt', 'gemini', 'grok'];

/** Developer tools, offered apart under "For developers and testing". */
export const DEVELOPER: readonly Assistant[] = ['claudeCode'];

/** The assistants offered, in order (main picker first). */
export function offered(flags: AssistantFlags): Assistant[] {
    return [...MAIN, ...DEVELOPER].filter((a) => flags[a]);
}

/** The `clientInfo.name` each assistant sends in its MCP handshake: how a live connection is
 *  told apart. Claude Code sends `claude-code`, Claude Desktop `claude-ai`; ChatGPT's desktop
 *  app runs its servers through Codex, `codex-mcp-client` (in its program), and ChatGPT on the
 *  web sent `openai-mcp (Codex)` (2026-12-19). Other names are matched by the provider's word
 *  in them, the Claude apps' exactly. */
export const CLIENT_IDS: Record<Assistant, readonly string[]> = {
    claudeCode: ['claude-code'],
    claudeDesktop: ['claude-ai'],
    chatgpt: ['openai', 'chatgpt', 'codex'],
    gemini: ['gemini', 'google'],
    grok: ['grok', 'xai'],
};

/** Which assistant a client is, by the name it sent; null for any other client. */
export function assistantOf(client: string): Assistant | null {
    const id = client.toLowerCase();
    return (
        (Object.keys(CLIENT_IDS) as Assistant[]).find((a) =>
            a !== 'claudeCode' && a !== 'claudeDesktop' ? CLIENT_IDS[a].some((w) => new RegExp(`(^|[^a-z])${w}([^a-z]|$)`).test(id)) : CLIENT_IDS[a].includes(id),
        ) ?? null
    );
}

export type Live = { kind: 'connected' | 'seen' | 'never' | 'off'; text: string };

/** This assistant's own connection: connected now, when it last was, or never. "Connected"
 *  comes only from its live presence connection, never from configuration. */
export function live(a: Assistant, s: AiStatus | null, now = Date.now()): Live {
    if (!s || !s.enabled || !s.supported) return { kind: 'off', text: '' };
    const mine = s.clients.filter((c) => assistantOf(c.client ?? '') === a);
    if (mine.length) {
        const c = mine[0]!;
        return { kind: 'connected', text: a === 'chatgpt' ? 'Connected now' : `Connected now${c.version ? ` (${c.name} ${c.version})` : ''}` };
    }
    const seen = (s.seen ?? []).find((x) => assistantOf(x.client) === a);
    if (seen) return { kind: 'seen', text: `Not connected — last connected ${clock(seen.at, now)}` };
    return { kind: 'never', text: 'Not connected yet' };
}

/** Whether the assistant's own configuration lists this app with this executable; for a web
 *  chat app, whether the internet address it uses is set up (the chat app's own settings
 *  cannot be read from here). */
export function configured(a: Assistant, s: AiAssistants | null, status: AiStatus | null = null): boolean {
    if (isWeb(a)) return !!status?.relay?.on;
    if (!s) return false;
    if (a === 'claudeCode') return s.claudeCode.listed === 'current';
    if (a === 'chatgpt') return s.chatgpt.listed === 'current';
    // Claude Desktop keeps its extensions itself: it counts as set up once it has connected,
    // unless the user disconnected it here.
    if (status?.claudeDesktopOff) return false;
    return live(a, status).kind === 'connected' || live(a, status).kind === 'seen';
}

/** Web chat apps need nothing installed. Claude Desktop: `null`, never told. Anthropic documents
 *  no way for another app to detect it, and the old folder check missed its Windows MSIX
 *  package; Connect opens the extension, as documented, and the system hands it to Claude. */
export function installed(a: Assistant, s: AiAssistants | null): boolean | null {
    if (isWeb(a)) return true;
    if (!s || a === 'claudeDesktop') return null;
    return a === 'claudeCode' ? s.claudeCode.installed : s.chatgpt.installed;
}

/** A card's badge: its setup, as read from the assistant's own configuration. */
export function badge(a: Assistant, s: AiAssistants | null, status: AiStatus | null = null): { text: string; cls: string } {
    if (isWeb(a)) return configured(a, s, status) ? { text: 'Address on', cls: 'cd-up' } : { text: 'Not set up', cls: 'cd-muted' };
    if (!s) return { text: 'Checking…', cls: 'cd-muted' };
    if (configured(a, s, status)) return { text: 'Set up', cls: 'cd-up' };
    if (installed(a, s) === false) return { text: 'Not installed', cls: 'cd-muted' };
    return { text: 'Not set up', cls: 'cd-muted' };
}

/** Shown beside every Connect: the click is the user's consent. */
export function consent(a: Assistant): string {
    return `Connect lets ${ASSISTANTS[a].name} read the open chart and draw on it.`;
}

/** Where to get an assistant that is not installed. */
export const INSTALL_HINT: Record<Assistant, string> = {
    claudeCode: 'Claude Code isn’t installed — see code.claude.com.',
    claudeDesktop: '',
    chatgpt: 'ChatGPT’s desktop app isn’t installed — see learn.chatgpt.com/codex/app.',
    gemini: '',
    grok: '',
};

/** Each web chat app's own steps to add an InstitutionalCharts address, once (as the user's
 *  accounts showed them on 2026-12-19); kept for when a stable address is decided. */
export const WEB_SETUP: Record<'gemini' | 'grok', { site: string; steps: string[]; note: string; tip: string }> = {
    // Google: support.google.com/gemini/answer/17209137 (read 2026-12-19).
    gemini: {
        site: 'gemini.google.com',
        steps: [
            'In your browser, open gemini.google.com and sign in with a personal Google Account.',
            'Click Settings, then Connected Apps.',
            'Under Custom apps, click Add a custom app and enter your address as the MCP server URL.',
            'Click Next and follow the steps on screen.',
        ],
        note: 'Google lists these requirements: 18 or over, in the US, a personal Google Account, Gemini Apps History on, English.',
        tip: 'When Gemini asks to use InstitutionalCharts, choose Always allow.',
    },
    // xAI: docs.grok.com/grok/connectors (read 2026-12-19).
    grok: {
        site: 'grok.com/connectors',
        steps: [
            'In your browser, open grok.com/connectors and sign in.',
            'Click New Connector, then Custom.',
            'Enter your address as the MCP server URL and save.',
        ],
        note: 'xAI: connectors are available to all Grok users.',
        tip: 'If Grok asks to use InstitutionalCharts, allow it.',
    },
};

export interface ConnectView {
    status: AiStatus | null;
    pending: boolean;
    flags: AssistantFlags;
    page: 'list' | Assistant;
    assistants: AiAssistants | null;
    /** An assistant whose Connect or Disconnect is under way. */
    busy: Assistant | null;
    results: Partial<Record<Assistant, { ok: boolean; message: string }>>;
}

export interface ConnectActions {
    toast: Toast;
    show(page: 'list' | Assistant): void;
    connect(a: Assistant): void;
    disconnect(a: Assistant): void;
    /** A new chat-app address (the old one stops working). */
    renew(): void;
}

type StepState = 'done' | 'now' | 'later';

function step(n: number, state: StepState, title: string, body: Array<Node | string | null>): HTMLElement {
    return el('li', { class: `cd-step cd-step-${state}` }, [
        el('span', { class: 'cd-step-mark', 'aria-hidden': 'true' }, [state === 'done' ? '✓' : String(n)]),
        el('div', { class: 'cd-step-body' }, [el('div', { class: 'cd-step-title' }, [title, state === 'done' ? el('span', { class: 'cd-sr' }, [' (done)']) : null]), ...body]),
    ]);
}

function codeLine(text: string, toast: Toast): HTMLElement {
    return el('div', { class: 'cd-step-code' }, [el('pre', { class: 'cd-ai-cmd' }, [text]), button('Copy', () => copyText(text, toast))]);
}

const p = (text: string, cls = ''): HTMLElement => el('p', cls ? { class: cls } : {}, [text]);

/** The steps after setup: the one the assistant requires, the live connection, the first try. */
export function afterSetup(v: Pick<ConnectView, 'status' | 'pending'>, a: Assistant): StepState[] {
    const connected = !v.pending && live(a, v.status).kind === 'connected';
    const names = new Set((v.status?.clients ?? []).filter((c) => assistantOf(c.client ?? '') === a).map((c) => c.name));
    const drew = !!v.status?.activity.some((x) => x.ok && x.tool === 'drawings_create' && names.has(x.client));
    return [connected ? 'done' : 'now', connected ? 'done' : 'now', drew ? 'done' : connected ? 'now' : 'later'];
}

function renderList(root: HTMLElement, v: ConnectView, act: ConnectActions): void {
    const c = connection(v.status);
    root.append(p('Choose the AI assistant you use. InstitutionalCharts sets it up for you.', 'cd-muted'));
    // Where AI access cannot work, nothing can be connected.
    const unsupported = c.kind === 'unsupported';
    if (unsupported) root.append(p(c.text, 'cd-down'));
    const card = (a: Assistant): HTMLElement => {
        const b = badge(a, v.assistants, v.status);
        const busy = v.busy === a;
        const missing = installed(a, v.assistants) === false;
        const set = configured(a, v.assistants, v.status);
        const l = live(a, v.status);
        return el('div', { class: 'cd-ai-card', 'data-assistant': a }, [
            el('div', { class: 'cd-ai-card-text' }, [
                el('div', { class: 'cd-ai-card-name' }, [ASSISTANTS[a].name]),
                p(ASSISTANTS[a].blurb, 'cd-muted'),
                p(missing && !set ? INSTALL_HINT[a] : b.text, `${b.cls} cd-ai-card-badge`),
                set && l.text ? p(l.kind === 'connected' ? `${l.text} ✓` : l.text, `${l.kind === 'connected' ? 'cd-up' : 'cd-muted'} cd-ai-card-live`) : null,
                !set && !missing && !unsupported ? p(consent(a), 'cd-muted cd-ai-card-consent') : null,
            ]),
            unsupported
                ? null
                : el('div', { class: 'cd-row' }, [
                      set || isWeb(a)
                          ? button(set ? 'Open' : 'Connect', () => act.show(a), { primary: !set })
                          : button(busy ? 'Connecting…' : 'Connect', () => act.connect(a), { primary: !missing, disabled: busy || missing || v.pending }),
                  ]),
        ]);
    };
    const main = MAIN.filter((a) => v.flags[a]);
    const dev = DEVELOPER.filter((a) => v.flags[a]);
    root.append(el('div', { class: 'cd-ai-cards' }, main.map(card)));
    if (dev.length) {
        root.append(
            el('details', { class: 'cd-ai-dev' }, [
                el('summary', {}, ['For developers and testing']),
                el('div', { class: 'cd-ai-cards' }, dev.map(card)),
            ]),
        );
    }
}

function renderAssistant(root: HTMLElement, v: ConnectView, a: Assistant, act: ConnectActions): void {
    const name = ASSISTANTS[a].name;
    if (isWeb(a)) {
        renderWeb(root, v, a as 'gemini' | 'grok', act);
        return;
    }
    const s = v.assistants;
    const c = connection(v.status);
    const result = v.results[a];
    const busy = v.busy === a;
    // Claude Desktop: once Connect has opened its Install dialog, the steps follow.
    const set = configured(a, s, v.status) || (a === 'claudeDesktop' && !!result?.ok && !v.status?.claudeDesktopOff);
    const toast = act.toast;
    root.append(el('div', { class: 'cd-row' }, [button('← All assistants', () => act.show('list'))]), el('h3', { class: 'cd-ai-page-title' }, [name]));
    if (c.kind === 'unsupported') {
        root.append(p(c.text, 'cd-down'));
        return;
    }
    if (result) root.append(result.ok ? p(result.message, 'cd-up') : el('pre', { class: 'cd-ai-cmd cd-down' }, [result.message]));

    const isInstalled = installed(a, s);
    if (isInstalled === false) {
        root.append(p(INSTALL_HINT[a], 'cd-down'));
        if (a === 'claudeCode' && s) root.append(p('Once it is installed, Connect sets it up; or run this in a terminal yourself:', 'cd-muted'), codeLine(s.claudeCode.command, toast));
    }

    // Connect: when the assistant is not set up, or AI access is off.
    if (!set || c.kind === 'off' || c.kind === 'error') {
        const blocked = isInstalled === false;
        root.append(
            p(consent(a), 'cd-muted'),
            el('div', { class: 'cd-row' }, [button(busy ? 'Connecting…' : `Connect ${name}`, () => act.connect(a), { primary: true, disabled: busy || blocked || v.pending })]),
        );
        if (!set) return;
    }

    const states = afterSetup(v, a);
    const mine = live(a, v.status);
    const liveText =
        mine.kind === 'connected'
            ? `${mine.text} ✓`
            : c.kind === 'starting'
              ? 'Starting…'
              : c.kind === 'error'
                ? c.text
                : c.kind === 'off'
                  ? 'AI access is off: Connect switches it on.'
                  : `Waiting for ${name} to connect… (${mine.text})`;
    const required =
        a === 'claudeCode'
            ? step(1, states[0]!, 'Start Claude Code', [p('In a terminal, run claude. In a Claude Code session that is already open, type /mcp and reconnect.')])
            : a === 'chatgpt'
              ? step(1, states[0]!, s?.chatgpt.running === false ? 'Open ChatGPT' : 'Restart ChatGPT', [
                    p(
                        s?.chatgpt.running === false
                            ? 'Open the ChatGPT app: it starts InstitutionalCharts by itself, now and every time it opens.'
                            : 'In ChatGPT, open Settings → MCP servers and click Restart, or quit and reopen ChatGPT. From then on it starts InstitutionalCharts by itself.',
                    ),
                ])
              : step(1, states[0]!, 'Install in Claude Desktop', [
                  p('Claude Desktop shows an Install dialog for the InstitutionalCharts extension: click Install. From then on Claude Desktop starts it by itself whenever it opens.'),
                  p('No dialog? Click Connect again with Claude Desktop open, or in Claude Desktop open Settings → Extensions → Advanced settings → Install Extension… and choose institutionalcharts.mcpb from InstitutionalCharts’ installation folder.', 'cd-muted'),
              ]);
    const tip =
        a === 'claudeCode'
            ? `The first time it uses an InstitutionalCharts tool, Claude Code asks for your permission: allow it. To allow all InstitutionalCharts tools at once, type /permissions and add the allow rule ${PERMISSION_RULE}.`
            : a === 'chatgpt'
              ? 'If ChatGPT asks to use an InstitutionalCharts tool, allow it. In the message box, typing /mcp lists the servers ChatGPT is connected to.'
              : 'If Claude asks to use InstitutionalCharts, choose Always allow. If it doesn’t see the tools, click + in the message box → Connectors and switch InstitutionalCharts on.';
    const latest = v.status?.activity[0];
    root.append(
        el('ol', { class: 'cd-steps' }, [
            required,
            step(2, states[1]!, 'Connected', [p(liveText, mine.kind === 'connected' ? 'cd-up cd-step-status' : c.kind === 'error' ? 'cd-down' : 'cd-muted cd-step-status')]),
            step(3, states[2]!, 'Try it', [
                p(a === 'claudeCode' ? 'In Claude Code, type:' : 'In a new chat, type:'),
                codeLine(FIRST_REQUEST, toast),
                p(tip, 'cd-muted'),
                latest ? p(`Latest: ${activityLine(latest)}`, latest.ok ? '' : 'cd-down') : p('The drawing appears on your chart, and its activity here.', 'cd-muted'),
            ]),
        ]),
        el('div', { class: 'cd-row' }, [button(busy ? 'Working…' : 'Disconnect', () => act.disconnect(a), { disabled: busy, title: `Remove InstitutionalCharts from ${name}` })]),
    );
}

const RELAY_STATE: Record<string, string> = {
    connected: 'Your address is on: InstitutionalCharts can be reached while it is open.',
    connecting: 'Connecting your address…',
    refused: 'The address service refused this address. Use New address below.',
    off: 'Your address is off.',
};

/** ChatGPT, Gemini, Grok: Connect switches on the app's address (made once, kept across
 *  restarts); the page shows it and the chat app's own steps for adding it, which only the
 *  user can do in that chat app. */
function renderWeb(root: HTMLElement, v: ConnectView, a: 'gemini' | 'grok', act: ConnectActions): void {
    const name = ASSISTANTS[a].name;
    const setup = WEB_SETUP[a];
    const relay = v.status?.relay;
    const c = connection(v.status);
    const result = v.results[a];
    const busy = v.busy === a;
    const toast = act.toast;
    root.append(el('div', { class: 'cd-row' }, [button('← All assistants', () => act.show('list'))]), el('h3', { class: 'cd-ai-page-title' }, [name]));
    if (c.kind === 'unsupported') {
        root.append(p(c.text, 'cd-down'));
        return;
    }
    if (result) root.append(result.ok ? p(result.message, 'cd-up') : el('pre', { class: 'cd-ai-cmd cd-down' }, [result.message]));
    if (!relay?.on || c.kind === 'off' || c.kind === 'error') {
        root.append(
            p(`${consent(a)} ${name} reaches it through a private internet address that InstitutionalCharts keeps for you; you add that address in ${name} once.`, 'cd-muted'),
            el('div', { class: 'cd-row' }, [button(busy ? 'Connecting…' : `Connect ${name}`, () => act.connect(a), { primary: true, disabled: busy || v.pending })]),
        );
        if (!relay?.on) return;
    }
    const mine = live(a, v.status);
    const connected = mine.kind === 'connected';
    const drew = (v.status?.activity ?? []).some((x) => x.ok && x.tool === 'drawings_create' && assistantOf(x.client) === a);
    root.append(
        el('ol', { class: 'cd-steps' }, [
            step(1, relay.address ? 'done' : 'now', 'Your address', [
                relay.address ? codeLine(relay.address, toast) : p('Making your address…', 'cd-muted'),
                p(RELAY_STATE[relay.state] ?? '', relay.state === 'connected' ? 'cd-up' : relay.state === 'refused' ? 'cd-down' : 'cd-muted'),
                p('Keep it private: whoever has it can read your open chart and draw on it. It stays the same after a restart.', 'cd-muted'),
            ]),
            step(2, connected ? 'done' : 'now', `Add it in ${name}`, [el('ol', { class: 'cd-substeps' }, setup.steps.map((t) => el('li', {}, [t]))), p(setup.note, 'cd-muted')]),
            step(3, connected ? 'done' : 'later', 'Connected', [p(connected ? `${mine.text} ✓` : `Waiting for ${name} to connect… (${mine.text})`, connected ? 'cd-up cd-step-status' : 'cd-muted cd-step-status')]),
            step(4, drew ? 'done' : connected ? 'now' : 'later', 'Try it', [p('In a new chat, type:'), codeLine(FIRST_REQUEST, toast), p(setup.tip, 'cd-muted')]),
        ]),
        el('div', { class: 'cd-row' }, [
            button('New address', () => act.renew(), { disabled: busy, title: 'Make a new address: the old one stops working, so each chat app must be given the new one' }),
            button(busy ? 'Working…' : 'Switch off the address', () => act.disconnect(a), { disabled: busy, title: 'Gemini and Grok can no longer reach InstitutionalCharts' }),
        ]),
        p('One address serves Gemini and Grok: switching it off stops both.', 'cd-muted'),
    );
}

/** The flow's content for `v` (pure: the dialog re-renders it on every change). */
export function renderConnect(root: HTMLElement, v: ConnectView, act: ConnectActions): void {
    clear(root);
    const page = v.page !== 'list' && v.flags[v.page] ? v.page : 'list';
    if (page === 'list') renderList(root, v, act);
    else renderAssistant(root, v, page, act);
}

const message = (e: unknown): string => (e instanceof Error ? e.message : typeof e === 'object' && e && 'message' in e ? String((e as { message: unknown }).message) : String(e));

let open: { host: HTMLElement; dialog: Dialog; follow(): void } | null = null;

/** Open the Connect AI flow in `host` (the shell's themed root). */
export function openConnectAi(host: HTMLElement, toast: Toast): void {
    if (open && open.host !== host) {
        open.dialog.destroy();
        open = null;
    }
    if (!open) {
        const root = el('div', { class: 'cd-connect' });
        let off: (() => void) | null = null;
        const view: Omit<ConnectView, 'status' | 'pending'> = { flags: TESTED, page: 'list', assistants: null, busy: null, results: {} };
        const draw = (): void => renderConnect(root, { ...view, flags: flagsFor(aiStore.status, view.flags), status: aiStore.status, pending: aiStore.pending }, actions);
        const check = (): void => {
            void api.aiAssistants().then(
                (s) => {
                    view.assistants = s;
                    draw();
                },
                () => {},
            );
        };
        const run = (a: Assistant, call: Promise<{ status: AiStatus; assistants: AiAssistants; message: string }>): void => {
            view.busy = a;
            view.page = a;
            delete view.results[a];
            draw();
            void aiStore.track(call).then(
                (r) => {
                    view.busy = null;
                    view.assistants = r.assistants;
                    view.results[a] = { ok: true, message: r.message };
                    draw();
                },
                (e: unknown) => {
                    view.busy = null;
                    view.results[a] = { ok: false, message: message(e) };
                    draw();
                    check();
                    aiStore.refresh();
                },
            );
        };
        const actions: ConnectActions = {
            toast,
            show: (page) => {
                view.page = page;
                draw();
            },
            connect: (a) => run(a, api.aiConnect(a)),
            disconnect: (a) => run(a, api.aiDisconnect(a)),
            renew: () => {
                void confirmAction(root, 'Make a new address? The current one stops working: Gemini and Grok must each be given the new one.', 'Make a new address').then((yes) => {
                    if (!yes) return;
                    void aiStore.track(api.aiRelayRenew().then((status) => ({ status }))).then(
                        () => toast('New address made: add it in your chat apps again.', 'success'),
                        (e: unknown) => toast(message(e), 'error'),
                    );
                });
            },
        };
        const dialog = new Dialog({
            title: 'Connect AI',
            host,
            draggable: true,
            // The chart stays usable behind it: the first drawing arrives there.
            modal: false,
            className: 'cd-connect-dialog',
            content: (b) => b.append(root),
            // Follow the live state only while on screen.
            onOpenChange: (isOpen) => {
                if (isOpen) return;
                off?.();
                off = null;
            },
        });
        const follow = (): void => {
            off ??= aiStore.subscribe(draw);
            draw();
            aiStore.refresh();
            check();
        };
        open = { host, dialog, follow };
    }
    open.dialog.show();
    open.follow();
}
