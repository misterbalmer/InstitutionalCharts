// The watchlist panel: named lists in collapsible sections, live quotes, sorting, a
// gainers/losers filter, chosen columns, keyboard navigation and an instrument details
// pane.
//
// What the numbers mean (shown in the column tooltips too): every figure is the exchange's
// own 24-hour ticker, from its purpose-built ticker feed (see crates/market/src/tickers.rs).
// * Last = the exchange's last price (Hyperliquid: mark price, the price its 24h change uses).
// * Chg / Chg% = against the exchange's 24h reference (Binance and OKX: open of the rolling
//   24h window; Bybit: price 24h ago; Hyperliquid: previous-day price).
// * Range = the exchange's 24h high/low, where published.
// * Turnover = the exchange's 24h quote volume, where published ("—" otherwise).
//
// Traffic: tickers stream only while the panel is open; no candles or history are requested.
import { registerSidePanel, registerIcon } from '@vela/plugin';
import type { WidgetContext } from '@vela/widget/contributions';
import type { Vela } from '@vela/Vela';
import { api, type QuoteMsg, type StreamStatus, type Ticker } from './ipc';
import type { Prefs } from './prefs';
import { chartInstrument } from './instrument';
import { decimalsAt, formatPct, formatPrice, tickDecimals, type PriceRule } from './format';
import { el, clear, confirmAction } from './dom';
import { DropdownMenu, type MenuItemDescriptor } from '@luxalgo/vela-ui/dropdown-menu';
import { floatingLayerHost } from '@luxalgo/vela-ui/theme';
import { catalog, formatDate, iconEl, kindLabel, marginLabel, venueMeta, venueTitle, type Listing } from './markets';
import type { WatchlistStore, Section } from './watchlist-store';
import type { SymbolSearch } from './symbol-search';

export const WATCHLIST_PANEL_ID = 'institutionalcharts.watchlist';
const VIEW_KEY = 'watchlist.view';
const USD_LIKE = new Set(['USD', 'USDT', 'USDC', 'FDUSD', 'USDE', 'DAI', 'TUSD', 'BUSD', 'USDH', 'USDT0']);

registerIcon(
    'cd-list',
    '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/></svg>',
);

// ── quotes (module state: survives the panel being closed and reopened) ──────────

interface Quote {
    ticker?: Ticker;
}

const quotes = new Map<string, Quote>();
const venueStatus = new Map<string, StreamStatus>();
/** Instruments currently streamed (a status change re-renders those of its venue). */
let streamedKeys: readonly string[] = [];
const quoteListeners = new Set<(keys: Set<string>) => void>();
const venueOf = (key: string): string => key.slice(0, key.indexOf(':'));

function onBatch(batch: QuoteMsg[]): void {
    const keys = new Set<string>();
    for (const m of batch) {
        if (m.type === 'ticker') {
            const v = quotes.get(m.instrument) ?? {};
            if (!v.ticker || m.ticker.time >= v.ticker.time) v.ticker = m.ticker;
            quotes.set(m.instrument, v);
            keys.add(m.instrument);
        } else {
            venueStatus.set(m.venue, m.status);
            for (const k of streamedKeys) if (venueOf(k) === m.venue) keys.add(k);
        }
    }
    for (const l of quoteListeners) l(keys);
}

/** Self-test aid: how many of `keys` have the exchange's ticker. */
export function quoteCoverage(keys: readonly string[]): { live: number } {
    return { live: keys.filter((k) => quotes.get(k)?.ticker).length };
}

export function statusOf(key: string): StreamStatus | undefined {
    return venueStatus.get(venueOf(key));
}

export interface Metrics {
    last: number;
    /** The exchange's 24h reference price, when published. */
    ref: number | undefined;
    chg: number;
    pct: number;
    high: number | undefined;
    low: number | undefined;
    baseVolume: number | undefined;
    quoteVolume: number | undefined;
    /** Position of last within the 24h range, 0..1 (NaN when the range is not published). */
    rangePos: number;
}

export function metrics(key: string): Metrics | null {
    const t = quotes.get(key)?.ticker;
    if (!t) return null;
    const ref = t.reference ?? undefined;
    const high = t.high ?? undefined;
    const low = t.low ?? undefined;
    const span = high != null && low != null ? high - low : NaN;
    return {
        last: t.last,
        ref,
        chg: ref != null ? t.last - ref : NaN,
        pct: t.change ?? NaN,
        high,
        low,
        baseVolume: t.baseVolume ?? undefined,
        quoteVolume: t.quoteVolume ?? undefined,
        rangePos: span > 0 ? Math.min(1, Math.max(0, (t.last - low!) / span)) : span === 0 ? 0.5 : NaN,
    };
}

/** What the exchange's 24h reference price is. */
function refLabel(key: string): string {
    const v = venueOf(key);
    if (v.startsWith('bybit')) return 'Price 24h ago';
    if (v.startsWith('hyperliquid')) return 'Previous-day price';
    return 'Open 24h ago';
}

const LAST_TITLE = (key: string): string =>
    venueOf(key).startsWith('hyperliquid') ? 'Mark price: Hyperliquid computes its 24h change from it' : 'Last traded price';

// ── formatting ──

function compact(n: number): string {
    if (!Number.isFinite(n)) return '—';
    const a = Math.abs(n);
    if (a >= 1e12) return `${(n / 1e12).toFixed(2)}T`;
    if (a >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
    if (a >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (a >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
    return a >= 1 ? n.toFixed(0) : n.toPrecision(3);
}

function turnoverText(l: Listing | undefined, m: Metrics): string {
    if (m.quoteVolume == null) return '—';
    const quote = l?.quote.toUpperCase() ?? '';
    return USD_LIKE.has(quote) ? `$${compact(m.quoteVolume)}` : `${compact(m.quoteVolume)} ${quote}`;
}

/** The tick in force at `price`: the tick size, or on a significant-figure grid
 *  (Hyperliquid) the step at this price — `1 · 5 sig. fig.` — with the whole rule in its tooltip. */
function tickText(r: PriceRule, price: number): { text: string; title: string } {
    if (r.kind === 'tick') return { text: r.tick.toFixed(tickDecimals(r.tick)), title: 'The exchange’s tick size' };
    const d = decimalsAt(r, price);
    return {
        text: `${(10 ** -d).toFixed(d)} · ${r.figures} sig. fig.`,
        title: `Prices carry at most ${r.figures} significant figures and ${r.maxDecimals} decimals (integers always allowed): the tick at this price is ${(10 ** -d).toFixed(d)}`,
    };
}

/** A signed price difference, with the digits of the price `at` it changed. */
function signedPrice(key: string, v: number, at: number): string {
    if (!Number.isFinite(v)) return '—';
    return `${v >= 0 ? '+' : '−'}${formatPrice(key, Math.abs(v), at)}`;
}

// ── view settings ──

type ColId = 'last' | 'chg' | 'pct' | 'turnover' | 'range' | 'venue';
type SortCol = 'manual' | 'symbol' | ColId;
type Filter = 'all' | 'gainers' | 'losers';

const COLUMNS: ReadonlyArray<{ id: ColId; label: string; title: string; width: number; sortable: boolean }> = [
    { id: 'last', label: 'Last', title: 'Last price from the exchange’s ticker (Hyperliquid: mark price)', width: 78, sortable: true },
    { id: 'chg', label: 'Chg 24h', title: 'Change against the exchange’s 24h reference price, in price', width: 72, sortable: true },
    { id: 'pct', label: 'Chg% 24h', title: 'The exchange’s 24h change, in percent', width: 68, sortable: true },
    { id: 'turnover', label: 'Turnover 24h', title: '24h volume in the quote currency, as the exchange reports it (— where it does not)', width: 80, sortable: true },
    { id: 'range', label: 'Range 24h', title: 'Where the last price sits in the exchange’s 24h high–low range', width: 62, sortable: true },
    { id: 'venue', label: 'Exchange', title: 'Exchange and market', width: 96, sortable: true },
];

interface View {
    cols: ColId[];
    widths: Partial<Record<ColId, number>>;
    sort: SortCol;
    dir: 1 | -1;
    filter: Filter;
    detailsOpen: boolean;
    detailsHeight: number;
}

const DEFAULT_VIEW: View = { cols: ['last', 'chg', 'pct'], widths: {}, sort: 'manual', dir: -1, filter: 'all', detailsOpen: true, detailsHeight: 300 };

function loadView(prefs: Prefs): View {
    const v = prefs.json<Partial<View>>(VIEW_KEY, {});
    const cols = Array.isArray(v.cols) ? v.cols.filter((c): c is ColId => COLUMNS.some((x) => x.id === c)) : DEFAULT_VIEW.cols;
    return {
        ...DEFAULT_VIEW,
        ...v,
        cols,
        widths: typeof v.widths === 'object' && v.widths ? v.widths : {},
        sort: (['manual', 'symbol', ...COLUMNS.map((c) => c.id)] as string[]).includes(v.sort as string) ? (v.sort as SortCol) : 'manual',
        dir: v.dir === 1 ? 1 : -1,
        filter: v.filter === 'gainers' || v.filter === 'losers' ? v.filter : 'all',
        detailsOpen: v.detailsOpen !== false,
        detailsHeight: typeof v.detailsHeight === 'number' ? v.detailsHeight : DEFAULT_VIEW.detailsHeight,
    };
}

// ── menus ──

interface MenuItem {
    label: string;
    action?: () => void;
    checked?: boolean;
    disabled?: boolean;
    /** A destructive action (worded as one; the kit menu has no separate tone). */
    danger?: boolean;
    sep?: boolean;
    hint?: string;
}

let openMenu: DropdownMenu | null = null;
let openAsk: HTMLElement | null = null;
export function closeMenu(): void {
    openMenu?.close();
    openAsk?.remove();
    openAsk = null;
}

/** A menu on the kit's dropdown menu, mounted on the themed workspace layer (the anchor's
 *  nearest kit host, or `host` for a menu opened at a pointer). */
export function showMenu(anchor: HTMLElement | { x: number; y: number }, items: MenuItem[], host?: HTMLElement): void {
    closeMenu();
    const actions = new Map<string, () => void>();
    const descriptors: MenuItemDescriptor[] = [];
    let separate = false;
    items.forEach((it, i) => {
        if (it.sep) {
            separate = descriptors.length > 0;
            return;
        }
        const id = String(i);
        if (it.action) actions.set(id, it.action);
        descriptors.push({
            id,
            label: it.label,
            ...(it.disabled ? { disabled: true } : {}),
            ...(it.hint ? { hint: it.hint } : {}),
            ...(it.checked !== undefined ? { checked: it.checked } : {}),
            ...(separate ? { separatorBefore: true } : {}),
        });
        separate = false;
    });
    const menu: DropdownMenu = new DropdownMenu({
        host: anchor instanceof HTMLElement ? anchor : host,
        items: descriptors,
        checkmarks: true,
        side: 'bottom',
        align: 'start',
        onSelect: (id) => actions.get(id)?.(),
        onOpenChange: (open) => {
            if (open) return;
            if (openMenu === menu) openMenu = null;
            // After the machine has finished closing.
            setTimeout(() => menu.destroy(), 0);
        },
    });
    openMenu = menu;
    if (anchor instanceof HTMLElement) {
        const r = anchor.getBoundingClientRect();
        menu.openAt({ x: r.left, y: r.top, width: r.width, height: r.height });
    } else menu.openAt(anchor.x, anchor.y);
}
document.addEventListener(
    'mousedown',
    (e) => {
        if (openAsk && !openAsk.contains(e.target as Node)) closeMenu();
    },
    true,
);

/** A small inline text prompt (window.prompt is unavailable in some webviews). */
function ask(anchor: HTMLElement, title: string, value: string, done: (v: string) => void): void {
    closeMenu();
    const input = el('input', { class: 'cd-input', type: 'text', value, 'aria-label': title }) as HTMLInputElement;
    const box = el('div', { class: 'cd-ask' }, [el('div', { class: 'cd-ask-title' }, [title]), input, el('div', { class: 'cd-ask-hint' }, ['Enter to save · Esc to cancel'])]);
    // On the themed layer the anchor belongs to: outside it the theme's colours do not apply.
    floatingLayerHost(anchor, document.body).append(box);
    const r = anchor.getBoundingClientRect();
    box.style.left = `${Math.max(4, Math.min(r.left, innerWidth - box.offsetWidth - 6))}px`;
    box.style.top = `${Math.min(r.bottom + 2, innerHeight - box.offsetHeight - 6)}px`;
    openAsk = box;
    input.focus();
    input.select();
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            const v = input.value.trim();
            closeMenu();
            if (v) done(v);
        } else if (e.key === 'Escape') closeMenu();
        e.stopPropagation();
    });
}

/** The same asset listed on other venues/markets (for cross-exchange comparison). */
export function peersOf(key: string | null): Listing[] {
    if (!key) return [];
    const l = catalog.get(key);
    if (!l) return [];
    const fam = (x: string): string => (USD_LIKE.has(x.toUpperCase()) ? 'USD' : x.toUpperCase());
    const rank = (x: Listing): number => (x.kind === 'perpetual' ? 0 : x.kind === 'spot' ? 1 : 2) + (x.quote.toUpperCase() === 'USDT' ? 0 : 0.5);
    return catalog
        .all()
        .filter((x) => x.key !== key && x.asset === l.asset && fam(x.quote) === fam(l.quote) && x.kind !== 'futures')
        .sort((a, b) => rank(a) - rank(b) || a.venue.localeCompare(b.venue));
}

// ── the panel ──

export function registerWatchlist(prefs: Prefs, store: WatchlistStore, search: () => SymbolSearch): void {
    const view = loadView(prefs);
    const saveView = (): void => prefs.setJson(VIEW_KEY, view);
    let listening = false;

    registerSidePanel({
        id: WATCHLIST_PANEL_ID,
        title: 'Watchlist',
        icon: 'cd-list',
        order: 30,
        width: 400,
        resizable: true,
        minWidth: 300,
        maxWidth: 780,
        mount: (ctx: WidgetContext, body) => {
            if (!listening) {
                listening = true;
                void api.quotesListen(onBatch);
            }
            const root = el('div', { class: 'cd-wl' });
            body.appendChild(root);

            let open = ctx.panels.openId() === WATCHLIST_PANEL_ID;
            // The dock mounts panels before the first chart exists: `onChart` supplies it.
            let chart: Vela | null = null;
            const shown = (): string | null => (chart ? chartInstrument(chart) : null);
            let selected: string | null = null;
            let textFilter = '';
            let order: string[] = [];
            const rowEls = new Map<string, HTMLElement>();
            let lastSorted = 0;
            let structureQueued = false;
            let refused = new Set<string>();

            // ── streams ──
            let streamed = '';
            const syncStreams = (): void => {
                const want = open ? [...new Set([...store.itemsOf(), ...peersOf(selected).slice(0, 8).map((l) => l.key), ...(selected ? [selected] : [])])] : [];
                const sig = want.join('|');
                if (sig === streamed) return;
                streamed = sig;
                streamedKeys = want;
                void api.quotesSet(want).then(
                    (r) => {
                        refused = new Set(r);
                        if (r.length) queueStructure();
                    },
                    () => {},
                );
            };

            const header = el('div', { class: 'cd-wl-head' });
            const tabs = el('div', { class: 'cd-wl-tabs', role: 'tablist' });
            const colHead = el('div', { class: 'cd-wl-cols' });
            const scroller = el('div', { class: 'cd-wl-body', role: 'grid', 'aria-label': 'Watchlist', tabindex: '0' });
            const foot = el('div', { class: 'cd-wl-foot' });
            const splitter = el('div', { class: 'cd-wl-split', title: 'Drag to resize the details · double-click to hide them' });
            const details = el('div', { class: 'cd-wl-details' });
            root.append(header, tabs, colHead, scroller, foot, splitter, details);

            const listName = (): string => store.active.name;

            const renderHeader = (): void => {
                clear(header);
                const picker = el('button', { type: 'button', class: 'cd-wl-picker', title: 'Switch or manage watchlists', 'aria-haspopup': 'menu' }, [
                    el('span', { class: 'cd-wl-picker-name' }, [listName()]),
                    el('span', { class: 'cd-caret' }, ['▾']),
                ]);
                picker.addEventListener('click', () => listMenu(picker));
                const add = el('button', { type: 'button', class: 'cd-icon-btn', title: `Add instruments to “${listName()}”`, 'aria-label': 'Add instruments' }, ['+']);
                add.addEventListener('click', () => search().openForWatchlist());
                const more = el('button', { type: 'button', class: 'cd-icon-btn', title: 'Sections, columns and view', 'aria-label': 'Watchlist actions' }, ['⋯']);
                more.addEventListener('click', () => actionsMenu(more));
                const find = el('input', { class: 'cd-wl-find', type: 'search', placeholder: 'Filter list', 'aria-label': 'Filter this list' }) as HTMLInputElement;
                find.value = textFilter;
                find.addEventListener('input', () => {
                    textFilter = find.value.trim().toUpperCase();
                    renderBody();
                });
                find.addEventListener('keydown', (e) => {
                    if (e.key === 'ArrowDown' || e.key === 'Enter') {
                        e.preventDefault();
                        scroller.focus();
                        move(0);
                    } else if (e.key === 'Escape') {
                        find.value = '';
                        textFilter = '';
                        renderBody();
                        scroller.focus();
                    }
                    e.stopPropagation();
                });
                header.append(picker, find, add, more);
            };

            const listMenu = (anchor: HTMLElement): void => {
                const items: MenuItem[] = store.lists.map((l) => ({
                    label: l.name,
                    hint: String(store.itemsOf(l).length),
                    checked: l.id === store.active.id,
                    action: () => store.setActive(l.id),
                }));
                items.push(
                    { label: '', sep: true },
                    { label: 'New watchlist…', action: () => ask(anchor, 'New watchlist', 'New list', (n) => store.createList(n)) },
                    { label: 'Rename…', action: () => ask(anchor, 'Rename watchlist', listName(), (n) => store.renameList(store.active.id, n)) },
                    { label: 'Duplicate', action: () => store.duplicateList(store.active.id) },
                    {
                        label: 'Delete watchlist…',
                        danger: true,
                        disabled: store.lists.length <= 1,
                        action: () => {
                            const id = store.active.id;
                            void confirmAction(root, `Delete the watchlist “${listName()}” and its ${store.itemsOf().length} instruments?`, 'Delete').then((yes) => {
                                if (yes) store.deleteList(id);
                            });
                        },
                    },
                );
                showMenu(anchor, items);
            };

            const actionsMenu = (anchor: HTMLElement): void => {
                const current = shown();
                showMenu(anchor, [
                    { label: 'Add instruments…', hint: '+', action: () => search().openForWatchlist() },
                    {
                        label: current && store.has(current) ? 'The chart’s instrument is on this list' : 'Add the chart’s instrument',
                        disabled: !current || store.has(current),
                        action: () => current && store.add(current),
                    },
                    { label: 'New section…', action: () => ask(anchor, 'New section', 'Section', (n) => store.addSection(n)) },
                    { label: 'Collapse all sections', action: () => store.active.sections.forEach((s) => store.toggleSection(s.id, true)) },
                    { label: 'Expand all sections', action: () => store.active.sections.forEach((s) => store.toggleSection(s.id, false)) },
                    { label: '', sep: true },
                    ...COLUMNS.map((c) => ({
                        label: `${c.label} column`,
                        checked: view.cols.includes(c.id),
                        action: () => {
                            view.cols = view.cols.includes(c.id) ? view.cols.filter((x) => x !== c.id) : COLUMNS.map((x) => x.id).filter((x) => x === c.id || view.cols.includes(x));
                            saveView();
                            renderAll();
                        },
                    })),
                    {
                        label: 'Reset column widths',
                        action: () => {
                            view.widths = {};
                            saveView();
                            renderAll();
                        },
                    },
                    { label: '', sep: true },
                    {
                        label: 'Manual order',
                        checked: view.sort === 'manual',
                        action: () => {
                            view.sort = 'manual';
                            saveView();
                            renderAll();
                        },
                    },
                    {
                        label: 'Instrument details',
                        checked: view.detailsOpen,
                        action: () => {
                            view.detailsOpen = !view.detailsOpen;
                            saveView();
                            renderDetails();
                        },
                    },
                ]);
            };

            const renderTabs = (): void => {
                clear(tabs);
                const tab = (id: Filter, label: string, title: string): HTMLElement => {
                    const b = el('button', { type: 'button', role: 'tab', class: 'cd-wl-tab', 'aria-selected': String(view.filter === id), title }, [label]);
                    b.addEventListener('click', () => {
                        view.filter = id;
                        saveView();
                        renderTabs();
                        renderBody();
                    });
                    return b;
                };
                tabs.append(
                    tab('all', 'All', 'Every instrument on the list'),
                    tab('gainers', 'Gainers', 'Up since the UTC-day open, strongest first'),
                    tab('losers', 'Losers', 'Down since the UTC-day open, weakest first'),
                );
            };

            const widthOf = (c: ColId): number => view.widths[c] ?? COLUMNS.find((x) => x.id === c)!.width;
            const gridTemplate = (): string => `minmax(96px, 1fr) ${view.cols.map((c) => `${widthOf(c)}px`).join(' ')}`;

            const renderColHead = (): void => {
                clear(colHead);
                colHead.style.gridTemplateColumns = gridTemplate();
                const naturalDir = (id: SortCol): 1 | -1 => (id === 'symbol' || id === 'venue' ? 1 : -1);
                const head = (id: SortCol, label: string, title: string, sortable: boolean, numeric: boolean): HTMLElement => {
                    const active = view.sort === id;
                    const h = el('div', { class: `cd-wl-th${numeric ? ' cd-num' : ''}${active ? ' cd-sorted' : ''}${sortable ? ' cd-sortable' : ''}`, title: sortable ? `${title}. Click to sort; a third click restores manual order.` : title, role: 'columnheader' }, [
                        el('span', {}, [label]),
                        active ? el('span', { class: 'cd-sort-arrow' }, [view.dir > 0 ? '▲' : '▼']) : null,
                    ]);
                    if (sortable)
                        h.addEventListener('click', () => {
                            if (view.sort !== id) {
                                view.sort = id;
                                view.dir = naturalDir(id);
                            } else if (view.dir === naturalDir(id)) view.dir = view.dir === 1 ? -1 : 1;
                            else view.sort = 'manual';
                            saveView();
                            renderColHead();
                            renderBody();
                        });
                    if (id !== 'symbol') {
                        const grip = el('span', { class: 'cd-col-grip', title: 'Drag to resize' });
                        grip.addEventListener('mousedown', (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const startX = e.clientX;
                            const start = widthOf(id as ColId);
                            const mv = (ev: MouseEvent): void => {
                                view.widths[id as ColId] = Math.round(Math.max(40, Math.min(240, start - (ev.clientX - startX))));
                                const t = gridTemplate();
                                colHead.style.gridTemplateColumns = t;
                                for (const r of rowEls.values()) r.style.gridTemplateColumns = t;
                            };
                            const up = (): void => {
                                window.removeEventListener('mousemove', mv);
                                window.removeEventListener('mouseup', up);
                                saveView();
                            };
                            window.addEventListener('mousemove', mv);
                            window.addEventListener('mouseup', up);
                        });
                        grip.addEventListener('click', (e) => e.stopPropagation());
                        h.prepend(grip);
                    }
                    return h;
                };
                colHead.append(head('symbol', 'Symbol', 'Instrument', true, false));
                for (const c of view.cols) {
                    const col = COLUMNS.find((x) => x.id === c)!;
                    colHead.append(head(c, col.label, col.title, col.sortable, c !== 'venue'));
                }
            };

            const sortValue = (key: string, col: SortCol): number | string => {
                const m = metrics(key);
                switch (col) {
                    case 'symbol':
                        return catalog.get(key)?.symbol ?? key;
                    case 'venue':
                        return venueTitle(key.slice(0, key.indexOf(':')));
                    case 'last':
                        return m?.last ?? NaN;
                    case 'chg':
                        return m?.chg ?? NaN;
                    case 'pct':
                        return m?.pct ?? NaN;
                    case 'turnover':
                        return m?.quoteVolume ?? NaN;
                    case 'range':
                        return m?.rangePos ?? NaN;
                    default:
                        return 0;
                }
            };

            const sorting = (): boolean => view.sort !== 'manual' || view.filter !== 'all';

            const arrange = (items: string[]): string[] => {
                let out = items;
                if (textFilter) {
                    const terms = textFilter.split(/\s+/);
                    out = out.filter((k) => {
                        const l = catalog.get(k);
                        const hay = `${k} ${l?.base ?? ''} ${venueTitle(k.slice(0, k.indexOf(':')))}`.toUpperCase();
                        return terms.every((t) => hay.includes(t));
                    });
                }
                if (view.filter !== 'all') {
                    const sign = view.filter === 'gainers' ? 1 : -1;
                    out = out.filter((k) => {
                        const m = metrics(k);
                        return m != null && Number.isFinite(m.pct) && Math.sign(m.pct) === sign;
                    });
                }
                const col: SortCol = view.sort !== 'manual' ? view.sort : view.filter !== 'all' ? 'pct' : 'manual';
                const dir = view.sort !== 'manual' ? view.dir : view.filter === 'losers' ? 1 : -1;
                if (col === 'manual') return out;
                return [...out].sort((a, b) => {
                    const va = sortValue(a, col);
                    const vb = sortValue(b, col);
                    if (typeof va === 'string' || typeof vb === 'string') return String(va).localeCompare(String(vb)) * dir;
                    const na = Number.isNaN(va);
                    const nb = Number.isNaN(vb);
                    if (na || nb) return na === nb ? 0 : na ? 1 : -1; // unknown values last
                    return (va - vb) * dir;
                });
            };

            const cell = (key: string, c: ColId, m: Metrics | null, l: Listing | undefined): HTMLElement => {
                const sign = (x: number | undefined): string => (x == null || !Number.isFinite(x) ? '' : x > 0 ? 'cd-up' : x < 0 ? 'cd-down' : '');
                switch (c) {
                    case 'last':
                        return el('div', { class: 'cd-wl-td cd-num cd-wl-last', title: LAST_TITLE(key) }, [m ? formatPrice(key, m.last) : '…']);
                    case 'chg':
                        return el('div', { class: `cd-wl-td cd-num ${sign(m?.chg)}` }, [m ? signedPrice(key, m.chg, m.last) : '—']);
                    case 'pct':
                        return el('div', { class: `cd-wl-td cd-num cd-wl-pct ${sign(m?.pct)}` }, [m && Number.isFinite(m.pct) ? formatPct(m.pct) : '—']);
                    case 'turnover':
                        return el('div', { class: 'cd-wl-td cd-num cd-muted', title: !m ? '' : m.quoteVolume == null ? 'The exchange does not publish 24h turnover for this market' : m.baseVolume != null ? `24h volume: ${compact(m.baseVolume)} ${l?.base ?? ''}` : '' }, [m ? turnoverText(l, m) : '—']);
                    case 'range': {
                        if (!m || !Number.isFinite(m.rangePos)) return el('div', { class: 'cd-wl-td cd-num cd-muted', title: m ? 'The exchange does not publish a 24h high/low for this market' : '' }, ['—']);
                        const bar = el('div', { class: 'cd-range' }, [el('span', { class: 'cd-range-dot', style: `left:${(m.rangePos * 100).toFixed(1)}%` })]);
                        return el('div', { class: 'cd-wl-td', title: `24h low ${formatPrice(key, m.low!)} · high ${formatPrice(key, m.high!)} · ${Math.round(m.rangePos * 100)}% of the range` }, [bar]);
                    }
                    case 'venue': {
                        const vm = venueMeta(key.slice(0, key.indexOf(':')));
                        return el('div', { class: 'cd-wl-td cd-wl-venue', title: venueTitle(vm.id) }, [vm.exchangeName, el('span', { class: 'cd-muted' }, [` ${vm.short}`])]);
                    }
                }
            };

            const statusDot = (key: string): string => {
                if (refused.has(key)) return 'cd-dot-off';
                const s = statusOf(key)?.state;
                return s === 'live' ? 'cd-dot-live' : s === 'reconnecting' ? 'cd-dot-warn' : 'cd-dot-wait';
            };
            const statusText = (key: string): string => {
                if (refused.has(key)) return 'Not streaming: the exchange connection is at its stream limit';
                const s = statusOf(key);
                return s?.state === 'live' ? 'Live' : s?.state === 'reconnecting' ? `Reconnecting (${s.reason})` : 'Connecting';
            };

            const buildRow = (key: string, section: Section): HTMLElement => {
                const l = catalog.get(key);
                const vm = venueMeta(key.slice(0, key.indexOf(':')));
                const m = metrics(key);
                const sym = l?.symbol ?? key.slice(key.indexOf(':') + 1);
                const kindShort = l ? (l.kind === 'spot' ? 'Spot' : l.kind === 'perpetual' ? 'Perp' : formatDate(l.expiresAt)) : vm.short;
                const name = el('div', { class: 'cd-wl-td cd-wl-name' }, [
                    iconEl(l?.base ?? sym, 20),
                    el('div', { class: 'cd-wl-name-text' }, [
                        el('div', { class: 'cd-wl-sym' }, [sym]),
                        el('div', { class: 'cd-wl-sub' }, [
                            el('span', { class: `cd-dot ${statusDot(key)}`, title: statusText(key) }),
                            el('span', { class: `cd-xch-text cd-xch-${vm.exchange}` }, [vm.exchangeName]),
                            ` ${kindShort}`,
                        ]),
                    ]),
                ]);
                const delisted = !l && catalog.loadedVenues() === catalog.venues.length;
                const row = el(
                    'div',
                    {
                        class: `cd-wl-row${key === selected ? ' cd-selected' : ''}${key === shown() ? ' cd-current' : ''}${delisted ? ' cd-delisted' : ''}`,
                        role: 'row',
                        'data-key': key,
                        draggable: sorting() ? 'false' : 'true',
                        title: `${sym} · ${venueTitle(vm.id)}${l ? ` · ${kindLabel(l)}` : ''}${delisted ? ' · not listed by the exchange any more' : ''}`,
                    },
                    [name, ...view.cols.map((c) => cell(key, c, m, l))],
                );
                row.style.gridTemplateColumns = gridTemplate();
                row.addEventListener('click', () => {
                    scroller.focus({ preventScroll: true });
                    select(key, true);
                });
                row.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    select(key, false);
                    rowMenu(key, { x: e.clientX, y: e.clientY });
                });
                row.addEventListener('dragstart', (e) => {
                    e.dataTransfer?.setData('application/x-cd-key', key);
                    row.classList.add('cd-dragging');
                });
                row.addEventListener('dragend', () => row.classList.remove('cd-dragging'));
                row.addEventListener('dragover', (e) => {
                    if (sorting()) return;
                    e.preventDefault();
                    const r = row.getBoundingClientRect();
                    const before = e.clientY < r.top + r.height / 2;
                    row.classList.toggle('cd-drop-before', before);
                    row.classList.toggle('cd-drop-after', !before);
                });
                row.addEventListener('dragleave', () => row.classList.remove('cd-drop-before', 'cd-drop-after'));
                row.addEventListener('drop', (e) => {
                    e.preventDefault();
                    const before = row.classList.contains('cd-drop-before');
                    row.classList.remove('cd-drop-before', 'cd-drop-after');
                    const moved = e.dataTransfer?.getData('application/x-cd-key');
                    if (!moved || moved === key) return;
                    const idx = section.items.indexOf(key);
                    store.place(moved, section.id, before ? idx : idx + 1);
                });
                rowEls.set(key, row);
                return row;
            };

            const flashes: [HTMLElement, string][] = [];
            let flashQueued = false;
            const updateRow = (key: string): void => {
                const row = rowEls.get(key);
                if (!row) return;
                const l = catalog.get(key);
                const m = metrics(key);
                view.cols.forEach((c, i) => {
                    const old = row.children[i + 1] as HTMLElement | undefined;
                    if (!old) return;
                    const fresh = cell(key, c, m, l);
                    // Patch the existing cell in place: replacing nodes for hundreds of rows
                    // a second grows the webview's memory.
                    if (c === 'range') {
                        const od = old.querySelector<HTMLElement>('.cd-range-dot');
                        const nd = fresh.querySelector<HTMLElement>('.cd-range-dot');
                        if (od && nd) {
                            od.style.left = nd.style.left;
                            old.title = fresh.title;
                        } else old.replaceWith(fresh);
                        return;
                    }
                    if (old.textContent === fresh.textContent && old.className === fresh.className && old.title === fresh.title) return;
                    let tick = '';
                    if (c === 'last' && m && old.textContent && old.textContent !== fresh.textContent) {
                        const prev = Number(old.textContent.replace(/,/g, ''));
                        if (m.last !== prev) tick = m.last > prev ? 'cd-tick-up' : 'cd-tick-down';
                    }
                    if (old.firstElementChild || fresh.firstElementChild) {
                        old.replaceWith(fresh);
                        return;
                    }
                    old.className = fresh.className;
                    old.title = fresh.title;
                    old.textContent = fresh.textContent;
                    if (tick) flashes.push([old, tick]);
                });
                if (flashes.length && !flashQueued) {
                    flashQueued = true;
                    // The class is re-added a frame later so the animation restarts.
                    requestAnimationFrame(() => {
                        flashQueued = false;
                        for (const [n, t] of flashes.splice(0)) n.classList.add(t);
                    });
                }
                const dot = row.querySelector<HTMLElement>('.cd-dot');
                if (dot) {
                    dot.className = `cd-dot ${statusDot(key)}`;
                    dot.title = statusText(key);
                }
            };

            const sectionHeader = (s: Section, count: number, shown: number): HTMLElement => {
                const h = el('div', { class: 'cd-wl-section', role: 'row', 'aria-expanded': String(!s.collapsed) }, [
                    el('span', { class: 'cd-caret' }, [s.collapsed ? '▸' : '▾']),
                    el('span', { class: 'cd-wl-section-name' }, [s.name || 'Unsorted']),
                    el('span', { class: 'cd-wl-count' }, [shown === count ? String(count) : `${shown} of ${count}`]),
                ]);
                h.addEventListener('click', () => store.toggleSection(s.id));
                h.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    const i = store.active.sections.indexOf(s);
                    showMenu({ x: e.clientX, y: e.clientY }, [
                        { label: s.collapsed ? 'Expand' : 'Collapse', action: () => store.toggleSection(s.id) },
                        { label: 'Rename section…', action: () => ask(h, 'Rename section', s.name, (n) => store.renameSection(s.id, n)) },
                        { label: 'Move section up', disabled: i === 0, action: () => store.moveSection(s.id, -1) },
                        { label: 'Move section down', disabled: i === store.active.sections.length - 1, action: () => store.moveSection(s.id, 1) },
                        { label: '', sep: true },
                        { label: 'Delete section (keeps its instruments)', danger: true, disabled: store.active.sections.length <= 1, action: () => store.deleteSection(s.id) },
                    ], root);
                });
                h.addEventListener('dragover', (e) => {
                    if (!sorting()) e.preventDefault();
                });
                h.addEventListener('drop', (e) => {
                    e.preventDefault();
                    const moved = e.dataTransfer?.getData('application/x-cd-key');
                    if (moved) store.place(moved, s.id, s.items.length);
                });
                return h;
            };

            const renderBody = (): void => {
                rowEls.clear();
                const keepScroll = scroller.scrollTop;
                clear(scroller);
                order = [];
                const list = store.active;
                const total = store.itemsOf().length;
                const named = list.sections.length > 1 || list.sections.some((s) => s.name);
                for (const s of list.sections) {
                    const items = arrange(s.items);
                    if (named && (s.items.length > 0 || s.name)) scroller.append(sectionHeader(s, s.items.length, items.length));
                    if (s.collapsed && named) continue;
                    for (const key of items) {
                        scroller.append(buildRow(key, s));
                        order.push(key);
                    }
                }
                if (total === 0) {
                    const add = el('button', { type: 'button', class: 'cd-btn cd-primary' }, ['Add instruments']);
                    add.addEventListener('click', () => search().openForWatchlist());
                    scroller.append(el('div', { class: 'cd-wl-empty' }, [el('p', {}, [`“${list.name}” is empty.`]), add, el('p', { class: 'cd-muted' }, ['Tip: in symbol search, Shift+Enter adds the highlighted instrument without changing the chart.'])]));
                } else if (order.length === 0 && !list.sections.every((s) => s.collapsed)) {
                    scroller.append(
                        el('div', { class: 'cd-wl-empty cd-muted' }, [
                            view.filter === 'gainers' ? 'Nothing on this list is up since the UTC-day open (or quotes are still loading).' : view.filter === 'losers' ? 'Nothing on this list is down since the UTC-day open (or quotes are still loading).' : 'No instrument matches the filter.',
                        ]),
                    );
                }
                scroller.scrollTop = keepScroll;
                lastSorted = Date.now();
                renderFoot();
            };

            const renderFoot = (): void => {
                const items = store.itemsOf();
                let live = 0;
                let waiting = 0;
                for (const k of items) {
                    const s = statusOf(k)?.state;
                    if (s === 'live') live++;
                    else if (!refused.has(k)) waiting++;
                }
                clear(foot);
                foot.append(
                    el('span', {}, [`${items.length} instrument${items.length === 1 ? '' : 's'}`]),
                    el('span', { class: 'cd-muted' }, [!open ? 'paused' : waiting > 0 ? `${live} live · ${waiting} connecting` : `${live} live`, refused.size ? ` · ${refused.size} over stream limit` : '']),
                    el('span', { class: 'cd-muted cd-wl-foot-sort' }, [
                        view.sort === 'manual' && view.filter === 'all' ? 'Manual order' : `By ${view.sort === 'manual' ? 'Chg%' : view.sort === 'symbol' ? 'symbol' : COLUMNS.find((c) => c.id === view.sort)?.label}`,
                    ]),
                );
            };

            // ── selection & keyboard ──
            let chartTimer = 0;
            const select = (key: string, loadChart: boolean, debounce = 0): void => {
                const before = selected;
                selected = key;
                if (before !== key) {
                    if (before) rowEls.get(before)?.classList.remove('cd-selected');
                    rowEls.get(key)?.classList.add('cd-selected');
                    rowEls.get(key)?.scrollIntoView({ block: 'nearest' });
                    syncStreams();
                    renderDetails();
                }
                clearTimeout(chartTimer);
                if (loadChart) {
                    const go = (): void => {
                        if (shown() !== key) ctx.setSymbol(key);
                    };
                    if (debounce) chartTimer = window.setTimeout(go, debounce);
                    else go();
                }
            };

            const move = (delta: number): void => {
                if (!order.length) return;
                const i = selected ? order.indexOf(selected) : -1;
                const next = order[Math.max(0, Math.min(order.length - 1, i < 0 ? 0 : i + delta))]!;
                // Arrow keys browse; the chart follows after a short pause, so holding a key
                // does not load every instrument passed over.
                select(next, true, 220);
            };

            scroller.addEventListener('keydown', (e) => {
                const k = e.key;
                if (k === 'ArrowDown' || k === 'ArrowUp') {
                    if (e.altKey && selected && !sorting()) store.nudge(selected, k === 'ArrowDown' ? 1 : -1);
                    else move(k === 'ArrowDown' ? 1 : -1);
                } else if (k === 'PageDown' || k === 'PageUp') move(k === 'PageDown' ? 10 : -10);
                else if (k === 'Home' || k === 'End') move(k === 'Home' ? -1e6 : 1e6);
                else if (k === 'Enter' && selected) select(selected, true);
                else if (k === 'Delete' && selected && store.has(selected)) {
                    const i = order.indexOf(selected);
                    const rest = order.filter((x) => x !== selected);
                    store.remove(selected);
                    const next = rest[Math.min(i, rest.length - 1)];
                    if (next) select(next, false);
                } else if (k === 'ArrowLeft' || k === 'ArrowRight') {
                    const s = selected ? store.sectionOf(selected) : undefined;
                    if (s) store.toggleSection(s.id, k === 'ArrowLeft');
                } else if (k === '/') (header.querySelector('.cd-wl-find') as HTMLInputElement | null)?.focus();
                else if (k === 'Insert' || k === '+') search().openForWatchlist();
                else if (k === 'ContextMenu' && selected) {
                    const r = rowEls.get(selected)?.getBoundingClientRect();
                    if (r) rowMenu(selected, { x: r.left + 24, y: r.bottom });
                } else return;
                e.preventDefault();
                e.stopPropagation();
            });

            const rowMenu = (key: string, at: { x: number; y: number }): void => {
                const others = store.lists.filter((l) => l.id !== store.active.id);
                const here = store.sectionOf(key);
                const l = catalog.get(key);
                const peers = peersOf(key);
                const missing = peers.filter((p) => !store.has(p.key));
                showMenu(at, [
                    { label: 'Open on chart', hint: 'Enter', action: () => select(key, true) },
                    { label: 'Move up', hint: 'Alt+↑', disabled: sorting(), action: () => store.nudge(key, -1) },
                    { label: 'Move down', hint: 'Alt+↓', disabled: sorting(), action: () => store.nudge(key, 1) },
                    ...store.active.sections.filter((s) => s !== here && s.name).map((s) => ({ label: `Move to section “${s.name}”`, action: () => store.place(key, s.id, s.items.length) })),
                    ...others.map((o) => ({ label: `Copy to “${o.name}”`, disabled: store.has(key, o), action: () => store.copyTo(key, o.id) })),
                    ...others.map((o) => ({ label: `Move to “${o.name}”`, disabled: store.has(key, o), action: () => store.moveTo(key, o.id) })),
                    ...(peers.length
                        ? [
                              { label: '', sep: true },
                              { label: `Add ${l?.base ?? 'it'} on the other venues (${missing.length})`, disabled: missing.length === 0, action: () => missing.forEach((p) => store.add(p.key, store.active, here?.id)) },
                          ]
                        : []),
                    { label: '', sep: true },
                    { label: 'Remove from list', hint: 'Del', danger: true, action: () => store.remove(key) },
                ], root);
            };

            // ── details ──
            const kv = (k: string, v: string, cls = ''): HTMLElement[] => [el('div', { class: 'cd-kv' }, [el('span', { class: 'cd-muted' }, [k]), el('span', { class: `cd-num ${cls}` }, [v])])];
            const tickRow = (r: PriceRule, price: number): HTMLElement[] => {
                const t = tickText(r, price);
                const row = kv('Tick size', t.text);
                row[0]!.title = t.title;
                return row;
            };
            const renderDetails = (): void => {
                clear(details);
                details.hidden = !view.detailsOpen;
                splitter.hidden = !view.detailsOpen;
                details.style.height = `${view.detailsHeight}px`;
                if (!view.detailsOpen) return;
                const key = selected ?? shown();
                if (!key) {
                    details.append(el('div', { class: 'cd-muted cd-wl-empty' }, ['Select an instrument to see its details.']));
                    return;
                }
                const l = catalog.get(key);
                const vm = venueMeta(key.slice(0, key.indexOf(':')));
                const m = metrics(key);
                const sym = l?.symbol ?? key.slice(key.indexOf(':') + 1);
                const onList = store.has(key);
                const toggle = el('button', { type: 'button', class: 'cd-btn', title: onList ? `Remove from “${listName()}”` : `Add to “${listName()}”` }, [onList ? '★ On list' : '☆ Add']);
                toggle.addEventListener('click', () => (onList ? store.remove(key) : store.add(key)));
                const onChart = shown() === key;
                const openBtn = el('button', { type: 'button', class: 'cd-btn cd-primary', disabled: onChart }, [onChart ? 'On chart' : 'Open chart']);
                openBtn.addEventListener('click', () => ctx.setSymbol(key));
                details.append(
                    el('div', { class: 'cd-det-head' }, [
                        iconEl(l?.base ?? sym, 30),
                        el('div', { class: 'cd-det-title' }, [
                            el('div', { class: 'cd-det-sym' }, [sym, l ? el('span', { class: 'cd-det-kind' }, [kindLabel(l)]) : null]),
                            el('div', { class: 'cd-muted' }, [`${l ? `${l.base} / ${l.quote} · ` : ''}${venueTitle(vm.id)}`]),
                        ]),
                        el('div', { class: 'cd-det-actions' }, [toggle, openBtn]),
                    ]),
                );

                if (m) {
                    const up = !(m.pct < 0);
                    details.append(
                        el('div', { class: 'cd-det-price' }, [
                            el('span', { class: 'cd-det-last', title: LAST_TITLE(key) }, [formatPrice(key, m.last)]),
                            el('span', { class: `cd-det-chg ${Number.isFinite(m.pct) ? (up ? 'cd-up' : 'cd-down') : 'cd-muted'}` }, [
                                Number.isFinite(m.pct) ? `${Number.isFinite(m.chg) ? `${signedPrice(key, m.chg, m.last)}  ` : ''}${formatPct(m.pct)} 24h` : '24h change not published',
                            ]),
                        ]),
                    );
                    if (Number.isFinite(m.rangePos)) {
                        const span = m.high! - m.low! || 1;
                        const refPos = m.ref != null ? Math.min(1, Math.max(0, (m.ref - m.low!) / span)) : NaN;
                        details.append(
                            el('div', { class: 'cd-gauge', title: 'The exchange’s 24h range: the tick marks its 24h reference price, the dot the last price' }, [
                                el('div', { class: 'cd-gauge-track' }, [
                                    Number.isFinite(refPos)
                                        ? el('span', { class: `cd-gauge-fill ${up ? 'cd-up-bg' : 'cd-down-bg'}`, style: `left:${(Math.min(m.rangePos, refPos) * 100).toFixed(1)}%;width:${(Math.abs(m.rangePos - refPos) * 100).toFixed(1)}%` })
                                        : null,
                                    Number.isFinite(refPos) ? el('span', { class: 'cd-gauge-open', style: `left:${(refPos * 100).toFixed(1)}%` }) : null,
                                    el('span', { class: 'cd-gauge-dot', style: `left:${(m.rangePos * 100).toFixed(1)}%` }),
                                ]),
                                el('div', { class: 'cd-gauge-labels' }, [el('span', {}, [`L ${formatPrice(key, m.low!)}`]), el('span', { class: 'cd-muted' }, [`${Math.round(m.rangePos * 100)}% of the 24h range`]), el('span', {}, [`H ${formatPrice(key, m.high!)}`])]),
                            ]),
                        );
                    }
                    details.append(
                        el('div', { class: 'cd-det-grid' }, [
                            ...(m.ref != null ? kv(refLabel(key), formatPrice(key, m.ref)) : []),
                            ...(m.baseVolume != null ? kv('Volume 24h', `${compact(m.baseVolume)} ${l?.base ?? ''}`) : []),
                            ...(m.high != null ? kv('24h high', formatPrice(key, m.high)) : []),
                            ...(m.quoteVolume != null ? kv('Turnover 24h', turnoverText(l, m)) : []),
                            ...(m.low != null ? kv('24h low', formatPrice(key, m.low)) : []),
                            ...(l && l.kind !== 'spot' ? kv('Margin', marginLabel(l) ?? '—') : []),
                            ...(l?.priceRule ? tickRow(l.priceRule, m.last) : []),
                            ...(l?.expiresAt ? kv('Expires', formatDate(l.expiresAt)) : []),
                            ...(l?.listedAt ? kv('Listed', formatDate(l.listedAt)) : []),
                        ]),
                    );
                } else {
                    const s = statusOf(key);
                    details.append(el('div', { class: 'cd-muted cd-det-wait' }, [s?.state === 'reconnecting' ? `Ticker feed reconnecting (${s.reason})` : 'Loading quote…']));
                }

                // The same asset on other venues: compare exchanges at a glance.
                const peers = peersOf(key).slice(0, 8);
                if (peers.length) {
                    const ref = m?.last;
                    const table = el('div', { class: 'cd-det-peers' }, [
                        el('div', { class: 'cd-det-peers-title' }, [el('span', {}, [`${l?.base ?? ''} elsewhere`]), el('span', { class: 'cd-muted' }, ['Last']), el('span', { class: 'cd-muted' }, ['Chg%']), el('span', { class: 'cd-muted', title: 'Price difference against the selected instrument' }, ['Diff'])]),
                    ]);
                    for (const p of peers) {
                        const pm = metrics(p.key);
                        const pv = venueMeta(p.venue);
                        const diff = ref && pm ? pm.last / ref - 1 : NaN;
                        const r = el('div', { class: 'cd-det-peer', title: `${p.symbol} · ${venueTitle(p.venue)}. Click to open; Shift+click adds it to the list.` }, [
                            el('span', { class: 'cd-det-peer-name' }, [
                                el('span', { class: `cd-xch-text cd-xch-${pv.exchange}` }, [pv.exchangeName]),
                                ` ${p.kind === 'spot' ? 'Spot' : 'Perp'} `,
                                el('span', { class: 'cd-muted' }, [p.quote]),
                                store.has(p.key) ? el('span', { class: 'cd-muted' }, [' ★']) : null,
                            ]),
                            el('span', { class: 'cd-num' }, [pm ? formatPrice(p.key, pm.last) : '…']),
                            el('span', { class: `cd-num ${pm && Number.isFinite(pm.pct) ? (pm.pct >= 0 ? 'cd-up' : 'cd-down') : 'cd-muted'}` }, [pm && Number.isFinite(pm.pct) ? formatPct(pm.pct) : '—']),
                            el('span', { class: 'cd-num cd-muted' }, [Number.isFinite(diff) ? `${diff >= 0 ? '+' : ''}${(diff * 100).toFixed(2)}%` : '']),
                        ]);
                        r.addEventListener('click', (e) => (e.shiftKey ? store.add(p.key) : select(p.key, true)));
                        table.append(r);
                    }
                    details.append(table);
                }
            };

            splitter.addEventListener('mousedown', (e) => {
                e.preventDefault();
                const startY = e.clientY;
                const start = view.detailsHeight;
                const mv = (ev: MouseEvent): void => {
                    view.detailsHeight = Math.round(Math.max(120, Math.min(root.clientHeight - 160, start - (ev.clientY - startY))));
                    details.style.height = `${view.detailsHeight}px`;
                };
                const up = (): void => {
                    window.removeEventListener('mousemove', mv);
                    window.removeEventListener('mouseup', up);
                    saveView();
                };
                window.addEventListener('mousemove', mv);
                window.addEventListener('mouseup', up);
            });
            splitter.addEventListener('dblclick', () => {
                view.detailsOpen = false;
                saveView();
                renderDetails();
            });

            // ── live updates ──
            let detailsQueued = false;
            const onQuotes = (keys: Set<string>): void => {
                if (!open) return;
                // Sorted or filtered: re-rank at most every 2 s so rows do not jump under the pointer.
                if (sorting() && Date.now() - lastSorted > 2000) queueStructure();
                else for (const k of keys) updateRow(k);
                renderFoot();
                const sel = selected ?? shown();
                if (sel && !detailsQueued && (keys.has(sel) || peersOf(sel).some((p) => keys.has(p.key)))) {
                    detailsQueued = true;
                    setTimeout(() => {
                        detailsQueued = false;
                        renderDetails();
                    }, 1000);
                }
            };
            quoteListeners.add(onQuotes);

            const queueStructure = (): void => {
                if (structureQueued) return;
                structureQueued = true;
                requestAnimationFrame(() => {
                    structureQueued = false;
                    renderBody();
                });
            };

            const renderAll = (): void => {
                renderHeader();
                renderTabs();
                renderColHead();
                renderBody();
                renderDetails();
            };

            const offStore = store.on(() => {
                syncStreams();
                renderAll();
            });
            const offCatalog = catalog.on(() => {
                syncStreams();
                queueStructure();
            });
            const offDock = ctx.panels.onDidChange(() => {
                const now = ctx.panels.openId() === WATCHLIST_PANEL_ID;
                if (now !== open) {
                    open = now;
                    syncStreams();
                    if (open) renderAll();
                    else renderFoot();
                }
            });
            syncStreams();
            renderAll();
            let offMarket: (() => void) | null = null;
            const follow = (): void => {
                const cur = shown();
                for (const [k, r] of rowEls) r.classList.toggle('cd-current', k === cur);
                if (cur && cur !== selected) {
                    selected = cur;
                    for (const [k, r] of rowEls) r.classList.toggle('cd-selected', k === cur);
                    syncStreams();
                }
                renderDetails();
            };
            return {
                onChart: (c) => {
                    chart = c;
                    offMarket?.();
                    offMarket = c.on('market:changed', follow);
                    follow();
                },
                onOpen: () => {
                    open = true;
                    syncStreams();
                    renderAll();
                    scroller.focus({ preventScroll: true });
                },
                destroy: () => {
                    quoteListeners.delete(onQuotes);
                    offStore();
                    offCatalog();
                    offDock();
                    offMarket?.();
                    open = false;
                    syncStreams();
                },
            };
        },
    });
}
