// TypeScript port of the Pine indicator "Zone Intelligence System - Institutional" (ZIS.pine).
// Supply and demand zones: a run of same-direction candles that leaves a price gap
// marks the candle before the run as a zone, until a candle closes through it.
import type { InputValue, OHLCV } from '@vela/plugin';
import { registerStudy } from './engine';
import { ALPHA, INK, box, colorSetting, tint } from './style';

/** Longest run looked at; the candle before the run must be inside it too. */
const MAX_RUN = 50;
const ATR_LENGTH = 14;

export interface Zone {
    side: 'demand' | 'supply';
    high: number;
    low: number;
    /** Candle indexes of the box's edges. */
    left: number;
    right: number;
    valid: boolean;
}

export interface ZoneSettings {
    showDemand: boolean;
    showSupply: boolean;
    minCandles: number;
    maxZones: number;
    removeAfter: number;
    maxHeightAtr: number;
    trim: boolean;
    warmup: number;
}

/** Zones on the chart after the last of `count` closed candles. */
export function computeZones(bars: readonly OHLCV[], count: number, s: ZoneSettings): Zone[] {
    const demand: Zone[] = []; // newest first, as in the original
    const supply: Zone[] = [];
    let atr = NaN;
    let trSum = 0;
    let up = 0; // candles in the current rising / falling run, uncapped
    let down = 0;

    for (let i = 0; i < count; i++) {
        const b = bars[i]!;
        const before = bars[i - 1];
        const tr = before ? Math.max(b.high - b.low, Math.abs(b.high - before.close), Math.abs(b.low - before.close)) : b.high - b.low;
        if (i < ATR_LENGTH) {
            trSum += tr;
            if (i === ATR_LENGTH - 1) atr = trSum / ATR_LENGTH;
        } else atr += (tr - atr) / ATR_LENGTH;

        // The chart's very first candle never counts towards a run.
        up = i > 0 && b.close > b.open ? up + 1 : 0;
        down = i > 0 && b.close < b.open ? down + 1 : 0;

        const range = b.high - b.low;
        const bodied = range > 0 && Math.abs(b.close - b.open) / range >= 0.35;
        const run = up || down;
        const rising = up > 0;
        if (bodied && i > s.warmup && run >= s.minCandles && run < MAX_RUN && (rising ? s.showDemand : s.showSupply) && hasGap(bars, i, run, rising)) {
            const base = bars[i - run]!;
            let high = rising ? base.close : base.high;
            let low = rising ? base.low : base.close;
            const limit = s.maxHeightAtr * atr;
            const fits = s.trim ? Number.isFinite(atr) : high - low <= limit; // false while ATR is NaN
            if (s.trim) {
                if (rising) low = Math.max(low, high - limit);
                else high = Math.min(high, low + limit);
            }
            const zones = rising ? demand : supply;
            if (fits && !zones.some((z) => z.valid && high >= z.low && low <= z.high)) {
                zones.unshift({ side: rising ? 'demand' : 'supply', high, low, left: i - run, right: i, valid: true });
                if (zones.filter((z) => z.valid).length > s.maxZones) zones.splice(zones.map((z) => z.valid).lastIndexOf(true), 1);
            }
        }

        for (const zones of [demand, supply]) {
            for (let k = zones.length - 1; k >= 0; k--) {
                const z = zones[k]!;
                if (z.valid) {
                    z.right = i + 1;
                    if (z.side === 'demand' ? b.close < z.low : b.close > z.high) z.valid = false;
                } else if (i - z.right >= s.removeAfter) zones.splice(k, 1);
            }
        }
    }
    return [...demand, ...supply];
}

/** Does the run leave a gap between a candle and the one two before it? */
function hasGap(bars: readonly OHLCV[], i: number, run: number, rising: boolean): boolean {
    if (i <= run + 4) return false;
    for (let k = i; k > i - run; k--) {
        if (rising ? bars[k]!.low > bars[k - 2]!.high : bars[k]!.high < bars[k - 2]!.low) return true;
    }
    return false;
}

export function zoneSettings(i: Record<string, InputValue>): ZoneSettings {
    return {
        showDemand: i.showDemand !== false,
        showSupply: i.showSupply !== false,
        minCandles: Number(i.minCandles),
        maxZones: Number(i.maxZones),
        removeAfter: Number(i.removeAfter),
        maxHeightAtr: Number(i.maxHeightAtr),
        trim: i.oversized === 'Trim',
        warmup: Number(i.warmup),
    };
}

const DETECTION = 'Zone detection';
const SIZE = 'Zone size filter';

registerStudy({
    id: 'zone-intelligence',
    title: 'Zone Intelligence System',
    shortTitle: 'ZIS',
    overlay: true,
    inputs: [
        { key: 'showDemand', title: 'Show demand zones', type: 'bool', defval: true, group: DETECTION },
        { key: 'showSupply', title: 'Show supply zones', type: 'bool', defval: true, group: DETECTION },
        { key: 'minCandles', title: 'Min consecutive candles', type: 'int', defval: 2, min: 2, max: 8, group: DETECTION },
        { key: 'maxZones', title: 'Max zones to track', type: 'int', defval: 5, min: 4, max: 50, group: DETECTION },
        { key: 'removeAfter', title: 'Remove broken zones after (bars)', type: 'int', defval: 10, min: 1, group: DETECTION },
        { key: 'maxHeightAtr', title: 'Max zone height (ATR)', type: 'float', defval: 2, min: 0.5, step: 0.5, group: SIZE },
        { key: 'oversized', title: 'Oversized zones', type: 'string', defval: 'Skip', options: ['Skip', 'Trim'], group: SIZE, tooltip: 'Skip: zones taller than the maximum are not drawn. Trim: the wick side is cut to the maximum height.' },
        { key: 'warmup', title: 'Ignore first bars', type: 'int', defval: 50, min: 0, group: SIZE },
        colorSetting('demandColor', 'Demand', INK.up),
        colorSetting('supplyColor', 'Supply', INK.down),
        colorSetting('brokenColor', 'Broken', INK.spent),
    ],
    compute({ bars, inputs, id }) {
        // The last candle is still forming: zones only ever change on a closed one.
        const zones = computeZones(bars, bars.length - 1, zoneSettings(inputs));
        return {
            boxes: zones.map((z) => {
                const ink = String(z.valid ? inputs[`${z.side}Color`] : inputs.brokenColor);
                const strength = z.valid ? 1 : ALPHA.spent;
                return box({
                    id: id(`${z.side}-${bars[z.left]!.time}`),
                    left: bars[z.left]!.time,
                    right: bars[z.right]!.time,
                    top: z.high,
                    bottom: z.low,
                    bgColor: tint(ink, ALPHA.zone * strength),
                    borderColor: tint(ink, ALPHA.border * strength),
                });
            }),
        };
    },
});