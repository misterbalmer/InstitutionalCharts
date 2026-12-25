// The text of the compiled indicators over the chart: names of levels, zones and sessions, and
// their dashboards.
// Vela paints every label exactly where it is asked to, so the names of several indicators
// land on each other. This layer places them together, knowing their size on the screen: a name
// moves to the nearest free spot at its level or area, and one without a free spot is left out
// until there is room (zooming in brings it back). Dashboards are painted by Vela's own table
// painter, but here: above the volume, clear of each other, of the legend and of names.
import type { DrawingLabel, DrawingTable } from '@vela/plugin';
import { registerRendererLayer } from '@vela/plugin';
import type { RendererLayerArgs, RendererLayerInstance } from '@vela/renderers/native/layers';
import { applyAttributionMarkTheme } from '@vela/renderers/native/chrome/AttributionMark';
import { cssRgba, readableInk, rgbaCss } from '@vela/renderers/native/chrome/tagColors';
import type { LabelTipRegion } from '@vela/renderers/shared/DrawingSceneRenderer';
import { paintTable } from '@vela/renderers/shared/TableCanvasRenderer';
import type { Vela } from '@vela/Vela';
import { LANGUAGE, onNotesChanged, type StudyNotes } from './engine';

const LAYER_ID = 'institutionalcharts-notes';
const FONT_PX: Record<string, number> = { tiny: 10, small: 12, normal: 14, large: 18, huge: 28 };
const GAP = 4;
/** Vela's distance between a table and the edge. */
const EDGE = 6;
const PAD = 2;
/** Height of a line of text, in font sizes. */
const LINE = 1.15;
const LEGEND_MS = 250;

export interface Rect {
    x: number;
    y: number;
    w: number;
    h: number;
}

export interface Box extends Rect {
    note: DrawingLabel;
}

const overlaps = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** The spots a text of `w` × `h` may take for its point, best first. */
function* spots(n: DrawingLabel, x: number, y: number, w: number, h: number, width: number): Generator<{ x: number; y: number }> {
    if (n.yloc === 'top') {
        // Along the upper edge; under the legend where that is in the way.
        for (let i = 0; i < 6; i++) yield { x: x + GAP, y: y + GAP + i * h };
        return;
    }
    if (n.style === 'label_left') {
        // The end of a level: beside it, further along it, then on top of the line.
        for (let i = 0; i < 3; i++) yield { x: x + GAP + i * (w + GAP), y: y - h / 2 };
        const right = Math.min(x, width) - GAP - w;
        for (let i = 0; i < 3; i++) yield { x: right - i * (w + GAP), y: y - h - 1 };
        return;
    }
    const up = n.style !== 'label_up';
    for (let i = 0; i < 4; i++) yield { x: x - w / 2, y: up ? y - GAP - h - i * h : y + GAP + i * h };
}

/** Place the notes in the order given; the first has the first choice. */
export function layout(
    notes: readonly DrawingLabel[],
    taken: readonly Rect[],
    view: Rect,
    at: (n: DrawingLabel) => { x: number; y: number },
    size: (n: DrawingLabel) => { w: number; h: number },
): Box[] {
    const placed: Box[] = [];
    for (const note of notes) {
        const p = at(note);
        if (p.x < view.x - 50 || p.x > view.x + view.w + 50 || p.y < view.y || p.y > view.y + view.h) continue;
        const { w, h } = size(note);
        for (const s of spots(note, p.x, p.y, w, h, view.x + view.w)) {
            const r = { ...s, w, h };
            if (r.x < view.x || r.x + w > view.x + view.w || r.y < view.y || r.y + h > view.y + view.h) continue;
            if (taken.some((t) => overlaps(r, t)) || placed.some((t) => overlaps(r, t))) continue;
            placed.push({ ...r, note });
            break;
        }
    }
    return placed;
}

/** Where a dashboard goes: at its position, or past what already lies there: downwards, and
 *  upwards from the bottom. Without room for that it stays at its position. */
export function placeTable(position: string, w: number, h: number, view: Rect, taken: readonly Rect[]): Rect {
    const x = position.endsWith('left') ? view.x + EDGE : position.endsWith('right') ? view.x + view.w - EDGE - w : view.x + (view.w - w) / 2;
    const up = position.startsWith('bottom');
    const y = position.startsWith('top') ? view.y + EDGE : up ? view.y + view.h - EDGE - h : view.y + (view.h - h) / 2;
    const r = { x, y, w, h };
    for (let i = 0; i <= taken.length; i++) {
        const hit = taken.find((t) => overlaps(r, t));
        if (!hit) break;
        r.y = up ? hit.y - GAP - h : hit.y + hit.h + GAP;
    }
    return r.y < view.y || r.y + h > view.y + view.h ? { x, y, w, h } : r;
}

class NotesLayer implements RendererLayerInstance {
    private canvas: HTMLCanvasElement | null = null;
    private inked = false;
    private readonly widths = new Map<string, number>();
    private readonly sizes = new WeakMap<DrawingTable, { w: number; h: number }>();
    private legend: Rect[] = [];
    private legendAt = -Infinity;
    private adapted = '';
    private adaptedAt = -Infinity;
    /** Vela's mark while this chart colours it, and the theme's background to go back to. */
    private mark: HTMLElement | null = null;
    private background = '';

    mount(canvas: HTMLCanvasElement): void {
        this.canvas = canvas;
    }

    render(args: RendererLayerArgs): void {
        const ctx = this.canvas?.getContext('2d');
        if (!this.canvas || !ctx) return;
        if (this.inked) {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
            this.inked = false;
        }
        const data = args.data as StudyNotes | undefined;
        const { coords, scale, bounds, theme, cursor } = args;
        // Vela paints no indicator, hence no background either, while no candle is in view.
        const shown = coords.visibleLogicalRange();
        const surface = shown.from < coords.barCount && shown.to > -1 ? data?.surface : undefined;
        this.adapt(surface, theme.background, bounds);
        if (!data || (!data.notes.length && !data.tables.length)) return;
        ctx.setTransform(coords.dpr, 0, 0, coords.dpr, 0, 0);
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        const font = (n: DrawingLabel): string => `${FONT_PX[n.size] ?? 10}px ${theme.fontFamily}`;
        const width = (n: DrawingLabel): number => {
            const f = font(n);
            const key = `${f} ${n.text}`;
            let w = this.widths.get(key);
            if (w === undefined) {
                if (this.widths.size > 5_000) this.widths.clear();
                ctx.font = f;
                w = ctx.measureText(n.text!).width;
                this.widths.set(key, w);
            }
            return w + 2 * PAD;
        };
        const size = (n: DrawingLabel): { w: number; h: number } => ({ w: width(n), h: (FONT_PX[n.size] ?? 10) * LINE });
        const range = coords.visibleTimeRange();
        const margin = 100 * coords.barInterval;
        const near = (n: DrawingLabel): boolean => n.x >= range.from - margin && n.x <= range.to + margin;
        const at = (n: DrawingLabel): { x: number; y: number } => ({ x: coords.timeToX(n.x), y: n.yloc === 'top' ? bounds.top : coords.priceToY(n.y, scale, bounds) });
        const view = { x: 0, y: bounds.top, w: coords.width, h: bounds.height };
        const barAt = new Map(data.marks.some((m) => m.yloc !== 'price') ? args.bars.map((b) => [b.time, b]) : []);
        const taken = data.marks.filter(near).map((m): Rect => {
            const bar = m.yloc === 'price' ? null : barAt.get(m.x);
            const x = coords.timeToX(m.x);
            const y = bar ? coords.priceToY(m.yloc === 'abovebar' ? bar.high : bar.low, scale, bounds) + (m.yloc === 'abovebar' ? -14 : 14) : at(m).y;
            const px = FONT_PX[m.size] ?? 10;
            const w = (m.text ? width({ ...m }) : px) + 8;
            const h = px * 1.3 + 12;
            return { x: x - w / 2, y: m.style === 'label_down' ? y - h : m.style === 'label_up' ? y : y - h / 2, w, h };
        });
        const tips: LabelTipRegion[] = [];
        const legend = this.legendRows();
        taken.push(...legend, ...this.tables(ctx, data.tables, view, legend, theme, tips));
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        const boxes = layout(data.notes.filter(near), taken, view, at, size);
        ctx.fillStyle = surface ? rgbaCss(readableInk(cssRgba(theme.textColor), cssRgba(surface)), 1) : theme.textColor;
        for (const b of boxes) {
            ctx.font = font(b.note);
            ctx.fillText(b.note.text!, b.x + PAD, b.y + b.h / 2);
        }
        this.inked = true;
        if (!cursor) return;
        const under = (r: Rect): boolean => overlaps(r, { x: cursor.x, y: cursor.y, w: 1, h: 1 });
        const cells = tips.map((t) => ({ x: t.left, y: t.top, w: t.right - t.left, h: t.bottom - t.top, text: t.text }));
        const hit = [...boxes.map((b) => ({ ...b, text: b.note.tooltip })), ...cells].find((r) => r.text && under(r));
        if (hit) this.tooltip(ctx, hit, hit.text!, view, theme);
    }

    /** Paint the dashboards; returns where they lie. */
    private tables(ctx: CanvasRenderingContext2D, tables: readonly DrawingTable[], view: Rect, legend: readonly Rect[], theme: RendererLayerArgs['theme'], tips: LabelTipRegion[]): Rect[] {
        const placed: Rect[] = [];
        const args = { paneHeight: view.h, plotWidth: view.w, theme };
        for (const t of tables) {
            const { w, h } = this.tableSize(ctx, t, args);
            const r = placeTable(t.position, w, h, view, [...legend, ...placed]);
            placed.push(r);
            // Vela paints it at its position in a pane that starts at 0.
            const shift = r.y - placeTable(t.position, w, h, { ...view, y: 0 }, []).y;
            const mine: LabelTipRegion[] = [];
            ctx.save();
            ctx.beginPath();
            ctx.rect(view.x, view.y, view.w, view.h);
            ctx.clip();
            ctx.translate(0, shift);
            paintTable(ctx, t, args, mine);
            ctx.restore();
            tips.push(...mine.map((m) => ({ ...m, top: m.top + shift, bottom: m.bottom + shift })));
        }
        return placed;
    }

    /** Vela's painter keeps the size to itself, but reports where every cell with a tooltip lies. */
    private tableSize(ctx: CanvasRenderingContext2D, t: DrawingTable, args: { paneHeight: number; plotWidth: number; theme: RendererLayerArgs['theme'] }): { w: number; h: number } {
        const known = this.sizes.get(t);
        if (known) return known;
        const cells: LabelTipRegion[] = [];
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, 0, 0);
        ctx.clip(); // nothing of this appears
        paintTable(ctx, { ...t, cells: t.cells.map((row) => row.map((c) => c && { ...c, tooltip: ' ' })) }, args, cells);
        ctx.restore();
        const frame = t.frameColor ? 2 * t.frameWidth : 0;
        const size = cells.length
            ? { w: Math.max(...cells.map((c) => c.right)) - Math.min(...cells.map((c) => c.left)) + frame, h: Math.max(...cells.map((c) => c.bottom)) - Math.min(...cells.map((c) => c.top)) + frame }
            : { w: 0, h: 0 };
        this.sizes.set(t, size);
        return size;
    }

    /** On a background that an indicator paints, Vela's mark takes the matching ink, and the legend
     *  the theme's solid background instead of a translucent one. */
    private adapt(surface: string | undefined, background: string, bounds: { top: number; height: number }): void {
        const now = performance.now();
        const key = surface ? `${surface} ${background}` : '';
        if (key === this.adapted && (!surface || now - this.adaptedAt < LEGEND_MS)) return;
        this.adapted = key;
        this.adaptedAt = now;
        const host = this.canvas!.closest<HTMLElement>('.vela-has-statusline');
        host?.classList.toggle('cd-painted', !!surface);
        host?.style.setProperty('--cd-legend', background);
        // One mark serves all charts of the window: only the chart it lies on may colour it.
        const area = this.canvas!.getBoundingClientRect();
        const mark = surface
            ? [...document.querySelectorAll<HTMLElement>('.vela-attribution')].find((m) => {
                  const r = m.getBoundingClientRect();
                  const y = r.top + r.height / 2 - area.top;
                  return r.left >= area.left && r.left < area.right && y >= bounds.top && y < bounds.top + bounds.height;
              })
            : undefined;
        if (this.mark && this.mark !== mark) applyAttributionMarkTheme(this.mark, background);
        if (mark) applyAttributionMarkTheme(mark, surface!);
        this.mark = mark ?? null;
        this.background = background;
    }

    /** The symbol's line and the rows of the chart's legend, which lie over this layer. */
    private legendRows(): Rect[] {
        const now = performance.now();
        if (now - this.legendAt < LEGEND_MS) return this.legend;
        this.legendAt = now;
        const origin = this.canvas!.getBoundingClientRect();
        const rows = this.canvas!.closest('.vela-has-statusline')?.querySelectorAll('.vela-statusline > *, [data-vela-pane="price"] > *') ?? [];
        this.legend = [...rows].flatMap((row) => {
            const r = row.getBoundingClientRect();
            // Its background reaches a little beyond the row.
            return r.width > 0 ? [{ x: r.left - origin.left - GAP, y: r.top - origin.top - GAP, w: r.width + 2 * GAP, h: r.height + 2 * GAP }] : [];
        });
        return this.legend;
    }

    private tooltip(ctx: CanvasRenderingContext2D, b: Rect, text: string, view: Rect, theme: RendererLayerArgs['theme']): void {
        ctx.font = `11px ${theme.fontFamily}`;
        const lines = text.split('\n');
        const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 12;
        const h = lines.length * 15 + 8;
        const x = Math.max(view.x, Math.min(b.x, view.x + view.w - w));
        const y = b.y - h - 4 >= view.y ? b.y - h - 4 : b.y + b.h + 4;
        ctx.fillStyle = theme.background;
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = theme.borderColor;
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
        ctx.fillStyle = theme.textColor;
        lines.forEach((l, i) => ctx.fillText(l, x + 6, y + 4 + 15 * (i + 0.5)));
    }

    destroy(): void {
        if (this.mark) applyAttributionMarkTheme(this.mark, this.background);
        this.mark = null;
        this.canvas = null;
    }
}

registerRendererLayer({ id: LAYER_ID, placement: 'top', repaintOnCursor: true, create: () => new NotesLayer() });

/** Show the text of the compiled indicators on `chart`. */
export function attachNotes(chart: Vela): () => void {
    let queued = false;
    let stopped = false;
    const push = async (): Promise<void> => {
        queued = false;
        const studies = chart.indicators().filter((h) => h.language === LANGUAGE && h.visible);
        const all = await Promise.all(studies.map((h) => h.context(['variables']).catch(() => null)));
        if (stopped) return;
        const parts = all.flatMap((c) => (c ? [c.variables as unknown as StudyNotes] : []));
        // Names at the end of a level first: they belong to the current price. Then the newest areas.
        const notes = parts.flatMap((p) => p.notes).sort((a, b) => Number(b.style === 'label_left') - Number(a.style === 'label_left') || b.x - a.x);
        const surface = parts.filter((p) => p.surface).at(-1)?.surface; // the last one painted lies on top
        const tables = parts.flatMap((p) => p.tables);
        const data: StudyNotes = { notes, marks: parts.flatMap((p) => p.marks), tables, ...(surface ? { surface } : {}) };
        chart.setLayerData(LAYER_ID, notes.length || tables.length || surface ? data : undefined);
    };
    const queue = (): void => {
        if (queued || stopped) return;
        queued = true;
        queueMicrotask(() => void push());
    };
    const offs = [onNotesChanged(queue), chart.on('indicator:added', queue), chart.on('indicator:removed', queue), chart.on('load:start', queue)];
    queue();
    return () => {
        stopped = true;
        for (const off of offs) off();
    };
}
