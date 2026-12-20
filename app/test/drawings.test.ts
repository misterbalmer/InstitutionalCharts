import { beforeEach, describe, expect, it, vi } from 'vitest';

const saved: Array<[string, string | null]> = [];
vi.mock('../src/ipc', () => ({
    api: { drawingsSet: vi.fn(async (k: string, v: string | null) => void saved.push([k, v])) },
}));

import { DrawingBook } from '../src/drawings';
import { setVenues } from '../src/instrument';

type Handler = (p: never) => void;

/** The parts of a Vela chart the drawing book uses, with Vela's ordering: a switch clears
 *  the drawings synchronously (`replaced: 'symbol'`) before `load:start` announces it. */
class FakeChart {
    symbol: string;
    drawingsList: Array<{ id: string; type: string }> = [];
    private handlers = new Map<string, Set<Handler>>();
    constructor(symbol: string) {
        this.symbol = symbol;
    }
    get market() {
        return { symbol: this.symbol, provider: this.symbol.split(':')[0], timeframe: '60' };
    }
    on(ev: string, h: Handler) {
        const set = this.handlers.get(ev) ?? new Set();
        set.add(h);
        this.handlers.set(ev, set);
        return () => set.delete(h);
    }
    emit(ev: string, p: unknown = {}) {
        for (const h of this.handlers.get(ev) ?? []) h(p as never);
    }
    drawings = {
        all: () => this.drawingsList,
        clear: () => {
            this.drawingsList = [];
        },
        toJSON: () => ({ version: 1, drawings: this.drawingsList }),
        fromJSON: (doc: { drawings: Array<{ id: string; type: string }> }) => {
            this.drawingsList = [...doc.drawings];
            this.emit('drawing:replaced', { cause: 'load' });
        },
    };
    draw(id: string) {
        this.drawingsList.push({ id, type: 'hline' });
        this.emit('drawing:created');
    }
    switchTo(symbol: string) {
        this.drawingsList = [];
        this.emit('drawing:replaced', { cause: 'symbol' });
        this.symbol = symbol;
        this.emit('load:start');
    }
}

describe('DrawingBook', () => {
    beforeEach(() => {
        saved.length = 0;
        setVenues([
            { id: 'binance_spot', name: 'Binance Spot' },
            { id: 'bybit_spot', name: 'Bybit Spot' },
        ]);
    });

    it('keeps drawings per instrument across switches, and never saves the switch-time clear', async () => {
        const book = new DrawingBook({});
        const chart = new FakeChart('binance_spot:ETHUSDT');
        book.attach(chart as never);
        chart.draw('a');
        chart.switchTo('binance_spot:BTCUSDT');
        expect(chart.drawingsList).toHaveLength(0);
        chart.switchTo('bybit_spot:ETHUSDT'); // same ticker, other venue: its own set
        expect(chart.drawingsList).toHaveLength(0);
        chart.switchTo('binance_spot:ETHUSDT');
        expect(chart.drawingsList.map((d) => d.id)).toEqual(['a']);
        await book.flush();
        expect(saved).toEqual([['binance_spot:ETHUSDT', JSON.stringify({ version: 1, drawings: [{ id: 'a', type: 'hline' }] })]]);
    });

    it('restores stored drawings on attach and deletes an emptied set', async () => {
        const doc = JSON.stringify({ version: 1, drawings: [{ id: 'z', type: 'hline' }] });
        const book = new DrawingBook({ 'binance_spot:BTCUSDT': doc });
        const chart = new FakeChart('binance_spot:BTCUSDT');
        book.attach(chart as never);
        expect(chart.drawingsList.map((d) => d.id)).toEqual(['z']);
        expect(book.count('binance_spot:BTCUSDT')).toBe(1);
        chart.drawingsList = [];
        chart.emit('drawing:removed');
        await book.flush();
        expect(saved).toEqual([['binance_spot:BTCUSDT', null]]);
        expect(book.count('binance_spot:BTCUSDT')).toBe(0);
    });

    it('coalesces bursts of edits into one write per instrument', async () => {
        const book = new DrawingBook({});
        const chart = new FakeChart('binance_spot:BTCUSDT');
        book.attach(chart as never);
        for (let i = 0; i < 20; i++) chart.draw(`d${i}`);
        await book.flush();
        expect(saved).toHaveLength(1);
        expect(JSON.parse(saved[0]![1]!).drawings).toHaveLength(20);
    });
});
