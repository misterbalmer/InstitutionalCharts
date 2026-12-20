// Watchlists as data: named lists of sections of instruments (`venue:SYMBOL`), persisted in
// the local settings store. The watchlist panel and the symbol search both edit them here.
import type { Prefs } from './prefs';

export interface Section {
    id: string;
    /** Empty: the list's unnamed top section (no header shown unless other sections exist). */
    name: string;
    collapsed: boolean;
    items: string[];
}

export interface Watchlist {
    id: string;
    name: string;
    sections: Section[];
}

interface Doc {
    v: 2;
    active: string;
    lists: Watchlist[];
}

const KEY = 'watchlists';
const uid = (p: string): string => `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const DEFAULT: Doc = {
    v: 2,
    active: 'main',
    lists: [
        {
            id: 'main',
            name: 'My Watchlist',
            sections: [
                { id: 'sec-majors', name: 'Majors', collapsed: false, items: ['binance_spot:BTCUSDT', 'binance_spot:ETHUSDT', 'binance_spot:SOLUSDT'] },
                { id: 'sec-perps', name: 'Perpetuals', collapsed: false, items: ['binance_usdm:BTCUSDT', 'bybit_linear:ETHUSDT', 'okx_swap:SOL-USDT-SWAP', 'hyperliquid_perp:BTC', 'hyperliquid_perp:HYPE'] },
            ],
        },
    ],
};

function isStr(x: unknown): x is string {
    return typeof x === 'string';
}

/** Read any stored shape (v1: `{active, lists:[{id,name,items}]}`), dropping what is malformed. */
export function migrate(raw: unknown): Doc | null {
    if (!raw || typeof raw !== 'object') return null;
    const d = raw as { active?: unknown; lists?: unknown };
    if (!Array.isArray(d.lists)) return null;
    const lists: Watchlist[] = [];
    for (const l of d.lists as Array<Record<string, unknown>>) {
        if (!l || !isStr(l.id) || !isStr(l.name)) continue;
        let sections: Section[] = [];
        if (Array.isArray(l.sections)) {
            for (const s of l.sections as Array<Record<string, unknown>>) {
                if (!s || !isStr(s.id) || !isStr(s.name) || !Array.isArray(s.items)) continue;
                sections.push({ id: s.id, name: s.name, collapsed: s.collapsed === true, items: s.items.filter(isStr) });
            }
        } else if (Array.isArray(l.items)) {
            sections = [{ id: uid('sec'), name: '', collapsed: false, items: l.items.filter(isStr) }];
        }
        if (sections.length === 0) sections = [{ id: uid('sec'), name: '', collapsed: false, items: [] }];
        lists.push({ id: l.id, name: l.name, sections });
    }
    if (lists.length === 0) return null;
    const active = isStr(d.active) && lists.some((l) => l.id === d.active) ? d.active : lists[0]!.id;
    return { v: 2, active, lists };
}

export class WatchlistStore {
    private doc: Doc;
    private readonly listeners = new Set<() => void>();

    constructor(private readonly prefs: Prefs) {
        this.doc = migrate(prefs.json<unknown>(KEY, null)) ?? structuredClone(DEFAULT);
    }

    on(cb: () => void): () => void {
        this.listeners.add(cb);
        return () => this.listeners.delete(cb);
    }

    private changed(): void {
        this.prefs.setJson(KEY, this.doc);
        for (const l of this.listeners) l();
    }

    get lists(): readonly Watchlist[] {
        return this.doc.lists;
    }

    get active(): Watchlist {
        return this.doc.lists.find((l) => l.id === this.doc.active) ?? this.doc.lists[0]!;
    }

    setActive(id: string): void {
        if (this.doc.active === id || !this.doc.lists.some((l) => l.id === id)) return;
        this.doc.active = id;
        this.changed();
    }

    /** Every instrument on every list (for the daily-candle cache's retention). */
    allItems(): Set<string> {
        const out = new Set<string>();
        for (const l of this.doc.lists) for (const s of l.sections) for (const i of s.items) out.add(i);
        return out;
    }

    itemsOf(list: Watchlist = this.active): string[] {
        return list.sections.flatMap((s) => s.items);
    }

    has(key: string, list: Watchlist = this.active): boolean {
        return list.sections.some((s) => s.items.includes(key));
    }

    sectionOf(key: string, list: Watchlist = this.active): Section | undefined {
        return list.sections.find((s) => s.items.includes(key));
    }

    // ── lists ──
    createList(name: string): Watchlist {
        const l: Watchlist = { id: uid('wl'), name, sections: [{ id: uid('sec'), name: '', collapsed: false, items: [] }] };
        this.doc.lists.push(l);
        this.doc.active = l.id;
        this.changed();
        return l;
    }

    duplicateList(id: string): void {
        const src = this.doc.lists.find((l) => l.id === id);
        if (!src) return;
        const copy: Watchlist = { id: uid('wl'), name: `${src.name} copy`, sections: src.sections.map((s) => ({ ...s, id: uid('sec'), items: [...s.items] })) };
        this.doc.lists.splice(this.doc.lists.indexOf(src) + 1, 0, copy);
        this.doc.active = copy.id;
        this.changed();
    }

    renameList(id: string, name: string): void {
        const l = this.doc.lists.find((x) => x.id === id);
        if (!l || !name) return;
        l.name = name;
        this.changed();
    }

    /** False when it is the last list (one always exists). */
    deleteList(id: string): boolean {
        if (this.doc.lists.length <= 1) return false;
        this.doc.lists = this.doc.lists.filter((l) => l.id !== id);
        if (!this.doc.lists.some((l) => l.id === this.doc.active)) this.doc.active = this.doc.lists[0]!.id;
        this.changed();
        return true;
    }

    // ── sections ──
    addSection(name: string, list: Watchlist = this.active): Section {
        const s: Section = { id: uid('sec'), name, collapsed: false, items: [] };
        list.sections.push(s);
        this.changed();
        return s;
    }

    renameSection(sectionId: string, name: string, list: Watchlist = this.active): void {
        const s = list.sections.find((x) => x.id === sectionId);
        if (!s) return;
        s.name = name;
        this.changed();
    }

    toggleSection(sectionId: string, collapsed?: boolean, list: Watchlist = this.active): void {
        const s = list.sections.find((x) => x.id === sectionId);
        if (!s) return;
        s.collapsed = collapsed ?? !s.collapsed;
        this.changed();
    }

    /** Deleting a section keeps its instruments: they move to the section above (or below). */
    deleteSection(sectionId: string, list: Watchlist = this.active): void {
        const i = list.sections.findIndex((x) => x.id === sectionId);
        if (i < 0 || list.sections.length <= 1) return;
        const [gone] = list.sections.splice(i, 1);
        const into = list.sections[Math.max(0, i - 1)]!;
        for (const k of gone!.items) if (!into.items.includes(k)) into.items.push(k);
        this.changed();
    }

    moveSection(sectionId: string, delta: -1 | 1, list: Watchlist = this.active): void {
        const i = list.sections.findIndex((x) => x.id === sectionId);
        const j = i + delta;
        if (i < 0 || j < 0 || j >= list.sections.length) return;
        [list.sections[i], list.sections[j]] = [list.sections[j]!, list.sections[i]!];
        this.changed();
    }

    // ── instruments ──
    /** Add to a list (its last section unless one is named). No-op if already there. */
    add(key: string, list: Watchlist = this.active, sectionId?: string): boolean {
        if (this.has(key, list)) return false;
        const s = (sectionId && list.sections.find((x) => x.id === sectionId)) || list.sections[list.sections.length - 1]!;
        s.items.push(key);
        s.collapsed = false;
        this.changed();
        return true;
    }

    remove(key: string, list: Watchlist = this.active): void {
        for (const s of list.sections) s.items = s.items.filter((k) => k !== key);
        this.changed();
    }

    /** Move an instrument to `index` within a section (of the same list). */
    place(key: string, sectionId: string, index: number, list: Watchlist = this.active): void {
        const to = list.sections.find((s) => s.id === sectionId);
        if (!to) return;
        const from = this.sectionOf(key, list);
        if (from) {
            const at = from.items.indexOf(key);
            from.items.splice(at, 1);
            if (from === to && at < index) index--;
        }
        to.items.splice(Math.max(0, Math.min(index, to.items.length)), 0, key);
        this.changed();
    }

    /** Move one step up or down, across section boundaries. */
    nudge(key: string, delta: -1 | 1, list: Watchlist = this.active): void {
        const s = this.sectionOf(key, list);
        if (!s) return;
        const i = s.items.indexOf(key);
        const si = list.sections.indexOf(s);
        if (i + delta >= 0 && i + delta < s.items.length) {
            this.place(key, s.id, delta > 0 ? i + 2 : i - 1, list);
            return;
        }
        const next = list.sections[si + delta];
        if (!next) return;
        this.place(key, next.id, delta > 0 ? 0 : next.items.length, list);
    }

    copyTo(key: string, listId: string): boolean {
        const l = this.doc.lists.find((x) => x.id === listId);
        return l ? this.add(key, l) : false;
    }

    moveTo(key: string, listId: string): void {
        const l = this.doc.lists.find((x) => x.id === listId);
        if (!l || l === this.active) return;
        this.add(key, l);
        this.remove(key);
    }
}
