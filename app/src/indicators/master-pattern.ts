// Contraction (a lower high and a higher low), the breakout from it and, for a major pattern,
// the return through it; beside it the swing levels price has not traded through yet.
import type { OHLCV } from '@vela/plugin';
import { registerStudy } from './engine';
import { ALPHA, INK, box, colorSetting, line, tint } from './style';

const HISTORY = 5_000;
/** Areas, and lines, that stay on the chart. */
const MAX_KEPT = 500;

/** All positions are candle indexes. */
export interface Pattern {
    bullish: boolean;
    top: number;
    bottom: number;
    from: number;
    /** The breakout candle: the area ends and the middle line starts here. */
    at: number;
    lineTo: number;
    major: boolean;
}

export interface LiquidityLine {
    upper: boolean;
    price: number;
    from: number;
    to: number;
    touched: boolean;
}

/** Is candle `p` the extreme of the `length` candles on both sides? Of equal ones the latest is. */
export function isPivot(bars: readonly OHLCV[], p: number, length: number, high: boolean): boolean {
    if (p < length || p + length >= bars.length) return false;
    const value = (i: number): number => (high ? bars[i]!.high : -bars[i]!.low);
    const v = value(p);
    for (let k = 1; k <= length; k++) if (!(value(p + k) < v && value(p - k) <= v)) return false;
    return true;
}

export function masterPatterns(bars: readonly OHLCV[], length: number): Pattern[] {
    const out: Pattern[] = [];
    const high = { value: 0, direction: 0, anchor: -1 };
    const low = { value: 0, direction: 0, anchor: -1 };
    let range: { top: number; bottom: number } | null = null;
    const turn = (x: typeof high, value: number, p: number): void => {
        x.direction = Math.sign(value - x.value);
        x.value = value;
        if (high.direction !== -1 || low.direction !== 1) return;
        range = { top: high.value, bottom: low.value };
        x.anchor = p;
    };
    for (let n = length; n < bars.length; n++) {
        const p = n - length;
        const b = bars[p]!;
        if (isPivot(bars, p, length, true)) turn(high, b.high, p);
        if (isPivot(bars, p, length, false)) turn(low, b.low, p);

        const r = range as { top: number; bottom: number } | null;
        if (r && r.top > r.bottom && (b.high > r.top || b.low < r.bottom)) {
            const before = out.at(-1);
            if (before) before.lineTo = p;
            out.push({ bullish: b.high > r.top, ...r, from: Math.max(high.anchor, low.anchor), at: p, lineTo: n, major: false });
            range = null;
        }
        const newest = out.at(-1);
        if (!newest) continue;
        newest.lineTo = n;
        if (newest.bullish ? bars[n]!.low < newest.bottom : bars[n]!.high > newest.top) newest.major = true;
    }
    return out;
}

/** In the order in which they start. */
export function liquidityLines(bars: readonly OHLCV[], length: number): LiquidityLine[] {
    const out: LiquidityLine[] = [];
    const newest: { upper?: LiquidityLine; lower?: LiquidityLine } = {};
    for (let n = length; n < bars.length; n++) {
        const p = n - length;
        for (const side of ['upper', 'lower'] as const) {
            const upper = side === 'upper';
            const current = newest[side];
            if (isPivot(bars, p, length, upper)) {
                if (current && !current.touched) current.to = p;
                newest[side] = { upper, price: upper ? bars[p]!.high : bars[p]!.low, from: p, to: n, touched: false };
                out.push(newest[side]!);
            } else if (current && !current.touched) {
                current.to = n;
                current.touched = upper ? bars[n]!.high > current.price : bars[n]!.low < current.price;
            }
        }
    }
    return out;
}

const PATTERN = 'Pattern';
const LIQUIDITY = 'Liquidity';
const shown = (key: string): { key: string; equals: boolean } => ({ key, equals: true });

registerStudy({
    id: 'master-pattern',
    title: 'Master Pattern',
    overlay: true,
    inputs: [
        { key: 'contractionLookback', title: 'Contraction lookback', type: 'int', defval: 3, min: 1, group: PATTERN, tooltip: 'Candles on both sides of a swing. A pattern is known this many candles after its breakout.' },
        { key: 'showMajor', title: 'Show major pattern', type: 'bool', defval: true, group: PATTERN, tooltip: 'Price came back through the whole contraction after the breakout.' },
        { key: 'showMinor', title: 'Show minor pattern', type: 'bool', defval: true, group: PATTERN },
        { key: 'bullishArea', title: 'Bullish area', type: 'bool', defval: true, group: PATTERN, inline: 'bullish' },
        { key: 'bullishLine', title: 'Bullish line', type: 'bool', defval: true, group: PATTERN, inline: 'bullish' },
        { key: 'bearishArea', title: 'Bearish area', type: 'bool', defval: true, group: PATTERN, inline: 'bearish' },
        { key: 'bearishLine', title: 'Bearish line', type: 'bool', defval: true, group: PATTERN, inline: 'bearish' },
        { key: 'showLiquidity', title: 'Show liquidity levels', type: 'bool', defval: true, group: LIQUIDITY },
        { key: 'liquidityLookback', title: 'Liquidity lookback', type: 'int', defval: 20, min: 1, group: LIQUIDITY, when: shown('showLiquidity') },
        colorSetting('bullishColor', 'Bullish', INK.up),
        colorSetting('bearishColor', 'Bearish', INK.down),
        { ...colorSetting('upperColor', 'Upper liquidity', INK.down), when: shown('showLiquidity') },
        { ...colorSetting('lowerColor', 'Lower liquidity', INK.up), when: shown('showLiquidity') },
    ],
    history: () => HISTORY,
    compute({ bars, inputs, id }) {
        const time = (i: number): number => bars[i]!.time;
        const patterns = masterPatterns(bars, Number(inputs.contractionLookback))
            .filter((p) => (p.major ? inputs.showMajor : inputs.showMinor))
            .map((p) => ({ ...p, side: p.bullish ? 'bullish' : 'bearish', ink: String(p.bullish ? inputs.bullishColor : inputs.bearishColor) }));
        const middles = patterns
            .filter((p) => inputs[`${p.side}Line`])
            .map((p) => line({ id: id(`middle-${time(p.at)}`), x1: time(p.at), x2: time(p.lineTo), y1: (p.top + p.bottom) / 2, y2: (p.top + p.bottom) / 2, color: p.ink }));
        const levels = (inputs.showLiquidity ? liquidityLines(bars, Number(inputs.liquidityLookback)) : []).map((l) =>
            line({ id: id(`${l.upper ? 'upper' : 'lower'}-${time(l.from)}`), x1: time(l.from), x2: time(l.to), y1: l.price, y2: l.price, style: 'dotted', color: String(l.upper ? inputs.upperColor : inputs.lowerColor) }),
        );
        return {
            boxes: patterns
                .filter((p) => inputs[`${p.side}Area`])
                .slice(-MAX_KEPT)
                .map((p) =>
                    box({
                        id: id(`area-${time(p.at)}`),
                        left: time(p.from),
                        right: time(p.at),
                        top: p.top,
                        bottom: p.bottom,
                        bgColor: tint(p.ink, ALPHA.zone),
                        ...(p.major ? { borderColor: tint(p.ink, ALPHA.border) } : {}),
                    }),
                ),
            lines: [...middles, ...levels].sort((a, b) => a.x1 - b.x1).slice(-MAX_KEPT),
        };
    },
});
