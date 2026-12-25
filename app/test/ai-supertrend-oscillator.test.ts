import { describe, expect, it } from 'vitest';
import type { IndicatorModel, LineLikeSeries, OHLCV } from '@vela/plugin';
import { seriesShownOn } from '@vela/core/model/series';
import { atr } from '@vela/core/native-indicators/classics/math';
import { cssRgba } from '@vela/renderers/native/chrome/tagColors';
import { computePaneScale } from '@vela/renderers/native/core/autoscale';
import { StudyEngine } from '../src/indicators/engine';
import { computeOscillator, type OscillatorSettings } from '../src/indicators/ai-supertrend-oscillator';
import { ALPHA, INK, tint } from '../src/indicators/style';
import { HOUR, candles, chart, expectSameAsFresh, historyOf, printTiming, series, shownAs, values } from './clustering-helpers';

const ID = 'ai-supertrend-oscillator';
const defaults: OscillatorSettings = { atrLength: 10, lowest: 1, highest: 5, step: 0.5, smoothing: 1, maxPasses: 1000, candles: 10_000 };

/** The rules word for word: every factor on its own, then the groups. */
function naive(bars: OHLCV[], s: OscillatorSettings): number[][] {
    // The same average to the last bit: evenly spaced factors make ties, which rounding would decide otherwise.
    const range = atr(bars, s.atrLength);
    const factors: number[] = [];
    for (let f = s.lowest; f <= s.highest + 1e-9; f += s.step) factors.push(f);
    const tracks = factors.map(() => ({ upper: NaN, lower: NaN, trend: -1 }));
    const value = [0, 0, 0];
    return bars.map((b, i) => {
        if (i < s.atrLength - 1) return [NaN, NaN, NaN];
        const before = bars[i - 1]?.close ?? NaN;
        const x = tracks.map((t, f) => {
            const up = (b.high + b.low) / 2 + range[i]! * factors[f]!;
            const down = (b.high + b.low) / 2 - range[i]! * factors[f]!;
            t.upper = before < t.upper ? Math.min(up, t.upper) : up;
            t.lower = before > t.lower ? Math.max(down, t.lower) : down;
            if (b.close > t.upper) t.trend = 1;
            else if (b.close < t.lower) t.trend = 0;
            return b.close - (t.trend === 1 ? t.lower : t.upper);
        });
        if (i < bars.length - s.candles - 1) return [NaN, NaN, NaN];
        const sorted = x.slice().sort((p, q) => p - q);
        let centres = [0.25, 0.5, 0.75].map((p) => {
            const pos = Math.min(x.length - 1, Math.max(0, p * x.length - 0.5));
            const low = sorted[Math.floor(pos)]!;
            return low + ((sorted[Math.floor(pos) + 1] ?? low) - low) * (pos % 1);
        });
        for (let pass = 0; pass <= Math.min(s.maxPasses, 60); pass++) {
            const members: number[][] = [[], [], []];
            for (const v of x) {
                const d = centres.map((c) => (Number.isNaN(c) ? Infinity : Math.abs(v - c)));
                members[d.indexOf(Math.min(...d))]!.push(v);
            }
            centres = members.map((m) => m.reduce((p, q) => p + q, 0) / m.length);
        }
        centres.forEach((c, g) => {
            if (!Number.isNaN(c)) value[g]! += (2 / (s.smoothing + 1)) * (c - value[g]!);
        });
        return value.slice();
    });
}
const rowsOf = (bars: OHLCV[], s: OscillatorSettings): number[][] => {
    const o = computeOscillator(bars, s);
    return bars.map((_, i) => [o.bear[i]!, o.consensus[i]!, o.bull[i]!]);
};

describe('AI SuperTrend Oscillator, calculation', () => {
    const one = { ...defaults, atrLength: 1, step: 0 }; // the factor 1 alone, ATR = true range
    const b = (i: number, high: number, low: number, close: number): OHLCV => ({ time: i * HOUR, open: close, high, low, close, volume: 1 });

    it('moves the bands, then compares the close with the new ones', () => {
        const bars = [
            b(0, 11, 9, 10), //  mid 10, range 2: bands 12 / 8, no trend: 10 − 12 = −2
            b(1, 12, 10, 11), // mid 11, range 2: upper min(13, 12) = 12, lower max(9, 8) = 9: 11 − 12 = −1
            b(2, 15, 11, 14), // mid 13, range 4: upper min(17, 12) = 12, lower max(9, 9) = 9; 14 > 12 rising: 14 − 9 = 5
            b(3, 14, 12, 13), // mid 13, range 2: previous close 14 is above 12, upper = 15; lower max(11, 9) = 11: 13 − 11 = 2
            b(4, 13, 7, 8), //   mid 10, range 6: upper min(16, 15) = 15; lower max(4, 11) = 11; 8 < 11 falling: 8 − 15 = −7
        ];
        // One factor is one number: it is in the first group, the others have no centre.
        expect(rowsOf(bars, one)).toEqual([[-2, 0, 0], [-1, 0, 0], [5, 0, 0], [2, 0, 0], [-7, 0, 0]]);
        expect(rowsOf(bars, { ...one, smoothing: 3 }).map((r) => r[0])).toEqual([-1, -1, 2, 2, -2.5]); // half way, from 0
        expect(rowsOf(bars, { ...one, candles: 1 })).toEqual([[NaN, NaN, NaN], [NaN, NaN, NaN], [NaN, NaN, NaN], [2, 0, 0], [-7, 0, 0]]);
    });
    it('groups three factors into low, middle and high', () => {
        expect(rowsOf([b(0, 11, 9, 10)], { ...defaults, atrLength: 1, lowest: 1, highest: 3, step: 1 })).toEqual([[-6, -4, -2]]);
    });
    it('equals a plain calculation', () => {
        const cases: Array<Partial<OscillatorSettings>> = [
            {}, { atrLength: 1 }, { lowest: 0, highest: 3, step: 0.25 }, { smoothing: 4.5 }, { maxPasses: 0 }, { maxPasses: 1 }, { candles: 30 }, { lowest: 2, highest: 3, step: 0.7 },
        ];
        cases.forEach((c, seed) => {
            const bars = candles(300, seed + 1);
            const expected = naive(bars, { ...defaults, ...c });
            rowsOf(bars, { ...defaults, ...c }).forEach((row, i) =>
                row.forEach((v, j) => (Number.isNaN(expected[i]![j]!) ? expect(v).toBeNaN() : expect(v).toBeCloseTo(expected[i]![j]!, 7))),
            );
        });
    });
    it('every setting counts', () => {
        const bars = candles(300, 4);
        const base = JSON.stringify(rowsOf(bars, defaults));
        for (const s of [{ atrLength: 11 }, { lowest: 0.5 }, { highest: 6 }, { step: 0.4 }, { smoothing: 1.5 }, { maxPasses: 0 }, { candles: 50 }])
            expect(JSON.stringify(rowsOf(bars, { ...defaults, ...s })), JSON.stringify(s)).not.toBe(base);
    });
    it('does not change what it showed', () => {
        const bars = candles(200, 6);
        const s = { ...defaults, smoothing: 3 };
        const all = rowsOf(bars, s);
        for (const n of [1, 9, 10, 11, 90, 199]) expect(rowsOf(bars.slice(0, n), s)).toEqual(all.slice(0, n));
    });
    it('has nothing to say about too few candles', () => {
        expect(computeOscillator([], defaults).bull).toHaveLength(0);
        expect(rowsOf(candles(9), defaults).flat().every(Number.isNaN)).toBe(true);
    });
});

describe('AI SuperTrend Oscillator, on the chart', () => {
    const bars = candles(400, 4);
    const o = computeOscillator(bars, defaults);
    const strongUp = o.bear.findIndex((v, i) => i > 50 && v > 0);
    const strongDown = o.bull.findIndex((v, i) => i > 50 && v < 0);

    it('draws consensus, zero, and points where all agree', async () => {
        const m = await chart(ID, bars);
        expect(m).toMatchObject({ title: 'AI SuperTrend Oscillator', overlay: false, paneHint: 'new' });
        expect(values(m, 'consensus')).toEqual(shownAs(o.consensus));
        expect(m.priceLines).toMatchObject([{ price: 0, lineStyle: 'solid' }]);
        expect(Math.min(strongUp, strongDown)).toBeGreaterThan(0);
        expect(values(m, 'strong-bullish')).toEqual(Array.from(o.bear, (v) => (v > 0 ? v : null)));
        expect(values(m, 'strong-bearish')).toEqual(Array.from(o.bull, (v) => (v < 0 ? v : null)));
        expect(series(m, 'strong-bullish').kind).toBe('circles');
    });
    it('fills between the outer groups on either side of zero', async () => {
        const [bull, bear] = (await chart(ID, bars)).fills;
        expect(bull!.gradient![strongUp]).toEqual({ topValue: o.bull[strongUp], bottomValue: o.bear[strongUp], topColor: tint(INK.up, ALPHA.row), bottomColor: tint(INK.up, 0) });
        expect(bear!.gradient![strongUp]).toBeNull();
        expect(bear!.gradient![strongDown]).toEqual({ topValue: o.bull[strongDown], bottomValue: o.bear[strongDown], topColor: tint(INK.down, 0), bottomColor: tint(INK.down, ALPHA.row) });
        const mixed = o.bear.findIndex((v, i) => v < 0 && o.bull[i]! > 0);
        expect(bull!.gradient![mixed]).toMatchObject({ topValue: o.bull[mixed], bottomValue: 0 });
        expect(bear!.gradient![mixed]).toMatchObject({ topValue: 0, bottomValue: o.bear[mixed] });
    });
    it('keeps the whole area inside the pane, also in a part of the candles', async () => {
        const m = await chart(ID, bars);
        const without = { ...m, series: m.series.filter((s) => s.visible !== false) };
        let cutOff = 0;
        for (const [from, to] of [[0, 399], [0, 40], [strongUp - 10, strongUp + 10], [strongDown - 10, strongDown + 10], [strongUp, strongUp], [350, 420]] as Array<[number, number]>) {
            const scaleOf = (model: IndicatorModel) => computePaneScale([model], bars, false, from, to, null, false, () => 0, { top: 0, bottom: 0 });
            const { min, max } = scaleOf(m);
            const shown = m.fills.flatMap((f) => f.gradient!.slice(from, to + 1)).filter((g) => g !== null);
            expect(shown.length).toBeGreaterThan(0);
            for (const g of shown) {
                expect(g.topValue).toBeLessThanOrEqual(max);
                expect(g.bottomValue).toBeGreaterThanOrEqual(min);
            }
            const old = scaleOf(without);
            if (shown.some((g) => g.topValue > old.max || g.bottomValue < old.min)) cutOff++;
        }
        expect(cutOff).toBeGreaterThan(0); // the lines and points alone do not do it
    });
    it('leaves no other trace of the edges of the area', async () => {
        const m = await chart(ID, bars);
        const edges = m.series.filter((s): s is LineLikeSeries => /:(bull|bear)-(top|base)$/.test(s.id));
        expect(edges).toHaveLength(4);
        for (const e of edges) {
            for (const surface of ['pane', 'legend', 'dataWindow'] as const) expect(seriesShownOn(e, surface)).toBe(false);
            expect(cssRgba(e.style.color)[3]).toBe(0); // no value label on the axis
            expect(e.points.every((p) => p.color === undefined)).toBe(true);
        }
        const engine = new StudyEngine();
        const session = engine.execute({ prepared: await engine.prepare(ID, 'names'), market: { symbol: 'X', timeframe: '60' }, bars, getBars: () => bars, mode: 'static', inputs: { candles: 100 } }, { onModel: () => {} });
        expect((session as unknown as { plotNames(): string[] }).plotNames().map((n) => n.split(': ')[1])).toEqual(['Consensus', 'Strong bullish', 'Strong bearish']);
        session.stop();
    });
    it('uses the settings and the colours of the user', async () => {
        const m = await chart(ID, bars, {
            atrLength: 7, lowestFactor: 2, highestFactor: 4, factorStep: 0.4, smoothing: 2.5, maxPasses: 2, candles: 200,
            bullColor: INK.primary, strongBullColor: INK.secondary, consensusColor: INK.up, bearColor: INK.neutral, strongBearColor: INK.primary,
        });
        expect(values(m, 'consensus')).toEqual(shownAs(computeOscillator(bars, { atrLength: 7, lowest: 2, highest: 4, step: 0.4, smoothing: 2.5, maxPasses: 2, candles: 200 }).consensus));
        expect(['strong-bullish', 'consensus', 'strong-bearish'].map((s) => series(m, s).style.color)).toEqual([INK.secondary, INK.up, INK.primary]);
        expect(m.fills[0]!.gradient!.find((g) => g && g.topValue > g.bottomValue)!.topColor).toBe(tint(INK.primary, ALPHA.row));
        expect(m.fills[1]!.gradient!.find((g) => g && g.topValue > g.bottomValue)!.bottomColor).toBe(tint(INK.neutral, ALPHA.row));
    });
    it('explains a wrong range of factors', async () => {
        await expect(chart(ID, bars, { lowestFactor: 6 })).rejects.toThrow(/lowest factor is above the highest/);
    });
    it('asks for the candles it calculates and those the ATR needs before them', async () => {
        expect(await historyOf(ID)).toBe(10_010);
        expect(await historyOf(ID, { candles: 100, atrLength: 50 })).toBe(150);
        expect(await historyOf(ID, { candles: 50_000 })).toBe(20_000);
    });
    it('gives the same after earlier runs as on a first one', () => expectSameAsFresh(ID, [{ smoothing: 3 }, { factorStep: 0.3 }, { candles: 50 }]), 30_000);
    it('is quick', () => printTiming(ID, [5_000, 10_000, 20_000]), 60_000);
});
