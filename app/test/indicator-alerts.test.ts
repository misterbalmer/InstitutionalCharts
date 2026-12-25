import { expect, it, vi } from 'vitest';
import type { Vela } from '@vela/Vela';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => {}) }));
const missed = vi.hoisted(() => ({ report: (_: unknown[]): void => {} }));
vi.mock('../src/indicators/engine', () => ({ announceMissedSince: (_: number, __: unknown, report: typeof missed.report) => (missed.report = report), stopAnnouncingMissed: () => {} }));
import { IndicatorAlerts } from '../src/indicator-alerts';
import type { Prefs } from '../src/prefs';

const alert = { indicator: 'ORB', title: 'Above', message: 'at 100', time: 1 };
function setup() {
    const chime = vi.fn();
    const prefs = { json: <T,>(key: string, d: T): T => (key.endsWith('lastRunning') ? ((Date.now() - 60_000) as T) : d), setJson: () => {} } as unknown as Prefs;
    const alerts = new IndicatorAlerts(prefs, chime);
    const chart = (timeframe: string) => {
        let fire = (_: typeof alert): void => {};
        alerts.attach({ market: { symbol: 'v:X', timeframe }, on: (_: string, cb: typeof fire) => ((fire = cb), () => {}) } as unknown as Vela);
        return (a: Partial<typeof alert> = {}): void => fire({ ...alert, ...a });
    };
    return { alerts, chime, chart };
}

it('keeps and announces the same event of two timeframes', () => {
    const { alerts, chime, chart } = setup();
    chart('15')();
    chart('60')();
    expect(alerts.history.map((e) => e.timeframe)).toEqual(['60', '15']);
    expect(chime).toHaveBeenCalledTimes(2);
});

it('keeps two copies with different results apart, and the same event on two charts together', () => {
    const { alerts, chart } = setup();
    chart('15')();
    chart('15')();
    chart('15')({ message: 'at 200' });
    expect(alerts.history).toHaveLength(2);
});

it('after a restart keeps the event of each copy, and none that was already announced', () => {
    vi.useFakeTimers();
    const { alerts, chart } = setup();
    const found = { ...alert, symbol: 'v:X', timeframe: '15' };
    chart('15')();
    alerts.catchUp([], () => {});
    missed.report([{ ...found, message: 'at 100.5' }]); // the one announced live, worded anew
    expect(alerts.history).toHaveLength(1);
    missed.report([{ ...found, time: 2 }]);
    missed.report([{ ...found, time: 2, message: 'at 200' }]); // the second copy
    missed.report([{ ...found, time: 2 }]); // the same on a second chart
    expect(alerts.history.map((e) => e.message)).toEqual(['at 200', 'at 100', 'at 100']);
    vi.useRealTimers();
});
