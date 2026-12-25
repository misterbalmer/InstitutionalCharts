import { describe, expect, it } from 'vitest';
import type { InputValue, OHLCV } from '@vela/plugin';
import { DARK_CHART } from '@luxalgo/vela-ui/theme';
import { StudyEngine, type Study, type StudyOutput } from '../src/indicators/engine';
import { isPivot, liquidityLines, masterPatterns } from '../src/indicators/master-pattern';
import { ALPHA, INK, tint } from '../src/indicators/style';

const M = 60_000;
const study = ((await new StudyEngine().prepare('master-pattern', 'x')).token as { study: Study }).study;
const defaults = Object.fromEntries(study.inputs.map((i) => [i.key, i.defval]));
const at = (list: Array<[high: number, low: number]>): OHLCV[] => list.map(([high, low], i) => ({ time: i * M, open: low, high, low, close: high, volume: 1 }));
const draw = (bars: OHLCV[], inputs: Record<string, InputValue> = {}): StudyOutput =>
    study.compute({ bars, inputs: { ...defaults, contractionLookback: 1, liquidityLookback: 1, showLiquidity: false, ...inputs }, symbol: 'X', timeframe: '1', series: () => [], source: () => [], theme: DARK_CHART, id: (n) => n });

function randomBars(count: number, seed = 13): OHLCV[] {
    const next = (): number => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
    let price = 100;
    return Array.from({ length: count }, (_, i) => {
        const open = price;
        price = Math.max(20, price + Math.round((next() - 0.5) * 10));
        return { time: i * M, open, high: Math.max(open, price) + Math.round(next() * 3), low: Math.min(open, price) - Math.round(next() * 3), close: price, volume: 1 };
    });
}

// With one candle on both sides: high 120 (1), low 80 (2), lower high 115 (3), higher low 90 (4).
const contraction: Array<[number, number]> = [[100, 95], [120, 95], [110, 80], [115, 96], [105, 90]];
/** Candle 5 confirms the low at 4, which completes the range 90–115. */
const upwards: Array<[number, number]> = [...contraction, [112, 95], [118, 100], [117, 101]];

/** The rules again, with every state looked up in the whole list of swings. */
function reference(bars: OHLCV[], length: number) {
    const swings = (high: boolean) => bars.map((_, i) => i).filter((p) => {
        const v = (i: number): number => (high ? bars[i]!.high : -bars[i]!.low);
        return p >= length && p + length < bars.length && Array.from({ length }, (_, k) => k + 1).every((k) => v(p - k) <= v(p) && v(p + k) < v(p));
    });
    const highs = swings(true);
    const lows = swings(false);
    const out: Array<{ bullish: boolean; top: number; bottom: number; from: number; at: number; lineTo: number; major: boolean }> = [];
    const value = (list: number[], p: number, back: number, of: 'high' | 'low'): number => {
        const known = list.filter((x) => x <= p);
        return known.length > back ? bars[known.at(-1 - back)!]![of] : 0;
    };
    let used = -1;
    for (let p = 0; p + length < bars.length; p++) {
        // The latest contraction since the last breakout. On one candle the high is taken before the low.
        let range: { top: number; bottom: number; from: number } | null = null;
        for (let q = used + 1; q <= p; q++) {
            const rising = (upTo: number): boolean => value(lows, upTo, 0, 'low') > value(lows, upTo, 1, 'low');
            const falling = value(highs, q, 0, 'high') < value(highs, q, 1, 'high');
            if (highs.includes(q) && falling && rising(q - 1)) range = { top: bars[q]!.high, bottom: value(lows, q - 1, 0, 'low'), from: q };
            if (lows.includes(q) && falling && rising(q)) range = { top: value(highs, q, 0, 'high'), bottom: bars[q]!.low, from: q };
        }
        if (!range || range.top <= range.bottom || (bars[p]!.high <= range.top && bars[p]!.low >= range.bottom)) continue;
        out.push({ bullish: bars[p]!.high > range.top, ...range, at: p, lineTo: bars.length - 1, major: false });
        used = p;
    }
    out.forEach((x, i) => {
        const next = out[i + 1]?.at;
        if (next !== undefined) x.lineTo = next;
        // The newest pattern until the next one is known.
        const watched = bars.slice(x.at + length, next === undefined ? undefined : next + length);
        x.major = watched.some((b) => (x.bullish ? b.low < x.bottom : b.high > x.top));
    });
    return out;
}

describe('master pattern', () => {
    it('knows a swing by its neighbours; of equal ones the latest counts', () => {
        const bars = at([[1, 0], [3, 0], [3, 0], [2, 0], [1, 0]]);
        expect([1, 2].map((p) => isPivot(bars, p, 1, true))).toEqual([false, true]);
        expect([0, 4].map((p) => isPivot(bars, p, 1, true))).toEqual([false, false]);
        expect(isPivot(bars, 2, 2, true)).toBe(true);
        expect(isPivot(bars, 2, 3, true)).toBe(false);
    });

    it('finds the breakout from a contraction one lookback later', () => {
        expect(masterPatterns(at(upwards.slice(0, 7)), 1)).toEqual([]);
        expect(masterPatterns(at(upwards), 1)).toEqual([{ bullish: true, top: 115, bottom: 90, from: 4, at: 6, lineTo: 7, major: false }]);
        const downwards = [...contraction, [112, 95], [100, 85], [99, 86]] as Array<[number, number]>;
        expect(masterPatterns(at(downwards), 1)).toMatchObject([{ bullish: false, top: 112, bottom: 90, from: 5, at: 6 }]); // 112 is a new lower high
        const both = [...contraction, [112, 95], [118, 85], [117, 101]] as Array<[number, number]>;
        expect(masterPatterns(at(both), 1)[0]!.bullish).toBe(true);
        const onEdge = [...contraction, [112, 95], [115, 90], [114, 91]] as Array<[number, number]>;
        expect(masterPatterns(at(onEdge), 1)).toEqual([]);
    });

    it('becomes major by the return through the range, from the confirming candle on', () => {
        const major = (...tail: Array<[number, number]>): boolean => masterPatterns(at([...upwards.slice(0, 7), ...tail]), 1)[0]!.major;
        expect(major([117, 90])).toBe(false);
        expect(major([117, 89])).toBe(true);
        expect(major([117, 100], [117, 89], [117, 100])).toBe(true);
    });

    it('needs a new contraction after a breakout', () => {
        const r = masterPatterns(at([...upwards, [130, 100], [131, 101], [132, 102], [133, 103]]), 1);
        expect(r).toHaveLength(1);
        expect(r[0]!.lineTo).toBe(11);
    });

    it('matches an independent calculation', () => {
        for (const length of [1, 2, 3, 5]) {
            const bars = randomBars(600, 13 + length);
            const got = masterPatterns(bars, length);
            expect(got.length).toBeGreaterThan(8);
            expect(got).toEqual(reference(bars, length));
        }
    });

    it('only adds: earlier patterns stay, minor may become major', () => {
        const bars = randomBars(400);
        const full = masterPatterns(bars, 2);
        for (const cut of [90, 201, 333]) {
            const then = masterPatterns(bars.slice(0, cut), 2);
            expect(then.length).toBe(full.filter((p) => p.at + 2 < cut).length);
            then.forEach((p, i) => {
                const { major, lineTo: _, ...rest } = p;
                expect(full[i]).toMatchObject(rest);
                if (major || i < then.length - 1) expect(full[i]!.major).toBe(major);
            });
        }
    });

    it('extends a liquidity line until it is passed or replaced', () => {
        // Swing highs 10 (1) and 9 (5): the first is untouched when the second is known.
        const bars = at([[5, 1], [10, 1], [6, 1], [7, 1], [8, 1], [9, 1], [8, 1], [9, 1], [9.5, 1], [12, 1]]);
        expect(liquidityLines(bars, 1).filter((l) => l.upper)).toEqual([
            { upper: true, price: 10, from: 1, to: 5, touched: false },
            { upper: true, price: 9, from: 5, to: 8, touched: true }, // 9 on candle 7 only reaches it
        ]);
        const lows = at([[20, 9], [20, 5], [20, 8], [20, 5], [20, 4], [20, 7]]);
        expect(liquidityLines(lows.slice(0, 5), 1)).toEqual([{ upper: false, price: 5, from: 1, to: 4, touched: true }]);
        // Passed before the next swing is known: it keeps its end.
        expect(liquidityLines(lows, 1).map((l) => [l.price, l.from, l.to, l.touched])).toEqual([[5, 1, 4, true], [4, 4, 5, false]]);
    });

    it('does not test a line on the candle that confirms it', () => {
        // The high of candle 1 is known on candle 2; the first test is candle 3.
        const [line] = liquidityLines(at([[5, 1], [9, 1], [8, 1], [20, 1]]), 1).filter((l) => l.upper);
        expect(line).toEqual({ upper: true, price: 9, from: 1, to: 3, touched: true });
        expect(liquidityLines(at([[5, 1], [9, 1], [8, 1]]), 1).filter((l) => l.upper)).toEqual([{ upper: true, price: 9, from: 1, to: 2, touched: false }]);
    });
});

describe('master pattern: drawings', () => {
    const minor = at(upwards);
    const major = at([...upwards.slice(0, 7), [117, 80]]);

    it('draws the area and the middle line', () => {
        const out = draw(minor);
        expect(out.boxes!.map((b) => [b.left, b.right, b.top, b.bottom, b.bgColor, b.borderColor])).toEqual([[4 * M, 6 * M, 115, 90, tint(INK.up, ALPHA.zone), undefined]]);
        expect(out.lines!.map((l) => [l.x1, l.x2, l.y1, l.y2, l.color])).toEqual([[6 * M, 7 * M, 102.5, 102.5, INK.up]]);
        expect(draw(major).boxes![0]!.borderColor).toBe(tint(INK.up, ALPHA.border));
    });

    it('draws upper liquidity as resistance and lower as support', () => {
        const lines = draw(randomBars(200), { showLiquidity: true, bullishLine: false, bearishLine: false }).lines!;
        const inks = (side: string) => [...new Set(lines.filter((l) => l.id.startsWith(side)).map((l) => l.color))];
        expect([inks('upper'), inks('lower')]).toEqual([[INK.down], [INK.up]]);
    });

    it('shows minor and major as chosen', () => {
        const count = (bars: OHLCV[], i: Record<string, InputValue>) => [draw(bars, i).boxes!.length, draw(bars, i).lines!.length];
        expect([count(minor, { showMinor: false }), count(major, { showMinor: false })]).toEqual([[0, 0], [1, 1]]);
        expect([count(minor, { showMajor: false }), count(major, { showMajor: false })]).toEqual([[1, 1], [0, 0]]);
        expect(draw(major, { showMinor: false }).boxes![0]!.borderColor).toBeDefined();
        expect([count(minor, { bullishArea: false }), count(minor, { bullishLine: false }), count(minor, { bearishArea: false, bearishLine: false })]).toEqual([[0, 1], [1, 0], [1, 1]]);
    });

    it('every setting has an effect', () => {
        const bars = randomBars(600);
        const look = (i: Record<string, InputValue>): string => JSON.stringify(draw(bars, { showLiquidity: true, ...i }));
        const changes: Array<[string, InputValue]> = [
            ['contractionLookback', 3], ['showMajor', false], ['showMinor', false], ['bullishArea', false], ['bullishLine', false], ['bearishArea', false], ['bearishLine', false],
            ['showLiquidity', false], ['liquidityLookback', 10], ['bullishColor', INK.primary], ['bearishColor', INK.primary], ['upperColor', INK.primary], ['lowerColor', INK.primary],
        ];
        for (const [key, value] of changes) expect(look({ [key]: value }) !== look({}), key).toBe(true);
        expect(changes.map((c) => c[0])).toEqual(study.inputs.map((i) => i.key));
    });

    it('keeps the newest 500 areas and lines, oldest first, uniquely named', () => {
        const out = draw(randomBars(20_000), { showLiquidity: true });
        expect([out.boxes!.length, out.lines!.length]).toEqual([500, 500]);
        expect(out.lines!.every((l, i) => i === 0 || l.x1 >= out.lines![i - 1]!.x1)).toBe(true);
        const ids = [...out.boxes!, ...out.lines!].map((x) => x.id);
        expect(new Set(ids).size).toBe(1_000);
        expect(study.history!(defaults, '1')).toBe(5_000);
    });

    it('copes with too few candles', () => {
        for (const bars of [[], minor.slice(0, 1), minor.slice(0, 2)]) expect(draw(bars, { showLiquidity: true })).toEqual({ boxes: [], lines: [] });
    });

    it('is fast', () => {
        for (const count of [5_000, 20_000]) {
            const bars = randomBars(count);
            const times = Array.from({ length: 15 }, () => {
                const t = performance.now();
                draw(bars, { contractionLookback: 3, liquidityLookback: 20, showLiquidity: true });
                return performance.now() - t;
            }).sort((a, b) => a - b);
            console.log(`master-pattern ${count}: ${times[7]!.toFixed(1)} ms`);
        }
    });
});
