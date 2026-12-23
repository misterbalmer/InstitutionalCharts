import { describe, expect, it } from 'vitest';
import { AiStore, TESTED, activityLine, flagsFor, claudeCodeCommand, connection, supportedAssistants, type AssistantFlags } from '../src/ai-panel';
import { FIRST_REQUEST, INSTALL_HINT, WEB_SETUP, PERMISSION_RULE, afterSetup, assistantOf, badge, live as liveOf, offered, renderConnect, type ConnectActions, type ConnectView } from '../src/ai-connect';
import type { AiAssistants, AiStatus } from '../src/ipc';

const base: AiStatus = {
    supported: true,
    enabled: true,
    listening: true,
    socket: '/d/ai.sock',
    relay: { available: false, on: false, state: 'off', address: null, problem: null },
    claudeDesktopOff: false,
    command: '/usr/bin/institutionalcharts',
    env: null,
    error: null,
    activity: [],
    clients: [],
    lastSeen: null,
    seen: [],
    clientsRev: 0,
};

describe('Claude Code connect command', () => {
    it('adds the installed executable with --mcp at user scope', () => {
        expect(claudeCodeCommand(base)).toBe('claude mcp add --scope user institutionalcharts -- /usr/bin/institutionalcharts --mcp');
    });

    it('quotes a path with spaces for the shell and carries a debug data directory', () => {
        expect(claudeCodeCommand({ command: "/opt/My Apps/it's/institutionalcharts", env: ['INSTITUTIONALCHARTS_DATA_DIR', '/tmp/x y'] })).toBe(
            "claude mcp add --scope user -e INSTITUTIONALCHARTS_DATA_DIR='/tmp/x y' institutionalcharts -- '/opt/My Apps/it'\\''s/institutionalcharts' --mcp",
        );
    });
});

describe('connection state', () => {
    it('says Connected only for a live client, never from configuration', () => {
        expect(connection(base).kind).toBe('waiting');
        expect(connection(base).text).toBe('Not connected yet.');
        const live = { ...base, clients: [{ id: 1, client: 'claude-code', name: 'claude-code', version: '2.1.0', since: 0, pid: 9 }] };
        expect(connection(live)).toEqual({ kind: 'connected', text: 'Connected: claude-code 2.1.0' });
        // Switched off, or not listening: never connected, whatever the client list says.
        expect(connection({ ...live, enabled: false }).kind).toBe('off');
        expect(connection({ ...live, listening: false }).kind).toBe('starting');
        expect(connection({ ...live, error: 'boom' }).kind).toBe('error');
        expect(connection({ ...base, supported: false }).kind).toBe('unsupported');
        expect(connection(null).kind).toBe('loading');
    });

    it('names the last client after it disconnects', () => {
        const at = new Date(2026, 11, 12, 9, 5).getTime();
        const c = connection({ ...base, lastSeen: { client: 'claude-code', name: 'claude-code', version: '2.1.0', at } }, at + 60_000);
        expect(c).toEqual({ kind: 'waiting', text: 'Not connected — last connected claude-code 2.1.0 at 09:05' });
    });
});

describe('each assistant’s own connection', () => {
    it('tells assistants apart by the clientInfo.name they send', () => {
        expect(assistantOf('claude-code')).toBe('claudeCode');
        expect(assistantOf('claude-ai')).toBe('claudeDesktop');
        expect(assistantOf('Claude-AI')).toBe('claudeDesktop');
        // ChatGPT's desktop app and Codex share one MCP configuration: Codex's client is ChatGPT's.
        expect(assistantOf('codex')).toBe('chatgpt');
    });

    it('is connected, last seen, or never, for each assistant on its own', () => {
        const at = new Date(2026, 11, 18, 9, 5).getTime();
        const desk = { id: 1, client: 'claude-ai', name: 'Claude', version: '0.14.10', since: 0, pid: null };
        const s: AiStatus = { ...base, clients: [desk], seen: [{ client: 'claude-code', name: 'claude-code', version: '2.1.0', at }] };
        expect(liveOf('claudeDesktop', s)).toEqual({ kind: 'connected', text: 'Connected now (Claude 0.14.10)' });
        expect(liveOf('claudeCode', s, at + 60_000)).toEqual({ kind: 'seen', text: 'Not connected — last connected 09:05' });
        expect(liveOf('claudeCode', base)).toEqual({ kind: 'never', text: 'Not connected yet' });
        // An unknown client never counts as either assistant.
        const other: AiStatus = { ...base, clients: [{ ...desk, client: 'codex', name: 'Codex' }] };
        expect(liveOf('claudeDesktop', other).kind).toBe('never');
        expect(liveOf('claudeCode', other).kind).toBe('never');
        // Access off: no live state shown.
        expect(liveOf('claudeDesktop', { ...s, enabled: false }).kind).toBe('off');
    });
});

describe('Connect AI', () => {
    const assistants = (over: { code?: Partial<AiAssistants['claudeCode']>; desktop?: Partial<AiAssistants['claudeDesktop']>; desktopState?: AiAssistants['claudeDesktop']['config']['state']; chatgpt?: Partial<AiAssistants['chatgpt']> } = {}): AiAssistants => ({
        claudeCode: { installed: true, claude: '/home/u/.local/bin/claude', listed: 'absent', command: 'claude mcp add --scope user institutionalcharts -- /usr/bin/institutionalcharts --mcp', ...over.code },
        claudeDesktop: {
            running: null,
            config: { path: '/home/u/.config/Claude/claude_desktop_config.json', state: over.desktopState ?? 'absent', problem: over.desktopState === 'invalid' ? 'it is not valid JSON' : null, snippet: '{"mcpServers":{}}' },
            ...over.desktop,
        },
        chatgpt: { installed: true, running: true, listed: 'no', path: '/home/u/.codex/config.toml', ...over.chatgpt },
    });
    const both: AssistantFlags = { claudeCode: true, claudeDesktop: true, chatgpt: false, gemini: false, grok: false };
    const view = (over: Partial<ConnectView> = {}): ConnectView => ({ status: base, pending: false, flags: both, page: 'list', assistants: assistants(), busy: null, results: {}, ...over });
    const calls: string[] = [];
    const act: ConnectActions = { toast: () => {}, show: (p) => calls.push(`show:${p}`), connect: (a) => calls.push(`connect:${a}`), disconnect: (a) => calls.push(`disconnect:${a}`), renew: () => calls.push('renew') };
    const draw = (v: ConnectView): HTMLElement => {
        const root = document.createElement('div');
        renderConnect(root, v, act);
        return root;
    };
    const buttons = (root: HTMLElement): HTMLButtonElement[] => [...root.querySelectorAll('button')];
    const live = { ...base, clients: [{ id: 1, client: 'claude-code', name: 'claude-code', version: '2.1.0', since: 0, pid: null }] };

    const cardsIn = (root: Element): Array<string | null> => [...root.querySelectorAll('.cd-ai-card')].map((c) => c.getAttribute('data-assistant'));

    it('lists only the assistants whose flow has been tested; Claude Code sits apart, for developers', () => {
        // The hiding logic, with explicit flags (the shipped TESTED values change as flows pass).
        const codeOnly = { ...TESTED, claudeCode: true, claudeDesktop: false, chatgpt: false, gemini: false, grok: false };
        expect(offered(codeOnly)).toEqual(['claudeCode']);
        expect(supportedAssistants(codeOnly).names).toEqual([]);
        let root = draw(view({ flags: codeOnly }));
        expect(cardsIn(root.querySelector('.cd-ai-cards')!)).toEqual([]);
        expect(cardsIn(root.querySelector('.cd-ai-dev')!)).toEqual(['claudeCode']);
        root = draw(view());
        // The main picker: ordinary chat apps only. Claude Code: under "For developers and testing".
        expect(offered(both)).toEqual(['claudeDesktop', 'claudeCode']);
        expect(supportedAssistants(both).names).toEqual(['Claude Desktop']);
        expect(cardsIn(root.querySelector('.cd-ai-cards')!)).toEqual(['claudeDesktop']);
        const dev = root.querySelector('details.cd-ai-dev')!;
        expect(dev.querySelector('summary')!.textContent).toBe('For developers and testing');
        expect(cardsIn(dev)).toEqual(['claudeCode']);
        // Chat apps whose flag is off are not offered, nor listed as unavailable.
        expect(root.textContent).not.toContain('not available');
        // A page whose flag is off is never shown.
        expect(draw(view({ flags: codeOnly, page: 'claudeDesktop' })).querySelector('.cd-ai-card')).not.toBeNull();
    });

    it('ChatGPT: one click adds it to the desktop app’s own MCP configuration, then the restart it requires and the live state', () => {
        const flags: AssistantFlags = { ...both, chatgpt: true };
        calls.length = 0;
        // The list: a one-click Connect, no address and no steps to follow first.
        let root = draw(view({ flags }));
        expect(cardsIn(root.querySelector('.cd-ai-cards')!)).toEqual(['claudeDesktop', 'chatgpt']);
        const card = root.querySelector('[data-assistant="chatgpt"]')!;
        expect(card.textContent).toContain('OpenAI’s ChatGPT app for your desktop.');
        expect(card.textContent).toContain('Connect lets ChatGPT read the open chart and draw on it.');
        [...card.querySelectorAll('button')].find((b) => b.textContent === 'Connect')!.click();
        expect(calls).toEqual(['connect:chatgpt']);
        // Not installed: where to get it, and no Connect.
        root = draw(view({ flags, assistants: assistants({ chatgpt: { installed: false } }) }));
        expect(root.querySelector('[data-assistant="chatgpt"]')!.textContent).toContain('learn.chatgpt.com/codex/app');
        // Set up while ChatGPT is open: restart it, as OpenAI's steps say.
        const set = assistants({ chatgpt: { listed: 'current', running: true } });
        root = draw(view({ flags, page: 'chatgpt', assistants: set }));
        expect(root.textContent).toContain('Restart ChatGPT');
        expect(root.textContent).toContain('Settings → MCP servers and click Restart');
        expect(root.textContent).toContain('Waiting for ChatGPT to connect…');
        expect(root.textContent).not.toContain('Connect ChatGPT');
        // Set up while ChatGPT is closed: just open it.
        root = draw(view({ flags, page: 'chatgpt', assistants: assistants({ chatgpt: { listed: 'current', running: false } }) }));
        expect(root.textContent).toContain('Open ChatGPT');
        // Another copy of the app listed: Connect again (it is replaced).
        root = draw(view({ flags, page: 'chatgpt', assistants: assistants({ chatgpt: { listed: 'other' } }) }));
        expect(buttons(root).some((b) => b.textContent === 'Connect ChatGPT')).toBe(true);
        // ChatGPT's desktop app runs its servers through Codex: that client is ChatGPT.
        const on = { ...base, clients: [{ id: 2, client: 'codex-mcp-client', name: 'codex-mcp-client', version: '0.174.0', since: 0, pid: null }] };
        root = draw(view({ flags, page: 'chatgpt', status: on, assistants: set }));
        expect(root.textContent).toContain('Connected now ✓');
        expect(root.textContent).not.toContain('codex');
        expect(activityLine({ at: 0, client: 'Codex', tool: 'drawings_create', ok: true, summary: 'drew 1 drawing' })).toMatch(/· ChatGPT · drew 1 drawing$/);
        buttons(root).find((b) => b.textContent === 'Disconnect')!.click();
        expect(calls).toEqual(['connect:chatgpt', 'disconnect:chatgpt']);
    });

    it('cards show the setup read from each assistant and Connect runs the setup', () => {
        expect(badge('claudeCode', null).text).toBe('Checking…');
        expect(badge('claudeCode', assistants()).text).toBe('Not set up');
        expect(badge('claudeCode', assistants({ code: { listed: 'current' } })).text).toBe('Set up');
        // Claude Desktop is never called missing: nothing documented tells, so Connect decides.
        expect(badge('claudeDesktop', assistants({ desktop: { running: false } })).text).toBe('Not set up');
        expect(badge('claudeDesktop', assistants({ desktopState: 'current' })).text).toBe('Not set up'); // a config entry is not the extension
        calls.length = 0;
        const root = draw(view());
        buttons(root).filter((b) => b.textContent === 'Connect').forEach((b) => b.click());
        expect(calls).toEqual(['connect:claudeDesktop', 'connect:claudeCode']);
        // Connected appears only from live presence, never from a "Set up" configuration.
        expect(draw(view({ assistants: assistants({ code: { listed: 'current' } }) })).textContent).not.toContain('Connected now');
        const codeCard = draw(view({ status: live, assistants: assistants({ code: { listed: 'current' }, desktopState: 'current' }) }));
        expect(codeCard.querySelector('[data-assistant="claudeCode"]')!.textContent).toContain('Connected now (claude-code 2.1.0) ✓');
        // Claude Code's connection is not Claude Desktop's.
        expect(codeCard.querySelector('[data-assistant="claudeDesktop"]')!.textContent).toContain('Not set up');
        expect(codeCard.querySelector('[data-assistant="claudeDesktop"]')!.textContent).not.toContain('Connected now');
    });

    it('a not-yet-set-up assistant asks for consent with one Connect button', () => {
        const root = draw(view({ page: 'claudeDesktop' }));
        expect(root.textContent).toContain('Connect lets Claude Desktop read the open chart and draw on it.');
        calls.length = 0;
        buttons(root).find((b) => b.textContent === 'Connect Claude Desktop')!.click();
        expect(calls).toEqual(['connect:claudeDesktop']);
        expect(root.textContent).not.toContain('Restart Claude Desktop');
        // Busy while it runs.
        const busy = draw(view({ page: 'claudeDesktop', busy: 'claudeDesktop' }));
        expect(buttons(busy).find((b) => b.textContent === 'Connecting…')!.disabled).toBe(true);
    });

    it('after setup shows only the step the assistant requires, then the live state and the first try', () => {
        const desk = draw(view({ page: 'claudeDesktop', assistants: assistants({}), results: { claudeDesktop: { ok: true, message: 'Claude Desktop should now show its Install dialog for InstitutionalCharts: click Install.' } } }));
        const text = desk.textContent!;
        expect(text).toContain('should now show its Install dialog');
        expect(text).toContain('Waiting for Claude Desktop to connect…');
        expect(text).toContain(FIRST_REQUEST);
        expect(text).toContain('choose Always allow');
        expect(text).toContain('+ in the message box → Connectors');
        expect(text).not.toContain('Connect lets');
        calls.length = 0;
        buttons(desk).find((b) => b.textContent === 'Disconnect')!.click();
        expect(calls).toEqual(['disconnect:claudeDesktop']);

        const code = draw(view({ page: 'claudeCode', status: live, assistants: assistants({ code: { listed: 'current' } }) }));
        expect(code.textContent).toContain('In a terminal, run claude. In a Claude Code session that is already open, type /mcp and reconnect.');
        expect(code.textContent).toContain('Connected now (claude-code 2.1.0) ✓');
        expect(code.textContent).toContain(PERMISSION_RULE);
        expect(afterSetup({ status: live, pending: false }, 'claudeCode')).toEqual(['done', 'done', 'now']);
        // Another assistant's connection does not complete this one's steps.
        expect(afterSetup({ status: live, pending: false }, 'claudeDesktop')).toEqual(['now', 'now', 'later']);
        const drew = { ...live, activity: [{ at: 1, client: 'claude-code', tool: 'drawings_create', ok: true, summary: 'drew a short position' }] };
        expect(afterSetup({ status: drew, pending: false }, 'claudeCode')).toEqual(['done', 'done', 'done']);
        expect(afterSetup({ status: base, pending: false }, 'claudeCode')).toEqual(['now', 'now', 'later']);
        // Set up but access switched off: Connect is offered again (it switches access on).
        const offAgain = draw(view({ page: 'claudeCode', status: { ...base, enabled: false }, assistants: assistants({ code: { listed: 'current' } }) }));
        expect(buttons(offAgain).some((b) => b.textContent === 'Connect Claude Code')).toBe(true);
    });

    it('says when an assistant is not installed, with the fallback where there is one', () => {
        const code = draw(view({ page: 'claudeCode', assistants: assistants({ code: { installed: false, claude: null } }) }));
        expect(code.textContent).toContain('Claude Code isn’t installed — see code.claude.com.');
        expect(code.textContent).toContain('claude mcp add --scope user institutionalcharts');
        expect(buttons(code).find((b) => b.textContent === 'Connect Claude Code')!.disabled).toBe(true);
        const desk = draw(view({ page: 'claudeDesktop' }));
        expect(desk.textContent).not.toContain('isn’t installed');
        // A failure shows the assistant's own output.
        const failed = draw(view({ page: 'claudeCode', results: { claudeCode: { ok: false, message: 'Adding InstitutionalCharts to Claude Code failed: claude mcp add …\nError: boom' } } }));
        expect(failed.querySelector('pre.cd-down')!.textContent).toContain('Error: boom');
    });

    it('cards say what Connect allows, and cannot connect what is not installed or where AI cannot work', () => {
        const root = draw(view());
        const card = (a: string) => root.querySelector(`[data-assistant="${a}"]`)!;
        expect(card('claudeCode').textContent).toContain('Connect lets Claude Code read the open chart and draw on it.');
        expect(card('claudeDesktop').textContent).toContain('Connect lets Claude Desktop read the open chart and draw on it.');
        const missing = draw(view({ assistants: assistants({ code: { installed: false, claude: null } }) }));
        const code = missing.querySelector('[data-assistant="claudeCode"]')!;
        expect(code.textContent).toContain(INSTALL_HINT.claudeCode);
        expect((code.querySelector('button') as HTMLButtonElement).disabled).toBe(true);
        // Claude Desktop's Connect is always there: it opens the extension, the documented way
        // (Claude Desktop for Windows is an MSIX package that nothing could find).
        const desk = missing.querySelector('[data-assistant="claudeDesktop"]')!;
        expect(desk.textContent).not.toContain('isn’t installed');
        expect((desk.querySelector('button') as HTMLButtonElement).disabled).toBe(false);
        const unsupported = draw(view({ status: { ...base, supported: false } }));
        expect(unsupported.textContent).toContain('Not available on this operating system yet');
        expect(unsupported.querySelectorAll('.cd-ai-card button').length).toBe(0);
        // The assistant page never blocks Claude Desktop's Connect either.
        const page = draw(view({ page: 'claudeDesktop' }));
        expect(buttons(page).find((b) => b.textContent === 'Connect Claude Desktop')!.disabled).toBe(false);
    });

    it('Claude Desktop installs the extension from its own dialog: no restart, no configuration file', () => {
        const done = { claudeDesktop: { ok: true, message: 'Claude Desktop should now show its Install dialog for InstitutionalCharts: click Install.' } };
        for (const running of [true, false, null]) {
            const text = draw(view({ page: 'claudeDesktop', assistants: assistants({ desktop: { running } }), results: done })).textContent!;
            expect(text).toContain('Install in Claude Desktop');
            expect(text).toContain('click Install');
            expect(text).toContain('Settings → Extensions → Advanced settings → Install Extension…');
            expect(text).not.toMatch(/Quit Claude Desktop|Restart Claude Desktop|Edit Config/);
        }
        // Set up = it has connected (its extensions are Claude Desktop's own, not read from here).
        const desktopLive = { ...base, clients: [{ id: 2, client: 'claude-ai', name: 'claude-ai', version: '0.1.0', since: 0, pid: null }] };
        expect(badge('claudeDesktop', assistants({}), desktopLive).text).toBe('Set up');
        expect(badge('claudeDesktop', assistants({ desktopState: 'current' }), base).text).toBe('Not set up');
        // Disconnected here: not set up, and its page offers Connect again (even right after
        // the Disconnect answer, which is an ok result).
        const off = { ...base, claudeDesktopOff: true, seen: [{ client: 'claude-ai', name: 'claude-ai', version: '0.1.0', at: 0 }] };
        expect(badge('claudeDesktop', assistants({}), off).text).toBe('Not set up');
        const page = draw(view({ page: 'claudeDesktop', status: off, results: { claudeDesktop: { ok: true, message: 'Disconnected: InstitutionalCharts no longer answers Claude Desktop. Connect turns it back on.' } } }));
        expect(buttons(page).some((b) => b.textContent === 'Connect Claude Desktop')).toBe(true);
        expect(buttons(page).some((b) => b.textContent === 'Disconnect')).toBe(false);
    });

});

describe('AI state', () => {
    const deferred = (): { promise: Promise<AiStatus>; resolve(s: AiStatus): void } => {
        let resolve!: (s: AiStatus) => void;
        const promise = new Promise<AiStatus>((r) => (resolve = r));
        return { promise, resolve };
    };
    const live = { clients: [{ id: 3, client: 'claude-code', name: 'claude-code', version: '2.1.0', since: 5, pid: 9 }], lastSeen: null, seen: [], rev: 1 };

    it('keeps a newer ai:clients event over an older status answer', async () => {
        const first = deferred();
        const loads = [Promise.resolve(base), first.promise];
        const store = new AiStore(() => loads.shift()!);
        await store.refresh();
        const pending = store.refresh(); // asked before the client connected…
        store.applyClients(live); // …which the event reports…
        first.resolve({ ...base }); // …and the older answer lands after it.
        await pending;
        expect(store.status?.clients).toEqual(live.clients);
        // With no newer event, an answer is taken as it is.
        loads.push(Promise.resolve({ ...base, lastSeen: { client: 'claude-code', name: 'claude-code', version: '2.1.0', at: 9 }, clientsRev: 2 }));
        await store.refresh();
        expect(store.status?.clients).toEqual([]);
        expect(store.status?.lastSeen?.at).toBe(9);
    });

    it('ignores a client snapshot older than the newest applied, in whatever order they arrive', async () => {
        const store = new AiStore(() => Promise.resolve(base));
        await store.refresh();
        const two = { id: 4, client: 'codex', name: 'codex', version: '1', since: 6, pid: 10 };
        store.applyClients({ clients: [live.clients[0]!, two], lastSeen: null, seen: [], rev: 2 });
        // Both leave together; their snapshots arrive newest first.
        store.applyClients({ clients: [], lastSeen: { client: 'codex', name: 'codex', version: '1', at: 8 }, seen: [], rev: 4 });
        store.applyClients({ clients: [two], lastSeen: { client: 'claude-code', name: 'claude-code', version: '2.1.0', at: 7 }, seen: [], rev: 3 });
        expect(store.status?.clients).toEqual([]);
        expect(store.status?.lastSeen?.name).toBe('codex');
        expect(store.status?.clientsRev).toBe(4);
        // A status answer with an older revision does not bring the departed client back…
        const stale = new AiStore(() => Promise.resolve({ ...base, clients: [two], clientsRev: 3 }));
        stale.applyClients({ clients: [], lastSeen: null, seen: [], rev: 4 });
        await stale.refresh();
        expect(stale.status?.clients).toEqual([]);
        // …and a newer one is taken.
        const fresh = new AiStore(() => Promise.resolve({ ...base, clients: [two], clientsRev: 5 }));
        fresh.applyClients({ clients: [], lastSeen: null, seen: [], rev: 4 });
        await fresh.refresh();
        expect(fresh.status?.clients).toEqual([two]);
    });

    it('keeps activity that arrived while a status read was on its way', async () => {
        const first = deferred();
        const loads = [Promise.resolve(base), first.promise];
        const store = new AiStore(() => loads.shift()!);
        await store.refresh();
        const pending = store.refresh();
        const a = { at: 7, client: 'claude-code', tool: 'drawings_create', ok: true, summary: 'drew 2 levels' };
        store.applyActivity(a);
        first.resolve({ ...base });
        await pending;
        expect(store.status?.activity).toEqual([a]);
    });

    it('lets a newer event win over a switch answer too', async () => {
        const answer = deferred();
        const store = new AiStore(() => Promise.resolve({ ...base, enabled: false }), () => answer.promise);
        await store.refresh();
        const pending = store.setEnabled(true, () => {});
        store.applyClients(live);
        answer.resolve({ ...base });
        await pending;
        expect(store.pending).toBe(false);
        expect(store.status?.enabled).toBe(true);
        expect(store.status?.clients).toEqual(live.clients);
    });
});

describe('the activity line for chart_open', () => {
    it('shows the app\'s own summary, and plain words when it fails', () => {
        const at = Date.UTC(2026, 11, 13, 11, 56, 30);
        expect(activityLine({ at, client: 'claude-code', tool: 'chart_open', ok: true, summary: 'opened BTCUSDT 1D' })).toMatch(/· claude-code · opened BTCUSDT 1D$/);
        expect(activityLine({ at, client: 'claude-code', tool: 'chart_open', ok: false, summary: 'timed out' })).toMatch(/· opened a chart failed: timed out$/);
    });

    describe('ChatGPT, Gemini and Grok', () => {
        const noop: ConnectActions = { toast: () => {}, show: () => {}, connect: () => {}, disconnect: () => {}, renew: () => {} };
        const withRelay = (relay: Partial<AiStatus['relay']>): AiStatus => ({ ...base, relay: { ...base.relay, available: true, ...relay } });
        const render = (status: AiStatus, page: ConnectView['page'], act: ConnectActions = noop, results: ConnectView['results'] = {}): HTMLElement => {
            const root = document.createElement('div');
            renderConnect(root, { status, pending: false, flags: flagsFor(status), page, assistants: null, busy: null, results }, act);
            return root;
        };
        it('are offered only by a build with a relay address; their clients are told apart', () => {
            expect(TESTED.chatgpt && TESTED.gemini && TESTED.grok).toBe(true);
            // ChatGPT is local (its desktop app); Gemini and Grok need a relay address.
            const without = render(base, 'gemini');
            expect([...without.querySelector('.cd-ai-cards')!.querySelectorAll('.cd-ai-card')].map((c) => c.getAttribute('data-assistant'))).toEqual(['claudeDesktop', 'chatgpt']);
            expect(without.textContent).not.toContain('not available');
            const withIt = render(withRelay({}), 'list');
            expect([...withIt.querySelector('.cd-ai-cards')!.querySelectorAll('.cd-ai-card')].map((c) => c.getAttribute('data-assistant'))).toEqual(['claudeDesktop', 'chatgpt', 'gemini', 'grok']);
            expect(WEB_SETUP.grok.steps.join(' ')).toContain('New Connector, then Custom');
            expect(WEB_SETUP.gemini.steps.join(' ')).toContain('Connected Apps');
            expect(assistantOf('openai-mcp (Codex)')).toBe('chatgpt');
            expect(assistantOf('codex-mcp-client')).toBe('chatgpt');
            expect(assistantOf('Gemini')).toBe('gemini');
            expect(assistantOf('xai-mcp')).toBe('grok');
            expect(assistantOf('rmcp')).toBeNull();
            expect(assistantOf('googlebot-like')).toBeNull();
        });

        it('Connect switches the address on; then the page shows it, the provider’s own steps and the live state', () => {
            const calls: string[] = [];
            const act = { ...noop, connect: (a: string) => void calls.push(`connect:${a}`), disconnect: (a: string) => void calls.push(`disconnect:${a}`), renew: () => void calls.push('renew') };
            const before = render(withRelay({}), 'gemini', act);
            expect(before.textContent).toContain('Connect lets Gemini read the open chart and draw on it.');
            [...before.querySelectorAll('button')].find((b) => b.textContent === 'Connect Gemini')!.click();
            expect(calls).toEqual(['connect:gemini']);
            const address = 'https://relay.example/mcp/' + 'a'.repeat(43);
            const on = withRelay({ on: true, state: 'connected', address });
            const page = render(on, 'gemini', act);
            const text = page.textContent!;
            expect(text).toContain(address);
            expect(text).toContain('Your address is on');
            expect(text).toContain('Click Settings, then Connected Apps.');
            expect(text).toContain('in the US');
            expect(text).toContain('Waiting for Gemini to connect…');
            expect(text).not.toContain('Connect Gemini');
            const buttons = [...page.querySelectorAll('button')];
            buttons.find((b) => b.textContent === 'Switch off the address')!.click();
            buttons.find((b) => b.textContent === 'New address')!.click();
            expect(calls).toEqual(['connect:gemini', 'disconnect:gemini', 'renew']);
            // A chat app that connected through the address shows as connected; another does not.
            const live = { ...on, clients: [{ id: 3, client: 'gemini-mcp', name: 'Gemini', version: '1', since: 0, pid: null }] };
            expect(render(live, 'gemini').textContent).toContain('Connected now (Gemini 1) ✓');
            expect(render(live, 'grok').textContent).toContain('Waiting for Grok to connect…');
            expect(render(withRelay({ on: true, state: 'refused', address }), 'grok').textContent).toContain('refused this address');
        });
    });
});
