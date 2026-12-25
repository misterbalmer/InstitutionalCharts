// The "InstitutionalCharts" panel: app settings, network diagnostics (requests and weight per exchange
// rate gate, streams, errors — measured, not estimated), where data lives, privacy and
// licenses.
import { registerSidePanel, registerIcon } from '@vela/plugin';
import { api, type BootPayload, type NetStats } from './ipc';
import type { Prefs } from './prefs';
import { el, clear, button } from './dom';
import { Checkbox } from '@luxalgo/vela-ui/checkbox';
import { aiSection } from './ai-panel';
import { openConnectAi } from './ai-connect';

export const APP_PANEL_ID = 'institutionalcharts.app';

registerIcon(
    'cd-gear',
    '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
);

const ENDPOINTS: Array<[string, string]> = [
    ['Binance', 'data-api.binance.vision, fapi.binance.com, dapi.binance.com, data-stream.binance.vision, fstream.binance.com, dstream.binance.com'],
    ['Bybit', 'api.bybit.com, stream.bybit.com'],
    ['OKX', 'openapi.okx.com, ws.okx.com'],
    ['Hyperliquid', 'api.hyperliquid.xyz'],
];

function kib(n: number): string {
    return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MiB` : `${(n / 1024).toFixed(0)} KiB`;
}

export function registerAppPanel(prefs: Prefs, boot: BootPayload): void {
    registerSidePanel({
        id: APP_PANEL_ID,
        title: 'InstitutionalCharts',
        icon: 'cd-gear',
        order: 50,
        width: 380,
        resizable: true,
        minWidth: 300,
        maxWidth: 640,
        mount: (ctx, body) => {
            const root = el('div', { class: 'cd-panel' });
            body.appendChild(root);
            const stats = el('div', { class: 'cd-stats' });
            let timer: ReturnType<typeof setInterval> | null = null;
            const toast = (message: string, kind: 'success' | 'error'): void => ctx.toast(message, kind);
            const ai = aiSection(toast, () => openConnectAi(ctx.host, toast));

            const check = (key: string, label: string, fallback: boolean, hint: string): HTMLElement => {
                const id = `cd-pref-${key.replace(/[^a-z0-9]+/gi, '-')}`;
                const box = new Checkbox({ id, checked: prefs.bool(key, fallback), onCheckedChange: (on) => prefs.set(key, String(on)) });
                return el('div', { class: 'cd-check', title: hint }, [box.el, el('label', { for: id }, [label])]);
            };

            const renderStats = (s: NetStats): void => {
                clear(stats);
                const table = el('table', { class: 'cd-table' });
                table.appendChild(
                    el('tr', {}, ['Rate gate', 'Requests', 'Weight', 'Window', 'Waits', '429/418'].map((h) => el('th', {}, [h]))),
                );
                for (const g of s.gates) {
                    table.appendChild(
                        el('tr', { title: g.blockedMs > 0 ? `paused for ${Math.ceil(g.blockedMs / 1000)} s by the exchange` : '' }, [
                            el('td', {}, [g.name]),
                            el('td', { class: 'cd-num' }, [String(g.requests)]),
                            el('td', { class: 'cd-num' }, [String(g.weight)]),
                            el('td', { class: 'cd-num' }, [`${g.used}/${g.capacity}`]),
                            el('td', { class: 'cd-num' }, [String(g.throttledWaits)]),
                            el('td', { class: `cd-num${g.rateLimited > 0 ? ' cd-down' : ''}` }, [String(g.rateLimited)]),
                        ]),
                    );
                }
                stats.append(
                    table,
                    el('p', { class: 'cd-muted' }, [
                        `REST received ${kib(s.bytesIn)} · ${s.historyCalls} history calls · network errors ${s.networkErrors} · HTTP errors ${s.httpErrors} · invalid bars dropped ${s.droppedBars}`,
                    ]),
                    el('p', { class: 'cd-muted' }, [
                        `Streams: ${s.streams.topics} series on ${s.streams.endpointsConnected} connections · ${s.streams.connects} connects / ${s.streams.disconnects} drops · ${s.streams.framesIn} frames · ${s.streams.barsIn} candle updates · ${s.streams.resyncs} resyncs · ${s.streams.serverErrors} server errors · ${s.streams.barsDropped} invalid updates dropped`,
                    ]),
                );
            };

            const poll = (): void => {
                void api.netStats().then(renderStats).catch(() => {});
            };

            const render = (): void => {
                clear(root);
                root.append(
                    el('h3', {}, ['Settings']),
                    check('settings.closeToTray', 'Keep running in the tray when the window is closed', true, 'Alerts keep working while the window is closed. Quit from the tray menu.'),
                    check('settings.indicatorSound', 'Play a sound when an indicator notifies me', true, ''),
                    check('settings.historyNotices', 'Tell me when the start of an instrument’s history is reached', true, ''),
                    el('h3', {}, ['AI assistants']),
                    ai.el,
                    el('h3', {}, ['Network']),
                    el('p', { class: 'cd-muted' }, [
                        'Requests are paced per exchange below the published limits; the exchange’s own usage headers pause requests early when needed.',
                    ]),
                    stats,
                    el('h3', {}, ['Your data']),
                    el('p', { class: 'cd-muted' }, ['Settings, layouts, drawings, watchlists and alerts are stored only on this computer:']),
                    el('code', { class: 'cd-path' }, [boot.dataDir]),
                    el('p', { class: 'cd-muted' }, ['Log file:']),
                    el('code', { class: 'cd-path' }, [boot.logPath]),
                    // A file path is one long unbroken word: it goes in the wrapping path style.
                    ...(boot.recoveredFrom
                        ? [
                              el('p', { class: 'cd-down' }, ['The previous database was damaged and was moved aside (not deleted):']),
                              el('code', { class: 'cd-path' }, [boot.recoveredFrom]),
                          ]
                        : []),
                    ...(boot.legacyFailed
                        ? [
                              el('p', { class: 'cd-down' }, ['Your data from CandleDesk, this app’s former name, could not be carried over. It was left untouched:']),
                              el('code', { class: 'cd-path' }, [boot.legacyFailed]),
                          ]
                        : []),
                    el('h3', {}, ['Privacy']),
                    el('p', { class: 'cd-muted' }, [
                        'InstitutionalCharts has no account, no telemetry and no server of its own. It connects only to the exchanges’ public market-data endpoints, from your own IP address:',
                    ]),
                    el('ul', { class: 'cd-list' }, ENDPOINTS.map(([ex, hosts]) => el('li', {}, [el('b', {}, [ex]), ` — ${hosts}`]))),
                    el('h3', {}, ['About']),
                    el('p', {}, [`InstitutionalCharts ${boot.version} — free and open source (Apache-2.0).`]),
                    el('p', { class: 'cd-muted' }, [
                        'Charts by Vela™ by LuxAlgo®, used under the Apache License 2.0 (see the NOTICE file). Market data comes from the public APIs of Binance, Bybit, OKX and Hyperliquid; InstitutionalCharts is not affiliated with or endorsed by any of them, and nothing it shows is financial advice.',
                    ]),
                    el('h3', {}, ['Market data']),
                    el('p', { class: 'cd-muted' }, [
                        'Each exchange licenses its market data for your own personal, non-commercial use: your copy of InstitutionalCharts downloads it from the exchange for you alone and never passes it on. Do not republish it or use it commercially without the exchange’s permission.',
                    ]),
                    el('ul', { class: 'cd-list' }, [
                        el('li', {}, ['Binance spot data: Binance Vision, licensed CC BY-NC-SA 4.0 (data.binance.vision).']),
                        el('li', {}, ['Binance futures, Bybit, OKX, Hyperliquid: public market data under each exchange’s API terms.']),
                    ]),
                    button('Copy diagnostics', () => {
                        void api.netStats().then((s) => navigator.clipboard.writeText(JSON.stringify({ version: boot.version, schema: boot.schemaVersion, stats: s }, null, 2))).then(
                            () => ctx.toast('Diagnostics copied', 'success'),
                            () => ctx.toast('Could not copy', 'error'),
                        );
                    }),
                );
                poll();
            };

            render();
            const onDock = (): void => {
                const open = ctx.panels.openId() === APP_PANEL_ID;
                if (open && !timer) timer = setInterval(poll, 2_000);
                if (!open && timer) {
                    clearInterval(timer);
                    timer = null;
                }
            };
            const offDock = ctx.panels.onDidChange(onDock);
            onDock();
            return {
                onOpen: () => {
                    render();
                    ai.refresh();
                    onDock();
                },
                destroy: () => {
                    offDock();
                    ai.destroy();
                    if (timer) clearInterval(timer);
                },
            };
        },
    });
}
