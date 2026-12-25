import { describe, expect, it } from 'vitest';
import type { IndicatorModel, InputValue, OHLCV } from '@vela/plugin';
import { DARK_CHART } from '@luxalgo/vela-ui/theme';
import { StudyEngine, type Study, type StudyOutput } from '../src/indicators/engine';
import { percentile, periodRanges } from '../src/indicators/previous-highs-lows';
import { ALPHA, INK, tint } from '../src/indicators/style';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-03-02');
const study = ((await new StudyEngine().prepare('previous-highs-lows', 'x')).token as { study: Study }).study;
const defaults = Object.fromEntries(study.inputs.map((i) => [i.key, i.defval]));
const candle = (time: number, high: number, low: number, close = (high + low) / 2): OHLCV => ({ time, open: close, high, low, close, volume: 1 });

const days = [[110, 90], [120, 95], [115, 80], [105, 85], [104, 98]].map(([h, l], i) => candle(T0 + i * DAY, h!, l!));
const chart = [candle(T0 + 4 * DAY, 103, 98, 100), candle(T0 + 4 * DAY + HOUR, 104, 99, 104)];
const last = chart[1]!.time;
const draw = (inputs: Record<string, InputValue> = {}, periods = days, bars = chart): StudyOutput =>
    study.compute({ bars, inputs: { ...defaults, ...inputs }, symbol: 'X', timeframe: '60', series: () => periods, source: () => [], theme: DARK_CHART, id: (n) => n });
const levels = (out: StudyOutput) => out.lines!.filter((l) => l.extend === 'none');

describe('previous highs and lows', () => {
    it('numbers the periods back from the running one', () => {
        expect(periodRanges(days, 2)).toEqual([
            { index: 2, time: T0 + 2 * DAY, high: 115, low: 80 },
            { index: 1, time: T0 + 3 * DAY, high: 105, low: 85 },
            { index: 0, time: T0 + 4 * DAY, high: 104, low: 98 },
        ]);
        expect(periodRanges(days, 20).map((p) => p.index)).toEqual([4, 3, 2, 1, 0]);
        expect(periodRanges([], 2)).toEqual([]);
    });

    it('builds years from months', () => {
        const months = Array.from({ length: 27 }, (_, i) => candle(Date.UTC(2023, 11 + i, 1), 100 + i, 50 - i)); // Dec 2023 – Feb 2026
        expect(periodRanges(months, 1, true)).toEqual([
            { index: 1, time: Date.UTC(2025, 0, 1), high: 124, low: 26 },
            { index: 0, time: Date.UTC(2026, 0, 1), high: 126, low: 24 },
        ]);
        expect(periodRanges(months, 5, true)).toHaveLength(4);
    });

    it('interpolates percentiles between the middles of the ranks', () => {
        expect([0, 10, 20, 50, 90, 100].map((p) => percentile([50, 10, 40, 20, 30], p))).toEqual([10, 10, 15, 30, 50, 50]);
        expect(percentile([7], 30)).toBe(7);
    });

    it('asks the exchange for the periods', () => {
        const ask = (period: string, tf = '60') => study.timeframes!({ ...defaults, period }, tf);
        expect(['Hour', 'Day', 'Week', 'Month', 'Year'].map((p) => ask(p)[0])).toEqual([
            { timeframe: '60', count: 5 }, { timeframe: 'D', count: 5 }, { timeframe: 'W', count: 5 }, { timeframe: 'M', count: 5 }, { timeframe: 'M', count: 60 },
        ]);
        expect(ask('Day', 'D')).toHaveLength(1);
        expect(() => ask('Day', 'W')).toThrow('longer period');
        expect(() => ask('Day', '10S')).toThrow();
    });

    it('draws every high and low from its start to the last candle, fading with age', () => {
        const out = draw();
        const highs = levels(out).filter((l) => l.id.startsWith('high'));
        expect(highs.map((l) => [l.x1, l.x2, l.y1, l.y2, l.style])).toEqual(
            days.map((d, i) => [d.time, last, d.high, d.high, i === 4 ? 'dashed' : 'solid']),
        );
        expect(highs.map((l) => l.color)).toEqual([0.2, 0.4, 0.6, 0.8, 1].map((a) => tint(INK.down, a)));
        expect(levels(out).filter((l) => l.id.startsWith('low')).map((l) => l.y1)).toEqual([90, 95, 80, 85, 98]);
        const name = out.labels!.find((l) => l.id === `low-name-${days[1]!.time}`)!;
        expect([name.x, name.y, name.text, name.style, name.tooltip]).toEqual([last, 95, '3', 'label_left', '2026-03-03 00:00 UTC\n95']);
    });

    it('marks every period start over the full height', () => {
        const starts = draw().lines!.filter((l) => l.extend === 'both');
        expect(starts.map((l) => [l.x1 === l.x2, l.x1, l.style])).toEqual(days.map((d, i) => [true, d.time, i === 4 ? 'dashed' : 'solid']));
    });

    it('hides levels that price has passed, but not one it stands on', () => {
        const ids = levels(draw({ onlyAhead: true }, [...days.slice(0, 3), candle(days[3]!.time, 103, 85), candle(days[4]!.time, 104, 104)])).map((l) => `${l.id[0]}${l.y1}`);
        expect(ids).toEqual(['h110', 'l90', 'h120', 'l95', 'h115', 'l80', 'l85', 'h104', 'l104']);
    });

    it('spans the zones over the outermost share', () => {
        // Highs 104 105 110 115 120: 80 % is at rank 3.5; lows 80 85 90 95 98: 20 % at rank 0.5.
        const [high, low] = draw().boxes!;
        expect([high!.top, high!.bottom, high!.left, high!.right]).toEqual([120, 117.5, T0, last]);
        expect([low!.top, low!.bottom, low!.bgColor, low!.borderColor]).toEqual([82.5, 80, tint(INK.up, ALPHA.zone), undefined]);
        expect(draw({ zoneWidth: 0 }).boxes).toEqual([]);
        expect(draw({ zoneWidth: 100 }).boxes!.map((b) => [b.top, b.bottom])).toEqual([[120, 104], [98, 80]]);
    });

    it('every setting has an effect', () => {
        const look = (i: Record<string, InputValue>): string => JSON.stringify([draw(i, days, [chart[0]!, candle(last, 107, 99, 107)]), study.timeframes!({ ...defaults, ...i }, '60')]);
        const changes: Array<[string, InputValue]> = [
            ['periodsBack', 2], ['period', 'Year'], ['onlyAhead', true], ['showHighs', false], ['showLows', false], ['fading', 0], ['showZones', false], ['zoneWidth', 50],
            ['highColor', INK.primary], ['lowColor', INK.primary], ['highZoneColor', INK.primary], ['lowZoneColor', INK.primary],
        ];
        for (const [key, value] of changes) expect(look({ [key]: value }) !== look({}), key).toBe(true);
        expect(changes.map((c) => c[0])).toEqual(study.inputs.map((i) => i.key));
        expect(levels(draw({ showHighs: false })).every((l) => l.id.startsWith('low'))).toBe(true);
    });

    it('copes with missing data', () => {
        expect(draw({}, [])).toEqual({});
        expect(draw({}, days, [])).toEqual({});
        expect(draw({}, days.slice(-1)).lines).toHaveLength(3);
    });

    it('follows the live price through the engine', async () => {
        const engine = new StudyEngine();
        const prepared = await engine.prepare('previous-highs-lows', 'p');
        const models: IndicatorModel[] = [];
        const bars = chart.slice();
        const session = engine.execute(
            { prepared, market: { symbol: 'X', timeframe: '60' }, bars, getBars: () => bars, mode: 'static', inputs: {}, fetchSeries: async () => days },
            { onModel: (m) => models.push(m), onError: (e) => { throw e; } },
        );
        await new Promise((r) => setTimeout(r, 0));
        bars[1] = { ...bars[1]!, high: 130, close: 129 };
        session.notifyBars();
        expect(models.at(-1)!.lines!.find((l) => l.id === `p:high-${days[4]!.time}`)!.y1).toBe(130);
        session.stop();
    });

    it('is fast', () => {
        const many = Array.from({ length: 501 }, (_, i) => candle(T0 + (i - 496) * DAY, 100 + (i % 37), 90 - (i % 41)));
        for (const back of [4, 500]) {
            const bars = Array.from({ length: 5_000 }, (_, i) => candle(last - (4_999 - i) * HOUR, 104, 98));
            const times = Array.from({ length: 15 }, () => {
                const t = performance.now();
                draw({ periodsBack: back }, many, bars);
                return performance.now() - t;
            }).sort((a, b) => a - b);
            console.log(`previous-highs-lows 5000, ${back} periods: ${times[7]!.toFixed(1)} ms`);
        }
    });
});
