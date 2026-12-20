// The market catalogue: every listed instrument of every venue, with the names traders
// use ("Binance · USDⓈ-M Futures", "Perpetual", "Coin-margined"). Search, watchlists,
// details and the chart legend read from here, so internal ids (binance_usdm) never
// reach the screen.
import type { Instrument, MarketKind, VenueInfo } from './ipc';
import type { VenueProvider } from './providers';

export type ExchangeId = 'binance' | 'bybit' | 'okx' | 'hyperliquid';

export interface VenueMeta {
    id: string;
    exchange: ExchangeId;
    exchangeName: string;
    /** The product line, as the exchange names it. */
    product: string;
    /** Short form for tight rows ("USDⓈ-M"). */
    short: string;
}

const VENUES: Record<string, Omit<VenueMeta, 'id'>> = {
    binance_spot: { exchange: 'binance', exchangeName: 'Binance', product: 'Spot', short: 'Spot' },
    binance_usdm: { exchange: 'binance', exchangeName: 'Binance', product: 'USDⓈ-M Futures', short: 'USDⓈ-M' },
    binance_coinm: { exchange: 'binance', exchangeName: 'Binance', product: 'COIN-M Futures', short: 'COIN-M' },
    bybit_spot: { exchange: 'bybit', exchangeName: 'Bybit', product: 'Spot', short: 'Spot' },
    bybit_linear: { exchange: 'bybit', exchangeName: 'Bybit', product: 'USDT/USDC Contracts', short: 'Linear' },
    bybit_inverse: { exchange: 'bybit', exchangeName: 'Bybit', product: 'Inverse Contracts', short: 'Inverse' },
    okx_spot: { exchange: 'okx', exchangeName: 'OKX', product: 'Spot', short: 'Spot' },
    okx_swap: { exchange: 'okx', exchangeName: 'OKX', product: 'Perpetual Swaps', short: 'Swap' },
    okx_futures: { exchange: 'okx', exchangeName: 'OKX', product: 'Expiry Futures', short: 'Futures' },
    hyperliquid_perp: { exchange: 'hyperliquid', exchangeName: 'Hyperliquid', product: 'Perpetuals', short: 'Perps' },
    hyperliquid_spot: { exchange: 'hyperliquid', exchangeName: 'Hyperliquid', product: 'Spot', short: 'Spot' },
};

export const EXCHANGES: ReadonlyArray<{ id: ExchangeId; name: string }> = [
    { id: 'binance', name: 'Binance' },
    { id: 'bybit', name: 'Bybit' },
    { id: 'okx', name: 'OKX' },
    { id: 'hyperliquid', name: 'Hyperliquid' },
];

export const MARKET_KINDS: ReadonlyArray<{ id: MarketKind; name: string }> = [
    { id: 'spot', name: 'Spot' },
    { id: 'perpetual', name: 'Perpetual' },
    { id: 'futures', name: 'Dated futures' },
];

export function venueMeta(id: string): VenueMeta {
    const m = VENUES[id];
    return m ? { id, ...m } : { id, exchange: 'binance', exchangeName: id, product: '', short: id };
}

/** "Binance USDⓈ-M Futures" — the venue as one phrase. */
export function venueTitle(id: string): string {
    const m = venueMeta(id);
    return m.product ? `${m.exchangeName} ${m.product}` : m.exchangeName;
}

const SHORT_DATE = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

export function kindLabel(i: Pick<Instrument, 'kind' | 'expiresAt'>): string {
    if (i.kind === 'spot') return 'Spot';
    if (i.kind === 'perpetual') return 'Perpetual';
    return i.expiresAt ? `Futures · ${SHORT_DATE.format(i.expiresAt)}` : 'Futures';
}

export function marginLabel(i: Pick<Instrument, 'kind' | 'linear' | 'settle' | 'quote'>): string | null {
    if (i.kind === 'spot') return null;
    if (i.linear === false) return `Coin-margined${i.settle ? ` (${i.settle})` : ''}`;
    return `${i.settle ?? i.quote}-margined`;
}

export function formatDate(ms: number | null | undefined): string {
    return ms ? SHORT_DATE.format(ms) : '—';
}

// ── asset icons (bundled, CC0 "cryptocurrency-icons"; no network) ───────────

const ICON_URLS = import.meta.glob('../../node_modules/cryptocurrency-icons/svg/color/*.svg', {
    eager: true,
    query: '?url',
    import: 'default',
}) as Record<string, string>;
const ICONS = new Map<string, string>();
for (const [path, url] of Object.entries(ICON_URLS)) {
    const name = path.slice(path.lastIndexOf('/') + 1, -4).toUpperCase();
    ICONS.set(name, url);
}
/** Wrapped or re-denominated tickers that are the same asset for recognition. */
const ALIASES: Record<string, string> = { UBTC: 'BTC', UETH: 'ETH', USOL: 'SOL', WETH: 'ETH', XBT: 'BTC', KPEPE: 'PEPE', KSHIB: 'SHIB', KBONK: 'BONK' };

/** The asset an instrument trades, without contract multipliers (1000PEPE → PEPE). */
export function assetOf(base: string): string {
    let b = base.toUpperCase();
    b = b.replace(/^(1000000|100000|10000|1000|1M)(?=[A-Z])/, '');
    return ALIASES[b] ?? b;
}

export function assetIcon(base: string): string | undefined {
    return ICONS.get(assetOf(base));
}

const PALETTE = ['#f7931a', '#627eea', '#14f195', '#f0b90b', '#e84142', '#2a5ada', '#8247e5', '#26a17b', '#ff007a', '#00d395', '#c2a633', '#0033ad'];
export function initialsColor(base: string): string {
    let h = 0;
    for (const ch of assetOf(base)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return PALETTE[h % PALETTE.length]!;
}

/** An icon element: the asset's logo, or its initials on a stable colour. */
export function iconEl(base: string, size = 22): HTMLElement {
    const url = assetIcon(base);
    if (url) {
        const img = document.createElement('img');
        img.className = 'cd-asset-icon';
        img.src = url;
        img.alt = '';
        img.width = size;
        img.height = size;
        img.decoding = 'async';
        img.loading = 'lazy';
        return img;
    }
    const span = document.createElement('span');
    span.className = 'cd-asset-icon cd-asset-initials';
    span.style.width = span.style.height = `${size}px`;
    span.style.background = initialsColor(base);
    span.style.fontSize = `${Math.round(size * 0.4)}px`;
    span.textContent = assetOf(base).slice(0, 3);
    return span;
}

// ── catalogue ─────────────────────────────────────────────────────

export interface Listing extends Instrument {
    key: string;
    asset: string;
    /** Upper-cased search haystack fields, prepared once. */
    norm: { symbol: string; base: string; asset: string; display: string };
}

// Letters of any script count (Binance lists perpetuals named in Chinese).
const norm = (s: string): string => s.toUpperCase().replace(/[^\p{L}\p{N}@]/gu, '');

class Catalog {
    private readonly byKey = new Map<string, Listing>();
    private readonly byVenue = new Map<string, Listing[]>();
    private readonly listeners = new Set<() => void>();
    venues: VenueInfo[] = [];
    readonly failed = new Set<string>();

    load(venues: VenueInfo[], providers: Map<string, VenueProvider>): void {
        this.venues = venues;
        for (const v of venues) {
            const p = providers.get(v.id);
            if (!p) continue;
            void p.list().then(
                (m) => {
                    const rows: Listing[] = [];
                    for (const i of m.values()) {
                        const key = `${v.id}:${i.symbol}`;
                        const asset = assetOf(i.base);
                        const l: Listing = { ...i, key, asset, norm: { symbol: norm(i.symbol), base: norm(i.base), asset: norm(asset), display: norm(i.display) } };
                        rows.push(l);
                        this.byKey.set(key, l);
                    }
                    this.byVenue.set(v.id, rows);
                    this.failed.delete(v.id);
                    this.emit();
                },
                () => {
                    this.failed.add(v.id);
                    this.emit();
                },
            );
        }
    }

    on(cb: () => void): () => void {
        this.listeners.add(cb);
        return () => this.listeners.delete(cb);
    }

    private emit(): void {
        for (const l of this.listeners) l();
    }

    get(key: string): Listing | undefined {
        return this.byKey.get(key);
    }

    all(): Listing[] {
        const out: Listing[] = [];
        for (const v of this.venues) out.push(...(this.byVenue.get(v.id) ?? []));
        return out;
    }

    loadedVenues(): number {
        return this.byVenue.size;
    }

    get size(): number {
        return this.byKey.size;
    }
}

export const catalog = new Catalog();

// ── search ────────────────────────────────────────────────────────

/** Majors first when nothing is typed, and as a tie-break. */
const MAJORS = ['BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'DOGE', 'HYPE', 'ADA', 'TRX', 'AVAX', 'LINK', 'SUI', 'TON', 'LTC', 'DOT', 'BCH', 'NEAR', 'APT', 'UNI', 'AAVE', 'PEPE', 'ARB', 'OP', 'ENA', 'WLD'];
const MAJOR_RANK = new Map(MAJORS.map((b, i) => [b, i]));
const QUOTE_RANK: Record<string, number> = { USDT: 0, USDC: 1, USD: 2, FDUSD: 3, BTC: 4, ETH: 5 };
const VENUE_RANK = new Map(Object.keys(VENUES).map((id, i) => [id, i]));

export interface SearchFilter {
    exchanges: ReadonlySet<ExchangeId>;
    kinds: ReadonlySet<MarketKind>;
}

export function matches(l: Listing, f: SearchFilter): boolean {
    if (f.exchanges.size > 0 && !f.exchanges.has(venueMeta(l.venue).exchange)) return false;
    if (f.kinds.size > 0 && !f.kinds.has(l.kind)) return false;
    return true;
}

/**
 * Rank listings for a query. Words narrow together ("eth perp binance"): a word may name
 * the asset/symbol, a quote ("usdc"), an exchange ("bybit") or a market ("perp", "spot",
 * "inverse").
 */
export function search(list: readonly Listing[], query: string, f: SearchFilter, limit = 300): Listing[] {
    const words = query.trim().toUpperCase().split(/[\s,]+/).filter(Boolean);
    // An empty term (a word of punctuation only) must not match everything.
    const exch = new Set<ExchangeId>();
    const kinds = new Set<MarketKind>();
    let inverse: boolean | null = null;
    const terms: string[] = [];
    for (const w of words) {
        const ex = EXCHANGES.find((e) => e.name.toUpperCase() === w || e.id.toUpperCase() === w);
        if (ex) exch.add(ex.id);
        else if (w === 'SPOT') kinds.add('spot');
        else if (w === 'PERP' || w === 'PERPS' || w === 'PERPETUAL' || w === 'SWAP') kinds.add('perpetual');
        else if (w === 'FUTURES' || w === 'FUT' || w === 'DATED' || w === 'QUARTERLY') kinds.add('futures');
        else if (w === 'INVERSE' || w === 'COINM' || w === 'COIN-M') inverse = true;
        else if (w === 'LINEAR' || w === 'USDM' || w === 'USDⓈ-M') inverse = false;
        else if (norm(w)) terms.push(norm(w));
    }
    const scored: Array<[number, Listing]> = [];
    for (const l of list) {
        if (!matches(l, f)) continue;
        if (exch.size > 0 && !exch.has(venueMeta(l.venue).exchange)) continue;
        if (kinds.size > 0 && !kinds.has(l.kind)) continue;
        if (inverse !== null && (l.kind === 'spot' || (l.linear === false) !== inverse)) continue;
        let score = 0;
        let ok = true;
        for (const t of terms) {
            if (!t) continue;
            const n = l.norm;
            let s = 0;
            if (n.asset === t || n.base === t) s = 100;
            else if (n.symbol === t) s = 95;
            else if (n.symbol.startsWith(t)) s = 70;
            else if (n.asset.startsWith(t) || n.base.startsWith(t)) s = 65;
            else if (norm(l.quote) === t) s = 30;
            else if (n.display.includes(t) || n.symbol.includes(t)) s = 20;
            if (s === 0) {
                ok = false;
                break;
            }
            score += s;
        }
        if (!ok) continue;
        const major = MAJOR_RANK.get(l.asset);
        score += major != null ? 12 - major * 0.4 : 0;
        score -= (QUOTE_RANK[l.quote.toUpperCase()] ?? 8) * 0.6;
        if (l.kind === 'futures') score -= 3; // dated contracts after the perpetual
        scored.push([score, l]);
    }
    scored.sort((a, b) => b[0] - a[0] || (VENUE_RANK.get(a[1].venue) ?? 99) - (VENUE_RANK.get(b[1].venue) ?? 99) || a[1].symbol.localeCompare(b[1].symbol));
    return scored.slice(0, limit).map((x) => x[1]);
}
