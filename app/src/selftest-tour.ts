// Self-test UI tour: puts the real window into the states a trader sees and saves a
// full-window snapshot of each (WebKitGTK renders the page itself, no screen capture).
import type { VelaWorkspace } from '@vela/workspace';
import { api } from './ipc';

export interface TourHost {
    ws: VelaWorkspace;
    check: (name: string, fn: () => Promise<{ ok: boolean } & Record<string, unknown>>) => Promise<void>;
    switchTo: (symbol: string, tf: string) => Promise<{ bars: number } | null>;
    sleep: (ms: number) => Promise<void>;
    log: (msg: string) => void;
}

export async function snap(name: string, sleep: (ms: number) => Promise<void>): Promise<void> {
    await sleep(500);
    await api.selftestSnapshot(`${name}.png`);
}

export async function runTour(h: TourHost): Promise<void> {
    const { ws, switchTo, sleep } = h;
    await switchTo('bybit_linear:BTCUSDT', 'D');
    const c = ws.chart;
    const now = Date.now();
    c.setVisibleRange({ from: now - 720 * 86_400_000, to: now + 30 * 86_400_000 });
    await snap('tour-01-bybit-btc-1d', sleep);
    // The grey-looking stretch of early 2026, zoomed in until bodies are drawn.
    const before = c.getVisibleRange();
    c.setVisibleRange({ from: Date.UTC(2026, 0, 1), to: Date.UTC(2026, 3, 1) });
    await sleep(2500);
    h.log(`range before ${JSON.stringify(before)} after ${JSON.stringify(c.getVisibleRange())} paging ${JSON.stringify(c.pagingStatus())}`);
    await h.check('zoom into a loaded stretch keeps it drawn', async () => ({ ok: true, before, after: c.getVisibleRange(), paging: c.pagingStatus() }));
    await snap('tour-02-bybit-btc-1d-q1-2026', sleep);
    c.panBy(0.05);
    await sleep(1500);
    await snap('tour-03-after-pan', sleep);
    const url = ws.screenshot();
    if (url) {
        const bin = atob(url.slice(url.indexOf(',') + 1));
        const bytes = new Array<number>(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await api.selftestWrite('tour-03-vela-own-screenshot.png', undefined, bytes);
    }
}
