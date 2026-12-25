import { describe, expect, it, vi } from 'vitest';
import type { InputValue, LineLikeSeries, OHLCV } from '@vela/plugin';
import { DARK_CHART } from '@luxalgo/vela-ui/theme';
import type { Study, StudyOutput } from '../src/indicators/engine';
import { computeOpening, type AverageType, type OpeningDay, type OpeningSettings } from '../src/indicators/opening-range-targets';
import { ALPHA, INK, tint } from '../src/indicators/style';
import { DAY, MINUTE, offsetOf, parseSession } from '../src/indicators/time';

const studies = vi.hoisted(() => new Map<string, Study>());
vi.mock('../src/indicators/engine', async (original) => ({ ...(await original<object>()), registerStudy: (s: Study) => studies.set(s.id, s) }));

const study = studies.get('opening-range-targets')!;
const defaults = Object.fromEntries(study.inputs.map((i) => [i.key, i.defval]));
const run = (bars: OHLCV[], inputs: Record<string, InputValue> = {}, timeframe = '15'): StudyOutput =>
    study.compute({ bars, inputs: { ...defaults, ...inputs }, symbol: 'T', timeframe, series: () => [], source: () => [], theme: DARK_CHART, id: (n) => n });

const MONDAY = Date.parse('2026-03-02T00:00Z');
const STEP = 15 * MINUTE;
type Quote = [close: number, high?: number, low?: number];
/** 15-minute candles from midnight of day `d`. */
const day = (d: number, ...quotes: Quote[]): OHLCV[] =>
    quotes.map(([close, high = close, low = close], i) => ({ time: MONDAY + d * DAY + i * STEP, open: close, high, low, close, volume: i + 1 }));
/** The 30-minute range 100 … 110, middle 105. */
const OPEN: Quote[] = [[105, 110, 100], [105]];
const S: OpeningSettings = { window: { period: '30' }, bias: false, step: 0.5, wicks: false, adaptive: true, average: null };
const calc = (bars: OHLCV[], s: Partial<OpeningSettings> = {}): OpeningDay[] => computeOpening(bars, { ...S, ...s }, STEP).days;
const targets = (list: OpeningDay['up']): number[][] => list.map((t) => [t.n, t.price, t.from, t.to]);

function randomBars(n: number, minutes = 15): OHLCV[] {
    let seed = 3;
    const rnd = (): number => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    let p = 100;
    return Array.from({ length: n }, (_, i) => {
        const open = p;
        const close = (p = Math.max(20, open + (rnd() - 0.5) * 2));
        return { time: MONDAY + i * minutes * MINUTE, open, high: Math.max(open, close) + rnd() / 2, low: Math.min(open, close) - rnd() / 2, close, volume: Math.floor(rnd() * 9) };
    });
}

describe('opening range: window', () => {
    it('measures until the period ends, then sets the levels', () => {
        expect(calc(day(0, ...OPEN))[0]).toMatchObject({ start: 0, end: 1, after: -1, last: 1, high: 110, low: 100 });
        expect(calc(day(0, ...OPEN, [120], [90]))[0]).toMatchObject({ after: 2, last: 3, high: 110, low: 100, mid: 105, direction: 0 });
    });

    it('takes the next boundary of the period when the day starts late', () => {
        const late = [...day(0, ...OPEN, [105]), ...day(1, [1], [105, 110, 100], [120]).slice(1)];
        expect(calc(late)[1]).toMatchObject({ start: 3, end: 3, after: 4 });
    });

    it('runs from the chosen hours in the chosen zone', () => {
        const window = { hours: parseSession('0930-0945'), offset: offsetOf('UTC+5:30') };
        const bars = randomBars(280);
        const days = calc(bars, { window });
        expect(days.map((d) => new Date(bars[d.start]!.time).toISOString().slice(11, 16))).toEqual(['04:00', '04:00', '04:00']);
        expect(days.map((d) => d.end - d.start)).toEqual([0, 0, 0]);
        expect(days[0]!.last).toBe(days[1]!.start - 1);
    });

    it('compares the middle with the day before', () => {
        const days = calc([...day(0, ...OPEN, [105]), ...day(1, [106, 111, 101], [106], [105]), ...day(2, [106, 111, 101], [106], [105]), ...day(3, ...OPEN, [105])]);
        expect(days.map((d) => d.direction)).toEqual([0, 1, 0, -1]);
    });

    it('ignores a flat window but remembers its price as the middle', () => {
        const bars = [...day(0, ...OPEN, [105]), ...day(1, [200], [200], [220], [180]), ...day(2, [106, 111, 101], [106], [105])];
        const days = calc(bars);
        expect(days[1]).toMatchObject({ after: -1, up: [], down: [], signals: [] });
        expect(days[2]!.direction).toBe(-1);
        expect(run(bars).backgrounds).toHaveLength(2);
        const flatLast = run(bars.slice(0, 7), { showPastDays: false });
        expect([flatLast.backgrounds, flatLast.lines, flatLast.labels]).toEqual([[], [], []]);
    });

    it('compares with a flat day, not with the last day that had a range', () => {
        // Middles 105, 200 (flat), 106: below the day before, although above the one with a range.
        const bars = [...day(0, ...OPEN, [105]), ...day(1, [200], [200], [200]), ...day(2, [106, 111, 101], [106], [112], [117])];
        const days = calc(bars);
        expect(days.map((d) => d.direction)).toEqual([0, 0, -1]);
        expect(run(bars).boxes!.map((b) => [b.left, b.bgColor])).toEqual([[bars[8]!.time, tint(INK.down, ALPHA.wash)]]);
        // 112 passes the range's 111; against the day only 117 does, past target 1 at 116.
        expect(days[2]!.signals).toEqual([{ index: 8, up: true }]);
        expect(calc(bars, { bias: true })[2]!.signals).toEqual([{ index: 9, up: true }]);
    });

    it('leaves out a day whose first candle is missing', () => {
        expect(calc(day(0, ...OPEN, [105]).slice(1))).toEqual([]);
        expect(calc([...day(0, ...OPEN, [105]).slice(1), ...day(1, ...OPEN)])).toHaveLength(1);
        expect(calc([])).toEqual([]);
    });
});

describe('opening range: targets', () => {
    it('always has the first, and adds what the furthest close needs', () => {
        const d = calc(day(0, ...OPEN, [105], [106], [117], [111]))[0]!;
        // 117 is 1.4 steps above: two targets, the second from the candle before.
        expect(targets(d.up)).toEqual([[1, 115, 1, 6], [2, 120, 3, 5]]);
        expect(targets(d.down)).toEqual([[1, 95, 1, 2]]);
    });

    it('does not open the next target on an exact touch', () => {
        expect(calc(day(0, ...OPEN, [115]))[0]!.up).toHaveLength(1);
        expect(calc(day(0, ...OPEN, [115.01]))[0]!.up).toHaveLength(2);
        // 0.3 + 3 × 0.1 is not exactly 0.6 in floating point.
        const tiny = day(0, [0.2, 0.3, 0.1], [0.2], [0.6000000000000001]);
        expect(calc(tiny)[0]!.up).toHaveLength(3);
        expect(calc(day(0, ...OPEN, [95]))[0]!.down).toHaveLength(1);
        expect(calc(day(0, ...OPEN, [94]))[0]!.down).toHaveLength(2);
    });

    it('keeps only the targets around the price growing', () => {
        // Four steps and a bit: 5 targets; then back to 1.2 steps: 1 and 2 go on.
        const d = calc(day(0, ...OPEN, [131], [116], [105]))[0]!;
        expect(targets(d.up)).toEqual([[1, 115, 1, 4], [2, 120, 1, 4], [3, 125, 1, 3], [4, 130, 1, 3], [5, 135, 1, 3]]);
        const extended = calc(day(0, ...OPEN, [131], [116], [105]), { adaptive: false })[0]!;
        expect(extended.up.map((t) => t.to)).toEqual([4, 4, 4, 4, 4]);
        expect(extended.down.map((t) => t.to)).toEqual([4]);
    });

    it('reads wicks when asked', () => {
        const bars = day(0, ...OPEN, [105, 121, 89]);
        expect(calc(bars)[0]!.up).toHaveLength(1);
        const d = calc(bars, { wicks: true })[0]!;
        expect([d.up.length, d.down.length]).toEqual([3, 3]);
    });

    it('stays small when the range is one tick', () => {
        const d = calc(day(0, [100, 100.01, 100], [100], [5_000]), { step: 0.01 })[0]!;
        expect(d.up).toHaveLength(200);
    });
});

describe('opening range: signals', () => {
    const signals = (bars: OHLCV[], s: Partial<OpeningSettings> = {}): Array<[number, boolean]> => calc(bars, s).flatMap((d) => d.signals.map((x): [number, boolean] => [x.index, x.up]));

    it('fires on the cross, then only after a close beyond the middle', () => {
        expect(signals(day(0, ...OPEN, [110], [111], [109], [112], [105], [111], [104], [111]))).toEqual([[3, true], [9, true]]);
        expect(signals(day(0, ...OPEN, [100], [99], [101], [98], [106], [99]))).toEqual([[3, false], [7, false]]);
    });

    it('fires on the first candle after the window and never inside it', () => {
        expect(signals(day(0, [105, 110, 100], [109], [111]))).toEqual([[2, true]]);
        expect(signals(day(0, [105, 110, 100], [120, 120], [121]))).toEqual([[2, true]]);
    });

    it('arms both again with the next window', () => {
        expect(signals([...day(0, ...OPEN, [111], [112]), ...day(1, ...OPEN, [111])])).toEqual([[2, true], [6, true]]);
    });

    it('daily bias asks for target 1 against the day', () => {
        const lower: Quote[] = [[100, 105, 95], [100]];
        const bars = [...day(0, ...OPEN, [105]), ...day(1, ...lower, [106], [111], [94])];
        expect(calc(bars)[1]!.direction).toBe(-1);
        expect(signals(bars)).toEqual([[5, true], [7, false]]);
        expect(signals(bars, { bias: true })).toEqual([[6, true], [7, false]]);
    });
});

describe('opening range: moving average', () => {
    const bars = randomBars(300);
    const average = (type: AverageType, length: number): { days: OpeningDay[]; average: number[] } => computeOpening(bars, { ...S, average: { type, length } }, STEP);

    it('is a gap on the first candle and equals the close on the next', () => {
        for (const type of ['SMA', 'EMA', 'RMA', 'WMA'] as const) {
            const { days, average: a } = average(type, 20);
            for (const d of days) {
                expect(a[d.start]).toBeNaN();
                expect(a[d.start + 1]).toBeCloseTo(bars[d.start + 1]!.close, 9);
            }
        }
    });

    it('agrees with a naive calculation', () => {
        for (const type of ['SMA', 'EMA', 'RMA', 'WMA', 'VWMA'] as const) {
            for (const length of [1, 7, 500]) {
                const { days, average: a } = average(type, length);
                for (const d of days) {
                    let value = NaN;
                    for (let i = d.start + 1; i <= d.last; i++) {
                        const len = Math.min(i - d.start, length);
                        const part = bars.slice(i - len + 1, i + 1);
                        if (type === 'EMA' || type === 'RMA') {
                            const k = type === 'EMA' ? 2 / (len + 1) : 1 / len;
                            value = k === 1 ? bars[i]!.close : k * bars[i]!.close + (1 - k) * value;
                        } else {
                            const w = part.map((b, j) => (type === 'SMA' ? 1 : type === 'WMA' ? j + 1 : b.volume!));
                            const total = w.reduce((x, y) => x + y);
                            value = total ? part.reduce((x, b, j) => x + b.close * w[j]!, 0) / total : NaN;
                        }
                        if (Number.isNaN(value)) expect(a[i]).toBeNaN();
                        else expect(a[i]).toBeCloseTo(value, 8);
                    }
                }
            }
        }
    });
});

describe('opening range: drawing', () => {
    const two = [...day(0, ...OPEN, [111], [117]), ...day(1, [116, 121, 111], [116], [122], [123])];

    it('draws levels, fill and names of the newest day', () => {
        const o = run(two);
        const levels = o.lines!.filter((l) => /^(high|mid|low)/.test(l.id));
        expect(levels.map((l) => [l.y1, l.style])).toEqual([[110, 'solid'], [105, 'dashed'], [100, 'solid'], [121, 'solid'], [116, 'dashed'], [111, 'solid']]);
        expect(levels[0]).toMatchObject({ x1: two[2]!.time, x2: two[3]!.time, color: INK.neutral });
        expect(o.boxes).toHaveLength(1);
        expect(o.boxes![0]).toMatchObject({ left: two[6]!.time, right: two[7]!.time, top: 121, bottom: 111, bgColor: tint(INK.up, ALPHA.wash) });
        expect(o.labels!.filter((l) => l.noFill).map((l) => [l.text, l.y, l.tooltip])).toEqual([['ORH', 121, '121'], ['ORL', 111, '111'], ['1', 126, '126'], ['1', 106, '106']]);
        expect(o.backgrounds!.map((b) => [b.from, b.to])).toEqual([[two[0]!.time, two[2]!.time], [two[4]!.time, two[6]!.time]]);
        expect(run([...day(0, ...OPEN, [105]), ...day(1, [90, 95, 85], [90], [91])]).boxes![0]!.bgColor).toBe(tint(INK.down, ALPHA.wash));
    });

    it('puts signals on the far side of the range', () => {
        const marks = run([...day(0, ...OPEN, [111], [99])]).labels!.filter((l) => !l.noFill);
        expect(marks.map((l) => [l.style, l.y, l.color])).toEqual([['triangleup', 100, INK.up], ['triangledown', 110, INK.down]]);
    });

    it('lets a growing target reach one candle ahead', () => {
        const o = run(day(0, ...OPEN, [111]));
        expect(o.lines!.find((l) => l.id.startsWith('up1'))!.x2).toBe(MONDAY + 3 * STEP);
    });

    it('shows only the newest day when asked, but still announces every signal', () => {
        const o = run(two, { showPastDays: false, showAverage: true });
        expect(o.lines!.every((l) => l.x1 >= two[4]!.time)).toBe(true);
        expect(o.backgrounds).toHaveLength(1);
        // The setting is about the drawings: the average stays for all days.
        expect((o.series![0] as LineLikeSeries).points.map((p) => p.value === null)).toEqual([true, false, false, false, true, false, false, false]);
        expect(o.series).toEqual(run(two, { showAverage: true }).series);
        expect(o.signals).toHaveLength(2);
        expect(o.signals![0]).toMatchObject({ id: 'up', time: two[2]!.time, atClose: true, message: 'Breakout above the opening range at 111' });
        expect(run(two, { showSignals: false }).labels!.some((l) => !l.noFill)).toBe(false);
    });

    it('takes the chart\'s own timeframe as range period', () => {
        expect(run(two, { rangePeriod: '' }).backgrounds![0]!.to).toBe(two[1]!.time);
    });

    it('never changes a past day, whatever comes later', () => {
        const bars = randomBars(400);
        for (const s of [{}, { adaptive: false, wicks: true, bias: true }]) {
            const all = calc(bars, s);
            for (let n = 1; n < bars.length; n += 7) {
                const then = calc(bars.slice(0, n), s);
                expect(all.slice(0, then.length - 1)).toEqual(then.slice(0, -1));
                const running = then.at(-1)!;
                expect(all[then.length - 1]!.signals.filter((x) => x.index < n)).toEqual(running.signals);
            }
        }
    });

    it('every setting has an effect', () => {
        const bars = randomBars(400);
        const own = { ownHours: true };
        const avg = { showAverage: true };
        const cases: Record<string, [InputValue, Record<string, InputValue>?]> = {
            showPastDays: [false], rangePeriod: ['60'], ownHours: [true], hours: ['1000-1100', own], timeZone: ['UTC+5:45', own], showSignals: [false], bias: ['Daily bias'],
            signalSize: ['Large'], upSignalColor: [INK.primary], downSignalColor: [INK.primary], showTargets: [false], targetStep: [100], targetSource: ['High/Low'], targetDisplay: ['Extended'],
            targetStyle: ['Dotted'], textSize: ['Large'], showAverage: [true], averageLength: [5, avg], averageType: ['WMA', avg], averageColor: [INK.primary, avg],
            bullTargetColor: [INK.primary], bearTargetColor: [INK.primary], bullFillColor: [INK.primary], bearFillColor: [INK.primary], rangeColor: [INK.primary], highlightColor: [INK.primary],
        };
        expect(Object.keys(cases).sort()).toEqual(Object.keys(defaults).sort());
        for (const [key, [value, base]] of Object.entries(cases)) expect(JSON.stringify(run(bars, { ...base, [key]: value })), key).not.toBe(JSON.stringify(run(bars, base)));
        const zones = study.inputs.find((i) => i.key === 'timeZone')!.options!;
        expect(zones).toHaveLength(27);
        for (const timeZone of zones) expect(run(bars, { ownHours: true, timeZone }).lines!.length, timeZone).toBeGreaterThan(0);
    });

    it('holds only finite numbers and unique ids, also with few candles', () => {
        for (const n of [0, 1, 2, 3, 400]) {
            const o = run(randomBars(n), { showAverage: true, averageType: 'VWMA' });
            for (const l of o.lines!) expect(Number.isFinite(l.x1 + l.x2 + l.y1 + l.y2)).toBe(true);
            for (const l of o.labels!) expect(Number.isFinite(l.x + l.y) && !/NaN/.test(`${l.text}${l.tooltip}`)).toBe(true);
            const ids = [...o.lines!, ...o.labels!, ...o.boxes!, ...o.backgrounds!].map((x) => x.id);
            expect(new Set(ids).size).toBe(ids.length);
        }
    });

    it('refuses what cannot work', () => {
        expect(() => run(two, {}, 'D')).toThrow('Choose a timeframe below one day');
        expect(() => run(two, { rangePeriod: 'D' })).toThrow('Choose a range period below one day.');
        expect(() => run(two, { rangePeriod: 'D', ownHours: true })).not.toThrow();
        expect(['60', '1'].map((tf) => study.history!(defaults, tf))).toEqual([1_500, 4_320]);
    });

    it('timing', () => {
        for (const n of [5_000, 20_000]) {
            const many = randomBars(n, 1);
            const s = { showAverage: true };
            run(many, s, '1');
            const t = performance.now();
            for (let k = 0; k < 5; k++) run(many, s, '1');
            console.log(`opening-range-targets ${n}: ${((performance.now() - t) / 5).toFixed(1)} ms`);
        }
    });
});
