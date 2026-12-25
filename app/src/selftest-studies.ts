// Self-test of the 14 compiled indicators in the real window, on live data. Suites:
//   studies1  each alone, as added and with everything switched on, in both themes
//   studies2  all together: text, live updates, frame rate, older history, other exchanges, settings
//   studies3  the same data directory after a restart
//   hidden    run.ps1 closes the window to the tray: do updates and notifications go on?
import type { VelaWorkspace } from '@vela/workspace';
import type { InputValue } from '@vela/plugin';
import { api } from './ipc';
import { LANGUAGE, type StudyNotes } from './indicators/engine';
import type { IndicatorEvent } from './indicator-alerts';
import type { Prefs } from './prefs';

interface Host {
    ws: VelaWorkspace;
    check: (name: string, fn: () => Promise<{ ok: boolean } & Record<string, unknown>>) => Promise<void>;
    switchTo: (symbol: string, tf: string) => Promise<{ bars: number } | null>;
    sleep: (ms: number) => Promise<void>;
    shot: (name: string) => Promise<void>;
    prefs: Prefs;
    phase: 'studies1' | 'studies2' | 'studies3' | 'hidden';
}

interface Case {
    id: string;
    title: string;
    tf: string;
    /** Candles in view. */
    view: number;
    /** What the defaults leave off. */
    more: Record<string, InputValue>;
    /** One setting that has to survive a restart. */
    keep: [string, InputValue];
}

const PARTS = ['newYork', 'london', 'tokyo', 'sydney'].flatMap((s) => ['Trend', 'Mean', 'Vwap', 'MaxMin'].map((p) => `${s}${p}`));
const CASES: Case[] = [
    { id: 'ai-channels', title: 'AI Channels', tf: '60', view: 220, more: { trailingStop: true }, keep: ['window', 40] },
    { id: 'ai-supertrend-oscillator', title: 'AI SuperTrend Oscillator', tf: '60', view: 220, more: { smoothing: 5 }, keep: ['smoothing', 3] },
    { id: 'supertrend-ai', title: 'SuperTrend AI', tf: '60', view: 220, more: { follow: 'Worst' }, keep: ['follow', 'Average'] },
    { id: 'breakout-detector', title: 'Breakout Detector', tf: '15', view: 400, more: { stopFrom: 'Last swing', closeAtPeriodEnd: true }, keep: ['ratioWin', 3] },
    { id: 'htf-candles', title: 'Higher Timeframe Candles', tf: '60', view: 110, more: { timeframe: 'W', count: 2 }, keep: ['count', 3] },
    { id: 'previous-highs-lows', title: 'Previous Highs & Lows', tf: '60', view: 160, more: { period: 'Week', onlyAhead: true }, keep: ['periodsBack', 3] },
    { id: 'vwap-period-closes', title: 'VWAP Period Closes', tf: '60', view: 300, more: { quarterLevel: true, quarterPath: true, yearLevel: true, colorSet: 'Day' }, keep: ['weekCloses', 2] },
    { id: 'master-pattern', title: 'Master Pattern', tf: '60', view: 200, more: { contractionLookback: 6 }, keep: ['liquidityLookback', 15] },
    { id: 'trading-sessions', title: 'Trading Sessions', tf: '15', view: 260, more: { ...Object.fromEntries(PARTS.map((k) => [k, true])), showDashboard: true, advancedDashboard: true, sessionDividers: true }, keep: ['newYorkName', 'NY'] },
    { id: 'killzones', title: 'Killzones', tf: '15', view: 200, more: { reverse: true, extend: false }, keep: ['level4Value', 0.51] },
    { id: 'opening-range-targets', title: 'Opening Range & Targets', tf: '5', view: 500, more: { showAverage: true, targetDisplay: 'Extended', targetSource: 'High/Low', bias: 'Daily bias' }, keep: ['targetStep', 75] },
    { id: 'session-levels', title: 'Session Levels', tf: '15', view: 260, more: { extendOpen: true }, keep: ['level1Percentile', 45] },
    { id: 'opening-range-breakout', title: 'Opening Range Breakout', tf: '5', view: 350, more: { showStop: true, showComparison: true, extensionType: 'Fibonacci', limitPlotting: false }, keep: ['atrMultiple', 2.5] },
    { id: 'zone-intelligence', title: 'Zone Intelligence System', tf: '60', view: 200, more: { oversized: 'Trim', maxZones: 12 }, keep: ['maxZones', 8] },
];

export async function runStudies({ ws, check, switchTo, sleep, shot, prefs, phase }: Host): Promise<void> {
    const errors: string[] = [];
    ws.chart.on('indicator:error', ({ error }) => errors.push(error.message));
    /** Since the last call. An exchange that failed is no error of an indicator: `drawn` proves it recovered. */
    const newErrors = (): string[] => errors.splice(0).filter((e) => phase === 'studies2' || !e.includes('did not deliver all candles'));
    const own = () => ws.chart.indicators().filter((h) => h.language === LANGUAGE);
    const handle = (id: string) => own().find((h) => h.source === id);
    const until = async (ok: () => boolean, ms: number): Promise<boolean> => {
        const end = Date.now() + ms;
        while (!ok() && Date.now() < end) await sleep(100);
        return ok();
    };
    const add = async (id: string, title: string): Promise<void> => {
        const cell = ws.cells()[0]!;
        const i = cell.libraryRows().findIndex((r) => !r.native && r.name === title);
        if (i < 0) throw new Error(`${title} is not in the library`);
        cell.addFromLibrary(i);
        if (!(await until(() => !!handle(id), 5_000))) throw new Error(`${title} was not added`);
    };
    /** Until it has drawn: some first load many older candles. */
    const drawn = async (id: string): Promise<number> => {
        const from = performance.now();
        while (!(await text(id))) {
            if (performance.now() - from > 30_000) throw new Error('nothing drawn within 30 s');
            await sleep(50);
        }
        return Math.round(performance.now() - from);
    };
    /** Vela's "Scale price chart only". */
    const priceOnly = (on: boolean): void => void ws.chart.renderer.set('scalePriceOnly', on);
    const look = (tf: string, candles: number, right = 0.12): void => {
        const ms = (tf === 'D' ? 1_440 : Number(tf)) * 60_000;
        const now = Date.now();
        ws.chart.setVisibleRange({ from: now - candles * ms, to: now + candles * right * ms });
    };
    const text = async (id: string): Promise<StudyNotes | null> => {
        const c = await handle(id)?.context(['variables']);
        return (c?.variables as unknown as StudyNotes) ?? null;
    };

    if (phase === 'studies1') {
        await switchTo('binance_spot:BTCUSDT', '60');
        for (const c of CASES) {
            await check(c.title, async () => {
                for (const h of own()) h.remove();
                ws.setTheme('dark');
                if (ws.chart.market.timeframe !== c.tf) await switchTo('binance_spot:BTCUSDT', c.tf);
                await add(c.id, c.title);
                const firstDrawnMs = await drawn(c.id);
                const right = c.id === 'htf-candles' ? 0.4 : c.id === 'opening-range-breakout' ? 0.2 : 0.12;
                look(c.tf, c.view, right);
                await shot(`${c.id}-dark`);
                ws.setTheme('light');
                await sleep(200);
                await shot(`${c.id}-light`);
                const plain = await text(c.id);
                ws.setTheme('dark');
                handle(c.id)!.setInputs(c.more);
                await sleep(c.id === 'vwap-period-closes' ? 6_000 : 1_200); // a year of candles
                const more = await text(c.id);
                await shot(`${c.id}-more`);
                const found = newErrors();
                return { ok: found.length === 0, errors: found, firstDrawnMs, names: plain?.notes.length, marks: plain?.marks.length, tables: plain?.tables.length, moreNames: more?.notes.length, moreTables: more?.tables.length };
            });
        }
        return;
    }

    if (phase === 'studies2') {
        await switchTo('binance_spot:BTCUSDT', '15');
        let runs = 0;
        ws.chart.on('script:run', () => runs++);
        await check('all 14 together', async () => {
            for (const c of CASES) await add(c.id, c.title);
            const waits: Record<string, number> = {};
            for (const c of CASES) waits[c.id] = await drawn(c.id);
            await sleep(1_000);
            look('15', 260);
            await shot('all-dark');
            ws.setTheme('light');
            await sleep(500);
            await shot('all-light');
            ws.setTheme('dark');
            priceOnly(true);
            await shot('all-price-only');
            priceOnly(false);
            const found = newErrors();
            return { ok: found.length === 0 && own().length === 14, indicators: own().length, waits, errors: found };
        });
        await check('live prices keep them running without stalling the window', async () => {
            const before = runs;
            const gaps: number[] = [];
            let last = performance.now();
            let on = true;
            const frame = (t: number): void => {
                gaps.push(t - last);
                last = t;
                if (on) requestAnimationFrame(frame);
            };
            requestAnimationFrame(frame);
            await sleep(20_000);
            on = false;
            gaps.sort((a, b) => a - b);
            const at = (p: number): number => Math.round(gaps[Math.floor(p * (gaps.length - 1))]!);
            return { ok: at(0.95) < 50, frames: gaps.length, medianMs: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), worstMs: at(1), runs: runs - before };
        });
        await check('older history', async () => {
            const pages: number[] = [];
            const off = ws.chart.on('history:page', (p) => pages.push(p.added));
            for (let i = 0; i < 4; i++) {
                const vr = ws.chart.getVisibleRange()!;
                const width = vr.to - vr.from;
                ws.chart.setVisibleRange({ from: vr.from - width * 2, to: vr.to - width * 2 });
                await sleep(1_500);
            }
            off();
            await shot('all-history');
            const found = newErrors();
            return { ok: found.length === 0 && pages.length > 0, pages, errors: found };
        });
        for (const [symbol, tf] of [['bybit_linear:ETHUSDT', '5'], ['okx_swap:BTC-USDT-SWAP', '60'], ['hyperliquid_perp:ETH', '15']] as const) {
            await check(`${symbol} ${tf}`, async () => {
                const loaded = await switchTo(symbol, tf);
                const waits = [];
                for (const c of CASES) waits.push(await drawn(c.id));
                await sleep(500);
                look(tf, 260);
                await shot(`all-${symbol.split(':')[0]}`);
                const found = newErrors();
                return { ok: !!loaded && own().length === 14, bars: loaded?.bars, allDrawnAfterMs: waits.reduce((a, b) => a + b, 0), recoveredFrom: found };
            });
        }
        await check('a daily chart: indicators that cannot run say why, the others go on', async () => {
            await switchTo('binance_spot:BTCUSDT', 'D');
            await sleep(3_000);
            look('D', 260);
            await shot('all-daily');
            const found = newErrors();
            return { ok: found.length > 0 && found.every((e) => /timeframe|chart|period/i.test(e)), count: found.length, errors: [...new Set(found)] };
        });
        await check('change a setting of each', async () => {
            await switchTo('binance_spot:BTCUSDT', '15');
            await sleep(2_000);
            newErrors();
            for (const c of CASES) handle(c.id)!.setInputs({ [c.keep[0]]: c.keep[1] });
            await sleep(3_000);
            const found = newErrors();
            return { ok: found.length === 0 && CASES.every((c) => handle(c.id)!.inputValues()[c.keep[0]] === c.keep[1]), errors: found };
        });
        return;
    }

    if (phase === 'studies3') {
        await sleep(9_000);
        await check('all 14 are back with their changed settings after a restart', async () => {
            const wrong = CASES.filter((c) => handle(c.id)?.inputValues()[c.keep[0]] !== c.keep[1]).map((c) => c.id);
            look('15', 260);
            await shot('restarted');
            const found = newErrors();
            return { ok: wrong.length === 0 && own().length === 14 && found.length === 0, wrong, indicators: own().length, errors: found };
        });
        return;
    }

    // hidden
    const events = (): IndicatorEvent[] => prefs.json<IndicatorEvent[]>('indicatorAlerts.history', []);
    await switchTo('binance_spot:BTCUSDT', '1');
    await add('selftest', 'Self-test');
    await drawn('selftest'); // settings chosen before Vela has prepared it do not count
    handle('selftest')!.setInputs({ alerts: 'Candle closed' });
    await sleep(1_500);
    const before = events().length;
    await api.selftestWrite('ready.txt', 'ready');
    await check('two candles close while the window is hidden: both are reported in time', async () => {
        const ok = await until(() => events().length >= before + 2, 150_000);
        return { ok: ok && events().every((e) => !e.late), state: document.visibilityState, events: events() };
    });
    await check('an indicator added while the window is hidden starts too', async () => {
        let frames = 0;
        const count = (): void => void (frames++, requestAnimationFrame(count));
        requestAnimationFrame(count);
        await add('zone-intelligence', 'Zone Intelligence System');
        const ms = await drawn('zone-intelligence').catch(() => null);
        return { ok: ms !== null, ms, framesPainted: frames };
    });
}
