// How far price usually travels from a session's open, as three levels on each side, with how
// often they were reached.
import type { Background, DrawingLabel, DrawingLine, InputSchema, OHLCV } from '@vela/plugin';
import { formatPrice } from '../format';
import { MAX_HISTORY, registerStudy } from './engine';
import { ALPHA, INK, colorSetting, line, note, table, tableSettings, tint, type Cell } from './style';
import { DAY, parseSession, sessionStart, type SessionHours } from './time';
import { candleMs } from './trading-sessions';

const LEVELS = [50, 75, 90];
const AFTER_STYLE = ['dotted', 'dashed', 'solid'] as const;
/** Sessions that keep their lines. */
const DRAWN = 35;

/** The nearest-rank percentile of ascending values. */
export function percentile(sorted: readonly number[], p: number): number {
    return sorted[Math.max(1, Math.ceil((p * sorted.length) / 100)) - 1] ?? NaN;
}

export interface Side {
    /** Price of each level; empty without a memory. */
    levels: number[];
    /** Whether a candle passed it, from the session's first one until the next session's. */
    hit: boolean[];
    /** Hits of each level in the sessions remembered at this one's start. */
    hitsBefore: number[];
}

export interface LevelSession {
    /** Candle indexes; `after` is the first one after the session (-1 = still running). */
    first: number;
    after: number;
    open: number;
    high: number;
    low: number;
    up: Side;
    down: Side;
    /** How many earlier sessions `hitsBefore` counts. */
    before: number;
}

export interface LevelStats {
    sessions: LevelSession[];
    /** Including the running session, at most the number remembered. */
    counted: number;
    upHits: number[];
    downHits: number[];
}

export function computeLevels(bars: readonly OHLCV[], hours: SessionHours, percentiles: readonly number[], memory: number, ms: number): LevelStats {
    const sessions: LevelSession[] = [];
    const travels = { up: [] as number[], down: [] as number[] };
    /** Over the newest `memory` sessions; the running one joins when the next begins. */
    const hits = { up: percentiles.map(() => 0), down: percentiles.map(() => 0) };
    const count = (s: LevelSession, by: number): void => {
        for (const side of ['up', 'down'] as const) s[side].hit.forEach((h, k) => h && (hits[side][k]! += by));
    };
    const end = (s: LevelSession, i: number): void => {
        s.after = i;
        insert(travels.up, s.high - s.open);
        insert(travels.down, s.open - s.low);
        const old = sessions[sessions.length - 1 - memory];
        if (!old) return;
        remove(travels.up, old.high - old.open);
        remove(travels.down, old.open - old.low);
    };

    let previous: number | null = null;
    let current: LevelSession | null = null;
    for (let i = 0; i < bars.length; i++) {
        const b = bars[i]!;
        const start = sessionStart(b.time, hours);
        if (current && current.after < 0 && start !== previous) end(current, i);
        if (start !== null && start !== previous && (i > 0 || b.time - ms < start)) {
            if (current) {
                count(current, 1);
                const old = sessions[sessions.length - 1 - memory];
                if (old) count(old, -1);
            }
            const side = (sorted: number[], sign: number, before: number[]): Side => ({
                levels: sorted.length ? percentiles.map((p) => b.open + sign * percentile(sorted, p)) : [],
                hit: percentiles.map(() => false),
                hitsBefore: before.slice(),
            });
            current = {
                first: i, after: -1, open: b.open, high: b.high, low: b.low,
                up: side(travels.up, 1, hits.up), down: side(travels.down, -1, hits.down), before: Math.min(sessions.length, memory),
            };
            sessions.push(current);
        }
        previous = start;
        if (!current) continue;
        if (current.after < 0) {
            current.high = Math.max(current.high, b.high);
            current.low = Math.min(current.low, b.low);
        }
        for (let k = 0; k < current.up.levels.length; k++) {
            if (b.high > current.up.levels[k]!) current.up.hit[k] = true;
            if (b.low < current.down.levels[k]!) current.down.hit[k] = true;
        }
    }
    if (current) {
        count(current, 1);
        const old = sessions[sessions.length - 1 - memory];
        if (old) count(old, -1);
    }
    return { sessions, counted: Math.min(sessions.length, memory), upHits: hits.up, downHits: hits.down };
}

/** The first place in `sorted` whose value is not below `v`. */
function placeOf(sorted: readonly number[], v: number): number {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sorted[mid]! < v) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

const insert = (sorted: number[], v: number): unknown => sorted.splice(placeOf(sorted, v), 0, v);
const remove = (sorted: number[], v: number): unknown => sorted.splice(placeOf(sorted, v), 1);

const percent = (part: number, whole: number): string => (whole > 0 ? `${((100 * part) / whole).toFixed(1)}%` : '—');
const day = (time: number): string => new Date(time).toISOString().slice(0, 10);

registerStudy({
    id: 'session-levels',
    title: 'Session Levels',
    overlay: true,
    inputs: [
        { key: 'session', title: 'Session', type: 'session', defval: '0800-1000', group: 'Session', tooltip: 'Exchange time (UTC).' },
        { key: 'memory', title: 'Sessions remembered', type: 'int', defval: 500, min: 1, group: 'Session', tooltip: 'The levels and hit rates come from this many of the latest sessions, as far as candles can be loaded.' },
        ...LEVELS.flatMap((p, k): InputSchema[] => [
            { key: `level${k + 1}`, title: `Level ${k + 1}`, type: 'bool', defval: true, group: 'Levels', inline: `level${k + 1}` },
            { key: `level${k + 1}Percentile`, title: 'Percentile', type: 'int', defval: p, min: 1, max: 100, group: 'Levels', inline: `level${k + 1}`, tooltip: 'This share of the remembered sessions travelled no further than the level.' },
        ]),
        { key: 'extendOpen', title: 'Extend the open line', type: 'bool', defval: false, group: 'Levels', tooltip: 'Continue it until the next session.' },
        colorSetting('upperColor', 'Upper', INK.down),
        colorSetting('lowerColor', 'Lower', INK.up),
        { key: 'labelSize', title: 'Label size', type: 'string', defval: 'Small', options: ['Tiny', 'Small', 'Normal'], group: 'Style' },
        ...tableSettings('Top Right'),
    ],
    history: (inputs, timeframe) => Math.min(MAX_HISTORY, Math.ceil(((Number(inputs.memory) + 1) * DAY) / candleMs(timeframe))),
    compute({ bars, inputs, symbol, timeframe, theme, id }) {
        const ms = candleMs(timeframe);
        const percentiles = LEVELS.map((_, k) => Number(inputs[`level${k + 1}Percentile`]));
        const stats = computeLevels(bars, parseSession(String(inputs.session)), percentiles, Math.max(1, Number(inputs.memory)), ms);
        const { sessions } = stats;
        const enabled = LEVELS.map((_, k) => k).filter((k) => inputs[`level${k + 1}`] === true);
        const end = bars.length ? bars.at(-1)!.time + ms : 0;
        const size = String(inputs.labelSize).toLowerCase() as DrawingLabel['size'];

        const wash = tint(INK.primary, ALPHA.wash);
        const backgrounds: Background[] = [];
        const lines: DrawingLine[] = [];
        const labels: DrawingLabel[] = [];
        sessions.forEach((s, n) => {
            const from = bars[s.first]!.time;
            const until = s.after < 0 ? end : bars[s.after]!.time;
            backgrounds.push({ id: id(`session-${from}`), paneId: '', from, to: until, color: wash });
            if (n < sessions.length - DRAWN) return;
            const next = sessions[n + 1];
            const last = next ? bars[next.first]!.time : end;
            const draw = (name: string, y: number, color: string, after: DrawingLine['style'] | null): void => {
                lines.push(line({ id: id(`${name}-${from}`), x1: from, x2: until, y1: y, y2: y, color }));
                if (after && until < last) lines.push(line({ id: id(`${name}-after-${from}`), x1: until, x2: last, y1: y, y2: y, color, style: after }));
            };
            draw('open', s.open, INK.primary, inputs.extendOpen === true ? 'dotted' : null);
            if (!s.up.levels.length) return;
            for (const k of enabled) {
                for (const side of ['up', 'down'] as const) {
                    const y = s[side].levels[k]!;
                    const name = `${side}${k + 1}`;
                    draw(name, y, String(side === 'up' ? inputs.upperColor : inputs.lowerColor), AFTER_STYLE[k]!);
                    labels.push(note({
                        id: id(`${name}-rate-${from}`), x: from, y, text: percent(s[side].hitsBefore[k]!, s.before), size,
                        style: side === 'up' ? 'label_down' : 'label_up', tooltip: `Level ${k + 1}: ${formatPrice(symbol, y)}`,
                    }));
                }
            }
        });

        const first = sessions[sessions.length - stats.counted];
        const period = first ? `${stats.counted} sessions from ${day(bars[first.first]!.time)} to ${day(bars[sessions.at(-1)!.first]!.time)}` : 'No session in the loaded candles';
        const rows: Cell[][] = [
            [{ text: 'Session Levels', tooltip: period }, 'Hit rate'],
            ['Sessions counted', String(stats.counted)],
            ...enabled.map((k): Cell[] => [`Level ${k + 1} (${percentiles[k]}%)`, percent((stats.upHits[k]! + stats.downHits[k]!) / 2, stats.counted)]),
        ];
        return { backgrounds, lines, labels, tables: [table({ id: id('table'), theme, rows, position: String(inputs.tablePosition), size: String(inputs.tableSize) })] };
    },
});
