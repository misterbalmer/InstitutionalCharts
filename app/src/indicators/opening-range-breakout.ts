// The range of a session, extension levels on both sides, the first breakout each way with a
// trade behind a trailing stop, how often the levels were reached, and the session's volume.
import type { Background, DrawingBox, DrawingLabel, Fill, InputSchema, InputValue, LineLikeSeries, OHLCV } from '@vela/plugin';
import { atr, closes, sma, volumes } from '@vela/core/native-indicators/classics/math';
import { formatPrice, priceRuleOf, stepAt } from '../format';
import { registerStudy, type Signal } from './engine';
import { ALPHA, INK, TABLE_PLACE, WIDTH, between, box, colorSetting, mark, note, plot, table, tableSettings, tint, type Cell } from './style';
import { DAY, HOUR, MINUTE, dayStart, offsetOf, parseSession, sessionStart, type SessionHours } from './time';
import { candleMs } from './trading-sessions';

const HISTORY = 5_000;
const VOLUME_LENGTH = 20;
export const STOP_MULTIPLES = [1, 1.5, 2, 2.5, 3];
/** The profile starts this many candles right of the last one; its width is a share of 50 candles. */
const PROFILE_GAP = 25;
const PROFILE_SPAN = 50;

export interface BreakoutSettings {
    hours: SessionHours;
    offset: number;
    /** Weekdays (0 = Sunday) on which the session takes place. */
    days: ReadonlySet<number>;
    bodies: boolean;
    /** Distance of the three levels from the range, in ranges. */
    factors: readonly number[];
    /** When to plot and to open trades; null = always. */
    window: SessionHours | null;
    atrLength: number;
    atrMultiple: number;
}

export type AlertId = 'above' | 'below' | 'up3' | 'down3';

export interface Breakouts {
    /** Per candle; NaN without a range. It still grows while `inSession`. */
    high: number[];
    low: number[];
    complete: boolean[];
    inSession: boolean[];
    inWindow: boolean[];
    /** Candles on which everything started over. */
    reset: boolean[];
    /** Trailing stop of the trade open after the candle, and its direction (0 = none). */
    stop: number[];
    side: number[];
    marks: Array<{ index: number; up: boolean; highVolume: boolean }>;
    crossings: Array<{ index: number; id: AlertId }>;
    sessions: number;
    /** Sessions in which each level was reached. */
    upHits: number[];
    downHits: number[];
    /** Sum of the closed trades, in price units, and the same per `STOP_MULTIPLES`. */
    profit: number;
    comparison: number[];
    /** Session candles (indexes) and prices of the range that stands after the last candle. */
    newest: { first: number; last: number; high: number; low: number } | null;
}

export function computeBreakouts(bars: readonly OHLCV[], s: BreakoutSettings, ms: number): Breakouts {
    const size = bars.length;
    const none = (): number[] => new Array<number>(size).fill(NaN);
    const no = (): boolean[] => new Array<boolean>(size).fill(false);
    const out: Breakouts = {
        high: none(), low: none(), complete: no(), inSession: no(), inWindow: no(), reset: no(), stop: none(), side: new Array<number>(size).fill(0),
        marks: [], crossings: [], sessions: 0, upHits: s.factors.map(() => 0), downHits: s.factors.map(() => 0),
        profit: 0, comparison: STOP_MULTIPLES.map(() => 0), newest: null,
    };
    const range = atr(bars, s.atrLength);
    const averageVolume = sma(volumes(bars), VOLUME_LENGTH);

    let high = NaN;
    let low = NaN;
    let complete = false;
    let mayUp = true;
    let mayDown = true;
    let reachedUp = s.factors.map(() => false);
    let reachedDown = s.factors.map(() => false);
    /** 1 long, -1 short, 0 none. */
    let side = 0;
    let entry = NaN;
    let stop = NaN;
    let compared = 0;
    const comparedStops: Array<number | null> = STOP_MULTIPLES.map(() => null);
    let session: number | null = null;
    /** A session that began before the first candle: its range is unknown. */
    let cut: number | null = null;

    for (let i = 0; i < size; i++) {
        const b = bars[i]!;
        const before = bars[i - 1];
        const started = sessionStart(b.time, s.hours, s.offset, s.days);
        const newDay = before !== undefined && dayStart(b.time, s.offset) !== dayStart(before.time, s.offset);
        if (i === 0 && started !== null && b.time - ms >= started) cut = started;
        if (newDay || (started !== null && started !== session)) {
            out.reset[i] = true;
            high = low = NaN;
            out.newest = null;
            complete = false;
            mayUp = mayDown = true;
            reachedUp = s.factors.map(() => false);
            reachedDown = s.factors.map(() => false);
            side = compared = 0;
            if (newDay) cut = null;
        }
        session = started;
        const inWindow = s.window === null || sessionStart(b.time, s.window, s.offset, s.days) !== null;
        out.inWindow[i] = inWindow;
        out.inSession[i] = started !== null;

        if (started !== null && started !== cut) {
            const top = s.bodies ? Math.max(b.open, b.close) : b.high;
            const bottom = s.bodies ? Math.min(b.open, b.close) : b.low;
            if (Number.isNaN(high)) out.newest = { first: i, last: i, high: top, low: bottom };
            high = Number.isNaN(high) ? top : Math.max(high, top);
            low = Number.isNaN(low) ? bottom : Math.min(low, bottom);
            Object.assign(out.newest!, { last: i, high, low });
        } else if (!Number.isNaN(high) && !complete) {
            complete = true;
            out.sessions++;
        }
        out.high[i] = high;
        out.low[i] = low;
        out.complete[i] = complete;

        if (complete && before) {
            const height = high - low;
            s.factors.forEach((f, k) => {
                if (!reachedUp[k] && b.high >= high + height * f) {
                    reachedUp[k] = true;
                    out.upHits[k]!++;
                }
                if (!reachedDown[k] && b.low <= low - height * f) {
                    reachedDown[k] = true;
                    out.downHits[k]!++;
                }
            });

            const crosses = (price: number): number => (before.close <= price && b.close > price ? 1 : before.close >= price && b.close < price ? -1 : 0);
            const above = crosses(high) > 0;
            const below = crosses(low) < 0;
            if (above) out.crossings.push({ index: i, id: 'above' });
            if (below) out.crossings.push({ index: i, id: 'below' });
            const outer = height * s.factors.at(-1)!;
            if (crosses(high + outer) !== 0) out.crossings.push({ index: i, id: 'up3' });
            if (crosses(low - outer) !== 0) out.crossings.push({ index: i, id: 'down3' });

            if (inWindow && ((above && mayUp) || (below && mayDown))) {
                out.marks.push({ index: i, up: above, highVolume: (b.volume ?? 0) > averageVolume[i]! });
                if (above) mayUp = false;
                else mayDown = false;
                if (side === 0) {
                    side = compared = above ? 1 : -1;
                    entry = above ? high : low;
                    stop = NaN;
                    comparedStops.fill(NaN);
                }
            }
        }

        if (side !== 0) {
            stop = trail(stop, side, b, range[i]! * s.atrMultiple);
            if (!inWindow || side * (b.close - stop) < 0) {
                out.profit += side * (b.close - entry);
                side = 0;
            } else {
                out.stop[i] = stop;
                out.side[i] = side;
            }
        }
        if (compared !== 0) {
            STOP_MULTIPLES.forEach((m, k) => {
                const old = comparedStops[k];
                if (old == null) return;
                const next = trail(old, compared, b, range[i]! * m);
                const closed = !inWindow || compared * (b.close - next) < 0;
                if (closed) out.comparison[k]! += compared * (b.close - entry);
                comparedStops[k] = closed ? null : next;
            });
        }
    }
    return out;
}

/** The stop after candle `b`: behind its far end, and never further away than before. Without
 *  an ATR yet it stays as it was. */
function trail(stop: number, side: number, b: OHLCV, distance: number): number {
    const next = side > 0 ? b.low - distance : b.high + distance;
    if (Number.isNaN(next)) return stop;
    if (Number.isNaN(stop)) return next;
    return side > 0 ? Math.max(stop, next) : Math.min(stop, next);
}

/** Volume by price of the candles `first` … `last`; each candle counts at the row of its close. */
export function sessionProfile(bars: readonly OHLCV[], s: NonNullable<Breakouts['newest']>, rows: number, tick: number): Array<{ bottom: number; top: number; volume: number }> {
    const height = Math.max((s.high - s.low) / rows, tick);
    if (!(height > 0)) return [];
    const count = Math.max(1, Math.min(rows, Math.round((s.high - s.low) / height)));
    const out = Array.from({ length: count }, (_, r) => ({ bottom: s.low + r * height, top: s.low + (r + 1) * height, volume: 0 }));
    for (let i = s.first; i <= s.last; i++) {
        const r = Math.floor((bars[i]!.close - s.low) / height + 1e-9);
        out[Math.max(0, Math.min(count - 1, r))]!.volume += bars[i]!.volume ?? 0;
    }
    return out;
}

const END_TIMES: Record<string, number> = { 'New York close': 17 * HOUR, 'London close': 11 * HOUR + 30 * MINUTE, 'End of day': 23 * HOUR + 59 * MINUTE };
const FIBONACCI = [0.382, 0.618, 1];

function daysOf(text: string): Set<number> {
    if (!/^[1-7]+$/.test(text.trim())) throw new Error('Write the days as digits from 1 (Sunday) to 7 (Saturday), for example 23456.');
    return new Set([...text.trim()].map((d) => Number(d) - 1));
}

function endTime(inputs: Record<string, InputValue>): number {
    const fixed = END_TIMES[String(inputs.endAt)];
    if (fixed !== undefined) return fixed;
    const m = /^(\d{1,2}):?(\d{2})$/.exec(String(inputs.manualEnd).trim());
    const time = m ? Number(m[1]) * HOUR + Number(m[2]) * MINUTE : NaN;
    if (!(time <= DAY) || Number(m![2]) > 59) throw new Error('Write the manual end time as hours and minutes, for example 16:00.');
    return time;
}

const SESSION = 'Session';
const LEVELS = 'Levels';
const PROFILE = 'Volume profile';
const PLOTTING = 'Plotting time';
const TRADE = 'Trailing stop';
const STATISTICS = 'Statistics';
const whenLevels = { key: 'showExtensions', equals: true };
const whenProfile = { key: 'showProfile', equals: true };

registerStudy({
    id: 'opening-range-breakout',
    title: 'Opening Range Breakout',
    shortTitle: 'ORB',
    overlay: true,
    inputs: [
        { key: 'session', title: 'Session', type: 'session', defval: '0930-1000', group: SESSION },
        { key: 'days', title: 'Days', type: 'string', defval: '1234567', group: SESSION, tooltip: '1 = Sunday … 7 = Saturday.' },
        { key: 'timeZone', title: 'Time zone', type: 'string', defval: 'UTC-5', options: Array.from({ length: 25 }, (_, i) => `UTC${i < 12 ? '-' : '+'}${Math.abs(i - 12)}`), group: SESSION, tooltip: 'A fixed offset, without daylight saving.' },
        { key: 'rangeFrom', title: 'Range from', type: 'string', defval: 'High/Low', options: ['High/Low', 'Candle bodies'], group: SESSION },
        { key: 'showExtensions', title: 'Show extension levels', type: 'bool', defval: true, group: LEVELS },
        { key: 'extensionType', title: 'Extension type', type: 'string', defval: 'Multiples', options: ['Multiples', 'Fibonacci'], group: LEVELS, tooltip: 'Distance of the levels from the range, in ranges. Fibonacci: 0.382, 0.618 and 1.' },
        ...[1, 2, 3].map((n): InputSchema => ({ key: `multiple${n}`, title: `Multiple ${n}`, type: 'float', defval: n, min: 0, step: 0.1, group: LEVELS, when: { key: 'extensionType', equals: 'Multiples' } })),
        { key: 'showNames', title: 'Show level names', type: 'bool', defval: true, group: LEVELS },
        { key: 'showProfile', title: 'Show volume profile', type: 'bool', defval: true, group: PROFILE, tooltip: 'Volume by price of the session, right of the last candle, as long as its range stands.' },
        { key: 'profileRows', title: 'Rows', type: 'int', defval: 14, min: 5, max: 50, group: PROFILE, when: whenProfile },
        { key: 'profileWidth', title: 'Profile width %', type: 'int', defval: 30, min: 1, max: 100, group: PROFILE, when: whenProfile, tooltip: 'Length of the longest row, in % of 50 candles.' },
        { key: 'limitPlotting', title: 'Limit plotting time', type: 'bool', defval: true, group: PLOTTING, tooltip: 'Levels, breakouts and trades only from the session\'s start to the end time.' },
        { key: 'endAt', title: 'End at', type: 'string', defval: 'New York close', options: ['New York close', 'London close', 'Manual time', 'End of day'], group: PLOTTING, when: { key: 'limitPlotting', equals: true }, tooltip: '17:00, 11:30, your own time, or 23:59, all in the time zone above.' },
        { key: 'manualEnd', title: 'Manual end time', type: 'string', defval: '16:00', group: PLOTTING, when: [{ key: 'limitPlotting', equals: true }, { key: 'endAt', equals: 'Manual time' }] },
        { key: 'showStop', title: 'Show trailing stop', type: 'bool', defval: false, group: TRADE, tooltip: 'A trade from the first breakout each way, entered at the edge of the range.' },
        { key: 'atrMultiple', title: 'ATR multiple', type: 'float', defval: 2, min: 0.1, step: 0.1, group: TRADE, when: { key: 'showStop', equals: true } },
        { key: 'atrLength', title: 'ATR length', type: 'int', defval: 14, min: 1, group: TRADE },
        { key: 'showHitRates', title: 'Show hit rates', type: 'bool', defval: true, group: STATISTICS },
        { key: 'showComparison', title: 'Show stop comparison', type: 'bool', defval: false, group: STATISTICS, tooltip: 'Which of the ATR multiples 1, 1.5, 2, 2.5 and 3 had the best result.' },
        colorSetting('bullColor', 'Bullish', INK.up),
        colorSetting('bearColor', 'Bearish', INK.down),
        colorSetting('rangeColor', 'Range', INK.primary),
        colorSetting('profileColor', 'Profile', INK.primary),
        { key: 'backgroundTransparency', title: 'Background transparency %', type: 'int', defval: 92, min: 0, max: 100, group: 'Style', tooltip: 'Of the areas between the range and the levels.' },
        { key: 'signalSize', title: 'Signal size', type: 'string', defval: 'Small', options: ['Tiny', 'Small', 'Normal', 'Large'], group: 'Style' },
        ...tableSettings(TABLE_PLACE.openingRange),
    ],
    alerts: [
        { id: 'above', title: 'Close crosses above the range' },
        { id: 'below', title: 'Close crosses below the range' },
        { id: 'up3', title: 'Close crosses upper target 3' },
        { id: 'down3', title: 'Close crosses lower target 3' },
    ],
    history(_, timeframe) {
        candleMs(timeframe);
        return HISTORY;
    },
    compute({ bars, inputs, symbol, timeframe, theme, id }) {
        const ms = candleMs(timeframe);
        const hours = parseSession(String(inputs.session));
        const factors = inputs.extensionType === 'Fibonacci' ? FIBONACCI : [1, 2, 3].map((n) => Number(inputs[`multiple${n}`]));
        const r = computeBreakouts(bars, {
            hours,
            offset: offsetOf(String(inputs.timeZone)),
            days: daysOf(String(inputs.days)),
            bodies: inputs.rangeFrom === 'Candle bodies',
            factors,
            window: inputs.limitPlotting === true ? { start: hours.start, end: endTime(inputs) } : null,
            atrLength: Number(inputs.atrLength),
            atrMultiple: Number(inputs.atrMultiple),
        }, ms);
        const last = bars.at(-1);
        if (!last) return {};
        const bull = String(inputs.bullColor);
        const bear = String(inputs.bearColor);
        const ink = String(inputs.rangeColor);

        const backgrounds: Background[] = [];
        for (let i = 0; i < bars.length; i++) {
            if (!r.inSession[i]) continue;
            const from = bars[i]!.time;
            const to = from + ms;
            const running = backgrounds.at(-1);
            if (running && i > 0 && r.inSession[i - 1] && !r.reset[i]) running.to = to;
            else backgrounds.push({ id: id(`session-${from}`), paneId: '', from, to, color: tint(ink, ALPHA.wash) });
        }

        /** A level where it is to be seen; a new range does not connect to the one before. */
        const level = (value: (i: number) => number): number[] => {
            const v = bars.map((_, i) => (r.inWindow[i] ? value(i) : NaN));
            for (let i = 1; i < v.length; i++) if (r.reset[i] && Number.isFinite(v[i - 1])) v[i] = NaN;
            return v;
        };
        const high = plot({ id: id('high'), title: 'Range high', bars, values: level((i) => r.high[i]!), color: ink, width: WIDTH.main });
        const low = plot({ id: id('low'), title: 'Range low', bars, values: level((i) => r.low[i]!), color: ink, width: WIDTH.main });
        const series: LineLikeSeries[] = [high, low];
        const opacity = (100 - Number(inputs.backgroundTransparency)) / 100;
        const fills: Fill[] = [between({ id: id('range'), from: high, to: low, color: ink, alphaA: opacity, alphaB: opacity })];
        if (inputs.showExtensions === true) {
            for (const [side, edge, color] of [['up', high, bull], ['down', low, bear]] as const) {
                let inner = edge;
                factors.forEach((f, k) => {
                    const values = level((i) => (side === 'up' ? r.high[i]! + (r.high[i]! - r.low[i]!) * f : r.low[i]! - (r.high[i]! - r.low[i]!) * f));
                    const outer = plot({ id: id(`${side}${k + 1}`), title: `Target ${k + 1} ${side}`, bars, values, color });
                    series.push(outer);
                    fills.push(between({ id: id(`${side}${k + 1}-fill`), from: inner, to: outer, color, alphaA: opacity / 2, alphaB: Math.min(1, opacity * 1.25) }));
                    inner = outer;
                });
            }
        }
        if (inputs.showStop === true) {
            const color = (i: number): string | null => (r.side[i]! > 0 ? bull : r.side[i]! < 0 ? bear : null);
            const stop = plot({ id: id('stop'), title: 'Trailing stop', bars, values: r.stop, color: ink, colors: bars.map((_, i) => color(i)) });
            const close = plot({ id: id('close'), title: 'Close', bars, values: closes(bars), color: ink, hidden: true });
            series.push(stop, close);
            fills.push(between({ id: id('stop-fill'), from: stop, to: close, color, alphaA: ALPHA.zone, alphaB: 0 }));
        }

        const rate = (hits: number): string => (r.sessions ? `${Math.round((100 * hits) / r.sessions)}%` : '—');
        const showHitRates = inputs.showHitRates === true;
        const labels: DrawingLabel[] = r.marks.map(({ index, up, highVolume }) => mark({
            id: id(`break-${up ? 'up' : 'down'}-${bars[index]!.time}`), x: bars[index]!.time, y: 0, yloc: up ? 'abovebar' : 'belowbar', style: up ? 'label_down' : 'label_up',
            text: `${up ? 'Bull' : 'Bear'} break (${highVolume ? 'HV' : 'LV'})`, color: up ? bull : bear, size: String(inputs.signalSize).toLowerCase() as DrawingLabel['size'],
        }));
        if (inputs.showNames === true) {
            for (const s of series) {
                const y = s.points.at(-1)!.value;
                const target = /^Target (\d) (up|down)$/.exec(s.title);
                if (y === null || (s !== high && s !== low && !target)) continue;
                const text = s === high ? 'OR high' : s === low ? 'OR low' : `Target ${target![1]}`;
                const hits = target && showHitRates && r.sessions ? ` (${rate((target[2] === 'up' ? r.upHits : r.downHits)[Number(target[1]) - 1]!)})` : '';
                labels.push(note({ id: `${s.id}-name`, x: last.time, y, text: text + hits, style: 'label_left', tooltip: formatPrice(symbol, y) }));
            }
        }

        const boxes: DrawingBox[] = [];
        if (inputs.showProfile === true && r.newest) {
            const rule = priceRuleOf(symbol);
            const rows = sessionProfile(bars, r.newest, Number(inputs.profileRows), rule ? stepAt(rule, r.newest.high) : 0);
            const most = Math.max(0, ...rows.map((x) => x.volume));
            const left = last.time + PROFILE_GAP * ms;
            const width = (PROFILE_SPAN * Number(inputs.profileWidth)) / 100;
            if (most > 0) {
                rows.forEach((x, k) => boxes.push(box({
                    id: id(`profile-${k}`), left, right: left + Math.max(1, (width * x.volume) / most) * ms, top: x.top, bottom: x.bottom,
                    bgColor: tint(String(inputs.profileColor), x.volume === most ? ALPHA.rowStrong : ALPHA.row),
                })));
            }
        }

        const date = (time: number): string => new Date(time).toISOString().slice(0, 10);
        const tooltip = `${bars.length.toLocaleString('en-US')} candles from ${date(bars[0]!.time)} to ${date(last.time)}`;
        const rows: Cell[][] = [];
        if (showHitRates) {
            rows.push([{ text: 'Level', tooltip }, 'Hits', 'Sessions', 'Rate']);
            for (const [name, hits, color] of [['Bull', r.upHits, bull], ['Bear', r.downHits, bear]] as const) {
                hits.forEach((h, k) => rows.push([`${name} ${k + 1}`, ...[String(h), String(r.sessions), rate(h)].map((text) => ({ text, color }))]));
            }
            rows.push(['Sessions tracked', '', String(r.sessions), String(inputs.session)]);
        }
        const result = (value: number, text: string): Cell => ({ text, ...(value ? { color: value > 0 ? INK.up : INK.down } : {}) });
        const extra: Cell[][] = [];
        if (inputs.showStop === true) extra.push(['Trailing stop result', result(r.profit, r.profit.toFixed(2))]);
        if (inputs.showComparison === true) {
            const best = Math.max(...r.comparison);
            extra.push(['Best ATR multiple', result(best, `${STOP_MULTIPLES[r.comparison.indexOf(best)]} (${best.toFixed(2)})`)]);
        }
        if (extra.length && !showHitRates) rows.push([{ text: 'Trailing stop', tooltip }, 'Result']);
        rows.push(...extra.map(([name, value]) => (showHitRates ? [name!, '', '', value!] : [name!, value!])));

        const names: Record<AlertId, string> = { above: 'above the opening range', below: 'below the opening range', up3: 'through upper target 3', down3: 'through lower target 3' };
        const signals = r.crossings.map((c): Signal => ({ id: c.id, message: `Close ${names[c.id]} at ${formatPrice(symbol, bars[c.index]!.close)}`, time: bars[c.index]!.time, atClose: true }));
        return {
            series, fills, backgrounds, boxes, labels, signals,
            tables: rows.length ? [table({ id: id('table'), theme, rows, position: String(inputs.tablePosition), size: String(inputs.tableSize) })] : [],
        };
    },
});
