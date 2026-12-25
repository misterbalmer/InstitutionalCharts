// Compiled indicators on Vela's public ScriptingEngine port. There is no script language and
// no interpreter: the "source" of an indicator is its id, `prepare` looks the compiled study
// up and `execute` runs its function over the chart's candles. Vela supplies everything else
// (legend, settings dialog, panes, saving, undo, higher-timeframe data, alert events).
import type {
    DrawingLabel,
    DrawingTable,
    EngineContextSnapshot,
    ExecutionHandlers,
    ExecutionRequest,
    ExecutionSession,
    IndicatorModel,
    InputSchema,
    InputValue,
    OHLCV,
    PreparedScript,
    ScriptingEngine,
    SeriesSpec,
} from '@vela/plugin';
import type { VelaTheme } from '@vela/core/options';
import type { BarRange } from '@vela/core/ports/MarketDataFeed';
import { SOURCES, sourceValues } from '@vela/core/native-indicators/classics/math';
import { DARK_CHART } from '@luxalgo/vela-ui/theme';
import { periodStart } from './time';

export const LANGUAGE = 'institutionalcharts';

/** Something an indicator noticed on a candle. Announced once, and only if it is new. */
export interface Signal {
    /** One of the study's `alerts`. */
    id: string;
    message: string;
    /** Open time of the candle on which it became known. */
    time: number;
    /** Decided by the candle's close: held back while that candle is still forming. */
    atClose?: boolean;
}

export interface AlertKind {
    id: string;
    /** Shown in the settings and the notification. No commas. */
    title: string;
}

export type StudyOutput = Partial<
    Pick<IndicatorModel, 'series' | 'fills' | 'backgrounds' | 'priceLines' | 'lines' | 'boxes' | 'labels' | 'polylines' | 'linefills' | 'tables' | 'barColors'>
> & {
    signals?: Signal[];
    /** The colour the study painted the whole chart in: text over it follows this instead of the theme. */
    surface?: string;
};

export interface StudyContext {
    /** Candles, oldest first; the last one may still be forming. With `history()` they start
     *  before the chart's own. Series, fill colours and gradients are index-aligned to them. */
    bars: readonly OHLCV[];
    inputs: Record<string, InputValue>;
    symbol: string;
    timeframe: string;
    /** Candles of a timeframe named by `timeframes()`, as the exchange publishes them. */
    series(timeframe: string): readonly OHLCV[];
    /** Values of a `type: 'source'` setting, aligned to `bars`. */
    source(name: string): readonly number[];
    /** The chart's theme, for what needs its surface colour (tables). A change runs the study again. */
    theme: VelaTheme;
    /** A stable id for a series or drawing of this instance. */
    id(name: string): string;
}

export interface Study {
    id: string;
    /** Shown to the user and used to save the indicator with the chart: never rename. */
    title: string;
    shortTitle?: string;
    overlay: boolean;
    inputs: InputSchema[];
    /** What it can notify about. The user picks from these in the settings; none by default. */
    alerts?: AlertKind[];
    /** Other timeframes the study reads: since the chart's first candle, or the latest `count`. */
    timeframes?(inputs: Record<string, InputValue>, chartTimeframe: string): Array<string | { timeframe: string; count: number }>;
    /** How many candles of the chart's timeframe it needs, when that can be more than the chart shows. */
    history?(inputs: Record<string, InputValue>, chartTimeframe: string): number;
    /** Do these candles already hold all the study needs? Then nothing is fetched. Otherwise the
     *  older candles come first, and the other timeframes only if it is still not so with them. */
    covered?(inputs: Record<string, InputValue>, chartTimeframe: string, bars: readonly OHLCV[]): boolean;
    compute(ctx: StudyContext): StudyOutput;
}

/** What `getContext` hands to the app beside the plots. */
export interface StudyNotes {
    /** Text over the chart; the app places it so that it does not overlap. */
    notes: DrawingLabel[];
    /** Signals Vela draws itself: the text keeps clear of them. */
    marks: DrawingLabel[];
    /** Dashboards; those with the same position are stacked. */
    tables: DrawingTable[];
    surface?: string;
}

/** The most candles one study can ask for. */
export const MAX_HISTORY = 20_000;
const RETRY_MS = 5_000;
const DROPPED_MS = 250;
/** A run below this is made on every tick, as long as all indicators together stay cheap. */
const CHEAP_MS = 8;
/** All indicators together take at most a quarter of the time. */
const SHARE = 4;
/** Drawings of one kind an indicator can have on the chart; the newest stay. */
const MAX_DRAWINGS = 2_000;
const ALERTS_KEY = 'alerts';

const studies = new Map<string, Study>();

export function registerStudy(study: Study): void {
    studies.set(study.id, study);
}

/** The workspace's `indicators` option: every study, listed but not added. */
export function studyManifest(): Array<{ name: string; script: string; language: string; enabled: boolean }> {
    return [...studies.values()].map((s) => ({ name: s.title, script: s.id, language: LANGUAGE, enabled: false }));
}

/** Vela's default until the chart announces another. */
let theme: VelaTheme = DARK_CHART;
const engines = new Set<StudyEngine>();

/** Call on the chart's `theme:changed`. */
export function setStudyTheme(next: VelaTheme): void {
    if (next === theme) return;
    theme = next;
    for (const e of engines) for (const s of [...e.sessions]) s.themeChanged();
}

const noteListeners = new Set<() => void>();

/** Called when an indicator's text over the chart may have changed; pull it with `handle.context()`. */
export function onNotesChanged(cb: () => void): () => void {
    noteListeners.add(cb);
    return () => noteListeners.delete(cb);
}

export interface MissedSignal {
    indicator: string;
    title: string;
    message: string;
    time: number;
    symbol: string;
    timeframe: string;
}

/** Signals since the app last ran, on the charts it had open (`symbol|timeframe`). */
let missed: { since: number; charts: ReadonlySet<string>; report: (found: MissedSignal[]) => void } | null = null;

/** Until `stopAnnouncingMissed`, the first run of an indicator on one of `charts` reports the
 *  signals of candles that closed after `since`: together, apart from the live alerts. */
export function announceMissedSince(since: number, charts: Iterable<string>, report: (found: MissedSignal[]) => void): void {
    missed = { since, charts: new Set(charts), report };
}

export function stopAnnouncingMissed(): void {
    missed = null;
}

class Dropped extends Error {}

/** Fetches under way beside the charts' own: for which chart, and of which timeframe. */
const underWay = new Set<{ symbol: string; chart: string; timeframe: string }>();

/** What the indicators of a chart are waiting for, as timeframes of its symbol. */
export function awaitedTimeframes(symbol: string, chart: string): string[] {
    return [...underWay].filter((f) => f.symbol === symbol && f.chart === chart).map((f) => f.timeframe);
}

/** Failed fetches per symbol. Vela hands a failed fetch over as "no candles", which an
 *  indicator would take for the start of the history. */
const failures = new Map<string, { count: number; dropped: boolean }>();

/** The data provider reports every failed fetch here. */
export function reportFetchFailure(symbol: string, dropped = false): void {
    failures.set(symbol, { count: (failures.get(symbol)?.count ?? 0) + 1, dropped });
}

async function fetchCandles(req: ExecutionRequest, timeframe: string, range: BarRange): Promise<OHLCV[]> {
    const { symbol = '', timeframe: chart = '' } = req.market;
    const before = failures.get(symbol);
    const mine = { symbol, chart, timeframe };
    underWay.add(mine);
    try {
        const bars = (await req.fetchSeries?.(symbol, timeframe, range)) ?? [];
        const now = failures.get(symbol);
        if (now !== before) throw now!.dropped ? new Dropped() : new Error('The exchange did not deliver all candles this indicator needs; trying again');
        return bars;
    } finally {
        underWay.delete(mine);
    }
}

/** Candles before a chart's first one, shared by its indicators. They ask for different amounts:
 *  each request adds what is still missing, one after the other, and what has arrived stays. */
interface Older {
    bars: OHLCV[];
    /** The exchange has no older ones. */
    exhausted: boolean;
    queue: Promise<void>;
}
const older = new Map<string, Older>();
/** At most this many at once, so that a failure costs little. */
const OLDER_STEP = 5_000;

async function olderBars(req: ExecutionRequest, before: number, need: number): Promise<OHLCV[]> {
    const { symbol, timeframe } = req.market;
    const key = `${symbol}|${timeframe}|${before}`;
    const entry = older.get(key) ?? { bars: [], exhausted: false, queue: Promise.resolve() };
    older.delete(key); // the latest used last
    older.set(key, entry);
    if (older.size > 8) older.delete([...older.keys()][0]!);
    const mine = entry.queue.then(async () => {
        while (!entry.exhausted && entry.bars.length < need) {
            const to = (entry.bars[0]?.time ?? before) - 1;
            const limit = Math.min(OLDER_STEP, need - entry.bars.length);
            const found = (await fetchCandles(req, timeframe, { to, limit })).filter((b) => b.time <= to);
            entry.bars = [...found, ...entry.bars];
            entry.exhausted = found.length < limit;
        }
    });
    entry.queue = mine.catch(() => {});
    await mine;
    return entry.bars.slice(-need); // never more: a result must not depend on the neighbours
}

interface Token {
    study: Study;
    instanceId: string;
    inputs: InputSchema[];
}

export class StudyEngine implements ScriptingEngine {
    readonly language = LANGUAGE;
    readonly capabilities = { streaming: false, visibleRange: false, inputs: true };
    readonly sessions = new Set<StudySession>();

    constructor() {
        engines.add(this);
    }

    async prepare(source: string, instanceId: string): Promise<PreparedScript> {
        const study = studies.get(source.trim());
        if (!study) throw new Error(`Unknown indicator "${source.trim()}"`);
        const inputs = this.settings(study);
        const token: Token = { study, instanceId, inputs };
        return {
            language: LANGUAGE,
            inputs,
            meta: { title: study.title, overlay: study.overlay, ...(study.shortTitle ? { shorttitle: study.shortTitle } : {}) },
            reactsToViewport: false,
            token,
        };
    }

    execute(req: ExecutionRequest, handlers: ExecutionHandlers): ExecutionSession {
        return new StudySession(this, req, handlers);
    }

    /** The study's settings, with the plots already on the chart as further sources and the
     *  choice of notifications. */
    private settings(study: Study): InputSchema[] {
        const plots = [...new Set([...this.sessions].flatMap((s) => s.plotNames()))];
        const inputs = study.inputs.map((i): InputSchema => (i.type === 'source' ? { ...i, type: 'string', options: [...SOURCES, ...plots] } : i));
        if (study.alerts?.length) {
            inputs.push({
                key: ALERTS_KEY,
                title: 'Notify me about',
                type: 'string',
                defval: '',
                options: study.alerts.map((a) => a.title),
                multiple: { separator: ', ' },
                group: 'Notifications',
            });
        }
        return inputs;
    }

    /** A plot of another indicator on this chart, by candle time. */
    plot(name: string, asking: StudySession): Map<number, number> | null {
        for (const s of this.sessions) if (s !== asking && s.plotNames().includes(name)) return s.plotValues(name);
        return null;
    }

    /** Run the indicators that read a plot of `from`. Two that read each other stop there. */
    plotsChanged(from: StudySession, visited: StudySession[]): void {
        const names = from.plotNames();
        for (const s of [...this.sessions]) if (!visited.includes(s) && s.reads(names)) s.sourceChanged([...visited, s]);
    }
}

class StudySession implements ExecutionSession {
    private readonly study: Study;
    private readonly instanceId: string;
    private readonly schema: InputSchema[];
    private inputs: Record<string, InputValue>;
    private stopped = false;
    private waiting: boolean;
    /** Bumped by every fetch round; an answer from an older round is dropped. */
    private round = 0;
    private other = new Map<string, OHLCV[]>();
    /** Candles before the chart's first one. */
    private before: OHLCV[] = [];
    /** The chart's first candle when they were fetched: they join up with it. */
    private beforeFirst = -1;
    /** The chart candles the current fetch round was started for: the newest, and the oldest. */
    private fetchedAt = -1;
    private fetchedFrom = -1;
    private fetching = false;
    private retryAt = 0;
    /** The error on show; the same one is not reported again on every tick. */
    private failure = '';
    private announced = new Set<string>();
    /** Signals of candles before this one are history. Unset until the first run. */
    private liveFrom: number | null = null;
    /** A slow study runs on a share of the ticks: see `tick`. */
    private notBefore = 0;
    /** Of the last run, in ms. */
    cost = 0;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private series: SeriesSpec[] = [];
    private text: StudyNotes = { notes: [], marks: [], tables: [] };
    private barIndex = -1;

    constructor(
        private readonly engine: StudyEngine,
        private readonly req: ExecutionRequest,
        private readonly handlers: ExecutionHandlers,
    ) {
        const token = req.prepared.token as Token;
        this.study = token.study;
        this.instanceId = token.instanceId;
        this.schema = token.inputs;
        this.inputs = { ...Object.fromEntries(this.schema.map((i) => [i.key, i.defval])), ...req.inputs };
        this.waiting = req.historyState === 'backfill';
        engine.sessions.add(this);
        if (!this.waiting) this.refresh();
    }

    themeChanged(): void {
        if (!this.waiting) this.refresh();
    }

    sourceChanged(visited: StudySession[]): void {
        if (!this.waiting && !this.fetching) this.run(visited);
    }

    stop(): void {
        this.engine.sessions.delete(this);
        this.stopped = true;
        this.round++;
        if (this.timer) clearTimeout(this.timer);
        for (const cb of noteListeners) cb();
    }

    update(inputs: Record<string, InputValue>): void {
        this.inputs = { ...this.inputs, ...inputs };
        this.liveFrom = null; // other settings: what they find in the past is not news
        this.fetchedAt = this.fetchedFrom = -1;
        this.retryAt = 0;
        this.failure = '';
        if (!this.waiting) this.refresh();
    }

    setVisibleRange(): void {}

    notifyBars(reason?: 'backfill' | 'complete'): void {
        if (reason === 'backfill') return;
        if (reason === 'complete') {
            this.waiting = false;
            this.liveFrom = null;
            this.fetchedAt = this.fetchedFrom = -1;
            this.refresh();
        } else if (!this.waiting) this.tick();
    }

    async getContext(): Promise<EngineContextSnapshot | null> {
        if (this.barIndex < 0) return null;
        return {
            language: LANGUAGE,
            phase: this.stopped ? 'idle' : 'streaming',
            barIndex: this.barIndex,
            meta: { title: this.study.title, overlay: this.study.overlay },
            plots: Object.fromEntries(this.series.flatMap((s) => ('points' in s ? [[s.title, s.points.map((p) => ({ time: p.time, value: p.value }))]] : []))),
            variables: { ...this.text },
            warnings: [],
        };
    }

    plotNames(): string[] {
        return this.series.flatMap((s) => ('points' in s && s.title && s.visible !== false ? [`${this.study.title}: ${s.title}`] : []));
    }

    plotValues(name: string): Map<number, number> {
        const s = this.series.find((x) => `${this.study.title}: ${x.title}` === name);
        return new Map(s && 'points' in s ? s.points.map((p) => [p.time, p.value ?? NaN]) : []);
    }

    reads(plots: string[]): boolean {
        return this.study.inputs.some((i) => i.type === 'source' && plots.includes(String(this.inputs[i.key])));
    }

    private bars(): readonly OHLCV[] {
        return this.req.getBars?.() ?? this.req.bars;
    }

    /** A live price. None takes more than a tenth of the time, and all together no more than a
     *  quarter; the newest price always gets its run. */
    private tick(): void {
        const wait = this.notBefore - performance.now();
        if (wait <= 0) return this.refresh();
        this.timer ??= setTimeout(() => {
            this.timer = null;
            this.refresh();
        }, wait);
    }

    /** Run now; fetch what the study needs beside the chart's candles first. */
    private refresh(): void {
        const bars = this.bars();
        const last = bars.at(-1);
        if (!last || this.stopped) return;
        const first = bars[0]!.time;
        const market = this.req.market;
        let wanted: Array<{ timeframe: string; count?: number }>;
        let need: number;
        const covered = (before: readonly OHLCV[]): boolean => this.study.covered?.(this.inputs, market.timeframe, [...before, ...bars]) === true;
        try {
            if (this.study.covered && covered(first <= this.beforeFirst ? this.before.filter((b) => b.time < first) : [])) {
                this.round++; // what is still on its way is not needed any more
                this.fetching = false;
                this.fetchedAt = this.fetchedFrom = -1;
                return this.run();
            }
            wanted = (this.study.timeframes?.(this.inputs, market.timeframe) ?? []).map((t) => (typeof t === 'string' ? { timeframe: t } : t));
            need = Math.min(this.study.history?.(this.inputs, market.timeframe) ?? 0, MAX_HISTORY) - bars.length;
        } catch (e) {
            return this.fail(e);
        }
        const stale = wanted.length > 0 && this.fetchedAt !== last.time;
        const short = need > 0 && this.fetchedFrom !== first;
        if (!stale && !short) {
            if (this.fetching) return; // a run without them would take old signals for new ones
            for (const { timeframe } of wanted) this.extendForming(timeframe, last);
            return this.run();
        }
        if (Date.now() < this.retryAt) return;
        const round = ++this.round;
        this.fetchedAt = last.time;
        this.fetchedFrom = first;
        this.fetching = true;
        const fetchOthers = () =>
            Promise.all(
                wanted.map(async ({ timeframe, count }) => {
                    const range = count ? { limit: count } : { from: first };
                    return [timeframe, await fetchCandles(this.req, timeframe, range)] as const;
                }),
            );
        const older = need > 0 ? olderBars(this.req, first, need) : Promise.resolve<OHLCV[]>([]);
        const others = this.study.covered ? older.then((before) => (covered(before) ? [] : fetchOthers())) : fetchOthers();
        void Promise.all([older, others]).then(
            ([before, all]) => {
                if (this.stopped || round !== this.round) return;
                this.fetching = false;
                this.before = before;
                this.beforeFirst = first;
                this.other = new Map(all.map(([tf, b]) => [tf, b.slice()]));
                this.run();
            },
            (e: unknown) => {
                if (this.stopped || round !== this.round) return;
                this.fetching = false;
                this.fetchedAt = this.fetchedFrom = -1;
                const pause = e instanceof Dropped ? DROPPED_MS : RETRY_MS;
                this.retryAt = Date.now() + pause;
                if (this.timer) clearTimeout(this.timer);
                this.timer = setTimeout(() => {
                    this.timer = null;
                    this.retryAt = 0;
                    this.refresh();
                }, pause);
                if (!(e instanceof Dropped)) this.fail(e);
            },
        );
    }

    /** Between fetches the higher timeframe's forming candle follows the chart's live candle. */
    private extendForming(tf: string, live: OHLCV): void {
        const list = this.other.get(tf);
        const forming = list?.at(-1);
        if (!list || !forming || live.time < forming.time) return;
        const start = periodStart(live.time, tf);
        if (start > periodStart(forming.time, tf)) {
            // The exchange had not listed the new period yet: it begins with this candle.
            if (live.time === start) list.push({ ...live });
            return;
        }
        list[list.length - 1] = { ...forming, high: Math.max(forming.high, live.high), low: Math.min(forming.low, live.low), close: live.close };
    }

    private source(name: string, bars: readonly OHLCV[]): readonly number[] {
        if ((SOURCES as readonly string[]).includes(name)) return sourceValues(bars, name);
        const plot = this.engine.plot(name, this);
        if (!plot) throw new Error(`The source "${name}" is not on the chart. Add that indicator, or pick another source.`);
        return bars.map((b) => plot.get(b.time) ?? NaN);
    }

    private run(visited: StudySession[] = [this]): void {
        const chart = this.bars();
        const last = chart.at(-1);
        if (this.stopped || !last) return;
        const first = chart[0]!.time;
        const before = this.before.length && this.before.at(-1)!.time >= first ? this.before.filter((b) => b.time < first) : this.before;
        const bars = before.length ? [...before, ...chart] : chart;
        const started = performance.now();
        let out: StudyOutput;
        try {
            out = this.study.compute({
                bars,
                inputs: this.inputs,
                symbol: this.req.market.symbol,
                timeframe: this.req.market.timeframe,
                series: (tf) => this.other.get(tf) ?? [],
                source: (name) => this.source(name, bars),
                theme,
                id: (name) => `${this.instanceId}:${name}`,
            });
        } catch (e) {
            this.fail(e);
            return;
        }
        this.failure = '';
        const { signals = [], surface, ...visuals } = onChart(out, before.length, first);
        const tables = this.study.overlay ? (visuals.tables ?? []) : [];
        const labels = visuals.labels ?? [];
        const isNote = (l: DrawingLabel): boolean => this.study.overlay && l.noFill === true && (l.yloc === 'price' || l.yloc === 'top') && !!l.text;
        this.text = { notes: labels.filter(isNote), marks: labels.filter((l) => !isNote(l) && l.yloc !== 'top' && l.yloc !== 'bottom'), tables, ...(surface ? { surface } : {}) };
        this.series = visuals.series ?? [];
        this.barIndex = chart.length - 1;
        this.handlers.onModel({
            series: [],
            fills: [],
            backgrounds: [],
            priceLines: [],
            ...visuals,
            labels: labels.filter((l) => !isNote(l)),
            ...(tables.length ? { tables: [] } : {}),
            id: this.instanceId,
            title: this.study.title,
            ...(this.study.shortTitle ? { shorttitle: this.study.shortTitle } : {}),
            overlay: this.study.overlay,
            paneHint: this.study.overlay ? 'price' : 'new',
            anchorTime: first,
            inputs: this.schema,
            inputValues: this.inputs,
        });
        for (const cb of noteListeners) cb();
        const cost = performance.now() - started;
        this.cost = cost;
        const all = [...engines].reduce((sum, e) => [...e.sessions].reduce((s, x) => s + x.cost, sum), 0);
        const pause = Math.max(cost < CHEAP_MS ? 0 : cost * 10, all < CHEAP_MS ? 0 : all * SHARE);
        this.notBefore = pause && performance.now() + Math.min(pause, 2_000);
        this.announce(signals, last.time, chart.length - 1, chart.length > 1 ? last.time - chart.at(-2)!.time : 0);
        this.engine.plotsChanged(this, visited);
    }

    private fail(e: unknown): void {
        const error = e instanceof Error ? e : new Error(String(e));
        if (error.message === this.failure) return;
        this.failure = error.message;
        this.handlers.onError?.(error);
    }

    /** A signal is announced once. The first run (and a run with new settings) only records
     *  what is already there; signals of candles missed meanwhile still come through. */
    private announce(signals: Signal[], lastTime: number, barIndex: number, barMs: number): void {
        const chosen = String(this.inputs[ALERTS_KEY] ?? '').split(', ');
        const titleOf = (s: Signal): string | undefined => this.study.alerts?.find((a) => a.id === s.id && chosen.includes(a.title))?.title;
        const known = signals.filter((s) => !(s.atClose && s.time >= lastTime));
        const first = this.liveFrom === null;
        if (first) {
            this.announced.clear();
            this.liveFrom = lastTime;
            const { symbol, timeframe } = this.req.market;
            if (missed?.charts.has(`${symbol}|${timeframe}`)) {
                const { since } = missed;
                const found = known.flatMap((s) => {
                    const title = s.time + barMs > since ? titleOf(s) : undefined;
                    return title ? [{ indicator: this.study.title, title, message: s.message, time: s.time, symbol, timeframe }] : [];
                });
                if (found.length) missed.report(found);
            }
        }
        for (const s of known) {
            if (s.time < this.liveFrom!) continue;
            const key = `${s.id}@${s.time}`;
            if (this.announced.has(key)) continue;
            this.announced.add(key);
            const title = first ? undefined : titleOf(s);
            if (title) this.handlers.onAlert?.({ id: s.id, title, message: s.message, time: s.time, barIndex });
        }
        // Keep the record small on a chart left open for weeks.
        if (this.announced.size > 2_000) {
            this.announced = new Set([...this.announced].slice(-1_000));
            this.liveFrom = Math.min(lastTime, Number([...this.announced][0]!.split('@').at(-1)));
        }
    }
}

/** What a run over older candles leaves for the chart: series from its first candle on, and
 *  the drawings that reach into it. */
function onChart(out: StudyOutput, skip: number, first: number): StudyOutput {
    const newest = <T>(list: T[]): T[] => (list.length > MAX_DRAWINGS ? list.slice(-MAX_DRAWINGS) : list);
    const cut = <T>(list: T[] | undefined): T[] | undefined => (list && skip ? list.slice(skip) : list);
    const reaches = (extend: string, ...x: number[]): boolean => extend === 'right' || extend === 'both' || Math.max(...x) >= first;
    const result: StudyOutput = { ...out };
    if (out.series && skip)
        result.series = out.series.map((s) =>
            'points' in s ? { ...s, points: s.points.slice(skip) } : 'bars' in s ? { ...s, bars: s.bars.slice(skip), ...(s.barColors ? { barColors: s.barColors.slice(skip) } : {}) } : s,
        );
    if (out.fills && skip) result.fills = out.fills.map((f) => ({ ...f, ...(f.colors ? { colors: cut(f.colors)! } : {}), ...(f.gradient ? { gradient: cut(f.gradient)! } : {}) }));
    if (out.backgrounds) result.backgrounds = newest(out.backgrounds.filter((b) => b.to > first).map((b) => (b.from > first ? b : { ...b, from: out.surface ? 0 : first })));
    if (out.barColors) result.barColors = out.barColors.filter((b) => b.time >= first);
    if (out.lines) result.lines = newest(out.lines.filter((l) => reaches(l.extend, l.x1, l.x2)));
    if (out.boxes) result.boxes = newest(out.boxes.filter((b) => reaches(b.extend, b.left, b.right)));
    if (out.labels) result.labels = newest(out.labels.filter((l) => l.x >= first));
    if (out.polylines) result.polylines = newest(out.polylines.filter((p) => p.points.some((q) => q.x >= first)));
    if (out.linefills) result.linefills = newest(out.linefills.filter((f) => reaches(f.line1.extend, f.line1.x1, f.line1.x2, f.line2.x1, f.line2.x2)));
    return result;
}
