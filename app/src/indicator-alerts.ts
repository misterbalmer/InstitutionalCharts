// Notifications of the compiled indicators. The indicators themselves notice the events (while
// the window is open or hidden in the tray); this keeps their history, shows the desktop
// notification, and catches up on what the charts of the last session missed while the app
// was closed.
import { invoke } from '@tauri-apps/api/core';
import type { Vela } from '@vela/Vela';
import { announceMissedSince, stopAnnouncingMissed, type MissedSignal } from './indicators/engine';
import type { Prefs } from './prefs';

const HISTORY_KEY = 'indicatorAlerts.history';
const SEEN_KEY = 'indicatorAlerts.lastRunning';
const HISTORY_MAX = 200;
const SAVE_SEEN_MS = 30_000;
/** Restored charts have loaded by then; what is added later has missed nothing. */
const RESTORE_MS = 120_000;
/** As for price alerts. */
const MAX_AWAY_MS = 90 * 86_400_000;

export interface IndicatorEvent {
    symbol: string;
    /** Missing in events saved by the first version. */
    timeframe?: string;
    indicator: string;
    title: string;
    message: string;
    /** Open time of the candle. */
    time: number;
    /** When it was reported. */
    at: number;
    late: boolean;
}

/** `e` is already known: from a second chart, or announced live before a restart that finds it
 *  again (whose text may differ). Copies with other settings differ in the text. */
const known = (h: IndicatorEvent, e: IndicatorEvent): boolean =>
    h.symbol === e.symbol && h.timeframe === e.timeframe && h.indicator === e.indicator && h.title === e.title && h.time === e.time && (h.message === e.message || (e.late && !h.late));

export class IndicatorAlerts {
    history: IndicatorEvent[];
    private readonly listeners = new Set<() => void>();

    constructor(
        private readonly prefs: Prefs,
        private readonly chime: () => void,
    ) {
        const saved = prefs.json<unknown>(HISTORY_KEY, []);
        this.history = Array.isArray(saved) ? (saved as IndicatorEvent[]).filter((e) => typeof e?.symbol === 'string' && typeof e.at === 'number') : [];
    }

    on(cb: () => void): () => void {
        this.listeners.add(cb);
        return () => this.listeners.delete(cb);
    }

    clear(): void {
        this.history = [];
        this.save();
    }

    /** Vela shows the toast. */
    attach(chart: Vela): () => void {
        return chart.on('alert', (a) => {
            this.add([{ symbol: chart.market.symbol ?? '', timeframe: chart.market.timeframe ?? '', indicator: a.indicator ?? '', title: a.title ?? '', message: a.message, time: a.time, at: Date.now(), late: false }]);
        });
    }

    /** Report what the indicators on `charts` find for the time since the app last ran. */
    catchUp(charts: Iterable<string>, toast: (text: string) => void): void {
        const since = this.prefs.json<number>(SEEN_KEY, 0);
        const seen = (): void => this.prefs.setJson(SEEN_KEY, Date.now());
        if (since > 0 && Date.now() - since < MAX_AWAY_MS) {
            announceMissedSince(since, charts, (found: MissedSignal[]) => {
                const added = this.add(found.map((f) => ({ ...f, at: Date.now(), late: true })));
                if (added > 0) toast(`${found[0]!.indicator}: ${added} ${added === 1 ? 'alert' : 'alerts'} while InstitutionalCharts was closed (Alerts, History)`);
            });
            setTimeout(stopAnnouncingMissed, RESTORE_MS);
        }
        seen();
        setInterval(seen, SAVE_SEEN_MS);
    }

    private add(events: IndicatorEvent[]): number {
        const fresh = events.filter((e) => !this.history.some((h) => known(h, e)));
        if (fresh.length === 0) return 0;
        this.history = [...fresh.reverse(), ...this.history].slice(0, HISTORY_MAX);
        this.save();
        const e = fresh[0]!;
        const title = fresh.length === 1 ? `${e.symbol.split(':').slice(1).join(':')} ${e.title}` : `${fresh.length} alerts of ${e.indicator}`;
        const body = `${e.indicator} · ${e.message}${e.late ? ' · happened while InstitutionalCharts was closed' : ''}`;
        this.chime();
        void invoke('plugin:notification|notify', { options: { title, body } }).catch((err: unknown) => console.warn('[institutionalcharts] desktop notification failed', err));
        return fresh.length;
    }

    private save(): void {
        this.prefs.setJson(HISTORY_KEY, this.history);
        for (const l of this.listeners) l();
    }
}