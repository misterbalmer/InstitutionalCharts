// Groups the last closes into price clusters; the outer two form a channel.
import type { InputValue, OHLCV } from '@vela/plugin';
import { MAX_HISTORY, registerStudy } from './engine';
import { ClosedParts, groupNumbers, overCandles, percentiles, type ClosedPart } from './kmeans';
import { ALPHA, INK, WIDTH, between, colorSetting, plot } from './style';

export interface ChannelSettings {
    window: number;
    clusters: number;
    smooth: boolean;
    maxPasses: number;
    candles: number;
}

/** One value per candle, NaN before the first calculated one. */
export interface Channels {
    upper: Float64Array;
    middle: Float64Array;
    lower: Float64Array;
    /** 1 = rising, 0 = falling. */
    state: Float64Array;
    /** Spread of the closes in the outer clusters; NaN when the cluster is empty. */
    upperDeviation: Float64Array;
    lowerDeviation: Float64Array;
    closed: ClosedPart;
}

export function computeChannels(bars: readonly OHLCV[], s: ChannelSettings, before?: ClosedPart): Channels {
    const k = s.clusters;
    const first = Math.max(s.window - 1, bars.length - 1 - s.candles);
    const closes = Float64Array.from(bars, (b) => b.close);
    const at = Array.from({ length: k }, (_, i) => Math.floor(((i + 1) * 100) / (k + 1)));
    const outer = [k - 1, Math.floor((k - 1) / 2), 0]; // upper, middle, lower
    const centres = new Float64Array(k);
    const group = new Int32Array(s.window);
    const start = bars[0]?.close ?? NaN;

    // state: the three raw values, the direction
    const run = overCandles(bars, JSON.stringify([s, first]), Float64Array.of(start, start, start, 0), 6, (i, state, values) => {
        if (i < first) return;
        const numbers = closes.subarray(i - s.window + 1, i + 1);
        percentiles(numbers, at, centres);
        groupNumbers(numbers, centres, s.maxPasses, group);
        for (let l = 0; l < 3; l++) {
            const centre = centres[outer[l]!]!;
            if (centre === centre) state[l] = centre;
        }
        const close = closes[i]!;
        if (close > state[0]!) state[3] = 1;
        else if (close < state[2]!) state[3] = 0;
        const rising = state[3] === 1;
        for (let l = 0; l < 3; l++) {
            const raw = state[l]!;
            const previous = i > first ? values[l]![i - 1]! : raw;
            values[l]![i] = !s.smooth ? raw : rising ? Math.max(raw, previous) : Math.min(raw, previous);
        }
        values[3]![i] = state[3]!;
        values[4]![i] = deviation(numbers, group, k - 1);
        values[5]![i] = deviation(numbers, group, 0);
    }, before);
    const [upper, middle, lower, state, upperDeviation, lowerDeviation] = run.values as [Float64Array, Float64Array, Float64Array, Float64Array, Float64Array, Float64Array];
    return { upper, middle, lower, state, upperDeviation, lowerDeviation, closed: run.closed };
}

/** Population standard deviation of the numbers in group `g`. */
function deviation(numbers: Float64Array, group: Int32Array, g: number): number {
    let n = 0;
    let sum = 0;
    for (let i = 0; i < numbers.length; i++) {
        if (group[i] !== g) continue;
        n++;
        sum += numbers[i]!;
    }
    const mean = sum / n;
    let squares = 0;
    for (let i = 0; i < numbers.length; i++) if (group[i] === g) squares += (numbers[i]! - mean) ** 2;
    return Math.sqrt(squares / n);
}

function channelSettings(i: Record<string, InputValue>): ChannelSettings {
    return { window: Number(i.window), clusters: Number(i.clusters), smooth: i.smooth !== false, maxPasses: Number(i.maxPasses), candles: Number(i.candles) };
}

const CALCULATION = 'Calculation';
const parts = new ClosedParts();

registerStudy({
    id: 'ai-channels',
    title: 'AI Channels',
    shortTitle: 'AI Channels',
    overlay: true,
    inputs: [
        { key: 'window', title: 'Window', type: 'int', defval: 30, min: 1, group: 'Channel', tooltip: 'How many of the last closes are grouped.' },
        { key: 'clusters', title: 'Clusters', type: 'int', defval: 5, min: 3, max: 10, group: 'Channel', tooltip: 'More clusters move the outer two, and so the channel, further apart.' },
        { key: 'smooth', title: 'Smooth channel', type: 'bool', defval: true, group: 'Channel', tooltip: 'The channel only rises in a rising market and only falls in a falling one.' },
        { key: 'trailingStop', title: 'As trailing stop', type: 'bool', defval: false, group: 'Channel', tooltip: 'Shows only the side behind the trend: the lower one while rising, the upper one while falling.' },
        { key: 'maxPasses', title: 'Maximum passes', type: 'int', defval: 500, min: 0, group: CALCULATION, tooltip: 'Limit on refining the clusters of a candle. They usually settle after a few passes.' },
        { key: 'candles', title: 'Candles calculated', type: 'int', defval: 5000, min: 0, group: CALCULATION },
        colorSetting('upperColor', 'Upper zone', INK.down),
        colorSetting('averageColor', 'Average', INK.secondary),
        colorSetting('lowerColor', 'Lower zone', INK.up),
    ],
    history: (inputs) => Math.min(MAX_HISTORY, Number(inputs.candles) + Number(inputs.window)),
    compute({ bars, inputs, symbol, timeframe, id }) {
        const key = `${id('')}|${symbol}|${timeframe}`;
        const c = computeChannels(bars, channelSettings(inputs), parts.get(key));
        parts.set(key, c.closed);
        const only = (line: Float64Array, state: number): Float64Array => (inputs.trailingStop === true ? line.map((v, i) => (c.state[i] === state ? v : NaN)) : line);
        const shownUpper = only(c.upper, 0);
        const shownLower = only(c.lower, 1);
        const upperColor = String(inputs.upperColor);
        const lowerColor = String(inputs.lowerColor);
        const averageColor = String(inputs.averageColor);
        const upper = plot({ id: id('upper'), title: 'Upper', bars, values: shownUpper, color: upperColor, width: WIDTH.main });
        const lower = plot({ id: id('lower'), title: 'Lower', bars, values: shownLower, color: lowerColor, width: WIDTH.main });
        const upperInner = plot({ id: id('upper-inner'), title: 'Upper zone', bars, values: shownUpper.map((v, i) => v - c.upperDeviation[i]!), color: upperColor, hidden: true });
        const lowerInner = plot({ id: id('lower-inner'), title: 'Lower zone', bars, values: shownLower.map((v, i) => v + c.lowerDeviation[i]!), color: lowerColor, hidden: true });
        return {
            series: [
                upper,
                plot({ id: id('average'), title: 'Average', bars, values: c.upper.map((v, i) => (v + c.lower[i]!) / 2), color: averageColor }),
                lower,
                { ...plot({ id: id('middle'), title: 'Middle cluster', bars, values: c.middle, color: averageColor }), display: { pane: false, priceScale: false } },
                upperInner,
                lowerInner,
            ],
            fills: [
                between({ id: id('upper-zone'), from: upper, to: upperInner, color: upperColor, alphaA: ALPHA.zone, alphaB: 0 }),
                between({ id: id('lower-zone'), from: lower, to: lowerInner, color: lowerColor, alphaA: ALPHA.zone, alphaB: 0 }),
            ],
        };
    },
});