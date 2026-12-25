import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIGHT_CHART } from '@luxalgo/vela-ui/theme';
import type { EngineAlert, IndicatorModel, OHLCV } from '@vela/plugin';
import { StudyEngine, announceMissedSince, awaitedTimeframes, registerStudy, reportFetchFailure, setStudyTheme, stopAnnouncingMissed, type StudyNotes } from '../src/indicators/engine';
import { note, plot } from '../src/indicators/style';

const M = 60_000;
const bar = (i: number, close = 100 + i): OHLCV => ({ time: i * M, open: close - 1, high: close + 1, low: close - 2, close, volume: 1 });

registerStudy({
    id: 'test.closed',
    title: 'Closed',
    overlay: true,
    inputs: [{ key: 'n', title: 'N', type: 'int', defval: 1 }],
    alerts: [{ id: 'closed', title: 'Closed' }],
    compute: ({ bars }) => ({ signals: bars.map((b) => ({ id: 'closed', message: String(b.close), time: b.time, atClose: true })) }),
});
registerStudy({
    id: 'test.deep',
    title: 'Deep',
    overlay: true,
    inputs: [],
    history: () => 5,
    compute: ({ bars, id }) => ({
        series: [plot({ id: id('count'), title: 'Count', bars, values: bars.map((_, i) => i), color: '' })],
        backgrounds: [{ id: id('bg'), paneId: '', from: bars[0]!.time, to: bars.at(-1)!.time, color: '' }],
        labels: bars.map((b) => note({ id: id(`n${b.time}`), x: b.time, y: 1, text: 'x' })),
    }),
});
registerStudy({
    id: 'test.deeper',
    title: 'Deeper',
    overlay: true,
    inputs: [],
    history: () => 12_000,
    compute: () => ({}),
});
registerStudy({
    id: 'test.reader',
    title: 'Reader',
    overlay: true,
    inputs: [{ key: 'src', title: 'Source', type: 'source', defval: 'Close' }],
    compute: ({ source, inputs, id }) => ({ priceLines: [{ id: id('last'), paneId: '', price: source(String(inputs.src)).at(-1)! }] }),
});
registerStudy({
    id: 'test.htf',
    title: 'Htf',
    overlay: true,
    inputs: [],
    timeframes: () => ['5'],
    compute: ({ series, id }) => ({ priceLines: [{ id: id('high'), paneId: '', price: series('5').at(-1)!.high }] }),
});

registerStudy({
    id: 'test.error',
    title: 'Error',
    overlay: true,
    inputs: [],
    compute: () => {
        throw new Error('needs intraday');
    },
});

/** All indicators share the time they may take: none may run on into the next test. */
const running: Array<{ stop(): void }> = [];
afterEach(() => running.splice(0).forEach((s) => s.stop()));

async function start(id: string, bars: OHLCV[], extra: Record<string, unknown> = {}, engine = new StudyEngine()) {
    const prepared = await engine.prepare(id, id);
    const alerts: EngineAlert[] = [];
    const models: IndicatorModel[] = [];
    const errors: Error[] = [];
    const session = engine.execute(
        { prepared, market: { symbol: 'X', timeframe: '1' }, bars, getBars: () => bars, mode: 'static', inputs: { alerts: 'Closed' }, ...extra },
        { onModel: (m) => models.push(m), onAlert: (a) => alerts.push(a), onError: (e) => errors.push(e) },
    );
    running.push(session);
    return { session, alerts, models, errors, engine, prepared };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('compiled indicator engine', () => {
    it('announces nothing for history, then each closed candle exactly once', async () => {
        const bars = [0, 1, 2, 3].map((i) => bar(i));
        const { session, alerts } = await start('test.closed', bars);
        session.notifyBars();
        expect(alerts).toEqual([]);
        bars.push(bar(4));
        session.notifyBars();
        session.notifyBars();
        expect(alerts.map((a) => a.time)).toEqual([3 * M]);
    });

    it('announces every candle missed during a gap', async () => {
        const bars = [0, 1, 2].map((i) => bar(i));
        const { session, alerts } = await start('test.closed', bars);
        bars.push(bar(3), bar(4), bar(5));
        session.notifyBars();
        expect(alerts.map((a) => a.time)).toEqual([2 * M, 3 * M, 4 * M]);
    });

    it('announces the first signal ever on a chart whose history had none', async () => {
        const bars = [bar(0)];
        const { session, alerts } = await start('test.closed', bars);
        bars.push(bar(1));
        session.notifyBars();
        expect(alerts.map((a) => a.time)).toEqual([0]);
    });

    it('treats what new settings or older history reveal as past', async () => {
        const bars = [2, 3, 4].map((i) => bar(i));
        const { session, alerts } = await start('test.closed', bars);
        session.update({ n: 2 });
        bars.unshift(bar(0), bar(1));
        session.notifyBars('complete');
        expect(alerts).toEqual([]);
    });

    it('waits for the full history and stays silent after stop', async () => {
        const bars = [bar(0), bar(1)];
        const { session, models } = await start('test.closed', bars, { historyState: 'backfill' });
        session.notifyBars('backfill');
        expect(models).toHaveLength(0);
        session.notifyBars('complete');
        expect(models).toHaveLength(1);
        session.stop();
        session.notifyBars();
        expect(models).toHaveLength(1);
    });

    it('fetches another timeframe once per candle and follows the live price between', async () => {
        const bars = [bar(0), bar(1)];
        let calls = 0;
        const fetchSeries = async (): Promise<OHLCV[]> => (calls++, [{ ...bar(0), high: 101 }]);
        const { session, models } = await start('test.htf', bars, { fetchSeries });
        await settle();
        expect(models.at(-1)!.priceLines[0]!.price).toBe(101);
        bars[1] = { ...bars[1]!, high: 150 };
        session.notifyBars();
        expect(calls).toBe(1);
        expect(models.at(-1)!.priceLines[0]!.price).toBe(150);
        bars.push(bar(2));
        session.notifyBars();
        await settle();
        expect(calls).toBe(2);
    });

    it('does not run on a tick while the other timeframe is still loading', async () => {
        const bars = [bar(0), bar(1)];
        const { session, models, errors } = await start('test.htf', bars, { fetchSeries: async () => [bar(0)] });
        session.notifyBars();
        expect([models.length, errors.length]).toEqual([0, 0]);
        await settle();
        expect([models.length, errors.length]).toEqual([1, 0]);
    });

    it('runs again on a theme change without announcing anything, and not after stop', async () => {
        const { session, models, alerts } = await start('test.closed', [bar(0), bar(1)]);
        setStudyTheme({ ...LIGHT_CHART });
        expect([models.length, alerts.length]).toEqual([2, 0]);
        session.stop();
        setStudyTheme({ ...LIGHT_CHART });
        expect(models).toHaveLength(2);
    });

    it('stays silent about what the user did not choose', async () => {
        const bars = [bar(0)];
        const { session, alerts, prepared } = await start('test.closed', bars, { inputs: {} });
        bars.push(bar(1));
        session.notifyBars();
        expect(alerts).toEqual([]);
        expect(prepared.inputs.at(-1)).toMatchObject({ key: 'alerts', defval: '', options: ['Closed'] });
    });

    it('announces what happened while the app was closed, on the charts it had open', async () => {
        const bars = [0, 1, 2, 3, 4].map((i) => bar(i));
        const found: number[][] = [];
        const report = (f: Array<{ time: number }>): number => found.push(f.map((s) => s.time));
        announceMissedSince(2.5 * M, ['X|1'], report);
        const { session, alerts } = await start('test.closed', bars);
        expect(found).toEqual([[2 * M, 3 * M]]);
        session.notifyBars();
        expect(alerts).toEqual([]);
        await start('test.closed', bars, { inputs: {} }); // nothing chosen
        announceMissedSince(2.5 * M, ['Y|1'], report);
        await start('test.closed', bars);
        stopAnnouncingMissed();
        await start('test.closed', bars);
        expect(found).toHaveLength(1);
    });

    it('computes over older candles and hands the chart only its own', async () => {
        const bars = [10, 11, 12].map((i) => bar(i));
        const asked: unknown[] = [];
        const fetchSeries = async (_s: string, _t: string, range: unknown): Promise<OHLCV[]> => (asked.push(range), [bar(8), bar(9), bar(10)]);
        const { session, models } = await start('test.deep', bars, { fetchSeries, market: { symbol: 'DEEP', timeframe: '1' } });
        expect(models).toHaveLength(0);
        await settle();
        expect(asked).toEqual([{ to: 10 * M - 1, limit: 2 }]);
        const m = models.at(-1)!;
        expect(m.anchorTime).toBe(10 * M);
        expect((m.series[0] as { points: Array<{ value: number }> }).points.map((p) => p.value)).toEqual([2, 3, 4]);
        expect(m.backgrounds[0]!.from).toBe(10 * M);
        expect(m.labels).toEqual([]); // text goes to the app, which places it
        const context = (await session.getContext!())!;
        expect((context.variables as unknown as StudyNotes).notes).toHaveLength(3);
        bars.push(bar(13));
        session.notifyBars();
        expect(asked).toHaveLength(1);
        await vi.waitFor(() => expect((models.at(-1)!.series[0] as { points: unknown[] }).points).toHaveLength(4));
    });

    it('offers the plots on the chart as a source and follows them', async () => {
        const bars = [bar(0), bar(1)];
        const deep = await start('test.deep', bars, {});
        await settle();
        const reader = await start('test.reader', bars, { inputs: { src: 'Deep: Count' } }, deep.engine);
        expect(reader.prepared.inputs[0]!.options).toContain('Deep: Count');
        expect(reader.models.at(-1)!.priceLines[0]!.price).toBe(1);
        bars.push(bar(2));
        deep.session.notifyBars();
        await vi.waitFor(() => expect(reader.models.at(-1)!.priceLines[0]!.price).toBe(2));
        deep.session.stop();
        reader.session.notifyBars();
        expect(reader.errors[0]!.message).toContain('not on the chart');
    });

    it('reports a failed fetch and recovers after a pause', async () => {
        let fail = true;
        const fetchSeries = async (): Promise<OHLCV[]> => {
            if (fail) throw new Error('offline');
            return [bar(0)];
        };
        const { session, models, errors } = await start('test.htf', [bar(0)], { fetchSeries });
        await settle();
        expect(errors.map((e) => e.message)).toEqual(['offline']);
        fail = false;
        session.notifyBars();
        await settle();
        expect(models).toHaveLength(0);
        const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
        session.notifyBars();
        await settle();
        later.mockRestore();
        expect(models).toHaveLength(1);
    });

    it('quietly asks again when the app itself dropped the request, and says what it waits for', async () => {
        let dropped = true;
        const waiting: string[][] = [];
        const fetchSeries = async (): Promise<OHLCV[]> => {
            waiting.push(awaitedTimeframes('DROPPED', '1'));
            if (dropped) reportFetchFailure('DROPPED', true);
            return dropped ? ((dropped = false), []) : [bar(0)];
        };
        const { models, errors } = await start('test.htf', [bar(0)], { fetchSeries, market: { symbol: 'DROPPED', timeframe: '1' } });
        await vi.waitFor(() => expect(models).toHaveLength(1), 2_000);
        expect(errors).toEqual([]);
        expect(waiting).toEqual([['5'], ['5']]);
        expect(awaitedTimeframes('DROPPED', '1')).toEqual([]);
    });

    it('never gives the prices of a new period to the candle of the last one', async () => {
        const old = { ...bar(0), high: 101 };
        const chart = [bar(4)];
        const { session, models } = await start('test.htf', chart, { fetchSeries: async () => [old], market: { symbol: 'LATE', timeframe: '1' } });
        await settle();
        chart.push({ ...bar(5), high: 500 }); // a new 5-minute period, not listed by the exchange yet
        session.notifyBars();
        await settle();
        session.notifyBars();
        expect(old.high).toBe(101);
        expect(models.at(-1)!.priceLines[0]!.price).toBe(500); // its own candle
    });

    it('keeps all indicators together to a quarter of the time', async () => {
        const busy = 6; // each cheap enough for every tick, not so all of them
        registerStudy({ id: 'test.busy', title: 'Busy', overlay: true, inputs: [], compute: () => {
            const end = performance.now() + busy;
            while (performance.now() < end);
            return {};
        } });
        const engine = new StudyEngine();
        const bars = [bar(0)];
        const all = [];
        for (let i = 0; i < 6; i++) all.push(await start('test.busy', bars, {}, engine));
        const before = all.reduce((n, a) => n + a.models.length, 0);
        const from = performance.now();
        while (performance.now() - from < 1_500) {
            for (const a of all) a.session.notifyBars();
            await new Promise((r) => setTimeout(r, 10));
        }
        const spent = (all.reduce((n, a) => n + a.models.length, 0) - before) * busy;
        for (const a of all) a.session.stop();
        expect(spent).toBeGreaterThan(100);
        expect(spent / (performance.now() - from)).toBeLessThan(0.33);
    });

    it('loads older candles once for all indicators of a chart', async () => {
        const asked: Array<{ to: number; limit: number }> = [];
        const fetchSeries = async (_s: string, _t: string, range: unknown): Promise<OHLCV[]> => {
            const r = range as { to: number; limit: number };
            asked.push(r);
            const last = Math.floor(r.to / 60_000);
            return Array.from({ length: Math.min(r.limit, last + 1) }, (_, i) => bar(last - Math.min(r.limit, last + 1) + 1 + i));
        };
        const market = { symbol: 'SHARED', timeframe: '1' };
        const bars = [bar(30_000), bar(30_001)];
        const all = await Promise.all([start('test.deep', bars, { fetchSeries, market }), start('test.deeper', bars, { fetchSeries, market }), start('test.deep', bars, { fetchSeries, market })]);
        await vi.waitFor(() => expect(all.every((a) => a.models.length === 1)).toBe(true));
        // Each gets what it asked for, whoever is beside it: five in all, of which two are the chart's.
        const count = async (s: (typeof all)[number]) => (await s.session.getContext!())!.barIndex;
        expect(await count(all[0]!)).toBe(await count(all[2]!));
        expect((all[0]!.models[0]!.series[0] as { points: Array<{ value: number }> }).points.map((p) => p.value)).toEqual([3, 4]);
        expect(asked.map((r) => r.limit).reduce((a, b) => a + b, 0)).toBe(11_998); // 12,000 less the chart's two: nothing twice
        for (const [i, r] of asked.entries()) if (i) expect(r.to).toBeLessThan(asked[i - 1]!.to);
        expect(Math.max(...asked.map((r) => r.limit))).toBeLessThanOrEqual(5_000);
    });

    it('does not take a failed fetch for the start of the history', async () => {
        // Vela answers a failed fetch with no candles; the data provider reports the failure beside it.
        let fail = true;
        const fetchSeries = async (): Promise<OHLCV[]> => {
            if (fail) reportFetchFailure('FAILS');
            return fail ? [] : [bar(8), bar(9)];
        };
        const { models, errors } = await start('test.deep', [bar(10), bar(11)], { fetchSeries, market: { symbol: 'FAILS', timeframe: '1' } });
        await settle();
        expect(models).toHaveLength(0);
        expect(errors[0]!.message).toContain('trying again');
        fail = false;
        await vi.waitFor(() => expect(models).toHaveLength(1), 7_000); // by itself, without a new price
    }, 10_000);

    it('reports a lasting error once, and again after the settings change', async () => {
        const bars = [bar(0)];
        const { session, errors } = await start('test.error', bars);
        session.notifyBars();
        session.notifyBars();
        expect(errors).toHaveLength(1);
        session.update({});
        expect(errors).toHaveLength(2);
    });

    it('refuses an unknown id', async () => {
        await expect(new StudyEngine().prepare('nope', 'one')).rejects.toThrow('Unknown indicator');
    });
});
