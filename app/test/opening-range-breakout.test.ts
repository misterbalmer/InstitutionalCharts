import { describe, expect, it, vi } from 'vitest';
import type { InputValue, LineLikeSeries, OHLCV } from '@vela/plugin';
import { DARK_CHART } from '@luxalgo/vela-ui/theme';
import type { Study, StudyOutput } from '../src/indicators/engine';
import { computeBreakouts, sessionProfile, type Breakouts, type BreakoutSettings } from '../src/indicators/opening-range-breakout';
import { setPriceRule } from '../src/format';
import { ALPHA, INK, WIDTH, between, tint } from '../src/indicators/style';
import { DAY, HOUR, MINUTE, parseSession } from '../src/indicators/time';

const studies = vi.hoisted(() => new Map<string, Study>());
vi.mock('../src/indicators/engine', async (original) => ({ ...(await original<object>()), registerStudy: (s: Study) => studies.set(s.id, s) }));

const study = studies.get('opening-range-breakout')!;
const defaults = Object.fromEntries(study.inputs.map((i) => [i.key, i.defval]));
const run = (bars: OHLCV[], inputs: Record<string, InputValue> = {}, timeframe = '30', symbol = 'T'): StudyOutput =>
    study.compute({ bars, inputs: { ...defaults, ...inputs }, symbol, timeframe, series: () => [], source: () => [], theme: DARK_CHART, id: (n) => n });

const MONDAY = Date.parse('2026-03-02T00:00Z');
const STEP = 30 * MINUTE;
type Quote = [close: number, high?: number, low?: number, open?: number, volume?: number];
/** Half-hour candles from midnight of day `d`. */
const day = (d: number, ...quotes: Quote[]): OHLCV[] =>
    quotes.map(([close, high = close, low = close, open = close, volume = 1], i) => ({ time: MONDAY + d * DAY + i * STEP, open, high, low, close, volume }));
const EVERY = new Set([0, 1, 2, 3, 4, 5, 6]);
const S: BreakoutSettings = { hours: parseSession('0100-0200'), offset: 0, days: EVERY, bodies: false, factors: [1, 2, 3], window: { start: HOUR, end: 4.5 * HOUR }, atrLength: 1, atrMultiple: 2 };
const calc = (bars: OHLCV[], s: Partial<BreakoutSettings> = {}): Breakouts => computeBreakouts(bars, { ...S, ...s }, STEP);
/** Two candles before the session, then its range 100 … 110. */
const OPEN: Quote[] = [[105], [105], [105, 110, 100], [105]];
const marks = (r: Breakouts): Array<[number, boolean]> => r.marks.map((m) => [m.index, m.up]);

function randomBars(n: number, minutes = 30): OHLCV[] {
    let seed = 23;
    const rnd = (): number => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    let p = 100;
    return Array.from({ length: n }, (_, i) => {
        const open = p;
        const close = (p = Math.max(20, open + (rnd() - 0.5) * 2));
        return { time: MONDAY + i * minutes * MINUTE, open, high: Math.max(open, close) + rnd() / 2, low: Math.min(open, close) - rnd() / 2, close, volume: 1 + Math.floor(rnd() * 90) };
    });
}

describe('opening range breakout: range', () => {
    it('grows in the session and is complete with the first candle after it', () => {
        const r = calc(day(0, ...OPEN, [105]));
        expect(r.high).toEqual([NaN, NaN, 110, 110, 110]);
        expect(r.complete).toEqual([false, false, false, false, true]);
        expect(r.sessions).toBe(1);
        expect(calc(day(0, ...OPEN)).sessions).toBe(0);
    });

    it('can read candle bodies', () => {
        const r = calc(day(0, [1], [1], [105, 110, 100, 103], [102, 104, 101, 104], [103]), { bodies: true });
        expect([r.high[4], r.low[4]]).toEqual([105, 102]);
    });

    it('starts over at midnight of the zone and at the session', () => {
        const r = calc([...day(0, ...OPEN, [111]), ...day(1, [111], [111], [205, 210, 200], [205], [211])]);
        expect(r.high.slice(4)).toEqual([110, NaN, NaN, 210, 210, 210]);
        expect(marks(r)).toEqual([[4, true], [9, true]]);
        expect(r.reset.map((x, i) => (x ? i : -1)).filter((i) => i >= 0)).toEqual([2, 5, 7]);
        const night = calc([...day(0, ...Array.from({ length: 48 }, (): Quote => [50])), ...day(1, [60], [60], [60])], { hours: parseSession('2300-0100'), window: null });
        expect([night.high[47], night.high[48], night.high[50], night.low[50]]).toEqual([50, 60, 60, 60]);
    });

    it('takes place on the chosen days only', () => {
        const bars = [...day(0, ...OPEN, [111]), ...day(1, ...OPEN, [111])];
        expect(marks(calc(bars, { days: new Set([2]) }))).toEqual([[9, true]]);
        expect(calc(bars, { days: new Set([0]) }).sessions).toBe(0);
    });

    it('leaves out a session whose first candle is missing', () => {
        const r = calc(day(0, ...OPEN, [120]).slice(3));
        expect([r.sessions, r.marks, r.high]).toEqual([0, [], [NaN, NaN]]);
        expect(calc([]).sessions).toBe(0);
    });
});

describe('opening range breakout: levels', () => {
    it('counts each level once per session, a touch is enough', () => {
        const r = calc([...day(0, ...OPEN, [105, 120, 105], [105, 130, 79], [105, 130, 79]), ...day(1, ...OPEN, [105, 119, 90])]);
        expect([r.sessions, r.upHits, r.downHits]).toEqual([2, [1, 1, 0], [2, 1, 0]]);
    });

    it('counts hits outside the plot window until the reset', () => {
        const late = [...OPEN, ...Array.from({ length: 6 }, (): Quote => [105]), [105, 140, 105] as Quote];
        expect(calc([...day(0, ...late), ...day(1, [105, 500, 1])])).toMatchObject({ upHits: [1, 1, 1], downHits: [0, 0, 0] });
    });

    it('reports every cross after completion, and target 3 both ways', () => {
        const r = calc(day(0, ...OPEN, [111], [110], [111], [141], [139], [99], [69], [71]));
        expect(r.crossings.map((c) => [c.index, c.id])).toEqual([[4, 'above'], [6, 'above'], [7, 'up3'], [8, 'up3'], [9, 'below'], [10, 'down3'], [11, 'down3']]);
    });
});

describe('opening range breakout: signals and trades', () => {
    it('marks the first cross each way inside the plot window', () => {
        const bars = day(0, ...OPEN, [111], [109], [111], [99], [101], [99]);
        expect(marks(calc(bars))).toEqual([[4, true], [7, false]]);
        expect(marks(calc(bars, { window: { start: HOUR, end: 2.5 * HOUR } }))).toEqual([[4, true]]);
        const late = day(0, ...OPEN, [105], [105], [105], [105], [105], [111]);
        expect(marks(calc(late))).toEqual([]);
        expect(marks(calc(late, { window: null }))).toEqual([[9, true]]);
    });

    it('keeps the window open over midnight, though the range ends there', () => {
        const r = calc(randomBars(60), { window: { start: HOUR, end: HOUR / 2 } });
        expect([r.inWindow[47], r.inWindow[48], r.inWindow[49]]).toEqual([true, true, false]);
        expect(r.high[48]).toBeNaN();
    });

    it('compares the volume with the 20-candle average, this candle included', () => {
        const quiet = Array.from({ length: 20 }, (_, i): OHLCV => ({ time: MONDAY - (20 - i) * STEP, open: 105, high: 105, low: 105, close: 105, volume: 100 }));
        const at = (volume: number): boolean => calc([...quiet, ...day(0, ...OPEN.map((q): Quote => [q[0], q[1], q[2], 105, 100]), [111, 111, 111, 111, volume])]).marks[0]!.highVolume;
        expect([at(100), at(101)]).toEqual([false, true]);
        expect(calc(day(0, ...OPEN, [111, 111, 111, 111, 999])).marks[0]!.highVolume).toBe(false);
    });

    // ATR length 1 is the true range: 8, 8, 20, 3, 4 on the candles after the session.
    const trades = day(0, ...OPEN, [112, 113, 111], [120, 120, 118], [101, 104, 100], [99, 101, 98], [95, 96, 95], [90, 95, 90]);

    it('trails the stop, closes at the close, and may turn afterwards', () => {
        const r = calc(trades);
        expect(marks(r)).toEqual([[4, true], [7, false]]);
        expect(r.stop.slice(4)).toEqual([95, 102, NaN, 107, 104, NaN]);
        expect(r.side.slice(4)).toEqual([1, 1, 0, -1, -1, 0]);
        // Long 110 → 101, then short 100 → 90 at the end of the window.
        expect(r.profit).toBe(-9 + 10);
        expect(calc(trades, { atrMultiple: 3 }).profit).toBe(90 - 110);
    });

    it('runs the comparison with own sums; a new trade replaces open ones uncounted', () => {
        expect(calc(trades).comparison).toEqual([1, 1, 1, 10, 10]);
    });

    it('drops an open trade at the reset', () => {
        const r = calc([...day(0, ...OPEN, [111]), ...day(1, [150], [150])], { window: null });
        expect([r.profit, r.comparison, r.side]).toEqual([0, [0, 0, 0, 0, 0], [0, 0, 0, 0, 1, 0, 0]]);
    });

    it('holds a trade without a stop until there is an ATR', () => {
        const r = calc(day(0, ...OPEN, [111, 112, 110], [109, 110, 108]), { atrLength: 6, window: null });
        expect(r.side.slice(4)).toEqual([1, 1]);
        expect(r.stop[4]).toBeNaN();
        expect(r.stop[5]).toBeLessThan(108);
    });

    it('never changes what a closed candle showed', () => {
        const bars = randomBars(400);
        const all = calc(bars);
        expect(all.marks.length).toBeGreaterThan(8);
        for (let n = 3; n < bars.length; n += 11) {
            const then = calc(bars.slice(0, n));
            for (const key of ['high', 'low', 'complete', 'inWindow', 'stop', 'side'] as const) expect(all[key].slice(0, n)).toEqual(then[key]);
            expect(all.marks.filter((m) => m.index < n)).toEqual(then.marks);
            expect(all.crossings.filter((m) => m.index < n)).toEqual(then.crossings);
        }
    });

    it('agrees with a naive count per day', () => {
        const bars = randomBars(48 * 30);
        const r = calc(bars, { factors: [0.382, 0.618, 1], window: null });
        const up = [0, 0, 0];
        const down = [0, 0, 0];
        for (let d = 0; d < 30; d++) {
            const [a, b] = bars.slice(d * 48 + 2, d * 48 + 4) as [OHLCV, OHLCV];
            const rest = bars.slice(d * 48 + 4, d * 48 + 48);
            const high = Math.max(a.high, b.high);
            const low = Math.min(a.low, b.low);
            [0.382, 0.618, 1].forEach((f, k) => {
                if (Math.max(...rest.map((x) => x.high)) >= high + (high - low) * f) up[k]!++;
                if (Math.min(...rest.map((x) => x.low)) <= low - (high - low) * f) down[k]!++;
            });
        }
        expect([r.sessions, r.upHits, r.downHits]).toEqual([30, up, down]);
    });
});

describe('opening range breakout: volume profile', () => {
    const bars = day(0, [105], [105], [100, 110, 100, 100, 5], [110, 110, 100, 100, 7], [104.9, 110, 100, 100, 2]);
    const newest = { first: 2, last: 4, high: 110, low: 100 };

    it('adds the volume at the row of the close', () => {
        const rows = sessionProfile(bars, newest, 5, 0);
        expect(rows.map((r) => [r.bottom, r.top, r.volume])).toEqual([[100, 102, 5], [102, 104, 0], [104, 106, 2], [106, 108, 0], [108, 110, 7]]);
    });

    it('has rows of at least one tick', () => {
        expect(sessionProfile(bars, newest, 50, 5).map((r) => r.volume)).toEqual([7, 7]);
        expect(sessionProfile(bars, { ...newest, high: 100 }, 5, 0)).toEqual([]);
        expect(sessionProfile(bars, { ...newest, high: 100 }, 5, 1)).toHaveLength(1);
    });
});

describe('opening range breakout: drawing', () => {
    const own = { session: '0100-0200', timeZone: 'UTC+0', endAt: 'Manual time', manualEnd: '04:30' };
    const bars = day(0, ...OPEN, [112, 113, 111], [120, 120, 118], [119]);
    const series = (o: StudyOutput, title: string): LineLikeSeries => o.series!.find((s) => s.title === title) as LineLikeSeries;
    const values = (o: StudyOutput, title: string): Array<number | null> => series(o, title).points.map((p) => p.value);

    it('plots the range and the levels, with gaps outside the window', () => {
        const o = run([...bars, ...day(0, ...Array.from({ length: 10 }, (): Quote => [105])).slice(7)], own);
        expect(values(o, 'Range high')).toEqual([null, null, 110, 110, 110, 110, 110, 110, 110, null]);
        expect(values(o, 'Target 1 up')).toEqual([null, null, 120, 120, 120, 120, 120, 120, 120, null]);
        expect(values(o, 'Target 3 down')[4]).toBe(70);
        expect([series(o, 'Range high').style.width, series(o, 'Target 1 up').style.width]).toEqual([WIDTH.main, WIDTH.thin]);
        expect(o.fills).toHaveLength(7);
        expect(o.fills!.find((f) => f.id === 'up2-fill')!.gradient![5]).toEqual({ topValue: 130, bottomValue: 120, topColor: tint(INK.up, ALPHA.zone), bottomColor: tint(INK.up, ALPHA.wash / 2) });
        expect(o.fills!.find((f) => f.id === 'up2-fill')!.gradient![9]).toBeNull();
        expect(o.labels!.some((l) => l.noFill)).toBe(false);
        expect(values(run(bars, { ...own, extensionType: 'Fibonacci' }), 'Target 2 up')[4]).toBeCloseTo(116.18, 10);
    });

    it('fills the range in one colour and the stop in the colour of each trade', () => {
        const o = run(randomBars(300), { ...own, showStop: true });
        const [stop, close] = [series(o, 'Trailing stop'), series(o, 'Close')];
        const color = (i: number): string | null => stop.points[i]!.color ?? null;
        expect(o.fills!.find((f) => f.id === 'stop-fill')).toEqual(between({ id: 'stop-fill', from: stop, to: close, color, alphaA: ALPHA.zone, alphaB: 0 }));
        const [high, low] = [series(o, 'Range high'), series(o, 'Range low')];
        expect(o.fills!.find((f) => f.id === 'range')).toEqual(between({ id: 'range', from: high, to: low, color: INK.primary, alphaA: ALPHA.wash, alphaB: ALPHA.wash }));
    });

    it('does not connect the range of one day to the next', () => {
        const o = run(randomBars(144), { ...own, session: '0000-0100', limitPlotting: false });
        expect(values(o, 'Range high').map((v, i) => (v === null ? i : -1)).filter((i) => i >= 0)).toEqual([48, 96]);
    });

    it('shows the levels, areas and names from the first session candle on, growing with the range', () => {
        const growing = day(0, [105], [105], [105, 107, 103], [105, 110, 100]);
        const o = run(growing, own);
        expect(values(o, 'Target 1 up')).toEqual([null, null, 111, 120]);
        expect(values(o, 'Target 3 down')).toEqual([null, null, 91, 70]);
        expect(o.fills!.every((f) => f.gradient![2] !== null)).toBe(true);
        expect(run(growing.slice(0, 3), own).labels!.map((l) => [l.text, l.y])).toEqual([['OR high', 107], ['OR low', 103], ['Target 1', 111], ['Target 2', 115], ['Target 3', 119], ['Target 1', 99], ['Target 2', 95], ['Target 3', 91]]);
        // The second session candle passes the levels of the first: neither hit, breakout nor alert.
        const passing = day(0, [105], [105], [105, 107, 103], [125, 130, 105]);
        expect(calc(passing)).toMatchObject({ upHits: [0, 0, 0], marks: [], crossings: [], sessions: 0 });
        expect(run(passing, own).signals).toEqual([]);
    });

    it('background transparency governs the range and target areas, not the session strip', () => {
        const inks = (backgroundTransparency?: number): string[][] => {
            const o = run(bars, { ...own, ...(backgroundTransparency === undefined ? {} : { backgroundTransparency }) });
            expect(o.backgrounds![0]!.color).toBe(tint(INK.primary, ALPHA.wash));
            return ['range', 'up1-fill', 'up3-fill', 'down1-fill', 'down3-fill'].map((id) => {
                const g = o.fills!.find((f) => f.id === id)!.gradient![4]!;
                return id.startsWith('down') ? [g.topColor, g.bottomColor] : [g.bottomColor, g.topColor];
            });
        };
        const expected = (range: number, inner: number, outer: number): string[][] => [
            [tint(INK.primary, range), tint(INK.primary, range)],
            ...[INK.up, INK.up, INK.down, INK.down].map((c) => [tint(c, inner), tint(c, outer)]),
        ];
        expect(inks()).toEqual(expected(ALPHA.wash, ALPHA.wash / 2, ALPHA.zone));
        expect(inks(60)).toEqual(expected(0.4, 0.2, 0.5));
        expect(inks(100)).toEqual(expected(0, 0, 0));
        expect(inks(0)).toEqual(expected(1, 0.5, 1));
    });

    it('shows the profile only as long as its range stands', () => {
        const full = [...day(0, ...OPEN, ...Array.from({ length: 44 }, (): Quote => [105])), ...day(1, [105], [105], [205, 210, 200])];
        const boxes = (n: number): number => run(full.slice(0, n), own).boxes!.length;
        // From the first session candle, also after the plot window, until midnight; then with the next session.
        expect([2, 3, 5, 20, 48, 49, 50, 51].map((n) => boxes(n) > 0)).toEqual([false, true, true, true, true, false, false, true]);
        expect(run(full, own).boxes![0]!.bottom).toBe(200);
    });

    it('shades the session', () => {
        expect(run(bars, own).backgrounds).toEqual([{ id: `session-${bars[2]!.time}`, paneId: '', from: bars[2]!.time, to: bars[4]!.time, color: tint(INK.primary, ALPHA.wash) }]);
    });

    it('names breakouts and levels', () => {
        const o = run(bars, own);
        expect(o.labels!.filter((l) => !l.noFill)).toMatchObject([{ text: 'Bull break (LV)', yloc: 'abovebar', style: 'label_down', color: INK.up, x: bars[4]!.time }]);
        expect(o.labels!.filter((l) => l.noFill).map((l) => l.text)).toEqual(['OR high', 'OR low', 'Target 1 (100%)', 'Target 2 (0%)', 'Target 3 (0%)', 'Target 1 (0%)', 'Target 2 (0%)', 'Target 3 (0%)']);
        expect(o.labels!.filter((l) => l.noFill).every((l) => l.x === bars[6]!.time)).toBe(true);
        expect(run(bars, { ...own, showHitRates: false }).labels!.at(-1)!.text).toBe('Target 3');
        const bear = run(day(0, ...OPEN, [99]), own).labels!.find((l) => !l.noFill);
        expect(bear).toMatchObject({ text: 'Bear break (LV)', yloc: 'belowbar', style: 'label_up', color: INK.down });
    });

    it('draws the stop in the colour of its trade', () => {
        const o = run(bars, { ...own, showStop: true, atrLength: 1 });
        const stop = series(o, 'Trailing stop');
        expect(stop.points[5]).toMatchObject({ value: 102, color: INK.up });
        expect(o.fills!.find((f) => f.id === 'stop-fill')!.gradient![5]).toMatchObject({ topValue: 120, bottomValue: 102, topColor: tint(INK.up, 0), bottomColor: tint(INK.up, ALPHA.zone) });
        expect(series(o, 'Close').visible).toBe(false);
    });

    it('puts the profile 25 candles right of the last one', () => {
        const o = run(day(0, [1], [1], [100, 110, 100, 100, 4], [110, 110, 100, 100, 8], [105]), { ...own, profileRows: 5, profileWidth: 40 });
        const left = MONDAY + (4 + 25) * STEP;
        expect(o.boxes!.map((b) => [b.left, (b.right - b.left) / STEP])).toEqual([[left, 10], [left, 1], [left, 1], [left, 1], [left, 20]]);
        expect(o.boxes!.map((b) => b.bgColor)).toEqual([...Array.from({ length: 4 }, () => tint(INK.primary, ALPHA.row)), tint(INK.primary, ALPHA.rowStrong)]);
        setPriceRule('TICK', { kind: 'tick', tick: 5 });
        expect(run(bars, own, '30', 'TICK').boxes).toHaveLength(2);
    });

    it('fills the dashboard', () => {
        const text = (inputs: Record<string, InputValue>, b = bars): Array<Array<string | undefined>> => run(b, { ...own, atrLength: 1, ...inputs }).tables!.flatMap((t) => t.cells.map((r) => r.map((c) => c!.text)));
        expect(text({})).toEqual([
            ['Level', 'Hits', 'Sessions', 'Rate'], ['Bull 1', '1', '1', '100%'], ['Bull 2', '0', '1', '0%'], ['Bull 3', '0', '1', '0%'],
            ['Bear 1', '0', '1', '0%'], ['Bear 2', '0', '1', '0%'], ['Bear 3', '0', '1', '0%'], ['Sessions tracked', '', '1', '0100-0200'],
        ]);
        const trades = day(0, ...OPEN, [112, 113, 111], [120, 120, 118], [101, 104, 100], [99, 101, 98], [95, 96, 95], [90, 95, 90]);
        expect(text({ showStop: true, showComparison: true }, trades).slice(-2)).toEqual([['Trailing stop result', '', '', '1.00'], ['Best ATR multiple', '', '', '2.5 (10.00)']]);
        expect(text({ showStop: true, showHitRates: false }, trades)).toEqual([['Trailing stop', 'Result'], ['Trailing stop result', '1.00']]);
        expect(text({ showHitRates: false })).toEqual([]);
        expect(run(bars, own).tables![0]!.position).toBe('top_center');
        expect(text({}, day(0, [1]))[1]).toEqual(['Bull 1', '0', '0', '—']);
        expect(run(bars, own).tables![0]!.cells[0]![0]!.tooltip).toBe('7 candles from 2026-03-02 to 2026-03-02');
    });

    it('announces crosses at the close', () => {
        expect(study.alerts).toHaveLength(4);
        expect(run(bars, own).signals).toEqual([{ id: 'above', message: 'Close above the opening range at 112', time: bars[4]!.time, atClose: true }]);
    });

    it('ends the window where the setting says', () => {
        const many = randomBars(48);
        const last = (inputs: Record<string, InputValue>): number => values(run(many, { ...own, ...inputs }), 'Range high').reduce<number>((at, v, i) => (v === null ? at : i), -1) / 2;
        expect(['New York close', 'London close', 'End of day'].map((endAt) => last({ endAt }))).toEqual([16.5, 11, 23.5]);
        expect([last({ manualEnd: '06:00' }), last({ limitPlotting: false })]).toEqual([5.5, 23.5]);
    });

    it('every setting has an effect', () => {
        // Ends in the afternoon of New York, so the levels still stand.
        const many = randomBars(48 * 20 + 40);
        const stop = { showStop: true };
        const cases: Record<string, [InputValue, Record<string, InputValue>?]> = {
            session: ['0800-0900'], days: ['23456'], timeZone: ['UTC+3'], rangeFrom: ['Candle bodies'], showExtensions: [false], extensionType: ['Fibonacci'], multiple1: [0.5], multiple2: [2.5], multiple3: [4],
            showNames: [false], showProfile: [false], profileRows: [5], profileWidth: [80], limitPlotting: [false], endAt: ['London close'], manualEnd: ['13:00', { endAt: 'Manual time' }],
            showStop: [true], atrMultiple: [0.5, stop], atrLength: [3, stop], showHitRates: [false], showComparison: [true], bullColor: [INK.neutral], bearColor: [INK.neutral], rangeColor: [INK.neutral],
            profileColor: [INK.neutral], backgroundTransparency: [50], signalSize: ['Large'], tablePosition: ['Top Left'], tableSize: ['Large'],
        };
        expect(Object.keys(cases).sort()).toEqual(Object.keys(defaults).sort());
        for (const [key, [value, base]] of Object.entries(cases)) expect(JSON.stringify(run(many, { ...base, [key]: value })), key).not.toBe(JSON.stringify(run(many, base)));
        const zones = study.inputs.find((i) => i.key === 'timeZone')!.options!;
        expect([zones.length, zones[0], zones[12], zones[24]]).toEqual([25, 'UTC-12', 'UTC+0', 'UTC+12']);
        for (const timeZone of zones) expect(() => run(many, { timeZone }), timeZone).not.toThrow();
    });

    it('holds only finite numbers and unique ids, also with few candles', () => {
        for (const n of [0, 1, 2, 30, 700]) {
            const o = run(randomBars(n), { showStop: true, showComparison: true, limitPlotting: false });
            for (const s of (o.series ?? []) as LineLikeSeries[]) expect(s.points.every((p) => p.value === null || Number.isFinite(p.value))).toBe(true);
            for (const l of o.labels ?? []) expect(Number.isFinite(l.x + l.y) && !/NaN/.test(`${l.text}${l.tooltip}`)).toBe(true);
            for (const b of o.boxes ?? []) expect(Number.isFinite(b.left + b.right + b.top + b.bottom)).toBe(true);
            for (const c of o.tables?.[0]?.cells.flat() ?? []) expect(c!.text).not.toMatch(/NaN|Infinity/);
            const ids = [...(o.series ?? []), ...(o.fills ?? []), ...(o.labels ?? []), ...(o.boxes ?? []), ...(o.backgrounds ?? [])].map((x) => x.id);
            expect(new Set(ids).size).toBe(ids.length);
        }
    });

    it('says what to change when a setting cannot work', () => {
        expect(() => run(bars, {}, 'D')).toThrow('Choose a timeframe below one day');
        expect(() => run(bars, { days: 'Mon' })).toThrow('Write the days as digits');
        for (const manualEnd of ['noon', '25:00', '12:75']) expect(() => run(bars, { endAt: 'Manual time', manualEnd })).toThrow('Write the manual end time');
        expect(study.history!(defaults, '5')).toBe(5_000);
        expect(() => study.history!(defaults, 'D')).toThrow();
    });

    it('timing', () => {
        const everything: Record<string, InputValue> = { showStop: true, showComparison: true, limitPlotting: false };
        for (const inputs of [{}, everything]) {
            const many = randomBars(5_000, 5);
            for (let k = 0; k < 40; k++) run(many, inputs, '5');
            const t = performance.now();
            for (let k = 0; k < 10; k++) run(many, inputs, '5');
            console.log(`opening-range-breakout 5000 ${JSON.stringify(inputs)}: ${((performance.now() - t) / 10).toFixed(1)} ms`);
        }
    });
});
