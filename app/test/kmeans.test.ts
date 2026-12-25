import { describe, expect, it } from 'vitest';
import type { OHLCV } from '@vela/plugin';
import { ClosedParts, factorList, groupNumbers, membersOf, overCandles, percentiles, type ClosedPart } from '../src/indicators/kmeans';

function random(seed: number): () => number {
    return () => {
        seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296;
        return seed / 4_294_967_296;
    };
}
const starts = (numbers: number[], at: number[]): number[] => {
    const out = new Float64Array(at.length);
    percentiles(Float64Array.from(numbers), at, out);
    return [...out];
};
const group = (numbers: number[], centres: number[], maxPasses: number) => {
    const c = Float64Array.from(centres);
    const g = new Int32Array(numbers.length);
    groupNumbers(Float64Array.from(numbers), c, maxPasses, g);
    return { centres: [...c], members: centres.map((_, i) => membersOf(g, i)) };
};
/** The rule word for word, every pass run. */
function naive(numbers: number[], start: number[], maxPasses: number, deciding = 3) {
    let centres = start;
    let members: number[][] = [];
    for (let pass = 0; pass < maxPasses + 1; pass++) {
        members = start.map(() => []);
        numbers.forEach((x, i) => {
            const d = centres.map((c) => (Number.isNaN(c) ? Infinity : Math.abs(x - c)));
            const nearest = d.indexOf(Math.min(...d));
            if (d[nearest]! < Infinity) members[nearest]!.push(i);
        });
        const next = members.map((m) => (m.length ? m.reduce((s, i) => s + numbers[i]!, 0) / m.length : NaN));
        if (next.slice(0, deciding).every((c, g) => c === centres[g])) break;
        centres = next;
    }
    return { centres, members };
}

describe('percentiles', () => {
    it('interpolates between neighbours and stops at the ends', () => {
        // 4 numbers: positions 0.5, 1.5, 2.5; 0 % and 100 % lie outside
        expect(starts([40, 10, 30, 20], [25, 50, 75, 0, 100])).toEqual([15, 25, 35, 10, 40]);
        expect(starts([7], [25, 50, 75])).toEqual([7, 7, 7]);
    });
    it('ignores missing values', () => {
        expect(starts([NaN, 40, 10, NaN, 30, 20], [25, 50])).toEqual([15, 25]);
        expect(starts([NaN], [50])).toEqual([NaN]);
        expect(starts([], [50])).toEqual([NaN]);
    });
    it('is the same for short and long lists', () => {
        const r = random(1);
        for (const n of [5, 48, 49, 300]) {
            const v = Array.from({ length: n }, () => Math.round(r() * 100));
            const sorted = v.slice().sort((a, b) => a - b);
            const at = [16, 33, 50, 66, 83];
            const expected = at.map((p) => {
                const pos = Math.min(n - 1, Math.max(0, (p / 100) * n - 0.5));
                const low = sorted[Math.floor(pos)]!;
                return low + ((sorted[Math.ceil(pos)] ?? low) - low) * (pos % 1);
            });
            starts(v, at).forEach((x, i) => expect(x).toBeCloseTo(expected[i]!, 10));
        }
    });
});

describe('grouping', () => {
    it('gives a tie to the first group', () => {
        expect(group([0, 5, 10], [0, 10, 100], 0)).toEqual({ centres: [2.5, 10, NaN], members: [[0, 1], [2], []] });
    });
    it('runs one pass more than the maximum', () => {
        const numbers = [0, 1, 2, 10, 11, 12];
        expect(group(numbers, [0, 1, 2], 0)).toEqual({ centres: [0, 1, 35 / 4], members: [[0], [1], [2, 3, 4, 5]] });
        expect(group(numbers, [0, 1, 2], 1)).toEqual({ centres: [0, 1.5, 11], members: [[0], [1, 2], [3, 4, 5]] });
        expect(group(numbers, [0, 1, 2], 50)).toEqual({ centres: [0, 1.5, 11], members: [[0], [1, 2], [3, 4, 5]] });
    });
    it('a group that lost its centre receives nothing', () => {
        expect(group([1, 1, 1], [1, 1, 1], 5)).toEqual({ centres: [1, NaN, NaN], members: [[0, 1, 2], [], []] });
        expect(group([1, 2], [NaN, NaN, NaN], 5)).toEqual({ centres: [NaN, NaN, NaN], members: [[], [], []] });
        expect(group([], [1, 2, 3], 5).centres).toEqual([NaN, NaN, NaN]);
    });
    it('stops when the first three agree and then keeps the old centres of the others', () => {
        expect(group([0, 10, 20, 31, 33], [0, 10, 20, 30], 9)).toEqual({ centres: [0, 10, 20, 30], members: [[0], [1], [2], [3, 4]] });
    });
    it('does what the rule says, on random numbers, without shortcuts', () => {
        const r = random(2);
        let othersWouldMatter = 0;
        for (let run = 0; run < 3_000; run++) {
            const n = 1 + Math.floor(r() * 40);
            const k = 3 + Math.floor(r() * 8);
            const coarse = r() < 0.5; // many equal numbers: ties and empty groups
            const numbers = Array.from({ length: n }, () => (coarse ? Math.floor(r() * 12) : r() * 100));
            const start = starts(numbers, Array.from({ length: k }, (_, i) => Math.floor(((i + 1) / (k + 1)) * 100)));
            const passes = [0, 1, 2, 5, 60][run % 5]!;
            const expected = naive(numbers, start, passes);
            expect(group(numbers, start, passes)).toEqual(expected);
            if (k > 3 && JSON.stringify(naive(numbers, start, passes, k)) !== JSON.stringify(expected)) othersWouldMatter++;
        }
        expect(othersWouldMatter).toBeGreaterThan(10);
    });
    it('grows for more centres than it has room for', () => {
        const centres = Array.from({ length: 20 }, (_, i) => i);
        expect(group(centres, centres, 3).centres).toEqual(centres);
    });
});

describe('factors', () => {
    it('runs from the lowest to the highest', () => {
        expect(factorList(1, 5, 0.5)).toEqual([1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5]);
        expect(factorList(1, 2, 0.4)).toEqual([1, 1.4, 1.8]);
        expect(factorList(0.1, 0.3, 0.1)).toHaveLength(3);
        expect(factorList(2, 2, 1)).toEqual([2]);
        expect(factorList(2, 5, 0)).toEqual([2]);
    });
    it('says what is wrong', () => {
        expect(() => factorList(5, 1, 0.5)).toThrow(/lowest factor is above the highest/);
        expect(() => factorList(0, 100, 0.001)).toThrow(/larger step/);
    });
});

describe('closed candles', () => {
    const bar = (i: number, close = i): OHLCV => ({ time: i, open: close, high: close + 1, low: close - 1, close });
    /** A running sum of closes, which shows the steps it took. */
    const sum = (bars: OHLCV[], before?: ClosedPart, key = 'k') => {
        const steps: number[] = [];
        const run = overCandles(
            bars,
            key,
            Float64Array.of(0),
            1,
            (i, state, values) => {
                steps.push(i);
                values[0]![i] = state[0]! += bars[i]!.close;
            },
            before,
        );
        return { sums: [...run.values[0]!], steps, closed: run.closed };
    };
    const bars = [1, 2, 3, 4].map((i) => bar(i));
    const first = sum(bars);

    it('repeats only the forming candle, and adds new ones', () => {
        expect(first.sums).toEqual([1, 3, 6, 10]);
        const live = sum([...bars.slice(0, 3), bar(4, 9)], first.closed);
        expect(live).toMatchObject({ sums: [1, 3, 6, 15], steps: [3] });
        const next = sum([...bars.slice(0, 3), bar(4, 7), bar(5)], live.closed);
        expect(next).toMatchObject({ sums: [1, 3, 6, 13, 18], steps: [3, 4] });
        expect(sum([...bars.slice(0, 3), bar(4, 7), bar(5, 0)], next.closed)).toMatchObject({ sums: [1, 3, 6, 13, 13], steps: [4] });
        expect(first.sums).toEqual([1, 3, 6, 10]); // earlier results are not written to
    });
    it('starts over when anything it relies on differs', () => {
        const all = [0, 1, 2, 3];
        expect(sum(bars, first.closed, 'other').steps).toEqual(all);
        for (const field of ['time', 'high', 'low', 'close'] as const) {
            const changed = bars.map((b, i) => (i === 1 ? { ...b, [field]: b[field] + 0.5 } : b));
            expect(sum(changed, first.closed).steps).toEqual(all);
        }
        expect(sum([bar(0), ...bars], first.closed).steps).toHaveLength(5);
        expect(sum(bars.slice(1), first.closed)).toMatchObject({ sums: [2, 5, 9], steps: [0, 1, 2] });
        expect(sum(bars.slice(0, 3), first.closed).steps).toEqual([0, 1, 2]);
    });
    it('handles no candles and one', () => {
        expect(sum([])).toMatchObject({ sums: [], steps: [] });
        const one = sum([bar(1)]);
        expect(sum([bar(1, 5)], one.closed).sums).toEqual([5]);
        expect(sum([bar(1, 5), bar(2)], one.closed).sums).toEqual([5, 7]);
    });
    it('forgets the part not stored for the longest time', () => {
        const parts = new ClosedParts();
        for (let i = 0; i < 16; i++) parts.set(`${i}`, first.closed);
        parts.set('0', first.closed);
        parts.set('16', first.closed);
        expect(parts.get('1')).toBeUndefined();
        expect(parts.get('0')).toBe(first.closed);
    });
});
