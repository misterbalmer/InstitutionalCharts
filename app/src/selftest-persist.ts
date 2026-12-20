// Self-test across a real restart (debug builds only). Phase 1 sets up state and exits;
// the runner keeps the data directory, waits, and starts phase 2, which checks that it
// all came back and that alerts caught up on the time the app was not running.
//
// Alert catch-up is checked against the exchange: phase 1 places levels just outside the
// forming minute's range on Binance USDⓈ-M BTCUSDT and records which fired while it ran.
// Phase 2 reads the exchange's 1-minute candles for the downtime: an alert that had not
// fired must have fired "late" exactly when those candles crossed its level.
import type { VelaWorkspace } from '@vela/workspace';
import { api, type Alert, type AlertEvent } from './ipc';
import { alertsModel } from './alerts-ui';
import type { Prefs } from './prefs';
import type { WatchlistStore } from './watchlist-store';

const MARKER = 'selftest.persist';
const CHART = { key: 'bybit_linear:ETHUSDT', tf: '240' };
const LIST = { name: 'Persistence check', section: 'Restart', items: ['okx_swap:BTC-USDT-SWAP', 'hyperliquid_perp:ETH', 'binance_spot:SOLUSDT'] };

interface Marker {
    endedAt: number;
    drawingPrice: number;
    indicatorType: string;
    alerts: { id: number; level: number; dir: 'up' | 'down'; firedLive: boolean }[];
}

export interface PersistHost {
    ws: VelaWorkspace;
    check: (name: string, fn: () => Promise<{ ok: boolean } & Record<string, unknown>>) => Promise<void>;
    switchTo: (symbol: string, tf: string) => Promise<{ bars: number } | null>;
    sleep: (ms: number) => Promise<void>;
    prefs: Prefs;
    watchlists: WatchlistStore;
    phase: 1 | 2;
}

export async function runPersist(h: PersistHost): Promise<void> {
    if (h.phase === 1) await phase1(h);
    else await phase2(h);
}

async function phase1({ ws, check, switchTo, sleep, prefs, watchlists }: PersistHost): Promise<void> {
    const marker: Marker = { endedAt: 0, drawingPrice: 0, indicatorType: '', alerts: [] };

    await check('restart, phase 1: chart, drawing, indicator and watchlist set up', async () => {
        const r = await switchTo(CHART.key, CHART.tf);
        const c = ws.chart;
        for (const d of c.drawings.all()) c.drawings.remove(d.id);
        const h = await api.history('bybit_linear', 'ETHUSDT', CHART.tf, { limit: 2 });
        marker.drawingPrice = h.bars.at(-1)!.close;
        const added = c.drawings.add('hline', { anchors: [{ time: h.bars.at(-1)!.time, price: marker.drawingPrice }] });
        const infos = await c.availableNativeIndicators();
        const pick = infos.find((i) => i.supported && !i.present && /rsi/i.test(i.type)) ?? infos.find((i) => i.supported && !i.present)!;
        c.addNativeIndicator(pick.type);
        marker.indicatorType = pick.type;
        const list = watchlists.createList(LIST.name);
        const sec = watchlists.addSection(LIST.section);
        for (const k of LIST.items) watchlists.add(k, list, sec.id);
        return { ok: !!r && !!added, bars: r?.bars, drawingPrice: marker.drawingPrice, indicator: pick.type, list: LIST.name };
    });

    await check('restart, phase 1: alerts armed and last prices saved', async () => {
        const hist = await api.history('binance_usdm', 'BTCUSDT', '1', { limit: 2 });
        const forming = hist.bars.at(-1)!;
        const created: Alert[] = [];
        for (const [level, dir] of [
            [Number((forming.high + 0.1).toFixed(1)), 'up'],
            [Number((forming.low - 0.1).toFixed(1)), 'down'],
        ] as const) {
            const a = await alertsModel.save({
                id: 0,
                instrument: 'binance_usdm:BTCUSDT',
                condition: 'crossing',
                price: level,
                frequency: 'once',
                cooldownMs: 60_000,
                enabled: true,
                sound: false,
                note: 'self-test restart',
                createdAt: 0,
                lastTriggeredAt: null,
                triggerCount: 0,
            });
            created.push(a);
            marker.alerts.push({ id: a.id, level, dir, firedLive: false });
        }
        // The alert service saves its last prices every 30 s; the catch-up starts from them.
        await sleep(40_000);
        const events = await api.alertEvents(100);
        for (const m of marker.alerts) m.firedLive = events.some((e) => e.alertId === m.id && !e.late);
        return { ok: created.length === 2, alerts: marker.alerts };
    });

    await sleep(1_500); // drawings and workspace state are saved on a short debounce
    marker.endedAt = Date.now();
    prefs.setJson(MARKER, marker);
    await prefs.flush();
}

async function phase2({ ws, check, sleep, prefs, watchlists }: PersistHost): Promise<void> {
    const marker = prefs.json<Marker | null>(MARKER, null);
    await check('restart, phase 2: phase 1 left its marker', async () => ({ ok: !!marker, downtimeS: marker ? Math.round((Date.now() - marker.endedAt) / 1000) : null }));
    if (!marker) return;

    await check('restart: chart instrument, timeframe, drawing and indicator restored', async () => {
        let c = ws.chart;
        for (let i = 0; i < 40 && c.drawings.all().length === 0; i++) {
            await sleep(250);
            c = ws.chart;
        }
        // The workspace's symbol already carries the venue (`venue:SYMBOL`).
        const sym = c.market.symbol ?? '';
        const market = sym.includes(':') ? sym : `${c.market.provider}:${sym}`;
        const tf = c.market.timeframe;
        const drawings = c.drawings.all();
        const indicators = c.indicators().map((x) => x.nativeType);
        const drawingOk = drawings.length === 1 && Math.abs((drawings[0]!.anchors[0]!.price ?? NaN) - marker.drawingPrice) < 1e-9;
        return { ok: market === CHART.key && String(tf) === CHART.tf && drawingOk && indicators.includes(marker.indicatorType), market, tf, drawings: drawings.length, drawingPrice: drawings[0]?.anchors[0]?.price, indicators };
    });

    await check('restart: watchlist, section and items restored', async () => {
        const list = watchlists.lists.find((l) => l.name === LIST.name);
        const sec = list?.sections.find((s) => s.name === LIST.section);
        return { ok: !!sec && LIST.items.every((k) => sec.items.includes(k)), lists: watchlists.lists.map((l) => l.name), items: sec?.items };
    });

    await check('restart: alerts caught up on the downtime, exactly as the exchange’s 1-minute candles crossed', async () => {
        // The catch-up runs as the alert feeds start; give it time to read history.
        await sleep(20_000);
        const from = Math.floor(marker.endedAt / 60_000) * 60_000;
        const hist = await api.history('binance_usdm', 'BTCUSDT', '1', { from, limit: 1000 });
        const bars = hist.bars.filter((b) => b.time >= from);
        const hi = Math.max(...bars.map((b) => b.high));
        const lo = Math.min(...bars.map((b) => b.low));
        const events: AlertEvent[] = await api.alertEvents(200);
        const rows = await api.alerts();
        const results = marker.alerts.map((m) => {
            const crossed = m.dir === 'up' ? hi >= m.level : lo <= m.level;
            const late = events.find((e) => e.alertId === m.id && e.late);
            const row = rows.find((r) => r.id === m.id);
            return { ...m, crossedWhileClosed: crossed, firedLate: !!late, latePrice: late?.price, enabledAfter: row?.enabled };
        });
        const judged = results.filter((r) => !r.firedLive);
        const ok = rows.length >= 2 && judged.every((r) => r.firedLate === r.crossedWhileClosed && (!r.firedLate || r.enabledAfter === false));
        for (const m of marker.alerts) await alertsModel.remove(m.id).catch(() => {});
        return { ok, downtimeBars: bars.length, downtimeHigh: hi, downtimeLow: lo, results, judged: judged.length };
    });
}
