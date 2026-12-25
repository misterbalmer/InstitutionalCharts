import { describe, expect, it, vi } from 'vitest';
import type { DrawingLabel, InputValue, LineLikeSeries, OHLCV } from '@vela/plugin';
import { DARK_CHART } from '@luxalgo/vela-ui/theme';
import type { Study, StudyOutput } from '../src/indicators/engine';
import { computeSessions, type Occurrence } from '../src/indicators/trading-sessions';
import { INK, SESSION_INK, tint } from '../src/indicators/style';
import { HOUR, MINUTE, parseSession } from '../src/indicators/time';

const studies = vi.hoisted(() => new Map<string, Study>());
vi.mock('../src/indicators/engine', async (original) => ({ ...(await original<object>()), registerStudy: (s: Study) => studies.set(s.id, s) }));

const study = studies.get('trading-sessions')!;
const defaults = Object.fromEntries(study.inputs.map((i) => [i.key, i.defval]));
const run = (bars: OHLCV[], inputs: Record<string, InputValue> = {}, timeframe = '60'): StudyOutput =>
    study.compute({ bars, inputs: { ...defaults, ...inputs }, symbol: 'T', timeframe, series: () => [], source: () => [], theme: DARK_CHART, id: (n) => n });

const MONDAY = Date.parse('2026-03-02T00:00Z');
const bar = (i: number, close: number, volume = 1, spread = 1): OHLCV => ({ time: MONDAY + i * HOUR, open: close, high: close + spread, low: close - spread, close, volume });
function randomBars(n: number, minutes = 60, from = MONDAY): OHLCV[] {
    let seed = 11;
    const rnd = (): number => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    let p = 100;
    return Array.from({ length: n }, (_, i) => {
        const open = p;
        const close = (p = Math.max(5, open + (rnd() - 0.5) * 2));
        return { time: from + i * minutes * MINUTE, open, high: Math.max(open, close) + rnd(), low: Math.min(open, close) - rnd(), close, volume: Math.floor(rnd() * 50) };
    });
}
function finite(x: unknown): void {
    if (typeof x === 'number') expect(Number.isFinite(x)).toBe(true);
    else if (typeof x === 'string') expect(x).not.toMatch(/NaN|Infinity|undefined/);
    else if (x && typeof x === 'object') Object.values(x).forEach(finite);
}
const names = (o: StudyOutput): string[] => o.labels!.filter((l) => l.yloc === 'price').map((l) => l.text!);
const only = (key: string): Record<string, InputValue> => Object.fromEntries(['newYork', 'london', 'tokyo', 'sydney'].map((k) => [`${k}Show`, k === key]));

describe('trading sessions: calculation', () => {
    const hours = [parseSession('0100-0400')];

    it('measures one session by hand', () => {
        const bars = [bar(0, 50), bar(1, 10), bar(2, 12, 2), bar(3, 11), bar(4, 90)];
        const { occurrences, vwap, starts } = computeSessions(bars, hours, 0, HOUR);
        expect(occurrences).toHaveLength(1);
        const o = occurrences[0]!;
        expect(o).toMatchObject({ first: 1, last: 3, high: 13, low: 9, volume: 4, complete: true });
        for (const [a, b] of [[o.mean, 11], [o.trendFrom, 10.5], [o.trendTo, 11.5], [o.correlation, 0.5], [o.deviation, Math.sqrt(2 / 3)]]) expect(a).toBeCloseTo(b!, 12);
        expect(vwap[0]!.map((v) => Number(v.toFixed(6)))).toEqual([NaN, 10, 11.333333, 11.25, NaN]);
        expect(starts[0]).toEqual([null, bars[1]!.time, bars[1]!.time, bars[1]!.time, null]);
    });

    it('has no line with one candle and no correlation without movement', () => {
        const one = computeSessions([bar(0, 1), bar(1, 10)], hours, 0, HOUR).occurrences[0]!;
        expect([one.trendFrom, one.correlation, one.deviation]).toEqual([NaN, NaN, 0]);
        const flat = computeSessions([bar(1, 10.1), bar(2, 10.1), bar(3, 10.1)], hours, 0, HOUR).occurrences[0]!;
        expect([flat.trendFrom, flat.trendTo, flat.correlation]).toEqual([10.1, 10.1, NaN]);
    });

    it('marks a session incomplete only when its first candle is missing', () => {
        const first = (from: number, ms = HOUR): Occurrence => computeSessions([bar(from, 1), bar(from + 1, 1)], hours, 0, ms).occurrences[0]!;
        expect(first(1).complete).toBe(true);
        expect(first(2).complete).toBe(false);
        // On 4-hour candles 02:00 can be the first one inside.
        expect(first(2, 4 * HOUR).complete).toBe(true);
    });

    it('gives nothing without volume, and nothing for no candles', () => {
        const dry = [1, 2].map((i) => ({ ...bar(i, 10), volume: undefined }));
        expect(computeSessions(dry, hours, 0, HOUR).vwap[0]).toEqual([NaN, NaN]);
        expect(computeSessions([], hours, 0, HOUR).occurrences).toEqual([]);
    });

    it('agrees with a naive calculation, over midnight and with an offset', () => {
        const bars = randomBars(400);
        const specs = ['2100-0600', '0700-1600', '0000-0000'].map(parseSession);
        const offset = 3 * HOUR;
        const { occurrences } = computeSessions(bars, specs, offset, HOUR);
        expect(occurrences.length).toBeGreaterThan(45);
        for (const o of occurrences) {
            const part = bars.slice(o.first, o.last + 1);
            const n = part.length;
            const c = part.map((b) => b.close);
            const mean = c.reduce((a, b) => a + b) / n;
            const mx = (n - 1) / 2;
            const sxy = c.reduce((a, y, x) => a + (x - mx) * (y - mean), 0);
            const sxx = c.reduce((a, _, x) => a + (x - mx) ** 2, 0);
            const syy = c.reduce((a, y) => a + (y - mean) ** 2, 0);
            expect(o.high).toBe(Math.max(...part.map((b) => b.high)));
            expect(o.low).toBe(Math.min(...part.map((b) => b.low)));
            expect(o.mean).toBeCloseTo(mean, 9);
            expect(o.deviation).toBeCloseTo(Math.sqrt(syy / n), 9);
            if (n < 2) continue;
            expect(o.trendFrom).toBeCloseTo(mean - (sxy / sxx) * mx, 9);
            expect(o.trendTo).toBeCloseTo(mean + (sxy / sxx) * mx, 9);
            expect(o.correlation).toBeCloseTo(sxy / Math.sqrt(sxx * syy), 9);
        }
        for (const b of bars) {
            const hour = new Date(b.time + offset).getUTCHours();
            const i = bars.indexOf(b);
            expect(occurrences.some((o) => o.session === 0 && o.first <= i && i <= o.last)).toBe(hour >= 21 || hour < 6);
        }
        expect(occurrences.map((o) => o.first)).toEqual(occurrences.map((o) => o.first).sort((a, b) => a - b));
    });
});

describe('trading sessions: drawing', () => {
    const bars = randomBars(120);

    it('draws range, outline and name', () => {
        const o = run(bars, only('london'));
        expect(o.boxes).toHaveLength(5);
        const b = o.boxes![0]!;
        const inside = bars.slice(7, 16);
        expect(b).toMatchObject({ left: bars[7]!.time, right: bars[15]!.time, top: Math.max(...inside.map((x) => x.high)), bottom: Math.min(...inside.map((x) => x.low)), borderStyle: 'dotted', bgColor: tint(SESSION_INK.london, 0.08) });
        expect(o.labels!.find((l) => l.text === 'London')).toMatchObject({ x: (b.left + b.right) / 2, y: b.top, style: 'label_down', noFill: true });
        expect(run(bars, { ...only('london'), rangeOutline: false }).boxes![0]!.borderColor).toBeUndefined();
        expect(run(bars, { ...only('london'), rangeTransparency: 50 }).boxes![0]!.bgColor).toBe(tint(SESSION_INK.london, 0.5));
        expect(names(run(bars, { ...only('london'), rangeName: false }))).toEqual([]);
        expect(names(run(bars, { ...only('london'), londonName: 'Frankfurt' }))[0]).toBe('Frankfurt');
    });

    it('draws each part without the others', () => {
        const alone = { ...only('london'), londonRange: false, dayDividers: false };
        expect(run(bars, alone)).toMatchObject({ boxes: [], lines: [], labels: [], series: [] });
        const trend = run(bars, { ...alone, londonTrend: true }).lines!;
        const calc = computeSessions(bars, [parseSession('0700-1600')], 0, HOUR);
        expect(trend.map((l) => [l.y1, l.y2])).toEqual(calc.occurrences.map((o) => [o.trendFrom, o.trendTo]));
        expect(run(bars, { ...alone, londonMean: true }).lines!.map((l) => l.y1)).toEqual(calc.occurrences.map((o) => o.mean));
        const [vwap] = run(bars, { ...alone, londonVwap: true }).series as LineLikeSeries[];
        expect(vwap!.points.map((p) => p.value ?? NaN)).toEqual(calc.vwap[0]);
    });

    it('starts the trendline at the second candle', () => {
        const s = { ...only('london'), londonTrend: true, dayDividers: false };
        expect(run(bars.slice(0, 8), s).lines).toEqual([]);
        expect(run(bars.slice(0, 9), s).lines).toHaveLength(1);
    });

    it('leaves the high and low of a finished session until the next one', () => {
        const s = { ...only('london'), londonRange: false, londonMaxMin: true, dayDividers: false };
        expect(run(bars.slice(0, 16), s).lines).toEqual([]);
        const lines = run(bars.slice(0, 40), s).lines!;
        const inside = bars.slice(7, 16);
        const top = Math.max(...inside.map((b) => b.high));
        const bottom = Math.min(...inside.map((b) => b.low));
        expect(lines.map((l) => [l.id.split('-')[1], l.x1, l.x2, l.y1])).toEqual([['max', bars[16]!.time, bars[31]!.time, top], ['min', bars[16]!.time, bars[31]!.time, bottom]]);
        expect(run(bars.slice(0, 18), s).lines![0]!.x2).toBe(bars[17]!.time + HOUR);
    });

    it('leaves out a session cut off by the first candle', () => {
        const o = run(bars.slice(9, 20), only('london'));
        expect(o.boxes).toEqual([]);
    });

    it('fills the dashboard for all four, also hidden ones', () => {
        const s = { ...only('none'), showDashboard: true, dayDividers: false };
        const rows = (n: number, extra = {}): Array<Array<string | undefined>> => run(bars.slice(0, n), { ...s, ...extra }).tables![0]!.cells.map((r) => r.map((c) => c!.text));
        expect(run(bars, only('none')).tables).toEqual([]);
        expect(rows(9)).toEqual([['Session', 'Status'], ['New York', 'Inactive'], ['London', 'Active'], ['Tokyo', 'Active'], ['Sydney', 'Inactive']]);
        const advanced = rows(18, { advancedDashboard: true });
        const london = computeSessions(bars.slice(0, 18), [parseSession('0700-1600')], 0, HOUR).occurrences[0]!;
        expect(advanced[0]).toEqual(['Session', 'Status', 'Trend', 'Volume', 'Deviation']);
        expect(advanced[2]![1]).toBe('Inactive');
        expect(Number(advanced[2]![2])).toBeCloseTo(london.correlation, 2);
        expect(advanced[2]![2]).toMatch(/^[+-]\d\.\d\d$/);
        expect(advanced[2]![3]).toBe(String(london.volume));
        expect(Number(advanced[2]![4])).toBeCloseTo(london.deviation, 4);
        expect(advanced[4]!.slice(2)).toEqual(['—', '—', '—']);
        const big = run(bars.map((b) => ({ ...b, volume: 250_000 })), { ...s, advancedDashboard: true }).tables![0]!;
        expect(big.cells[2]![3]!.text).toBe('2.25M');
    });

    it('dots the candles inside, stronger at the first and the first after, newest kept', () => {
        const s = { ...only('london'), sessionDividers: true };
        const dots = (o: StudyOutput): DrawingLabel[] => o.labels!.filter((l) => l.yloc === 'bottom');
        const day = dots(run(bars.slice(0, 24), s));
        expect(day.map((l) => l.x)).toEqual(bars.slice(7, 17).map((b) => b.time));
        expect(day.map((l) => l.style === 'diamond')).toEqual([true, ...Array.from({ length: 8 }, () => false), true]);
        const many = randomBars(3_000);
        const kept = dots(run(many, { sessionDividers: true }));
        expect(kept).toHaveLength(500);
        expect(kept.at(-1)!.x).toBe(many.at(-1)!.time);
        expect(kept[0]!.x).toBeGreaterThan(many.at(-600)!.time);
    });

    it('marks every new day of the chosen clock', () => {
        const o = run(bars.slice(0, 60), { utcOffset: -5 });
        expect(o.lines!.map((l) => l.x1)).toEqual([bars[5]!.time, bars[29]!.time, bars[53]!.time]);
        expect(o.lines![0]).toMatchObject({ extend: 'both', style: 'dashed' });
        expect(o.labels!.filter((l) => l.yloc === 'top').map((l) => l.text)).toEqual(['Monday', 'Tuesday', 'Wednesday']);
        expect(run(bars.slice(0, 60), { utcOffset: -5, exchangeTime: true }).lines!.map((l) => l.x1)).toEqual([0, 24, 48].map((i) => bars[i]!.time));
        expect(run(bars, { dayDividers: false }).lines).toEqual([]);
    });

    it('every setting has an effect', () => {
        const dash = { showDashboard: true };
        const cases: Record<string, [InputValue, Record<string, InputValue>?]> = {
            utcOffset: [2], exchangeTime: [true, { utcOffset: 2 }], rangeTransparency: [10], rangeOutline: [false], rangeName: [false], showDashboard: [true],
            advancedDashboard: [true, dash], tablePosition: ['Top Left', dash], tableSize: ['Large', dash], sessionDividers: [true], dayDividers: [false],
        };
        for (const k of ['newYork', 'london', 'tokyo', 'sydney']) {
            Object.assign(cases, { [`${k}Show`]: [false], [`${k}Name`]: ['X'], [`${k}Hours`]: ['0300-0500'], [`${k}Color`]: [INK.neutral], [`${k}Range`]: [false], [`${k}Trend`]: [true], [`${k}Mean`]: [true], [`${k}Vwap`]: [true], [`${k}MaxMin`]: [true] });
        }
        expect(Object.keys(cases).sort()).toEqual(Object.keys(defaults).sort());
        for (const [key, [value, base]] of Object.entries(cases)) expect(JSON.stringify(run(bars, { ...base, [key]: value })), key).not.toBe(JSON.stringify(run(bars, base)));
    });

    it('survives few candles, holds only finite numbers and unique ids', () => {
        const all: Record<string, InputValue> = { showDashboard: true, advancedDashboard: true, sessionDividers: true };
        for (const k of ['newYork', 'london', 'tokyo', 'sydney']) for (const p of ['Trend', 'Mean', 'Vwap', 'MaxMin']) all[k + p] = true;
        for (const n of [0, 1, 2, 30, 500]) {
            const { series, ...rest } = run(randomBars(n), all);
            finite(rest);
            finite((series ?? []).map((s) => (s as LineLikeSeries).points.flatMap((p) => p.value ?? [])));
            const ids = [...(rest.lines ?? []), ...(rest.boxes ?? []), ...(rest.labels ?? [])].map((x) => x.id);
            expect(new Set(ids).size).toBe(ids.length);
        }
    });

    it('refuses daily candles and asks for two days', () => {
        expect(() => run(bars, {}, 'D')).toThrow('Choose a timeframe below one day');
        expect(() => study.history!(defaults, 'W')).toThrow('Choose a timeframe below one day');
        expect(['60', '1'].map((tf) => study.history!(defaults, tf))).toEqual([1_500, 2_880]);
    });

    it('timing', () => {
        for (const n of [5_000, 20_000]) {
            const many = randomBars(n, 1);
            run(many, {}, '1');
            const t = performance.now();
            for (let k = 0; k < 5; k++) run(many, {}, '1');
            console.log(`trading-sessions ${n}: ${((performance.now() - t) / 5).toFixed(1)} ms`);
        }
    });
});
