// Four daily sessions with their range, trendline, mean, volume-weighted average and the high
// and low they leave behind.
import type { DrawingBox, DrawingLabel, DrawingLine, InputSchema, InputValue, LineLikeSeries, OHLCV } from '@vela/plugin';
import { tfMinutes } from '../timeframes';
import { registerStudy } from './engine';
import { ALPHA, INK, SESSION_INK, TABLE_PLACE, box, colorSetting, line, mark, note, plot, table, tableSettings, tint, type Cell } from './style';
import { DAY, HOUR, MINUTE, dayStart, isIntraday, parseSession, sessionStart, weekday, type SessionHours } from './time';

/** Dots along the bottom edge; the newest stay. */
const MAX_DIVIDERS = 500;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });

/** Milliseconds between two candles; every session indicator refuses daily candles and longer ones. */
export function candleMs(timeframe: string): number {
    if (!isIntraday(timeframe)) throw new Error('Choose a timeframe below one day: this indicator follows hours within the day.');
    return tfMinutes(timeframe)! * MINUTE;
}

/** Enough candles for `days` days, and at least 1,500. */
export function sessionHistory(days: number, timeframe: string): number {
    return Math.max(1_500, Math.ceil((days * DAY) / candleMs(timeframe)));
}

export interface Occurrence {
    /** Index into the given hours. */
    session: number;
    /** Candle indexes. */
    first: number;
    last: number;
    /** Its first candle is among the loaded ones. */
    complete: boolean;
    high: number;
    low: number;
    volume: number;
    mean: number;
    /** The least-squares line at the first and at the last candle; NaN with one candle. */
    trendFrom: number;
    trendTo: number;
    /** Pearson correlation of close with candle number; NaN when there is none. */
    correlation: number;
    /** Population standard deviation of the closes. */
    deviation: number;
}

export interface Sessions {
    /** In the order in which they began. */
    occurrences: Occurrence[];
    /** Per session and candle: the start of the occurrence the candle lies in, or null. */
    starts: Array<Array<number | null>>;
    vwap: number[][];
}

/** Running co-moments of candle number and close. */
interface Moments {
    n: number;
    x: number;
    y: number;
    xx: number;
    xy: number;
    yy: number;
    pv: number;
}

export function computeSessions(bars: readonly OHLCV[], hours: readonly SessionHours[], offset: number, ms: number): Sessions {
    const occurrences: Occurrence[] = [];
    const starts = hours.map(() => new Array<number | null>(bars.length).fill(null));
    const vwap = hours.map(() => new Array<number>(bars.length).fill(NaN));
    const open: Array<{ o: Occurrence; m: Moments } | null> = hours.map(() => null);
    for (let i = 0; i < bars.length; i++) {
        const b = bars[i]!;
        for (let s = 0; s < hours.length; s++) {
            const start = sessionStart(b.time, hours[s]!, offset);
            starts[s]![i] = start;
            if (start === null) continue;
            if (i === 0 || start !== starts[s]![i - 1]) {
                const o: Occurrence = {
                    session: s, first: i, last: i, complete: i > 0 || b.time - ms < start, high: b.high, low: b.low, volume: 0,
                    mean: 0, trendFrom: NaN, trendTo: NaN, correlation: NaN, deviation: 0,
                };
                occurrences.push(o);
                open[s] = { o, m: { n: 0, x: 0, y: 0, xx: 0, xy: 0, yy: 0, pv: 0 } };
            }
            const { o, m } = open[s]!;
            o.last = i;
            o.high = Math.max(o.high, b.high);
            o.low = Math.min(o.low, b.low);
            o.volume += b.volume ?? 0;
            m.pv += b.close * (b.volume ?? 0);
            const dx = m.n - m.x;
            const dy = b.close - m.y;
            m.n++;
            m.x += dx / m.n;
            m.y += dy / m.n;
            m.xx += dx * (m.n - 1 - m.x);
            m.xy += dx * (b.close - m.y);
            m.yy += dy * (b.close - m.y);
            o.mean = m.y;
            o.deviation = Math.sqrt(m.yy / m.n);
            if (m.n > 1) {
                const slope = m.xy / m.xx;
                o.trendFrom = m.y - slope * m.x;
                o.trendTo = o.trendFrom + slope * (m.n - 1);
                o.correlation = m.yy > 0 ? Math.max(-1, Math.min(1, m.xy / Math.sqrt(m.xx * m.yy))) : NaN;
            }
            if (o.complete && o.volume > 0) vwap[s]![i] = m.pv / o.volume;
        }
    }
    return { occurrences, starts, vwap };
}

const SESSIONS = [
    { key: 'newYork', name: 'New York', hours: '1300-2200', ink: SESSION_INK.newYork },
    { key: 'london', name: 'London', hours: '0700-1600', ink: SESSION_INK.london },
    { key: 'tokyo', name: 'Tokyo', hours: '0000-0900', ink: SESSION_INK.asia },
    { key: 'sydney', name: 'Sydney', hours: '2100-0600', ink: SESSION_INK.sydney },
] as const;

function sessionSettings({ key, name, hours, ink }: (typeof SESSIONS)[number]): InputSchema[] {
    const when = { key: `${key}Show`, equals: true };
    const part = (suffix: string, title: string, defval: boolean, tooltip: string): InputSchema => ({ key: key + suffix, title, type: 'bool', defval, group: name, when, tooltip });
    return [
        { key: `${key}Show`, title: 'Show', type: 'bool', defval: true, group: name },
        { key: `${key}Name`, title: 'Name', type: 'string', defval: name, group: name },
        { key: `${key}Hours`, title: 'Hours', type: 'session', defval: hours, group: name },
        { ...colorSetting(`${key}Color`, 'Colour', ink), group: name },
        part('Range', 'Range', true, 'A box over the high and low of the session.'),
        part('Trend', 'Trendline', false, 'Straight line that fits the closes best.'),
        part('Mean', 'Mean', false, 'Average close of the session.'),
        part('Vwap', 'VWAP', false, 'Average close weighted by volume, from the session\'s start.'),
        part('MaxMin', 'Max/Min', false, 'High and low of the finished session, until it begins again.'),
    ];
}

const CLOCK = 'Clock';
const RANGE = 'Range';
const DASHBOARD = 'Dashboard';
const DIVIDERS = 'Dividers';

function dashboard(bars: readonly OHLCV[], inputs: Record<string, InputValue>, { occurrences, starts }: Sessions): Cell[][] {
    const advanced = inputs.advancedDashboard === true;
    const rows: Cell[][] = [['Session', 'Status', ...(advanced ? ['Trend', 'Volume', 'Deviation'] : [])]];
    SESSIONS.forEach(({ key }, s) => {
        const active = starts[s]![bars.length - 1] !== null;
        const row: Cell[] = [
            { text: String(inputs[`${key}Name`]), color: String(inputs[`${key}Color`]) },
            { text: active ? 'Active' : 'Inactive', color: active ? INK.up : INK.down },
        ];
        if (advanced) {
            const o = occurrences.filter((x) => x.session === s && x.complete).at(-1);
            const r = o ? Math.round(o.correlation * 100) / 100 : NaN;
            row.push(
                Number.isFinite(r) ? { text: `${r > 0 ? '+' : ''}${(r || 0).toFixed(2)}`, ...(r ? { color: r > 0 ? INK.up : INK.down } : {}) } : '—',
                o ? compact.format(o.volume) : '—',
                o ? o.deviation.toLocaleString('en-US', { maximumFractionDigits: 4 }) : '—',
            );
        }
        rows.push(row);
    });
    return rows;
}

registerStudy({
    id: 'trading-sessions',
    title: 'Trading Sessions',
    overlay: true,
    inputs: [
        ...SESSIONS.flatMap(sessionSettings),
        { key: 'utcOffset', title: 'UTC offset (hours)', type: 'int', defval: 0, group: CLOCK, when: { key: 'exchangeTime', equals: false }, tooltip: 'The clock of the session hours and of the day dividers.' },
        { key: 'exchangeTime', title: 'Use exchange time', type: 'bool', defval: false, group: CLOCK, tooltip: 'The clock of the exchanges is UTC.' },
        { key: 'rangeTransparency', title: 'Range fill transparency %', type: 'int', defval: 92, min: 0, max: 100, group: RANGE },
        { key: 'rangeOutline', title: 'Range outline', type: 'bool', defval: true, group: RANGE },
        { key: 'rangeName', title: 'Range name', type: 'bool', defval: true, group: RANGE },
        { key: 'showDashboard', title: 'Show dashboard', type: 'bool', defval: false, group: DASHBOARD },
        { key: 'advancedDashboard', title: 'Advanced dashboard', type: 'bool', defval: false, group: DASHBOARD, when: { key: 'showDashboard', equals: true }, tooltip: 'Adds trend (correlation of close and time), volume and the standard deviation of the closes.' },
        ...tableSettings(TABLE_PLACE.sessions).map((s): InputSchema => ({ ...s, group: DASHBOARD, when: { key: 'showDashboard', equals: true } })),
        { key: 'sessionDividers', title: 'Session dividers', type: 'bool', defval: false, group: DIVIDERS, tooltip: 'Dots along the bottom edge under the candles of a session.' },
        { key: 'dayDividers', title: 'Day dividers', type: 'bool', defval: true, group: DIVIDERS },
    ],
    history: (_, timeframe) => sessionHistory(2, timeframe),
    compute({ bars, inputs, timeframe, theme, id }) {
        const ms = candleMs(timeframe);
        const offset = inputs.exchangeTime === true ? 0 : Number(inputs.utcOffset) * HOUR;
        const result = computeSessions(bars, SESSIONS.map(({ key }) => parseSession(String(inputs[`${key}Hours`]))), offset, ms);
        const { occurrences, starts, vwap } = result;
        const last = bars.at(-1);
        if (!last) return {};

        const boxes: DrawingBox[] = [];
        const lines: DrawingLine[] = [];
        const labels: DrawingLabel[] = [];
        const next = new Map<number, number>();
        for (const o of [...occurrences].reverse()) {
            const { key } = SESSIONS[o.session]!;
            const nextFirst = next.get(o.session);
            next.set(o.session, o.first);
            if (!o.complete || inputs[`${key}Show`] !== true) continue;
            const ink = String(inputs[`${key}Color`]);
            const from = bars[o.first]!.time;
            const to = bars[o.last]!.time;
            const name = String(inputs[`${key}Name`]);
            const level = (part: string, x1: number, x2: number, y1: number, y2: number, style: DrawingLine['style']): number =>
                lines.push(line({ id: id(`${key}-${part}-${from}`), x1, x2, y1, y2, color: ink, style }));
            if (inputs[`${key}Range`] === true) {
                boxes.push(box({
                    id: id(`${key}-range-${from}`), left: from, right: to, top: o.high, bottom: o.low, borderStyle: 'dotted',
                    bgColor: tint(ink, 1 - Number(inputs.rangeTransparency) / 100),
                    ...(inputs.rangeOutline === true ? { borderColor: tint(ink, ALPHA.border) } : {}),
                }));
                if (inputs.rangeName === true && name) labels.push(note({ id: id(`${key}-name-${from}`), x: (from + to) / 2, y: o.high, text: name }));
            }
            if (inputs[`${key}Trend`] === true && o.last > o.first) level('trend', from, to, o.trendFrom, o.trendTo, 'solid');
            if (inputs[`${key}Mean`] === true) level('mean', from, to, o.mean, o.mean, 'dotted');
            const after = bars[o.last + 1];
            if (inputs[`${key}MaxMin`] === true && after && nextFirst !== o.last + 1) {
                const end = nextFirst === undefined ? last.time + ms : bars[nextFirst]!.time;
                level('max', after.time, end, o.high, o.high, 'dashed');
                level('min', after.time, end, o.low, o.low, 'dashed');
            }
        }
        boxes.reverse();

        const shown = SESSIONS.map((_, s) => s).filter((s) => inputs[`${SESSIONS[s]!.key}Show`] === true);
        const series: LineLikeSeries[] = shown
            .filter((s) => inputs[`${SESSIONS[s]!.key}Vwap`] === true)
            .map((s) => {
                const { key } = SESSIONS[s]!;
                return plot({ id: id(`${key}-vwap`), title: `${String(inputs[`${key}Name`])} VWAP`, bars, values: vwap[s]!, color: String(inputs[`${key}Color`]) });
            });

        if (inputs.sessionDividers === true) {
            let left = MAX_DIVIDERS;
            for (let i = bars.length - 1; i >= 0 && left > 0; i--) {
                for (const s of shown) {
                    const { key } = SESSIONS[s]!;
                    const now = starts[s]![i]!;
                    const before = i > 0 ? starts[s]![i - 1]! : now !== null && bars[0]!.time - ms < now ? null : now;
                    if ((now === null && before === null) || left <= 0) continue;
                    left--;
                    const edge = now !== before;
                    const ink = String(inputs[`${key}Color`]);
                    labels.push(mark({ id: id(`${key}-dot-${bars[i]!.time}`), x: bars[i]!.time, y: 0, yloc: 'bottom', style: edge ? 'diamond' : 'circle', color: edge ? ink : tint(ink, ALPHA.row) }));
                }
            }
        }
        if (inputs.dayDividers === true) {
            bars.forEach((b, i) => {
                const day = dayStart(b.time, offset);
                if (i > 0 ? day === dayStart(bars[i - 1]!.time, offset) : b.time - ms >= day) return;
                lines.push(line({ id: id(`day-${day}`), x1: b.time, x2: b.time, y1: b.low, y2: b.high, extend: 'both', style: 'dashed', color: tint(INK.neutral, ALPHA.border) }));
                labels.push(note({ id: id(`day-name-${day}`), x: b.time, y: 0, yloc: 'top', style: 'label_left', text: WEEKDAYS[weekday(b.time, offset)]! }));
            });
        }
        lines.sort((a, b) => a.x1 - b.x1);
        labels.sort((a, b) => a.x - b.x);
        return {
            series, boxes, lines, labels,
            tables: inputs.showDashboard === true ? [table({ id: id('table'), theme, rows: dashboard(bars, inputs, result), position: String(inputs.tablePosition), size: String(inputs.tableSize) })] : [],
        };
    },
});
