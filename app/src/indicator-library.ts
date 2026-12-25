// The indicator library: replaces the topbar's Indicators picker. It browses the chart's
// built-in indicators by family (trend, momentum, volatility…) and searches names,
// abbreviations and concepts ("overbought", "stop loss", "squeeze"). It also holds
// favourites, recently used indicators, and the indicators on the chart (settings, hide,
// remove). Every row comes from the chart's own catalogue, so everything shown can be added.
import { Dialog } from '@luxalgo/vela-ui/dialog';
import { registerWidgetAction } from '@vela/plugin';
import type { WidgetContext } from '@vela/widget/contributions';
import type { Vela } from '@vela/Vela';
import type { IndicatorHandle } from '@vela/core/IndicatorHandle';
import type { NativeIndicatorInfo } from '@vela/core/native-indicators/NativeIndicator';
import type { Prefs } from './prefs';
import { LANGUAGE, studyManifest } from './indicators/engine';
import { FAMILIES, metaOf, type FamilyId, type IndicatorMeta } from './indicator-catalog';
import { el, clear } from './dom';

const FAV_KEY = 'indicators.favorites';
const RECENT_KEY = 'indicators.recent';
const RECENT_MAX = 12;

type Nav = { kind: 'all' } | { kind: 'active' } | { kind: 'favorites' } | { kind: 'recent' } | { kind: 'family'; id: FamilyId };

interface Entry {
    info: NativeIndicatorInfo;
    meta: IndicatorMeta;
}

const PANE_LABEL = { price: 'On price', own: 'Own pane' } as const;

/** `addStudy` puts one of the app's own indicators on the active chart, through the shell. */
export function registerIndicatorLibrary(prefs: Prefs, addStudy: (title: string) => void): void {
    let lib: IndicatorLibrary | null = null;
    registerWidgetAction({
        id: 'indicators',
        target: 'topbar',
        align: 'left',
        icon: 'indicators',
        label: 'Indicators',
        mobile: 'bar',
        run: (ctx) => {
            // `ctx.host` is the widget's themed root: a dialog mounted elsewhere sits outside
            // the theme's variables (see WidgetContext.host).
            lib ??= new IndicatorLibrary(prefs, ctx.host, addStudy);
            lib.open(ctx);
        },
    });
}

export class IndicatorLibrary {
    private readonly dialog: Dialog;
    private readonly input = el('input', { class: 'cd-il-search', type: 'search', placeholder: 'Search indicators, abbreviations or concepts (e.g. overbought, squeeze, stop loss)', 'aria-label': 'Search indicators', spellcheck: 'false' }) as HTMLInputElement;
    private readonly nav = el('nav', { class: 'cd-il-nav', 'aria-label': 'Indicator categories' });
    private readonly list = el('div', { class: 'cd-il-list', role: 'listbox' });
    private readonly detail = el('div', { class: 'cd-il-detail' });
    private readonly foot = el('div', { class: 'cd-il-foot' });
    private ctx: WidgetContext | null = null;
    private entries: Entry[] = [];
    private where: Nav = { kind: 'all' };
    private rows: Entry[] = [];
    private sel = 0;
    private favorites: string[];
    private recent: string[];
    private offChart: (() => void) | null = null;

    constructor(
        private readonly prefs: Prefs,
        host: HTMLElement,
        private readonly addStudy: (title: string) => void,
    ) {
        this.favorites = prefs.json<string[]>(FAV_KEY, []).filter((x) => typeof x === 'string');
        this.recent = prefs.json<string[]>(RECENT_KEY, []).filter((x) => typeof x === 'string');
        this.input.addEventListener('input', () => {
            this.sel = 0;
            this.renderList();
        });
        this.input.addEventListener('keydown', (e) => this.onKey(e));
        this.list.addEventListener('keydown', (e) => this.onKey(e));
        const body = el('div', { class: 'cd-il-body' }, [this.nav, this.list, this.detail]);
        this.dialog = new Dialog({
            title: 'Indicators',
            host,
            flush: true,
            closeOnInteractOutside: true,
            className: 'cd-il',
            content: (b) => b.append(el('div', { class: 'cd-il-top' }, [this.input]), body, this.foot),
            onOpenChange: (open) => {
                if (!open) {
                    this.offChart?.();
                    this.offChart = null;
                }
            },
        });
        this.renderFoot();
    }

    private get chart(): Vela | null {
        return this.ctx?.chart ?? null;
    }

    async open(ctx: WidgetContext): Promise<void> {
        this.ctx = ctx;
        this.input.value = '';
        this.sel = 0;
        this.dialog.show();
        await this.reload();
        const chart = ctx.chart;
        this.offChart?.();
        const offs = [chart.on('indicator:added', () => void this.reload()), chart.on('indicator:removed', () => void this.reload()), chart.on('market:changed', () => void this.reload())];
        this.offChart = () => offs.forEach((o) => o());
        setTimeout(() => this.input.focus(), 0);
    }

    private async reload(): Promise<void> {
        const chart = this.chart;
        if (!chart) return;
        const natives = await chart.availableNativeIndicators();
        const studies = studyManifest().map((s): NativeIndicatorInfo => ({ type: s.script, title: s.name, supported: true, present: this.onChart(s.script).length > 0, multiInstance: true }));
        this.entries = [...natives, ...studies].map((info) => ({ info, meta: metaOf(info.type) })).sort((a, b) => a.info.title.localeCompare(b.info.title));
        this.renderNav();
        this.renderList();
    }

    /** The instances of a built-in indicator, Vela's or the app's own, on the chart. */
    private onChart(type: string): IndicatorHandle[] {
        return (this.chart?.indicators() ?? []).filter((h) => h.nativeType === type || (h.language === LANGUAGE && h.source === type));
    }

    // ── navigation ──
    private count(n: Nav): number {
        return this.filterNav(n).length;
    }

    private filterNav(n: Nav): Entry[] {
        switch (n.kind) {
            case 'all':
                return this.entries;
            case 'active':
                return this.entries.filter((e) => e.info.present);
            case 'favorites':
                return this.favorites.map((t) => this.entries.find((e) => e.info.type === t)).filter((e): e is Entry => !!e);
            case 'recent':
                return this.recent.map((t) => this.entries.find((e) => e.info.type === t)).filter((e): e is Entry => !!e);
            case 'family':
                return this.entries.filter((e) => e.meta.family === n.id || e.meta.also?.includes(n.id));
        }
    }

    private renderNav(): void {
        clear(this.nav);
        const item = (n: Nav, label: string, title = ''): HTMLElement | null => {
            const c = this.count(n);
            const always = n.kind === 'all' || n.kind === 'favorites' || n.kind === 'active';
            if (!always && c === 0) return null; // no empty categories
            const on = JSON.stringify(n) === JSON.stringify(this.where);
            const b = el('button', { type: 'button', class: 'cd-il-nav-item', 'aria-current': String(on), title }, [el('span', {}, [label]), el('span', { class: 'cd-il-nav-count' }, [String(c)])]);
            b.addEventListener('click', () => {
                this.where = n;
                this.input.value = '';
                this.sel = 0;
                this.renderNav();
                this.renderList();
                this.input.focus();
            });
            return b;
        };
        const nodes: Array<HTMLElement | null> = [
            item({ kind: 'active' }, 'On chart', 'Indicators on this chart'),
            item({ kind: 'favorites' }, '★ Favorites'),
            item({ kind: 'recent' }, 'Recently used'),
            item({ kind: 'all' }, 'All built-in'),
            el('div', { class: 'cd-il-nav-title' }, ['Families']),
            ...FAMILIES.map((f) => item({ kind: 'family', id: f.id }, f.name, f.blurb)),
        ];
        this.nav.append(...nodes.filter((x): x is HTMLElement => x != null));
    }

    // ── search & list ──
    private search(q: string): Entry[] {
        const words = q.toLowerCase().split(/\s+/).filter(Boolean);
        const scored: Array<[number, Entry]> = [];
        for (const e of this.entries) {
            const title = e.info.title.toLowerCase();
            const abbr = e.meta.abbr?.toLowerCase() ?? '';
            const fams = [e.meta.family, ...(e.meta.also ?? [])].map((f) => FAMILIES.find((x) => x.id === f)!.name.toLowerCase());
            let score = 0;
            let ok = true;
            for (const w of words) {
                let s = 0;
                if (abbr === w) s = 100;
                else if (title === w) s = 95;
                else if (title.startsWith(w) || abbr.startsWith(w)) s = 70;
                else if (title.split(/[\s/-]+/).some((t) => t.startsWith(w))) s = 55;
                else if (e.meta.tags.some((t) => t === w)) s = 45;
                else if (e.meta.tags.some((t) => t.includes(w))) s = 35;
                else if (fams.some((f) => f.startsWith(w))) s = 30;
                else if (title.includes(w)) s = 25;
                else if (e.meta.about.toLowerCase().includes(w)) s = 12;
                if (!s) {
                    ok = false;
                    break;
                }
                score += s;
            }
            if (ok) scored.push([score + (fams[0]?.startsWith(words[0] ?? '\0') ? 5 : 0), e]);
        }
        return scored.sort((a, b) => b[0] - a[0] || a[1].info.title.localeCompare(b[1].info.title)).map((x) => x[1]);
    }

    private renderList(): void {
        const q = this.input.value.trim();
        this.rows = q ? this.search(q) : this.filterNav(this.where);
        if (this.sel >= this.rows.length) this.sel = Math.max(0, this.rows.length - 1);
        clear(this.list);
        const heading = q ? `Results for “${q}”` : this.where.kind === 'family' ? FAMILIES.find((f) => this.where.kind === 'family' && f.id === this.where.id)!.name : this.where.kind === 'active' ? 'On chart' : this.where.kind === 'favorites' ? 'Favorites' : this.where.kind === 'recent' ? 'Recently used' : 'All built-in indicators';
        const blurb = !q && this.where.kind === 'family' ? FAMILIES.find((f) => this.where.kind === 'family' && f.id === this.where.id)!.blurb : '';
        this.list.append(...[el('div', { class: 'cd-il-heading' }, [el('span', {}, [heading]), el('span', { class: 'cd-muted' }, [` ${this.rows.length}`])]), blurb ? el('div', { class: 'cd-il-blurb cd-muted' }, [blurb]) : null].filter((x): x is HTMLElement => x != null));
        if (!this.rows.length) {
            this.list.append(
                el('div', { class: 'cd-il-empty cd-muted' }, [
                    q ? 'No indicator matches. Try a concept (trend, momentum, volume, overbought) or an abbreviation (RSI, ATR).' : this.where.kind === 'favorites' ? 'No favourites yet. Press ☆ on an indicator (or Ctrl+F) to keep it here.' : this.where.kind === 'active' ? 'No indicator on this chart.' : 'Nothing here yet.',
                ]),
            );
        }
        this.rows.forEach((e, i) => this.list.append(this.row(e, i)));
        this.highlight();
    }

    private row(e: Entry, i: number): HTMLElement {
        const fav = this.favorites.includes(e.info.type);
        const star = el('button', { type: 'button', class: `cd-il-star${fav ? ' cd-on' : ''}`, title: fav ? 'Remove from favourites' : 'Add to favourites', 'aria-label': 'Favourite' }, [fav ? '★' : '☆']);
        star.addEventListener('click', (ev) => {
            ev.stopPropagation();
            this.toggleFav(e.info.type);
        });
        const r = el('div', { class: `cd-il-row${e.info.supported ? '' : ' cd-disabled'}`, role: 'option', 'data-i': String(i) }, [
            el('div', { class: 'cd-il-row-main' }, [
                el('div', { class: 'cd-il-row-title' }, [
                    e.info.title,
                    e.meta.abbr && e.meta.abbr.toLowerCase() !== e.info.title.toLowerCase() ? el('span', { class: 'cd-il-abbr' }, [e.meta.abbr]) : null,
                    e.info.present ? el('span', { class: 'cd-il-badge' }, ['on chart']) : null,
                ]),
                el('div', { class: 'cd-il-row-sub cd-muted' }, [`${FAMILIES.find((f) => f.id === e.meta.family)!.name} · ${PANE_LABEL[e.meta.pane]}`]),
            ]),
            star,
        ]);
        r.addEventListener('mousemove', () => {
            if (this.sel !== i) {
                this.sel = i;
                this.highlight(false);
            }
        });
        r.addEventListener('click', () => {
            this.sel = i;
            this.highlight(false);
        });
        r.addEventListener('dblclick', () => this.add(e, false));
        return r;
    }

    private highlight(scroll = true): void {
        for (const n of this.list.querySelectorAll('.cd-il-row[aria-selected="true"]')) n.removeAttribute('aria-selected');
        const node = this.list.querySelector<HTMLElement>(`.cd-il-row[data-i="${this.sel}"]`);
        if (node) {
            node.setAttribute('aria-selected', 'true');
            if (scroll) node.scrollIntoView({ block: 'nearest' });
        }
        this.renderDetail();
    }

    private renderDetail(): void {
        clear(this.detail);
        const e = this.rows[this.sel];
        if (!e) {
            this.detail.append(el('div', { class: 'cd-muted cd-il-empty' }, ['Select an indicator to read what it measures.']));
            return;
        }
        const chart = this.chart;
        const handles = this.onChart(e.info.type);
        const fav = this.favorites.includes(e.info.type);
        const fams = [e.meta.family, ...(e.meta.also ?? [])].map((f) => FAMILIES.find((x) => x.id === f)!.name);
        const canAdd = e.info.supported && (!e.info.present || e.info.multiInstance);
        const add = el('button', { type: 'button', class: 'cd-btn cd-primary', disabled: !canAdd }, [e.info.present && !e.info.multiInstance ? 'On chart' : e.info.present ? 'Add another' : 'Add to chart']);
        add.addEventListener('click', () => this.add(e, false));
        const favBtn = el('button', { type: 'button', class: 'cd-btn' }, [fav ? '★ Favorite' : '☆ Favorite']);
        favBtn.addEventListener('click', () => this.toggleFav(e.info.type));
        const parts: Array<HTMLElement | null> = [
            el('div', { class: 'cd-il-detail-title' }, [e.info.title, e.info.beta ? el('span', { class: 'cd-il-badge' }, ['beta']) : null]),
            el('div', { class: 'cd-il-chips' }, [...fams.map((f) => el('span', { class: 'cd-il-chip' }, [f])), el('span', { class: 'cd-il-chip cd-il-chip-pane' }, [PANE_LABEL[e.meta.pane]])]),
            el('p', { class: 'cd-il-about' }, [e.meta.about || 'A built-in study of the chart.']),
            !e.info.supported ? el('p', { class: 'cd-il-warn' }, ['Needs data this instrument does not provide.']) : null,
            e.meta.tags.length ? el('div', { class: 'cd-il-tags cd-muted' }, [`Also found by: ${[e.meta.abbr, ...e.meta.tags].filter(Boolean).join(', ')}`]) : null,
            el('div', { class: 'cd-il-detail-actions' }, [add, favBtn]),
        ];
        this.detail.append(...parts.filter((x): x is HTMLElement => x != null));
        if (handles.length) {
            const box = el('div', { class: 'cd-il-instances' }, [el('div', { class: 'cd-il-nav-title' }, ['On this chart'])]);
            handles.forEach((h, i) => {
                const settings = el('button', { type: 'button', class: 'cd-btn', title: 'Inputs and style' }, ['Settings']);
                settings.addEventListener('click', () => {
                    this.dialog.hide();
                    chart?.renderer.openIndicatorSettings(h.id);
                });
                const vis = el('button', { type: 'button', class: 'cd-btn' }, [h.visible ? 'Hide' : 'Show']);
                vis.addEventListener('click', () => {
                    h.setVisible(!h.visible);
                    this.renderDetail();
                });
                const rm = el('button', { type: 'button', class: 'cd-btn cd-danger' }, ['Remove']);
                rm.addEventListener('click', () => h.remove());
                box.append(el('div', { class: 'cd-il-instance' }, [el('span', {}, [handles.length > 1 ? `${h.title} #${i + 1}` : h.title]), settings, vis, rm]));
            });
            this.detail.append(box);
        }
    }

    private renderFoot(): void {
        const k = (key: string, what: string): HTMLElement => el('span', { class: 'cd-hint' }, [el('kbd', {}, [key]), what]);
        this.foot.append(k('↑↓', 'Browse'), k('↵', 'Add'), k('⇧↵', 'Add, keep open'), k('Ctrl F', 'Favorite'), k('Del', 'Remove from chart'), k('Esc', 'Close'));
    }

    private onKey(e: KeyboardEvent): void {
        const n = this.rows.length;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (!n) return;
            this.sel = (this.sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
            this.highlight();
        } else if (e.key === 'Enter') {
            e.preventDefault();
            const r = this.rows[this.sel];
            if (r) this.add(r, e.shiftKey);
        } else if ((e.key === 'f' || e.key === 'F') && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            const r = this.rows[this.sel];
            if (r) this.toggleFav(r.info.type);
        } else if (e.key === 'Delete' && !this.input.value) {
            const r = this.rows[this.sel];
            const h = r && this.onChart(r.info.type).pop();
            if (h) {
                e.preventDefault();
                h.remove();
            }
        } else if (e.key === 'Escape') {
            e.preventDefault();
            this.dialog.hide();
        }
    }

    private add(e: Entry, keepOpen: boolean): void {
        const chart = this.chart;
        if (!chart || !e.info.supported) return;
        if (e.info.present && !e.info.multiInstance) {
            this.ctx?.toast(`${e.info.title} is already on the chart`, 'info');
            return;
        }
        if (studyManifest().some((s) => s.script === e.info.type)) this.addStudy(e.info.title);
        else chart.addNativeIndicator(e.info.type);
        this.recent = [e.info.type, ...this.recent.filter((t) => t !== e.info.type)].slice(0, RECENT_MAX);
        this.prefs.setJson(RECENT_KEY, this.recent);
        if (keepOpen) this.ctx?.toast(`Added ${e.info.title}`, 'success');
        else this.dialog.hide();
    }

    private toggleFav(type: string): void {
        this.favorites = this.favorites.includes(type) ? this.favorites.filter((t) => t !== type) : [...this.favorites, type];
        this.prefs.setJson(FAV_KEY, this.favorites);
        this.renderNav();
        const keep = this.sel;
        this.renderList();
        this.sel = Math.min(keep, this.rows.length - 1);
        this.highlight(false);
    }
}
