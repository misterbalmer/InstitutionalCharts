// The one visual standard of the compiled indicators. Every colour is a token of Vela's own
// palette and every default is the one Vela's studies and drawing tools already use, so an
// indicator looks like part of the chart. Indicator files contain no colour literals and
// build their drawings with the functions below.
//
// Text over the chart has no colour of its own: Vela then paints it in the theme's text
// colour and repaints it when the theme changes, without running the indicator again.
import {
    BEARISH, BULLISH, CATEGORICAL, HIGHLIGHT, INFO, NEUTRAL, WARNING,
    type DrawingBox, type DrawingLabel, type DrawingLine, type DrawingTable, type Fill, type InputSchema, type LineLikeSeries, type OHLCV, type TableCell, type TablePosition,
} from '@vela/plugin';
import { combineColor, splitColor } from '@luxalgo/vela-ui/color-picker';
import type { VelaTheme } from '@vela/core/options';
import { cssRgba, readableInk, rgbaCss } from '@vela/renderers/native/chrome/tagColors';

export { levelColor } from '@vela/core/drawings/levelPalette';
export { gradient } from '@vela/core/native-indicators/classics/shared';

const VIOLET = CATEGORICAL[4]!;
const PINK = CATEGORICAL[7]!;

/** What a colour means. The same meaning has the same colour in every indicator. */
export const INK = {
    up: BULLISH,
    down: BEARISH,
    neutral: NEUTRAL,
    /** A calculated line without direction, and a second one beside it. */
    primary: INFO,
    secondary: WARNING,
    target: INFO,
    stop: WARNING,
    /** Something that no longer counts: a broken zone, a failed breakout. */
    spent: NEUTRAL,
} as const;

/** Trading sessions; the two London windows are neighbours in hue on purpose. */
export const SESSION_INK = { newYork: INFO, london: WARNING, londonClose: HIGHLIGHT, asia: VIOLET, sydney: PINK } as const;

/** Calendar periods. */
export const PERIOD_INK = { day: INFO, week: WARNING, month: VIOLET, quarter: PINK, year: NEUTRAL } as const;

/** Opacity by role. Washes may lie on top of each other, so they stay the faintest. */
export const ALPHA = {
    /** Large areas behind candles: sessions, bands, opening ranges. */
    wash: 0.08,
    /** A bounded price zone. */
    zone: 0.1,
    border: 0.6,
    /** Volume rows: outside and inside the value area. */
    row: 0.4,
    rowStrong: 0.75,
    /** Multiplies the rest once something is spent. */
    spent: 0.4,
} as const;

/** Line widths in pixels: the indicator's main line, and everything else. */
export const WIDTH = { main: 2, thin: 1 } as const;

/** `color` at `alpha`, on top of the transparency the user gave it. */
export function tint(color: string, alpha: number): string {
    const c = splitColor(color);
    return combineColor(c.hex6, c.alpha * alpha);
}

export function colorSetting(key: string, title: string, defval: string, tooltip?: string): InputSchema {
    return { key, title, type: 'color', defval, group: 'Style', ...(tooltip ? { tooltip } : {}) };
}

/** A line through one value per candle; NaN leaves a gap. `colors` overrides the colour per
 *  candle. `hidden` makes it an edge for {@link between} that shows nowhere; Vela's automatic
 *  scale skips it, unless `inScale` keeps its values in view. */
export function plot(o: {
    id: string;
    title: string;
    bars: readonly OHLCV[];
    values: ArrayLike<number>;
    color: string;
    colors?: ReadonlyArray<string | null>;
    width?: number;
    lineStyle?: LineLikeSeries['style']['lineStyle'];
    kind?: LineLikeSeries['kind'];
    hidden?: boolean;
    inScale?: boolean;
}): LineLikeSeries {
    return {
        id: o.id, title: o.title, paneId: '', kind: o.kind ?? 'line',
        // A series on the price scale gets a value label there, unless it is transparent.
        style: { color: o.hidden && o.inScale ? tint(o.color, 0) : o.color, width: o.width ?? WIDTH.thin, lineStyle: o.lineStyle ?? 'solid' },
        // Vela reads `display` before `visible`; the latter keeps it out of the choice of sources.
        ...(o.hidden ? { visible: false, ...(o.inScale ? { display: { pane: false, legend: false, dataWindow: false } } : {}) } : {}),
        points: o.bars.map((b, i) => {
            const v = o.values[i]!;
            const c = o.colors?.[i];
            return { time: b.time, value: Number.isFinite(v) ? v : null, ...(c ? { color: c } : {}) };
        }),
    };
}

/** The area between two plots, fading from the colour at `a` (`alphaA`) to that at `b`. */
export function between(o: { id: string; from: LineLikeSeries; to: LineLikeSeries; color: string | ((i: number) => string | null); alphaA: number; alphaB: number }): Fill {
    // Usually one or two colours for thousands of candles.
    const inks = new Map<string, [string, string]>();
    const inksOf = (c: string): [string, string] => {
        let pair = inks.get(c);
        if (!pair) inks.set(c, (pair = [tint(c, o.alphaA), tint(c, o.alphaB)]));
        return pair;
    };
    return {
        id: o.id, paneId: '', fromSeriesId: o.from.id, toSeriesId: o.to.id,
        gradient: o.from.points.map((p, i) => {
            const a = p.value;
            const b = o.to.points[i]?.value;
            const c = typeof o.color === 'string' ? o.color : o.color(i);
            if (a == null || b == null || !c) return null;
            const [inkA, inkB] = inksOf(c);
            return a >= b ? { topValue: a, bottomValue: b, topColor: inkA, bottomColor: inkB } : { topValue: b, bottomValue: a, topColor: inkB, bottomColor: inkA };
        }),
    };
}

type Options<T, Required extends keyof T, Without extends keyof T = never> = Pick<T, Required> & Partial<Omit<T, Required | Without>>;

/** A box has no text: Vela picks its ink from the fill without looking at the transparency,
 *  which is unreadable on one of the themes. Put a {@link note} on it instead. */
export function box(o: Options<DrawingBox, 'id' | 'left' | 'right' | 'top' | 'bottom', 'text' | 'textColor'>): DrawingBox {
    return {
        paneId: '', xloc: 'bar_time', extend: 'none', borderWidth: WIDTH.thin, borderStyle: 'solid',
        textSize: 'small', hAlign: 'center', vAlign: 'center', wrap: false, fontFamily: 'default', bold: false, italic: false,
        ...o,
    };
}

export function line(o: Options<DrawingLine, 'id' | 'x1' | 'y1' | 'x2' | 'y2' | 'color'>): DrawingLine {
    return { paneId: '', xloc: 'bar_time', extend: 'none', invisible: false, width: WIDTH.thin, style: 'solid', arrowLeft: false, arrowRight: false, ...o };
}

const LABEL = { paneId: '', xloc: 'bar_time', yloc: 'price', size: 'tiny', textAlign: 'center', fontFamily: 'default' } as const;

/** Plain text in the theme's text colour: names of levels, zones and sessions. By default it
 *  stands centred above its point (the middle of an area's top edge); `label_up` puts it
 *  below, `label_left` right of the point (the end of a level). */
export function note(o: Options<DrawingLabel, 'id' | 'x' | 'y' | 'text', 'color' | 'textColor' | 'noFill'>): DrawingLabel {
    return { ...LABEL, style: 'label_down', ...o, noFill: true };
}

/** An event on a candle: a solid plate with text, or a shape without. For signals only. */
export function mark(o: Options<DrawingLabel, 'id' | 'x' | 'y' | 'color', 'textColor' | 'noFill'>): DrawingLabel {
    return { ...LABEL, style: 'label_down', ...o };
}

export type Cell = string | { text: string; color?: string; tooltip?: string };

/** A dashboard on the theme's own surface, framed like the chart's panes.
 *  The first row is the header; the first column holds names, the others values. */
export function table(o: { id: string; theme: VelaTheme; rows: Cell[][]; position: string; size: string }): DrawingTable {
    const columns = Math.max(...o.rows.map((r) => r.length));
    const plate = cssRgba(o.theme.background);
    const cell = (c: Cell, row: number, col: number): TableCell => {
        const { text, color, tooltip } = typeof c === 'string' ? { text: c, color: undefined, tooltip: undefined } : c;
        return {
            text,
            textColor: color ? rgbaCss(readableInk(cssRgba(color), plate), 1) : o.theme.textColor,
            hAlign: col === 0 ? 'left' : 'right',
            vAlign: 'center',
            textSize: o.size.toLowerCase() as TableCell['textSize'],
            fontFamily: 'default',
            bold: row === 0,
            italic: false,
            ...(tooltip ? { tooltip } : {}),
        };
    };
    return {
        id: o.id, paneId: '', position: o.position.toLowerCase().replace(' ', '_') as TablePosition,
        columns, rows: o.rows.length, bgColor: o.theme.background, frameColor: o.theme.borderColor, frameWidth: 1, borderWidth: 0, merges: [],
        cells: o.rows.map((r, i) => Array.from({ length: columns }, (_, j) => cell(r[j] ?? '', i, j))),
    };
}

export const TEXT_SIZES = ['Tiny', 'Small', 'Normal', 'Large', 'Huge'];

/** Default places of the dashboards. Those that meet are stacked by the text layer. The lower
 *  left corner holds the chart's own mark, the upper left its legend. */
export const TABLE_PLACE = { breakout: 'Top Right', supertrend: 'Bottom Right', openingRange: 'Top Center', sessions: 'Bottom Center' } as const;

export function tableSettings(position: string): InputSchema[] {
    return [
        { key: 'tablePosition', title: 'Table position', type: 'string', defval: position, options: ['Top Left', 'Top Center', 'Top Right', 'Middle Left', 'Middle Center', 'Middle Right', 'Bottom Left', 'Bottom Center', 'Bottom Right'], group: 'Style' },
        { key: 'tableSize', title: 'Table text size', type: 'string', defval: 'Small', options: TEXT_SIZES, group: 'Style' },
    ];
}