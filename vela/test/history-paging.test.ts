// On-demand scroll-back paging (InstitutionalCharts fork): the chart loads older history ONE page at a
// time as the view nears its oldest bar, keeps the view where it is, never interrupts live
// updates, never asks past the source's proven end, and reports and retries failures without
// ever reading them as "no more history".
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Vela } from '../src/index';
import type { IChartRenderer, RendererCapabilities, IndicatorRenderHandle, VisibleRange } from '../src/core/ports/IChartRenderer';
import type { MarketDataFeed, BarRange, HistoryPage, HistoryPageRequest } from '../src/core/ports/MarketDataFeed';
import type { MarketConfig, VelaTheme } from '../src/core/options';
import type { OHLCV } from '../src/core/model/ohlcv';
import type { Pane } from '../src/core/model/scene';
import type { IndicatorModel } from '../src/core/model/indicator';
import type { Unsubscribe } from '../src/core/util/types';

const T0 = 1_700_000_000_000;
const MIN = 60_000;

function universe(total: number): OHLCV[] {
    return Array.from({ length: total }, (_, i) => ({ time: T0 + i * MIN, open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i, volume: 1 }));
}

class ViewRenderer implements IChartRenderer {
    readonly capabilities: RendererCapabilities = {
        panes: true, paneManagement: false, fills: 'primitive', bgcolor: 'primitive', hline: 'native',
        markers: true, barcolor: 'approximated', perPointColor: true, drawings: true, userDrawings: false, tables: true, inputsUI: true,
    };
    readonly name = 'view';
    readonly features: readonly string[] = [];
    bars: OHLCV[] = [];
    setBarsCalls: Array<{ n: number; preserveView: boolean }> = [];
    range: VisibleRange | null = null;
    private viewportCb: ((r: VisibleRange) => void) | null = null;
    applyFeature(): void {}
    readFeature(): unknown { return undefined; }
    mount(_c: HTMLElement, _t: VelaTheme): void {}
    setTheme(): void {}
    resize(): void {}
    destroy(): void {}
    setBars(bars: OHLCV[], opts?: { preserveView?: boolean }): void {
        this.bars = [...bars];
        this.setBarsCalls.push({ n: bars.length, preserveView: !!opts?.preserveView });
        // A fresh series is re-framed on its newest bars, as the native renderer does.
        if (!opts?.preserveView && bars.length > 0) {
            const last = bars[bars.length - 1]!.time;
            this.range = { from: last - 100 * MIN, to: last };
        }
    }
    updateBar(bar: OHLCV): void {
        const last = this.bars[this.bars.length - 1];
        if (last && last.time === bar.time) this.bars[this.bars.length - 1] = bar;
        else this.bars.push(bar);
    }
    nativeData = new Map<string, unknown>();
    setNativeData(id: string, data: unknown): void { this.nativeData.set(id, data); }
    ensurePane(_p: Pane): void {}
    removePane(_id: string): void {}
    mountIndicator(model: IndicatorModel): IndicatorRenderHandle { return { id: model.id }; }
    updateIndicator(): void {}
    removeIndicator(): void {}
    setIndicatorInputs(): void {}
    setIndicatorVisible(): void {}
    setIndicatorStatus(): void {}
    onInputChange(): Unsubscribe { return () => {}; }
    onRemoveIndicator(): Unsubscribe { return () => {}; }
    onCrosshairMove(): Unsubscribe { return () => {}; }
    onClick(): Unsubscribe { return () => {}; }
    getVisibleRange(): VisibleRange | null { return this.range; }
    setVisibleRange(r: VisibleRange): void { this.range = r; }
    onViewportChange(cb: (r: VisibleRange) => void): Unsubscribe { this.viewportCb = cb; return () => (this.viewportCb = null); }
    /** The user pans/zooms: show `[from, to]`. */
    view(from: number, to: number): void {
        this.range = { from, to };
        this.viewportCb?.(this.range);
    }
    /** Show the oldest `n` bars at the left edge. */
    viewOldest(n: number): void {
        const first = this.bars[0]!.time;
        this.view(first, first + n * MIN);
    }
}

class PagedFeed implements MarketDataFeed {
    all: OHLCV[];
    pageCalls: HistoryPageRequest[] = [];
    inflight = 0;
    maxInflight = 0;
    failNext = 0;
    subscribes = 0;
    unsubscribes = 0;
    onBar: ((bar: OHLCV) => void) | null = null;
    /** Hold page answers until released (to interleave live ticks / switches). */
    hold = false;
    private held: Array<() => void> = [];

    constructor(total: number) {
        this.all = universe(total);
    }
    load(cfg: MarketConfig): Promise<OHLCV[]> {
        return Promise.resolve(this.all.slice(-(cfg.bars ?? 500)));
    }
    loadRange(_cfg: MarketConfig, range: BarRange): Promise<OHLCV[]> {
        let out = this.all.filter((b) => (range.from == null || b.time >= range.from) && (range.to == null || b.time <= range.to));
        if (range.limit != null && out.length > range.limit) out = out.slice(-range.limit);
        return Promise.resolve(out);
    }
    async loadPage(_cfg: MarketConfig, page: HistoryPageRequest): Promise<HistoryPage> {
        this.pageCalls.push(page);
        this.inflight += 1;
        this.maxInflight = Math.max(this.maxInflight, this.inflight);
        try {
            if (this.hold) await new Promise<void>((r) => this.held.push(r));
            if (this.failNext > 0) {
                this.failNext -= 1;
                throw new Error('HTTP 503');
            }
            const older = this.all.filter((b) => b.time < page.before);
            const bars = older.slice(-page.limit);
            return { bars, exhausted: older.length <= page.limit };
        } finally {
            this.inflight -= 1;
        }
    }
    release(): void {
        this.hold = false;
        for (const r of this.held.splice(0)) r();
    }
    subscribe(_cfg: MarketConfig, onBar: (bar: OHLCV) => void): Unsubscribe {
        this.subscribes += 1;
        this.onBar = onBar;
        return () => {
            this.unsubscribes += 1;
            this.onBar = null;
        };
    }
}

const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0));
};

function assertSeries(bars: readonly OHLCV[]): void {
    for (let i = 1; i < bars.length; i += 1) {
        expect(bars[i]!.time - bars[i - 1]!.time).toBe(MIN); // ascending, contiguous, no duplicates
    }
}

async function boot(total: number): Promise<{ chart: Vela; renderer: ViewRenderer; feed: PagedFeed; events: Array<{ type: string; e: unknown }> }> {
    const renderer = new ViewRenderer();
    const feed = new PagedFeed(total);
    const chart = new Vela({} as unknown as HTMLElement, { symbol: 'X', timeframe: '1', bars: 500, live: true }, { renderer, engines: [], dataFeed: feed });
    const events: Array<{ type: string; e: unknown }> = [];
    chart.on('history:page', (e) => events.push({ type: 'page', e }));
    chart.on('history:pageError', (e) => events.push({ type: 'error', e }));
    await chart.ready();
    // The newest 100 bars on screen.
    const last = renderer.bars[renderer.bars.length - 1]!.time;
    renderer.view(last - 100 * MIN, last);
    await flush();
    return { chart, renderer, feed, events };
}

afterEach(() => {
    vi.useRealTimers();
});

describe('history paging', () => {
    it('does not fetch while the view is far from the oldest bar', async () => {
        const { feed, renderer } = await boot(10_000);
        expect(renderer.bars.length).toBe(500);
        expect(feed.pageCalls.length).toBe(0);
    });

    it('loads one older page near the edge, prepends it in place, and keeps the series contiguous', async () => {
        const { feed, renderer, events } = await boot(10_000);
        const oldest = renderer.bars[0]!.time;
        renderer.viewOldest(100);
        await flush();
        expect(feed.pageCalls[0]).toEqual({ before: oldest, limit: 500 });
        expect(renderer.bars.length).toBeGreaterThan(500);
        expect(renderer.setBarsCalls[renderer.setBarsCalls.length - 1]!.preserveView).toBe(true);
        assertSeries(renderer.bars);
        expect(events[0]).toMatchObject({ type: 'page', e: { added: 500, exhausted: false } });
        // The view did not move, so the newly-loaded bars cover it: no further request.
        const calls = feed.pageCalls.length;
        renderer.view(renderer.range!.from, renderer.range!.to);
        await flush();
        expect(feed.pageCalls.length).toBe(calls);
    });

    it('fills a zoomed-out view page by page, one request at a time, until covered', async () => {
        const { feed, renderer } = await boot(10_000);
        const last = renderer.bars[renderer.bars.length - 1]!.time;
        renderer.view(last - 3_000 * MIN, last); // 3000 bars wide, only 500 loaded
        await flush();
        await flush();
        expect(feed.maxInflight).toBe(1);
        expect(renderer.bars[0]!.time).toBeLessThanOrEqual(last - 3_000 * MIN - 1_500 * MIN);
        assertSeries(renderer.bars);
    });

    it('stops at the source genesis and never asks again', async () => {
        const { feed, renderer, events } = await boot(1_200);
        renderer.viewOldest(400);
        await flush();
        await flush();
        expect(renderer.bars.length).toBe(1_200);
        expect(renderer.bars[0]!.time).toBe(T0);
        assertSeries(renderer.bars);
        expect(events.some((x) => x.type === 'page' && (x.e as { exhausted: boolean }).exhausted)).toBe(true);
        const calls = feed.pageCalls.length;
        for (let i = 0; i < 5; i += 1) renderer.viewOldest(400);
        await flush();
        expect(feed.pageCalls.length).toBe(calls);
    });

    it('never interrupts live updates, and keeps ticks that land while a page is in flight', async () => {
        const { feed, renderer } = await boot(10_000);
        const subs = feed.subscribes;
        feed.hold = true;
        renderer.viewOldest(100);
        await flush();
        expect(feed.pageCalls.length).toBe(1);
        // A new candle opens while the page is in flight.
        const tip = renderer.bars[renderer.bars.length - 1]!;
        const live = { ...tip, time: tip.time + MIN, close: 42 };
        feed.onBar!(live);
        feed.release();
        await flush();
        expect(renderer.bars[renderer.bars.length - 1]).toEqual(live);
        assertSeries(renderer.bars);
        expect(feed.subscribes).toBe(subs);
        expect(feed.unsubscribes).toBe(0);
    });

    it('reports a failed page, retries with backoff, and never reads the failure as the end', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        const renderer = new ViewRenderer();
        const feed = new PagedFeed(10_000);
        const chart = new Vela({} as unknown as HTMLElement, { symbol: 'X', timeframe: '1', bars: 500, live: true }, { renderer, engines: [], dataFeed: feed });
        const errors: Array<{ attempt: number; retryInMs: number | null }> = [];
        chart.on('history:pageError', (e) => errors.push(e));
        const ready = chart.ready();
        await vi.runAllTimersAsync();
        await ready;
        feed.failNext = 2;
        renderer.viewOldest(100);
        await vi.advanceTimersByTimeAsync(0);
        expect(errors).toEqual([{ attempt: 1, retryInMs: 1_000, message: 'HTTP 503' }].map(({ attempt, retryInMs }) => expect.objectContaining({ attempt, retryInMs })));
        expect(renderer.bars.length).toBe(500);
        // Panning during the backoff does not hammer the source.
        renderer.viewOldest(90);
        renderer.viewOldest(80);
        await vi.advanceTimersByTimeAsync(500);
        expect(feed.pageCalls.length).toBe(1);
        await vi.advanceTimersByTimeAsync(600); // first retry (1 s) fails again
        expect(errors.length).toBe(2);
        expect(errors[1]!.retryInMs).toBe(2_000);
        await vi.advanceTimersByTimeAsync(2_100); // second retry succeeds
        expect(renderer.bars.length).toBeGreaterThan(500);
        assertSeries(renderer.bars);
        expect(chart.pagingStatus()).toMatchObject({ exhausted: false, failures: 0 });
    });

    it('hands automatic retries back to the user once they are spent', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        const renderer = new ViewRenderer();
        const feed = new PagedFeed(10_000);
        const chart = new Vela({} as unknown as HTMLElement, { symbol: 'X', timeframe: '1', bars: 500, live: true }, { renderer, engines: [], dataFeed: feed });
        const errors: Array<{ retryInMs: number | null }> = [];
        chart.on('history:pageError', (e) => errors.push(e));
        const ready = chart.ready();
        await vi.runAllTimersAsync();
        await ready;
        feed.failNext = 100;
        renderer.viewOldest(100);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(feed.pageCalls.length).toBe(6); // the first try + 5 automatic retries
        expect(errors[errors.length - 1]!.retryInMs).toBeNull();
        await vi.advanceTimersByTimeAsync(600_000);
        expect(feed.pageCalls.length).toBe(6); // nothing more without the user
        renderer.viewOldest(100);
        await vi.advanceTimersByTimeAsync(0);
        expect(feed.pageCalls.length).toBe(7);
    });

    it('drops a page that lands after a market switch', async () => {
        const { chart, feed, renderer } = await boot(10_000);
        feed.hold = true;
        renderer.viewOldest(100);
        await flush();
        const switching = chart.setMarket({ symbol: 'Y' });
        feed.release();
        await switching;
        await flush();
        // Only Y's freshly-loaded series (500 bars, same fake universe) — no stale prepend,
        // and Y (framed on its newest bars) asked for nothing.
        expect(renderer.bars.length).toBe(500);
        expect(feed.pageCalls.length).toBe(1);
        assertSeries(renderer.bars);
    });
});

describe('setLayerData', () => {
    it('feeds a layer channel and refuses the renderer\'s own', async () => {
        const { chart, renderer } = await boot(1_000);
        chart.setLayerData('institutionalcharts-alerts', [{ price: 1 }]);
        expect(renderer.nativeData.get('institutionalcharts-alerts')).toEqual([{ price: 1 }]);
        chart.setLayerData('institutionalcharts-alerts', undefined);
        expect(renderer.nativeData.get('institutionalcharts-alerts')).toBeUndefined();
        expect(() => chart.setLayerData('volume', {})).toThrow(/reserved/);
        expect(() => chart.setLayerData('x-pending', [])).toThrow(/reserved/);
    });
});
