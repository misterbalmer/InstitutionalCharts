// A SuperTrend whose factor follows the factors that performed best (or worst) lately.
import { atr, ema } from '@vela/core/native-indicators/classics/math';
import type { InputValue, OHLCV } from '@vela/plugin';
import { MAX_HISTORY, registerStudy, type Signal } from './engine';
import { ClosedParts, factorList, groupNumbers, membersOf, overCandles, percentiles, type ClosedPart } from './kmeans';
import { INK, TABLE_PLACE, WIDTH, colorSetting, mark, plot, table, tableSettings, tint, type Cell } from './style';

const GROUPS = ['Worst', 'Average', 'Best'] as const; // in the order of their performance

export interface SuperTrendSettings {
    atrLength: number;
    lowest: number;
    highest: number;
    step: number;
    memory: number;
    follow: (typeof GROUPS)[number];
    maxPasses: number;
    candles: number;
}

export interface FactorGroup {
    name: (typeof GROUPS)[number];
    factors: number[];
    /** Mean distance of the performances to the group's centre; NaN when empty. */
    dispersion: number;
}

/** One value per candle, NaN before the SuperTrend starts. */
export interface AdaptiveSuperTrend {
    stop: Float64Array;
    /** 1 = rising, 0 = falling. */
    trend: Float64Array;
    average: Float64Array;
    strength: Float64Array;
    factor: Float64Array;
    /** The groups on the last candle, best first; empty when it was not calculated. */
    groups: FactorGroup[];
    closed: ClosedPart;
}

const QUARTILES = [25, 50, 75];

// Where the state of the final SuperTrend lies; five blocks with one value per factor follow.
const FACTOR = 0;
const UPPER = 1;
const LOWER = 2;
const TREND = 3;
const AVERAGE = 4;
const PER_FACTOR = 5;

export function computeSuperTrend(bars: readonly OHLCV[], s: SuperTrendSettings, before?: ClosedPart): AdaptiveSuperTrend {
    const factors = Float64Array.from(factorList(s.lowest, s.highest, s.step));
    const k = factors.length;
    const first = Math.max(0, bars.length - 1 - s.candles);
    const range = atr(bars, s.atrLength);
    const moves = ema(bars.map((b, i) => (i ? Math.abs(b.close - bars[i - 1]!.close) : NaN)), Math.floor(s.memory));
    const alpha = 2 / (s.memory + 1);
    const followed = GROUPS.indexOf(s.follow);
    const performances = new Float64Array(k);
    const centres = new Float64Array(3);
    const group = new Int32Array(k).fill(-1);
    let grouped = false;

    const up = PER_FACTOR;
    const down = up + k;
    const trend = down + k;
    const performance = trend + k;
    const stop = performance + k;
    const initial = new Float64Array(stop + k).fill(NaN);
    initial[TREND] = 0;
    initial.fill(0, trend, stop);

    const run = overCandles(bars, JSON.stringify([s, first]), initial, 5, (i, state, values) => {
        const width = range[i]!;
        if (width !== width) return;
        const { high, low, close } = bars[i]!;
        const mid = (high + low) / 2;
        const previous = bars[i - 1]?.close ?? NaN;

        for (let f = 0; f < k; f++) {
            const rawUp = mid + width * factors[f]!;
            const rawDown = mid - width * factors[f]!;
            const lastUp = state[up + f]!;
            const lastDown = state[down + f]!;
            // Against the previous bands, unlike the final SuperTrend below. Missing ones (NaN) decide nothing.
            if (close > lastUp) state[trend + f] = 1;
            else if (close < lastDown) state[trend + f] = 0;
            const upper = previous < lastUp ? Math.min(rawUp, lastUp) : rawUp;
            const lower = previous > lastDown ? Math.max(rawDown, lastDown) : rawDown;
            state[up + f] = upper;
            state[down + f] = lower;
            const gain = (close - previous) * Math.sign(previous - state[stop + f]!) || 0;
            state[performance + f]! += alpha * (gain - state[performance + f]!);
            state[stop + f] = state[trend + f] === 1 ? lower : upper;
            performances[f] = state[performance + f]!;
        }
        if (i < first) return;

        percentiles(performances, QUARTILES, centres);
        groupNumbers(performances, centres, s.maxPasses, group);
        grouped = i === bars.length - 1;
        let size = 0;
        let factorSum = 0;
        let performanceSum = 0;
        for (let f = 0; f < k; f++) {
            if (group[f] !== followed) continue;
            size++;
            factorSum += factors[f]!;
            performanceSum += performances[f]!;
        }
        if (size) state[FACTOR] = factorSum / size;
        const factor = state[FACTOR]!;
        if (factor !== factor) return; // no factor to follow yet
        const strength = size && moves[i]! > 0 ? Math.max(performanceSum / size, 0) / moves[i]! : 0;

        const rawUp = mid + width * factor;
        const rawDown = mid - width * factor;
        const lastUp = state[UPPER]!;
        const lastDown = state[LOWER]!;
        const upper = previous < lastUp ? Math.min(rawUp, lastUp) : rawUp;
        const lower = previous > lastDown ? Math.max(rawDown, lastDown) : rawDown;
        state[UPPER] = upper;
        state[LOWER] = lower;
        if (close > upper) state[TREND] = 1;
        else if (close < lower) state[TREND] = 0;
        const line = state[TREND] === 1 ? lower : upper;
        const average = state[AVERAGE]!;
        state[AVERAGE] = average === average ? average + strength * (line - average) : line;
        values[0]![i] = line;
        values[1]![i] = state[TREND]!;
        values[2]![i] = state[AVERAGE]!;
        values[3]![i] = strength;
        values[4]![i] = factor;
    }, before);

    const groups = !grouped ? [] : [2, 1, 0].map((g): FactorGroup => {
        const members = membersOf(group, g);
        return {
            name: GROUPS[g]!,
            factors: members.map((f) => factors[f]!),
            dispersion: members.reduce((sum, f) => sum + Math.abs(performances[f]! - centres[g]!), 0) / members.length,
        };
    });
    const [line, direction, average, strength, factor] = run.values as [Float64Array, Float64Array, Float64Array, Float64Array, Float64Array];
    return { stop: line, trend: direction, average, strength, factor, groups, closed: run.closed };
}

function superTrendSettings(i: Record<string, InputValue>): SuperTrendSettings {
    return {
        atrLength: Number(i.atrLength),
        lowest: Number(i.lowestFactor),
        highest: Number(i.highestFactor),
        step: Number(i.factorStep),
        memory: Number(i.memory),
        follow: i.follow as SuperTrendSettings['follow'],
        maxPasses: Number(i.maxPasses),
        candles: Number(i.candles),
    };
}

/** At most four decimals, without trailing zeros. */
const short = (x: number): string => String(Number(x.toFixed(4)));

const SUPERTRENDS = 'SuperTrends';
const CALCULATION = 'Calculation';
const DISPLAY = 'Display';
const FAINT = 0.2;
const HALF = 0.5;
const parts = new ClosedParts();

registerStudy({
    id: 'supertrend-ai',
    title: 'SuperTrend AI',
    overlay: true,
    inputs: [
        { key: 'atrLength', title: 'ATR length', type: 'int', defval: 10, min: 1, group: SUPERTRENDS },
        { key: 'lowestFactor', title: 'Lowest factor', type: 'float', defval: 1, min: 0, group: SUPERTRENDS, inline: 'range' },
        { key: 'highestFactor', title: 'Highest factor', type: 'float', defval: 5, min: 0, group: SUPERTRENDS, inline: 'range' },
        { key: 'factorStep', title: 'Step', type: 'float', defval: 0.5, min: 0, step: 0.1, group: SUPERTRENDS, tooltip: 'Distance between two factors. 0 uses the lowest factor alone.' },
        { key: 'memory', title: 'Performance memory', type: 'float', defval: 10, min: 2, group: SUPERTRENDS, tooltip: 'Over how many candles, roughly, the performance of a factor counts.' },
        { key: 'follow', title: 'Follow group', type: 'string', defval: 'Best', options: ['Best', 'Average', 'Worst'], group: SUPERTRENDS, tooltip: 'The factors are grouped by performance; the stop uses the mean factor of this group.' },
        { key: 'maxPasses', title: 'Maximum passes', type: 'int', defval: 1000, min: 0, group: CALCULATION, tooltip: 'Limit on refining the groups of a candle. They usually settle after a few passes.' },
        { key: 'candles', title: 'Candles calculated', type: 'int', defval: 10000, min: 0, group: CALCULATION },
        { key: 'colorCandles', title: 'Colour candles', type: 'bool', defval: true, group: DISPLAY, tooltip: 'In the colour of the trend, the fuller the better the followed factors performed.' },
        { key: 'showSignals', title: 'Show signals', type: 'bool', defval: true, group: DISPLAY },
        { key: 'showDashboard', title: 'Show dashboard', type: 'bool', defval: true, group: DISPLAY },
        colorSetting('fallingColor', 'Stop falling', INK.down),
        colorSetting('risingColor', 'Stop rising', INK.up),
        colorSetting('averageFallingColor', 'Average falling', INK.down, 'Drawn at half strength.'),
        colorSetting('averageRisingColor', 'Average rising', INK.up, 'Drawn at half strength.'),
        ...tableSettings(TABLE_PLACE.supertrend).map((i) => ({ ...i, when: { key: 'showDashboard', equals: true } })),
    ],
    alerts: [
        { id: 'up', title: 'Trend turns up' },
        { id: 'down', title: 'Trend turns down' },
    ],
    history: (inputs) => Math.min(MAX_HISTORY, Number(inputs.candles) + Math.max(Number(inputs.atrLength), Math.floor(Number(inputs.memory)) + 1)),
    compute({ bars, inputs, symbol, timeframe, theme, id }) {
        const key = `${id('')}|${symbol}|${timeframe}`;
        const { stop, trend, average, strength, groups, closed } = computeSuperTrend(bars, superTrendSettings(inputs), parts.get(key));
        parts.set(key, closed);
        const inks = [String(inputs.fallingColor), String(inputs.risingColor)] as const;
        const averageInks = [tint(String(inputs.averageFallingColor), HALF), tint(String(inputs.averageRisingColor), HALF)] as const;

        const above = (i: number): boolean => bars[i]!.close > average[i]!;
        const started = (i: number): boolean => i > 0 && !Number.isNaN(stop[i - 1]!);
        const flips = (i: number): boolean => started(i) && trend[i] !== trend[i - 1];
        const crosses = (i: number): boolean => started(i) && above(i) !== above(i - 1);

        const turns = bars.flatMap((b, i) => (flips(i) ? [{ time: b.time, stop: stop[i]!, rising: trend[i] === 1, score: Math.floor(strength[i]! * 10) }] : []));
        const rows: Cell[][] = [
            ['Group', 'Size', { text: 'Dispersion', tooltip: 'How far apart the performances within the group are, on average.' }, 'Factors'],
            ...groups.map((g) => [g.name, String(g.factors.length), g.factors.length ? short(g.dispersion) : '–', g.factors.map(short).join(', ')]),
        ];
        return {
            series: [
                plot({ id: id('stop'), title: 'Stop', bars, values: stop.map((v, i) => (flips(i) ? NaN : v)), color: inks[0], colors: Array.from(trend, (t) => inks[t === 1 ? 1 : 0]), width: WIDTH.main }),
                plot({ id: id('average'), title: 'Average', bars, values: average.map((v, i) => (crosses(i) ? NaN : v)), color: averageInks[0], colors: bars.map((_, i) => averageInks[above(i) ? 1 : 0]) }),
            ],
            ...(inputs.colorCandles !== false
                ? { barColors: bars.flatMap((b, i) => (Number.isNaN(stop[i]!) ? [] : [{ time: b.time, color: tint(inks[trend[i] === 1 ? 1 : 0], FAINT + (1 - FAINT) * Math.min(strength[i]!, 1)) }])) }
                : {}),
            ...(inputs.showSignals !== false
                ? {
                      labels: turns.map((t) =>
                          mark({
                              id: id(`turn-${t.time}`),
                              x: t.time,
                              y: t.stop,
                              style: t.rising ? 'label_up' : 'label_down',
                              color: inks[t.rising ? 1 : 0],
                              text: String(t.score),
                              tooltip: `The trend turned ${t.rising ? 'up' : 'down'} with strength ${t.score}: how much of the recent price movement the followed factors caught, from 0 (nothing) to 10 (all of it).`,
                          }),
                      ),
                  }
                : {}),
            ...(inputs.showDashboard !== false && groups.length ? { tables: [table({ id: id('dashboard'), theme, rows, position: String(inputs.tablePosition), size: String(inputs.tableSize) })] } : {}),
            signals: turns.map((t): Signal => ({ id: t.rising ? 'up' : 'down', message: `SuperTrend AI turned ${t.rising ? 'up' : 'down'} with strength ${t.score}`, time: t.time, atClose: true })),
        };
    },
});