// Closes beyond the previous period's high or low, each followed as a trade with a target and a
// stop, and the score of those trades.
import type { DrawingBox, DrawingLabel, InputValue, OHLCV } from '@vela/plugin';
import { atr } from '@vela/core/native-indicators/classics/math';
import { formatPrice } from '../format';
import { tfMinutes } from '../timeframes';
import { MAX_HISTORY, registerStudy, type Signal } from './engine';
import { ALPHA, INK, TABLE_PLACE, box, colorSetting, line, mark, table, tableSettings, tint, type Cell } from './style';
import { MINUTE, candlesPer, periodStart } from './time';

const ATR_LENGTH = 200;
const HISTORY = 5_000;
const DAY_MINUTES = 1_440;

export interface BreakoutSettings {
    targetMode: 'Ratio' | 'Percent';
    ratioWin: number;
    ratioLoss: number;
    percentTarget: number;
    percentStop: number;
    stopFrom: 'Average range' | 'ATR' | 'Last swing';
    distanceMultiple: number;
    swingLength: number;
    detectFalse: boolean;
    closeAtPeriodEnd: boolean;
}

/** All positions are candle indexes. */
export interface LevelLine {
    side: 'high' | 'low';
    price: number;
    from: number;
    to: number;
    crossed: boolean;
}

export interface Trade {
    up: boolean;
    from: number;
    to: number;
    entry: number;
    /** NaN: none. */
    target: number;
    stop: number;
    /** `decided`: closed at or beyond its target or stop. */
    result: { won: boolean; decided: boolean } | null;
}

export interface BreakoutEvent {
    kind: 'breakout' | 'false' | 'target' | 'stop';
    up: boolean;
    at: number;
    price: number;
    atClose: boolean;
}

export interface Score {
    breakouts: number;
    wins: number;
    targets: number;
    losses: number;
    stops: number;
    falses: number;
}

export interface Breakouts {
    /** First candle of each period. */
    periods: number[];
    levels: LevelLine[];
    /** Finished trades in the order they closed, then the open ones. */
    trades: Trade[];
    events: BreakoutEvent[];
    up: Score;
    down: Score;
}

interface Side {
    up: boolean;
    level: LevelLine | null;
    wasCrossed: boolean;
    breakout: boolean;
    trade: Trade | null;
    score: Score;
    /** Latest confirmed swing on the stop's side: a low for upward trades. */
    swing: number;
}

/** The period's timeframe for these settings on a chart of `chart`. */
export function breakoutPeriod(inputs: Record<string, InputValue>, chart: string): string {
    const own = tfMinutes(chart);
    if (own === null) throw new Error(`Breakout Detector does not work on the timeframe "${chart}"; choose minutes, days, weeks or months`);
    if (inputs.periodFrom !== 'Multiple of the chart') {
        const chosen = tfMinutes(String(inputs.timeframe));
        return chosen !== null && chosen > own ? String(inputs.timeframe) : chart;
    }
    const multiple = Number(inputs.multiple);
    const calendar = /^(\d*)([DWM])$/.exec(chart.trim());
    if (calendar) return `${Number(calendar[1] || 1) * multiple}${calendar[2]}`;
    const minutes = own * multiple;
    return minutes >= DAY_MINUTES ? `${Math.round(minutes / DAY_MINUTES)}D` : String(minutes);
}

/** 'D' → '1 day', '240' → '4 hours'. */
export function periodName(timeframe: string): string {
    const calendar = /^(\d*)([DWM])$/.exec(timeframe.trim());
    const minutes = tfMinutes(timeframe)!;
    const [count, unit] = calendar
        ? [Number(calendar[1] || 1), { D: 'day', W: 'week', M: 'month' }[calendar[2] as 'D' | 'W' | 'M']]
        : minutes % DAY_MINUTES === 0
          ? [minutes / DAY_MINUTES, 'day']
          : minutes % 60 === 0
            ? [minutes / 60, 'hour']
            : [minutes, 'minute'];
    return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/** The swing at `p`: beyond `left` candles before it and the one after. Of equal ones the latest counts. */
function isSwing(bars: readonly OHLCV[], p: number, left: number, high: boolean): boolean {
    if (p < left) return false;
    const above = (a: OHLCV, b: OHLCV): number => (high ? a.high - b.high : b.low - a.low);
    if (!(above(bars[p]!, bars[p + 1]!) > 0)) return false;
    for (let k = 1; k <= left; k++) if (!(above(bars[p]!, bars[p - k]!) >= 0)) return false;
    return true;
}

export function computeBreakouts(bars: readonly OHLCV[], chart: string, period: string, s: BreakoutSettings): Breakouts {
    const score = (): Score => ({ breakouts: 0, wins: 0, targets: 0, losses: 0, stops: 0, falses: 0 });
    const side = (up: boolean): Side => ({ up, level: null, wasCrossed: false, breakout: false, trade: null, score: score(), swing: NaN });
    const upper = side(true);
    const lower = side(false);
    const out: Breakouts = { periods: [], levels: [], trades: [], events: [], up: upper.score, down: lower.score };
    if (bars.length === 0) return out;

    const ratio = s.targetMode === 'Ratio';
    const byAtr = ratio && s.stopFrom === 'ATR';
    const bySwing = ratio && s.stopFrom === 'Last swing';
    const averageTrue = byAtr ? atr(bars, ATR_LENGTH) : [];
    let rangeSum = 0;

    let start = periodStart(bars[0]!.time, period);
    // Extremes of a period whose first candles are not loaded are not its extremes.
    let complete = bars[0]!.time - start < tfMinutes(chart)! * MINUTE;
    if (complete) out.periods.push(0);
    let highAt = 0;
    let lowAt = 0;

    const open = (x: Side, i: number): void => {
        const entry = bars[i]!.close;
        const sign = x.up ? 1 : -1;
        let stop: number;
        let target: number;
        if (!ratio) {
            stop = entry * (1 - (sign * s.percentStop) / 100);
            target = entry * (1 + (sign * s.percentTarget) / 100);
        } else {
            const distance = bySwing ? sign * (entry - x.swing) : (byAtr ? averageTrue[i]! : rangeSum / (i + 1)) * s.distanceMultiple;
            stop = entry - sign * distance;
            target = s.ratioLoss > 0 ? entry + (sign * distance * s.ratioWin) / s.ratioLoss : NaN;
        }
        x.trade = { up: x.up, from: i, to: i, entry, target, stop, result: null };
        x.score.breakouts++;
        out.events.push({ kind: 'breakout', up: x.up, at: i, price: x.level!.price, atClose: true });
    };

    const finish = (x: Side, t: Trade, i: number, won: boolean, hit: boolean, atClose = true): void => {
        t.result = { won, decided: hit };
        out.trades.push(t);
        x.trade = null;
        x.score[won ? 'wins' : 'losses']++;
        if (!hit) return;
        x.score[won ? 'targets' : 'stops']++;
        out.events.push({ kind: won ? 'target' : 'stop', up: x.up, at: i, price: won ? t.target : t.stop, atClose });
    };

    const follow = (x: Side, opposite: Side, i: number, newPeriod: boolean): void => {
        if (x.breakout) return open(x, i);
        const t = x.trade;
        if (!t) return;
        const b = bars[i]!;
        const ahead = (price: number, of: number): number => (x.up ? price - of : of - price);
        t.to = i;
        if (opposite.breakout || (s.closeAtPeriodEnd && newPeriod)) {
            const won = ahead(b.close, t.entry) >= 0;
            finish(x, t, i, won, won ? ahead(b.close, t.target) >= 0 : ahead(b.close, t.stop) <= 0);
        } else if (s.detectFalse && i === t.from + 1 && ahead(b.close, x.level!.price) < 0) {
            x.score.falses++;
            x.trade = null;
            out.events.push({ kind: 'false', up: x.up, at: i, price: x.level!.price, atClose: true });
        } else if (ahead(x.up ? b.high : b.low, t.target) > 0) finish(x, t, i, true, true, false);
        else if (ahead(b.close, t.stop) < 0) finish(x, t, i, false, true);
    };

    for (let i = 0; i < bars.length; i++) {
        const b = bars[i]!;
        rangeSum += b.high - b.low;
        if (bySwing && i > 0) {
            if (isSwing(bars, i - 1, s.swingLength, false)) upper.swing = bars[i - 1]!.low;
            if (isSwing(bars, i - 1, s.swingLength, true)) lower.swing = bars[i - 1]!.high;
        }

        const now = periodStart(b.time, period);
        const newPeriod = now !== start;
        for (const x of [upper, lower]) {
            x.wasCrossed = x.level?.crossed ?? false;
            if (newPeriod) {
                const at = x.up ? highAt : lowAt;
                if (x.level && !x.level.crossed) x.level.to = at;
                if (complete) {
                    x.level = { side: x.up ? 'high' : 'low', price: x.up ? bars[at]!.high : bars[at]!.low, from: at, to: at, crossed: false };
                    out.levels.push(x.level);
                }
            }
        }
        if (newPeriod) {
            start = now;
            complete = true;
            out.periods.push(i);
            highAt = lowAt = i;
        } else {
            if (b.high >= bars[highAt]!.high) highAt = i;
            if (b.low <= bars[lowAt]!.low) lowAt = i;
        }

        const ready = !byAtr || i > ATR_LENGTH;
        for (const x of [upper, lower]) {
            const l = x.level;
            if (l && !l.crossed) {
                l.to = i;
                l.crossed = x.up ? b.close > l.price : b.close < l.price;
            }
            x.breakout = !!l?.crossed && !x.wasCrossed && !x.trade && ready;
        }
        follow(upper, lower, i, newPeriod);
        follow(lower, upper, i, newPeriod);
    }
    for (const x of [upper, lower]) if (x.trade) out.trades.push(x.trade);
    return out;
}

export function breakoutSettings(i: Record<string, InputValue>): BreakoutSettings {
    return {
        targetMode: i.targetMode as BreakoutSettings['targetMode'],
        ratioWin: Number(i.ratioWin),
        ratioLoss: Number(i.ratioLoss),
        percentTarget: Number(i.percentTarget),
        percentStop: Number(i.percentStop),
        stopFrom: i.stopFrom as BreakoutSettings['stopFrom'],
        distanceMultiple: Number(i.distanceMultiple),
        swingLength: Number(i.swingLength),
        detectFalse: i.detectFalse === true,
        closeAtPeriodEnd: i.closeAtPeriodEnd === true,
    };
}

const PERIOD = 'Period';
const TRADES = 'Target and stop';
const SHOW = 'Display';
const RATIO = { key: 'targetMode', equals: 'Ratio' };
const PERCENT = { key: 'targetMode', equals: 'Percent' };
const EVENT_NAME = { breakout: 'breakout', false: 'false breakout', target: 'target reached', stop: 'stop reached' } as const;

registerStudy({
    id: 'breakout-detector',
    title: 'Breakout Detector',
    overlay: true,
    inputs: [
        { key: 'periodFrom', title: 'Period from', type: 'string', defval: 'Timeframe', options: ['Timeframe', 'Multiple of the chart'], group: PERIOD },
        { key: 'timeframe', title: 'Timeframe', type: 'timeframe', defval: 'D', group: PERIOD, when: { key: 'periodFrom', equals: 'Timeframe' }, tooltip: "The chart's own timeframe is used when it is not lower than this one." },
        { key: 'multiple', title: 'Multiple', type: 'int', defval: 3, min: 1, max: 20, group: PERIOD, when: { key: 'periodFrom', equals: 'Multiple of the chart' } },
        { key: 'targetMode', title: 'Target and stop', type: 'string', defval: 'Ratio', options: ['Ratio', 'Percent'], group: TRADES },
        { key: 'ratioWin', title: 'Ratio win part', type: 'float', defval: 2, min: 0, group: TRADES, inline: 'ratio', when: RATIO },
        { key: 'ratioLoss', title: 'Ratio loss part', type: 'float', defval: 1, min: 0, group: TRADES, inline: 'ratio', when: RATIO, tooltip: 'With 0 a trade has no target.' },
        { key: 'percentTarget', title: 'Percent target', type: 'float', defval: 5, min: 0.01, group: TRADES, inline: 'percent', when: PERCENT },
        { key: 'percentStop', title: 'Percent stop', type: 'float', defval: 2, min: 0.01, group: TRADES, inline: 'percent', when: PERCENT },
        { key: 'stopFrom', title: 'Stop distance from', type: 'string', defval: 'Average range', options: ['Average range', 'ATR', 'Last swing'], group: TRADES, when: RATIO, tooltip: 'Average range: mean height of all candles so far. ATR: length 200, so the first 201 candles give no breakout.' },
        { key: 'distanceMultiple', title: 'Distance multiple', type: 'float', defval: 3, min: 1, max: 20, group: TRADES, when: [RATIO, { key: 'stopFrom', anyOf: ['Average range', 'ATR'] }] },
        { key: 'swingLength', title: 'Swing length', type: 'int', defval: 10, min: 1, max: 20, group: TRADES, when: [RATIO, { key: 'stopFrom', equals: 'Last swing' }] },
        { key: 'detectFalse', title: 'Detect false breakouts', type: 'bool', defval: true, group: TRADES, tooltip: 'A close back inside the level on the candle after the breakout; it counts neither as a win nor as a loss.' },
        { key: 'closeAtPeriodEnd', title: 'Close trades at period end', type: 'bool', defval: false, group: TRADES },
        { key: 'showPeriods', title: 'Show period change', type: 'bool', defval: true, group: SHOW },
        { key: 'undecidedStyle', title: 'Outline of undecided trades', type: 'string', defval: 'Dotted', options: ['Solid', 'Dashed', 'Dotted'], group: SHOW, tooltip: 'Trades closed between their target and their stop.' },
        { key: 'showDashboard', title: 'Show dashboard', type: 'bool', defval: true, group: SHOW },
        ...tableSettings(TABLE_PLACE.breakout).map((x) => ({ ...x, when: { key: 'showDashboard', equals: true } })),
        colorSetting('targetColor', 'Target', INK.target),
        colorSetting('stopColor', 'Stop', INK.stop),
        { ...colorSetting('falseColor', 'False breakout', INK.spent), when: { key: 'detectFalse', equals: true } },
        colorSetting('highColor', 'Previous high', INK.down),
        colorSetting('lowColor', 'Previous low', INK.up),
    ],
    alerts: [
        { id: 'breakout-up', title: 'Bullish breakout' },
        { id: 'breakout-down', title: 'Bearish breakout' },
        { id: 'false-up', title: 'Bullish false breakout' },
        { id: 'false-down', title: 'Bearish false breakout' },
        { id: 'target-up', title: 'Bullish target' },
        { id: 'target-down', title: 'Bearish target' },
        { id: 'stop-up', title: 'Bullish stop' },
        { id: 'stop-down', title: 'Bearish stop' },
    ],
    history: (inputs, chart) => Math.min(MAX_HISTORY, Math.max(HISTORY, 2 * candlesPer(breakoutPeriod(inputs, chart), chart))),
    compute({ bars, inputs, symbol, timeframe, theme, id }) {
        if (bars.length === 0) return {};
        const period = breakoutPeriod(inputs, timeframe);
        if (candlesPer(period, timeframe) > MAX_HISTORY) throw new Error(`A period of ${periodName(period)} has more candles than can be loaded; choose a shorter period or a higher chart timeframe`);
        const r = computeBreakouts(bars, timeframe, period, breakoutSettings(inputs));
        const time = (i: number): number => bars[i]!.time;
        const half = (bars.length > 1 ? time(bars.length - 1) - time(bars.length - 2) : tfMinutes(timeframe)! * MINUTE) / 2;
        const undecided = String(inputs.undecidedStyle).toLowerCase() as DrawingBox['borderStyle'];

        const boxes = r.trades.flatMap((t): DrawingBox[] =>
            (['target', 'stop'] as const).flatMap((part) => {
                if (!Number.isFinite(t[part])) return [];
                const ink = String(inputs[`${part}Color`]);
                const outlined = t.result && t.result.won === (part === 'target');
                return box({
                    id: id(`${t.up ? 'up' : 'down'}-${part}-${time(t.from)}`),
                    left: time(t.from),
                    right: time(t.to),
                    top: Math.max(t.entry, t[part]),
                    bottom: Math.min(t.entry, t[part]),
                    bgColor: tint(ink, ALPHA.zone),
                    ...(outlined ? { borderColor: tint(ink, ALPHA.border), borderStyle: t.result!.decided ? 'solid' : undecided } : {}),
                });
            }),
        );

        const labels = r.events.flatMap((e): DrawingLabel[] => {
            const name = id(`${e.kind}-${e.up ? 'up' : 'down'}-${time(e.at)}`);
            const at = { id: name, x: time(e.at), y: e.up ? bars[e.at]!.low : bars[e.at]!.high };
            if (e.kind === 'breakout') return [mark({ ...at, yloc: e.up ? 'belowbar' : 'abovebar', style: e.up ? 'triangleup' : 'triangledown', color: e.up ? INK.up : INK.down })];
            if (e.kind !== 'false') return [];
            return [mark({ ...at, y: e.up ? bars[e.at]!.high : bars[e.at]!.low, yloc: e.up ? 'abovebar' : 'belowbar', style: e.up ? 'label_down' : 'label_up', color: String(inputs.falseColor), text: 'F', tooltip: 'False breakout' })];
        });

        const row = (name: Cell, s: Score[]): Cell[] => {
            const sum = (k: keyof Score): string => String(s.reduce((n, x) => n + x[k], 0));
            return [name, sum('breakouts'), sum('wins'), sum('targets'), sum('losses'), sum('stops'), ...(inputs.detectFalse ? [sum('falses')] : [])];
        };
        return {
            boxes,
            labels,
            lines: r.levels.map((l) =>
                line({ id: id(`${l.side}-${time(l.from)}`), x1: time(l.from), x2: time(l.to), y1: l.price, y2: l.price, color: tint(String(inputs[`${l.side}Color`]), ALPHA.border) }),
            ),
            backgrounds: inputs.showPeriods
                ? r.periods.map((i) => ({ id: id(`period-${time(i)}`), paneId: '', from: time(i) - half, to: time(i) + half, color: tint(INK.neutral, ALPHA.wash) }))
                : [],
            tables: inputs.showDashboard
                ? [
                      table({
                          id: id('dashboard'),
                          theme,
                          position: String(inputs.tablePosition),
                          size: String(inputs.tableSize),
                          rows: [
                              [
                                  { text: `Period ${periodName(period)}`, tooltip: `since ${new Date(time(0)).toISOString().slice(0, 10)}` },
                                  'Breakouts', 'Wins', 'Target hit', 'Losses', 'Stop hit', ...(inputs.detectFalse ? ['False breakouts'] : []),
                              ],
                              row({ text: 'Bullish', color: INK.up }, [r.up]),
                              row({ text: 'Bearish', color: INK.down }, [r.down]),
                              row('Total', [r.up, r.down]),
                          ],
                      }),
                  ]
                : [],
            signals: r.events.map((e): Signal => ({
                id: `${e.kind}-${e.up ? 'up' : 'down'}`,
                time: time(e.at),
                atClose: e.atClose,
                // Written when it is announced: formatting the price of every past signal costs more than the whole calculation.
                get message() {
                    return `${e.up ? 'Bullish' : 'Bearish'} ${EVENT_NAME[e.kind]} at ${formatPrice(symbol, e.price)}`;
                },
            })),
        };
    },
});
