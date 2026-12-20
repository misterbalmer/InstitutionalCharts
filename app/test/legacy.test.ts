import { describe, expect, it } from 'vitest';
import { decodeState } from '@vela/workspace/persist';
import { adoptLegacyWorkspace, renamePanels } from '../src/legacy';
// A workspace document exactly as CandleDesk saved it (an evaluation install, 9 December 2026).
import SAVED from './fixtures/candledesk-workspace.json?raw';

const RENAMES = {
    'candledesk.watchlist': 'institutionalcharts.watchlist',
    'candledesk.alerts': 'institutionalcharts.alerts',
    'candledesk.app': 'institutionalcharts.app',
};

function store(initial: Record<string, string>) {
    const values = new Map(Object.entries(initial));
    return {
        values,
        get: (k: string) => values.get(k) ?? null,
        set: (k: string, v: string | null) => (v == null ? values.delete(k) : values.set(k, v)),
    };
}

describe('upgrade from CandleDesk', () => {
    it('moves the workspace document to the new key with the panel ids renamed, and nothing else changed', () => {
        const prefs = store({ 'workspace.candledesk': SAVED, watchlists: '[]' });
        adoptLegacyWorkspace(prefs, 'workspace.institutionalcharts', RENAMES);

        expect(prefs.get('workspace.candledesk')).toBeNull();
        // What Vela restores from it: the same document, with the open panel renamed.
        const before = decodeState(SAVED)!;
        const after = decodeState(prefs.get('workspace.institutionalcharts')!)!;
        expect(before.panels).toEqual({ open: 'candledesk.watchlist' });
        expect(after.panels).toEqual({ open: 'institutionalcharts.watchlist' });
        expect({ ...after, panels: null }).toEqual({ ...before, panels: null });
        expect(after.charts[0]?.symbol).toBe('binance_spot:ETHUSDT');
        expect(prefs.get('watchlists')).toBe('[]');
    });

    it('renames widths and pinned panels, and keeps ids it does not know', () => {
        expect(
            renamePanels({ open: 'vela.objects', widths: { 'candledesk.alerts': 320, 'vela.objects': 280 }, pinned: ['candledesk.app'] }, RENAMES),
        ).toEqual({ open: 'vela.objects', widths: { 'institutionalcharts.alerts': 320, 'vela.objects': 280 }, pinned: ['institutionalcharts.app'] });
    });

    it('never replaces a document already saved under the new name, and does nothing once done', () => {
        const prefs = store({ 'workspace.candledesk': SAVED, 'workspace.institutionalcharts': '{"version":1,"layout":"2"}' });
        adoptLegacyWorkspace(prefs, 'workspace.institutionalcharts', RENAMES);
        expect(prefs.get('workspace.institutionalcharts')).toBe('{"version":1,"layout":"2"}');
        expect(prefs.get('workspace.candledesk')).toBeNull();

        const snapshot = new Map(prefs.values);
        adoptLegacyWorkspace(prefs, 'workspace.institutionalcharts', RENAMES);
        expect(prefs.values).toEqual(snapshot);
    });
});
