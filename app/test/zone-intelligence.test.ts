import { describe, expect, it } from 'vitest';
import type { OHLCV } from '@vela/plugin';
import { computeZones, type Zone, type ZoneSettings } from '../src/indicators/zone-intelligence';

const S: ZoneSettings = { showDemand: true, showSupply: true, minCandles: 2, maxZones: 5, removeAfter: 3, maxHeightAtr: 2, trim: false, warmup: 15 };
const c = (open: number, high: number, low: number, close: number): Omit<OHLCV, 'time'> => ({ open, high, low, close, volume: 1 });
const at = (list: Array<Omit<OHLCV, 'time'>>): OHLCV[] => list.map((b, i) => ({ ...b, time: i * 60_000 }));
/** 20 flat candles (range 2, open = close: no run), then the given ones. */
const after = (...tail: Array<Omit<OHLCV, 'time'>>): OHLCV[] => at([...Array.from({ length: 20 }, () => c(100, 101, 99, 100)), ...tail]);
const zones = (bars: OHLCV[], s: Partial<ZoneSettings> = {}): Zone[] => computeZones(bars, bars.length, { ...S, ...s });

// A falling base candle, then two rising ones; the second leaves a gap above the base.
const base = c(100, 100.5, 98.5, 99);
const rise = [c(99, 101.5, 99, 101), c(101, 104, 100.8, 103.5)];

/** A line-by-line transcription of the reference's per-bar rules, looking back with [k]. */
function reference(bars: OHLCV[], s: ZoneSettings): Zone[] {
    const lists: Record<'demand' | 'supply', Zone[]> = { demand: [], supply: [] };
    for (let n = 0; n < bars.length; n++) {
        const o = (k: number) => bars[n - k]!.open, h = (k: number) => bars[n - k]!.high, l = (k: number) => bars[n - k]!.low, cl = (k: number) => bars[n - k]!.close;
        let atr = NaN;
        const tr = (j: number) => (j === 0 ? bars[0]!.high - bars[0]!.low : Math.max(bars[j]!.high, bars[j - 1]!.close) - Math.min(bars[j]!.low, bars[j - 1]!.close));
        for (let j = 13; j <= n; j++) atr = j === 13 ? Array.from({ length: 14 }, (_, q) => tr(q)).reduce((a, b) => a + b) / 14 : (atr * 13 + tr(j)) / 14;
        const make = (side: 'demand' | 'supply') => {
            const bull = side === 'demand';
            let run = 0;
            while (run < 50 && n > run && (bull ? cl(run) > o(run) : cl(run) < o(run))) run++;
            let gap = false;
            if (n > run - 1 + 5) for (let k = 0; k <= run - 1; k++) if (bull ? l(k) > h(k + 2) : h(k) < l(k + 2)) gap = true;
            const body = Math.abs(cl(0) - o(0)) / (h(0) - l(0)) >= 0.35;
            if (!((bull ? s.showDemand : s.showSupply) && run >= s.minCandles && run < 50 && n > run && gap && body && n > s.warmup)) return;
            let top = bull ? cl(run) : h(run), bot = bull ? l(run) : cl(run);
            if (s.trim && bull) bot = Math.max(bot, top - s.maxHeightAtr * atr);
            if (s.trim && !bull) top = Math.min(top, bot + s.maxHeightAtr * atr);
            if (Number.isNaN(atr) || !(s.trim || top - bot <= s.maxHeightAtr * atr)) return;
            const list = lists[side];
            if (list.some((z) => z.valid && top >= z.low && bot <= z.high)) return;
            list.unshift({ side, high: top, low: bot, left: n - run, right: n, valid: true });
            if (list.filter((z) => z.valid).length > s.maxZones) for (let k = list.length - 1; k >= 0; k--) if (list[k]!.valid) { list.splice(k, 1); break; }
        };
        make('demand');
        make('supply');
        for (const side of ['demand', 'supply'] as const) {
            const list = lists[side];
            for (let k = list.length - 1; k >= 0; k--) {
                const z = list[k]!;
                if (z.valid) {
                    z.right = n + 1;
                    if (side === 'demand' ? cl(0) < z.low : cl(0) > z.high) z.valid = false;
                } else if (n - z.right >= s.removeAfter) list.splice(k, 1);
            }
        }
    }
    return [...lists.demand, ...lists.supply];
}

describe('zone intelligence', () => {
    it('marks the candle before a gapping rise: its close down to its low', () => {
        expect(zones(after(base, ...rise))).toEqual([{ side: 'demand', high: 99, low: 98.5, left: 20, right: 23, valid: true }]);
    });

    it('needs the gap, the run length and the warm-up', () => {
        expect(zones(after(base, rise[0]!, c(101, 104, 100.4, 103.5)))).toEqual([]);
        expect(zones(after(base, ...rise), { minCandles: 3 })).toEqual([]);
        expect(zones(after(base, ...rise), { warmup: 22 })).toEqual([]);
        expect(zones(after(base, ...rise), { showDemand: false })).toEqual([]);
    });

    it('breaks on a close through the zone, not on a wick, and is removed later', () => {
        const wick = c(103, 103, 98, 103);
        const through = c(103, 103, 98, 98.2);
        const flat = c(98, 98.5, 97.5, 98);
        expect(zones(after(base, ...rise, wick))[0]!.valid).toBe(true);
        expect(zones(after(base, ...rise, through))[0]).toMatchObject({ valid: false, right: 24 });
        expect(zones(after(base, ...rise, through, flat, flat, flat))).toHaveLength(1);
        expect(zones(after(base, ...rise, through, flat, flat, flat, flat))).toHaveLength(0);
    });

    it('skips a zone that is too tall, or trims its wick side', () => {
        const tall = c(100, 100.5, 90, 99);
        const bars = after(tall, ...rise);
        expect(zones(bars)).toEqual([]);
        const [z] = zones(bars, { trim: true });
        expect(z!.high).toBe(99);
        expect(z!.low).toBeGreaterThan(90);
    });

    it('matches a literal transcription of the reference on 40 random markets', () => {
        let seed = 7;
        const rnd = (): number => ((seed = (seed * 48271) % 2147483647) / 2147483647);
        let compared = 0;
        for (let m = 0; m < 40; m++) {
            let p = 100;
            const bars = at(Array.from({ length: 400 }, () => {
                const open = p + (rnd() - 0.5) * 0.3;
                const close = open + (rnd() - 0.5) * 3;
                p = close;
                return c(open, Math.max(open, close) + rnd() * 0.5, Math.min(open, close) - rnd() * 0.5, close);
            }));
            const s: ZoneSettings = { ...S, minCandles: 2 + (m % 3), maxZones: 4 + (m % 4), removeAfter: 1 + (m % 12), maxHeightAtr: 0.5 + (m % 5) * 0.5, trim: m % 2 === 1, warmup: m % 60 };
            const round = (z: Zone) => ({ ...z, high: z.high.toFixed(8), low: z.low.toFixed(8) });
            for (const n of [120, 250, 400]) {
                const mine = computeZones(bars, n, s).map(round);
                expect(mine).toEqual(reference(bars.slice(0, n), s).map(round));
                compared += mine.length;
            }
        }
        expect(compared).toBeGreaterThan(300);
    });
});
