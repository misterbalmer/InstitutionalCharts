// In-app self-test. It runs only in a debug build started with INSTITUTIONALCHARTS_SELFTEST=<dir>
// (the Rust side refuses its writes in every other run). It drives the REAL window against
// the live exchanges: instrument lists, the first load, live candles, scrolling back to
// the start of history, instrument switching, per-instrument drawings and price alerts.
// Then it writes report.json and screenshots into <dir>. Nothing here is simulated.
import type { VelaWorkspace } from '@vela/workspace';
import type { Vela } from '@vela/Vela';
import type { OHLCV } from '@vela/core/model/ohlcv';
import { api, events, type Alert, type AlertFired, type BootPayload } from './ipc';
import { setBarTap, type VenueProvider } from './providers';
import { alertsModel } from './alerts-ui';
import { chartInstrument } from './instrument';
import { tfMinutes, venueLabel } from './timeframes';

interface Check {
    name: string;
    ok: boolean;
    detail: Record<string, unknown>;
    ms: number;
}

type ChartEvents = Parameters<Vela['on']>[0];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function waitFor<T>(chart: Vela, event: ChartEvents, pred: (p: T) => boolean, timeoutMs: number): Promise<T | null> {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            off();
            resolve(null);
        }, timeoutMs);
        const off = chart.on(event, ((p: T) => {
            if (!pred(p)) return;
            clearTimeout(timer);
            off();
            resolve(p);
        }) as never);
    });
}

/** Every REST bar served per series (`venue:SYMBOL:label`), with overlap accounting. */
class Taps {
    readonly series = new Map<string, { times: Map<number, OHLCV>; overlaps: number; pages: number }>();

    record(key: string, source: 'bars' | 'page', bars: readonly OHLCV[]): void {
        const s = this.series.get(key) ?? { times: new Map(), overlaps: 0, pages: 0 };
        if (source === 'page') {
            s.pages++;
            for (const b of bars) if (s.times.has(b.time)) s.overlaps++;
        }
        for (const b of bars) s.times.set(b.time, b);
        this.series.set(key, s);
    }
}

export async function runSelftest(
    ws: VelaWorkspace,
    boot: BootPayload,
    providers: Map<string, VenueProvider>,
    extras?: { watchlists: import('./watchlist-store').WatchlistStore; search: () => import('./symbol-search').SymbolSearch | null; prefs: import('./prefs').Prefs },
): Promise<void> {
    const started = Date.now();
    const checks: Check[] = [];
    const taps = new Taps();
    setBarTap((k, src, bars) => taps.record(k, src, bars));
    const log = (msg: string): void => console.info(`[selftest] ${msg}`);
    // Page errors land in the report: a self-test must not pass over a thrown exception.
    const pageErrors: string[] = [];
    window.addEventListener('error', (e) => pageErrors.push(`${e.message} @ ${e.filename}:${e.lineno}:${e.colno} ${e.error instanceof Error ? (e.error.stack ?? '').slice(0, 600) : ''}`));
    window.addEventListener('unhandledrejection', (e) => pageErrors.push(`unhandled rejection: ${e.reason instanceof Error ? `${e.reason.message} ${(e.reason.stack ?? '').slice(0, 600)}` : String(e.reason)}`));
    const origWarn = console.warn.bind(console);
    console.warn = (...args: unknown[]) => {
        if (String(args[0]).startsWith('[vela]')) pageErrors.push(`console.warn: ${args.map((a) => (a instanceof Error ? `${a.message} ${(a.stack ?? '').slice(0, 600)}` : String(a))).join(' ')}`.slice(0, 1200));
        origWarn(...args);
    };
    const origError = console.error.bind(console);
    console.error = (...args: unknown[]) => {
        pageErrors.push(`console.error: ${args.map((a) => (a instanceof Error ? `${a.message} ${(a.stack ?? '').slice(0, 600)}` : String(a))).join(' ')}`.slice(0, 1200));
        origError(...args);
    };
    const chart = (): Vela => ws.chart;

    const check = async (name: string, fn: () => Promise<{ ok: boolean } & Record<string, unknown>>): Promise<void> => {
        const t0 = performance.now();
        log(`▶ ${name}`);
        let result: { ok: boolean } & Record<string, unknown>;
        try {
            result = await fn();
        } catch (e) {
            result = { ok: false, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
        }
        const { ok, ...detail } = result;
        checks.push({ name, ok, detail, ms: Math.round(performance.now() - t0) });
        log(`${ok ? '✔' : '✘'} ${name} ${JSON.stringify(detail)}`);
        await api.selftestWrite('report.json', JSON.stringify({ running: true, checks }, null, 2)).catch(() => {});
    };

    const shot = async (name: string): Promise<void> => {
        await sleep(400);
        const url = ws.screenshot();
        if (!url) return;
        const bin = atob(url.slice(url.indexOf(',') + 1));
        const bytes = new Array<number>(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await api.selftestWrite(`${name}.png`, undefined, bytes).catch((e: unknown) => log(`screenshot ${name} failed: ${String(e)}`));
    };

    const switchTo = async (symbol: string, timeframe: string): Promise<{ bars: number } | null> => {
        const c = chart();
        const done = waitFor<{ symbol: string; bars: number }>(c, 'load:end', () => true, 45_000);
        void c.setMarket({ symbol, timeframe });
        const end = await done;
        await sleep(300);
        return end ? { bars: end.bars } : null;
    };

    /** Scroll the chart back page by page until the exchange's history ends (or `maxPages`). */
    const pageBack = async (symbol: string, tf: string, maxPages: number): Promise<{ ok: boolean } & Record<string, unknown>> => {
        const first = await switchTo(symbol, tf);
        if (!first) return { ok: false, error: 'first load did not finish' };
        const c = chart();
        const key = `${symbol}:${venueLabel(tf)}`;
        const tfMs = (tfMinutes(tf) ?? 0) * 60_000;
        const pages: Array<{ added: number; loaded: number; ms: number; viewShiftBars: number }> = [];
        let exhausted = false;
        let errors = 0;
        let loaded = first.bars;
        for (let i = 0; i < maxPages; i++) {
            const s = taps.series.get(key);
            if (!s || s.times.size === 0) return { ok: false, error: 'no bars recorded' };
            const oldest = Math.min(...s.times.keys());
            const vr = c.getVisibleRange();
            if (!vr) return { ok: false, error: 'no visible range' };
            const width = Math.max(vr.to - vr.from, tfMs * 50);
            c.setVisibleRange({ from: oldest, to: oldest + width });
            await sleep(120);
            const before = c.getVisibleRange();
            const t0 = performance.now();
            const page = await Promise.race([
                waitFor<{ added: number; loaded: number; exhausted: boolean }>(c, 'history:page', () => true, 60_000),
                waitFor<{ message: string }>(c, 'history:pageError', () => true, 60_000).then((e) => (e ? { error: e.message } : null)),
            ]);
            if (!page) {
                if (c.pagingStatus().exhausted) {
                    exhausted = true;
                    break;
                }
                return { ok: false, error: `page ${i + 1}: neither a page nor an error within 60 s`, pages };
            }
            if ('error' in page) {
                errors++;
                if (errors > 3) return { ok: false, error: `repeated page errors: ${page.error}`, pages };
                continue;
            }
            await sleep(80);
            const after = c.getVisibleRange();
            const shift = before && after && tfMs ? Math.round(Math.abs(after.from - before.from) / tfMs) : -1;
            pages.push({ added: page.added, loaded: page.loaded, ms: Math.round(performance.now() - t0), viewShiftBars: shift });
            loaded = page.loaded;
            if (page.exhausted) {
                exhausted = true;
                break;
            }
        }
        const s = taps.series.get(key)!;
        const times = [...s.times.keys()].sort((a, b) => a - b);
        let gaps = 0;
        let largestGapBars = 0;
        let offGrid = 0;
        for (let i = 1; i < times.length; i++) {
            const d = times[i]! - times[i - 1]!;
            // Calendar months/weeks are not fixed; only fixed-length timeframes are checked.
            if (tfMs && tfMs <= 86_400_000) {
                if (d % tfMs !== 0) offGrid++;
                else if (d > tfMs) {
                    gaps++;
                    largestGapBars = Math.max(largestGapBars, d / tfMs - 1);
                }
            }
        }
        // The chart may also hold up to a couple of bars that arrived live after the REST load.
        const surplus = loaded - times.length;
        const maxShift = Math.max(0, ...pages.map((p) => p.viewShiftBars));
        return {
            ok: s.overlaps === 0 && offGrid === 0 && surplus >= 0 && surplus <= 3 && maxShift <= 1 && (exhausted || pages.length === maxPages),
            pages: pages.length,
            exhausted,
            barsInChart: loaded,
            barsServed: times.length,
            liveSurplus: surplus,
            overlapsBetweenPages: s.overlaps,
            offGridBars: offGrid,
            exchangeGaps: gaps,
            largestGapBars,
            firstBar: new Date(times[0]!).toISOString(),
            lastBar: new Date(times[times.length - 1]!).toISOString(),
            maxViewShiftBars: maxShift,
            pageMs: pages.map((p) => p.ms),
            pageErrorsRetried: errors,
        };
    };

    log(`InstitutionalCharts ${boot.version} self-test — data dir ${boot.dataDir}`);
    await chart().ready().catch(() => {});

    const suites = new Set((boot.selftest ?? 'all').split(',').map((x) => x.trim()));
    const want = (name: string): boolean => suites.has('all') || suites.has(name);

    if (want('core')) {
    await check('instrument lists', async () => {
        const counts: Record<string, number> = {};
        for (const [id, p] of providers) counts[id] = (await p.listSymbols()).length;
        return { ok: Object.values(counts).every((n) => n > 0), counts };
    });

    await check('first load + live candles (binance_spot:BTCUSDT 1m)', async () => {
        const first = await switchTo('binance_spot:BTCUSDT', '1');
        let updates = 0;
        const off = chart().on('bar', () => updates++);
        await sleep(20_000);
        off();
        return { ok: !!first && first.bars > 0 && updates > 0, bars: first?.bars, liveUpdatesIn20s: updates };
    });
    await shot('01-binance-btc-1m');

    await check('history to genesis: binance_spot:BTCUSDT 1D', () => pageBack('binance_spot:BTCUSDT', 'D', 40));
    await shot('02-binance-btc-1d-genesis');
    await check('history to genesis: bybit_linear:BTCUSDT 1D', () => pageBack('bybit_linear:BTCUSDT', 'D', 40));
    await check('history to its limit: hyperliquid_perp:BTC 1h (the exchange keeps 5,000 candles)', async () => {
        const r = await pageBack('hyperliquid_perp:BTC', '60', 40);
        const served = Number(r['barsServed'] ?? 0);
        return { ...r, ok: r.ok && r['exhausted'] === true && served >= 4_900 && served <= 5_002 };
    });
    await shot('03-hyperliquid-btc-1h');
    await check('deep 1m paging across endpoints: okx_spot:BTC-USDT 1m (8 pages)', () => pageBack('okx_spot:BTC-USDT', '1', 8));
    await check('history to genesis: binance_coinm:BTCUSD_PERP 4h', () => pageBack('binance_coinm:BTCUSD_PERP', '240', 60));

    await check('drawings are per instrument (venue + market + symbol)', async () => {
        const eth = 'binance_spot:ETHUSDT';
        await switchTo(eth, '60');
        const c = chart();
        for (const d of c.drawings.all()) c.drawings.remove(d.id);
        const vr = c.getVisibleRange()!;
        const s = taps.series.get(`${eth}:60`)!;
        const last = [...s.times.values()].at(-1)!;
        const added = c.drawings.add('hline', { anchors: [{ time: vr.to, price: last.close }] });
        await sleep(900);
        const onEth = c.drawings.all().length;
        await switchTo('binance_spot:BTCUSDT', '60');
        const onBtc = chart().drawings.all().length;
        await switchTo('bybit_spot:ETHUSDT', '60');
        const onBybitEth = chart().drawings.all().length;
        await switchTo(eth, '60');
        const back = chart().drawings.all();
        await sleep(900);
        const stored = await api.drawingsAll();
        const ok = !!added && onEth === 1 && onBtc === 0 && onBybitEth === 0 && back.length === 1 && Math.abs((back[0]!.anchors[0]!.price ?? 0) - last.close) < 1e-9 && eth in stored;
        await shot('04-drawing-restored');
        for (const d of chart().drawings.all()) chart().drawings.remove(d.id);
        await sleep(900);
        const afterRemove = await api.drawingsAll();
        return { ok: ok && !(eth in afterRemove), onEth, onBtc, onBybitEth, restored: back.length, storedKeys: Object.keys(stored), deletedFromStoreWhenEmpty: !(eth in afterRemove) };
    });

    await check('rapid instrument switching ends on the last choice', async () => {
        const c = chart();
        const targets = ['binance_usdm:ETHUSDT', 'bybit_inverse:BTCUSD', 'okx_swap:ETH-USDT-SWAP', 'hyperliquid_spot:@107', 'binance_spot:SOLUSDT', 'bybit_spot:BTCUSDT', 'okx_swap:BTC-USD-SWAP', 'okx_swap:BTC-USDT-SWAP'];
        const done = waitFor<{ symbol: string; bars: number }>(c, 'load:end', (p) => p.symbol === 'okx_swap:BTC-USDT-SWAP', 60_000);
        for (const t of targets) {
            void c.setMarket({ symbol: t, timeframe: '15' });
            await sleep(40);
        }
        const end = await done;
        await sleep(1500);
        return { ok: !!end && end.bars > 0 && chartInstrument(c) === 'okx_swap:BTC-USDT-SWAP', shown: chartInstrument(c), bars: end?.bars };
    });
    await shot('05-after-switch-storm');

    await check('price alerts fire only on movement after creation, for instruments not on screen; one-time alerts disable themselves', async () => {
        const created: Alert[] = [];
        const fired: AlertFired[] = [];
        const unlisten = await events.onAlertFired((p) => fired.push(p));
        try {
            // Levels just outside the forming minute's range: the price has not been there
            // since that candle opened, so a correct first trigger can only be UP through the
            // upper level or DOWN through the lower one. A trigger in the other direction
            // would be movement from before the alert existed.
            const expected = new Map<number, 'up' | 'down'>();
            for (const [venue, symbol, tick, decimals] of [
                ['binance_usdm', 'BTCUSDT', 0.1, 1],
                ['bybit_linear', 'ETHUSDT', 0.01, 2],
            ] as const) {
                const h = await api.history(venue, symbol, '1', { limit: 2 });
                const forming = h.bars.at(-1)!;
                for (const [price, dir] of [
                    [Number((forming.high + tick).toFixed(decimals)), 'up'],
                    [Number((forming.low - tick).toFixed(decimals)), 'down'],
                ] as const) {
                    const saved = await alertsModel.save({
                        id: 0,
                        instrument: `${venue}:${symbol}`,
                        condition: 'crossing',
                        price,
                        frequency: 'once',
                        cooldownMs: 60_000,
                        enabled: true,
                        sound: true,
                        note: 'self-test',
                        createdAt: 0,
                        lastTriggeredAt: null,
                        triggerCount: 0,
                    });
                    created.push(saved);
                    expected.set(saved.id, dir);
                }
            }
            const deadline = Date.now() + 240_000;
            // Wait for at least one trigger per instrument (a new 1-minute high or low).
            const instruments = new Set(created.map((c) => c.instrument));
            while (Date.now() < deadline && new Set(fired.map((f) => f.event.instrument)).size < instruments.size) await sleep(500);
            await sleep(1_000);
            const rows = await api.alerts();
            const mine = rows.filter((r) => created.some((c) => c.id === r.id));
            const history = await api.alertEvents(50);
            return {
                ok:
                    new Set(fired.map((f) => f.event.instrument)).size === instruments.size &&
                    fired.every((f) => f.event.alertId != null && expected.get(f.event.alertId) === f.event.direction && !f.event.late) &&
                    fired.every((f) => {
                        const row = mine.find((r) => r.id === f.event.alertId);
                        return !!row && !row.enabled && row.triggerCount === 1;
                    }) &&
                    fired.every((f) => history.some((e) => e.alertId === f.event.alertId)),
                wrongDirection: fired.filter((f) => f.event.alertId != null && expected.get(f.event.alertId) !== f.event.direction).length,
                fired: fired.map((f) => ({ instrument: f.event.instrument, level: f.event.level, direction: f.event.direction, price: f.event.price, late: f.event.late, afterMs: f.event.at - (created.find((c) => c.id === f.event.alertId)?.createdAt ?? 0) })),
                disabledAfter: mine.map((r) => ({ id: r.id, enabled: r.enabled, triggerCount: r.triggerCount })),
            };
        } finally {
            unlisten();
            await shot('06-alerts');
            for (const a of created) await alertsModel.remove(a.id).catch(() => {});
        }
    });

    await check('streams released after leaving (linger 20 s)', async () => {
        await sleep(26_000);
        const s = await api.netStats();
        // Left: the chart's own series. Anything else would be a leaked subscription.
        return { ok: s.streams.topics <= 1, topics: s.streams.topics, connections: s.streams.endpointsConnected };
    });

    }

    if (want('tour')) {
        const { runTour } = await import('./selftest-tour');
        await runTour({ ws, check, switchTo, sleep, log });
    }

    if (want('ws') && extras) {
        const { runWorkspaceTour } = await import('./selftest-workspace');
        await runWorkspaceTour({ ws, check, switchTo, sleep, log, shot, ...extras });
    }

    for (const phase of ['studies1', 'studies2', 'studies3', 'hidden'] as const) {
        if (!suites.has(phase) || !extras) continue;
        const { runStudies } = await import('./selftest-studies');
        await runStudies({ ws, check, switchTo, sleep, shot, prefs: extras.prefs, phase });
    }

    for (const phase of ['app1', 'app2'] as const) {
        if (!suites.has(phase) || !extras) continue;
        const { runAppWiring } = await import('./selftest-app');
        await runAppWiring({ ws, check, switchTo, sleep, shot, prefs: extras.prefs, phase });
    }

    // Restart persistence: run phase 1, keep the data directory, then run phase 2.
    if ((suites.has('persist1') || suites.has('persist2')) && extras) {
        const { runPersist } = await import('./selftest-persist');
        await runPersist({ ws, check, switchTo, sleep, prefs: extras.prefs, watchlists: extras.watchlists, phase: suites.has('persist1') ? 1 : 2 });
    }

    const stats = await api.netStats();
    await check('no exchange rate-limit responses', async () => ({
        ok: stats.gates.every((g) => g.rateLimited === 0),
        gates: stats.gates.filter((g) => g.requests > 0),
        bytesIn: stats.bytesIn,
        networkErrors: stats.networkErrors,
        httpErrors: stats.httpErrors,
        droppedBars: stats.droppedBars,
        streams: stats.streams,
    }));

    // An exchange that fails, or a request dropped by leaving a chart, is not a fault of the page:
    // listed apart. Each check itself requires that the chart and its indicators recovered.
    const outage = (e: string): boolean => /data fetch failed|did not deliver all candles|request cancelled/.test(e);
    // The daily-chart check of studies2 provokes this message and verifies it.
    const provoked = (e: string): boolean => /Choose a timeframe below one day/.test(e);
    const faults = pageErrors.filter((e) => !outage(e) && !provoked(e));
    await check('no page errors during the run', async () => ({ ok: faults.length === 0, count: faults.length, errors: faults.slice(0, 8), outages: pageErrors.filter(outage).map((e) => e.slice(0, 200)).slice(0, 12) }));

    const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
    const report = {
        running: false,
        version: boot.version,
        startedAt: new Date(started).toISOString(),
        durationS: Math.round((Date.now() - started) / 1000),
        passed: checks.filter((c) => c.ok).length,
        failed: checks.filter((c) => !c.ok).length,
        jsHeapBytes: memory ?? null,
        checks,
    };
    await api.selftestWrite('report.json', JSON.stringify(report, null, 2));
    setBarTap(null);
    log(`done: ${report.passed} passed, ${report.failed} failed`);
}
