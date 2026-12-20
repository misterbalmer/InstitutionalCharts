// The chart side of AI access. The Rust app forwards an AI tool's chart work here
// (`ai:request`); this carries it out on the ACTIVE chart through Vela's public drawing API and
// answers with a read-back (`ai_reply`). Nothing here talks to the network.
//
// What an assistant draws is an ordinary Vela drawing, saved with the instrument's drawings
// by the drawings book like any other. It belongs to the chart's "AI assistant" group: that
// membership is how an assistant's drawings are told from the user's, and an assistant may
// only ever remove drawings in that group. A drawing the user takes out of the group becomes
// theirs; Vela keeps a drawing in one group at most. (A drawing the user puts INTO the group
// becomes removable by an assistant: the group, not who drew it, decides.)
//
// Vela's undo and redo leave groups as they are, so a drawing they bring back returns in no
// group. Within a session the ledger below remembers which ids an assistant drew on each
// chart and puts such a drawing back in the group after an undo or redo. Vela may give a
// freed id to another drawing (a new one, or an older one an undo brings back), so an id
// alone proves nothing: the ledger also keeps the exact shapes (type, anchors, style, text)
// the assistant's drawing has had, and only a drawing that comes back in one of those shapes
// is regrouped. An id leaves the ledger when a drawing the assistant did not make is created
// under it, when the user moves it out of the group, and when the chart loads another
// instrument's drawings.
//
// Besides the five simple kinds, an assistant may create ANY tool of the chart's drawing
// toolbar (`native`, and `position` for the Long/Short Position): the catalogue it chooses
// from (`tools`) is read live from Vela's drawing registry, and each drawing is made through
// `chart.drawings.add` with the tool's own type id, so it is the same object the toolbar
// makes. Its settings are checked against the tool's own settings schema and props, and are
// applied the way Vela's settings dialog applies them (`applySettings`).
import { listen } from '@tauri-apps/api/event';
import type { VelaWorkspace } from '@vela/workspace';
import type { Vela } from '@vela/Vela';
import { createDrawing, createTranslator, drawingTypes, getDrawingType, type Drawing, type MessageLike, type SettingsField } from '@vela/plugin';
import { defaultToolbar } from '@vela/index';
import { api, type AiActivity } from './ipc';
import { chartInstrument, splitKey } from './instrument';
import { chartForm, tfMinutes } from './timeframes';

const GROUP_ID = 'ai-assistant';
const GROUP_NAME = 'AI assistant';
/** Drawings an assistant may keep on one chart. */
const MAX_PER_CHART = 150;

type Role = 'resistance' | 'support' | 'interest' | 'neutral';
type Kind = 'level' | 'zone' | 'trendline' | 'vline' | 'text' | 'position' | 'native';
type SimpleKind = Exclude<Kind, 'position' | 'native'>;

/** As `tools.rs` sends it: times in epoch ms (null: chosen here), prices on the exchange grid. */
interface Placed {
    kind: Kind;
    points: Array<[number | null, number | null]>;
    label: string | null;
    role: Role;
    /** position, native: the Vela type id to create. */
    tool?: string | null;
    /** position, native: settings by key, as the catalogue lists them. */
    settings?: Record<string, unknown> | null;
    side?: 'long' | 'short' | null;
}

const COLORS: Record<Role, string> = {
    resistance: '#ef5350',
    support: '#26a69a',
    interest: '#cc9933',
    neutral: '#78909c',
};

/** A zone's fill alpha, as the two hex digits Vela reads from an 8-digit colour (0x24 ≈ 14 %). */
const ZONE_ALPHA = '24';

const VELA_TYPE: Record<SimpleKind, string> = {
    level: 'hline',
    zone: 'box',
    trendline: 'trendline',
    vline: 'vline',
    text: 'text',
};

/** Per chart, this session: the assistant's drawings, by id, with every shape each has had. */
interface Ledger {
    ids: Map<string, Set<string>>;
    /** The simple kind (level, zone…) each of the assistant's drawings was drawn as, if one. */
    kinds: Map<string, SimpleKind>;
    grouping: boolean;
}
const ledgers = new WeakMap<Vela, Ledger>();

/** A drawing's identity apart from its id: what it is, where it is, how it looks, what it says. */
function shape(d: Serialized): string {
    return JSON.stringify([d.type, d.anchors, d.style, d.text ?? null, d.paneId]);
}

function remember(chart: Vela, l: Ledger, id: string): void {
    const d = chart.drawings.all().find((x) => x.id === id);
    if (!d) return;
    let shapes = l.ids.get(id);
    if (!shapes) l.ids.set(id, (shapes = new Set()));
    shapes.add(shape(d));
}

function ledger(chart: Vela): Ledger {
    let l = ledgers.get(chart);
    if (l) return l;
    const entry: Ledger = { ids: new Map(), kinds: new Map(), grouping: false };
    l = entry;
    ledgers.set(chart, entry);
    chart.on('drawing:created', ({ id }) => {
        if (!entry.grouping) entry.ids.delete(id); // a new drawing under a freed id is not ours
    });
    chart.on('drawing:edited', ({ id }) => {
        // The user may move or restyle the assistant's drawing: that shape is its too.
        if (entry.ids.has(id) && assistantIds(chart).has(id)) remember(chart, entry, id);
    });
    chart.on('drawing:groups', () => {
        if (entry.grouping) return;
        // The user moved drawings out of the group: theirs from now on.
        const inGroup = assistantIds(chart);
        const live = new Set(chart.drawings.all().map((d) => d.id));
        for (const id of [...entry.ids.keys()]) if (live.has(id) && !inGroup.has(id)) entry.ids.delete(id);
    });
    chart.on('drawing:replaced', () => entry.ids.clear());
    chart.on('drawing:history', () => {
        // Undo/redo brought some of the assistant's drawings back in no group: put back those
        // that return exactly as the assistant's drawing was, never a drawing that merely
        // carries a reused id.
        const grouped = new Set(chart.drawings.groups().flatMap((g) => g.ids));
        const back = chart.drawings
            .all()
            .filter((d) => !grouped.has(d.id) && entry.ids.get(d.id)?.has(shape(d)))
            .map((d) => d.id);
        if (back.length) addToGroup(chart, back);
    });
    return entry;
}

/** Put drawings in the assistant group (created on first use), every other group kept. */
function addToGroup(chart: Vela, ids: string[]): void {
    const l = ledger(chart);
    const groups = chart.drawings.groups();
    const mine = groups.find((g) => g.id === GROUP_ID);
    const others = groups.filter((g) => g.id !== GROUP_ID);
    l.grouping = true;
    try {
        chart.drawings.setGroups([...others, { id: GROUP_ID, name: GROUP_NAME, ids: [...(mine?.ids ?? []), ...ids] }]);
    } finally {
        l.grouping = false;
    }
}

export function startAiBridge(ws: VelaWorkspace, onActivity: (a: AiActivity) => void): void {
    void listen<{ id: number; op: string; args: unknown }>('ai:request', ({ payload }) => {
        let result: unknown;
        try {
            result = handle(ws, payload.op, payload.args);
        } catch (e) {
            void api.aiReply(payload.id, false, e instanceof Error ? e.message : String(e));
            return;
        }
        void api.aiReply(payload.id, true, result);
    });
    void listen<AiActivity>('ai:activity', ({ payload }) => onActivity(payload));
}

function handle(ws: VelaWorkspace, op: string, args: unknown): unknown {
    const cell = ws.active;
    if (!cell) throw new Error('no chart is open');
    const chart = cell.chart;
    switch (op) {
        case 'context':
            return context(ws, chart, cell.id);
        case 'list': {
            const mine = assistantIds(chart);
            return { drawings: chart.drawings.all().map((d) => present(chart, d, mine, [], true)) };
        }
        case 'tools':
            return catalogue(chart);
        case 'create':
            return create(chart, args as CreateArgs);
        case 'remove':
            return remove(chart, args as { instrument: string; timeframe: string; ids: string[]; all: boolean });
        case 'open':
            return open(cell, args as OpenArgs);
        default:
            throw new Error(`unknown chart operation ${op}`);
    }
}

function timeframeOf(chart: Vela): string {
    return chart.market.timeframe ?? '';
}

/** The ids of the drawings in the chart's assistant group that still exist. */
function assistantIds(chart: Vela): Set<string> {
    const live = new Set(chart.drawings.all().map((d) => d.id));
    const group = chart.drawings.groups().find((g) => g.id === GROUP_ID);
    return new Set((group?.ids ?? []).filter((id) => live.has(id)));
}

/** A chart's bar load as Vela reports it, watched from chart_open's first switch of that
 *  chart. Vela's EngineOrchestrator mutates the market in place on every setMarket, and its
 *  `load:start` is transition-guarded: a switch that supersedes a still-loading one (the
 *  timeframe right after the symbol) starts no second load, so `load:start` may carry the
 *  old timeframe. `load:end` and `data:unavailable` carry the market as it is when they fire.
 *  So nothing here is matched against `load:start`: `symbol` / `timeframe` are the market
 *  the last load ENDED on (or was refused for), and Rust compares them with what it asked. */
interface LoadState {
    pending: boolean;
    bars: number | null;
    symbol: string;
    timeframe: string;
    problem: string | null;
}
const loads = new WeakMap<Vela, LoadState>();

function sameTf(a: string, b: string): boolean {
    const m = tfMinutes(a);
    return m != null ? m === tfMinutes(b) : a === b;
}

function watchLoads(chart: Vela): LoadState {
    const known = loads.get(chart);
    if (known) return known;
    const st: LoadState = { pending: false, bars: null, symbol: chart.market.symbol ?? '', timeframe: timeframeOf(chart), problem: null };
    loads.set(chart, st);
    chart.on('load:start', () => {
        st.pending = true;
        st.bars = null;
    });
    chart.on('load:end', (e) => {
        Object.assign(st, { pending: false, bars: e.bars, symbol: e.symbol, timeframe: e.timeframe });
    });
    chart.on('data:unavailable', (e) => {
        const tf = tfMinutes(e.timeframe) != null ? venueTf(e.timeframe) : e.timeframe;
        Object.assign(st, { pending: false, symbol: e.symbol, timeframe: e.timeframe, problem: `the exchange publishes no ${tf} candles for ${e.symbol}` });
    });
    chart.on('data:unresolved', (e) => {
        Object.assign(st, { pending: false, symbol: e.symbol, problem: `no data source serves ${e.symbol}` });
    });
    return st;
}

/** A chart timeframe as traders write it ('D' → '1D', '240' → '4h'). */
function venueTf(tf: string): string {
    const m = tfMinutes(tf) ?? 0;
    if (m % 43_200 === 0) return `${m / 43_200}M`;
    if (m % 10_080 === 0) return `${m / 10_080}W`;
    if (m % 1_440 === 0) return `${m / 1_440}D`;
    if (m % 60 === 0) return `${m / 60}h`;
    return `${m}m`;
}

interface OpenArgs {
    /** `venue:SYMBOL`, already checked against the exchange's list in Rust. */
    instrument?: string | null;
    /** The venue label (`Timeframe::source_label`: '240', '1D'), already checked in Rust. */
    timeframe?: string | null;
}

/** chart_open: switch the ACTIVE chart through Vela's own setSymbol / setTimeframe (the path
 *  the symbol search and timeframe picker take). Charts linked to it in the layout follow, as
 *  on any switch (VelaWorkspace.propagateMarket), and the app keeps each instrument's
 *  drawings as on any switch. Answers at once; Rust then reads `context` until `load` shows
 *  a load that ended on the new market with bars. */
function open(cell: { chart: Vela; setSymbol(s: string): void; setTimeframe(t: string): void }, args: OpenArgs): unknown {
    const instrument = args?.instrument ?? null;
    const timeframe = args?.timeframe ?? null;
    if (!instrument && !timeframe) throw new Error('nothing was switched: give an instrument or a timeframe');
    if (instrument != null && !splitKey(instrument)) throw new Error(`nothing was switched: ${instrument} is not venue:SYMBOL`);
    const tf = timeframe != null ? chartForm(timeframe) : null;
    if (tf != null && tfMinutes(tf) == null) throw new Error(`nothing was switched: ${timeframe} is not a timeframe`);
    const chart = cell.chart;
    const st = watchLoads(chart);
    const newSymbol = instrument != null && instrument !== chartInstrument(chart);
    const newTf = tf != null && !sameTf(tf, timeframeOf(chart));
    if (!newSymbol && !newTf) return { started: false };
    // A fresh switch: no load of it has ended yet, and no earlier refusal counts.
    Object.assign(st, { pending: true, bars: null, problem: null });
    if (newSymbol) cell.setSymbol(instrument);
    if (newTf) cell.setTimeframe(tf);
    return { started: true };
}

function context(ws: VelaWorkspace, chart: Vela, activeId: string): unknown {
    const all = chart.drawings.all();
    const load = loads.get(chart);
    return {
        load: load ? { pending: load.pending, bars: load.bars, symbol: load.symbol, timeframe: load.timeframe, problem: load.problem } : null,
        instrument: chartInstrument(chart),
        timeframe: timeframeOf(chart),
        visibleRange: chart.getVisibleRange(),
        drawings: { total: all.length, byAssistant: assistantIds(chart).size },
        cells: ws.cells().map((c) => ({ instrument: chartInstrument(c.chart), timeframe: timeframeOf(c.chart), active: c.id === activeId })),
    };
}

type Serialized = ReturnType<Vela['drawings']['all']>[number];

/** A drawing as the assistant reads it, the same for a list and a create: its native Vela type
 *  id (`type`) and toolbar label, the simple kind the assistant drew it as (`kind`: only for
 *  the assistant's own drawings made as level, zone, trendline, vline or text), each anchor's
 *  role and the axes its tool reads, its settings (the keys asked for and every one that
 *  differs from the tool's factory value; a list summarises long lists) and, for a position,
 *  side, entry, stop, target and times. */
function present(chart: Vela, d: Serialized, mine = assistantIds(chart), keys: readonly string[] = [], summarise = false): unknown {
    const l = ledger(chart);
    const kind = l.ids.has(d.id) ? l.kinds.get(d.id) : undefined;
    const slots = anchorSlotsOf(d);
    const out: Record<string, unknown> = {
        id: d.id,
        type: d.type,
        toolLabel: getDrawingType(d.type)?.label ?? null,
    };
    if (kind) out.kind = kind;
    out.label = d.text?.value || null;
    out.anchors = d.anchors.map((a, i) => (slots ? { time: a.time, price: a.price, role: slots[i]?.role ?? `p${i}`, axes: slots[i]?.axes ?? 'time+price' } : { time: a.time, price: a.price }));
    out.byAssistant = mine.has(d.id);
    out.visible = d.visible;
    out.locked = d.locked;
    const settings = presentSettings(d, keys, summarise);
    if (settings) out.settings = settings;
    const position = positionOf(d);
    if (position) out.position = position;
    const pattern = harmonicVerdict(d);
    if (pattern) out.pattern = pattern;
    if (COMPUTED_TOOLS.has(d.type)) out.computed = COMPUTES;
    return out;
}

interface CreateArgs {
    instrument: string;
    timeframe: string;
    drawings: Placed[];
    /** The price, on the exchange grid, where an anchor whose tool reads only its time puts
     *  its handle (a vertical line's): the middle of the call's prices, or the latest close. */
    refPrice?: number | null;
}

function create(chart: Vela, args: CreateArgs): unknown {
    // The chart must still be the one the assistant checked a moment ago in Rust.
    if (chartInstrument(chart) !== args.instrument || timeframeOf(chart) !== args.timeframe) {
        throw new Error('the chart changed while drawing; nothing was drawn — read it again');
    }
    const l = ledger(chart);
    const before = assistantIds(chart);
    if (before.size + args.drawings.length > MAX_PER_CHART) {
        throw new Error(`an assistant may keep at most ${MAX_PER_CHART} drawings on a chart (${before.size} now); remove some first`);
    }
    const range = chart.getVisibleRange();
    const now = Date.now();
    const barMs = (tfMinutes(args.timeframe) ?? 60) * 60_000;
    // A level's anchor time only places its handle: a quarter into the visible range keeps it
    // in view. (Whole milliseconds: the read-back compares times exactly.)
    const labelTime = Math.round(range ? range.from + (range.to - range.from) * 0.25 : now - 50 * barMs);
    // An open-ended zone runs a few bars past the newest candle.
    const openEnd = Math.round(Math.max(range?.to ?? now, now) + 8 * barMs);
    // A vertical line's price only pins its drag handle: the middle of the levels drawn, or
    // the chart's latest close.
    const prices = args.drawings.flatMap((p) => p.points.map(([, price]) => price).filter((v): v is number => v != null));
    const midPrice = args.refPrice ?? null;

    // Every native drawing is checked against its tool before anything is drawn.
    const natives = new Map<number, NativeAdd>();
    const problems: string[] = [];
    const refused: number[] = [];
    args.drawings.forEach((p, i) => {
        if (p.kind !== 'native' && p.kind !== 'position') return;
        const r = prepareNative(p, { labelTime, midPrice, barMs });
        if ('problems' in r) {
            refused.push(i);
            problems.push(...r.problems.map((m) => `drawing ${i} (${r.tool || 'native'}): ${m}`));
        } else natives.set(i, r);
    });
    if (problems.length) {
        // One line: what to fix, then why the rest of the call was not drawn either.
        const rest = args.drawings.map((_, i) => i).filter((i) => !refused.includes(i));
        const because = refused.length === 1 ? `drawing ${refused[0]}` : `drawings ${refused.join(', ')}`;
        const tail = rest.length ? `; ${rest.length === 1 ? `drawing ${rest[0]} was` : `drawings ${rest.join(', ')} were`} not drawn because of ${because}` : '';
        throw new Error(`nothing was drawn: ${problems.join('; ')}${tail}`);
    }

    // A drawing added through the API also becomes its tool's remembered settings, and the
    // user's remembered settings would seed it. Neither may leak: the assistant draws from
    // factory settings, and the user's own are put back afterwards.
    const userDefaults = chart.drawings.toolDefaults();
    chart.drawings.setToolDefaults({});

    const created: string[] = [];
    const asked = new Map<string, readonly string[]>();
    const kinds = new Map<string, SimpleKind>();
    try {
        for (const [i, p] of args.drawings.entries()) {
            const native = natives.get(i);
            if (native) {
                // Vela may have pushed remembered settings back meanwhile: factory settings.
                chart.drawings.setToolDefaults({});
                l.grouping = true;
                let d;
                try {
                    d = chart.drawings.add(native.tool, native.init);
                } finally {
                    l.grouping = false;
                }
                if (!d) throw new Error(`the chart cannot draw a ${native.tool} right now`);
                created.push(d.id);
                asked.set(d.id, native.keys);
                continue;
            }
            if (p.kind === 'native' || p.kind === 'position') throw new Error(`a ${p.kind} drawing was not prepared`);
            const kind: SimpleKind = p.kind;
            const color = COLORS[p.role] ?? COLORS.neutral;
            const pt = (i: number): [number | null, number | null] => {
                const v = p.points[i];
                if (!v) throw new Error(`a ${p.kind} is missing a point`);
                return v;
            };
            const need = (v: number | null, what: string): number => {
                if (v == null) throw new Error(`a ${p.kind} is missing its ${what}`);
                return v;
            };
            let anchors: Array<{ time: number; price: number }>;
            switch (p.kind) {
                case 'level':
                    anchors = [{ time: pt(0)[0] ?? labelTime, price: need(pt(0)[1], 'price') }];
                    break;
                case 'zone':
                    anchors = [
                        { time: pt(0)[0] ?? labelTime, price: need(pt(0)[1], 'top') },
                        { time: pt(1)[0] ?? openEnd, price: need(pt(1)[1], 'bottom') },
                    ];
                    if (anchors[1]!.time <= anchors[0]!.time) throw new Error('a zone must end after it starts (check its from and to)');
                    break;
                case 'trendline':
                    anchors = [
                        { time: need(pt(0)[0], 'start time'), price: need(pt(0)[1], 'start price') },
                        { time: need(pt(1)[0], 'end time'), price: need(pt(1)[1], 'end price') },
                    ];
                    break;
                case 'vline':
                    if (midPrice == null) throw new Error('the chart has no price yet to place a vertical line by; try again');
                    anchors = [{ time: need(pt(0)[0], 'time'), price: midPrice }];
                    break;
                case 'text':
                    anchors = [{ time: need(pt(0)[0], 'time'), price: need(pt(0)[1], 'price') }];
                    break;
            }
            const style: Record<string, unknown> = { lineColor: color, lineWidth: p.kind === 'zone' ? 1 : 2, lineStyle: 'solid' };
            // Vela keeps a fill's transparency in the colour itself (#RRGGBBAA).
            if (p.kind === 'zone') style.fillColor = `${color}${ZONE_ALPHA}`;
            // A level's label is pinned to the right end of what shows of the line
            // (`place: 'end'`), so it stays readable whatever time the level was anchored at.
            // Vela centres a zone's label in the zone and puts a note's text at its point.
            const text = p.label
                ? {
                      value: p.label,
                      color: p.kind === 'text' || p.kind === 'zone' ? undefined : color,
                      size: 'normal' as const,
                      hAlign: 'left' as const,
                      vAlign: 'top' as const,
                      ...(p.kind === 'level' ? { place: 'end' as const } : {}),
                  }
                : undefined;
            // Vela may have pushed remembered settings back meanwhile (a linked chart copying
            // the previous drawing captures it there): start every drawing from factory settings.
            chart.drawings.setToolDefaults({});
            l.grouping = true; // its drawing:created is ours, not a new drawing under a freed id
            let d;
            try {
                d = chart.drawings.add(VELA_TYPE[kind] as never, { anchors, style: style as never, text: text as never });
            } finally {
                l.grouping = false;
            }
            if (!d) throw new Error(`the chart cannot draw a ${p.kind} right now`);
            created.push(d.id);
            kinds.set(d.id, kind);
        }
    } catch (e) {
        // All or nothing: take back what this call already placed. (Vela records the take-back
        // as an undo step; undoing it brings those drawings back as ordinary ones, not the
        // assistant's: they are not in the ledger.)
        for (const id of created) l.ids.delete(id);
        if (created.length) chart.drawings.removeMany(created);
        throw e;
    } finally {
        chart.drawings.setToolDefaults(userDefaults);
    }

    for (const id of created) {
        l.ids.delete(id); // a stale entry under a reused id: start afresh
        remember(chart, l, id);
        const kind = kinds.get(id);
        if (kind) l.kinds.set(id, kind);
        else l.kinds.delete(id);
    }
    addToGroup(chart, created);

    const now_mine = assistantIds(chart);
    const byId = new Map(chart.drawings.all().map((d) => [d.id, d]));
    return {
        created: created.map((id) => (byId.has(id) ? present(chart, byId.get(id)!, now_mine, asked.get(id)) : { id, missing: true })),
        byAssistant: now_mine.size,
    };
}

function remove(chart: Vela, args: { instrument: string; timeframe: string; ids: string[]; all: boolean }): unknown {
    // Ids are numbered per instrument: they only mean these drawings on the chart they came from.
    if (chartInstrument(chart) !== args.instrument || timeframeOf(chart) !== args.timeframe) {
        throw new Error('the chart changed; nothing was removed — read it again');
    }
    const mine = assistantIds(chart);
    const asked = args.all ? [...mine] : (args.ids ?? []);
    const removable = asked.filter((id) => mine.has(id));
    const refused = asked.filter((id) => !mine.has(id));
    if (removable.length) chart.drawings.removeMany(removable);
    return {
        removed: removable,
        refused: refused.length ? { ids: refused, reason: 'not in the chart’s “AI assistant” group (or no longer on the chart); drawings outside that group are never removed' } : null,
        byAssistant: assistantIds(chart).size,
    };
}

// ── the drawing-tool catalogue (Vela's registry, read live) ─────────────────────────────

/** English, the language the catalogue speaks (the toolbar's own label is added beside it
 *  when the chart shows another). */
const EN = createTranslator();
const english = (m: MessageLike): string => EN.t(m);

/** Which of time and price an anchor's tool reads: Vela's free axes of the slot's handle. */
export type Axes = 'time+price' | 'time' | 'price';
export function axesOf(free: string | undefined): Axes {
    return free === 'x' ? 'time' : free === 'y' ? 'price' : 'time+price';
}

type AnchorSchema = ReturnType<Drawing['anchorSchema']>;

/** How many anchors a drawing of the type STORES: Vela's placement count (`min`..`max`
 *  clicks), widened to its slots, which name every stored anchor (a position is placed with
 *  two clicks, entry and target, and stores three: entry, stop, target). */
export function storedAnchorRange(s: AnchorSchema): { min: number; max: number } {
    return { min: Math.max(s.min, s.slots.length), max: Math.max(s.max, s.slots.length) };
}

/** A setting an assistant may give: a settings-schema field (applied as Vela's settings
 *  dialog applies it) or a per-type prop without a control (`props.<key>`, applied as props). */
export interface SettingSpec {
    key: string;
    kind: SettingsField['kind'] | 'value';
    label?: string;
    default?: unknown;
    min?: number;
    max?: number;
    options?: string[];
    via: 'settings' | 'props';
}

/** A choice the tool makes from its anchors (a position's direction): never a setting. */
export interface Variant {
    key: string;
    options: Array<{ value: string; label: string }>;
}

/** A dotted path read off a drawing (getters included: a position's `direction`). */
function readPath(obj: unknown, path: string): unknown {
    let cur: unknown = obj;
    for (const part of path.split('.')) {
        if (cur == null || typeof cur !== 'object') return undefined;
        cur = (cur as Record<string, unknown>)[part];
    }
    return cur;
}

/** Anchors to try a tool's settings on: distinct times and prices, one per stored anchor. */
function trialAnchors(n: number): Array<{ time: number; price: number }> {
    const t0 = Date.UTC(2026, 0, 5);
    return Array.from({ length: n }, (_, i) => ({ time: t0 + i * 3_600_000, price: 100 + 10 * i }));
}

/** A value other than `cur` that the field accepts, to see what writing it does. */
function otherValue(f: SettingsField, cur: unknown): unknown {
    switch (f.kind) {
        case 'number':
        case 'opacity': {
            const step = f.step ?? (f.kind === 'opacity' ? 0.1 : 1);
            const base = typeof cur === 'number' ? cur : (f.min ?? 0);
            return f.max != null && base + step > f.max ? base - step : base + step;
        }
        case 'boolean':
            return !cur;
        case 'select':
        case 'lineStyle':
            return f.options?.find((o) => o.value !== cur)?.value;
        case 'color':
            return cur === '#123456' ? '#654321' : '#123456';
        case 'text':
            return `${typeof cur === 'string' ? cur : ''}x`;
        default:
            return undefined;
    }
}

/** Whether writing these settings moves the drawing's anchors (a position's entry price or
 *  direction): geometry comes only from anchors, whose prices are checked on the exchange grid. */
function movesAnchors(type: string, anchors: ReadonlyArray<{ time: number; price: number }>, patch: Record<string, unknown>, props?: Record<string, unknown>): boolean {
    const d = createDrawing(type, { paneId: 'price', anchors: anchors.map((a) => ({ ...a })) });
    if (!d) return true;
    const before = JSON.stringify(d.anchors);
    try {
        d.applySettings(patch);
        if (props && Object.keys(props).length) d.applyProps(props);
    } catch {
        return true;
    }
    return JSON.stringify(d.anchors) !== before;
}

interface ToolModel {
    range: { min: number; max: number };
    schema: AnchorSchema;
    specs: SettingSpec[];
    variants: Variant[];
    text: 'none' | 'label' | 'content';
}

const models = new Map<string, { create: unknown; model: ToolModel }>();

/** What a tool takes, read from a fresh instance of it: its anchors, its settings (schema
 *  fields that write, minus the text itself, minus price-valued ones the grid check could not
 *  reach, minus those that move anchors) and its props without a control. */
export function toolModel(type: string): ToolModel {
    const meta = getDrawingType(type);
    if (!meta) throw new Error(`no drawing tool "${type}" is registered`);
    const cached = models.get(type);
    if (cached && cached.create === meta.create) return cached.model;
    const fresh = createDrawing(type, { paneId: 'price' });
    if (!fresh) throw new Error(`no drawing tool "${type}" is registered`);
    const schema = fresh.anchorSchema();
    const range = storedAnchorRange(schema);
    const trial = trialAnchors(Math.max(1, range.min));
    const settings = fresh.schema();
    const specs: SettingSpec[] = [];
    const variants: Variant[] = [];
    const paths = new Set(settings.fields.map((f) => f.path));
    const seen = new Set<string>();
    const covered = new Set<string>();
    for (const f of settings.fields) {
        if (f.kind === 'readout' || f.path === 'text.value' || f.unit || seen.has(f.path)) continue;
        seen.add(f.path);
        const probe = createDrawing(type, { paneId: 'price', anchors: trial.map((a) => ({ ...a })) });
        const v = probe ? otherValue(f, readPath(probe, f.path)) : undefined;
        // The props this field writes are reached through it: not listed again as props.
        if (probe && v !== undefined) {
            const before = probe.serialize().props ?? {};
            try {
                probe.applySettings({ [f.path]: v });
                const after = probe.serialize().props ?? {};
                for (const k of Object.keys(after)) if (JSON.stringify(after[k]) !== JSON.stringify(before[k])) covered.add(k);
            } catch {
                /* a field whose write throws is judged below */
            }
        }
        if (v !== undefined && movesAnchors(type, trial, { [f.path]: v })) {
            if (f.options?.length) variants.push({ key: f.path, options: f.options.map((o) => ({ value: o.value, label: english(o.label) })) });
            continue;
        }
        const spec: SettingSpec = { key: f.path, kind: f.kind, label: english(f.label), via: 'settings' };
        const def = readPath(fresh, f.path);
        if (def !== undefined) spec.default = def;
        if (f.min != null) spec.min = f.min;
        if (f.max != null) spec.max = f.max;
        if (f.options?.length) spec.options = f.options.map((o) => o.value);
        specs.push(spec);
    }
    for (const [k, v] of Object.entries(fresh.serialize().props ?? {})) {
        if (paths.has(k) || paths.has(`props.${k}`) || covered.has(k) || v === undefined) continue;
        specs.push({ key: `props.${k}`, kind: 'value', default: v, via: 'props' });
    }
    const text = settings.textIsContent || fresh.placeholderText() != null ? 'content' : paths.has('text.value') ? 'label' : 'none';
    const model: ToolModel = { range, schema, specs, variants, text };
    models.set(type, { create: meta.create, model });
    return model;
}

const COLOR = /^(#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba?\([\d\s.,%]+\))$/i;

function jsonType(v: unknown): string {
    return Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
}

/** Whether `v` has the shape of `def` (a prop's factory value): same JSON types, an object's
 *  keys among the default's (a list's items among its items' keys). */
export function sameShape(def: unknown, v: unknown): string | null {
    if (jsonType(def) !== jsonType(v)) return `must be ${jsonType(def) === 'array' ? 'a list' : `a ${jsonType(def)}`}`;
    if (Array.isArray(def) && Array.isArray(v)) {
        if (v.length > 64) return 'is longer than 64 items';
        const sample = def.find((x) => x != null);
        if (sample === undefined) return null;
        const merged = typeof sample === 'object' && !Array.isArray(sample) ? Object.assign({}, ...def.filter((x) => x && typeof x === 'object')) : sample;
        for (const [i, item] of v.entries()) {
            const why = sameShape(merged, item);
            if (why) return `item ${i} ${why}`;
        }
        return null;
    }
    if (def && typeof def === 'object' && v && typeof v === 'object') {
        const d = def as Record<string, unknown>;
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
            if (!(k in d)) return `has no field "${k}" (fields: ${Object.keys(d).join(', ')})`;
            const why = d[k] === undefined || d[k] === null ? null : sameShape(d[k], x);
            if (why) return `field ${k} ${why}`;
        }
    }
    return null;
}

/** Why `v` is not a value of the setting (null when it is). */
export function valueProblem(spec: SettingSpec, v: unknown): string | null {
    const range = (lo: number | undefined, hi: number | undefined): string | null =>
        typeof v !== 'number' || !Number.isFinite(v) ? 'must be a number' : lo != null && v < lo ? `must be at least ${lo}` : hi != null && v > hi ? `must be at most ${hi}` : null;
    switch (spec.kind) {
        case 'number':
            return range(spec.min, spec.max);
        case 'opacity':
            return range(spec.min ?? 0, spec.max ?? 1);
        case 'boolean':
            return typeof v === 'boolean' ? null : 'must be true or false';
        case 'select':
        case 'lineStyle':
            return spec.options && !spec.options.includes(v as string) ? `must be one of ${spec.options.join(', ')}` : typeof v === 'string' ? null : 'must be a string';
        case 'color':
            return typeof v === 'string' && COLOR.test(v.trim()) ? null : 'must be a colour such as #2962ff or #2962ff80';
        case 'text':
            return typeof v === 'string' && v.length <= 500 ? null : 'must be a text of at most 500 characters';
        case 'value':
            return sameShape(spec.default, v);
        default:
            return 'cannot be set';
    }
}

/** Check settings against a tool's specs: what to apply as a settings patch, what as props,
 *  and every problem, an unknown key naming the valid ones. */
export function checkSettings(tool: string, specs: readonly SettingSpec[], settings: Record<string, unknown> | null | undefined): { patch: Record<string, unknown>; props: Record<string, unknown>; problems: string[] } {
    const patch: Record<string, unknown> = {};
    const props: Record<string, unknown> = {};
    const problems: string[] = [];
    for (const [key, v] of Object.entries(settings ?? {})) {
        if (key === 'text.value') {
            problems.push('give the text as label, not as the setting text.value');
            continue;
        }
        const spec = specs.find((s) => s.key === key);
        if (!spec) {
            problems.push(`${tool} has no setting "${key}"; its settings are: ${specs.map((s) => s.key).join(', ') || 'none'}`);
            continue;
        }
        const why = valueProblem(spec, v);
        if (why) problems.push(`setting ${key} ${why}`);
        else if (spec.via === 'props') props[key.slice('props.'.length)] = v;
        else patch[key] = v;
    }
    return { patch, props, problems };
}

/** A position's read-back from its anchors (entry, stop, target). */
export function positionOf(d: { type: string; anchors: ReadonlyArray<{ time: number; price: number }> }): unknown {
    if (d.type !== 'position' || d.anchors.length < 3) return null;
    const [e, s, t] = d.anchors as [{ time: number; price: number }, { time: number; price: number }, { time: number; price: number }];
    return { side: t.price >= e.price ? 'long' : 'short', entry: e.price, stop: s.price, target: t.price, from: e.time, to: Math.max(s.time, t.time) };
}

/** Tools that compute their own prices from the chart's candles at paint time (Vela's
 *  FairValueGap, OrderBlock, Liquidity, AnchoredVwap, RegressionChannel and
 *  FixedRangeVolumeProfile read `Projector` bars; their serialized state holds only
 *  anchors and settings, never the computed prices). */
const COMPUTED_TOOLS = new Set(['fairvaluegap', 'orderblock', 'liquidity', 'anchoredvwap', 'regressionchannel', 'fixedrangevp']);
const COMPUTES =
    "Computes its prices itself from the chart's own candles on its timeframe at the anchor times, live; switching the timeframe recomputes them, and the read-back does not carry them: never state computed prices (gap edges, block range, VWAP, profile levels) as if confirmed; say the chart shows them.";
const RATIO_CHECK =
    "Vela's harmonic: it draws on any 5 points (X, A, B, C, D) and checks the pattern's Fibonacci ratios itself, marking its name ✓ when they fit and ✗ when they do not. Draw on the points the user asked for (never refuse, or move points to make it fit) and report the read-back's pattern.valid as the chart's own verdict, with pattern.failed (the ratios out of band) when it is false.";

const ratioChecked = new Map<string, boolean>();
/** Whether a tool judges its own ratios (Vela's HarmonicPattern: `valid()` is a boolean once
 *  it has its points; every other pattern answers null). */
function judgesRatios(type: string): boolean {
    let known = ratioChecked.get(type);
    if (known === undefined) {
        const probe = ((): { valid?: () => boolean | null } | null => {
            try {
                return createDrawing(type, { paneId: 'price', anchors: [100, 200, 140, 170, 120].map((price, i) => ({ time: i * 3_600_000, price })) }) as unknown as { valid?: () => boolean | null } | null;
            } catch {
                return null;
            }
        })();
        known = typeof probe?.valid === 'function' && typeof probe.valid() === 'boolean';
        ratioChecked.set(type, known);
    }
    return known;
}

/** Cypher's two non-adjacent bands: module constants in Vela's Cypher.ts:5-6 (XC_OVER_XA,
 *  CD_OVER_XC), not reachable from the drawing. The tests check the verdict built from them
 *  equals Cypher's own valid() over many point sets, so a change in Vela fails them. */
const CYPHER_BANDS = { xc: { min: 1.272, max: 1.414 }, cd: { min: 0.74, max: 0.83 } };

type Band = { min: number; max: number };
interface HarmonicInternals {
    valid(): boolean | null;
    ranges(): { ab: Band; bc: Band; cd: Band; ad: Band };
    legValue(name: 'ab' | 'bc' | 'cd' | 'ad'): number | null;
    xcOverXa?: () => number | null;
    cdOverXc?: () => number | null;
}

/** A harmonic drawing's own verdict, as its ✓/✗ badge shows it: every ratio Vela's valid()
 *  checks (HarmonicPattern.ts: AB/XA, BC/AB, CD/BC and AD/XA; Cypher: AB/XA, XC/XA and
 *  CD/XC), each with its band, and the ones out of band in `failed`. */
export function harmonicVerdict(d: Serialized): unknown {
    if (!judgesRatios(d.type)) return null;
    try {
        const h = createDrawing(d.type, { ...d, paneId: d.paneId }) as unknown as HarmonicInternals | null;
        const valid = h?.valid();
        if (!h || typeof valid !== 'boolean') return null;
        const r = h.ranges();
        const checks: Array<[string, number | null, Band]> =
            typeof h.xcOverXa === 'function' && typeof h.cdOverXc === 'function'
                ? [
                      ['AB/XA', h.legValue('ab'), r.ab],
                      ['XC/XA', h.xcOverXa(), CYPHER_BANDS.xc],
                      ['CD/XC', h.cdOverXc(), CYPHER_BANDS.cd],
                  ]
                : [
                      ['AB/XA', h.legValue('ab'), r.ab],
                      ['BC/AB', h.legValue('bc'), r.bc],
                      ['CD/BC', h.legValue('cd'), r.cd],
                      ['AD/XA', h.legValue('ad'), r.ad],
                  ];
        const legs: Record<string, { ratio: number | null; band: [number, number]; inBand: boolean }> = {};
        for (const [name, v, band] of checks) {
            legs[name] = { ratio: v == null ? null : Math.round(v * 1000) / 1000, band: [band.min, band.max], inBand: v != null && v >= band.min && v <= band.max };
        }
        const failed = Object.entries(legs).filter(([, l]) => !l.inBand).map(([k]) => k);
        return { valid, legs, failed };
    } catch {
        return null;
    }
}

/** Each anchor's role and the axes its tool reads for a drawing of a registered tool. */
function anchorSlotsOf(d: Serialized): Array<{ role: string; axes: Axes }> | null {
    try {
        const inst = createDrawing(d.type, { ...d, paneId: d.paneId });
        if (!inst) return null;
        const s = inst.anchorSchema();
        return d.anchors.map((_, i) => ({ role: s.slots[i]?.role ?? `p${i}`, axes: axesOf(s.slots[i]?.free) }));
    } catch {
        return null;
    }
}

/** A drawing's settings: the keys asked for, and every setting of its tool whose value
 *  differs from the factory one. Null when there are none (or the tool is not registered). */
export function presentSettings(d: Serialized, keys: readonly string[] = [], summarise = false): Record<string, unknown> | null {
    let specs: SettingSpec[];
    try {
        specs = toolModel(d.type).specs;
    } catch {
        return null;
    }
    const inst = createDrawing(d.type, { ...d, paneId: d.paneId });
    // The factory drawing at the same anchors: what a value derived from them (a position's
    // size) would be had nothing been set.
    const base = createDrawing(d.type, { paneId: d.paneId, anchors: d.anchors.map((a) => ({ ...a })) });
    if (!inst || !base) return null;
    const baseProps = base.serialize().props ?? {};
    const read = (from: Drawing, props: Record<string, unknown>, k: string): unknown => (k.startsWith('props.') ? props[k.slice('props.'.length)] : readPath(from, k));
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = read(inst, d.props ?? {}, k);
    for (const s of specs) {
        if (s.key in out) continue;
        const v = read(inst, d.props ?? {}, s.key);
        const factory = read(base, baseProps, s.key);
        if (v !== undefined && JSON.stringify(v) !== JSON.stringify(factory)) out[s.key] = summarise ? summariseList(v, factory) : v;
    }
    return Object.keys(out).length ? out : null;
}

/** Lists longer than this are summarised in a list read-back. */
const LIST_SUMMARY_AT = 6;

/** A long list as a list read-back shows it: how many items, and those that differ from
 *  the factory list (at most ten). Anything else as it is. */
export function summariseList(v: unknown, factory: unknown): unknown {
    if (!Array.isArray(v) || v.length <= LIST_SUMMARY_AT) return v;
    const base = Array.isArray(factory) ? factory : [];
    const changed = v.flatMap((item, index) => (JSON.stringify(item) === JSON.stringify(base[index]) ? [] : [{ index, value: item }]));
    return { items: v.length, changed: changed.slice(0, 10), ...(changed.length > 10 ? { moreChanged: changed.length - 10 } : {}) };
}

/** Fill a native item's anchors: a slot that reads only the time takes the handle price,
 *  one that reads only the price takes the label time, a position's right edge defaults to
 *  30 candles after its entry. Anything else missing is a problem. */
export function nativeAnchors(
    tool: string,
    schema: AnchorSchema,
    points: ReadonlyArray<[number | null, number | null]>,
    fill: { labelTime: number; midPrice: number | null; barMs: number },
): { anchors: Array<{ time: number; price: number }>; problems: string[] } {
    const problems: string[] = [];
    const anchors: Array<{ time: number; price: number }> = [];
    points.forEach(([t, p], j) => {
        const slot = schema.slots[j];
        const role = slot?.role ?? `p${j}`;
        const axes = axesOf(slot?.free);
        let time = t;
        let price = p;
        if (time == null) {
            if (tool === 'position' && j > 0 && anchors[0]) time = anchors[0].time + 30 * fill.barMs;
            else if (axes === 'price') time = fill.labelTime;
        }
        if (price == null && axes === 'time') price = fill.midPrice;
        if (time == null) problems.push(`anchor ${j} (${role}) needs a time (it reads ${axes})`);
        if (price == null) problems.push(axes === 'time' ? 'the chart has no price yet to place a handle by; try again' : `anchor ${j} (${role}) needs a price (it reads ${axes})`);
        if (time != null && price != null) anchors.push({ time, price });
    });
    return { anchors, problems };
}

interface NativeAdd {
    tool: string;
    init: { anchors: Array<{ time: number; price: number }>; style: Record<string, unknown>; text?: Serialized['text']; props?: Record<string, unknown> };
    keys: string[];
}

/** Check a native item against its tool and build what `chart.drawings.add` takes: the
 *  anchors, and the look, text and props of the tool's factory drawing with the settings
 *  applied as its settings dialog applies them. */
function prepareNative(p: Placed, fill: { labelTime: number; midPrice: number | null; barMs: number }): NativeAdd | { tool: string; problems: string[] } {
    const tool = p.kind === 'position' ? 'position' : (p.tool ?? '');
    if (!getDrawingType(tool)) return { tool, problems: [`there is no "${tool}" tool on this chart; chart_drawing_tools lists the tools`] };
    let model: ToolModel;
    try {
        model = toolModel(tool);
    } catch (e) {
        return { tool, problems: [`cannot be created from code: ${e instanceof Error ? e.message : String(e)}`] };
    }
    const problems: string[] = [];
    const { min, max } = model.range;
    const n = p.points.length;
    if (n < min || n > max) {
        const roles = model.schema.slots.map((s) => s.role).join(', ');
        problems.push(`${min === max ? `takes exactly ${min}` : `takes ${min} to ${max}`} anchors (got ${n})${roles ? `: ${roles}` : ''}`);
    }
    const { anchors, problems: missing } = nativeAnchors(tool, model.schema, p.points, fill);
    problems.push(...missing);
    const { patch, props, problems: bad } = checkSettings(tool, model.specs, p.settings);
    problems.push(...bad);
    if (p.label && model.text === 'none') problems.push('takes no label (takesLabel: false); send it without label');
    if (problems.length) return { tool, problems };
    const d = createDrawing(tool, { paneId: 'price', anchors: anchors.map((a) => ({ ...a })) });
    if (!d) return { tool, problems: ['the tool could not be created'] };
    if (p.label) d.applySettings({ 'text.value': p.label });
    d.applySettings(patch);
    if (Object.keys(props).length) d.applyProps(props);
    if (JSON.stringify(d.anchors) !== JSON.stringify(anchors)) {
        return { tool, problems: [`settings ${Object.keys(p.settings ?? {}).join(', ')} would move the drawing's anchors: give the points as anchors instead`] };
    }
    const s = d.serialize();
    const init: NativeAdd['init'] = { anchors: s.anchors, style: { ...s.style } };
    if (s.text) init.text = s.text;
    if (s.props) init.props = s.props;
    return { tool, init, keys: Object.keys(p.settings ?? {}) };
}

/** One catalogue entry: what the assistant needs to create the tool. Throws for a tool that
 *  cannot be created from code (the reason goes in `notCreatable`). */
/** Settings whose defaults are Vela's placeholders, not facts about the user (PositionTool's
 *  DEFAULT_ACCOUNT_BALANCE and DEFAULT_RISK_PERCENT, and the size derived from them). */
const PLACEHOLDER_SETTINGS: Record<string, Record<string, string>> = {
    position: {
        accountBalance: "Optional. Vela's placeholder default (10000), not the user's balance: set only from the user's own values.",
        riskPercent: "Optional. Vela's placeholder default (1%), not the user's risk: set only from the user's own values.",
        quantity: 'Derived from accountBalance and riskPercent; with their placeholder defaults it is not the user\'s size: never quote it unless the user gave both.',
    },
};

/** Where each tool sits in the toolbar the user sees: its group button and its section in that
 *  group's menu, as Vela lays the toolbar out (English). */
export function toolbarPlaces(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const g of defaultToolbar().groups) {
        for (const s of g.sections ?? []) for (const t of s.tools) if (!out.has(t.type)) out.set(t.type, s.label === g.label ? [g.label] : [g.label, s.label]);
        for (const t of g.tools) if (!out.has(t.type)) out.set(t.type, [g.label]);
    }
    return out;
}

export function describeTool(type: string, shownLabel?: string, place?: string[]): Record<string, unknown> {
    const meta = getDrawingType(type);
    if (!meta) throw new Error('not registered');
    const m = toolModel(type);
    // A drawing made from code must keep the anchors it is given.
    const trial = trialAnchors(Math.max(1, m.range.min));
    const made = createDrawing(type, { paneId: 'price', anchors: trial.map((a) => ({ ...a })) });
    if (!made) throw new Error('the registry built nothing');
    const kept = made.serialize().anchors;
    if (JSON.stringify(kept.map((a) => [a.time, a.price])) !== JSON.stringify(trial.map((a) => [a.time, a.price]))) {
        throw new Error(`a drawing made from code does not keep its ${trial.length} anchors as given`);
    }
    const slots = m.schema.slots.map((s, i) => {
        const hint = made.stepHint(i);
        return { role: s.role, axes: axesOf(s.free), ...(hint ? { hint: english(hint) } : {}) };
    });
    const anchors: Record<string, unknown> = { min: m.range.min, max: m.range.max, slots };
    if (m.range.max > slots.length) anchors.more = 'time+price';
    const out: Record<string, unknown> = { type, label: meta.label };
    if (shownLabel && shownLabel !== meta.label) out.shownAs = shownLabel;
    out.group = meta.group;
    if (place?.length) out.toolbar = place;
    if (meta.placementHint) out.hint = meta.placementHint;
    out.anchors = anchors;
    // Whether the drawing shows a label/text: a label on a tool that takes none is refused.
    out.takesLabel = m.text !== 'none';
    if (type === 'position') {
        out.outcome =
            "The chart shades the plan against the candles after its entry time (Vela's progress): it is a drawing, not a trade, so never claim an entry filled, or that its stop or target was hit, from it.";
    }
    if (judgesRatios(type)) out.ratioCheck = RATIO_CHECK;
    if (COMPUTED_TOOLS.has(type)) out.computes = COMPUTES;
    out.text = m.text;
    out.settings = m.specs.map(({ via: _via, ...rest }) => {
        const note = PLACEHOLDER_SETTINGS[type]?.[rest.key];
        return note ? { ...rest, optional: true, placeholder: true, note } : rest;
    });
    if (m.variants.length) out.variants = m.variants;
    return out;
}

/** Every drawing tool registered on the page, as the chart's toolbar offers them. */
export function catalogue(chart: Vela): unknown {
    const shown = new Map(drawingTypes(chart.i18n).map((m) => [m.type, m.label]));
    const places = toolbarPlaces();
    const tools: unknown[] = [];
    const notCreatable: unknown[] = [];
    for (const meta of drawingTypes()) {
        try {
            tools.push(describeTool(meta.type, shown.get(meta.type), places.get(meta.type)));
        } catch (e) {
            notCreatable.push({ type: meta.type, label: meta.label, reason: e instanceof Error ? e.message : String(e) });
        }
    }
    return { supported: chart.drawings.supported, tools, notCreatable };
}
