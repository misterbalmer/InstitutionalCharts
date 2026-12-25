// Where the volume-weighted average price of finished calendar periods ended, and the path that
// led there.
import type { DrawingLabel, DrawingLine, InputSchema, InputValue, LineLikeSeries, OHLCV } from '@vela/plugin';
import { cssRgba, readableInk, rgbaCss } from '@vela/renderers/native/chrome/tagColors';
import { DARK_CHART, LIGHT_CHART } from '@luxalgo/vela-ui/theme';
import { formatPrice } from '../format';
import { tfMinutes } from '../timeframes';
import { MAX_HISTORY, registerStudy } from './engine';
import { PERIOD_INK, WIDTH, colorSetting, line, note, plot, table, tint } from './style';
import { DAY, MINUTE, candlesPer, periodStart } from './time';

type PeriodKey = keyof typeof PERIOD_INK;

interface PeriodKind {
    key: PeriodKey;
    name: string;
    word: string;
    timeframe: string;
    shown: boolean;
    closes: number;
}

const PERIODS: PeriodKind[] = [
    { key: 'day', name: 'Day', word: 'DAILY', timeframe: 'D', shown: true, closes: 1 },
    { key: 'week', name: 'Week', word: 'WEEKLY', timeframe: 'W', shown: true, closes: 3 },
    { key: 'month', name: 'Month', word: 'MONTHLY', timeframe: 'M', shown: true, closes: 2 },
    { key: 'quarter', name: 'Quarter', word: 'QUARTERLY', timeframe: '3M', shown: false, closes: 1 },
    { key: 'year', name: 'Year', word: 'YEARLY', timeframe: '12M', shown: false, closes: 1 },
];
const SURFACE = { Day: LIGHT_CHART.background, Night: DARK_CHART.background } as const;

/** Candles the painted background reaches past the last one: more than fit on a screen at the
 *  smallest zoom, and the chart never scrolls its last candle off the screen. */
const SURFACE_REACH = 50_000;

export interface PeriodClose {
    /** Start of the period, UTC. */
    start: number;
    /** Indexes of its first and last candle. */
    first: number;
    last: number;
    /** NaN: no volume, or a source without a value. */
    vwap: number;
}

/** The most recent `count` finished periods, oldest first, and the running average on their
 *  candles (NaN on all others). `timeframe` is a day or longer. */
export function periodCloses(bars: readonly OHLCV[], source: readonly number[], chart: string, timeframe: string, count: number): { closes: PeriodClose[]; path: number[] } {
    const all: PeriodClose[] = [];
    const path = new Array<number>(bars.length).fill(NaN);
    let start = NaN;
    let midnight = NaN;
    let first = 0;
    let complete = false;
    let priced = 0;
    let volume = 0;
    for (let i = 0; i < bars.length; i++) {
        const { time, volume: v = 0 } = bars[i]!;
        if (!(time < midnight)) {
            midnight = (Math.floor(time / DAY) + 1) * DAY;
            const now = periodStart(time, timeframe);
            if (now !== start) {
                if (complete) all.push({ start, first, last: i - 1, vwap: path[i - 1]! });
                complete = i > 0 || time - now < tfMinutes(chart)! * MINUTE;
                [start, first, priced, volume] = [now, i, 0, 0];
            }
        }
        priced += source[i]! * v;
        volume += v;
        if (volume > 0) path[i] = priced / volume;
    }
    const closes = count > 0 ? all.slice(-count) : [];
    path.fill(NaN, 0, closes[0]?.first ?? bars.length);
    if (closes.length) path.fill(NaN, closes.at(-1)!.last + 1);
    return { closes, path };
}

/** The periods to draw on this chart. */
function active(inputs: Record<string, InputValue>, chart: string): PeriodKind[] {
    const own = tfMinutes(chart);
    if (own === null) throw new Error(`VWAP Period Closes does not work on the timeframe "${chart}"; choose minutes, days, weeks or months`);
    const on = PERIODS.filter((p) => inputs[`${p.key}Level`] === true && Number(inputs[`${p.key}Closes`]) > 0);
    const possible = on.filter((p) => own < tfMinutes(p.timeframe)!);
    if (on.length > 0 && possible.length === 0) throw new Error('The periods that are on are too short for this chart; turn on a longer one or choose a lower chart timeframe');
    return possible;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 'Mar-02-2026' */
function dateText(time: number): string {
    const d = new Date(time);
    return `${MONTHS[d.getUTCMonth()]}-${String(d.getUTCDate()).padStart(2, '0')}-${d.getUTCFullYear()}`;
}

registerStudy({
    id: 'vwap-period-closes',
    title: 'VWAP Period Closes',
    overlay: true,
    inputs: [
        ...PERIODS.flatMap((p): InputSchema[] => {
            const when = { key: `${p.key}Level`, equals: true };
            return [
                { key: `${p.key}Level`, title: 'Show closing level', type: 'bool', defval: p.shown, group: p.name },
                { key: `${p.key}Path`, title: 'Show the VWAP path', type: 'bool', defval: p.shown, group: p.name, when },
                { key: `${p.key}Source`, title: 'Source', type: 'source', defval: 'HLC3', group: p.name, when },
                { key: `${p.key}Closes`, title: 'Closes shown', type: 'int', defval: p.closes, min: 0, group: p.name, when, tooltip: 'At most 20,000 candles are read; periods that start before them are left out.' },
                { key: `${p.key}Offset`, title: 'Offset in bars', type: 'int', defval: 17, min: 0, max: 500, group: p.name, when, tooltip: 'How far the level reaches past the last candle.' },
            ];
        }),
        { key: 'colorSet', title: 'Colour set', type: 'string', defval: 'Custom', options: ['Custom', 'Day', 'Night'], group: 'Style', tooltip: 'Day and Night also paint the background of the chart light or dark.' },
        ...PERIODS.map((p) => ({ ...colorSetting(`${p.key}Color`, p.name, PERIOD_INK[p.key]), when: { key: 'colorSet', equals: 'Custom' } })),
    ],
    history: (inputs, chart) => Math.min(MAX_HISTORY, Math.max(0, ...active(inputs, chart).map((p) => candlesPer(p.timeframe, chart) * (Number(inputs[`${p.key}Closes`]) + 1)))),
    compute({ bars, inputs, symbol, timeframe, source, theme, id }) {
        if (bars.length === 0) return {};
        const periods = active(inputs, timeframe);
        const last = bars.at(-1)!.time;
        const step = bars.length > 1 ? last - bars.at(-2)!.time : tfMinutes(timeframe)! * MINUTE;
        const surface = SURFACE[inputs.colorSet as keyof typeof SURFACE] as string | undefined;
        const backgrounds = surface ? [{ id: id('surface'), paneId: '', from: bars[0]!.time, to: last + SURFACE_REACH * step, color: surface }] : [];
        if (!bars.some((b) => (b.volume ?? 0) > 0))
            return { surface, backgrounds, tables: [table({ id: id('no-volume'), theme, position: 'Bottom Right', size: 'Small', rows: [['This instrument has no volume data.']] })] };

        const lines: DrawingLine[] = [];
        const labels: DrawingLabel[] = [];
        const series: LineLikeSeries[] = [];
        for (const p of periods) {
            const ink = surface ? rgbaCss(readableInk(cssRgba(PERIOD_INK[p.key]), cssRgba(surface)), 1) : String(inputs[`${p.key}Color`]);
            const { closes, path } = periodCloses(bars, source(String(inputs[`${p.key}Source`])), timeframe, p.timeframe, Number(inputs[`${p.key}Closes`]));
            const end = last + Number(inputs[`${p.key}Offset`]) * step;
            for (const [i, c] of closes.entries()) {
                if (!Number.isFinite(c.vwap)) continue;
                const price = formatPrice(symbol, c.vwap);
                lines.push(line({ id: id(`${p.key}-${c.start}`), x1: bars[c.last]!.time, x2: end, y1: c.vwap, y2: c.vwap, color: ink, width: WIDTH.main }));
                labels.push(note({ id: id(`${p.key}-name-${c.start}`), x: end, y: c.vwap, style: 'label_left', text: `${dateText(c.start)} · ${p.word}(${closes.length - i}) · ${price}`, tooltip: price }));
            }
            if (inputs[`${p.key}Path`]) {
                // The stretch that leads into a period's first candle is the gap between two periods.
                const colors = new Array<string | null>(bars.length).fill(null);
                for (const c of closes) colors[c.first] = tint(ink, 0);
                series.push(plot({ id: id(`${p.key}-path`), title: `${p.name} VWAP`, bars, values: path, color: ink, colors }));
            }
        }
        return { surface, backgrounds, lines, labels, series };
    },
});
