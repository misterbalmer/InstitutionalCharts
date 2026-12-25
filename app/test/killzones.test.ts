import { describe, expect, it, vi } from 'vitest';
import type { InputValue, OHLCV } from '@vela/plugin';
import { DARK_CHART } from '@luxalgo/vela-ui/theme';
import type { Study, StudyOutput } from '../src/indicators/engine';
import { computeKillzones, retracement } from '../src/indicators/killzones';
import { ALPHA, INK, SESSION_INK, levelColor, tint } from '../src/indicators/style';
import { HOUR, MINUTE } from '../src/indicators/time';

const studies = vi.hoisted(() => new Map<string, Study>());
vi.mock('../src/indicators/engine', async (original) => ({ ...(await original<object>()), registerStudy: (s: Study) => studies.set(s.id, s) }));

const study = studies.get('killzones')!;
const defaults = Object.fromEntries(study.inputs.map((i) => [i.key, i.defval]));
const run = (bars: OHLCV[], inputs: Record<string, InputValue> = {}, timeframe = '60'): StudyOutput =>
    study.compute({ bars, inputs: { ...defaults, ...inputs }, symbol: 'T', timeframe, series: () => [], source: () => [], theme: DARK_CHART, id: (n) => n });

/** Midnight at UTC-5. */
const MIDNIGHT = Date.parse('2026-03-02T05:00Z');
function randomBars(n: number, minutes = 60, from = MIDNIGHT): OHLCV[] {
    let seed = 5;
    const rnd = (): number => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    let p = 100;
    return Array.from({ length: n }, (_, i) => {
        const open = p;
        const close = (p = Math.max(5, open + (rnd() - 0.5) * 2));
        return { time: from + i * minutes * MINUTE, open, high: Math.max(open, close) + rnd(), low: Math.min(open, close) - rnd(), close, volume: 1 };
    });
}
const high = (b: OHLCV[]): number => Math.max(...b.map((x) => x.high));
const low = (b: OHLCV[]): number => Math.min(...b.map((x) => x.low));
const bars = randomBars(60);
const hourOf = (t: number): number => ((t - MIDNIGHT) / HOUR) % 24;

describe('killzones', () => {
    it('shades the fixed hours at UTC-5', () => {
        const zones = run(bars.slice(0, 24)).backgrounds!;
        expect(zones.map((z) => [z.id.split('-')[0], hourOf(z.from), (z.to - z.from) / HOUR, z.color])).toEqual([
            ['londonOpen', 2, 3, tint(SESSION_INK.london, ALPHA.wash)],
            ['newYork', 7, 2, tint(SESSION_INK.newYork, ALPHA.wash)],
            ['londonClose', 10, 2, tint(SESSION_INK.londonClose, ALPHA.wash)],
            ['asian', 20, 4, tint(SESSION_INK.asia, ALPHA.wash)],
        ]);
    });

    it('puts the name over the highest high so far, centred', () => {
        const name = (n: number) => run(bars.slice(0, n)).labels!.find((l) => l.text === 'London open')!;
        expect(name(4)).toMatchObject({ x: (bars[2]!.time + bars[3]!.time) / 2, y: high(bars.slice(2, 4)), style: 'label_down', noFill: true });
        expect(name(12)).toMatchObject({ x: bars[3]!.time, y: high(bars.slice(2, 5)) });
        expect(name(12).textColor).toBeUndefined();
    });

    it('measures the levels between high and low so far', () => {
        const run1 = { first: 0, last: 1, high: 110, low: 100, complete: true };
        expect([retracement(run1, 0.236, false), retracement(run1, 0.236, true)]).toEqual([102.36, 107.64]);
        const at = (n: number, reverse = false) => run(bars.slice(0, n), { reverse }).lines!.slice(-7).map((l) => l.y1);
        const part = bars.slice(7, 8);
        const range = high(part) - low(part);
        [0, 0.236, 0.382, 0.5, 0.618, 0.782, 1].forEach((v, i) => {
            expect(at(8)[i]).toBeCloseTo(low(part) + v * range, 10);
            expect(at(8, true)[i]).toBeCloseTo(high(part) - v * range, 10);
        });
        expect(at(9)[6]).toBeCloseTo(high(bars.slice(7, 9)), 10);
    });

    it('continues the lines until the next zone, or ends them with the zone', () => {
        const ends = (inputs = {}) => run(bars.slice(0, 10), inputs).lines!.filter((_, i) => i % 7 === 0).map((l) => [hourOf(l.x1), hourOf(l.x2)]);
        // The last candle before the next zone's 07:00.
        expect(ends()).toEqual([[2, 6], [7, 9]]);
        expect(ends({ extend: false })).toEqual([[2, 4], [7, 8]]);
        expect(ends({ newYork: false })).toEqual([[2, 9]]);
    });

    it('names only the newest set, at its right end, with the price', () => {
        const o = run(bars.slice(0, 10));
        const names = o.labels!.filter((l) => l.style === 'label_left');
        expect(names.map((l) => l.text)).toEqual(['0', '0.236', '0.382', '0.5', '0.618', '0.782', '1']);
        expect(names.every((l) => l.x === bars[9]!.time)).toBe(true);
        expect(names[6]!.tooltip).toBe(high(bars.slice(7, 9)).toLocaleString('en-US', { maximumFractionDigits: 4 }));
        expect(o.lines).toHaveLength(14);
        expect(o.lines![13]!.color).toBe(levelColor(1));
        expect(o.lines![12]!.color).toBe(levelColor(0.786));
    });

    it('counts two touching zones as one set but shades and names both', () => {
        // Four-hour candles of 03:00, 07:00 and 11:00 each lie in another zone.
        const four = randomBars(6, 240, MIDNIGHT - HOUR);
        const o = run(four, {}, '240');
        expect(o.backgrounds!.map((z) => z.id.split('-')[0])).toEqual(['asian', 'londonOpen', 'newYork', 'londonClose']);
        expect(o.lines).toHaveLength(7);
        expect(o.lines![6]).toMatchObject({ x1: four[0]!.time, y1: high(four.slice(0, 4)) });
        expect(run(four, { newYork: false }, '240').lines).toHaveLength(14);
    });

    it('leaves out what a cut-off first zone cannot know', () => {
        const o = run(bars.slice(3, 9));
        expect(o.backgrounds).toHaveLength(2);
        expect(o.labels!.filter((l) => l.style === 'label_down').map((l) => l.text)).toEqual(['New York']);
        expect(o.lines).toHaveLength(7);
    });

    it('agrees with a naive reading of the hours', () => {
        const many = randomBars(500, 30);
        const spans = [[7, 9], [2, 5], [10, 12], [20, 24]];
        const { zones, runs } = computeKillzones(many, spans.map(([a, b]) => ({ start: a! * HOUR, end: b! * HOUR })), 30 * MINUTE);
        many.forEach((b, i) => {
            const zone = spans.findIndex(([a, e]) => hourOf(b.time) >= a! && hourOf(b.time) < e!);
            expect(zones.find((z) => z.first <= i && i <= z.last)?.zone ?? -1).toBe(zone);
        });
        for (const z of [...zones, ...runs]) expect([z.high, z.low]).toEqual([high(many.slice(z.first, z.last + 1)), low(many.slice(z.first, z.last + 1))]);
    });

    it('never moves a finished zone', () => {
        const all = computeKillzones(bars, [{ start: 2 * HOUR, end: 5 * HOUR }], HOUR).zones;
        for (let n = 6; n < bars.length; n++) {
            const then = computeKillzones(bars.slice(0, n), [{ start: 2 * HOUR, end: 5 * HOUR }], HOUR).zones.filter((z) => z.last < n - 1);
            expect(all.slice(0, then.length)).toEqual(then);
        }
    });

    it('every setting has an effect', () => {
        const cases: Record<string, InputValue> = { showRetracements: false, extend: false, reverse: true };
        for (const k of ['newYork', 'londonOpen', 'londonClose', 'asian']) Object.assign(cases, { [k]: false, [`${k}Color`]: INK.neutral });
        for (let i = 1; i <= 7; i++) Object.assign(cases, { [`level${i}`]: false, [`level${i}Value`]: 1.5, [`level${i}Color`]: SESSION_INK.sydney });
        expect(Object.keys(cases).sort()).toEqual(Object.keys(defaults).sort());
        for (const [key, value] of Object.entries(cases)) expect(JSON.stringify(run(bars, { [key]: value })), key).not.toBe(JSON.stringify(run(bars)));
        expect(run(bars, { showRetracements: false }).lines).toEqual([]);
        expect(run(bars, { level3: false }).labels!.some((l) => l.text === '0.382')).toBe(false);
    });

    it('survives few candles; ids are unique', () => {
        for (const n of [0, 1, 3, 60]) {
            const o = run(randomBars(n));
            for (const l of o.lines!) expect(Number.isFinite(l.y1 + l.x1 + l.x2)).toBe(true);
            const ids = [...o.lines!, ...o.labels!, ...o.backgrounds!].map((x) => x.id);
            expect(new Set(ids).size).toBe(ids.length);
        }
    });

    it('refuses daily candles and asks for two days', () => {
        expect(() => run(bars, {}, '1440')).toThrow('Choose a timeframe below one day');
        expect(['60', '1'].map((tf) => study.history!(defaults, tf))).toEqual([1_500, 2_880]);
    });

    it('timing', () => {
        for (const n of [5_000, 20_000]) {
            const many = randomBars(n, 1);
            run(many, {}, '1');
            const t = performance.now();
            for (let k = 0; k < 5; k++) run(many, {}, '1');
            console.log(`killzones ${n}: ${((performance.now() - t) / 5).toFixed(1)} ms`);
        }
    });
});
