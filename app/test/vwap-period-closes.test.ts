import { describe, expect, it } from 'vitest';
import type { InputValue, LineLikeSeries, OHLCV } from '@vela/plugin';
import { sourceValues } from '@vela/core/native-indicators/classics/math';
import { contrastRatio } from '@luxalgo/vela-ui/color';
import { DARK_CHART, LIGHT_CHART } from '@luxalgo/vela-ui/theme';
import { StudyEngine, type Study, type StudyOutput } from '../src/indicators/engine';
import { INK, PERIOD_INK, WIDTH, tint } from '../src/indicators/style';
import { periodCloses } from '../src/indicators/vwap-period-closes';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-03-02'); // a Monday
const study = ((await new StudyEngine().prepare('vwap-period-closes', 'x')).token as { study: Study }).study;
const defaults = Object.fromEntries(study.inputs.map((i) => [i.key, i.defval]));
const flat = (time: number, price: number, volume?: number): OHLCV => ({ time, open: price, high: price, low: price, close: price, ...(volume === undefined ? {} : { volume }) });
const closes = (bars: OHLCV[]): number[] => bars.map((b) => b.close);
const draw = (bars: OHLCV[], inputs: Record<string, InputValue> = {}, timeframe = '60'): StudyOutput =>
    study.compute({ bars, inputs: { ...defaults, ...inputs }, symbol: 'X', timeframe, series: () => [], source: (n) => sourceValues(bars, n), theme: DARK_CHART, id: (n) => n });

function randomBars(count: number, step = HOUR, start = T0): OHLCV[] {
    let seed = 9;
    const next = (): number => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
    let price = 100;
    return Array.from({ length: count }, (_, i) => {
        const open = price;
        price = Math.max(20, price + (next() - 0.5) * 4);
        return { time: start + i * step, open, high: Math.max(open, price) + next(), low: Math.min(open, price) - next(), close: price, volume: Math.round(next() * 50) };
    });
}

// Twelve-hour candles over three days; the third day is running.
const half = [flat(T0, 10, 1), flat(T0 + 12 * HOUR, 20, 3), flat(T0 + 24 * HOUR, 30, 1), flat(T0 + 36 * HOUR, 50, 1), flat(T0 + 48 * HOUR, 99, 1)];

describe('vwap period closes', () => {
    it('ends at the volume-weighted mean of the finished periods only', () => {
        const r = periodCloses(half, closes(half), '720', 'D', 5);
        expect(r.closes).toEqual([{ start: T0, first: 0, last: 1, vwap: 17.5 }, { start: T0 + DAY, first: 2, last: 3, vwap: 40 }]);
        expect(r.path).toEqual([10, 17.5, 30, 40, NaN]);
    });

    it('keeps the most recent ones, and their paths', () => {
        const r = periodCloses(half, closes(half), '720', 'D', 1);
        expect(r.closes.map((c) => c.vwap)).toEqual([40]);
        expect(r.path).toEqual([NaN, NaN, 30, 40, NaN]);
        expect(periodCloses(half, closes(half), '720', 'D', 0)).toEqual({ closes: [], path: [NaN, NaN, NaN, NaN, NaN] });
    });

    it('leaves out a period whose start is not loaded', () => {
        const cut = half.slice(1);
        expect(periodCloses(cut, closes(cut), '720', 'D', 5).closes.map((c) => c.start)).toEqual([T0 + DAY]);
        const weekly = (first: string): OHLCV[] => Array.from({ length: 6 }, (_, i) => flat(Date.parse(first) + i * 7 * DAY, 1, 1));
        expect(periodCloses(weekly('2026-03-02'), [1, 1, 1, 1, 1, 1], 'W', 'M', 5).closes).toHaveLength(1);
        expect(periodCloses(weekly('2026-03-09'), [1, 1, 1, 1, 1, 1], 'W', 'M', 5).closes).toHaveLength(0);
    });

    it('gives a three-day candle to the week it opens in', () => {
        // Opening on Mon 2, Thu 5, Sun 8, Wed 11, Sat 14 and Tue 17 March.
        const bars = [10, 20, 30, 50, 70, 99].map((price, i) => flat(T0 + i * 3 * DAY, price, 1));
        const r = periodCloses(bars, closes(bars), '3D', 'W', 5).closes;
        expect(r.map((c) => [c.start, c.first, c.last, c.vwap])).toEqual([[T0, 0, 2, 20], [T0 + 7 * DAY, 3, 4, 60]]);
        expect(draw(bars, { monthLevel: false }, '3D').lines!.map((l) => l.y1)).toEqual([20, 60]);
        // Not loaded from the first candle of the week on.
        expect(periodCloses(bars.slice(1), closes(bars.slice(1)), '3D', 'W', 5).closes.map((c) => c.vwap)).toEqual([60]);
    });

    it('waits for the first volume, and has no value without volume or source', () => {
        const bars = half.map((b, i) => (i === 2 ? { ...b, volume: 0 } : b));
        expect(periodCloses(bars, closes(bars), '720', 'D', 5).path).toEqual([10, 17.5, NaN, 50, NaN]);
        const source = [NaN, 20, 30, 50, 99];
        const out = periodCloses(half, source, '720', 'D', 5);
        expect(out.closes.map((c) => c.vwap)).toEqual([NaN, 40]);
    });

    it('matches a naive calculation for every period', () => {
        const bars = randomBars(500, 12 * HOUR, Date.parse('2025-01-01'));
        const src = sourceValues(bars, 'HLC3');
        const day = (t: number): Date => new Date(t);
        const keys: Record<string, (t: number) => string> = {
            D: (t) => day(t).toISOString().slice(0, 10),
            W: (t) => String(Math.floor((t / DAY - 4) / 7)),
            M: (t) => day(t).toISOString().slice(0, 7),
            '3M': (t) => `${day(t).getUTCFullYear()} ${Math.floor(day(t).getUTCMonth() / 3)}`,
            '12M': (t) => String(day(t).getUTCFullYear()),
        };
        for (const [tf, key] of Object.entries(keys)) {
            const want = [...new Set(bars.map((b) => key(b.time)))].slice(tf === 'W' ? 1 : 0, -1).map((k) => {
                const own = bars.map((_, i) => i).filter((i) => key(bars[i]!.time) === k);
                return own.reduce((a, i) => a + src[i]! * bars[i]!.volume!, 0) / own.reduce((a, i) => a + bars[i]!.volume!, 0);
            });
            const got = periodCloses(bars, src, '720', tf, 1_000).closes.map((c) => c.vwap);
            expect(got.length, tf).toBe(want.length);
            got.forEach((v, i) => expect(v).toBeCloseTo(want[i]!, 8));
        }
    });

    it('a finished level does not change with later candles', () => {
        const bars = randomBars(300);
        const src = closes(bars);
        const full = periodCloses(bars, src, '60', 'D', 100).closes;
        for (const cut of [49, 120, 250]) expect(periodCloses(bars.slice(0, cut), src, '60', 'D', 100).closes).toEqual(full.filter((c) => c.last < cut - 1));
    });
});

describe('vwap period closes: drawings', () => {
    it('draws the level from the last candle of the period past the last candle of the chart', () => {
        const out = draw(half, { dayCloses: 2, dayOffset: 3, weekLevel: false, monthLevel: false }, '720');
        const end = T0 + 48 * HOUR + 3 * 12 * HOUR;
        expect(out.lines!.map((l) => [l.x1, l.x2, l.y1, l.y2, l.width, l.color])).toEqual([
            [T0 + 12 * HOUR, end, 17.5, 17.5, WIDTH.main, PERIOD_INK.day],
            [T0 + 36 * HOUR, end, 40, 40, WIDTH.main, PERIOD_INK.day],
        ]);
        expect(out.labels!.map((l) => [l.x, l.y, l.text, l.tooltip, l.style])).toEqual([
            [end, 17.5, 'Mar-02-2026 · DAILY(2) · 17.5', '17.5', 'label_left'],
            [end, 40, 'Mar-03-2026 · DAILY(1) · 40', '40', 'label_left'],
        ]);
    });

    it('draws the paths with a gap between two periods', () => {
        const [path] = draw(half, { dayCloses: 2, weekLevel: false, monthLevel: false }, '720').series as LineLikeSeries[];
        expect(path!.points.map((p) => p.value)).toEqual([10, 17.5, 30, 40, null]);
        expect(path!.points.map((p) => p.color)).toEqual([tint(PERIOD_INK.day, 0), undefined, tint(PERIOD_INK.day, 0), undefined, undefined]);
        expect(path!.style.width).toBe(WIDTH.thin);
        expect(draw(half, { dayLevel: false, weekLevel: false, monthLevel: false }, '720').series).toEqual([]);
        expect(draw(half, { dayPath: false, weekLevel: false, monthLevel: false }, '720')).toMatchObject({ series: [], lines: [{ y1: 40 }] });
    });

    it('uses a period only where the chart allows it', () => {
        const all = { quarterLevel: true, quarterPath: true, yearLevel: true, yearPath: true };
        const names = (tf: string, inputs = all) => (draw(randomBars(20), inputs, tf).series as LineLikeSeries[]).map((s) => s.title.split(' ')[0]);
        expect(names('720')).toEqual(['Day', 'Week', 'Month', 'Quarter', 'Year']);
        expect(names('D')).toEqual(['Week', 'Month', 'Quarter', 'Year']);
        expect(names('2D')).toEqual(['Week', 'Month', 'Quarter', 'Year']);
        expect(names('3D')).toEqual(['Week', 'Month', 'Quarter', 'Year']);
        expect(names('4320')).toEqual(['Week', 'Month', 'Quarter', 'Year']);
        expect(names('W')).toEqual(['Month', 'Quarter', 'Year']);
        expect(names('M')).toEqual(['Quarter', 'Year']);
        expect(names('2W')).toEqual(['Month', 'Quarter', 'Year']);
        expect(names('3M')).toEqual(['Year']);
        expect(() => draw(half, all, '12M')).toThrow('lower chart timeframe');
        expect(() => draw(half, {}, 'M')).toThrow('longer one');
        expect(() => draw(half, {}, '10S')).toThrow('timeframe');
    });

    it('says when there is no volume', () => {
        const out = draw(half.map(({ volume: _, ...b }) => b));
        expect(out.tables![0]).toMatchObject({ position: 'bottom_right', rows: 1, columns: 1 });
        expect(out.tables![0]!.cells[0]![0]!.text).toBe('This instrument has no volume data.');
        expect(out.lines).toBeUndefined();
    });

    it('paints day and night with readable inks, far past the last candle', () => {
        for (const [colorSet, theme] of [['Day', LIGHT_CHART], ['Night', DARK_CHART]] as const) {
            const out = draw(half, { colorSet, dayColor: INK.up, dayOffset: 4, weekOffset: 9, monthOffset: 2 }, '720');
            expect(out.backgrounds).toEqual([{ id: 'surface', paneId: '', from: T0, to: T0 + (48 + 50_000 * 12) * HOUR, color: theme.background }]);
            expect(out.surface).toBe(theme.background);
            expect(draw(half.map(({ volume: _, ...b }) => b), { colorSet }, '720')).toMatchObject({ surface: theme.background, backgrounds: [{ color: theme.background }] });
            expect(out.lines).toHaveLength(1);
            expect(contrastRatio(out.lines![0]!.color!, theme.background)!).toBeGreaterThan(4.45);
            expect(out).toEqual(draw(half, { colorSet, dayOffset: 4, weekOffset: 9, monthOffset: 2 }, '720'));
        }
        expect(draw(half).backgrounds).toEqual([]);
        expect(draw(half).surface).toBeUndefined();
    });

    it('asks for the longest period', () => {
        const history = (i: Record<string, InputValue>, tf = '60') => study.history!({ ...defaults, ...i }, tf);
        expect(history({})).toBe(3 * 31 * 24);
        expect(history({ monthLevel: false })).toBe(4 * 7 * 24);
        expect(history({ monthCloses: 0, weekLevel: false })).toBe(2 * 24);
        expect(history({ yearLevel: true })).toBe(2 * 372 * 24);
        expect(history({ yearLevel: true }, '15')).toBe(20_000);
        expect(history({ dayLevel: false, weekLevel: false, monthLevel: false })).toBe(0);
        expect(study.inputs.find((i) => i.key === 'yearCloses')!.tooltip).toContain('20,000 candles');
    });

    it('every setting has an effect', () => {
        const bars = randomBars(850, 12 * HOUR, Date.parse('2024-12-30'));
        const all = { quarterLevel: true, quarterPath: true, yearLevel: true, yearPath: true };
        const look = (i: Record<string, InputValue>): string => JSON.stringify(draw(bars, { ...all, ...i }, '720'));
        const plain = look({});
        const changes: Array<[string, InputValue]> = [
            ...['day', 'week', 'month', 'quarter', 'year'].flatMap((p): Array<[string, InputValue]> => [
                [`${p}Level`, false], [`${p}Path`, false], [`${p}Source`, 'High'], [`${p}Closes`, 0], [`${p}Offset`, 5], [`${p}Color`, INK.up],
            ]),
            ['colorSet', 'Night'],
        ];
        for (const [key, value] of changes) expect(look({ [key]: value }) !== plain, key).toBe(true);
        expect(new Set(changes.map((c) => c[0]))).toEqual(new Set(study.inputs.map((i) => i.key)));
    });

    it('copes with no candles and one', () => {
        expect(draw([])).toEqual({});
        expect(draw([half[0]!]).lines).toEqual([]);
    });

    it('is fast', () => {
        for (const count of [5_000, 20_000]) {
            const bars = randomBars(count);
            const times = Array.from({ length: 15 }, () => {
                const t = performance.now();
                draw(bars, { quarterLevel: true, yearLevel: true });
                return performance.now() - t;
            }).sort((a, b) => a - b);
            console.log(`vwap-period-closes ${count}, five periods: ${times[7]!.toFixed(1)} ms`);
        }
    });
});
