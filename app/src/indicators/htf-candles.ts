// The last candles of a higher timeframe, drawn to the right of the chart's last candle and
// built from the chart's own candles; periods those do not cover come from the exchange.
import type { DrawingBox, DrawingLine, InputValue, OHLCV } from '@vela/plugin';
import { tfMinutes } from '../timeframes';
import { MAX_HISTORY, registerStudy } from './engine';
import { ALPHA, INK, box, colorSetting, line, tint } from './style';
import { MINUTE, candlesPer, periodStart } from './time';

/** Candles between the chart's last one and the first projected one. */
const MARGIN = 2;

export interface HtfCandle {
    /** Open time of its first chart candle. */
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    /** Open times of the chart candles that made the extremes; null: not loaded. */
    highTime: number | null;
    lowTime: number | null;
    /** Chart candles, 0 when not all of them are loaded. */
    count: number;
    up: number;
    down: number;
}

/** '' is the settings dialog's "Chart". */
const wanted = (inputs: Record<string, InputValue>, chart: string): string => String(inputs.timeframe) || chart;

/** Those of the dialog's timeframes that every exchange of the app publishes; asking for another
 *  one would stop the indicator. */
const PUBLISHED = new Set(['1', '3', '5', '15', '30', '60', '120', '240', 'D', 'W', 'M']);

/** `published`: the exchange's candles of `timeframe`, for periods without all their chart candles. */
export function htfCandles(bars: readonly OHLCV[], chart: string, timeframe: string, count: number, published: readonly OHLCV[] = []): HtfCandle[] {
    const own = tfMinutes(chart);
    const long = tfMinutes(timeframe);
    if (own === null || long === null) throw new Error(`Higher Timeframe Candles does not know the timeframe "${own === null ? chart : timeframe}"; choose minutes, days, weeks or months`);
    const each = long <= own;
    const out: HtfCandle[] = [];
    let start = NaN;
    let current: HtfCandle | null = null;
    for (const [i, b] of bars.entries()) {
        const now = each ? b.time : periodStart(b.time, timeframe);
        if (now !== start) {
            start = now;
            // Without its first candle a period has no open and perhaps not its extremes.
            current = i === 0 && b.time - now >= own * MINUTE ? null : { time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, highTime: b.time, lowTime: b.time, count: 0, up: 0, down: 0 };
            if (current) out.push(current);
        }
        if (!current) continue;
        if (b.high >= current.high) [current.high, current.highTime] = [b.high, b.time];
        if (b.low <= current.low) [current.low, current.lowTime] = [b.low, b.time];
        current.close = b.close;
        current.count++;
        if (b.close > b.open) current.up++;
        else if (b.close < b.open) current.down++;
    }
    if (each || bars.length === 0) return out.slice(-count);
    // Only the first loaded period can lack candles; everything before it lacks all.
    const partial = periodStart(bars[0]!.time, timeframe);
    const covered = out[0] ? periodStart(out[0].time, timeframe) : Infinity;
    const older = published.slice(-count).flatMap((c): HtfCandle[] => {
        const now = periodStart(c.time, timeframe);
        if (now >= covered) return [];
        const loaded = now === partial ? bars.filter((b) => b.time < (out[0]?.time ?? Infinity)) : [];
        const origin = (side: 'high' | 'low'): number | null => loaded.filter((b) => b[side] === c[side]).at(-1)?.time ?? null;
        return [{ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close, highTime: origin('high'), lowTime: origin('low'), count: 0, up: 0, down: 0 }];
    });
    return [...older, ...out].slice(-count);
}

/** Are the last `count` periods with candles loaded from their first candle on? */
export function periodsLoaded(bars: readonly OHLCV[], chart: string, timeframe: string, count: number): boolean {
    const own = tfMinutes(chart);
    const long = tfMinutes(timeframe);
    if (own === null || long === null) return false;
    if (long <= own) return bars.length >= count;
    let end = bars.length;
    for (let n = 0; n < count; n++) {
        if (end === 0) return false;
        const start = periodStart(bars[end - 1]!.time, timeframe);
        let low = 0;
        while (low < end) {
            const middle = (low + end) >> 1;
            if (bars[middle]!.time < start) low = middle + 1;
            else end = middle;
        }
        if (end === 0 && bars[0]!.time - start >= own * MINUTE) return false;
    }
    return true;
}

registerStudy({
    id: 'htf-candles',
    title: 'Higher Timeframe Candles',
    shortTitle: 'HTF Candles',
    overlay: true,
    inputs: [
        { key: 'timeframe', title: 'Timeframe', type: 'timeframe', defval: 'D', group: 'Candles', tooltip: "These candles are calculated from the chart's candles. A period that starts before the loaded ones is taken from the exchange, without sentiment bars." },
        { key: 'candleWidth', title: 'Candle width in bars', type: 'int', defval: 6, min: 1, group: 'Candles' },
        { key: 'gap', title: 'Gap', type: 'int', defval: 2, min: 0, group: 'Candles', tooltip: 'In bars.' },
        { key: 'count', title: 'Number of candles', type: 'int', defval: 4, min: 1, max: 50, group: 'Candles' },
        { key: 'showSentiment', title: 'Show sentiment bars', type: 'bool', defval: true, group: 'Candles', tooltip: 'Left: the share of chart candles that closed up. Right: the share that closed down.' },
        colorSetting('upColor', 'Rising body', INK.up),
        colorSetting('downColor', 'Falling body', INK.down),
        { ...colorSetting('upSentimentColor', 'Rising sentiment', INK.up), when: { key: 'showSentiment', equals: true } },
        { ...colorSetting('downSentimentColor', 'Falling sentiment', INK.down), when: { key: 'showSentiment', equals: true } },
        colorSetting('wickColor', 'Wick', INK.neutral),
        colorSetting('connectionColor', 'Connection', INK.neutral),
        colorSetting('extremeColor', 'Extreme connection', INK.neutral),
    ],
    history: (inputs, chart) => Math.min(MAX_HISTORY, Math.max(1, candlesPer(wanted(inputs, chart), chart)) * Number(inputs.count)),
    covered: (inputs, chart, bars) => periodsLoaded(bars, chart, wanted(inputs, chart), Number(inputs.count)),
    timeframes(inputs, chart) {
        const tf = wanted(inputs, chart);
        return PUBLISHED.has(tf) && (tfMinutes(tf) ?? 0) > (tfMinutes(chart) ?? Infinity) ? [{ timeframe: tf, count: Number(inputs.count) }] : [];
    },
    compute({ bars, inputs, timeframe, series, id }) {
        if (bars.length === 0) return {};
        const tf = wanted(inputs, timeframe);
        const candles = htfCandles(bars, timeframe, tf, Number(inputs.count), series(tf));
        if (candles.length === 0 && candlesPer(tf, timeframe) > MAX_HISTORY) throw new Error('One candle of this timeframe has more chart candles than can be loaded; choose a lower timeframe or a higher chart timeframe');

        const last = bars.at(-1)!.time;
        const step = bars.length > 1 ? last - bars.at(-2)!.time : tfMinutes(timeframe)! * MINUTE;
        const width = Number(inputs.candleWidth);
        const leftHalf = Math.round(width / 2);
        const highest = Math.max(...candles.map((c) => c.high));
        const lowest = Math.min(...candles.map((c) => c.low));
        const boxes: DrawingBox[] = [];
        const lines: DrawingLine[] = [];
        for (const [i, c] of candles.entries()) {
            const left = last + (MARGIN + i * (width + Number(inputs.gap))) * step;
            const middle = left + (width / 2) * step;
            const top = Math.max(c.open, c.close);
            const bottom = Math.min(c.open, c.close);
            const ink = String(c.close >= c.open ? inputs.upColor : inputs.downColor);
            const wick = tint(String(inputs.wickColor), ALPHA.border);
            boxes.push(box({ id: id(`body-${c.time}`), left, right: left + width * step, top, bottom, bgColor: tint(ink, ALPHA.zone), borderColor: tint(ink, ALPHA.border) }));
            if (inputs.showSentiment) {
                for (const [name, share, from, to] of [['up', c.up / c.count, 0, leftHalf], ['down', c.down / c.count, leftHalf, width]] as const) {
                    if (share * (top - bottom) > 0 && to > from)
                        boxes.push(box({ id: id(`${name}-${c.time}`), left: left + from * step, right: left + to * step, top: bottom + share * (top - bottom), bottom, bgColor: tint(String(inputs[`${name}SentimentColor`]), ALPHA.row) }));
                }
            }
            if (c.high > top) lines.push(line({ id: id(`upper-wick-${c.time}`), x1: middle, x2: middle, y1: c.high, y2: top, color: wick }));
            if (c.low < bottom) lines.push(line({ id: id(`lower-wick-${c.time}`), x1: middle, x2: middle, y1: c.low, y2: bottom, color: wick }));
            const connect = (name: string, from: number | null, price: number, extreme: boolean): DrawingLine[] =>
                from === null ? [] : [line({ id: id(`${name}-${c.time}`), x1: from, x2: middle, y1: price, y2: price, color: tint(String(extreme ? inputs.extremeColor : inputs.connectionColor), ALPHA.border), style: extreme ? 'solid' : 'dotted' })];
            lines.push(...connect('high', c.highTime, c.high, c.high === highest), ...connect('low', c.lowTime, c.low, c.low === lowest));
        }
        return { boxes, lines };
    },
});
