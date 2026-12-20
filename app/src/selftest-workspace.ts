// Self-test of the trading workspace (debug builds only): drives the watchlist, symbol
// search and indicator library the way a trader would, measures exchange traffic, checks
// that every listed indicator can be added, and saves window snapshots of each view.
import type { VelaWorkspace } from '@vela/workspace';
import { api, type NetStats } from './ipc';
import { catalog, search } from './markets';
import type { WatchlistStore } from './watchlist-store';
import type { SymbolSearch } from './symbol-search';
import { WATCHLIST_PANEL_ID, closeMenu, metrics, quoteCoverage } from './watchlist';
import { snap } from './selftest-tour';

export interface WorkspaceHost {
    ws: VelaWorkspace;
    check: (name: string, fn: () => Promise<{ ok: boolean } & Record<string, unknown>>) => Promise<void>;
    switchTo: (symbol: string, tf: string) => Promise<{ bars: number } | null>;
    sleep: (ms: number) => Promise<void>;
    log: (msg: string) => void;
    shot: (name: string) => Promise<void>;
    watchlists: WatchlistStore;
    search: () => SymbolSearch | null;
}

const requests = (s: NetStats): number => s.gates.reduce((a, g) => a + g.requests, 0);
const $ = <T extends HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);
const click = (sel: string): boolean => {
    const n = $(sel);
    n?.click();
    return !!n;
};
const key = (target: EventTarget, k: string, extra: KeyboardEventInit = {}): void => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra }));
};

export async function runWorkspaceTour(h: WorkspaceHost): Promise<void> {
    const { ws, check, sleep, watchlists: store } = h;
    const ctx = ws.context();

    await check('instrument catalogue loads every venue', async () => {
        for (let i = 0; i < 60 && catalog.loadedVenues() + catalog.failed.size < catalog.venues.length; i++) await sleep(500);
        const perVenue = Object.fromEntries(catalog.venues.map((v) => [v.id, catalog.all().filter((l) => l.venue === v.id).length]));
        return { ok: catalog.failed.size === 0 && catalog.loadedVenues() === catalog.venues.length, total: catalog.size, perVenue, failed: [...catalog.failed] };
    });

    await check('search ranks the obvious instrument first and filters combine', async () => {
        const all = catalog.all();
        const none = { exchanges: new Set<never>(), kinds: new Set<never>() };
        const btc = search(all, 'btc', none, 5).map((l) => l.key);
        const ethPerpBybit = search(all, 'eth perp bybit', none, 3).map((l) => l.key);
        const bybitSpot = search(all, 'sol', { exchanges: new Set(['bybit'] as const), kinds: new Set(['spot'] as const) }, 50);
        const okxFutures = search(all, 'btc', { exchanges: new Set(['okx'] as const), kinds: new Set(['futures'] as const) }, 50);
        const ok =
            btc[0] === 'binance_spot:BTCUSDT' &&
            ethPerpBybit[0] === 'bybit_linear:ETHUSDT' &&
            bybitSpot.length > 0 &&
            bybitSpot.every((l) => l.venue === 'bybit_spot') &&
            okxFutures.length > 0 &&
            okxFutures.every((l) => l.venue === 'okx_futures' && l.expiresAt != null);
        return { ok, btc, ethPerpBybit, bybitSpot: bybitSpot.slice(0, 3).map((l) => l.key), okxFutures: okxFutures.slice(0, 3).map((l) => l.key) };
    });

    // ── workflow: a Binance perpetuals list, a Bybit spot list, a mixed list ──
    const before = await api.netStats();
    const usdm = search(catalog.all(), 'usdt', { exchanges: new Set(['binance'] as const), kinds: new Set(['perpetual'] as const) }, 2000).filter((l) => l.venue === 'binance_usdm');
    const bybitSpot = search(catalog.all(), 'usdt', { exchanges: new Set(['bybit'] as const), kinds: new Set(['spot'] as const) }, 40);
    store.createList('Binance perps');
    const perps = store.active;
    const majors = store.addSection('Majors');
    for (const l of usdm.slice(0, 10)) store.add(l.key, perps, majors.id);
    const alts = store.addSection('Alts');
    for (const l of usdm.slice(10, 300)) store.add(l.key, perps, alts.id);
    store.createList('Bybit spot');
    for (const l of bybitSpot) store.add(l.key);
    store.createList('BTC everywhere');
    for (const k of ['binance_spot:BTCUSDT', 'binance_usdm:BTCUSDT', 'binance_coinm:BTCUSD_PERP', 'bybit_spot:BTCUSDT', 'bybit_linear:BTCUSDT', 'bybit_inverse:BTCUSD', 'okx_spot:BTC-USDT', 'okx_swap:BTC-USDT-SWAP', 'hyperliquid_perp:BTC']) store.add(k);

    await h.switchTo('binance_usdm:BTCUSDT', '60');
    ctx.togglePanel(WATCHLIST_PANEL_ID, true);
    await sleep(6000);
    await check('mixed list: every venue streams live', async () => {
        const rows = [...document.querySelectorAll<HTMLElement>('.cd-wl-row')];
        const live = rows.filter((r) => r.querySelector('.cd-dot-live')).length;
        const priced = store.itemsOf().filter((k) => metrics(k) != null).length;
        return { ok: rows.length === 9 && priced === 9 && live === 9, rows: rows.length, live, priced };
    });
    await snap('ws-01-main-workspace', sleep);
    await h.shot('ws-01-main-workspace-chart');

    // 300 Binance perpetuals: the cost of a big list.
    store.setActive(perps.id);
    const t0 = Date.now();
    await sleep(12_000);
    const after = await api.netStats();
    await check('300-instrument list: traffic stays bounded', async () => {
        const rows = document.querySelectorAll('.cd-wl-row').length;
        const priced = store.itemsOf().filter((k) => metrics(k) != null).length;
        const rest = requests(after) - requests(before);
        const visible = [...document.querySelectorAll<HTMLElement>('.cd-wl-row')].filter((r) => {
            const b = r.getBoundingClientRect();
            return b.bottom > 0 && b.top < innerHeight;
        }).length;
        return {
            ok: rows === store.itemsOf().length && priced === store.itemsOf().length && after.tickers.snapshots - before.tickers.snapshots <= 3 && rest < 120 && after.streams.resyncs - before.streams.resyncs < 20 && after.gates.every((g) => g.rateLimited === 0),
            instruments: store.itemsOf().length,
            rows,
            visibleRows: visible,
            pricedAfter12s: priced,
            restRequests: rest,
            resyncs: after.streams.resyncs - before.streams.resyncs,
            hubTopics: after.streams.topics,
            // Watchlist quotes: exchange ticker feeds only (Binance: one all-market stream
            // and one 24hr REST snapshot per market; no candles, no history).
            tickerConnections: after.tickers.connections,
            tickerSnapshots: after.tickers.snapshots - before.tickers.snapshots,
            tickerSubscribeFrames: after.tickers.subscribeFrames - before.tickers.subscribeFrames,
            tickersIn: after.tickers.tickersIn - before.tickers.tickersIn,
            connections: after.streams.endpointsConnected,
            refused: after.streams.refused,
            framesPerSecond: Math.round((after.streams.framesIn - before.streams.framesIn) / ((Date.now() - t0) / 1000)),
            bytesIn: after.bytesIn - before.bytesIn,
        };
    });

    // Strongest first.
    click('.cd-wl-tab:nth-child(2)');
    await sleep(800);
    await check('gainers tab: strictly positive, strongest first', async () => {
        const pcts = [...document.querySelectorAll<HTMLElement>('.cd-wl-row')].map((r) => metrics(r.dataset.key!)?.pct ?? NaN);
        // Ranks are refreshed every 2 s (rows must not jump under the pointer), so prices
        // that moved since the last re-rank may sit slightly out of order.
        const inversions = pcts.filter((p, i) => i > 0 && p > pcts[i - 1]! + 0.002).length;
        return { ok: pcts.length > 0 && pcts.every((p) => p > 0) && inversions <= Math.ceil(pcts.length * 0.1), count: pcts.length, inversions, top: pcts.slice(0, 3) };
    });
    await snap('ws-02-watchlist-gainers', sleep);
    click('.cd-wl-tab:nth-child(1)');
    await sleep(500);
    const first = $('.cd-wl-row');
    first?.click();
    await sleep(2500);
    await snap('ws-03-watchlist-sections-details', sleep);
    await check('300-instrument list: every row priced and live after 30 s', async () => {
        const items = store.itemsOf();
        const live = items.filter((k) => document.querySelector(`.cd-wl-row[data-key="${CSS.escape(k)}"] .cd-dot-live`)).length;
        const priced = items.filter((k) => metrics(k) != null).length;
        const s = await api.netStats();
        return { ok: live === items.length && priced === items.length, instruments: items.length, live, priced, coverage: quoteCoverage(items), tickersIn: s.tickers.tickersIn - before.tickers.tickersIn, tickerSnapshots: s.tickers.snapshots - before.tickers.snapshots, secondsSinceList: Math.round((Date.now() - t0) / 1000), restRequestsTotal: requests(s) - requests(before), resyncs: s.streams.resyncs - before.streams.resyncs };
    });

    await check('keyboard: arrow down selects the next row and the chart follows', async () => {
        const body = $<HTMLElement>('.cd-wl-body')!;
        body.focus();
        const startKey = $('.cd-wl-row.cd-selected')?.dataset.key;
        key(body, 'ArrowDown');
        await sleep(1500);
        const now = $('.cd-wl-row.cd-selected')?.dataset.key;
        const chart = `${ws.chart.market.provider}:${ws.chart.market.symbol}`;
        return { ok: !!now && now !== startKey && (chart === now || ws.chart.market.symbol === now), startKey, now, chart };
    });

    // Management menus.
    click('.cd-wl-picker');
    await sleep(300);
    await snap('ws-04-watchlist-management', sleep);
    closeMenu();
    click('.cd-wl-head .cd-icon-btn:last-child');
    await sleep(300);
    await snap('ws-05-watchlist-columns-menu', sleep);
    closeMenu();

    // Bybit spot list with every column and a sort.
    store.setActive(store.lists.find((l) => l.name === 'Bybit spot')!.id);
    await sleep(5000);
    await snap('ws-06-bybit-spot-list', sleep);

    // Compare across exchanges: BTC everywhere, details of the Binance perpetual.
    store.setActive(store.lists.find((l) => l.name === 'BTC everywhere')!.id);
    await h.switchTo('binance_usdm:BTCUSDT', '60');
    await sleep(4000);
    await snap('ws-07-instrument-details-cross-exchange', sleep);

    // ── symbol search ──
    ctx.openSymbolSearch('eth');
    await sleep(800);
    await snap('ws-08-symbol-search', sleep);
    const ss = h.search();
    await check('search: Shift+Enter adds to the watchlist without changing the chart', async () => {
        const input = $<HTMLInputElement>('.cd-ss-input')!;
        const chartBefore = ws.chart.market.symbol;
        const firstKey = $('.cd-ss-row')?.dataset.key ?? '';
        const had = store.has(firstKey);
        key(input, 'Enter', { shiftKey: true });
        await sleep(300);
        return { ok: !had && store.has(firstKey) && ws.chart.market.symbol === chartBefore && !!ss?.isOpen, firstKey, chartBefore };
    });
    // Exchange + market filters.
    const chips = [...document.querySelectorAll<HTMLElement>('.cd-ss-chips')];
    [...chips[0]!.querySelectorAll<HTMLElement>('.cd-chip')].find((b) => b.textContent === 'Bybit')?.click();
    [...chips[1]!.querySelectorAll<HTMLElement>('.cd-chip')].find((b) => b.textContent === 'Spot')?.click();
    await sleep(500);
    await check('search: Bybit + Spot filters show only Bybit spot', async () => {
        const keys = [...document.querySelectorAll<HTMLElement>('.cd-ss-row')].map((r) => r.dataset.key!);
        return { ok: keys.length > 0 && keys.every((k) => k.startsWith('bybit_spot:')), n: keys.length, first: keys.slice(0, 3) };
    });
    await snap('ws-09-search-exchange-market-filter', sleep);
    // Back to "All" for the next run (filters persist).
    [...chips[0]!.querySelectorAll<HTMLElement>('.cd-chip')][0]?.click();
    [...chips[1]!.querySelectorAll<HTMLElement>('.cd-chip')][0]?.click();
    const btns = [...chips[1]!.querySelectorAll<HTMLElement>('.cd-chip')];
    btns.find((b) => b.textContent === 'Dated futures')?.click();
    const input = $<HTMLInputElement>('.cd-ss-input')!;
    input.value = 'btc';
    input.dispatchEvent(new Event('input'));
    await sleep(500);
    await snap('ws-10-search-dated-futures', sleep);
    btns[0]?.click();
    ss?.close();
    await sleep(400);

    // ── indicator library ──
    const indBtn = [...document.querySelectorAll<HTMLElement>('button')].find((b) => b.getAttribute('aria-label') === 'Indicators' || b.textContent?.trim() === 'Indicators');
    indBtn?.click();
    await sleep(1200);
    await check('indicator library opens with families', async () => {
        const nav = [...document.querySelectorAll<HTMLElement>('.cd-il-nav-item')].map((b) => b.textContent);
        return { ok: !!$('.cd-il') && nav.length >= 8, nav };
    });
    await snap('ws-11-indicator-library', sleep);
    const il = $<HTMLInputElement>('.cd-il-search')!;
    il.value = 'overbought';
    il.dispatchEvent(new Event('input'));
    await sleep(400);
    await check('concept search finds momentum oscillators without names', async () => {
        const titles = [...document.querySelectorAll<HTMLElement>('.cd-il-row-title')].map((t) => t.firstChild?.textContent ?? '');
        return { ok: titles.includes('Relative Strength Index') && titles.includes('Stochastic'), titles: titles.slice(0, 10) };
    });
    await snap('ws-12-indicator-search-concept', sleep);
    il.value = '';
    il.dispatchEvent(new Event('input'));
    [...document.querySelectorAll<HTMLElement>('.cd-il-nav-item')].find((b) => b.textContent?.startsWith('Momentum'))?.click();
    await sleep(400);
    key(il, 'ArrowDown');
    key(il, 'f', { ctrlKey: true });
    await sleep(300);
    await snap('ws-13-indicator-categories', sleep);
    key(il, 'Enter');
    await sleep(1500);
    ws.context(); // keep the reference live
    await h.shot('ws-14-indicator-added-chart');

    // ── every indicator the library lists can be added (and removed) ──
    await check('every listed indicator adds to the chart and removes cleanly', async () => {
        const chart = ws.chart;
        const infos = await chart.availableNativeIndicators();
        const failed: string[] = [];
        const errors: string[] = [];
        const offErr = chart.on('indicator:error', (e) => errors.push(JSON.stringify(e).slice(0, 200)));
        for (const i of infos) {
            if (!i.supported || i.present) continue;
            try {
                const hnd = chart.addNativeIndicator(i.type);
                await sleep(150);
                if (!chart.indicators().some((x) => x.id === hnd.id)) failed.push(i.type);
                hnd.remove();
            } catch (e) {
                failed.push(`${i.type}: ${String(e)}`);
            }
        }
        offErr();
        return { ok: failed.length === 0 && errors.length === 0, tested: infos.length, unsupported: infos.filter((i) => !i.supported).map((i) => i.type), failed, errors: errors.slice(0, 5) };
    });
    void store;
}
