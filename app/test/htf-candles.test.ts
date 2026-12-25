import { describe, expect, it } from 'vitest';
import type { IndicatorModel, InputValue, OHLCV } from '@vela/plugin';
import { DARK_CHART } from '@luxalgo/vela-ui/theme';
import { StudyEngine, reportFetchFailure, type Study, type StudyOutput } from '../src/indicators/engine';
import { htfCandles, periodsLoaded } from '../src/indicators/htf-candles';
import { ALPHA, INK, tint } from '../src/indicators/style';

const M = 60_000;
const study = ((await new StudyEngine().prepare('htf-candles', 'x')).token as { study: Study }).study;
const defaults = Object.fromEntries(study.inputs.map((i) => [i.key, i.defval]));
const bar = (minute: number, open: number, high: number, low: number, close: number): OHLCV => ({ time: minute * M, open, high, low, close, volume: 1 });
const draw = (bars: OHLCV[], inputs: Record<string, InputValue> = {}, timeframe = '1', published: OHLCV[] = []): StudyOutput =>
    study.compute({ bars, inputs: { ...defaults, timeframe: '3', ...inputs }, symbol: 'X', timeframe, series: () => published, source: () => [], theme: DARK_CHART, id: (n) => n });

function randomBars(count: number, step = M, start = 0): OHLCV[] {
    let seed = 5;
    const next = (): number => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
    let price = 100;
    return Array.from({ length: count }, (_, i) => {
        const open = price;
        price = Math.max(20, price + Math.round((next() - 0.5) * 8));
        return { time: start + i * step, open, high: Math.max(open, price) + Math.round(next() * 3), low: Math.min(open, price) - Math.round(next() * 3), close: price, volume: 1 };
    });
}

// One finished period of three minutes and a forming one of two.
const five = [bar(0, 10, 14, 9, 12), bar(1, 12, 14, 8, 8), bar(2, 8, 13, 8, 13), bar(3, 13, 20, 13, 13), bar(4, 13, 14, 11, 12)];

describe('higher timeframe candles', () => {
    it('adds up the chart candles, the latest of equal extremes, a flat candle counts for neither side', () => {
        expect(htfCandles(five, '1', '3', 4)).toEqual([
            { time: 0, open: 10, high: 14, low: 8, close: 13, highTime: M, lowTime: 2 * M, count: 3, up: 2, down: 1 },
            { time: 3 * M, open: 13, high: 20, low: 11, close: 12, highTime: 3 * M, lowTime: 4 * M, count: 2, up: 0, down: 1 },
        ]);
    });

    it('keeps the last ones, the forming one included', () => {
        expect(htfCandles(five, '1', '3', 1).map((c) => c.time)).toEqual([3 * M]);
    });

    it('leaves out a period whose first candle is not loaded', () => {
        expect(htfCandles(five.slice(1), '1', '3', 4).map((c) => c.time)).toEqual([3 * M]);
        expect(htfCandles(five.slice(3), '1', '3', 4)).toHaveLength(1);
        // A week does not start with the month; the first week that opens in it is the month's first candle.
        const weeks = (first: string): OHLCV[] => [bar(Date.parse(first) / M, 1, 2, 0, 1)];
        expect(htfCandles(weeks('2026-03-02'), 'W', 'M', 4)).toHaveLength(1);
        expect(htfCandles(weeks('2026-03-09'), 'W', 'M', 4)).toHaveLength(0);
    });

    it('starts a period at its first candle after a gap', () => {
        const gap = [five[0]!, five[4]!, bar(7, 1, 2, 0, 1)];
        expect(htfCandles(gap, '1', '3', 4).map((c) => [c.time / M, c.count])).toEqual([[0, 1], [4, 1], [7, 1]]);
    });

    it('takes every candle for itself on a timeframe not above the chart', () => {
        for (const tf of ['1', '3', 'D']) expect(htfCandles(randomBars(6, 86_400_000), 'D', tf, 50)).toHaveLength(6);
        expect(draw(five, { timeframe: '', showSentiment: false }).boxes).toHaveLength(4);
    });

    it('matches a naive calculation', () => {
        const bars = randomBars(1_000);
        const got = htfCandles(bars, '1', '15', 50);
        const want = [...new Set(bars.map((b) => Math.floor(b.time / (15 * M))))].slice(-50).map((k) => {
            const own = bars.filter((b) => Math.floor(b.time / (15 * M)) === k);
            const high = Math.max(...own.map((b) => b.high));
            const low = Math.min(...own.map((b) => b.low));
            return {
                time: own[0]!.time, open: own[0]!.open, high, low, close: own.at(-1)!.close,
                highTime: own.filter((b) => b.high === high).at(-1)!.time, lowTime: own.filter((b) => b.low === low).at(-1)!.time,
                count: own.length, up: own.filter((b) => b.close > b.open).length, down: own.filter((b) => b.close < b.open).length,
            };
        });
        expect(got).toEqual(want);
    });
});

describe('higher timeframe candles: what is requested', () => {
    // Three-minute periods of the exchange; '3' is one of its timeframes. All candles up to minute 29.
    const all = randomBars(30);
    const threes = htfCandles(all, '1', '3', 50).map(({ time, open, high, low, close }) => ({ time, open, high, low, close }));
    const settle = () => new Promise((r) => setTimeout(r, 0));
    type Asked = { tf: string; range: { to?: number; limit?: number } };

    async function start(symbol: string, bars: OHLCV[], count: number, serve: (a: Asked) => OHLCV[] | null) {
        const engine = new StudyEngine();
        const asked: Asked[] = [];
        const models: IndicatorModel[] = [];
        const errors: string[] = [];
        const session = engine.execute(
            {
                prepared: await engine.prepare('htf-candles', 'h'), market: { symbol, timeframe: '1' }, bars, getBars: () => bars, mode: 'static', inputs: { timeframe: '3', count },
                fetchSeries: async (_s: string, tf: string, range: object) => {
                    asked.push({ tf, range });
                    const found = serve(asked.at(-1)!);
                    if (!found) reportFetchFailure(symbol);
                    return found ?? [];
                },
            },
            { onModel: (m) => models.push(m), onError: (e) => errors.push(e.message) },
        );
        await settle();
        const bodies = () => models.at(-1)!.boxes!.filter((b) => b.id.startsWith('h:body')).map((b) => [b.top, b.bottom]);
        const want = (n: number, list = threes) => list.slice(-n).map((c) => [Math.max(c.open, c.close), Math.min(c.open, c.close)]);
        return { session, asked, models, errors, bodies, want };
    }
    const older = ({ range }: Asked): OHLCV[] => all.filter((b) => b.time <= range.to!).slice(-range.limit!);
    const serve = (a: Asked): OHLCV[] => (a.tf === '1' ? older(a) : threes.slice(-a.range.limit!));

    it('knows when the shown periods are loaded, gaps included', () => {
        expect([12, 11, 9].map((n) => periodsLoaded(all.slice(-n), '1', '3', 4))).toEqual([true, false, false]);
        expect([periodsLoaded([], '1', '3', 1), periodsLoaded(all.slice(-3), '1', '1', 3), periodsLoaded(all.slice(-3), '1', '', 1)]).toEqual([false, true, false]);
        const gaps = randomBars(2_000).filter((_, i) => i % 7 !== 0 && (i < 300 || i > 420));
        for (let cut = 0; cut < 60; cut++)
            for (const count of [1, 5, 50, 640]) expect(periodsLoaded(gaps.slice(cut), '1', '3', count)).toBe(htfCandles(gaps.slice(cut), '1', '3', count).length === count);
    });

    it('makes no request with everything loaded, so a failing exchange does not matter', async () => {
        // 11 candles for 4 periods, the last of them forming: fewer than four full periods.
        const { session, asked, errors, bodies, want } = await start('ALL', all.slice(-12, -1), 4, () => null);
        session.notifyBars();
        expect([asked, errors]).toEqual([[], []]);
        expect(bodies()).toEqual(want(4, htfCandles(all.slice(0, -1), '1', '3', 50)));
        session.stop();
    });

    it('asks for older candles first, and for the higher timeframe only if they do not reach', async () => {
        const first = await start('OLDER', all.slice(-10), 4, serve);
        expect(first.asked).toEqual([{ tf: '1', range: { to: 20 * M - 1, limit: 2 } }]);
        expect(first.bodies()).toEqual(first.want(4));
        first.session.notifyBars();
        expect(first.asked).toHaveLength(1);
        first.session.stop();

        const short = await start('SHORT', all.slice(-10), 4, (a) => (a.tf === '1' ? [] : serve(a)));
        expect(short.asked).toEqual([{ tf: '1', range: { to: 20 * M - 1, limit: 2 } }, { tf: '3', range: { limit: 4 } }]);
        expect(short.bodies()).toEqual(short.want(4));
        short.session.notifyBars();
        await settle();
        expect(short.asked).toHaveLength(2); // once per chart candle
        short.session.stop();
    });

    it('says so when a request it needs fails', async () => {
        const { session, asked, errors, models } = await start('FAILING', all.slice(-10), 4, () => null);
        expect([asked.length, errors.length, models.length]).toEqual([1, 1, 0]);
        session.stop();
    });

    it('follows the change from covered to uncovered and back', async () => {
        const bars = all.slice(-15, -3);
        let works = true;
        const s = await start('CHANGE', bars, 4, (a) => (!works ? null : a.tf === '1' ? [] : threes.filter((c) => c.time <= bars.at(-1)!.time).slice(-a.range.limit!)));
        expect(s.asked).toEqual([]);
        s.session.update({ count: 6 }); // more periods than are loaded
        await settle();
        expect(s.asked.map((a) => a.tf)).toEqual(['1', '3']);
        expect(s.bodies()).toHaveLength(6);
        s.session.update({ count: 4 });
        expect([s.asked.length, s.bodies().length]).toEqual([2, 4]);

        works = false;
        s.session.update({ count: 6 });
        await settle();
        expect(s.errors).toHaveLength(1);
        bars.unshift(...all.slice(3, 15)); // the chart's own older history arrives while the exchange still fails
        const before = s.asked.length;
        s.session.notifyBars('complete');
        expect(s.bodies()).toEqual(s.want(6, htfCandles(all.slice(0, -3), '1', '3', 50)));
        bars.push(...all.slice(-3)); // a new period
        s.session.notifyBars();
        await settle();
        expect(s.bodies()).toEqual(s.want(6));
        expect([s.asked.length, s.errors.length]).toEqual([before, 1]);
        s.session.stop();
    });

    it('draws at once when a chart it was waiting for becomes complete, and ignores the late answer', async () => {
        const bars = all.slice(-10);
        const s = await start('LATE', bars, 4, serve);
        const engine = new StudyEngine();
        let answer: (b: OHLCV[]) => void = () => {};
        const models: IndicatorModel[] = [];
        const session = engine.execute(
            { prepared: await engine.prepare('htf-candles', 'w'), market: { symbol: 'WAIT', timeframe: '1' }, bars, getBars: () => bars, mode: 'static', inputs: { timeframe: '3', count: 4 }, fetchSeries: () => new Promise<OHLCV[]>((r) => (answer = r)) },
            { onModel: (m) => models.push(m) },
        );
        await settle();
        expect(models).toHaveLength(0);
        bars.unshift(...all.slice(0, 20));
        session.notifyBars('complete');
        expect(models).toHaveLength(1);
        answer([]);
        await settle();
        expect(models).toHaveLength(1);
        session.stop();
        s.session.stop();
    });
});

describe('higher timeframe candles: drawings', () => {
    const out = draw(five, { candleWidth: 5, gap: 1 });
    const find = <T extends { id: string }>(list: T[] | undefined, id: string): T => list!.find((x) => x.id === id)!;

    it('places them two candles after the last one', () => {
        const span = (id: string) => [find(out.boxes, id).left / M, find(out.boxes, id).right / M];
        expect([span('body-0'), span(`body-${3 * M}`)]).toEqual([[6, 11], [12, 17]]);
        const body = find(out.boxes, 'body-0');
        expect([body.top, body.bottom, body.bgColor, body.borderColor]).toEqual([13, 10, tint(INK.up, ALPHA.zone), tint(INK.up, ALPHA.border)]);
        expect(find(out.boxes, `body-${3 * M}`).bgColor).toBe(tint(INK.down, ALPHA.zone));
    });

    it('fills the halves with the share of rising and falling candles', () => {
        const up = find(out.boxes, 'up-0');
        const down = find(out.boxes, 'down-0');
        expect([up.left / M, up.right / M, up.bottom, up.top, up.borderColor]).toEqual([6, 9, 10, 12, undefined]);
        expect([down.left / M, down.right / M, down.bottom, down.top, down.bgColor]).toEqual([9, 11, 10, 11, tint(INK.down, ALPHA.row)]);
        expect(out.boxes!.some((b) => b.id === `up-${3 * M}`)).toBe(false);
    });

    it('connects the extremes with the candles that made them, the outermost solid', () => {
        const l = (id: string) => [find(out.lines, id).x1 / M, find(out.lines, id).x2 / M, find(out.lines, id).y1, find(out.lines, id).y2, find(out.lines, id).style];
        expect(l('high-0')).toEqual([1, 8.5, 14, 14, 'dotted']);
        expect(l('low-0')).toEqual([2, 8.5, 8, 8, 'solid']);
        expect(l(`high-${3 * M}`)).toEqual([3, 14.5, 20, 20, 'solid']);
        expect(l(`low-${3 * M}`)).toEqual([4, 14.5, 11, 11, 'dotted']);
        expect(l('upper-wick-0')).toEqual([8.5, 8.5, 14, 13, 'solid']);
        expect(l('lower-wick-0')).toEqual([8.5, 8.5, 8, 10, 'solid']);
    });

    it('draws every candle at the extreme solid', () => {
        const tied = [bar(0, 5, 20, 1, 6), bar(3, 5, 18, 2, 6), bar(6, 5, 20, 1, 6)];
        const solid = draw(tied).lines!.filter((l) => l.style === 'solid' && !l.id.includes('wick')).map((l) => l.id);
        expect(solid).toEqual(['high-0', 'low-0', `high-${6 * M}`, `low-${6 * M}`]);
    });

    it('takes a period that is not fully loaded from the exchange, and leaves out what it cannot know', () => {
        // The exchange: a period without any loaded candle, one with its last two, a complete one.
        const published = [bar(0, 1, 9, 1, 8), bar(3, 8, 30, 7, 12), bar(6, 100, 100, 100, 100)];
        const loaded = [bar(4, 9, 25, 7, 10), bar(5, 10, 11, 9, 12), bar(6, 12, 14, 11, 13), bar(7, 13, 15, 12, 12)];
        const got = htfCandles(loaded, '1', '3', 4, published);
        expect(got).toEqual([
            { time: 0, open: 1, high: 9, low: 1, close: 8, highTime: null, lowTime: null, count: 0, up: 0, down: 0 },
            { time: 3 * M, open: 8, high: 30, low: 7, close: 12, highTime: null, lowTime: 4 * M, count: 0, up: 0, down: 0 },
            { time: 6 * M, open: 12, high: 15, low: 11, close: 12, highTime: 7 * M, lowTime: 6 * M, count: 2, up: 1, down: 1 },
        ]);
        expect(htfCandles(loaded, '1', '3', 2, published).map((c) => c.time)).toEqual([3 * M, 6 * M]);
        const out2 = draw(loaded, {}, '1', published);
        expect(out2.boxes!.filter((b) => b.id.startsWith('body'))).toHaveLength(3);
        expect(out2.boxes!.some((b) => b.id === 'up-0' || b.id === `up-${3 * M}`)).toBe(false);
        expect(out2.lines!.filter((l) => l.style === 'dotted' || !l.id.includes('wick')).map((l) => l.id)).toEqual([`low-${3 * M}`, `high-${6 * M}`, `low-${6 * M}`]);
        // Only the forming period, itself cut off.
        expect(htfCandles(loaded.slice(0, 1), '1', '3', 4, published.slice(0, 2))).toMatchObject([{ open: 1 }, { open: 8, high: 30, close: 12 }]);
    });

    it('has the right prices beyond the 20,000 candles that are read', () => {
        const all = randomBars(60_000);
        const days = htfCandles(all, '1', 'D', 50);
        const published = days.map(({ time, open, high, low, close }) => ({ time, open, high, low, close }));
        const got = htfCandles(all.slice(-20_000), '1', 'D', 50, published);
        expect(got.map(({ time, open, high, low, close }) => ({ time, open, high, low, close }))).toEqual(published);
        const first = all.at(-20_000)!.time;
        got.forEach((c, i) => {
            for (const side of ['highTime', 'lowTime'] as const) expect(c[side]).toBe(days[i]![side]! >= first ? days[i]![side] : null);
        });
        expect(got.filter((c) => c.highTime === null).length).toBeGreaterThan(20);
    });

    it('asks the exchange only for what it publishes above the chart', () => {
        const ask = (timeframe: string, chart = '1') => study.timeframes!({ ...defaults, timeframe }, chart);
        expect(ask('D')).toEqual([{ timeframe: 'D', count: 4 }]);
        expect([ask('45'), ask('180'), ask(''), ask('D', 'D'), ask('60', 'D')]).toEqual([[], [], [], [], []]);
    });

    it('every setting has an effect', () => {
        const look = (i: Record<string, InputValue>): string => JSON.stringify(draw(randomBars(100), i));
        const changes: Array<[string, InputValue]> = [
            ['timeframe', '5'], ['candleWidth', 1], ['gap', 0], ['count', 2], ['showSentiment', false], ['upColor', INK.primary], ['downColor', INK.primary],
            ['upSentimentColor', INK.primary], ['downSentimentColor', INK.primary], ['wickColor', INK.primary], ['connectionColor', INK.primary], ['extremeColor', INK.primary],
        ];
        for (const [key, value] of changes) expect(look({ [key]: value }) !== look({}), key).toBe(true);
        expect(changes.map((c) => c[0])).toEqual(study.inputs.map((i) => i.key));
        expect(study.inputs[0]!.tooltip).toContain("calculated from the chart's candles");
    });

    it('asks for the candles it shows, and says when a period is too long', () => {
        expect(study.history!(defaults, '60')).toBe(96);
        expect(study.history!({ ...defaults, timeframe: 'M' }, '1')).toBe(20_000);
        expect(study.history!({ ...defaults, timeframe: '60' }, 'D')).toBe(4);
        expect(study.history!({ ...defaults, timeframe: '' }, 'D')).toBe(4);
        expect(() => draw(randomBars(10, M, Date.parse('2026-03-20')), { timeframe: 'M' })).toThrow('lower timeframe');
        expect(() => htfCandles(five, '10S', 'D', 4)).toThrow('timeframe');
    });

    it('copes with no candles and one', () => {
        expect(draw([])).toEqual({});
        expect(draw([five[0]!]).boxes![0]).toMatchObject({ left: 2 * M, right: 8 * M });
    });

    it('is fast', () => {
        for (const count of [5_000, 20_000]) {
            const bars = randomBars(count);
            const times = Array.from({ length: 15 }, () => {
                const t = performance.now();
                draw(bars, { timeframe: '60', count: 50 });
                return performance.now() - t;
            }).sort((a, b) => a - b);
            console.log(`htf-candles ${count}: ${times[7]!.toFixed(1)} ms`);
        }
    });
});
