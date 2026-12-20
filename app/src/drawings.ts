// Drawings belong to an INSTRUMENT (venue + symbol), not to a chart cell: switching a chart
// to another instrument shows that instrument's drawings, switching back brings the first
// set back, and two cells on the same instrument share one set (the last edit wins).
//
// The chart drops its drawings synchronously when a switch STARTS (`clearOnSymbolChange`),
// so a save that read the chart later could store the empty set under the old instrument.
// Every change is therefore snapshotted the moment it happens, keyed by the instrument
// shown at that moment; only the disk write is deferred.
import type { Vela } from '@vela/Vela';
import { api } from './ipc';
import { chartInstrument } from './instrument';

const WRITE_DELAY_MS = 400;

export class DrawingBook {
    private readonly docs = new Map<string, string>();
    private readonly dirty = new Map<string, string | null>();
    private timer: ReturnType<typeof setTimeout> | null = null;
    private readonly charts = new Set<Vela>();

    constructor(initial: Record<string, string>) {
        for (const [k, v] of Object.entries(initial)) this.docs.set(k, v);
    }

    /** Follow one chart: restore its instrument's drawings now and on every switch. */
    attach(chart: Vela): () => void {
        this.charts.add(chart);
        let shown = chartInstrument(chart);
        // Set by the loads we perform, so their `drawing:replaced` is not saved back as an edit.
        let restoring = false;
        const restore = (key: string | null): void => {
            shown = key;
            const doc = key ? this.docs.get(key) : undefined;
            restoring = true;
            try {
                if (doc) chart.drawings.fromJSON(JSON.parse(doc));
                else if (chart.drawings.all().length > 0) chart.drawings.clear();
            } catch (e) {
                console.warn(`[institutionalcharts] drawings for ${key} could not be restored`, e);
            } finally {
                restoring = false;
            }
        };
        const snapshot = (): void => {
            if (restoring || !shown) return;
            // Mid-switch (the new instrument is set but not yet restored): the chart's
            // content belongs to no stored instrument yet.
            if (chartInstrument(chart) !== shown) return;
            const doc = chart.drawings.toJSON();
            const empty = doc.drawings.length === 0 && (doc.groups?.length ?? 0) === 0;
            this.put(shown, empty ? null : JSON.stringify(doc));
        };
        const sync = (): void => {
            const next = chartInstrument(chart);
            if (next !== shown) restore(next);
        };
        // The chart may already carry drawings from the restored workspace document: those
        // belong to the instrument it shows. Our store wins; a set only the document knows is adopted.
        if (shown) {
            if (this.docs.has(shown)) restore(shown);
            else snapshot();
        }
        const offs = [
            // `load:start` is the earliest moment the new identity is readable; a switch made
            // while another load is in flight emits none, so `market:changed` backs it up.
            chart.on('load:start', sync),
            chart.on('market:changed', sync),
            chart.on('drawing:created', snapshot),
            chart.on('drawing:edited', snapshot),
            chart.on('drawing:removed', snapshot),
            chart.on('drawing:history', snapshot),
            chart.on('drawing:groups', snapshot),
            chart.on('drawing:replaced', ({ cause }) => {
                // 'symbol' is the switch-time clear — never an edit of the old instrument.
                if (cause === 'load') snapshot();
            }),
        ];
        return () => {
            this.charts.delete(chart);
            for (const off of offs) off();
        };
    }

    private put(key: string, doc: string | null): void {
        if (doc == null) this.docs.delete(key);
        else this.docs.set(key, doc);
        this.dirty.set(key, doc);
        this.timer ??= setTimeout(() => void this.flush(), WRITE_DELAY_MS);
    }

    async flush(): Promise<void> {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        const batch = [...this.dirty];
        this.dirty.clear();
        for (const [k, v] of batch) {
            try {
                await api.drawingsSet(k, v);
            } catch (e) {
                console.error(`[institutionalcharts] could not save drawings for ${k}`, e);
            }
        }
    }

    count(key: string): number {
        const doc = this.docs.get(key);
        if (!doc) return 0;
        try {
            return (JSON.parse(doc) as { drawings?: unknown[] }).drawings?.length ?? 0;
        } catch {
            return 0;
        }
    }
}
