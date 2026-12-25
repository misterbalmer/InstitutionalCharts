// One-dimensional grouping, the percentiles it starts from, and a loop over the candles that
// does not repeat the closed ones. Shared by the three clustering indicators.
import type { OHLCV } from '@vela/plugin';

// Working space: these functions run for thousands of candles, so nothing is allocated per call.
let sums = new Float64Array(16);
let counts = new Int32Array(16);
let sorted = new Float64Array(64);

/** Below this many numbers insertion beats the built-in sort. */
const FEW = 48;

/** Percentiles of `numbers` (missing ones ignored) at the percentages `at`, into `out`. */
export function percentiles(numbers: Float64Array, at: ArrayLike<number>, out: Float64Array): void {
    if (sorted.length < numbers.length) sorted = new Float64Array(numbers.length * 2);
    const v = sorted;
    const insert = numbers.length <= FEW;
    let n = 0;
    for (let i = 0; i < numbers.length; i++) {
        const x = numbers[i]!;
        if (x !== x) continue;
        let j = n++;
        if (insert) for (; j > 0 && v[j - 1]! > x; j--) v[j] = v[j - 1]!;
        v[j] = x;
    }
    if (!insert) v.subarray(0, n).sort();
    for (let k = 0; k < out.length; k++) {
        const pos = Math.max(0, Math.min(n - 1, (at[k]! / 100) * n - 0.5));
        const low = Math.floor(pos);
        const a = v[low]!;
        out[k] = n === 0 ? NaN : low + 1 < n ? a + (v[low + 1]! - a) * (pos - low) : a;
    }
}

/** Groups `numbers` around `centres`, which hold the starting centres and receive the final ones
 *  (NaN = no centre). `group` receives the group of every number in the last pass, -1 for none.
 *  Only the first three centres decide when to stop, also when there are more. */
export function groupNumbers(numbers: Float64Array, centres: Float64Array, maxPasses: number, group: Int32Array): void {
    const n = numbers.length;
    const k = centres.length;
    if (sums.length < k) {
        sums = new Float64Array(k);
        counts = new Int32Array(k);
    }
    for (let pass = 0; pass <= maxPasses; pass++) {
        for (let g = 0; g < k; g++) sums[g] = counts[g] = 0;
        for (let i = 0; i < n; i++) {
            const x = numbers[i]!;
            let nearest = -1;
            let distance = Infinity;
            for (let g = 0; g < k; g++) {
                const d = Math.abs(x - centres[g]!);
                if (d < distance) {
                    distance = d;
                    nearest = g;
                }
            }
            group[i] = nearest;
            if (nearest >= 0) {
                sums[nearest]! += x;
                counts[nearest]!++;
            }
        }
        let settled = true;
        let repeats = true; // nothing can change any more, also while a missing centre keeps it from settling
        for (let g = 0; g < k; g++) {
            const old = centres[g]!;
            const mean = (sums[g] = counts[g] ? sums[g]! / counts[g]! : NaN);
            if (mean === old) continue;
            if (g < 3) settled = false;
            if (mean === mean || old === old) repeats = false;
        }
        if (settled || repeats) return;
        for (let g = 0; g < k; g++) centres[g] = sums[g]!;
    }
}

/** Indexes of the numbers in group `g`. */
export function membersOf(group: Int32Array, g: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < group.length; i++) if (group[i] === g) out.push(i);
    return out;
}

const MAX_FACTORS = 1_000;

/** SuperTrend factors from `lowest` to `highest`; step 0 means the lowest alone. */
export function factorList(lowest: number, highest: number, step: number): number[] {
    if (lowest > highest) throw new Error('The lowest factor is above the highest: lower it or raise the highest factor.');
    // The margin keeps 0.1 to 0.3 by 0.1 at three factors in spite of binary fractions.
    const count = step > 0 ? Math.floor((highest - lowest) / step + 1e-9) + 1 : 1;
    if (count > MAX_FACTORS) throw new Error(`These settings give more than ${MAX_FACTORS} factors: use a larger step or a smaller range.`);
    return Array.from({ length: count }, (_, i) => lowest + i * step);
}

/** Everything a run found up to its last closed candle, for the next run to continue from. */
export interface ClosedPart {
    key: string;
    /** Time, high, low and close of every closed candle. */
    candles: Float64Array;
    state: Float64Array;
    values: Float64Array[];
}

const FIELDS = 4;

/** Runs `step` for every candle: it reads and updates `state` and fills `values[column][i]`
 *  (NaN = nothing). It may look at candles up to `i` only. With `before`, the closed part of an
 *  earlier run, the candles that part covers are skipped, but only after comparing every one of
 *  them; `key` must name all else the outcome depends on. */
export function overCandles(
    bars: readonly OHLCV[],
    key: string,
    initial: Float64Array,
    columns: number,
    step: (i: number, state: Float64Array, values: Float64Array[]) => void,
    before?: ClosedPart,
): { values: Float64Array[]; closed: ClosedPart } {
    const last = bars.length - 1;
    const known = before && before.key === key && covers(before.candles, bars) ? before : undefined;
    const from = known ? known.candles.length / FIELDS : 0;
    const state = (known?.state ?? initial).slice();
    const values = Array.from({ length: columns }, (_, c) => {
        const v = new Float64Array(bars.length).fill(NaN);
        if (known) v.set(known.values[c]!);
        return v;
    });
    let closed: ClosedPart = known ?? { key, candles: new Float64Array(0), state, values };
    for (let i = from; i <= last; i++) {
        if (i === last && from !== last) closed = { key, candles: pack(bars, last), state: state.slice(), values: values.map((v) => v.slice(0, last)) };
        step(i, state, values);
    }
    return { values, closed };
}

function pack(bars: readonly OHLCV[], count: number): Float64Array {
    const out = new Float64Array(count * FIELDS);
    for (let i = 0, j = 0; i < count; i++) {
        const b = bars[i]!;
        out[j++] = b.time;
        out[j++] = b.high;
        out[j++] = b.low;
        out[j++] = b.close;
    }
    return out;
}

function covers(candles: Float64Array, bars: readonly OHLCV[]): boolean {
    const count = candles.length / FIELDS;
    if (count === 0 || count >= bars.length) return false;
    for (let i = 0, j = 0; i < count; i++, j += FIELDS) {
        const b = bars[i]!;
        if (b.time !== candles[j] || b.high !== candles[j + 1] || b.low !== candles[j + 2] || b.close !== candles[j + 3]) return false;
    }
    return true;
}

/** The closed parts of the indicators on the charts. A lost one only costs a full run. */
export class ClosedParts {
    private readonly parts = new Map<string, ClosedPart>();

    get(key: string): ClosedPart | undefined {
        return this.parts.get(key);
    }

    set(key: string, part: ClosedPart): void {
        this.parts.delete(key);
        this.parts.set(key, part);
        if (this.parts.size > 16) this.parts.delete([...this.parts.keys()][0]!);
    }
}