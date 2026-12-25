// One chart data provider per venue (provider name = venue id, so every chart symbol is
// `venue:SYMBOL`). Thin: instruments, history and live candles all come from the Rust
// market service, which owns rate limiting, validation and the shared WebSocket streams.
import type { DataProvider, ProviderInfo, SymbolDescriptor } from '@vela/core/ports/DataProvider';
import type { BarRange, HistoryPage, SymbolInfo } from '@vela/core/ports/MarketDataFeed';
import type { OHLCV } from '@vela/core/model/ohlcv';
import type { Unsubscribe } from '@vela/core/util/types';
import { DataUnavailableError } from '@vela/core/data-unavailable';
import { api, BackendError, type Instrument, type StreamStatus, type VenueInfo } from './ipc';
import { chartForm, venueLabel } from './timeframes';
import { stepAt, type PriceRule } from './format';
import { reportFetchFailure } from './indicators/engine';

export interface StreamStatusEvent {
    venue: string;
    symbol: string;
    tf: string;
    status: StreamStatus;
}

type StatusListener = (e: StreamStatusEvent) => void;
const statusListeners = new Set<StatusListener>();

/** Connection status of every chart stream (connecting / live / reconnecting). */
export function onStreamStatus(cb: StatusListener): () => void {
    statusListeners.add(cb);
    return () => statusListeners.delete(cb);
}

/** Self-test only: sees every bar served to the chart (REST history). */
export type BarTap = (series: string, source: 'bars' | 'page', bars: readonly OHLCV[]) => void;
let tap: BarTap | null = null;
export function setBarTap(t: BarTap | null): void {
    tap = t;
}

export class VenueProvider implements DataProvider {
    private instruments: Promise<Map<string, Instrument>> | null = null;

    constructor(readonly venue: VenueInfo) {}

    info(): ProviderInfo {
        return {
            name: this.venue.id,
            displayName: this.venue.name,
            supportedTimeframes: this.venue.timeframes.map(chartForm),
            capabilities: { enumerate: true, stream: true, symbolInfo: true },
        };
    }

    /** Every listed instrument, keyed by native symbol. A failed download is not kept. */
    list(): Promise<Map<string, Instrument>> {
        if (!this.instruments) {
            this.instruments = api
                .instruments(this.venue.id)
                .then((list) => new Map(list.map((i) => [i.symbol, i])))
                .catch((e: unknown) => {
                    this.instruments = null;
                    throw e;
                });
        }
        return this.instruments;
    }

    async listSymbols(): Promise<SymbolDescriptor[]> {
        try {
            const list = await this.list();
            return [...list.values()].map((i) => ({
                ticker: i.symbol,
                description: i.display,
                type: i.kind === 'spot' ? 'crypto' : 'futures',
            }));
        } catch (e) {
            console.warn(`[institutionalcharts] ${this.venue.name}: instruments unavailable — ${e instanceof Error ? e.message : String(e)}`);
            return [];
        }
    }

    async getSymbolInfo(ticker: string): Promise<SymbolInfo | undefined> {
        const inst = (await this.list().catch(() => null))?.get(ticker);
        if (!inst) return undefined;
        const tick = inst.priceRule ? await this.mintick(ticker, inst.priceRule) : undefined;
        return {
            ticker,
            description: inst.display,
            type: inst.kind === 'spot' ? 'crypto' : 'futures',
            exchange: this.venue.exchange,
            listed_exchange: this.venue.name,
            basecurrency: inst.base,
            currency: inst.quote,
            timezone: 'Etc/UTC',
            session: '24x7',
            ...(tick ? { mintick: tick, pricescale: Math.round(1 / tick) } : {}),
            timeframes: { finest: '1', default: '60', list: this.venue.timeframes.map(chartForm) },
            volume: true,
        };
    }

    /** The chart's tick: the instrument's tick size, or, on a significant-figure grid
     *  (Hyperliquid), the step at the latest traded price, so the axis and the last-price
     *  label carry exactly the digits the exchange quotes (`47673`, `1457.2`, `0.0012345`). */
    private async mintick(ticker: string, rule: PriceRule): Promise<number | undefined> {
        if (rule.kind === 'tick') return rule.tick;
        const h = await api.history(this.venue.id, ticker, this.label(ticker, '1'), { limit: 1 }).catch(() => null);
        const last = h?.bars.at(-1)?.close;
        return last != null && last > 0 ? stepAt(rule, last) : undefined;
    }

    /** The venue label for `tf`, or a permanent refusal: the app never builds candles the
     *  exchange did not publish, so a timeframe it lacks is not served at all. */
    private label(ticker: string, tf: string): string {
        const label = venueLabel(tf);
        if (label && this.venue.timeframes.includes(label)) return label;
        throw new DataUnavailableError(
            { reason: 'timeframe', symbol: ticker, timeframe: tf, finest: '1', default: '60' },
            `${this.venue.name} does not publish ${tf} candles; pick one of: ${this.venue.timeframes.map(chartForm).join(', ')}`,
        );
    }

    async getBars(ticker: string, tf: string, range: BarRange): Promise<OHLCV[]> {
        const label = this.label(ticker, tf);
        const h = await api.history(this.venue.id, ticker, label, {
            ...(range.from != null ? { from: range.from } : {}),
            ...(range.to != null ? { to: range.to } : {}),
            ...(range.limit != null ? { limit: range.limit } : {}),
        }).catch((e: unknown) => {
            reportFetchFailure(`${this.venue.id}:${ticker}`, e instanceof BackendError && e.message === 'request cancelled');
            throw e;
        });
        tap?.(`${this.venue.id}:${ticker}:${label}`, 'bars', h.bars);
        return h.bars;
    }

    async getHistoryPage(ticker: string, tf: string, page: { before: number; limit: number }): Promise<HistoryPage> {
        const label = this.label(ticker, tf);
        const h = await api.history(this.venue.id, ticker, label, { to: page.before - 1, limit: page.limit });
        tap?.(`${this.venue.id}:${ticker}:${label}`, 'page', h.bars);
        return { bars: h.bars, exhausted: h.exhausted };
    }

    subscribe(ticker: string, tf: string, onBar: (bar: OHLCV) => void): Unsubscribe {
        const label = venueLabel(tf);
        if (!label || !this.venue.timeframes.includes(label)) return () => {};
        let id: number | null = null;
        let stopped = false;
        void api
            .subscribe(this.venue.id, ticker, label, (m) => {
                if (stopped) return;
                if (m.type === 'bar') {
                    onBar({ time: m.time, open: m.open, high: m.high, low: m.low, close: m.close, volume: m.volume });
                } else {
                    for (const l of statusListeners) l({ venue: this.venue.id, symbol: ticker, tf, status: m.status });
                }
            })
            .then((sid) => {
                if (stopped) void api.unsubscribe(sid);
                else id = sid;
            })
            .catch((e: unknown) => console.warn(`[institutionalcharts] live stream for ${this.venue.id}:${ticker} failed — ${e instanceof Error ? e.message : String(e)}`));
        return () => {
            stopped = true;
            if (id != null) void api.unsubscribe(id);
        };
    }
}
