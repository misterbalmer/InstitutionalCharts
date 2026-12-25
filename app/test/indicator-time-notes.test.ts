import { describe, expect, it } from 'vitest';
import { candlesPer, dayStart, offsetOf, parseSession, periodStart, sessionStart, weekday, DAY, HOUR } from '../src/indicators/time';
import { layout, placeTable, type Rect } from '../src/indicators/notes';
import { note } from '../src/indicators/style';

const at = (s: string): number => Date.parse(s);

describe('session and calendar arithmetic', () => {
    it('reads offsets', () => {
        expect([offsetOf('UTC-5'), offsetOf('UTC+5:45'), offsetOf('UTC+0')]).toEqual([-5 * HOUR, 5.75 * HOUR, 0]);
        expect(() => offsetOf('EST')).toThrow();
    });

    it('knows the session a candle opens in, over midnight and at its edges', () => {
        const ny = parseSession('0930-1600');
        const zone = offsetOf('UTC-5');
        expect(sessionStart(at('2026-03-04T14:30Z'), ny, zone)).toBe(at('2026-03-04T14:30Z'));
        expect(sessionStart(at('2026-03-04T21:00Z'), ny, zone)).toBeNull();
        const sydney = parseSession('2100-0600');
        expect(sessionStart(at('2026-03-05T05:59Z'), sydney)).toBe(at('2026-03-04T21:00Z'));
        expect(sessionStart(at('2026-03-05T06:00Z'), sydney)).toBeNull();
        expect(sessionStart(at('2026-03-05T00:00Z'), parseSession('2000-0000'))).toBeNull();
        expect(sessionStart(at('2026-03-05T00:00Z'), parseSession('0000-0000'))).toBe(at('2026-03-05T00:00Z'));
    });

    it('counts a session on the day it starts', () => {
        const wednesday = new Set([3]);
        const night = parseSession('2200-0200');
        expect(sessionStart(at('2026-03-05T01:00Z'), night, 0, wednesday)).toBe(at('2026-03-04T22:00Z'));
        expect(sessionStart(at('2026-03-04T01:00Z'), night, 0, wednesday)).toBeNull();
        expect(weekday(at('2026-03-04T02:00Z'), offsetOf('UTC-5'))).toBe(2);
    });

    it('starts periods where the exchanges do', () => {
        const t = at('2026-03-04T13:47Z');
        const starts: Array<[string, string]> = [['60', '2026-03-04T13:00Z'], ['240', '2026-03-04T12:00Z'], ['D', '2026-03-04'], ['W', '2026-03-02'], ['M', '2026-03-01'], ['3M', '2026-01-01'], ['12M', '2026-01-01']];
        for (const [tf, start] of starts) expect(periodStart(t, tf), tf).toBe(at(start));
        expect(dayStart(at('2026-03-04T03:00Z'), offsetOf('UTC-5'))).toBe(at('2026-03-03T05:00Z'));
        expect(periodStart(-DAY, 'W')).toBe(at('1969-12-29'));
        expect([candlesPer('D', '60'), candlesPer('W', 'D'), candlesPer('M', 'D'), candlesPer('12M', 'D')]).toEqual([24, 7, 31, 372]);
    });
});

describe('text over the chart', () => {
    const view: Rect = { x: 0, y: 0, w: 200, h: 100 };
    const n = (id: string, x: number, y: number, style: 'label_left' | 'label_down' = 'label_down') => note({ id, x, y, text: id, style });
    const place = (notes: ReturnType<typeof n>[], taken: Rect[] = []) => layout(notes, taken, view, (l) => ({ x: l.x, y: l.y }), () => ({ w: 40, h: 12 }));

    it('never puts one text over another or over a signal', () => {
        const notes = Array.from({ length: 60 }, (_, i) => n(String(i), (i * 37) % 200, (i * 23) % 100, i % 2 ? 'label_left' : 'label_down'));
        const signal: Rect = { x: 80, y: 40, w: 30, h: 20 };
        const boxes = place(notes, [signal]);
        expect(boxes.length).toBeGreaterThan(8);
        for (const [i, a] of boxes.entries())
            for (const b of [signal, ...boxes.slice(i + 1)]) expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false);
    });

    it('keeps two names of one level at its price, side by side', () => {
        const [a, b] = place([n('a', 50, 50, 'label_left'), n('b', 50, 50, 'label_left')]);
        expect(a!.y).toBe(b!.y);
        expect(b!.x).toBeGreaterThanOrEqual(a!.x + a!.w);
    });

    it('keeps dashboards off each other and off the legend', () => {
        const big: Rect = { x: 0, y: 0, w: 400, h: 300 };
        const legend: Rect = { x: 10, y: 10, w: 120, h: 40 };
        const placed: Rect[] = [];
        for (const [position, w] of [['top_right', 220], ['top_right', 100], ['top_center', 180], ['top_left', 90], ['bottom_right', 90], ['bottom_right', 90], ['bottom_center', 300]] as const)
            placed.push(placeTable(position, w, 40, big, [legend, ...placed]));
        for (const [i, a] of placed.entries())
            for (const b of [legend, ...placed.slice(i + 1)]) expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h, `${i}`).toBe(false);
        expect(placed[0]).toEqual({ x: 174, y: 6, w: 220, h: 40 });
        expect(placeTable('top_left', 90, 290, big, [legend]).y).toBe(6); // no room elsewhere
    });

    it('puts a name of the upper edge below the legend where that is in the way', () => {
        const day = note({ id: 'd', x: 20, y: 0, yloc: 'top', text: 'Monday', style: 'label_left' });
        const at = () => ({ x: 20, y: 0 });
        const size = () => ({ w: 40, h: 12 });
        expect(layout([day], [], view, at, size)[0]!.y).toBeLessThan(12);
        expect(layout([day], [{ x: 0, y: 0, w: 150, h: 28 }], view, at, size)[0]!.y).toBeGreaterThanOrEqual(28);
    });

    it('turns inward at the right edge and leaves out what is off the chart', () => {
        expect(place([n('a', 199, 50, 'label_left')])[0]!.x + 40).toBeLessThanOrEqual(200);
        expect(place([n('a', 50, 150), n('b', 400, 50)])).toEqual([]);
    });
});