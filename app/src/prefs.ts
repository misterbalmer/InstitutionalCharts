// App preferences and the workspace document, kept in the local SQLite store (kv table).
// Loaded once at boot, so every read is synchronous; writes are coalesced per key.
import type { VelaStorage } from '@vela/widget/persist';
import { api } from './ipc';

const WRITE_DELAY_MS = 300;

export class Prefs {
    private readonly values = new Map<string, string>();
    private readonly pending = new Map<string, string | null>();
    private timer: ReturnType<typeof setTimeout> | null = null;

    constructor(initial: Record<string, string>) {
        for (const [k, v] of Object.entries(initial)) this.values.set(k, v);
    }

    get(key: string): string | null {
        return this.values.get(key) ?? null;
    }

    json<T>(key: string, fallback: T): T {
        const raw = this.get(key);
        if (raw == null) return fallback;
        try {
            return JSON.parse(raw) as T;
        } catch {
            return fallback;
        }
    }

    set(key: string, value: string | null): void {
        if (value == null) this.values.delete(key);
        else this.values.set(key, value);
        this.pending.set(key, value);
        this.timer ??= setTimeout(() => void this.flush(), WRITE_DELAY_MS);
    }

    setJson(key: string, value: unknown): void {
        this.set(key, JSON.stringify(value));
    }

    bool(key: string, fallback: boolean): boolean {
        const v = this.get(key);
        return v == null ? fallback : v === 'true';
    }

    async flush(): Promise<void> {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        const batch = [...this.pending];
        this.pending.clear();
        for (const [k, v] of batch) {
            try {
                await api.kvSet(k, v);
            } catch (e) {
                console.error(`[institutionalcharts] could not save ${k}`, e);
            }
        }
    }
}

/** The workspace document (layout, cells, indicators, settings) under `workspace.<key>`. */
export function workspaceStorage(prefs: Prefs): VelaStorage {
    return {
        get: (key) => prefs.get(`workspace.${key}`),
        set: (key, value) => prefs.set(`workspace.${key}`, value),
        remove: (key) => prefs.set(`workspace.${key}`, null),
    };
}
