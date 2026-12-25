// Many SuperTrends with different factors: the distances of price to their stops, in three groups.
import { atr } from '@vela/core/native-indicators/classics/math';
import type { InputValue, OHLCV } from '@vela/plugin';
import { MAX_HISTORY, registerStudy } from './engine';
import { ClosedParts, factorList, groupNumbers, overCandles, percentiles, type ClosedPart } from './kmeans';
import { ALPHA, INK, WIDTH, between, colorSetting, plot } from './style';

export interface OscillatorSettings {
    atrLength: number;
    lowest: number;
    highest: number;
    step: number;
    smoothing: number;
    maxPasses: number;
    candles: number;
}

/** One value per candle, NaN before the first calculated one. */
export interface Oscillator {
    bear: Float64Array;
    consensus: Float64Array;
    bull: Float64Array;
    closed: ClosedPart;
}

const QUARTILES = [25, 50, 75];

export function computeOscillator(bars: readonly OHLCV[], s: OscillatorSettings, before?: ClosedPart): Oscillator {
    const factors = Float64Array.from(factorList(s.lowest, s.highest, s.step));
    const k = factors.length;
    const first = Math.max(0, bars.length - 1 - s.candles);
    const range = atr(bars, s.atrLength);
    const alpha = 2 / (s.smoothing + 1);
    const distances = new Float64Array(k);
    const centres = new Float64Array(3);
    const group = new Int32Array(k);

    // state: upper bands, lower bands, trends of all factors
    const run = overCandles(bars, JSON.stringify([s, first]), new Float64Array(3 * k).fill(NaN, 0, 2 * k), 3, (i, state, values) => {
        const width = range[i]!;
        if (width !== width) return;
        const { high, low, close } = bars[i]!;
        const mid = (high + low) / 2;
        const previous = bars[i - 1]?.close ?? NaN;
        for (let f = 0; f < k; f++) {
            const rawUp = mid + width * factors[f]!;
            const rawDown = mid - width * factors[f]!;
            const upper = previous < state[f]! ? Math.min(rawUp, state[f]!) : rawUp;
            const lower = previous > state[k + f]! ? Math.max(rawDown, state[k + f]!) : rawDown;
            state[f] = upper;
            state[k + f] = lower;
            if (close > upper) state[2 * k + f] = 1;
            else if (close < lower) state[2 * k + f] = 0;
            distances[f] = close - (state[2 * k + f] === 1 ? lower : upper);
        }
        if (i < first) return;
        percentiles(distances, QUARTILES, centres);
        groupNumbers(distances, centres, s.maxPasses, group);
        for (let g = 0; g < 3; g++) {
            const value = values[g]![i - 1] || 0; // starts at 0
            const centre = centres[g]!;
            values[g]![i] = centre === centre ? value + alpha * (centre - value) : value;
        }
    }, before);
    const [bear, consensus, bull] = run.values as [Float64Array, Float64Array, Float64Array];
    return { bear, consensus, bull, closed: run.closed };
}

function oscillatorSettings(i: Record<string, InputValue>): OscillatorSettings {
    return {
        atrLength: Number(i.atrLength),
        lowest: Number(i.lowestFactor),
        highest: Number(i.highestFactor),
        step: Number(i.factorStep),
        smoothing: Number(i.smoothing),
        maxPasses: Number(i.maxPasses),
        candles: Number(i.candles),
    };
}

const SUPERTRENDS = 'SuperTrends';
const CALCULATION = 'Calculation';
const parts = new ClosedParts();

registerStudy({
    id: 'ai-supertrend-oscillator',
    title: 'AI SuperTrend Oscillator',
    overlay: false,
    inputs: [
        { key: 'atrLength', title: 'ATR length', type: 'int', defval: 10, min: 1, group: SUPERTRENDS },
        { key: 'lowestFactor', title: 'Lowest factor', type: 'float', defval: 1, min: 0, group: SUPERTRENDS, inline: 'range' },
        { key: 'highestFactor', title: 'Highest factor', type: 'float', defval: 5, min: 0, group: SUPERTRENDS, inline: 'range' },
        { key: 'factorStep', title: 'Step', type: 'float', defval: 0.5, min: 0, step: 0.1, group: SUPERTRENDS, tooltip: 'Distance between two factors. 0 uses the lowest factor alone.' },
        { key: 'smoothing', title: 'Smoothing', type: 'float', defval: 1, min: 1, group: 'Oscillator', tooltip: 'Length of the averages over the three groups. 1 = not smoothed.' },
        { key: 'maxPasses', title: 'Maximum passes', type: 'int', defval: 1000, min: 0, group: CALCULATION, tooltip: 'Limit on refining the groups of a candle. They usually settle after a few passes.' },
        { key: 'candles', title: 'Candles calculated', type: 'int', defval: 10000, min: 0, group: CALCULATION },
        colorSetting('bullColor', 'Bullish', INK.up),
        colorSetting('strongBullColor', 'Strong bullish', INK.up, 'Points while every SuperTrend agrees upwards.'),
        colorSetting('consensusColor', 'Consensus', INK.neutral),
        colorSetting('bearColor', 'Bearish', INK.down),
        colorSetting('strongBearColor', 'Strong bearish', INK.down, 'Points while every SuperTrend agrees downwards.'),
    ],
    history: (inputs) => Math.min(MAX_HISTORY, Number(inputs.candles) + Number(inputs.atrLength)),
    compute({ bars, inputs, symbol, timeframe, id }) {
        const key = `${id('')}|${symbol}|${timeframe}`;
        const { bear, consensus, bull, closed } = computeOscillator(bars, oscillatorSettings(inputs), parts.get(key));
        parts.set(key, closed);
        const bullColor = String(inputs.bullColor);
        const bearColor = String(inputs.bearColor);
        const edge = (name: string, values: Float64Array, color: string) => plot({ id: id(name), title: name, bars, values, color, hidden: true, inScale: true });
        const bullTop = edge('bull-top', bull.map((v) => Math.max(v, 0)), bullColor);
        const bullBase = edge('bull-base', bear.map((v) => Math.max(v, 0)), bullColor);
        const bearTop = edge('bear-top', bull.map((v) => Math.min(v, 0)), bearColor);
        const bearBase = edge('bear-base', bear.map((v) => Math.min(v, 0)), bearColor);
        // Nothing where the area has no height: the renderer would fill the wedge after it evenly.
        const where = (color: string, side: number) => (i: number): string | null => (bull[i]! * side > 0 || bear[i]! * side > 0 ? color : null);
        return {
            series: [
                bullTop,
                bullBase,
                bearTop,
                bearBase,
                plot({ id: id('consensus'), title: 'Consensus', bars, values: consensus, color: String(inputs.consensusColor), width: WIDTH.main }),
                plot({ id: id('strong-bullish'), title: 'Strong bullish', kind: 'circles', bars, values: bear.map((v) => (v > 0 ? v : NaN)), color: String(inputs.strongBullColor) }),
                plot({ id: id('strong-bearish'), title: 'Strong bearish', kind: 'circles', bars, values: bull.map((v) => (v < 0 ? v : NaN)), color: String(inputs.strongBearColor) }),
            ],
            fills: [
                between({ id: id('bullish'), from: bullTop, to: bullBase, color: where(bullColor, 1), alphaA: ALPHA.row, alphaB: 0 }),
                between({ id: id('bearish'), from: bearBase, to: bearTop, color: where(bearColor, -1), alphaA: ALPHA.row, alphaB: 0 }),
            ],
            priceLines: [{ id: id('zero'), paneId: '', price: 0, color: INK.neutral, lineStyle: 'solid', width: WIDTH.thin }],
        };
    },
});