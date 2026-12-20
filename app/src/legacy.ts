// Upgrade from CandleDesk, this app's former name. The Rust side carries the database over
// on the first start (src-tauri/src/legacy.rs); two stored names in it still carry the old
// name: the key of the workspace document, and the ids of the app's own side panels inside
// it (the open panel, dragged widths, pinned panels). Renamed once, at boot, before the
// workspace reads its document, through Vela's own document reader and writer.
import { decodeState, encodeState, type PanelsState } from '@vela/workspace/persist';
import type { Prefs } from './prefs';

const LEGACY_WORKSPACE_KEY = 'workspace.candledesk';

/** CandleDesk's panel ids → this app's (the ids the panels register with). */
export interface PanelRenames {
    [legacyId: string]: string;
}

/**
 * Move the CandleDesk workspace document to `workspaceKey`, renaming the panel ids in it.
 * Does nothing once done; a document already saved under the new key is never replaced.
 */
export function adoptLegacyWorkspace(prefs: Pick<Prefs, 'get' | 'set'>, workspaceKey: string, panels: PanelRenames): void {
    const raw = prefs.get(LEGACY_WORKSPACE_KEY);
    if (raw == null) return;
    if (prefs.get(workspaceKey) == null) {
        const doc = decodeState(raw);
        if (doc) {
            if (doc.panels) doc.panels = renamePanels(doc.panels, panels);
            prefs.set(workspaceKey, encodeState(doc));
        } else {
            // Vela could not read it either, so it would start from defaults; keep it as is.
            prefs.set(workspaceKey, raw);
        }
    }
    prefs.set(LEGACY_WORKSPACE_KEY, null);
}

export function renamePanels(state: PanelsState, renames: PanelRenames): PanelsState {
    const id = (v: string): string => renames[v] ?? v;
    const out: PanelsState = {};
    if (state.open != null) out.open = id(state.open);
    if (state.widths) out.widths = Object.fromEntries(Object.entries(state.widths).map(([k, w]) => [id(k), w]));
    if (state.pinned) out.pinned = state.pinned.map(id);
    return out;
}
