// Shared by the tests of the three clustering indicators.
import { expect } from 'vitest';
import type { ExecutionSession, IndicatorModel, InputValue, LineLikeSeries, OHLCV } from '@vela/plugin';
import { StudyEngine, type StudyNotes } from '../src/indicators/engine';

export const HOUR = 3_600_000;

/** A random walk with a fixed seed; `tick` rounds the prices, which makes equal ones. */
export function candles(n: number, seed = 1, tick = 0): OHLCV[] {
    const random = (): number => (seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296) / 4_294_967_296;
    const round = (x: number): number => (tick ? Math.round(x / tick) * tick : x);
    let close = 100;
    return Array.from({ length: n }, (_, i) => {
        const open = close;
        close = round(Math.max(20, close + (random() - 0.5) * 4 + Math.sin(i / 12) * 1.2));
        return { time: i * HOUR, open, high: Math.max(open, close) + round(random() * 2), low: Math.min(open, close) - round(random() * 2), close, volume: 1 };
    });
}

/** What the chart gets: the study run by the app's own engine. The app's text layer paints the tables. */
export async function chart(study: string, bars: OHLCV[], inputs: Record<string, InputValue> = {}, instance = 'one', symbol = 'X'): Promise<IndicatorModel> {
    const engine = new StudyEngine();
    const prepared = await engine.prepare(study, instance);
    let session: ExecutionSession | undefined;
    const model = await new Promise<IndicatorModel>((resolve, reject) => {
        session = engine.execute({ prepared, market: { symbol, timeframe: '60' }, bars, getBars: () => bars, mode: 'static', inputs }, { onModel: resolve, onError: reject });
    });
    const { tables } = (await session!.getContext!())!.variables as unknown as StudyNotes;
    return { ...model, tables: tables.length ? tables : undefined } as IndicatorModel;
}

/** How many candles in all the study asks for, on a chart with ten. */
export async function historyOf(study: string, inputs: Record<string, InputValue> = {}): Promise<number> {
    const bars = candles(10);
    let asked = 0;
    const engine = new StudyEngine();
    const prepared = await engine.prepare(study, 'history');
    const fetchSeries = async (_symbol: string, _timeframe: string, range?: { limit?: number; to?: number }): Promise<OHLCV[]> => {
        const { limit = 0, to = 0 } = range ?? {};
        asked += limit;
        return Array.from({ length: limit }, (_, i) => ({ ...bars[0]!, time: to - (limit - 1 - i) * HOUR }));
    };
    // A symbol of its own each time: the engine shares older candles between indicators.
    const session = engine.execute({ prepared, market: { symbol: JSON.stringify([study, inputs]), timeframe: '60' }, bars, getBars: () => bars, mode: 'static', inputs, fetchSeries }, { onModel: () => {} });
    session.stop(); // only the requests matter here
    await new Promise((r) => setTimeout(r, 0));
    return asked + bars.length;
}

export const series =(m: IndicatorModel, id: string): LineLikeSeries => m.series.find((s) => s.id.endsWith(`:${id}`)) as LineLikeSeries;
export const values = (m: IndicatorModel, id: string): Array<number | null> => series(m, id).points.map((p) => p.value);
export const shownAs = (a: ArrayLike<number>): Array<number | null> => Array.from(a, (v) => (Number.isFinite(v) ? v : null));

/** Without the instance's name, and without the settings themselves. */
const picture = (m: IndicatorModel, instance: string): string => JSON.stringify({ ...m, id: '', inputs: [], inputValues: {} }).replaceAll(`"${instance}:`, '":');

/** Live prices, new candles, other settings, another symbol, more history, a corrected candle
 *  and a second instance: always the picture a first run gives. */
export async function expectSameAsFresh(study: string, settings: Array<Record<string, InputValue>>): Promise<void> {
    const all = candles(160, 5);
    let fresh = 0;
    const check = async (bars: OHLCV[], inputs: Record<string, InputValue>, instance: string, symbol = 'X'): Promise<void> => {
        const name = `fresh${fresh++}`;
        const again = picture(await chart(study, bars, inputs, instance, symbol), instance);
        expect(again === picture(await chart(study, bars, inputs, name, symbol), name), `${bars.length} candles, ${JSON.stringify(inputs)}`).toBe(true);
    };
    for (let n = 140; n < 146; n++) {
        for (const move of [0, 3, -5]) {
            const live = all.slice(0, n);
            const last = live[n - 1]!;
            const close = last.close + move;
            live[n - 1] = { ...last, close, high: Math.max(last.high, close), low: Math.min(last.low, close) };
            await check(live, settings[0]!, 'a');
            await check(live, settings[n % settings.length]!, 'b');
        }
    }
    const [first] = settings as [Record<string, InputValue>];
    await check(candles(145, 9), first, 'a', 'Y');
    await check(candles(145, 9), first, 'a'); // other candles under the same name
    await check(all.slice(20, 145), first, 'a');
    await check(all.slice(0, 145), first, 'a');
    await check(all.slice(0, 145).map((b, i) => (i === 100 ? { ...b, close: b.close + 1, high: b.high + 1 } : b)), first, 'a');
    await check(all.slice(0, 100), first, 'a');
}

/** The best of a few runs, in ms. */
function time(run: () => void, runs: number): string {
    let best = Infinity;
    for (let i = 0; i < runs; i++) {
        const t = performance.now();
        run();
        best = Math.min(best, performance.now() - t);
    }
    return best.toFixed(1);
}

/** Engine, drawing and calculation together: everything again, and only a live price. */
export async function printTiming(study: string, sizes: number[]): Promise<void> {
    for (const n of sizes) {
        const bars = candles(n, 3);
        const engine = new StudyEngine();
        const prepared = await engine.prepare(study, `timing${n}`);
        let models = 0;
        const session = engine.execute(
            { prepared, market: { symbol: 'X', timeframe: '60' }, bars, getBars: () => bars, mode: 'static', inputs: { candles: n } },
            { onModel: () => models++ },
        );
        await new Promise((r) => setTimeout(r, 0)); // it asks for older candles first; there are none
        const redraw = (): void => (session as unknown as { run(): void }).run();
        const full = time(() => {
            bars[0] = { ...bars[0]!, high: bars[0]!.high + 0.01 };
            redraw();
        }, 5);
        const live = time(() => {
            const last = bars[n - 1]!;
            bars[n - 1] = { ...last, close: last.close + 0.01, high: last.high + 0.01 };
            redraw();
        }, 12);
        session.stop();
        console.log(`${study}, ${n} candles: everything ${full} ms, a live price ${live} ms`);
        expect(models).toBe(18);
    }
}
