import { describe, expect, it } from 'vitest';
import type { InputValue, OHLCV } from '@vela/plugin';
import { DARK_CHART } from '@luxalgo/vela-ui/theme';
import { breakoutPeriod, breakoutSettings, computeBreakouts, periodName, type BreakoutSettings } from '../src/indicators/breakout-detector';
import { StudyEngine, type Study, type StudyOutput } from '../src/indicators/engine';
import { INK, tint } from '../src/indicators/style';

const M = 60_000;
const study = ((await new StudyEngine().prepare('breakout-detector', 'x')).token as { study: Study }).study;
const defaults = Object.fromEntries(study.inputs.map((i) => [i.key, i.defval]));
const S: BreakoutSettings = { ...breakoutSettings(defaults), distanceMultiple: 1 };

type C = [high: number, low: number, close: number];
const at = (list: C[]): OHLCV[] => list.map(([high, low, close], i) => ({ time: i * M, open: list[i - 1]?.[2] ?? close, high, low, close, volume: 1 }));
/** One-minute candles in periods of three minutes. */
const calc = (list: C[], s: Partial<BreakoutSettings> = {}) => computeBreakouts(at(list), '1', '3', { ...S, ...s });
const draw = (bars: OHLCV[], inputs: Record<string, InputValue> = {}, timeframe = '1'): StudyOutput =>
    study.compute({ bars, inputs: { ...defaults, timeframe: '3', ...inputs }, symbol: 'X', timeframe, series: () => [], source: () => [], theme: DARK_CHART, id: (n) => n });

function randomBars(count: number, seed = 7, step = M): OHLCV[] {
    const next = (): number => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
    let price = 100;
    return Array.from({ length: count }, (_, i) => {
        const open = price;
        // Whole numbers: equal highs, lows and closes at a level occur often.
        price = Math.max(20, price + Math.round((next() - 0.5) * 8));
        return { time: i * step, open, high: Math.max(open, price) + Math.round(next() * 3), low: Math.min(open, price) - Math.round(next() * 3), close: price, volume: 1 };
    });
}

// Period 1: high 110 at candle 1, low 90 at candle 2. Candle 3 starts period 2.
const base: C[] = [[105, 95, 100], [110, 95, 100], [105, 90, 100]];
const quiet: C = [104, 96, 100];
const breakout: C[] = [...base, quiet, [112, 99, 111]]; // entry 111 on candle 4

/** The same rules as statements about the whole history, looked up anew on every candle. */
function reference(bars: OHLCV[], per: number, s: BreakoutSettings) {
    const events: string[] = [];
    const trades: string[] = [];
    const key = (i: number): number => Math.floor(i / per);
    const extreme = (i: number, up: boolean): number => {
        const old = bars.filter((_, j) => key(j) === key(i) - 1);
        return old.length === 0 ? NaN : up ? Math.max(...old.map((b) => b.high)) : Math.min(...old.map((b) => b.low));
    };
    const crossed = (i: number, up: boolean): boolean => i >= 0 && bars.some((b, j) => j <= i && key(j) === key(i) && (up ? b.close > extreme(i, up) : b.close < extreme(i, up)));
    const tr = (j: number): number => (j === 0 ? bars[0]!.high - bars[0]!.low : Math.max(bars[j]!.high, bars[j - 1]!.close) - Math.min(bars[j]!.low, bars[j - 1]!.close));
    const atrs: number[] = [];
    bars.forEach((_, j) => atrs.push(j < 199 ? NaN : j === 199 ? bars.slice(0, 200).reduce((a, _b, k) => a + tr(k), 0) / 200 : (atrs[j - 1]! * 199 + tr(j)) / 200));
    const swing = (i: number, high: boolean): number => {
        for (let p = i - 1; p >= s.swingLength; p--) {
            const v = (k: number): number => (high ? bars[k]!.high : -bars[k]!.low);
            if (v(p + 1) < v(p) && bars.slice(p - s.swingLength, p).every((_, k) => v(p - s.swingLength + k) <= v(p))) return high ? bars[p]!.high : bars[p]!.low;
        }
        return NaN;
    };
    const open: Record<string, { i: number; entry: number; target: number; stop: number } | undefined> = {};
    for (let i = 0; i < bars.length; i++) {
        const b = bars[i]!;
        const usesAtr = s.targetMode === 'Ratio' && s.stopFrom === 'ATR';
        const breaks = (up: boolean): boolean => crossed(i, up) && !crossed(i - 1, up) && !open[String(up)] && (!usesAtr || i >= 201);
        const now = { true: breaks(true), false: breaks(false) };
        for (const up of [true, false]) {
            const t = open[String(up)];
            const d = up ? 1 : -1;
            const end = (won: boolean, hit: boolean): void => {
                trades.push(`${up} ${t!.i}-${i} ${won ? 'won' : 'lost'} ${hit ? 'decided' : 'undecided'}`);
                if (hit) events.push(`${won ? 'target' : 'stop'} ${up} ${i}`);
                open[String(up)] = undefined;
            };
            if (now[String(up) as 'true']) {
                let risk = s.distanceMultiple * (usesAtr ? atrs[i]! : bars.slice(0, i + 1).reduce((a, x) => a + x.high - x.low, 0) / (i + 1));
                if (s.stopFrom === 'Last swing') risk = d * (b.close - swing(i, !up));
                const percent = s.targetMode === 'Percent';
                open[String(up)] = {
                    i, entry: b.close,
                    stop: percent ? b.close * (1 - (d * s.percentStop) / 100) : b.close - d * risk,
                    target: percent ? b.close * (1 + (d * s.percentTarget) / 100) : b.close + (d * risk * s.ratioWin) / s.ratioLoss,
                };
                events.push(`breakout ${up} ${i}`);
            } else if (t) {
                if (now[String(!up) as 'true'] || (s.closeAtPeriodEnd && key(i) !== key(i - 1))) {
                    if (up ? b.close >= t.entry : b.close <= t.entry) end(true, up ? b.close >= t.target : b.close <= t.target);
                    else end(false, up ? b.close <= t.stop : b.close >= t.stop);
                } else if (s.detectFalse && t.i === i - 1 && (up ? b.close < extreme(i, up) : b.close > extreme(i, up))) {
                    events.push(`false ${up} ${i}`);
                    open[String(up)] = undefined;
                } else if (up ? b.high > t.target : b.low < t.target) end(true, true);
                else if (up ? b.close < t.stop : b.close > t.stop) end(false, true);
            }
        }
    }
    return { events, trades };
}

describe('breakout detector', () => {
    it('draws the finished period, and opens a trade on the first close beyond it', () => {
        const r = calc(breakout);
        expect(r.periods).toEqual([0, 3]);
        expect(r.levels).toEqual([
            { side: 'high', price: 110, from: 1, to: 4, crossed: true },
            { side: 'low', price: 90, from: 2, to: 4, crossed: false },
        ]);
        // Mean height of candles 0–4: (10 + 15 + 15 + 8 + 13) / 5 = 12.2.
        expect(r.trades).toHaveLength(1);
        expect(r.trades[0]).toMatchObject({ up: true, from: 4, to: 4, entry: 111, result: null });
        expect(r.trades[0]!.stop).toBeCloseTo(98.8);
        expect(r.trades[0]!.target).toBeCloseTo(135.4);
        expect(r.up.breakouts).toBe(1);
    });

    it('a close on the level is no breakout; of equal extremes the latest candle counts', () => {
        const r = calc([[110, 90, 100], [110, 90, 100], [105, 95, 100], quiet, [112, 90, 110]]);
        expect(r.events).toEqual([]);
        expect(r.levels.map((l) => l.from)).toEqual([1, 1]);
    });

    it('ends an uncrossed level where the finished period had its extreme', () => {
        const r = calc([...base, quiet, [108, 96, 100], [106, 93, 100], quiet]);
        expect(r.levels.map((l) => [l.side, l.price, l.from, l.to])).toEqual([['high', 110, 1, 4], ['low', 90, 2, 5], ['high', 108, 4, 6], ['low', 93, 5, 6]]);
    });

    it('target by the wick, stop by the close, both strictly', () => {
        const s = { targetMode: 'Percent', percentTarget: 100, percentStop: 10, detectFalse: false } as const; // 222 and 99.9
        expect(calc([...breakout, [222, 110, 112]], s).trades[0]!.result).toBeNull();
        const won = calc([...breakout, [222.5, 110, 112]], s);
        expect(won.trades[0]).toMatchObject({ from: 4, to: 5, target: 222, result: { won: true, decided: true } });
        expect(won.up).toEqual({ breakouts: 1, wins: 1, targets: 1, losses: 0, stops: 0, falses: 0 });
        expect(won.events.at(-1)).toMatchObject({ kind: 'target', at: 5, atClose: false });
        expect(calc([...breakout, [112, 95, 100]], s).trades[0]!.result).toBeNull();
        const lost = calc([...breakout, [112, 95, 99]], s);
        expect(lost.trades[0]!.result).toEqual({ won: false, decided: true });
        expect(lost.up).toMatchObject({ losses: 1, stops: 1, wins: 0 });
        expect(lost.events.at(-1)).toMatchObject({ kind: 'stop', at: 5, atClose: true });
    });

    it('a false breakout is the candle directly after, before target and stop, and no win or loss', () => {
        const wick: C[] = [...breakout, [500, 95, 109]];
        const r = calc(wick);
        expect(r.up).toEqual({ breakouts: 1, wins: 0, targets: 0, losses: 0, stops: 0, falses: 1 });
        expect(r.trades).toEqual([]);
        expect(r.events.at(-1)).toMatchObject({ kind: 'false', up: true, at: 5 });
        expect(calc(wick, { detectFalse: false }).up).toMatchObject({ falses: 0, wins: 1 });
        expect(calc([...breakout, [113, 100, 110]]).up.falses).toBe(0); // on the level
        expect(calc([...base, [112, 99, 111], [113, 105, 112], [113, 105, 109]]).up.falses).toBe(0); // two later
    });

    it('closes at the end of the period when asked, at that close', () => {
        const next: C[] = [...breakout, [113, 105, 112], [114, 108, 111]];
        expect(calc(next).trades[0]!.result).toBeNull();
        const r = calc(next, { closeAtPeriodEnd: true });
        expect(r.trades[0]).toMatchObject({ to: 6, result: { won: true, decided: false } }); // close = entry
        expect(r.up).toMatchObject({ wins: 1, targets: 0 });
        expect(calc([...breakout, [113, 105, 112], [114, 60, 70]], { closeAtPeriodEnd: true }).up).toMatchObject({ losses: 1, stops: 1 });
    });

    it('an opposite breakout closes the trade and opens its own', () => {
        const r = calc([...breakout, [112, 80, 85]]);
        expect(r.trades).toMatchObject([
            { up: true, from: 4, to: 5, result: { won: false, decided: true } }, // 85 is beyond the stop at 98.8
            { up: false, from: 5, to: 5, result: null },
        ]);
        expect(r.up).toMatchObject({ losses: 1, stops: 1, falses: 0 });
        expect(r.down.breakouts).toBe(1);
    });

    it('a level that replaces a crossed one and is crossed at once is no breakout', () => {
        const crossedBefore: C[] = [...base, [112, 99, 111], [112, 99, 109], [112, 99, 109], [125, 105, 120]];
        expect(calc(crossedBefore).events.map((e) => [e.kind, e.at])).toEqual([['breakout', 3], ['false', 4]]);
        const fresh: C[] = [...base, quiet, quiet, quiet, [125, 99, 120]];
        expect(calc(fresh).events.map((e) => [e.kind, e.at])).toEqual([['breakout', 6]]);
    });

    it('takes the stop from the last confirmed swing, and has no target without a loss part', () => {
        const swingLow: C[] = [[105, 95, 100], [110, 90, 100], [105, 94, 100], quiet, [112, 99, 111]];
        const t = calc(swingLow, { stopFrom: 'Last swing', swingLength: 1 }).trades[0]!;
        expect([t.stop, t.target]).toEqual([90, 153]);
        const none = calc(swingLow, { ratioLoss: 0 }).trades[0]!;
        expect([Number.isNaN(none.target), Number.isFinite(none.stop)]).toEqual([true, true]);
        const unknown = calc(swingLow, { stopFrom: 'Last swing', swingLength: 20 }).trades[0]!;
        expect([unknown.stop, unknown.target]).toEqual([NaN, NaN]);
    });

    it('waits for 201 candles with the ATR', () => {
        const flat = Array.from({ length: 201 }, (): C => [101, 99, 100]);
        const s = { stopFrom: 'ATR', distanceMultiple: 2 } as const;
        expect(calc([...flat.slice(1), [105, 99, 104]], s).events).toEqual([]);
        const t = calc([...flat, [105, 99, 104]], s).trades[0]!;
        expect(t.stop).toBeCloseTo(104 - 2 * ((2 * 199 + 6) / 200));
    });

    it('leaves out the extremes of a period whose start is not loaded', () => {
        const bars = at([...base, quiet, quiet, quiet, quiet]).slice(1);
        const r = computeBreakouts(bars, '1', '3', S);
        expect(r.periods).toEqual([2, 5]);
        expect(r.levels.map((l) => l.price)).toEqual([104, 96]);
    });

    it('matches an independent calculation, and never changes the past', () => {
        const seen = new Set<string>();
        const variants: Array<Partial<BreakoutSettings>> = [
            {}, { distanceMultiple: 1.5, ratioWin: 1 }, { detectFalse: false }, { closeAtPeriodEnd: true }, { targetMode: 'Percent', percentTarget: 6, percentStop: 4 },
            { stopFrom: 'ATR', distanceMultiple: 1 }, { stopFrom: 'Last swing', swingLength: 3 }, { stopFrom: 'Last swing', swingLength: 1, ratioWin: 1, ratioLoss: 2, closeAtPeriodEnd: true },
        ];
        for (const [n, v] of variants.entries()) {
            const s = { ...S, ...v };
            const bars = randomBars(400, 11 + n);
            const r = computeBreakouts(bars, '1', '10', s);
            const want = reference(bars, 10, s);
            const events = r.events.map((e) => `${e.kind} ${e.up} ${e.at}`);
            expect(events).toEqual(want.events);
            expect(r.trades.filter((t) => t.result).map((t) => `${t.up} ${t.from}-${t.to} ${t.result!.won ? 'won' : 'lost'} ${t.result!.decided ? 'decided' : 'undecided'}`)).toEqual(want.trades);
            for (const e of events) seen.add(e.split(' ').slice(0, 2).join(' '));
            for (const cut of [57, 230, 301]) expect(computeBreakouts(bars.slice(0, cut), '1', '10', s).events).toEqual(r.events.filter((e) => e.at < cut));
        }
        expect(seen.size).toBe(8); // every kind in both directions was compared
    });

    it('copes with no candles and one', () => {
        expect(computeBreakouts([], '1', '3', S).trades).toEqual([]);
        expect(draw([])).toEqual({});
        expect(draw(at([quiet])).boxes).toEqual([]);
    });
});

describe('breakout detector: period', () => {
    const multiple = (chart: string, n: number): string => breakoutPeriod({ periodFrom: 'Multiple of the chart', multiple: n }, chart);
    it('comes from the timeframe or a multiple of the chart', () => {
        const chosen = (timeframe: string, chart: string): string => breakoutPeriod({ periodFrom: 'Timeframe', timeframe }, chart);
        expect([chosen('D', '60'), chosen('D', 'D'), chosen('D', 'W'), chosen('', '60')]).toEqual(['D', 'D', 'W', '60']);
        expect([multiple('5', 3), multiple('240', 3), multiple('240', 6), multiple('240', 10), multiple('D', 3), multiple('W', 2), multiple('3M', 4)]).toEqual(['15', '720', '1D', '2D', '3D', '2W', '12M']);
        expect(() => chosen('D', '10S')).toThrow('timeframe');
    });

    it('has a name', () => {
        expect(['D', '3D', '15', '1', '60', '240', '90', 'W', '12M', '4320'].map(periodName)).toEqual(['1 day', '3 days', '15 minutes', '1 minute', '1 hour', '4 hours', '90 minutes', '1 week', '12 months', '3 days']);
    });

    it('decides the history', () => {
        expect(study.history!(defaults, '60')).toBe(5_000);
        expect(study.history!({ ...defaults, timeframe: 'W' }, '3')).toBe(6_720);
        expect(study.history!({ ...defaults, timeframe: 'M' }, '1')).toBe(20_000);
        expect(() => draw(randomBars(10), { timeframe: 'M' })).toThrow('shorter period');
    });
});

describe('breakout detector: drawings', () => {
    const percent = { targetMode: 'Percent', percentTarget: 10, percentStop: 10 };

    it('outlines the side of the result only', () => {
        const boxes = (tail: C[], inputs = {}) => draw(at([...breakout, ...tail]), { ...percent, ...inputs }).boxes!;
        const open = boxes([[113, 105, 112]]);
        expect(open.map((b) => [b.id, b.left, b.right, b.top, b.bottom, b.borderColor])).toEqual([
            [`up-target-${4 * M}`, 4 * M, 5 * M, 111 * 1.1, 111, undefined],
            [`up-stop-${4 * M}`, 4 * M, 5 * M, 111, 111 * 0.9, undefined],
        ]);
        const [target, stop] = boxes([[130, 111, 112]]);
        expect([target!.borderColor, target!.borderStyle, stop!.borderColor]).toEqual([tint(INK.target, 0.6), 'solid', undefined]);
        const lost = boxes([[112, 80, 95]], { detectFalse: false });
        expect([lost[0]!.borderColor, lost[1]!.borderColor, lost[1]!.borderStyle]).toEqual([undefined, tint(INK.stop, 0.6), 'solid']);
        const late: C[] = [[113, 105, 112], [114, 108, 113]];
        expect(boxes(late, { closeAtPeriodEnd: true })[0]!.borderStyle).toBe('dotted');
        expect(boxes(late, { closeAtPeriodEnd: true, undecidedStyle: 'Dashed' })[0]!.borderStyle).toBe('dashed');
        // Closed by the period or an opposite breakout, but at or beyond the target or stop (122.1 and 99.9).
        const calm: C = [113, 105, 112];
        const won = boxes([calm, [130, 108, 125]], { closeAtPeriodEnd: true });
        expect([won[0]!.borderStyle, won[0]!.borderColor, won[1]!.borderColor]).toEqual(['solid', tint(INK.target, 0.6), undefined]);
        expect(boxes([calm, [113, 80, 95]], { closeAtPeriodEnd: true })[1]!.borderStyle).toBe('solid');
        expect(boxes([[112, 80, 85]])[1]).toMatchObject({ borderStyle: 'solid', borderColor: tint(INK.stop, 0.6) });
        const byPeriod = draw(at([...breakout, calm, [130, 108, 125]]), { ...percent, closeAtPeriodEnd: true }).signals!;
        expect(byPeriod.find((x) => x.id === 'target-up')!.atClose).toBe(true);
    });

    it('marks breakouts, false breakouts and the start of a period', () => {
        const out = draw(at([...breakout, [112, 95, 109]]));
        expect(out.labels!.map((l) => [l.style, l.yloc, l.text, l.color, l.tooltip])).toEqual([
            ['triangleup', 'belowbar', undefined, INK.up, undefined],
            ['label_down', 'abovebar', 'F', INK.spent, 'False breakout'],
        ]);
        expect(out.backgrounds!.map((b) => [b.from, b.to])).toEqual([[-M / 2, M / 2], [2.5 * M, 3.5 * M]]);
        expect(out.lines!.map((l) => l.color)).toEqual([tint(INK.down, 0.6), tint(INK.up, 0.6)]);
        const bearish = draw(at([...base, quiet, [100, 80, 85], [100, 80, 95]]));
        expect(bearish.labels!.map((l) => [l.style, l.yloc])).toEqual([['triangledown', 'abovebar'], ['label_up', 'belowbar']]);
    });

    it('keeps score in the dashboard', () => {
        const bars = at([...breakout, [112, 80, 85], [100, 84, 86], [100, 84, 86]]);
        const rows = (inputs = {}) => draw(bars, inputs).tables![0]!.cells.map((r) => r.map((c) => c!.text));
        expect(rows()).toEqual([
            ['Period 3 minutes', 'Breakouts', 'Wins', 'Target hit', 'Losses', 'Stop hit', 'False breakouts'],
            ['Bullish', '1', '0', '0', '1', '0', '0'],
            // Candle 6 starts a period whose low level is 80; its close of 86 is back above it.
            ['Bearish', '1', '0', '0', '0', '0', '1'],
            ['Total', '2', '0', '0', '1', '0', '1'],
        ]);
        expect(rows({ detectFalse: false })[0]).toHaveLength(6);
        expect(draw(bars).tables![0]!.cells[0]![0]!.tooltip).toBe('since 1970-01-01');
        expect(draw(bars, { showDashboard: false }).tables).toEqual([]);
    });

    it('announces under declared alerts, the target before the close', () => {
        const signals = draw(randomBars(3_000), { timeframe: '10', distanceMultiple: 1 }).signals!;
        const kinds = new Set(signals.map((s) => s.id));
        expect([...kinds].sort()).toEqual(study.alerts!.map((a) => a.id).sort());
        expect(signals.filter((s) => s.id.startsWith('target')).some((s) => !s.atClose)).toBe(true);
        expect(signals.filter((s) => !s.id.startsWith('target')).every((s) => s.atClose)).toBe(true);
        expect(draw(at(breakout)).signals!.map((s) => s.message)).toEqual(['Bullish breakout at 110']);
        expect(signals.every((s) => !s.message.includes('NaN') && !s.message.includes('—'))).toBe(true);
    });

    it('every setting has an effect', () => {
        const bars = randomBars(1_500);
        const all = { timeframe: '10', distanceMultiple: 1 };
        const look = (i: Record<string, InputValue>): string => JSON.stringify(draw(bars, { ...all, ...i }));
        const changes: Array<[string, InputValue, Record<string, InputValue>?]> = [
            ['periodFrom', 'Multiple of the chart'], ['timeframe', '15'], ['multiple', 7, { periodFrom: 'Multiple of the chart' }],
            ['targetMode', 'Percent'], ['ratioWin', 3], ['ratioLoss', 2], ['percentTarget', 3, { targetMode: 'Percent' }], ['percentStop', 3, { targetMode: 'Percent' }],
            ['stopFrom', 'ATR'], ['stopFrom', 'Last swing'], ['distanceMultiple', 2], ['swingLength', 3, { stopFrom: 'Last swing' }],
            ['detectFalse', false], ['closeAtPeriodEnd', true], ['showPeriods', false], ['undecidedStyle', 'Solid'], ['showDashboard', false],
            ['tablePosition', 'Top Left'], ['tableSize', 'Large'], ['targetColor', INK.up], ['stopColor', INK.up], ['falseColor', INK.up], ['highColor', INK.neutral], ['lowColor', INK.neutral],
        ];
        for (const [key, value, given = {}] of changes) expect(look({ ...given, [key]: value }) !== look(given), key).toBe(true);
        expect(new Set(changes.map((c) => c[0]))).toEqual(new Set(study.inputs.map((i) => i.key)));
    });

    it('is finite, uniquely named and fast', () => {
        for (const count of [5_000, 20_000]) {
            const bars = randomBars(count, 3, 60 * M);
            const out = draw(bars, { timeframe: 'D', stopFrom: 'Last swing' }, '60');
            for (const b of out.boxes!) expect([b.top, b.bottom, b.left, b.right].every(Number.isFinite)).toBe(true);
            const ids = [...out.boxes!, ...out.lines!, ...out.labels!, ...out.backgrounds!].map((x) => x.id);
            expect(new Set(ids).size).toBe(ids.length);
            const times = Array.from({ length: 15 }, () => {
                const t = performance.now();
                draw(bars, { timeframe: 'D' }, '60');
                return performance.now() - t;
            }).sort((a, b) => a - b);
            console.log(`breakout-detector ${count}: ${times[7]!.toFixed(1)} ms, ${out.signals!.length} signals`);
        }
    });
});
