// The range of the day's opening window, targets at equal steps on both sides of it, breakout
// signals, and a moving average that starts anew every day.
import type { Background, DrawingBox, DrawingLabel, DrawingLine, OHLCV } from '@vela/plugin';
import { formatPrice } from '../format';
import { registerStudy, type Signal } from './engine';
import { ALPHA, INK, TEXT_SIZES, box, colorSetting, line, mark, note, plot, tint } from './style';
import { MINUTE, dayStart, isIntraday, offsetOf, parseSession, periodStart, sessionStart, type SessionHours } from './time';
import { tfMinutes } from '../timeframes';
import { candleMs, sessionHistory } from './trading-sessions';

/** A price this small a part of a step past a target still counts as on it. */
const TOLERANCE = 1e-6;
/** Per side and day. A range of one tick would otherwise ask for hundreds of thousands. */
const MAX_TARGETS = 200;

export type AverageType = 'SMA' | 'EMA' | 'RMA' | 'WMA' | 'VWMA';

export interface OpeningSettings {
    /** From the day's first candle (UTC) to the end of the period it lies in, or the user's own hours. */
    window: { period: string } | { hours: SessionHours; offset: number };
    bias: boolean;
    /** Target step as a part of the range. */
    step: number;
    wicks: boolean;
    adaptive: boolean;
    average: { type: AverageType; length: number } | null;
}

export interface Target {
    /** 1, 2, … from the range outwards. */
    n: number;
    price: number;
    /** Candle indexes; `to` may be one past the last candle. */
    from: number;
    to: number;
}

export interface OpeningDay {
    /** Candle indexes: the window's first and last candle, the first one after it (-1 = none, or the window was flat), and the day's last. */
    start: number;
    end: number;
    after: number;
    last: number;
    high: number;
    low: number;
    mid: number;
    /** This day's middle against the previous one's: 1 above, -1 below, 0 equal or no previous day. */
    direction: number;
    up: Target[];
    down: Target[];
    signals: Array<{ index: number; up: boolean }>;
}

export function computeOpening(bars: readonly OHLCV[], s: OpeningSettings, ms: number): { days: OpeningDay[]; average: number[] } {
    const days: OpeningDay[] = [];
    const windowAt = windowOf(s.window);
    let window: number | null = null;
    let day: OpeningDay | null = null;
    let previousMid = NaN;
    let armedUp = true;
    let armedDown = true;
    let topReached = 0;
    let lowReached = 0;
    for (let i = 0; i < bars.length; i++) {
        const b = bars[i]!;
        const now = windowAt(b.time);
        if (now !== null && now.key !== window) {
            const complete = i > 0 || b.time - ms < now.key;
            // Also of a flat window: its one price is its middle.
            previousMid = day ? (day.high + day.low) / 2 : NaN;
            day = complete ? { start: i, end: i, after: -1, last: i, high: b.high, low: b.low, mid: NaN, direction: 0, up: [], down: [], signals: [] } : null;
            if (day) days.push(day);
            armedUp = armedDown = true;
        }
        window = now ? now.key : window;
        if (!day) continue;
        day.last = i;
        if (now) {
            day.end = i;
            day.high = Math.max(day.high, b.high);
            day.low = Math.min(day.low, b.low);
            continue;
        }
        if (day.high === day.low) continue;
        if (day.after < 0) {
            day.after = i;
            day.mid = (day.high + day.low) / 2;
            day.direction = Number.isNaN(previousMid) ? 0 : Math.sign(day.mid - previousMid);
            topReached = -Infinity;
            lowReached = Infinity;
        }

        const step = (day.high - day.low) * s.step;
        const top = s.wicks ? b.high : b.close;
        const bottom = s.wicks ? b.low : b.close;
        topReached = Math.max(topReached, top);
        lowReached = Math.min(lowReached, bottom);
        extend(day.up, (topReached - day.high) / step, (top - day.high) / step, i, day.high, step, s.adaptive);
        extend(day.down, (day.low - lowReached) / step, (day.low - bottom) / step, i, day.low, -step, s.adaptive);

        const before = bars[i - 1]!.close;
        const upFrom = day.high + (s.bias && day.direction < 0 ? step : 0);
        const downFrom = day.low - (s.bias && day.direction > 0 ? step : 0);
        if (armedUp && before <= upFrom && b.close > upFrom) {
            day.signals.push({ index: i, up: true });
            armedUp = false;
        }
        if (armedDown && before >= downFrom && b.close < downFrom) {
            day.signals.push({ index: i, up: false });
            armedDown = false;
        }
        if (b.close < day.mid) armedUp = true;
        if (b.close > day.mid) armedDown = true;
    }
    return { days, average: s.average ? dailyAverage(bars, days, s.average.type, s.average.length) : [] };
}

/** The window `time` lies in, named by its start. */
function windowOf(w: OpeningSettings['window']): (time: number) => { key: number } | null {
    if ('hours' in w) {
        return (time) => {
            const key = sessionStart(time, w.hours, w.offset);
            return key === null ? null : { key };
        };
    }
    const length = tfMinutes(w.period)! * MINUTE;
    let key = NaN;
    let end = NaN;
    return (time) => {
        const today = dayStart(time);
        if (today !== key) {
            key = today;
            end = periodStart(time, w.period) + length;
        }
        return time < end ? { key } : null;
    };
}

const steps = (x: number): number => Math.min(MAX_TARGETS, Math.max(0, Math.ceil(x - TOLERANCE)));

/** Add the targets the furthest price (`reached`, in steps from the range) asks for on candle `i`, and lengthen them. */
function extend(targets: Target[], reached: number, current: number, i: number, edge: number, step: number, adaptive: boolean): void {
    const count = Math.max(1, steps(reached));
    while (targets.length < count) {
        const n = targets.length + 1;
        targets.push({ n, price: edge + n * step, from: i - 1, to: i });
    }
    if (!adaptive) for (const t of targets) t.to = i;
    else {
        const cur = steps(current);
        for (let n = Math.max(1, cur - 2); n <= cur; n++) targets[n - 1]!.to = i + 1;
    }
}

/** Average of the closes since the day's window began, over at most `length` candles; the
 *  window's first candle is a gap and its close is not part of it. */
function dailyAverage(bars: readonly OHLCV[], days: readonly OpeningDay[], type: AverageType, length: number): number[] {
    const out = new Array<number>(bars.length).fill(NaN);
    const size = bars.length;
    // Sums since the day's start, of closes relative to its first: small numbers lose no digits.
    const sum = new Float64Array(size);
    const weighted = new Float64Array(size);
    const volume = new Float64Array(size);
    for (const d of days) {
        const base = bars[d.start]!.close;
        let value = 0;
        for (let i = d.start + 1; i <= d.last; i++) {
            const b = bars[i]!;
            const n = i - d.start;
            const len = Math.min(n, length);
            if (type === 'EMA' || type === 'RMA') {
                value = n === 1 ? b.close : value + (type === 'EMA' ? 2 / (len + 1) : 1 / len) * (b.close - value);
                out[i] = value;
                continue;
            }
            const close = b.close - base;
            const v = type === 'VWMA' ? (b.volume ?? 0) : 1;
            sum[i] = (n === 1 ? 0 : sum[i - 1]!) + close * v;
            weighted[i] = (n === 1 ? 0 : weighted[i - 1]!) + close * n;
            volume[i] = (n === 1 ? 0 : volume[i - 1]!) + v;
            const from = i - len;
            const at = (a: Float64Array): number => a[i]! - (from === d.start ? 0 : a[from]!);
            if (type === 'WMA') out[i] = base + (at(weighted) - (from - d.start) * at(sum)) / ((len * (len + 1)) / 2);
            else if (at(volume) > 0) out[i] = base + at(sum) / at(volume);
        }
    }
    return out;
}

const TIME_ZONES = ['-10', '-8', '-7', '-6', '-5', '-4', '-3', '+0', '+1', '+2', '+3', '+3:30', '+4', '+5', '+5:30', '+5:45', '+6', '+6:30', '+7', '+8', '+9', '+9:30', '+10', '+11', '+12', '+12:45', '+13'].map((z) => `UTC${z}`);
const RANGE = 'Opening range';
const SIGNALS = 'Signals';
const TARGETS = 'Targets';
const AVERAGE = 'Moving average';
const whenSignals = { key: 'showSignals', equals: true };
const whenTargets = { key: 'showTargets', equals: true };
const whenAverage = { key: 'showAverage', equals: true };

registerStudy({
    id: 'opening-range-targets',
    title: 'Opening Range & Targets',
    shortTitle: 'OR & Targets',
    overlay: true,
    inputs: [
        { key: 'showPastDays', title: 'Show past days', type: 'bool', defval: true, group: RANGE },
        { key: 'rangePeriod', title: 'Range period', type: 'timeframe', defval: '30', group: RANGE, when: { key: 'ownHours', equals: false }, tooltip: 'The range is measured from the first candle of the day (UTC) until this period ends.' },
        { key: 'ownHours', title: 'Use own hours', type: 'bool', defval: false, group: RANGE },
        { key: 'hours', title: 'Hours', type: 'session', defval: '0930-0945', group: RANGE, when: { key: 'ownHours', equals: true } },
        { key: 'timeZone', title: 'Time zone', type: 'string', defval: 'UTC-5', options: TIME_ZONES, group: RANGE, when: { key: 'ownHours', equals: true }, tooltip: 'A fixed offset, without daylight saving.' },
        { key: 'showSignals', title: 'Show breakout signals', type: 'bool', defval: true, group: SIGNALS },
        { key: 'bias', title: 'Bias', type: 'string', defval: 'No bias', options: ['No bias', 'Daily bias'], group: SIGNALS, tooltip: 'Daily bias: against the direction of the day a breakout must pass target 1 instead of the range.' },
        { key: 'signalSize', title: 'Signal size', type: 'string', defval: 'Small', options: TEXT_SIZES, group: SIGNALS, when: whenSignals },
        { ...colorSetting('upSignalColor', 'Up signal', INK.up), when: whenSignals },
        { ...colorSetting('downSignalColor', 'Down signal', INK.down), when: whenSignals },
        { key: 'showTargets', title: 'Show targets', type: 'bool', defval: true, group: TARGETS },
        { key: 'targetStep', title: 'Target step % of range', type: 'float', defval: 50, min: 1, step: 1, group: TARGETS },
        { key: 'targetSource', title: 'Target price source', type: 'string', defval: 'Close', options: ['Close', 'High/Low'], group: TARGETS, when: whenTargets, tooltip: 'The price that has to reach a target before the next one appears.' },
        { key: 'targetDisplay', title: 'Target display', type: 'string', defval: 'Adaptive', options: ['Adaptive', 'Extended'], group: TARGETS, when: whenTargets, tooltip: 'Adaptive: only the targets around the price grow. Extended: every target runs to the end of the day.' },
        { key: 'targetStyle', title: 'Target line style', type: 'string', defval: 'Solid', options: ['Solid', 'Dashed', 'Dotted'], group: TARGETS, when: whenTargets },
        { key: 'textSize', title: 'Text size', type: 'string', defval: 'Small', options: TEXT_SIZES, group: TARGETS },
        { key: 'showAverage', title: 'Moving average', type: 'bool', defval: false, group: AVERAGE, tooltip: 'Starts anew with every opening range.' },
        { key: 'averageLength', title: 'Length', type: 'int', defval: 20, min: 1, group: AVERAGE, when: whenAverage },
        { key: 'averageType', title: 'Type', type: 'string', defval: 'EMA', options: ['SMA', 'EMA', 'RMA', 'WMA', 'VWMA'], group: AVERAGE, when: whenAverage },
        { ...colorSetting('averageColor', 'Moving average', INK.secondary), when: whenAverage },
        { ...colorSetting('bullTargetColor', 'Bull target', INK.up), when: whenTargets },
        colorSetting('bullFillColor', 'Bull fill', INK.up),
        { ...colorSetting('bearTargetColor', 'Bear target', INK.down), when: whenTargets },
        colorSetting('bearFillColor', 'Bear fill', INK.down),
        colorSetting('rangeColor', 'Range levels', INK.neutral),
        colorSetting('highlightColor', 'Range highlight', INK.neutral),
    ],
    alerts: [
        { id: 'up', title: 'Breakout up' },
        { id: 'down', title: 'Breakout down' },
    ],
    history: (_, timeframe) => sessionHistory(3, timeframe),
    compute({ bars, inputs, symbol, timeframe, id }) {
        const ms = candleMs(timeframe);
        const period = String(inputs.rangePeriod) || timeframe;
        const ownHours = inputs.ownHours === true;
        if (!ownHours && !isIntraday(period)) throw new Error('Choose a range period below one day.');
        const showAverage = inputs.showAverage === true;
        const result = computeOpening(bars, {
            window: ownHours ? { hours: parseSession(String(inputs.hours)), offset: offsetOf(String(inputs.timeZone)) } : { period },
            bias: inputs.bias === 'Daily bias',
            step: Number(inputs.targetStep) / 100,
            wicks: inputs.targetSource === 'High/Low',
            adaptive: inputs.targetDisplay === 'Adaptive',
            average: showAverage ? { type: String(inputs.averageType) as AverageType, length: Number(inputs.averageLength) } : null,
        }, ms);
        const newest = result.days.at(-1);
        const days = inputs.showPastDays === true ? result.days : result.days.slice(-1);
        const timeAt = (i: number): number => bars[i]?.time ?? bars.at(-1)!.time + ms;
        const textSize = String(inputs.textSize).toLowerCase() as DrawingLabel['size'];

        const backgrounds: Background[] = [];
        const boxes: DrawingBox[] = [];
        const lines: DrawingLine[] = [];
        const labels: DrawingLabel[] = [];
        for (const d of days) {
            const start = bars[d.start]!.time;
            const flat = d.after < 0 && d.last > d.end;
            if (!flat) backgrounds.push({ id: id(`window-${start}`), paneId: '', from: start, to: timeAt(d.end + 1), color: tint(String(inputs.highlightColor), ALPHA.wash) });
            if (d.after < 0) continue;
            const from = bars[d.after]!.time;
            const to = bars[d.last]!.time;
            const level = (name: string, y: number, style: DrawingLine['style'], text?: string): void => {
                lines.push(line({ id: id(`${name}-${start}`), x1: from, x2: to, y1: y, y2: y, color: String(inputs.rangeColor), style }));
                if (text && d === newest) labels.push(note({ id: id(`${name}-name`), x: to, y, text, size: textSize, style: 'label_left', tooltip: formatPrice(symbol, y) }));
            };
            level('high', d.high, 'solid', 'ORH');
            level('mid', d.mid, 'dashed');
            level('low', d.low, 'solid', 'ORL');
            if (d.direction !== 0) {
                boxes.push(box({ id: id(`fill-${start}`), left: from, right: to, top: d.high, bottom: d.low, bgColor: tint(String(d.direction > 0 ? inputs.bullFillColor : inputs.bearFillColor), ALPHA.wash) }));
            }
            if (inputs.showTargets === true) {
                for (const side of ['up', 'down'] as const) {
                    const ink = String(side === 'up' ? inputs.bullTargetColor : inputs.bearTargetColor);
                    for (const t of d[side]) {
                        const end = timeAt(t.to);
                        lines.push(line({ id: id(`${side}${t.n}-${start}`), x1: bars[t.from]!.time, x2: end, y1: t.price, y2: t.price, color: ink, style: String(inputs.targetStyle).toLowerCase() as DrawingLine['style'] }));
                        if (d === newest) labels.push(note({ id: id(`${side}${t.n}-name`), x: end, y: t.price, text: String(t.n), size: textSize, style: 'label_left', tooltip: formatPrice(symbol, t.price) }));
                    }
                }
            }
            if (inputs.showSignals === true) {
                for (const { index, up } of d.signals) {
                    const x = bars[index]!.time;
                    labels.push(mark({
                        id: id(`signal-${up ? 'up' : 'down'}-${x}`), x, y: up ? d.low : d.high, style: up ? 'triangleup' : 'triangledown',
                        size: String(inputs.signalSize).toLowerCase() as DrawingLabel['size'], color: String(up ? inputs.upSignalColor : inputs.downSignalColor),
                    }));
                }
            }
        }
        const signals = result.days.flatMap((d) =>
            d.signals.map(({ index, up }): Signal => ({
                id: up ? 'up' : 'down',
                message: `Breakout ${up ? 'above' : 'below'} the opening range at ${formatPrice(symbol, bars[index]!.close)}`,
                time: bars[index]!.time,
                atClose: true,
            })),
        );
        return {
            series: showAverage ? [plot({ id: id('average'), title: 'Moving average', bars, values: result.average, color: String(inputs.averageColor) })] : [],
            backgrounds, boxes, lines, labels, signals,
        };
    },
});
