// Calendar and session arithmetic for the compiled indicators. Everything is a fixed offset
// from UTC, the clock of every exchange here: no daylight saving, no time-zone database.
import { tfMinutes } from '../timeframes';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** 1970-01-05, the first Monday. */
const FIRST_MONDAY = 4 * DAY;

/** Milliseconds for 'UTC-5', 'UTC+5:30', 'UTC+0'. */
export function offsetOf(zone: string): number {
    const m = /^UTC([+-])(\d{1,2})(?::(\d{2}))?$/.exec(zone);
    if (!m) throw new Error(`Unknown time zone "${zone}"`);
    return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * HOUR + Number(m[3] ?? 0) * MINUTE);
}

const floorTo = (t: number, step: number, origin = 0): number => origin + Math.floor((t - origin) / step) * step;

/** Midnight before `time` on a clock `offset` ms ahead of UTC, as a UTC time. */
export function dayStart(time: number, offset = 0): number {
    return floorTo(time + offset, DAY) - offset;
}

/** 0 = Sunday … 6 = Saturday on that clock. */
export function weekday(time: number, offset = 0): number {
    return new Date(time + offset).getUTCDay();
}

export interface SessionHours {
    /** Milliseconds after midnight. An end at or before the start is on the next day. */
    start: number;
    end: number;
}

/** '0930-1600' (a colon in the times and a ':days' tail are accepted). */
export function parseSession(text: string): SessionHours {
    const m = /^(\d{2}):?(\d{2})-(\d{2}):?(\d{2})(?::\d+)?$/.exec(text.trim());
    const at = (h: string, min: string): number => Number(h) * HOUR + Number(min) * MINUTE;
    const s = m && { start: at(m[1]!, m[2]!), end: at(m[3]!, m[4]!) };
    if (!s || s.start >= DAY || s.end > DAY) throw new Error(`"${text}" is not a session; write it as 0930-1600`);
    return s;
}

/** The start of the session `time` lies in, or null. `days`: weekdays (0 = Sunday) on which
 *  the session may start. */
export function sessionStart(time: number, s: SessionHours, offset = 0, days?: ReadonlySet<number>): number | null {
    const length = s.end > s.start ? s.end - s.start : s.end - s.start + DAY;
    const today = dayStart(time, offset) + s.start;
    for (const start of [today, today - DAY]) {
        if (time >= start && time < start + length && (!days || days.has(weekday(start, offset)))) return start;
    }
    return null;
}

/** Start of the period of `timeframe` that `time` lies in: minutes count from midnight UTC,
 *  weeks start on Monday, several months from January. */
export function periodStart(time: number, timeframe: string): number {
    const minutes = tfMinutes(timeframe);
    if (minutes === null) throw new Error(`Unknown timeframe "${timeframe}"`);
    if (timeframe.trim().endsWith('M')) {
        const n = Math.round(minutes / 43_200);
        const d = new Date(time);
        const month = Math.floor((d.getUTCFullYear() * 12 + d.getUTCMonth()) / n) * n;
        return Date.UTC(Math.floor(month / 12), month % 12, 1);
    }
    if (timeframe.trim().endsWith('W')) return floorTo(time, minutes * MINUTE, FIRST_MONDAY);
    if (minutes >= 1_440) return floorTo(time, minutes * MINUTE);
    return floorTo(time, minutes * MINUTE, dayStart(time));
}

/** How many candles of `chart` fit in one period of `timeframe`, rounded up. */
export function candlesPer(timeframe: string, chart: string): number {
    const long = tfMinutes(timeframe);
    const short = tfMinutes(chart);
    if (long === null || short === null) throw new Error(`Unknown timeframe "${long === null ? timeframe : chart}"`);
    // A month counts 30 days in `tfMinutes`; with 31 every period fits.
    return Math.ceil((timeframe.trim().endsWith('M') ? (long / 30) * 31 : long) / short);
}

/** Below one day. */
export function isIntraday(timeframe: string): boolean {
    const m = tfMinutes(timeframe);
    return m !== null && m < 1_440;
}
