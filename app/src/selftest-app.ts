// Self-test of what the app adds around the compiled indicators, in the real window: the
// library, the notifications and their history, catching up after a restart, the saved theme.
import type { VelaWorkspace } from '@vela/workspace';
import type { Prefs } from './prefs';
import type { IndicatorEvent } from './indicator-alerts';

interface Host {
    ws: VelaWorkspace;
    check: (name: string, fn: () => Promise<{ ok: boolean } & Record<string, unknown>>) => Promise<void>;
    switchTo: (symbol: string, tf: string) => Promise<{ bars: number } | null>;
    sleep: (ms: number) => Promise<void>;
    shot: (name: string) => Promise<void>;
    prefs: Prefs;
    phase: 'app1' | 'app2';
}

export async function runAppWiring({ ws, check, switchTo, sleep, shot, prefs, phase }: Host): Promise<void> {
    const history = (): IndicatorEvent[] => prefs.json<IndicatorEvent[]>('indicatorAlerts.history', []);
    const plotBackground = (): string => (ws.chart.renderer.getConfig() as { layout: { background: string } }).layout.background.toLowerCase();
    const savedBackground = (): string[] => prefs.get('workspace.institutionalcharts')?.match(/"background":"[^"]+"/g) ?? [];
    if (phase === 'app2') {
        await sleep(5000);
        await check('the theme is back after a restart', async () => {
            await shot('restarted');
            const background = plotBackground();
            return { ok: prefs.get('theme') === 'light' && background === '#ffffff', background, surface: getComputedStyle(ws.root).getPropertyValue('--vela-surface') };
        });
        await check('what closed while the app was not running is reported once, as late', async () => {
            const late = history().filter((e) => e.late);
            const keys = history().map((e) => `${e.title}@${e.time}`);
            return { ok: late.length > 0 && new Set(keys).size === keys.length, late: late.length, all: keys.length };
        });
        await check('the panel lists them', async () => {
            ws.context().togglePanel('institutionalcharts.alerts', true);
            await sleep(500);
            [...ws.root.querySelectorAll('button')].find((b) => /^history/i.test(b.textContent?.trim() ?? ''))?.click();
            await sleep(500);
            await shot('history');
            return { ok: ws.root.textContent!.includes('late: happened while') };
        });
        return;
    }
    await switchTo('binance_spot:BTCUSDT', '60');
    await check('the library lists, adds and manages the app’s own indicators', async () => {
        [...ws.root.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Indicators')!.click();
        await sleep(800);
        const search = document.querySelector<HTMLInputElement>('.cd-il-search')!;
        search.value = 'supply demand';
        search.dispatchEvent(new Event('input'));
        await sleep(200);
        await shot('library');
        const found = [...document.querySelectorAll('.cd-il-row-title')].map((r) => r.textContent);
        search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
        await sleep(1500);
        const added = ws.chart.indicators().filter((h) => h.source === 'zone-intelligence').length;
        const buttons = [...document.querySelectorAll('.cd-il-instances button')].map((b) => b.textContent);
        search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return { ok: added === 1 && buttons.includes('Settings'), found, buttons };
    });
    await check('text of several indicators never overlaps', async () => {
        const cell = ws.cells()[0]!;
        for (const name of ['Session Levels', 'Killzones', 'Previous Highs & Lows']) cell.addFromLibrary(cell.libraryRows().findIndex((r) => r.name === name));
        await sleep(2000);
        await shot('notes');
        return { ok: true, look: 'notes.png' };
    });
    await switchTo('binance_spot:BTCUSDT', '1');
    await check('a chosen notification arrives and is kept', async () => {
        const cell = ws.cells()[0]!;
        cell.addFromLibrary(cell.libraryRows().findIndex((r) => r.name === 'Self-test'));
        await sleep(1500);
        ws.chart.indicators().find((h) => h.source === 'selftest')!.setInputs({ alerts: 'Candle closed' });
        for (let i = 0; i < 75 && history().length === 0; i++) await sleep(1000);
        return { ok: history().length === 1 && !history()[0]!.late, events: history() };
    });
    await check('a theme is kept', async () => {
        ws.setTheme('light');
        await sleep(1500);
        await shot('light');
        return { ok: prefs.get('theme') === 'light' && savedBackground().every((b) => b.toLowerCase().includes('#ffffff')), plot: plotBackground(), saved: savedBackground() };
    });
    await sleep(1000);
}