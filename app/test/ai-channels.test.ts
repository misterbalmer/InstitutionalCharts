import { describe, expect, it } from 'vitest';
import type { OHLCV } from '@vela/plugin';
import { computeChannels, type ChannelSettings } from '../src/indicators/ai-channels';
import { ALPHA, INK, tint } from '../src/indicators/style';
import { HOUR, candles, chart, expectSameAsFresh, historyOf, printTiming, series, shownAs, values } from './clustering-helpers';

const ID = 'ai-channels';
const defaults: ChannelSettings = { window: 30, clusters: 5, smooth: true, maxPasses: 500, candles: 5000 };

const small = (closes: number[], s: Partial<ChannelSettings> = {}) => {
    const bars = closes.map((c, i): OHLCV => ({ time: i * HOUR, open: c, high: c, low: c, close: c, volume: 1 }));
    const c = computeChannels(bars, { ...defaults, window: 5, clusters: 3, smooth: false, ...s });
    const last = closes.length - 1;
    return { upper: c.upper[last], middle: c.middle[last], lower: c.lower[last], state: c.state[last], upperDeviation: c.upperDeviation[last], lowerDeviation: c.lowerDeviation[last] };
};

const mean = (v: number[]): number => v.reduce((a, b) => a + b, 0) / v.length;

/** The spec, step by step, with plain lists. */
function naive(bars: OHLCV[], s: ChannelSettings): number[][] {
    const raw = [bars[0]!.close, bars[0]!.close, bars[0]!.close];
    let state = 0;
    let previous: number[] | null = null;
    const rows: number[][] = [];
    for (let i = 0; i < bars.length; i++) {
        if (i < bars.length - (s.candles + 1) || i + 1 < s.window) {
            rows.push([NaN, NaN, NaN, NaN, NaN, NaN]);
            continue;
        }
        const x = bars.slice(i + 1 - s.window, i + 1).map((b) => b.close);
        const sorted = x.slice().sort((a, b) => a - b);
        let centres = Array.from({ length: s.clusters }, (_, g) => {
            const pos = Math.min(x.length - 1, Math.max(0, (Math.floor(((g + 1) * 100) / (s.clusters + 1)) / 100) * x.length - 0.5));
            const low = sorted[Math.floor(pos)]!;
            return low + ((sorted[Math.floor(pos) + 1] ?? low) - low) * (pos - Math.floor(pos));
        });
        let members: number[][] = [];
        for (let pass = 0; pass <= Math.min(s.maxPasses, 60); pass++) {
            members = centres.map(() => []);
            for (const v of x) {
                const d = centres.map((c) => (Number.isNaN(c) ? Infinity : Math.abs(v - c)));
                members[d.indexOf(Math.min(...d))]!.push(v);
            }
            const next = members.map(mean);
            if ([0, 1, 2].every((g) => next[g] === centres[g])) break;
            centres = next;
        }
        [centres.at(-1)!, centres[Math.floor((s.clusters - 1) / 2)]!, centres[0]!].forEach((c, l) => {
            if (!Number.isNaN(c)) raw[l] = c;
        });
        const close = bars[i]!.close;
        state = close > raw[0]! ? 1 : close < raw[2]! ? 0 : state;
        const before: number[] | null = previous;
        const out: number[] = raw.map((r, l) => (!s.smooth || !before ? r : state ? Math.max(r, before[l]!) : Math.min(r, before[l]!)));
        previous = out;
        const spread = (m: number[]): number => Math.sqrt(mean(m.map((v) => (v - mean(m)) ** 2)));
        rows.push([...out, state, spread(members.at(-1)!), spread(members[0]!)]);
    }
    return rows;
}
const rowsOf = (bars: OHLCV[], s: ChannelSettings): number[][] => {
    const c = computeChannels(bars, s);
    return bars.map((_, i) => [c.upper[i]!, c.middle[i]!, c.lower[i]!, c.state[i]!, c.upperDeviation[i]!, c.lowerDeviation[i]!]);
};

describe('AI Channels, calculation', () => {
    it('takes the outer and the middle cluster of a full window', () => {
        // 10 and 11 | 20 | 30 and 32
        expect(small([20, 11, 10, 32, 30])).toEqual({ upper: 31, middle: 20, lower: 10.5, state: 0, upperDeviation: 1, lowerDeviation: 0.5 });
        expect(small([20, 11, 10, 32])).toMatchObject({ upper: NaN, lower: NaN });
    });
    it('keeps the previous value of a cluster without members', () => {
        // 32,5,5,5,5 has 32 as its last cluster; 5,5,5,5,5 only has a first one.
        const flat = [10, 11, 20, 30, 32, 5, 5, 5, 5, 5];
        expect(small(flat)).toMatchObject({ upper: 32, lower: 5, upperDeviation: NaN, lowerDeviation: 0 });
        expect(small(flat, { candles: 0 }).upper).toBe(10); // nothing before it: the first close
    });
    it('turns up above the channel, down below it, and otherwise stays', () => {
        const closes = [10, 11, 20, 30, 32, 20, 3, 1];
        expect(small(closes.slice(0, 5))).toMatchObject({ upper: 31, state: 1 });
        expect(small(closes.slice(0, 6))).toMatchObject({ upper: 31, lower: 11, state: 1 });
        expect(small(closes)).toMatchObject({ lower: 2, state: 0 });
    });
    it('smoothed, only moves with the direction', () => {
        const bars = candles(400, 3);
        const s = { ...defaults, window: 12 };
        const raw = computeChannels(bars, { ...s, smooth: false });
        const c = computeChannels(bars, s);
        expect(c.state).toEqual(raw.state);
        expect(c.upper[11]).toBe(raw.upper[11]);
        for (const line of ['upper', 'middle', 'lower'] as const) {
            for (let i = 12; i < 400; i++) expect(c[line][i]).toBe(c.state[i] ? Math.max(raw[line][i]!, c[line][i - 1]!) : Math.min(raw[line][i]!, c[line][i - 1]!));
        }
    });
    it('equals a plain calculation', () => {
        const cases: Array<Partial<ChannelSettings>> = [
            {}, { window: 7, clusters: 3 }, { window: 1 }, { clusters: 10, smooth: false }, { maxPasses: 0 }, { maxPasses: 1, clusters: 8 }, { candles: 40 }, { candles: 0 }, { window: 60, clusters: 6 },
        ];
        cases.forEach((c, seed) => {
            for (const tick of [0, 0.5]) {
                const bars = candles(220, seed + 1, tick);
                const expected = naive(bars, { ...defaults, ...c });
                rowsOf(bars, { ...defaults, ...c }).forEach((row, i) =>
                    row.forEach((v, j) => (Number.isNaN(expected[i]![j]!) ? expect(v).toBeNaN() : expect(v).toBeCloseTo(expected[i]![j]!, 9))),
                );
            }
        });
    });
    it('every setting counts', () => {
        const bars = candles(200, 4);
        const base = JSON.stringify(rowsOf(bars, defaults));
        for (const s of [{ window: 29 }, { clusters: 6 }, { smooth: false }, { maxPasses: 0 }, { candles: 50 }]) expect(JSON.stringify(rowsOf(bars, { ...defaults, ...s })), JSON.stringify(s)).not.toBe(base);
        expect([...computeChannels(bars, { ...defaults, candles: 50 }).upper].filter(Number.isFinite)).toHaveLength(51);
    });
    it('does not change what it showed', () => {
        const bars = candles(200, 6);
        const all = rowsOf(bars, defaults);
        for (const n of [29, 30, 31, 90, 199]) expect(rowsOf(bars.slice(0, n), defaults)).toEqual(all.slice(0, n));
    });
    it('has nothing to say about too few candles', () => {
        expect(computeChannels([], defaults).upper).toHaveLength(0);
        expect(rowsOf(candles(29), defaults).flat().every(Number.isNaN)).toBe(true);
    });
});

describe('AI Channels, on the chart', () => {
    const bars = candles(200, 4);
    const c = computeChannels(bars, defaults);

    it('draws the lines and the average of the two shown', async () => {
        const m = await chart(ID, bars);
        expect(m).toMatchObject({ title: 'AI Channels', shorttitle: 'AI Channels', overlay: true });
        expect(values(m, 'upper')).toEqual(shownAs(c.upper));
        expect(values(m, 'lower')).toEqual(shownAs(c.lower));
        expect(values(m, 'average')).toEqual(shownAs(c.upper.map((v, i) => (v + c.lower[i]!) / 2)));
        expect(['upper', 'average', 'lower'].map((s) => series(m, s).style.width)).toEqual([2, 1, 2]);
        expect(series(m, 'middle')).toMatchObject({ display: { pane: false, priceScale: false } });
        expect(values(m, 'middle')).toEqual(shownAs(c.middle));
    });
    it('fades the zones from the line inwards', async () => {
        const m = await chart(ID, bars);
        const i = bars.findIndex((_, k) => k > 100 && c.upperDeviation[k]! > 0 && c.lowerDeviation[k]! > 0);
        const [upper, lower] = m.fills;
        expect(upper!.gradient![i]).toEqual({ topValue: c.upper[i], bottomValue: c.upper[i]! - c.upperDeviation[i]!, topColor: tint(INK.down, ALPHA.zone), bottomColor: tint(INK.down, 0) });
        expect(lower!.gradient![i]).toEqual({ topValue: c.lower[i]! + c.lowerDeviation[i]!, bottomValue: c.lower[i], topColor: tint(INK.up, 0), bottomColor: tint(INK.up, ALPHA.zone) });
    });
    it('keeps the inner edges of the zones hidden everywhere, the scale included', async () => {
        const m = await chart(ID, bars);
        for (const edge of ['upper-inner', 'lower-inner']) {
            expect(series(m, edge).visible).toBe(false);
            expect(series(m, edge).display).toBeUndefined();
        }
    });
    it('as trailing stop shows the side behind the trend, rising in the up colour', async () => {
        const m = await chart(ID, bars, { trailingStop: true });
        const upper = values(m, 'upper');
        const lower = values(m, 'lower');
        const seen = new Set<number>();
        c.state.forEach((s, i) => {
            if (Number.isNaN(s)) return;
            seen.add(s);
            expect(upper[i]).toBe(s === 0 ? c.upper[i] : null);
            expect(lower[i]).toBe(s === 1 ? c.lower[i] : null);
            expect(m.fills[s === 1 ? 0 : 1]!.gradient![i]).toBeNull();
        });
        expect(seen.size).toBe(2);
        expect(series(m, 'lower').style.color).toBe(INK.up);
        expect(series(m, 'upper').style.color).toBe(INK.down);
    });
    it('uses the settings and the colours of the user', async () => {
        const own = { window: 10, clusters: 4, smooth: false, maxPasses: 1, candles: 60 };
        const m = await chart(ID, bars, { ...own, upperColor: INK.target, averageColor: INK.neutral, lowerColor: INK.stop });
        expect(values(m, 'upper')).toEqual(shownAs(computeChannels(bars, own).upper));
        expect(['upper', 'average', 'lower'].map((s) => series(m, s).style.color)).toEqual([INK.target, INK.neutral, INK.stop]);
        expect(m.fills[0]!.gradient!.find((g) => g)!.topColor).toBe(tint(INK.target, ALPHA.zone));
        expect(m.fills[1]!.gradient!.find((g) => g)!.bottomColor).toBe(tint(INK.stop, ALPHA.zone));
    });
    it('is empty, not wrong, with too few candles', async () => {
        expect(values(await chart(ID, candles(5)), 'upper')).toEqual([null, null, null, null, null]);
    });
    it('asks for the candles it calculates and a full window before them', async () => {
        expect(await historyOf(ID)).toBe(5030);
        expect(await historyOf(ID, { candles: 100, window: 50 })).toBe(150);
        expect(await historyOf(ID, { candles: 50_000 })).toBe(20_000);
    });
    it('gives the same after earlier runs as on a first one', () => expectSameAsFresh(ID, [{}, { window: 12, trailingStop: true }, { candles: 50 }]), 30_000);
    it('is quick', () => printTiming(ID, [5_000, 20_000]), 60_000);
});
