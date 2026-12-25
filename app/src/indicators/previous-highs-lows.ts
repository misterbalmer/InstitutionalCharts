// Highs and lows of the running and the previous periods, from the exchange's own candles of
// that period, and the zones the outermost of them form.
import type { DrawingBox, DrawingLabel, DrawingLine, InputValue, OHLCV } from '@vela/plugin';
import { formatPrice } from '../format';
import { tfMinutes } from '../timeframes';
import { registerStudy } from './engine';
import { ALPHA, INK, box, colorSetting, line, note, tint } from './style';

const PERIODS: Record<string, string> = { Hour: '60', Day: 'D', Week: 'W', Month: 'M', Year: '12M' };

export interface PeriodRange {
    /** 0 = the running period. */
    index: number;
    time: number;
    high: number;
    low: number;
}

/** The last `back` + 1 periods, oldest first. `yearly`: `candles` are months, a period is a year. */
export function periodRanges(candles: readonly OHLCV[], back: number, yearly = false): PeriodRange[] {
    const out: PeriodRange[] = [];
    let year = NaN;
    for (const c of candles) {
        const now = new Date(c.time).getUTCFullYear();
        const p = out.at(-1);
        if (yearly && p && now === year) {
            p.high = Math.max(p.high, c.high);
            p.low = Math.min(p.low, c.low);
        } else out.push({ index: 0, time: c.time, high: c.high, low: c.low });
        year = now;
    }
    const kept = out.slice(-back - 1);
    kept.forEach((p, i) => (p.index = kept.length - 1 - i));
    return kept;
}

/** Linear interpolation on the sorted values; `p` in 0–100. */
export function percentile(values: readonly number[], p: number): number {
    const sorted = [...values].sort((a, b) => a - b);
    const at = Math.min(Math.max((p / 100) * sorted.length - 0.5, 0), sorted.length - 1);
    const below = Math.floor(at);
    const low = sorted[below]!;
    return low + (at - below) * ((sorted[below + 1] ?? low) - low);
}

function request(inputs: Record<string, InputValue>, chart: string): { timeframe: string; count: number } {
    const period = String(inputs.period);
    const own = tfMinutes(chart);
    if (own === null || own > tfMinutes(PERIODS[period]!)!) throw new Error(`The period ${period} is shorter than this chart's candles; choose a longer period or a lower chart timeframe`);
    const count = Number(inputs.periodsBack) + 1;
    return period === 'Year' ? { timeframe: 'M', count: count * 12 } : { timeframe: PERIODS[period]!, count };
}

const shown = (key: string): { key: string; equals: boolean } => ({ key, equals: true });

registerStudy({
    id: 'previous-highs-lows',
    title: 'Previous Highs & Lows',
    overlay: true,
    inputs: [
        { key: 'periodsBack', title: 'Periods back', type: 'int', defval: 4, min: 1, group: 'Periods' },
        { key: 'period', title: 'Period', type: 'string', defval: 'Day', options: Object.keys(PERIODS), group: 'Periods' },
        { key: 'onlyAhead', title: 'Only levels ahead of price', type: 'bool', defval: false, group: 'Levels', tooltip: 'Hides highs below the current price and lows above it.' },
        { key: 'showHighs', title: 'Show highs', type: 'bool', defval: true, group: 'Levels' },
        { key: 'showLows', title: 'Show lows', type: 'bool', defval: true, group: 'Levels' },
        { key: 'fading', title: 'Fading of the oldest %', type: 'int', defval: 80, min: 0, max: 100, group: 'Levels' },
        { key: 'showZones', title: 'Show zones', type: 'bool', defval: true, group: 'Zones' },
        { key: 'zoneWidth', title: 'Zone width %', type: 'float', defval: 20, min: 0, max: 100, step: 1, group: 'Zones', when: shown('showZones'), tooltip: 'The share of the highs (lows) the zone reaches over, from the outermost one.' },
        { ...colorSetting('highColor', 'Highs', INK.down), when: shown('showHighs') },
        { ...colorSetting('lowColor', 'Lows', INK.up), when: shown('showLows') },
        { ...colorSetting('highZoneColor', 'High zone', INK.down), when: shown('showZones') },
        { ...colorSetting('lowZoneColor', 'Low zone', INK.up), when: shown('showZones') },
    ],
    timeframes: (inputs, chart) => [request(inputs, chart)],
    compute({ bars, inputs, symbol, timeframe, series, id }) {
        const last = bars.at(-1);
        const back = Number(inputs.periodsBack);
        const ranges = periodRanges(series(request(inputs, timeframe).timeframe), back, inputs.period === 'Year');
        if (!last || ranges.length === 0) return {};

        const lines: DrawingLine[] = [];
        const labels: DrawingLabel[] = [];
        for (const r of ranges) {
            const style = r.index === 0 ? 'dashed' : 'solid';
            const opacity = 1 - (r.index / back) * (Number(inputs.fading) / 100);
            const start = new Date(r.time).toISOString();
            // Anchored at its own prices, so that it does not stretch the price scale.
            lines.push(line({ id: id(`start-${r.time}`), x1: r.time, x2: r.time, y1: r.low, y2: r.high, extend: 'both', style, color: tint(INK.neutral, ALPHA.row) }));
            for (const side of ['high', 'low'] as const) {
                const price = r[side];
                if (!inputs[side === 'high' ? 'showHighs' : 'showLows']) continue;
                if (inputs.onlyAhead && (side === 'high' ? last.close > price : last.close < price)) continue;
                lines.push(line({ id: id(`${side}-${r.time}`), x1: r.time, x2: last.time, y1: price, y2: price, style, color: tint(String(inputs[`${side}Color`]), opacity) }));
                labels.push(
                    note({ id: id(`${side}-name-${r.time}`), x: last.time, y: price, style: 'label_left', text: String(r.index), tooltip: `${start.slice(0, 10)} ${start.slice(11, 16)} UTC\n${formatPrice(symbol, price)}` }),
                );
            }
        }

        const boxes: DrawingBox[] = [];
        if (inputs.showZones) {
            const width = Number(inputs.zoneWidth);
            const highs = ranges.map((r) => r.high);
            const lows = ranges.map((r) => r.low);
            const zone = (name: 'high' | 'low', top: number, bottom: number): void => {
                if (top > bottom) boxes.push(box({ id: id(`${name}-zone`), left: ranges[0]!.time, right: last.time, top, bottom, bgColor: tint(String(inputs[`${name}ZoneColor`]), ALPHA.zone) }));
            };
            zone('high', Math.max(...highs), percentile(highs, 100 - width));
            zone('low', percentile(lows, width), Math.min(...lows));
        }
        return { lines, labels, boxes };
    },
});
