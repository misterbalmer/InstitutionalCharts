import { describe, expect, it, vi } from 'vitest';

const bus = vi.hoisted(() => ({
    listeners: new Map<string, (e: { payload: unknown }) => void>(),
    replies: [] as Array<{ id: number; ok: boolean; result: unknown }>,
}));
vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn(async (event: string, cb: (e: { payload: unknown }) => void) => {
        bus.listeners.set(event, cb);
        return () => {};
    }),
}));
vi.mock('../src/ipc', () => ({
    api: {
        aiReply: vi.fn(async (id: number, ok: boolean, result: unknown) => {
            bus.replies.push({ id, ok, result });
        }),
    },
}));

import { createDrawing, drawingTypes, type Drawing } from '@vela/plugin';
import { defaultToolbar } from '@vela/index';
import toolbarTools from './fixtures/toolbar-tools.json';
import { axesOf, catalogue, checkSettings, describeTool, harmonicVerdict, nativeAnchors, positionOf, presentSettings, sameShape, startAiBridge, storedAnchorRange, summariseList, toolModel, type SettingSpec } from '../src/ai-bridge';
import { setVenues } from '../src/instrument';

/** The parts of a chart the catalogue reads. */
const chart = { i18n: undefined, drawings: { supported: true } } as never;

describe('the drawing-tool catalogue', () => {
    const cat = catalogue(chart) as { supported: boolean; tools: Array<Record<string, any>>; notCreatable: unknown[] };

    it('lists every registered tool, read live from Vela', () => {
        expect(cat.supported).toBe(true);
        expect(cat.tools.length + cat.notCreatable.length).toBe(drawingTypes().length);
        expect(cat.notCreatable).toEqual([]);
        expect(cat.tools.length).toBeGreaterThanOrEqual(74);
        // Compact enough for a model to read whole.
        expect(JSON.stringify(cat).length).toBeLessThan(120_000);
    });

    it('describes the position with its stored anchors, its settings and its direction as a variant', () => {
        const p = cat.tools.find((t) => t.type === 'position')!;
        expect(p.label).toBe('Long/Short Position');
        expect(p.anchors).toEqual({
            min: 3,
            max: 3,
            slots: [
                { role: 'entry', axes: 'time+price' },
                { role: 'stop', axes: 'time+price' },
                { role: 'target', axes: 'time+price' },
            ],
        });
        const keys = p.settings.map((s: SettingSpec) => s.key);
        expect(keys).toContain('riskPercent');
        expect(keys).toContain('accountBalance');
        expect(keys).toContain('showPrices');
        // Settings that would move the anchors (and so dodge the grid check) are not settings.
        for (const k of ['entryPrice', 'stopPrice', 'targetPrice', 'direction']) expect(keys).not.toContain(k);
        expect(p.variants).toEqual([{ key: 'direction', options: [{ value: 'long', label: 'Long' }, { value: 'short', label: 'Short' }] }]);
        expect(p.text).toBe('none');
    });

    it('says which axes constrained tools read', () => {
        const slot = (type: string) => cat.tools.find((t) => t.type === type)!.anchors.slots[0];
        expect(slot('hline').axes).toBe('price');
        expect(slot('vline').axes).toBe('time');
        expect(slot('anchoredvwap').axes).toBe('time');
        expect(slot('fairvaluegap').axes).toBe('time');
        expect(slot('liquidity').axes).toBe('time+price');
        const path = cat.tools.find((t) => t.type === 'polyline')!;
        expect(path.anchors.min).toBe(2);
        expect(path.anchors.max).toBeGreaterThan(2);
        expect(path.anchors.more).toBe('time+price');
        expect(cat.tools.find((t) => t.type === 'note')!.text).toBe('content');
    });

    it('creates every tool from code with its anchors kept, as the read-back expects', () => {
        for (const t of cat.tools) {
            const n = t.anchors.min as number;
            const anchors = Array.from({ length: n }, (_, i) => ({ time: Date.UTC(2026, 10, 1) + i * 3_600_000, price: 100 + i * (i % 2 ? 7 : -3) }));
            const d = createDrawing(t.type, { paneId: 'price', anchors });
            expect(d, t.type).not.toBeNull();
            const s = d!.serialize();
            expect(s.type).toBe(t.type);
            expect(s.anchors, t.type).toEqual(anchors);
        }
    });
});

describe('settings checks', () => {
    const specs = toolModel('position').specs;

    it('take known keys with valid values, and name the valid keys for an unknown one', () => {
        const ok = checkSettings('position', specs, { riskPercent: 0.5, showPrices: true });
        expect(ok.problems).toEqual([]);
        expect(ok.patch).toEqual({ riskPercent: 0.5, showPrices: true });
        const bad = checkSettings('position', specs, { risk: 2, riskPercent: 500, showPrices: 'yes', 'text.value': 'x' });
        expect(bad.problems).toHaveLength(4);
        expect(bad.problems.find((p) => p.includes('"risk"'))).toContain('riskPercent, accountBalance');
        expect(bad.problems.join(' ')).toContain('setting riskPercent must be at most 100');
        expect(bad.problems.join(' ')).toContain('setting showPrices must be true or false');
        expect(bad.problems.join(' ')).toContain('give the text as label');
    });

    it('check select, colour and per-type props by their factory shape', () => {
        const s: SettingSpec[] = [
            { key: 'style.lineStyle', kind: 'lineStyle', options: ['solid', 'dashed'], via: 'settings' },
            { key: 'style.lineColor', kind: 'color', via: 'settings' },
            { key: 'props.levels', kind: 'value', default: [{ ratio: 0.5, color: '#fff', enabled: true }], via: 'props' },
        ];
        const r = checkSettings('x', s, { 'style.lineStyle': 'dotted', 'style.lineColor': '#2962ff', 'props.levels': [{ ratio: 0.618, enabled: false }] });
        expect(r.problems).toEqual(['setting style.lineStyle must be one of solid, dashed']);
        expect(r.props).toEqual({ levels: [{ ratio: 0.618, enabled: false }] });
        expect(sameShape([{ ratio: 1 }], [{ ratio: '1' }])).toBe('item 0 field ratio must be a number');
        expect(sameShape([{ ratio: 1 }], [{ size: 1 }])).toContain('has no field "size"');
        expect(sameShape(true, 1)).toBe('must be a boolean');
    });
});

describe('native anchors', () => {
    it('count the anchors a drawing stores, and read the axes from the free handles', () => {
        expect(storedAnchorRange({ min: 2, max: 2, slots: [{ role: 'entry', free: 'both' }, { role: 'stop', free: 'both' }, { role: 'target', free: 'both' }] })).toEqual({ min: 3, max: 3 });
        expect(storedAnchorRange({ min: 2, max: 512, slots: [] })).toEqual({ min: 2, max: 512 });
        expect(axesOf('x')).toBe('time');
        expect(axesOf('y')).toBe('price');
        expect(axesOf('both')).toBe('time+price');
    });

    it('fill a position’s right edge and the axes a slot ignores, and name what is missing', () => {
        const fill = { labelTime: 5, midPrice: 50, barMs: 1000 };
        const pos = toolModel('position').schema;
        expect(nativeAnchors('position', pos, [[100, 10], [null, 12], [null, 8]], fill).anchors).toEqual([
            { time: 100, price: 10 },
            { time: 30_100, price: 12 },
            { time: 30_100, price: 8 },
        ]);
        expect(nativeAnchors('vline', toolModel('vline').schema, [[100, null]], fill).anchors).toEqual([{ time: 100, price: 50 }]);
        expect(nativeAnchors('hline', toolModel('hline').schema, [[null, 7]], fill).anchors).toEqual([{ time: 5, price: 7 }]);
        const missing = nativeAnchors('trendline', toolModel('trendline').schema, [[1, null], [null, 2]], fill);
        expect(missing.problems).toEqual(['anchor 0 (p1) needs a price (it reads time+price)', 'anchor 1 (p2) needs a time (it reads time+price)']);
    });

    it('read a position back as side, entry, stop, target and times', () => {
        const short = positionOf({ type: 'position', anchors: [{ time: 1, price: 100 }, { time: 9, price: 110 }, { time: 9, price: 80 }] });
        expect(short).toEqual({ side: 'short', entry: 100, stop: 110, target: 80, from: 1, to: 9 });
        expect(positionOf({ type: 'box', anchors: [] })).toBeNull();
    });

    it('describe a tool by its English label and the label the chart shows', () => {
        expect(describeTool('box', 'Rechteck')).toMatchObject({ type: 'box', label: 'Rectangle', shownAs: 'Rechteck', group: 'shapes' });
    });
});

describe('read-back settings', () => {
    it('list the keys asked for and every setting that differs from the factory value', () => {
        const d = createDrawing('position', {
            paneId: 'price',
            anchors: [
                { time: 1, price: 100 },
                { time: 9, price: 110 },
                { time: 9, price: 80 },
            ],
            props: { riskPercent: 0.5 },
        })!.serialize();
        // The size follows from the risk: 10 000 x 0.5 % over a stop 10 away.
        expect(presentSettings(d)).toEqual({ riskPercent: 0.5, quantity: 5 });
        expect(presentSettings(d, ['showPrices'])).toEqual({ showPrices: false, riskPercent: 0.5, quantity: 5 });
        const plain = createDrawing('trendline', { paneId: 'price', anchors: [{ time: 1, price: 1 }, { time: 2, price: 2 }] })!.serialize();
        expect(presentSettings(plain)).toBeNull();
    });

    it('do not list a prop twice when a settings field already writes it', () => {
        const keys = toolModel('fairvaluegap').specs.map((s) => s.key);
        expect(keys).toContain('gap.extend');
        expect(keys.filter((k) => k.startsWith('props.'))).toEqual([]);
        // A fib's levels have no settings field: they stay a prop.
        expect(toolModel('fibretracement').specs.map((s) => s.key)).toContain('props.levels');
    });
});

describe('the toolbar fixture shared with the Rust matcher tests', () => {
    it('is exactly what the catalogue says of every tool of Vela\'s toolbar', () => {
        const cat = catalogue({ i18n: undefined, drawings: { supported: true } } as never) as { tools: Array<Record<string, any>> };
        const reduced = cat.tools.map((t) => {
            const anchors: Record<string, unknown> = { min: t.anchors.min, max: t.anchors.max, slots: t.anchors.slots.map((x: { role: string; axes: string }) => ({ role: x.role, axes: x.axes })) };
            if (t.anchors.more) anchors.more = t.anchors.more;
            const r: Record<string, unknown> = { type: t.type, label: t.label, toolbar: t.toolbar ?? [], anchors, text: t.text };
            if (t.variants) r.variants = t.variants;
            // The icon choices, which the matcher names by the words for their symbols.
            const glyph = (t.settings ?? []).find((x: { key: string }) => x.key === 'glyph');
            if (glyph) r.settings = [{ key: 'glyph', options: glyph.options }];
            return r;
        });
        expect(reduced).toEqual(toolbarTools);
        // Every tool of the toolbar the user sees, under its group and section.
        const fromToolbar = defaultToolbar().groups.flatMap((g) => [...g.tools, ...(g.sections ?? []).flatMap((s) => s.tools)]).map((t) => t.type);
        expect(new Set(fromToolbar)).toEqual(new Set(toolbarTools.map((t) => t.type)));
        expect(drawingTypes().map((m) => m.type)).toEqual(toolbarTools.map((t) => t.type));
    });
});

describe('list read-backs summarise long lists', () => {
    it('as a count and the items that differ from the factory list', () => {
        const base = Array.from({ length: 8 }, (_, i) => ({ ratio: i / 10, enabled: true }));
        const v = base.map((x, i) => (i === 2 ? { ...x, enabled: false } : x));
        expect(summariseList(v, base)).toEqual({ items: 8, changed: [{ index: 2, value: { ratio: 0.2, enabled: false } }] });
        expect(summariseList([1, 2], [])).toEqual([1, 2]);
        expect(summariseList('x', null)).toBe('x');
    });
});

/** A chart as the bridge drives it, building drawings with Vela's own registry. */
class FakeChart {
    market = { symbol: 'binance_spot:BTCUSDT', provider: 'binance_spot', timeframe: '240' };
    i18n = undefined;
    list: Drawing[] = [];
    groupList: Array<{ id: string; name: string; ids: string[] }> = [];
    defaults: Record<string, unknown> = { box: { style: { lineColor: '#ff00ff' } } };
    refuse: string | null = null;
    private seq = 0;
    private handlers = new Map<string, Set<(p: unknown) => void>>();
    on(ev: string, h: (p: unknown) => void) {
        const set = this.handlers.get(ev) ?? new Set();
        set.add(h);
        this.handlers.set(ev, set);
        return () => set.delete(h);
    }
    emit(ev: string, p: unknown = {}) {
        for (const h of this.handlers.get(ev) ?? []) h(p);
    }
    getVisibleRange() {
        return { from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 11, 1) };
    }
    drawings = {
        supported: true,
        all: () => this.list.map((d) => d.serialize()),
        groups: () => this.groupList.map((g) => ({ ...g, ids: [...g.ids] })),
        setGroups: (g: Array<{ id: string; name: string; ids: string[] }>) => {
            this.groupList = g.map((x) => ({ ...x, ids: [...x.ids] }));
            this.emit('drawing:groups');
        },
        add: (type: string, init: { anchors: Array<{ time: number; price: number }>; style?: Record<string, unknown>; text?: never; props?: Record<string, unknown> }) => {
            if (type === this.refuse) return null;
            const d = createDrawing(type, { id: `dw-${(this.seq += 1)}`, paneId: 'price', anchors: init.anchors, text: init.text });
            if (!d) return null;
            if (init.style) d.style = { ...d.style, ...init.style } as never;
            if (init.props) d.applyProps(init.props);
            this.list.push(d);
            this.emit('drawing:created', { id: d.id });
            return d;
        },
        removeMany: (ids: readonly string[]) => {
            this.list = this.list.filter((d) => !ids.includes(d.id));
        },
        toolDefaults: () => this.defaults,
        setToolDefaults: (m: Record<string, unknown>) => {
            this.defaults = m;
        },
    };
}

describe('creating through the bridge', () => {
    setVenues([{ id: 'binance_spot', name: 'Binance Spot' }]);
    const chart = new FakeChart();
    startAiBridge({ active: { chart, id: 'c1' }, cells: () => [{ chart, id: 'c1' }] } as never, () => {});
    const t0 = Date.UTC(2026, 10, 10);
    const day = 86_400_000;
    let next = 0;
    const ask = (op: string, args: unknown) => {
        next += 1;
        bus.listeners.get('ai:request')!({ payload: { id: next, op, args } });
        return bus.replies.find((r) => r.id === next)!;
    };
    const create = (drawings: unknown[]) => ask('create', { instrument: 'binance_spot:BTCUSDT', timeframe: '240', drawings, refPrice: 100 });
    const userDefaults = () => chart.defaults;

    it('makes the native tool, groups it, reads it back and restores the user\'s tool defaults', () => {
        const before = JSON.stringify(userDefaults());
        const r = create([
            { kind: 'position', points: [[t0, 100], [t0 + day, 110], [t0 + day, 80]], label: null, role: 'neutral', tool: 'position', settings: { riskPercent: 0.5 }, side: 'short' },
            { kind: 'level', points: [[t0, 95]], label: 'Support', role: 'support', tool: null, settings: null, side: null },
        ]);
        expect(r.ok).toBe(true);
        const created = (r.result as { created: Array<Record<string, any>> }).created;
        expect(created[0]).toMatchObject({ type: 'position', toolLabel: 'Long/Short Position', position: { side: 'short', entry: 100, stop: 110, target: 80 }, settings: { riskPercent: 0.5 } });
        expect(created[0]!.kind).toBeUndefined();
        expect(created[1]).toMatchObject({ type: 'hline', kind: 'level', label: 'Support' });
        expect(chart.groupList.find((g) => g.id === 'ai-assistant')!.ids).toEqual(created.map((c) => c.id));
        expect(JSON.stringify(userDefaults())).toBe(before);
    });

    it('takes back everything a failing call drew, and restores the tool defaults', () => {
        const count = chart.list.length;
        const before = JSON.stringify(userDefaults());
        chart.refuse = 'box';
        const r = create([
            { kind: 'level', points: [[t0, 96]], label: 'A', role: 'neutral', tool: null, settings: null, side: null },
            { kind: 'zone', points: [[t0, 99], [t0 + day, 97]], label: 'B', role: 'neutral', tool: null, settings: null, side: null },
        ]);
        chart.refuse = null;
        expect(r.ok).toBe(false);
        expect(chart.list.length).toBe(count);
        expect(JSON.stringify(userDefaults())).toBe(before);
    });

    it('refuses an unknown setting, a wrong anchor count and an unknown tool, drawing nothing', () => {
        const count = chart.list.length;
        const r = create([
            { kind: 'native', points: [[t0, 100], [t0 + day, 110]], label: null, role: 'neutral', tool: 'fibretracement', settings: { colour: 'red' }, side: null },
            { kind: 'native', points: [[t0, 100]], label: null, role: 'neutral', tool: 'trendline', settings: null, side: null },
            { kind: 'native', points: [[t0, 100]], label: null, role: 'neutral', tool: 'acme.nothing', settings: null, side: null },
        ]);
        expect(r.ok).toBe(false);
        const msg = String(r.result);
        expect(msg).toContain('drawing 0 (fibretracement): fibretracement has no setting "colour"');
        expect(msg).toContain('drawing 1 (trendline): takes exactly 2 anchors (got 1)');
        expect(msg).toContain('drawing 2 (acme.nothing): there is no "acme.nothing" tool');
        expect(chart.list.length).toBe(count);
    });

    it('reads the user\'s own drawings without a kind, and summarises long lists', () => {
        const mine = chart.drawings.add('hline', { anchors: [{ time: t0, price: 90 }] })!;
        const levels = (createDrawing('fibretracement', { paneId: 'price' })!.serialize().props!.levels as Array<Record<string, unknown>>).map((l, i) => (i === 1 ? { ...l, enabled: false } : l));
        const fib = chart.drawings.add('fibretracement', { anchors: [{ time: t0, price: 90 }, { time: t0 + day, price: 99 }], props: { levels } })!;
        const list = (ask('list', null).result as { drawings: Array<Record<string, any>> }).drawings;
        const user = list.find((d) => d.id === mine.id)!;
        expect(user.type).toBe('hline');
        expect(user.kind).toBeUndefined();
        const f = list.find((d) => d.id === fib.id)!;
        expect(f.settings['props.levels']).toMatchObject({ items: levels.length, changed: [{ index: 1 }] });
    });
});

describe('chart_open through the bridge', () => {
    // A workspace of two charts; the active cell switches through Vela's own setSymbol /
    // setTimeframe, as its symbol search and timeframe picker do. The chart's loads follow
    // Vela's EngineOrchestrator: setMarket mutates the market IN PLACE, `load:start` is
    // transition-guarded (a switch superseding a still-loading one re-enters silently) and
    // both events carry the market as it is when they fire.
    const setup = () => {
        setVenues([{ id: 'binance_spot', name: 'Binance Spot' }]);
        const chart = new FakeChart();
        chart.market = { symbol: 'binance_spot:BTCUSDT', provider: 'binance_spot', timeframe: '240' };
        const other = new FakeChart();
        const calls: string[] = [];
        const drawingCalls: string[] = [];
        for (const c of [chart, other]) {
            for (const k of ['add', 'removeMany', 'setGroups', 'setToolDefaults'] as const) {
                const real = (c.drawings as Record<string, any>)[k];
                (c.drawings as Record<string, any>)[k] = (...a: unknown[]) => {
                    drawingCalls.push(k);
                    return real(...a);
                };
            }
        }
        let loadingUp = false;
        const engine = {
            setMarket(next: { symbol?: string; timeframe?: string }) {
                if (next.symbol !== undefined) chart.market.symbol = next.symbol;
                if (next.timeframe !== undefined) chart.market.timeframe = next.timeframe;
                if (loadingUp) return; // beginLoad's guard
                loadingUp = true;
                chart.emit('load:start', { symbol: chart.market.symbol, timeframe: chart.market.timeframe, firstLoad: false });
            },
            finish(bars: number) {
                if (!loadingUp) return;
                loadingUp = false;
                chart.emit('load:end', { symbol: chart.market.symbol, timeframe: chart.market.timeframe, bars });
            },
            unavailable(fallback: string) {
                const e = { symbol: chart.market.symbol, timeframe: chart.market.timeframe, reason: 'interval', default: fallback };
                engine.finish(0);
                chart.emit('data:unavailable', e);
                // ChartCell.onDataUnavailable: the cell falls back to the suggested timeframe.
                engine.setMarket({ timeframe: fallback });
            },
        };
        const cell = {
            id: 'c1',
            chart,
            setSymbol: vi.fn((s: string) => {
                calls.push(`symbol ${s}`);
                engine.setMarket({ symbol: s });
            }),
            setTimeframe: vi.fn((t: string) => {
                calls.push(`timeframe ${t}`);
                engine.setMarket({ timeframe: t });
            }),
        };
        const otherCell = { id: 'c2', chart: other, setSymbol: vi.fn(), setTimeframe: vi.fn() };
        startAiBridge({ active: cell, cells: () => [cell, otherCell] } as never, () => {});
        const ask = (op: string, args: unknown) => {
            openSeq += 1;
            const id = openSeq;
            bus.listeners.get('ai:request')!({ payload: { id, op, args } });
            return bus.replies.find((r) => r.id === id)!;
        };
        type Load = { pending: boolean; bars: number | null; symbol: string; timeframe: string; problem: string | null };
        const load = () => (ask('context', null).result as { load: Load }).load;
        return { chart, other, cell, otherCell, calls, drawingCalls, ask, engine, load };
    };
    let openSeq = 100_000;

    it('switches symbol and timeframe natively and reports the load Vela ends, superseded start and all', () => {
        const { chart, other, otherCell, calls, drawingCalls, ask, engine, load } = setup();
        const mine = createDrawing('hline', { id: 'u1', paneId: 'price', anchors: [{ time: 1, price: 2000 }] })!;
        chart.list.push(mine);
        const before = JSON.stringify([chart.drawings.all(), chart.drawings.groups(), other.drawings.all()]);
        const r = ask('open', { instrument: 'binance_spot:ETHUSDT', timeframe: '1D' });
        expect(r.ok).toBe(true);
        expect(calls).toEqual(['symbol binance_spot:ETHUSDT', 'timeframe D']);
        expect(otherCell.setSymbol).not.toHaveBeenCalled();
        // One load:start, with the OLD timeframe (the second switch re-entered silently).
        expect(load()).toMatchObject({ pending: true });
        engine.finish(300);
        expect(load()).toEqual({ pending: false, bars: 300, symbol: 'binance_spot:ETHUSDT', timeframe: 'D', problem: null });
        // Switching moved, copied and dropped no drawing, on either chart.
        expect(drawingCalls).toEqual([]);
        expect(JSON.stringify([chart.drawings.all(), chart.drawings.groups(), other.drawings.all()])).toBe(before);
    });

    it('reports a load that ended before the answer, and a timeframe-only switch', () => {
        const { ask, engine, load } = setup();
        expect(ask('open', { timeframe: '1D' }).ok).toBe(true);
        engine.finish(120);
        expect(load()).toEqual({ pending: false, bars: 120, symbol: 'binance_spot:BTCUSDT', timeframe: 'D', problem: null });
    });

    it('reports the chart refusing the timeframe, and the fallback it switched to', () => {
        const { ask, engine, load } = setup();
        expect(ask('open', { timeframe: '1W' }).ok).toBe(true);
        engine.unavailable('D');
        const l = load();
        expect(l.problem).toMatch(/1W/);
        expect(l.timeframe).toBe('W');
    });

    it('switches nothing on invalid input or when the chart already shows it', () => {
        const { calls, drawingCalls, ask } = setup();
        for (const args of [{}, { instrument: 'BTCUSDT' }, { timeframe: 'soon' }, { instrument: 'binance_spot:BTCUSDT', timeframe: '7x' }]) {
            const r = ask('open', args);
            expect(r.ok, JSON.stringify(args)).toBe(false);
        }
        expect(calls).toEqual([]);
        const r = ask('open', { instrument: 'binance_spot:BTCUSDT', timeframe: '240' });
        expect(r).toMatchObject({ ok: true, result: { started: false } });
        expect(calls).toEqual([]);
        expect(drawingCalls).toEqual([]);
    });
});

describe('the position tool\'s sizing settings', () => {
    it('are optional placeholders, set only from the user\'s own values', () => {
        const d = describeTool('position') as { settings: Array<Record<string, unknown>> };
        for (const key of ['accountBalance', 'riskPercent']) {
            const f = d.settings.find((x) => x.key === key)!;
            expect(f).toMatchObject({ optional: true, placeholder: true });
            expect(String(f.note)).toMatch(/set only from the user's own values/);
        }
        expect(d.settings.find((x) => x.key === 'quantity')!.note).toMatch(/placeholder/);
        expect(d.settings.find((x) => x.key === 'showPrices')!.placeholder).toBeUndefined();
    });
});

describe('labels only on tools that carry text', () => {
    it('every tool says plainly whether it takes a label', () => {
        const cat = catalogue({ i18n: undefined, drawings: { supported: true } } as never) as { tools: Array<Record<string, unknown>> };
        expect(cat.tools).toHaveLength(79);
        for (const t of cat.tools) {
            expect(t.takesLabel, String(t.type)).toBe(t.text !== 'none');
        }
        // Price Note's text is the price it pins (Vela's PriceNote: no free text).
        expect(cat.tools.find((t) => t.type === 'pricenote')!.takesLabel).toBe(false);
        expect(cat.tools.find((t) => t.type === 'note')!.takesLabel).toBe(true);
    });

    it('a label on a text-less tool is refused in one line, and the rest of the call says why it was not drawn', () => {
        setVenues([{ id: 'binance_spot', name: 'Binance Spot' }]);
        const chart = new FakeChart();
        startAiBridge({ active: { chart, id: 'c1' }, cells: () => [{ chart, id: 'c1' }] } as never, () => {});
        const t0 = Date.UTC(2026, 10, 10);
        const id = 900_001;
        bus.listeners.get('ai:request')!({
            payload: {
                id,
                op: 'create',
                args: {
                    instrument: 'binance_spot:BTCUSDT',
                    timeframe: '240',
                    refPrice: 100,
                    drawings: [
                        { kind: 'native', points: [[t0, 100], [t0 + 86_400_000, 110]], label: 'Fib', role: 'neutral', tool: 'fibretracement', settings: null, side: null },
                        { kind: 'level', points: [[t0, 95]], label: 'Support', role: 'support', tool: null, settings: null, side: null },
                    ],
                },
            },
        });
        const r = bus.replies.find((x) => x.id === id)!;
        expect(r.ok).toBe(false);
        const msg = String(r.result);
        expect(msg).not.toContain('\n');
        expect(msg).toMatch(/drawing 0 \(fibretracement\): takes no label \(takesLabel: false\); send it without label/);
        expect(msg).toMatch(/drawing 1 was not drawn because of drawing 0/);
        expect(chart.list).toHaveLength(0);
    });
});

describe('tools that judge or compute for themselves', () => {
    const harmonics = ['gartley', 'bat', 'butterfly', 'crab', 'shark', 'cypher'];
    const computing = ['fairvaluegap', 'orderblock', 'liquidity', 'anchoredvwap', 'regressionchannel', 'fixedrangevp'];

    it('the catalogue says the same of all six harmonics, and of every tool that computes its prices', () => {
        const cat = catalogue({ i18n: undefined, drawings: { supported: true } } as never) as { tools: Array<Record<string, any>> };
        for (const t of cat.tools) {
            if (harmonics.includes(t.type)) {
                expect(t.ratioCheck, t.type).toMatch(/draws on any 5 points/);
                expect(t.ratioCheck).toMatch(/never refuse/);
                expect(t.ratioCheck).toMatch(/pattern\.valid/);
                expect(t.ratioCheck).toMatch(/pattern\.failed/);
            } else expect(t.ratioCheck, t.type).toBeUndefined();
            if (computing.includes(t.type)) {
                expect(t.computes, t.type).toMatch(/from the chart's own candles on its timeframe/);
                expect(t.computes).toMatch(/switching the timeframe recomputes/);
                expect(t.computes).toMatch(/never state computed prices/);
            } else expect(t.computes, t.type).toBeUndefined();
        }
    });

    it('a harmonic read-back carries the pattern\'s own ratio verdict; a computing tool\'s says its prices are the chart\'s', () => {
        setVenues([{ id: 'binance_spot', name: 'Binance Spot' }]);
        const chart = new FakeChart();
        startAiBridge({ active: { chart, id: 'c1' }, cells: () => [{ chart, id: 'c1' }] } as never, () => {});
        const t0 = Date.UTC(2026, 10, 10);
        const day = 86_400_000;
        // A textbook Gartley: AB = 0.618 XA, BC = 0.5 AB, CD = 1.618 BC, AD = 0.786 XA.
        const good = [100, 200, 138.2, 169.1, 121.4];
        const bad = [100, 200, 190, 195, 105];
        const make = (prices: number[]) => ({ kind: 'native', points: prices.map((p, i) => [t0 + i * day, p]), label: null, role: 'neutral', tool: 'gartley', settings: null, side: null });
        const id = 910_001;
        bus.listeners.get('ai:request')!({
            payload: {
                id,
                op: 'create',
                args: {
                    instrument: 'binance_spot:BTCUSDT',
                    timeframe: '240',
                    refPrice: 100,
                    drawings: [make(good), make(bad), { kind: 'native', points: [[t0, null]], label: null, role: 'neutral', tool: 'fairvaluegap', settings: null, side: null }],
                },
            },
        });
        const r = bus.replies.find((x) => x.id === id)!;
        expect(r.ok, String(r.result)).toBe(true);
        const [g, b, f] = (r.result as { created: Array<Record<string, any>> }).created;
        expect(g!.pattern).toMatchObject({ valid: true, failed: [] });
        expect(Object.keys(g!.pattern.legs)).toEqual(['AB/XA', 'BC/AB', 'CD/BC', 'AD/XA']);
        expect(g!.pattern.legs['AD/XA']).toMatchObject({ inBand: true });
        expect(b!.pattern.valid).toBe(false);
        expect(b!.pattern.failed.length).toBeGreaterThan(0);
        expect(g!.computed).toBeUndefined();
        expect(f!.pattern).toBeUndefined();
        expect(f!.computed).toMatch(/never state computed prices/);
    });
});

describe('a harmonic read-back shows every ratio Vela checks', () => {
    const harmonics = ['gartley', 'bat', 'butterfly', 'crab', 'shark', 'cypher'];
    const t0 = Date.UTC(2026, 10, 10);
    const pts = (prices: number[]) => prices.map((price, i) => ({ time: t0 + i * 3_600_000, price }));
    const serial = (type: string, prices: number[]) => createDrawing(type, { id: 'h', paneId: 'price', anchors: pts(prices) })!.serialize();

    it('its verdict is Vela\'s own, and failed names the legs out of band, for all six', () => {
        // A seeded walk over many point sets: the bridge's legs agree with valid() every time.
        let seed = 7;
        const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
        for (const type of harmonics) {
            let seenValid = false;
            for (let n = 0; n < 400; n += 1) {
                const prices = [100, 100 + 100 * (0.5 + rnd()), 0, 0, 0];
                prices[2] = prices[1]! - (prices[1]! - 100) * (0.3 + rnd() * 0.7);
                prices[3] = prices[2]! + (prices[1]! - prices[2]!) * (0.3 + rnd() * 1.4);
                prices[4] = prices[3]! - (prices[3]! - 100) * (0.5 + rnd() * 1.2);
                const d = serial(type, prices);
                const inst = createDrawing(type, { ...d, paneId: 'price' }) as unknown as { valid(): boolean | null };
                const p = harmonicVerdict(d) as { valid: boolean; failed: string[]; legs: Record<string, { inBand: boolean }> };
                expect(p.valid, `${type} ${prices}`).toBe(inst.valid());
                expect(p.failed.length === 0, `${type} ${prices}`).toBe(p.valid);
                expect(p.failed).toEqual(Object.entries(p.legs).filter(([, l]) => !l.inBand).map(([k]) => k));
                seenValid ||= p.valid;
            }
            expect(seenValid || type === 'cypher' || type === 'shark' || type === 'crab', type).toBe(true);
        }
    });

    it('Cypher reports its own non-adjacent ratios', () => {
        // AB = 0.5 XA, XC = 1.3 XA, CD = 0.786 XC.
        const good = [100, 200, 150, 230, 230 - 0.786 * 130];
        const p = harmonicVerdict(serial('cypher', good)) as { valid: boolean; failed: string[]; legs: Record<string, { ratio: number; band: [number, number] }> };
        expect(Object.keys(p.legs)).toEqual(['AB/XA', 'XC/XA', 'CD/XC']);
        expect(p).toMatchObject({ valid: true, failed: [] });
        expect(p.legs['XC/XA']).toMatchObject({ ratio: 1.3, band: [1.272, 1.414] });
        const off = [100, 200, 150, 180, 150];
        expect((harmonicVerdict(serial('cypher', off)) as { failed: string[] }).failed).toEqual(['XC/XA', 'CD/XC']);
    });
});

describe('the position\'s outcome shading', () => {
    it('is said to be no trade', () => {
        const d = describeTool('position') as { outcome?: string };
        expect(d.outcome).toMatch(/never claim an entry filled, or that its stop or target was hit/);
    });
});
