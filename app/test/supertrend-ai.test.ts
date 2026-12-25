import { describe, expect, it } from 'vitest';
import type { OHLCV } from '@vela/plugin';
import { inputVisible } from '@vela/core/model/inputs';
import { StudyEngine } from '../src/indicators/engine';
import { INK, tint } from '../src/indicators/style';
import { computeSuperTrend, type SuperTrendSettings } from '../src/indicators/supertrend-ai';
import { HOUR, candles, chart, expectSameAsFresh, historyOf, printTiming, series } from './clustering-helpers';

const ID = 'supertrend-ai';
const defaults: SuperTrendSettings = { atrLength: 10, lowest: 1, highest: 5, step: 0.5, memory: 10, follow: 'Best', maxPasses: 1000, candles: 10_000 };

interface Track {
    factor: number;
    upper: number;
    lower: number;
    trend: number;
    performance: number;
    stop: number;
}

/** The rules word for word, with an object per factor. */
function naive(bars: OHLCV[], s: SuperTrendSettings) {
    const close = (i: number): number => bars[i]!.close;
    const tr = bars.map((b, i) => (i ? Math.max(b.high, close(i - 1)) - Math.min(b.low, close(i - 1)) : b.high - b.low));
    const averaged = (v: number[], n: number, alpha: number): number[] => {
        let a = NaN;
        return v.map((x, i) => (a = i + 1 < n ? NaN : i + 1 === n ? v.slice(0, n).reduce((p, q) => p + q, 0) / n : a + alpha * (x - a)));
    };
    const atr = averaged(tr, s.atrLength, 1 / s.atrLength);
    const n = Math.floor(s.memory);
    const moves = [NaN, ...averaged(bars.slice(1).map((b, i) => Math.abs(b.close - close(i))), n, 2 / (n + 1))];
    const tracks: Track[] = [];
    for (let f = s.lowest; f <= s.highest + 1e-9; f += s.step) tracks.push({ factor: f, upper: NaN, lower: NaN, trend: 0, performance: 0, stop: NaN });
    const final = { factor: NaN, upper: NaN, lower: NaN, trend: 0, average: NaN };
    let groups: Array<{ centre: number; members: Track[] }> = [];
    const rows = bars.map((b, i) => {
        const none = [NaN, NaN, NaN, NaN, NaN];
        if (Number.isNaN(atr[i]!)) return none;
        const mid = (b.high + b.low) / 2;
        const before = i ? close(i - 1) : NaN;
        for (const t of tracks) {
            const { upper, lower } = t; // missing at first: every comparison is false
            t.trend = b.close > upper ? 1 : b.close < lower ? 0 : t.trend;
            const up = mid + atr[i]! * t.factor;
            const down = mid - atr[i]! * t.factor;
            t.upper = before < upper ? Math.min(up, upper) : up;
            t.lower = before > lower ? Math.max(down, lower) : down;
            const side = Number.isNaN(t.stop) ? 0 : Math.sign(before - t.stop);
            t.performance += (2 / (s.memory + 1)) * ((side ? (b.close - before) * side : 0) - t.performance);
            t.stop = t.trend ? t.lower : t.upper;
        }
        if (i < bars.length - s.candles - 1) return none;
        const sorted = tracks.map((t) => t.performance).sort((p, q) => p - q);
        groups = [0.25, 0.5, 0.75].map((p) => {
            const pos = Math.min(sorted.length - 1, Math.max(0, p * sorted.length - 0.5));
            const low = sorted[Math.floor(pos)]!;
            return { centre: low + ((sorted[Math.floor(pos) + 1] ?? low) - low) * (pos % 1), members: [] };
        });
        for (let pass = 0; pass <= Math.min(s.maxPasses, 60); pass++) {
            for (const g of groups) g.members = [];
            for (const t of tracks) {
                const d = groups.map((g) => (Number.isNaN(g.centre) ? Infinity : Math.abs(t.performance - g.centre)));
                groups[d.indexOf(Math.min(...d))]!.members.push(t);
            }
            for (const g of groups) g.centre = g.members.reduce((p, t) => p + t.performance, 0) / g.members.length;
        }
        const { members } = groups[{ Worst: 0, Average: 1, Best: 2 }[s.follow]]!;
        if (members.length) final.factor = members.reduce((p, t) => p + t.factor, 0) / members.length;
        if (Number.isNaN(final.factor)) return none;
        const performance = members.length ? members.reduce((p, t) => p + t.performance, 0) / members.length : 0;
        const strength = moves[i]! > 0 ? Math.max(performance, 0) / moves[i]! : 0;
        const { upper, lower } = final;
        const up = mid + atr[i]! * final.factor;
        const down = mid - atr[i]! * final.factor;
        final.upper = before < upper ? Math.min(up, upper) : up;
        final.lower = before > lower ? Math.max(down, lower) : down;
        final.trend = b.close > final.upper ? 1 : b.close < final.lower ? 0 : final.trend;
        const stop = final.trend ? final.lower : final.upper;
        final.average = Number.isNaN(final.average) ? stop : final.average + strength * (stop - final.average);
        return [stop, final.trend, final.average, strength, final.factor];
    });
    return { rows, groups };
}
const rowsOf = (bars: OHLCV[], s: SuperTrendSettings): number[][] => {
    const r = computeSuperTrend(bars, s);
    return bars.map((_, i) => [r.stop[i]!, r.trend[i]!, r.average[i]!, r.strength[i]!, r.factor[i]!]);
};

describe('SuperTrend AI, calculation', () => {
    const b = (i: number, high: number, low: number, close: number): OHLCV => ({ time: i * HOUR, open: close, high, low, close, volume: 1 });
    /** The factor 1 alone is in the first group, so 'Worst' follows it from the first candle on. */
    const one: SuperTrendSettings = { ...defaults, atrLength: 1, step: 0, memory: 3, follow: 'Worst' };

    it('goes through the steps in order', () => {
        const bars = [
            // Factor: mid 10, bands 12 / 8, close = mid: falling, stop 12, performance 0.
            // Final:  the same. No average move yet: strength 0. Average = 12.
            b(0, 11, 9, 10),
            // Factor: 13 against the previous 12: rising. mid 12, range 4: upper min(16, 12) = 12, lower max(8, 8) = 8.
            //         Performance: 3 × sign(10 − 12) = −3, half of it: −1.5. Stop 8.
            // Final:  13 > 12: rising, stop 8. Strength max(−1.5, 0) = 0: the average stays.
            b(1, 14, 10, 13),
            // Factor: mid 14, range 2: previous close 13 is above 12: upper 16; lower max(12, 8) = 12. Rising, stop 12.
            //         Performance: 2 × sign(13 − 8) = 2: −1.5 + (2 + 1.5) / 2 = 0.25.
            // Final:  the same. The average move has only two of its three values: strength 0.
            b(2, 15, 13, 15),
            // Factor: mid 15, range 2: upper min(17, 16) = 16; lower max(13, 12) = 13. Performance 1 × 1: 0.625.
            // Final:  stop 13; average move (3 + 2 + 1) / 3 = 2: strength 0.3125; average 12 + 0.3125 × 1.
            b(3, 16, 14, 16),
        ];
        expect(rowsOf(bars, one)).toEqual([
            [12, 0, 12, 0, 1],
            [8, 1, 12, 0, 1],
            [12, 1, 12, 0, 1],
            [13, 1, 12.3125, 0.3125, 1],
        ]);
        expect(computeSuperTrend(bars, one).groups).toEqual([
            { name: 'Best', factors: [], dispersion: NaN },
            { name: 'Average', factors: [], dispersion: NaN },
            { name: 'Worst', factors: [1], dispersion: 0 },
        ]);
        // Nothing to follow in a group that never had a member.
        expect(rowsOf(bars, { ...one, follow: 'Best' }).flat().every(Number.isNaN)).toBe(true);
    });
    it('starts with the raw bands and without a trend', () => {
        const bars = [
            b(0, 11, 9, 9), // no ATR yet
            // Range max(4, 14 − 9) = 5, ATR (2 + 5) / 2 = 3.5, mid 12: bands 15.5 / 8.5 although the previous
            // close is below the mid, and still falling although the close is above it. Stop and average 15.5.
            b(1, 14, 10, 13),
            // Range 17 − 13 = 4, ATR (3.5 + 4) / 2 = 3.75, mid 16: raw 19.75 / 12.25.
            // Previous close 13: upper min(19.75, 15.5) = 15.5, lower max(12.25, 8.5) = 12.25; 17 > 15.5: rising.
            // Performance 4 × sign(13 − 15.5) / 2 = −2: strength 0, the average stays.
            b(2, 17, 15, 17),
        ];
        expect(rowsOf(bars, { ...one, atrLength: 2 })).toEqual([
            [NaN, NaN, NaN, NaN, NaN],
            [15.5, 0, 15.5, 0, 1],
            [12.25, 1, 15.5, 0, 1],
        ]);
        expect(computeSuperTrend(bars, { ...one, atrLength: 2 }).closed.state.slice(5)).toEqual(Float64Array.of(15.5, 8.5, 0, 0, 15.5)); // the factor itself, after the first of them
    });
    it('equals a plain calculation', () => {
        const cases: Array<Partial<SuperTrendSettings>> = [
            {}, { follow: 'Average' }, { follow: 'Worst' }, { atrLength: 1 }, { memory: 2 }, { memory: 25.7 }, { maxPasses: 0 }, { maxPasses: 1 }, { candles: 40 }, { lowest: 0, highest: 3, step: 0.25 },
        ];
        cases.forEach((c, seed) => {
            const bars = candles(300, seed + 1);
            const s = { ...defaults, ...c };
            const expected = naive(bars, s);
            rowsOf(bars, s).forEach((row, i) =>
                row.forEach((v, j) => (Number.isNaN(expected.rows[i]![j]!) ? expect(v).toBeNaN() : expect(v).toBeCloseTo(expected.rows[i]![j]!, 7))),
            );
            const { groups } = computeSuperTrend(bars, s);
            expect(groups.map((g) => g.name)).toEqual(['Best', 'Average', 'Worst']);
            groups.forEach((g, k) => {
                const { members, centre } = expected.groups[2 - k]!;
                expect(g.factors).toHaveLength(members.length);
                members.forEach((t, m) => expect(g.factors[m]).toBeCloseTo(t.factor, 9));
                if (members.length) expect(g.dispersion).toBeCloseTo(members.reduce((p, t) => p + Math.abs(t.performance - centre), 0) / members.length, 9);
            });
        });
    });
    it('every setting counts', () => {
        const bars = candles(300, 4);
        const base = JSON.stringify(rowsOf(bars, defaults));
        const others: Array<Partial<SuperTrendSettings>> = [{ atrLength: 11 }, { lowest: 0.5 }, { highest: 6 }, { step: 0.4 }, { memory: 10.5 }, { follow: 'Average' }, { follow: 'Worst' }, { maxPasses: 0 }, { candles: 50 }];
        for (const s of others) expect(JSON.stringify(rowsOf(bars, { ...defaults, ...s })), JSON.stringify(s)).not.toBe(base);
        expect(rowsOf(bars, { ...defaults, candles: 50 }).filter((r) => Number.isFinite(r[0]!))).toHaveLength(51);
    });
    it('does not change what it showed', () => {
        const bars = candles(200, 6);
        const all = rowsOf(bars, defaults);
        for (const n of [1, 9, 10, 11, 90, 199]) expect(rowsOf(bars.slice(0, n), defaults)).toEqual(all.slice(0, n));
    });
    it('stays finite on candles that do not move', () => {
        const still = Array.from({ length: 60 }, (_, i) => b(i, 10, 10, 10));
        // Every performance is 0: all factors are in the first group, their mean is 3.
        expect(rowsOf(still, { ...defaults, follow: 'Worst' }).at(-1)).toEqual([10, 0, 10, 0, 3]);
        expect(rowsOf(still, defaults).flat().every(Number.isNaN)).toBe(true);
    });
    it('has nothing to say about too few candles', () => {
        expect(computeSuperTrend([], defaults).stop).toHaveLength(0);
        expect(computeSuperTrend(candles(9), defaults).groups).toEqual([]);
    });
});

describe('SuperTrend AI, on the chart', () => {
    const bars = candles(400, 4);
    const r = computeSuperTrend(bars, defaults);
    const start = r.stop.findIndex(Number.isFinite);
    const flips = bars.flatMap((_, i) => (i > start && r.trend[i] !== r.trend[i - 1] ? [i] : []));

    it('draws the stop in the colour of the trend, with a gap where it turns', async () => {
        const stop = series(await chart(ID, bars), 'stop');
        expect(stop.style.width).toBe(2);
        expect(flips.length).toBeGreaterThan(4);
        stop.points.forEach((p, i) => {
            expect(p.value).toBe(i < start || flips.includes(i) ? null : r.stop[i]);
            if (i >= start) expect(p.color).toBe(r.trend[i] === 1 ? INK.up : INK.down);
        });
    });
    it('draws the average by the side of the close, with a gap where it crosses', async () => {
        const average = series(await chart(ID, bars), 'average');
        expect(average.style.width).toBe(1);
        const above = (i: number): boolean => bars[i]!.close > r.average[i]!;
        let gaps = 0;
        average.points.forEach((p, i) => {
            if (i < start) return;
            const crossed = i > start && above(i) !== above(i - 1);
            if (crossed) gaps++;
            expect(p.value).toBe(crossed ? null : r.average[i]);
            expect(p.color).toBe(tint(above(i) ? INK.up : INK.down, 0.5));
        });
        expect(gaps).toBeGreaterThan(2);
    });
    it('colours the candles by strength', async () => {
        const m = await chart(ID, bars);
        expect(m.barColors).toHaveLength(bars.length - start);
        const weak = r.strength.findIndex((v) => v === 0);
        const strong = r.strength.findIndex((v) => v > 0.3 && v < 1);
        const colour = (i: number): string => m.barColors!.find((c) => c.time === bars[i]!.time)!.color;
        const ink = (i: number): string => (r.trend[i] === 1 ? INK.up : INK.down);
        expect(colour(weak)).toBe(tint(ink(weak), 0.2));
        expect(colour(strong)).toBe(tint(ink(strong), 0.2 + 0.8 * r.strength[strong]!));
        expect((await chart(ID, bars, { colorCandles: false })).barColors).toBeUndefined();
    });
    it('marks every turn at the stop', async () => {
        const m = await chart(ID, bars);
        expect(m.labels!.map((l) => [l.x, l.y, l.style, l.text, l.color])).toEqual(
            flips.map((i) => [bars[i]!.time, r.stop[i], r.trend[i] === 1 ? 'label_up' : 'label_down', String(Math.floor(r.strength[i]! * 10)), r.trend[i] === 1 ? INK.up : INK.down]),
        );
        expect(m.labels!.every((l) => l.tooltip!.includes(`strength ${l.text}`))).toBe(true);
        expect((await chart(ID, bars, { showSignals: false })).labels).toEqual([]);
    });
    it('lists the groups of the last candle', async () => {
        const cells = async (from: OHLCV[], inputs = {}): Promise<string[][]> => (await chart(ID, from, inputs)).tables![0]!.cells.map((row) => row.map((c) => c!.text ?? ''));
        const text = await cells(bars);
        expect(text[0]).toEqual(['Group', 'Size', 'Dispersion', 'Factors']);
        expect(text.slice(1)).toEqual(r.groups.map((g) => [g.name, String(g.factors.length), g.factors.length ? String(Number(g.dispersion.toFixed(4))) : '–', g.factors.join(', ')]));
        const listed = text.slice(1).flatMap((row) => row[3]!.split(', '));
        expect(listed.map(Number).sort((p, q) => p - q)).toEqual([1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5]);
        expect((await cells(bars, { factorStep: 0, follow: 'Worst' })).slice(1)).toEqual([['Best', '0', '–', ''], ['Average', '0', '–', ''], ['Worst', '1', '0', '1']]);
        expect((await cells(bars, { lowestFactor: 0.1, highestFactor: 0.3, factorStep: 0.1 })).slice(1).map((row) => row[3]).join()).not.toMatch(/\d{5}/);

        expect((await chart(ID, bars)).tables![0]!.position).toBe('bottom_right');
        const moved = (await chart(ID, bars, { tablePosition: 'Top Left', tableSize: 'Large' })).tables![0]!;
        expect([moved.position, moved.cells[0]![0]!.textSize]).toEqual(['top_left', 'large']);
        expect((await chart(ID, bars, { showDashboard: false })).tables).toBeUndefined();
        expect((await chart(ID, candles(5))).tables).toBeUndefined();
    });
    it('uses the settings and the colours of the user', async () => {
        const m = await chart(ID, bars, {
            atrLength: 7, lowestFactor: 2, highestFactor: 4, factorStep: 0.4, memory: 6.5, follow: 'Average', maxPasses: 2, candles: 200,
            fallingColor: INK.primary, risingColor: INK.secondary, averageFallingColor: INK.neutral, averageRisingColor: INK.primary,
        });
        const own = computeSuperTrend(bars, { atrLength: 7, lowest: 2, highest: 4, step: 0.4, memory: 6.5, follow: 'Average', maxPasses: 2, candles: 200 });
        const drawn = series(m, 'stop').points.flatMap((p, i) => (p.value === null ? [] : [[i, p.value, p.color]]));
        expect(drawn.length).toBeGreaterThan(150);
        expect(drawn).toEqual(drawn.map(([i]) => [i, own.stop[Number(i)], own.trend[Number(i)] === 1 ? INK.secondary : INK.primary]));
        const averageInks = series(m, 'average').points.flatMap((p) => (p.value === null ? [] : [p.color]));
        expect(new Set(averageInks)).toEqual(new Set([tint(INK.neutral, 0.5), tint(INK.primary, 0.5)]));
        expect(new Set(m.labels!.map((l) => l.color))).toEqual(new Set([INK.primary, INK.secondary]));
    });
    it('announces a turn once its candle has closed', async () => {
        const engine = new StudyEngine();
        const prepared = await engine.prepare(ID, 'alerts');
        const at = flips.find((i) => i > 100)!;
        const shown = bars.slice(0, at);
        const alerts: string[] = [];
        const session = engine.execute(
            { prepared, market: { symbol: 'X', timeframe: '60' }, bars: shown, getBars: () => shown, mode: 'static', inputs: { alerts: 'Trend turns up, Trend turns down' } },
            { onModel: () => {}, onAlert: (a) => alerts.push(`${a.id}@${a.time}`) },
        );
        const run = (): void => (session as unknown as { run(): void }).run();
        await new Promise((res) => setTimeout(res, 0));
        shown.push(bars[at]!);
        run();
        expect(alerts).toEqual([]);
        shown.push(bars[at + 1]!);
        run();
        run();
        session.stop();
        expect(alerts).toEqual([`${r.trend[at] === 1 ? 'up' : 'down'}@${bars[at]!.time}`]);
    });
    it('explains a wrong range of factors', async () => {
        await expect(chart(ID, bars, { lowestFactor: 6 })).rejects.toThrow(/lowest factor is above the highest/);
    });
    it('asks for the candles it calculates and those the averages need before them', async () => {
        expect(await historyOf(ID)).toBe(10_011); // the average move starts one candle later than the ATR
        expect(await historyOf(ID, { candles: 100, atrLength: 50 })).toBe(150);
        expect(await historyOf(ID, { candles: 100, memory: 60.5 })).toBe(161);
        expect(await historyOf(ID, { candles: 50_000 })).toBe(20_000);
    });
    it('hides the settings of a dashboard that is off', async () => {
        const { inputs } = await new StudyEngine().prepare(ID, 'settings');
        const shown = (showDashboard: boolean): string[] => inputs.filter((i) => inputVisible(i.when, { showDashboard })).map((i) => i.key);
        expect(shown(true).filter((k) => !shown(false).includes(k))).toEqual(['tablePosition', 'tableSize']);
    });
    it('gives the same after earlier runs as on a first one', () => expectSameAsFresh(ID, [{}, { factorStep: 0.3, follow: 'Worst' }, { candles: 50 }]), 30_000);
    it('is quick', () => printTiming(ID, [5_000, 10_000, 20_000]), 60_000);
});
