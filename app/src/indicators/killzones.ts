// Four fixed windows of the day, shaded, with retracement levels of the running window's range.
import type { Background, DrawingLabel, DrawingLine, InputSchema, OHLCV } from '@vela/plugin';
import { formatPrice } from '../format';
import { registerStudy } from './engine';
import { ALPHA, SESSION_INK, colorSetting, levelColor, line, note, tint } from './style';
import { HOUR, offsetOf, sessionStart, type SessionHours } from './time';
import { candleMs, sessionHistory } from './trading-sessions';

const OFFSET = offsetOf('UTC-5');
const ZONES = [
    { key: 'newYork', name: 'New York', start: 7 * HOUR, end: 9 * HOUR, ink: SESSION_INK.newYork },
    { key: 'londonOpen', name: 'London open', start: 2 * HOUR, end: 5 * HOUR, ink: SESSION_INK.london },
    { key: 'londonClose', name: 'London close', start: 10 * HOUR, end: 12 * HOUR, ink: SESSION_INK.londonClose },
    { key: 'asian', name: 'Asian', start: 20 * HOUR, end: 24 * HOUR, ink: SESSION_INK.asia },
] as const;
const LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.782, 1];

/** Candles from `first` to `last` (indexes) with their high and low. */
export interface Span {
    first: number;
    last: number;
    high: number;
    low: number;
    /** Its first candle is among the loaded ones. */
    complete: boolean;
}

export interface Killzones {
    zones: Array<Span & { zone: number }>;
    /** Uninterrupted runs of candles inside any zone: what the retracement measures. */
    runs: Span[];
}

/** `zones` are the enabled ones; they must not overlap. */
export function computeKillzones(bars: readonly OHLCV[], zones: readonly SessionHours[], ms: number): Killzones {
    const out: Killzones = { zones: [], runs: [] };
    let before: number | null = null;
    bars.forEach((b, i) => {
        let start: number | null = null;
        let zone = 0;
        for (; zone < zones.length; zone++) if ((start = sessionStart(b.time, zones[zone]!, OFFSET)) !== null) break;
        if (start !== null) {
            const span = (): Span => ({ first: i, last: i, high: b.high, low: b.low, complete: i > 0 || b.time - ms < start! });
            if (start !== before) out.zones.push({ ...span(), zone });
            if (before === null) out.runs.push(span());
            for (const s of [out.zones.at(-1)!, out.runs.at(-1)!]) {
                s.last = i;
                s.high = Math.max(s.high, b.high);
                s.low = Math.min(s.low, b.low);
            }
        }
        before = start;
    });
    return out;
}

export function retracement(run: Span, value: number, reverse: boolean): number {
    const range = run.high - run.low;
    return reverse ? run.high - value * range : run.low + value * range;
}

const RETRACEMENT = 'Retracement';
const whenLevels = { key: 'showRetracements', equals: true };

registerStudy({
    id: 'killzones',
    title: 'Killzones',
    overlay: true,
    inputs: [
        ...ZONES.flatMap(({ key, name, ink }): InputSchema[] => [
            { key, title: name, type: 'bool', defval: true, group: 'Zones', inline: key },
            { ...colorSetting(`${key}Color`, 'Colour', ink), group: 'Zones', inline: key },
        ]),
        { key: 'showRetracements', title: 'Show retracements', type: 'bool', defval: true, group: RETRACEMENT },
        { key: 'extend', title: 'Extend', type: 'bool', defval: true, group: RETRACEMENT, when: whenLevels, tooltip: 'Continue the lines until the next zone begins.' },
        { key: 'reverse', title: 'Reverse', type: 'bool', defval: false, group: RETRACEMENT, when: whenLevels, tooltip: 'Measure from the high down instead of from the low up.' },
        ...LEVELS.flatMap((v, i): InputSchema[] => {
            const row = { group: RETRACEMENT, inline: `level${i + 1}`, when: whenLevels };
            return [
                { key: `level${i + 1}`, title: `Level ${i + 1}`, type: 'bool', defval: true, ...row },
                { key: `level${i + 1}Value`, title: 'Value', type: 'float', defval: v, step: 0.001, ...row },
                { ...colorSetting(`level${i + 1}Color`, 'Colour', levelColor(v === 0.782 ? 0.786 : v)), ...row },
            ];
        }),
    ],
    history: (_, timeframe) => sessionHistory(2, timeframe),
    compute({ bars, inputs, symbol, timeframe, id }) {
        const ms = candleMs(timeframe);
        const enabled = ZONES.filter((z) => inputs[z.key] === true);
        const { zones, runs } = computeKillzones(bars, enabled, ms);
        const backgrounds: Background[] = [];
        const labels: DrawingLabel[] = [];
        for (const z of zones) {
            const { key, name } = enabled[z.zone]!;
            const from = bars[z.first]!.time;
            const to = bars[z.last]!.time;
            backgrounds.push({ id: id(`${key}-${from}`), paneId: '', from, to: to + ms, color: tint(String(inputs[`${key}Color`]), ALPHA.wash) });
            if (z.complete) labels.push(note({ id: id(`${key}-name-${from}`), x: (from + to) / 2, y: z.high, text: name }));
        }

        const lines: DrawingLine[] = [];
        if (inputs.showRetracements === true) {
            runs.forEach((run, r) => {
                if (!run.complete) return;
                const newest = r === runs.length - 1;
                const from = bars[run.first]!.time;
                const to = bars[inputs.extend === true ? (runs[r + 1]?.first ?? bars.length) - 1 : run.last]!.time;
                LEVELS.forEach((_, i) => {
                    const key = `level${i + 1}`;
                    const value = Number(inputs[`${key}Value`]);
                    if (inputs[key] !== true || !Number.isFinite(value)) return;
                    const y = retracement(run, value, inputs.reverse === true);
                    const ink = String(inputs[`${key}Color`]);
                    lines.push(line({ id: id(`${key}-${from}`), x1: from, x2: to, y1: y, y2: y, color: newest ? ink : tint(ink, ALPHA.border) }));
                    if (newest) labels.push(note({ id: id(`${key}-name`), x: to, y, text: String(value), style: 'label_left', tooltip: formatPrice(symbol, y) }));
                });
            });
        }
        return { backgrounds, lines, labels };
    },
});
