import { describe, expect, it, vi } from 'vitest';
import type { InputValue, OHLCV } from '@vela/plugin';
import { DARK_CHART } from '@luxalgo/vela-ui/theme';
import type { Study, StudyOutput } from '../src/indicators/engine';
import { computeLevels, percentile, type LevelStats } from '../src/indicators/session-levels';
import { ALPHA, INK, tint } from '../src/indicators/style';
import { DAY, HOUR, MINUTE, parseSession } from '../src/indicators/time';

const studies = vi.hoisted(() => new Map<string, Study>());
vi.mock('../src/indicators/engine', async (original) => ({ ...(await original<object>()), registerStudy: (s: Study) => studies.set(s.id, s) }));

const study = studies.get('session-levels')!;
const defaults = Object.fromEntries(study.inputs.map((i) => [i.key, i.defval]));
const run = (bars: OHLCV[], inputs: Record<string, InputValue> = {}, timeframe = '60'): StudyOutput =>
    study.compute({ bars, inputs: { ...defaults, ...inputs }, symbol: 'T', timeframe, series: () => [], source: () => [], theme: DARK_CHART, id: (n) => n });

const MONDAY = Date.parse('2026-03-02T00:00Z');
const HOURS = parseSession('0800-1000');
/** 24 hourly candles at `price`; the one of 08:00 goes `up` and `down`, the one of 15:00 `lateUp` and `lateDown`. */
const day = (d: number, price: number, up: number, down: number, lateUp = 0, lateDown = 0): OHLCV[] =>
    Array.from({ length: 24 }, (_, h) => ({
        time: MONDAY + d * DAY + h * HOUR, open: price, close: price, volume: 1,
        high: price + (h === 8 ? up : h === 15 ? lateUp : 0), low: price - (h === 8 ? down : h === 15 ? lateDown : 0),
    }));
const calc = (bars: OHLCV[], memory = 500, ps = [50, 75, 90]): LevelStats => computeLevels(bars, HOURS, ps, memory, HOUR);

function randomBars(n: number, minutes = 60): OHLCV[] {
    let seed = 17;
    const rnd = (): number => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    let p = 100;
    return Array.from({ length: n }, (_, i) => {
        const open = p;
        const close = (p = Math.max(20, open + (rnd() - 0.5) * 2));
        return { time: MONDAY + i * minutes * MINUTE, open, high: Math.max(open, close) + rnd(), low: Math.min(open, close) - rnd(), close, volume: 1 };
    });
}

describe('session levels: calculation', () => {
    it('takes the nearest rank', () => {
        expect([1, 50, 75, 90, 100].map((p) => percentile([1, 2, 3, 4], p))).toEqual([1, 2, 3, 4, 4]);
        // 7 / 100 × 100 is a little more than 7 in floating point.
        expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 7)).toBe(7);
        expect(percentile([], 50)).toBeNaN();
    });

    it('builds the levels from the sessions that have ended', () => {
        const { sessions } = calc([...day(0, 100, 4, 1), ...day(1, 200, 2, 3), ...day(2, 300, 0, 0)]);
        expect(sessions[0]).toMatchObject({ first: 8, after: 10, open: 100, high: 104, low: 99, before: 0 });
        expect(sessions[0]!.up.levels).toEqual([]);
        expect(sessions[1]!.up.levels).toEqual([204, 204, 204]);
        expect(sessions[1]!.down.levels).toEqual([199, 199, 199]);
        expect(sessions[2]!.up.levels).toEqual([302, 304, 304]);
        expect(sessions[2]!.down.levels).toEqual([299, 297, 297]);
    });

    it('ignores the travel after the session but counts hits until the next one', () => {
        const { sessions, upHits, downHits, counted } = calc([...day(0, 100, 4, 1), ...day(1, 100, 1, 0, 5, 1), ...day(2, 100, 0, 0)]);
        expect(sessions[1]!.high).toBe(101);
        // 105 passes 104; 99 only touches 99.
        expect([sessions[1]!.up.hit, sessions[1]!.down.hit]).toEqual([[true, true, true], [false, false, false]]);
        expect([sessions[2]!.up.hitsBefore, sessions[2]!.before]).toEqual([[1, 1, 1], 2]);
        expect([counted, upHits, downHits]).toEqual([3, [1, 1, 1], [0, 0, 0]]);
    });

    it('a hit on the session\'s first candle counts, the next session\'s candle does not', () => {
        const { sessions } = calc([...day(0, 100, 1, 1), ...day(1, 100, 2, 0), ...day(2, 100, 9, 0)]);
        expect(sessions[1]!.up.hit).toEqual([true, true, true]);
        expect(calc([...day(0, 100, 1, 1), ...day(1, 100, 0, 0), ...day(2, 100, 9, 0)]).sessions[1]!.up.hit).toEqual([false, false, false]);
    });

    it('remembers only the newest sessions, for levels and rates', () => {
        const bars = [...day(0, 100, 9, 0), ...day(1, 100, 10, 0), ...day(2, 100, 1, 0), ...day(3, 100, 0, 0), ...day(4, 100, 0, 0)];
        const { sessions, counted, upHits } = calc(bars, 2, [100]);
        expect(sessions.map((s) => s.up.levels[0])).toEqual([undefined, 109, 110, 110, 101]);
        expect(sessions.map((s) => s.up.hitsBefore[0])).toEqual([0, 0, 1, 1, 0]);
        expect(sessions.map((s) => s.before)).toEqual([0, 1, 2, 2, 2]);
        expect([counted, upHits]).toEqual([2, [0]]);
    });

    it('skips a session whose first candle is missing, and holds with no candles', () => {
        expect(calc([...day(0, 100, 4, 1).slice(9), ...day(1, 100, 1, 1)]).sessions).toHaveLength(1);
        expect(calc([])).toMatchObject({ sessions: [], counted: 0 });
    });

    it('agrees with a naive calculation on random candles', () => {
        const bars = randomBars(24 * 60);
        for (const memory of [5, 500]) {
            const stats = calc(bars, memory, [30, 60, 95]);
            const firsts = bars.flatMap((b, i) => (new Date(b.time).getUTCHours() === 8 ? [i] : []));
            const travel = firsts.map((f) => [Math.max(bars[f]!.high, bars[f + 1]!.high) - bars[f]!.open, bars[f]!.open - Math.min(bars[f]!.low, bars[f + 1]!.low)]);
            const hits = firsts.map((f, n) => {
                const past = travel.slice(Math.max(0, n - memory), n);
                const reach = bars.slice(f, firsts[n + 1] ?? bars.length);
                return [30, 60, 95].map((p) => {
                    if (!past.length) return [0, 0];
                    const rank = Math.max(1, Math.ceil((p * past.length) / 100)) - 1;
                    const [u, d] = [0, 1].map((s) => past.map((t) => t[s]!).sort((a, b) => a - b)[rank]!);
                    return [Number(reach.some((b) => b.high > bars[f]!.open + u!)), Number(reach.some((b) => b.low < bars[f]!.open - d!))];
                });
            });
            const total = (from: number, to: number, k: number, s: number): number => hits.slice(Math.max(0, from), to).reduce((a, h) => a + h[k]![s]!, 0);
            stats.sessions.forEach((s, n) => {
                for (let k = 0; k < 3; k++) expect([s.up.hitsBefore[k], s.down.hitsBefore[k]]).toEqual([total(n - memory, n, k, 0), total(n - memory, n, k, 1)]);
            });
            const n = firsts.length;
            expect(stats.upHits).toEqual([0, 1, 2].map((k) => total(n - memory, n, k, 0)));
            expect(stats.downHits).toEqual([0, 1, 2].map((k) => total(n - memory, n, k, 1)));
        }
    });

    it('never moves levels or rates once a session has begun', () => {
        const bars = randomBars(24 * 12);
        const all = calc(bars).sessions;
        for (let n = 9; n < bars.length; n += 5) {
            calc(bars.slice(0, n)).sessions.forEach((s, k) => {
                expect(s.up.levels).toEqual(all[k]!.up.levels);
                expect(s.down.hitsBefore).toEqual(all[k]!.down.hitsBefore);
            });
        }
    });
});

describe('session levels: drawing', () => {
    const bars = [...day(0, 100, 4, 1), ...day(1, 200, 5, 3), ...day(2, 300, 0, 0)];

    it('draws solid levels in the session and dotted, dashed, solid ones after it', () => {
        const o = run(bars);
        const [t, after, next] = [32, 34, 56].map((i) => bars[i]!.time);
        const up = o.lines!.filter((l) => l.id.endsWith(`-${t}`) && l.id.startsWith('up'));
        expect(up.map((l) => [l.id.split('-')[0], l.x1, l.x2, l.style])).toEqual([
            ['up1', t, after, 'solid'], ['up1', after, next, 'dotted'], ['up2', t, after, 'solid'], ['up2', after, next, 'dashed'], ['up3', t, after, 'solid'], ['up3', after, next, 'solid'],
        ]);
        expect(up[0]).toMatchObject({ y1: 204, y2: 204, color: INK.down });
        expect(o.lines!.find((l) => l.id === `down1-${t}`)).toMatchObject({ y1: 199, color: INK.up });
        expect(o.backgrounds![1]).toMatchObject({ from: t, to: after, color: tint(INK.primary, ALPHA.wash) });
        expect(o.lines!.filter((l) => l.id.startsWith('open')).map((l) => [l.y1, l.style])).toEqual([[100, 'solid'], [200, 'solid'], [300, 'solid']]);
        expect(run(bars, { extendOpen: true }).lines!.find((l) => l.id === `open-after-${t}`)).toMatchObject({ x1: after, x2: next, style: 'dotted' });
    });

    it('writes the rates beside the levels: above the upper, below the lower', () => {
        const rates = run(bars).labels!.filter((l) => l.x === bars[56]!.time);
        expect(rates.map((l) => [l.text, l.style])).toEqual([['50.0%', 'label_down'], ['50.0%', 'label_up'], ['50.0%', 'label_down'], ['50.0%', 'label_up'], ['50.0%', 'label_down'], ['50.0%', 'label_up']]);
        expect(rates[0]!.size).toBe('small');
        expect(rates[0]!.tooltip).toBe('Level 1: 304');
    });

    it('counts the running session in the dashboard', () => {
        const cells = run(bars).tables![0]!.cells;
        expect(cells.map((r) => r.map((c) => c!.text))).toEqual([['Session Levels', 'Hit rate'], ['Sessions counted', '3'], ['Level 1 (50%)', '33.3%'], ['Level 2 (75%)', '33.3%'], ['Level 3 (90%)', '33.3%']]);
        expect(cells[0]![0]!.tooltip).toBe('3 sessions from 2026-03-02 to 2026-03-04');
        expect(run([]).tables![0]!.cells[1]![1]!.text).toBe('0');
        expect(run(day(0, 1, 0, 0).slice(0, 5)).tables![0]!.cells[2]![1]!.text).toBe('—');
    });

    it('keeps the lines of 35 sessions', () => {
        const o = run(randomBars(24 * 60));
        expect(o.lines!.filter((l) => l.id.startsWith('open'))).toHaveLength(35);
        expect(new Set(o.labels!.map((l) => l.x)).size).toBe(35);
        expect(o.backgrounds).toHaveLength(60);
    });

    it('every setting has an effect', () => {
        const many = randomBars(24 * 20);
        const cases: Record<string, InputValue> = {
            session: '1200-1500', memory: 3, extendOpen: true, upperColor: INK.neutral, lowerColor: INK.neutral, labelSize: 'Normal', tablePosition: 'Top Left', tableSize: 'Large',
            level1: false, level2: false, level3: false, level1Percentile: 10, level2Percentile: 60, level3Percentile: 100,
        };
        expect(Object.keys(cases).sort()).toEqual(Object.keys(defaults).sort());
        for (const [key, value] of Object.entries(cases)) expect(JSON.stringify(run(many, { [key]: value })), key).not.toBe(JSON.stringify(run(many)));
        expect(run(many, { level2: false }).tables![0]!.cells).toHaveLength(4);
    });

    it('holds only finite numbers and unique ids, also with few candles', () => {
        for (const n of [0, 1, 9, 10, 11, 500]) {
            const o = run(randomBars(n), { extendOpen: true });
            for (const l of o.lines!) expect(Number.isFinite(l.x1 + l.x2 + l.y1 + l.y2)).toBe(true);
            for (const l of o.labels!) expect(l.text).toMatch(/^\d+\.\d%$/);
            const ids = [...o.lines!, ...o.labels!, ...o.backgrounds!].map((x) => x.id);
            expect(new Set(ids).size).toBe(ids.length);
        }
    });

    it('asks for the candles the sessions need, and refuses daily ones', () => {
        expect(() => run(bars, {}, 'D')).toThrow('Choose a timeframe below one day');
        expect(study.history!(defaults, '60')).toBe(501 * 24);
        expect(study.history!({ ...defaults, memory: 30 }, '60')).toBe(31 * 24);
        expect(study.history!(defaults, '5')).toBe(20_000);
    });

    it('timing', () => {
        for (const [n, minutes] of [[5_000, 5], [20_000, 30], [20_000, 240]] as const) {
            const many = randomBars(n, minutes);
            for (let k = 0; k < 10; k++) run(many, {}, String(minutes));
            const t = performance.now();
            for (let k = 0; k < 5; k++) run(many, {}, String(minutes));
            console.log(`session-levels ${n} × ${minutes} min: ${((performance.now() - t) / 5).toFixed(1)} ms`);
        }
    });
});
