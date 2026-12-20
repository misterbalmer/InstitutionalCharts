// Symbol search: every listed instrument of every connected exchange, narrowed by an
// exchange filter and a market-type filter that combine (and persist). Rows say what an
// instrument is (asset, quote, perpetual or expiry, margin) and where it trades, so the
// same ticker on two venues is never ambiguous. Enter opens it on the chart; Shift+Enter
// (or the row's +) adds it to the active watchlist and leaves the chart alone.
import { Dialog } from '@luxalgo/vela-ui/dialog';
import type { SymbolPickerLike, SymbolPickerOptions } from '@vela/widget/symbol-picker';
import type { MarketKind } from './ipc';
import type { Prefs } from './prefs';
import type { WatchlistStore } from './watchlist-store';
import { catalog, EXCHANGES, MARKET_KINDS, iconEl, kindLabel, marginLabel, search, venueMeta, type ExchangeId, type Listing } from './markets';
import { el, clear } from './dom';

const PAGE = 80;
const FILTER_KEY = 'search.filter';

type Mode = { kind: 'chart' } | { kind: 'pick'; onSelect: (symbol: string) => void } | { kind: 'watchlist' };

export class SymbolSearch implements SymbolPickerLike {
    private readonly dialog: Dialog;
    private readonly input: HTMLInputElement;
    private readonly exchBar = el('div', { class: 'cd-ss-chips', role: 'toolbar', 'aria-label': 'Exchange' });
    private readonly kindBar = el('div', { class: 'cd-ss-chips', role: 'toolbar', 'aria-label': 'Market type' });
    private readonly list = el('div', { class: 'cd-ss-list', role: 'listbox' });
    private readonly footer = el('div', { class: 'cd-ss-foot' });
    private readonly status = el('span', { class: 'cd-ss-count' });
    private exchanges = new Set<ExchangeId>();
    private kinds = new Set<MarketKind>();
    private rows: Listing[] = [];
    private shown = 0;
    private sel = 0;
    private mode: Mode = { kind: 'chart' };
    private seed = '';
    private queued = false;

    constructor(
        private readonly opts: SymbolPickerOptions,
        private readonly prefs: Prefs,
        private readonly watchlists: WatchlistStore,
    ) {
        const saved = prefs.json<{ exchanges?: string[]; kinds?: string[] }>(FILTER_KEY, {});
        for (const e of saved.exchanges ?? []) if (EXCHANGES.some((x) => x.id === e)) this.exchanges.add(e as ExchangeId);
        for (const k of saved.kinds ?? []) if (MARKET_KINDS.some((x) => x.id === k)) this.kinds.add(k as MarketKind);

        this.input = el('input', {
            class: 'cd-ss-input',
            type: 'text',
            spellcheck: 'false',
            autocomplete: 'off',
            placeholder: 'Search: BTC, ETH perp, SOL bybit, PEPE spot…',
            'aria-label': 'Search instruments',
        }) as HTMLInputElement;
        this.input.addEventListener('input', () => this.refresh());
        this.input.addEventListener('keydown', (e) => this.onKey(e));
        this.list.addEventListener('scroll', () => {
            if (this.list.scrollTop + this.list.clientHeight > this.list.scrollHeight - 160) this.grow();
        });
        catalog.on(() => {
            if (this.dialog.open) this.queueRefresh();
        });
        watchlists.on(() => {
            if (this.dialog.open) this.repaintMarks();
        });
        // Chips read the modifier of the click that hit them (Ctrl/⌘-click combines).
        for (const t of ['keydown', 'keyup', 'mousedown'] as const) window.addEventListener(t, this.trackMods, true);

        const head = el('div', { class: 'cd-ss-head' }, [
            el('div', { class: 'cd-ss-searchrow' }, [this.input]),
            el('div', { class: 'cd-ss-filters' }, [el('span', { class: 'cd-ss-label' }, ['Exchange']), this.exchBar]),
            el('div', { class: 'cd-ss-filters' }, [el('span', { class: 'cd-ss-label' }, ['Market']), this.kindBar]),
        ]);
        this.dialog = new Dialog({
            title: 'Symbol Search',
            host: opts.host,
            closeOnInteractOutside: true,
            flush: true,
            className: 'cd-ss',
            content: (body) => body.append(head, this.list, this.footer),
            onOpenChange: (open) => {
                if (open) {
                    this.input.value = this.seed;
                    this.seed = '';
                    this.renderChips();
                    this.refresh();
                    setTimeout(() => {
                        this.input.focus();
                        this.input.select();
                    }, 0);
                } else {
                    this.input.blur();
                    this.mode = { kind: 'chart' };
                }
                opts.onOpenChange?.(open);
            },
        });
    }

    // ── SymbolPickerLike ──
    open(initialQuery = '', o?: { onSelect?: (symbol: string) => void }): void {
        this.mode = o?.onSelect ? { kind: 'pick', onSelect: o.onSelect } : { kind: 'chart' };
        this.seed = initialQuery.replace(/^[a-z_]+:/, '');
        if (this.dialog.open) {
            this.input.value = this.seed;
            this.refresh();
            return;
        }
        this.dialog.show();
    }

    /** Open to add instruments to the active watchlist (Enter adds, the dialog stays open). */
    openForWatchlist(): void {
        this.open('');
        this.mode = { kind: 'watchlist' };
        this.renderFooter();
    }

    type(text: string): void {
        if (!this.isOpen) {
            this.open(text);
            return;
        }
        this.input.value += text;
        this.refresh();
    }

    close(): void {
        this.dialog.hide();
    }

    destroy(): void {
        this.dialog.destroy();
    }

    relabel(): void {}

    setSource(): void {
        // The catalogue (every venue's instrument list) is the source.
    }

    get isOpen(): boolean {
        return this.dialog.open;
    }

    get isPicking(): boolean {
        return this.mode.kind === 'pick';
    }

    // ── filters ──
    private saveFilter(): void {
        this.prefs.setJson(FILTER_KEY, { exchanges: [...this.exchanges], kinds: [...this.kinds] });
    }

    private renderChips(): void {
        const chip = (label: string, on: boolean, title: string, click: () => void): HTMLElement =>
            el('button', { type: 'button', class: 'cd-chip', 'aria-pressed': String(on), title, onclick: click }, [label]);
        clear(this.exchBar);
        this.exchBar.append(
            chip('All', this.exchanges.size === 0, 'Every exchange', () => this.setExchange(null)),
            ...EXCHANGES.map((x) =>
                chip(x.name, this.exchanges.has(x.id), catalog.venues.filter((v) => venueMeta(v.id).exchange === x.id && catalog.failed.has(v.id)).length ? `${x.name} (instrument list unavailable: check the connection)` : `Only ${x.name}`, () =>
                    this.setExchange(x.id),
                ),
            ),
        );
        clear(this.kindBar);
        this.kindBar.append(
            chip('All', this.kinds.size === 0, 'Every market type', () => this.setKind(null)),
            ...MARKET_KINDS.map((k) => chip(k.name, this.kinds.has(k.id), k.id === 'futures' ? 'Contracts with an expiry date' : k.id === 'perpetual' ? 'Perpetual swaps and contracts' : 'Spot pairs', () => this.setKind(k.id))),
        );
    }

    /** One exchange at a time from a click; Ctrl/⌘-click combines several. */
    private setExchange(id: ExchangeId | null, additive = this.modifierHeld): void {
        if (id === null) this.exchanges.clear();
        else if (additive) this.exchanges.has(id) ? this.exchanges.delete(id) : this.exchanges.add(id);
        else this.exchanges = this.exchanges.size === 1 && this.exchanges.has(id) ? new Set() : new Set([id]);
        this.saveFilter();
        this.renderChips();
        this.refresh();
        this.input.focus();
    }

    private setKind(id: MarketKind | null, additive = this.modifierHeld): void {
        if (id === null) this.kinds.clear();
        else if (additive) this.kinds.has(id) ? this.kinds.delete(id) : this.kinds.add(id);
        else this.kinds = this.kinds.size === 1 && this.kinds.has(id) ? new Set() : new Set([id]);
        this.saveFilter();
        this.renderChips();
        this.refresh();
        this.input.focus();
    }

    private modifierHeld = false;
    private readonly trackMods = (e: KeyboardEvent | MouseEvent): void => {
        this.modifierHeld = e.ctrlKey || e.metaKey;
    };

    /** Tab / Shift+Tab step the market / exchange filter through All → each → All. */
    private cycle<T extends string>(ids: readonly T[], current: Set<T>): Set<T> {
        if (current.size !== 1) return new Set([ids[0]!]);
        const i = ids.indexOf([...current][0]!);
        return i + 1 >= ids.length ? new Set() : new Set([ids[i + 1]!]);
    }

    // ── results ──
    private queueRefresh(): void {
        if (this.queued) return;
        this.queued = true;
        requestAnimationFrame(() => {
            this.queued = false;
            this.renderChips();
            this.refresh(true);
        });
    }

    private refresh(keepSelection = false): void {
        const prevKey = keepSelection ? this.rows[this.sel]?.key : undefined;
        this.rows = search(catalog.all(), this.input.value, { exchanges: this.exchanges, kinds: this.kinds }, 2000);
        this.sel = prevKey ? Math.max(0, this.rows.findIndex((r) => r.key === prevKey)) : 0;
        this.shown = 0;
        clear(this.list);
        this.list.scrollTop = 0;
        if (this.rows.length === 0) {
            const loading = catalog.loadedVenues() < catalog.venues.length && catalog.failed.size < catalog.venues.length;
            this.list.append(
                el('div', { class: 'cd-ss-empty' }, [
                    catalog.size === 0
                        ? catalog.failed.size > 0 && !loading
                            ? 'Instrument lists could not be loaded. Check the connection; the search fills in as soon as exchanges answer.'
                            : 'Loading instrument lists…'
                        : this.exchanges.size || this.kinds.size
                          ? 'No instrument matches with these filters. Try All.'
                          : 'No instrument matches.',
                ]),
            );
        }
        this.grow();
        this.renderFooter();
        this.highlight();
    }

    private grow(): void {
        const end = Math.min(this.rows.length, this.shown + PAGE);
        const frag = document.createDocumentFragment();
        for (let i = this.shown; i < end; i++) frag.append(this.row(this.rows[i]!, i));
        this.list.append(frag);
        this.shown = end;
    }

    private row(l: Listing, i: number): HTMLElement {
        const m = venueMeta(l.venue);
        const margin = marginLabel(l);
        const on = this.watchlists.has(l.key);
        const add = el(
            'button',
            {
                type: 'button',
                class: `cd-ss-add${on ? ' cd-on' : ''}`,
                title: on ? `On “${this.watchlists.active.name}” (click to remove)` : `Add to “${this.watchlists.active.name}” (Shift+Enter)`,
                'aria-label': on ? 'Remove from watchlist' : 'Add to watchlist',
            },
            [on ? '✓' : '+'],
        );
        add.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleWatch(l);
        });
        const r = el('div', { class: 'cd-ss-row', role: 'option', 'data-i': String(i), 'data-key': l.key }, [
            iconEl(l.base, 26),
            el('div', { class: 'cd-ss-main' }, [
                el('div', { class: 'cd-ss-sym' }, [l.symbol, l.kind === 'futures' && l.expiresAt ? el('span', { class: 'cd-ss-tag' }, ['expiry']) : null]),
                el('div', { class: 'cd-ss-desc' }, [`${l.base} / ${l.quote} · ${kindLabel(l)}${margin ? ` · ${margin}` : ''}`]),
            ]),
            el('div', { class: 'cd-ss-venue' }, [el('span', { class: `cd-xch cd-xch-${m.exchange}` }, [m.exchangeName]), el('span', { class: 'cd-ss-product' }, [m.product])]),
            add,
        ]);
        r.addEventListener('mousemove', () => {
            if (this.sel !== i) {
                this.sel = i;
                this.highlight(false);
            }
        });
        r.addEventListener('click', (e) => (e.shiftKey ? this.toggleWatch(l) : this.choose(l)));
        return r;
    }

    private repaintMarks(): void {
        for (const node of this.list.querySelectorAll<HTMLElement>('.cd-ss-row')) {
            const key = node.dataset.key!;
            const btn = node.querySelector<HTMLElement>('.cd-ss-add');
            if (!btn) continue;
            const on = this.watchlists.has(key);
            btn.classList.toggle('cd-on', on);
            btn.textContent = on ? '✓' : '+';
        }
        this.renderFooter();
    }

    private highlight(scroll = true): void {
        for (const n of this.list.querySelectorAll('.cd-ss-row[aria-selected="true"]')) n.removeAttribute('aria-selected');
        while (this.sel >= this.shown && this.shown < this.rows.length) this.grow();
        const node = this.list.querySelector<HTMLElement>(`.cd-ss-row[data-i="${this.sel}"]`);
        if (!node) return;
        node.setAttribute('aria-selected', 'true');
        if (scroll) node.scrollIntoView({ block: 'nearest' });
    }

    private renderFooter(): void {
        clear(this.footer);
        const wl = this.watchlists.active.name;
        const k = (key: string, what: string): HTMLElement => el('span', { class: 'cd-hint' }, [el('kbd', {}, [key]), what]);
        this.status.textContent =
            this.rows.length === 0 ? '' : `${this.rows.length >= 2000 ? '2,000+' : this.rows.length.toLocaleString('en-US')} instrument${this.rows.length === 1 ? '' : 's'}`;
        const hints: Array<HTMLElement | null> = [
            k('↑↓', 'Navigate'),
            this.mode.kind === 'watchlist' ? k('↵', `Add to “${wl}”`) : k('↵', this.mode.kind === 'pick' ? 'Select' : 'Open chart'),
            this.mode.kind === 'chart' ? k('⇧↵', `Add to “${wl}”`) : null,
            k('Tab', 'Market'),
            k('⇧Tab', 'Exchange'),
            k('Esc', 'Close'),
            this.status,
        ];
        this.footer.append(...hints.filter((h): h is HTMLElement => h != null));
    }

    private onKey(e: KeyboardEvent): void {
        const n = this.rows.length;
        switch (e.key) {
            case 'ArrowDown':
            case 'ArrowUp': {
                e.preventDefault();
                if (n === 0) return;
                this.sel = (this.sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
                this.highlight();
                return;
            }
            case 'PageDown':
            case 'PageUp': {
                e.preventDefault();
                if (n === 0) return;
                this.sel = Math.max(0, Math.min(n - 1, this.sel + (e.key === 'PageDown' ? 10 : -10)));
                this.highlight();
                return;
            }
            case 'Enter': {
                e.preventDefault();
                const l = this.rows[this.sel];
                if (!l) return;
                if (e.shiftKey || this.mode.kind === 'watchlist') this.toggleWatch(l, true);
                else this.choose(l);
                return;
            }
            case 'Tab': {
                e.preventDefault();
                if (e.shiftKey) this.exchanges = this.cycle(EXCHANGES.map((x) => x.id), this.exchanges);
                else this.kinds = this.cycle(MARKET_KINDS.map((x) => x.id), this.kinds);
                this.saveFilter();
                this.renderChips();
                this.refresh();
                return;
            }
            case 'Escape':
                e.preventDefault();
                this.close();
                return;
        }
    }

    private toggleWatch(l: Listing, addOnly = false): void {
        const name = this.watchlists.active.name;
        if (this.watchlists.has(l.key)) {
            if (addOnly) {
                this.flash(`${l.symbol} is already on “${name}”`);
                return;
            }
            this.watchlists.remove(l.key);
            this.flash(`Removed ${l.symbol} (${venueMeta(l.venue).exchangeName}) from “${name}”`);
        } else {
            this.watchlists.add(l.key);
            this.flash(`Added ${l.symbol} (${venueMeta(l.venue).exchangeName} ${venueMeta(l.venue).short}) to “${name}”`);
        }
    }

    private flashTimer = 0;
    private flash(text: string): void {
        this.status.textContent = text;
        this.status.classList.add('cd-flash');
        clearTimeout(this.flashTimer);
        this.flashTimer = window.setTimeout(() => {
            this.status.classList.remove('cd-flash');
            this.renderFooter();
        }, 1800);
    }

    private choose(l: Listing): void {
        const mode = this.mode;
        this.close();
        if (mode.kind === 'pick') mode.onSelect(l.key);
        else if (mode.kind === 'watchlist') this.watchlists.add(l.key);
        else this.opts.onSelect(l.key);
    }
}
