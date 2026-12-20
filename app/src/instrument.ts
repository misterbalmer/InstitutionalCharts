// Instrument identity everywhere in the app: `venue:SYMBOL` (e.g. `binance_usdm:BTCUSDT`,
// `hyperliquid_perp:xyz:TSLA`). It is also the chart symbol, the drawings key and the
// alerts key, so the same ticker on two venues or markets never shares anything.
import type { Vela } from '@vela/Vela';

let venueIds: ReadonlySet<string> = new Set();
let venueNames = new Map<string, string>();

export function setVenues(list: ReadonlyArray<{ id: string; name: string }>): void {
    venueIds = new Set(list.map((v) => v.id));
    venueNames = new Map(list.map((v) => [v.id, v.name]));
}

export function venueName(id: string): string {
    return venueNames.get(id) ?? id;
}

export function splitKey(key: string): { venue: string; symbol: string } | null {
    const i = key.indexOf(':');
    if (i <= 0) return null;
    const venue = key.slice(0, i);
    return venueIds.has(venue) ? { venue, symbol: key.slice(i + 1) } : null;
}

/** The instrument a chart shows, or null before it resolved one. */
export function chartInstrument(chart: Vela): string | null {
    const m = chart.market;
    const symbol = m.symbol ?? '';
    if (!symbol) return null;
    if (splitKey(symbol)) return symbol;
    return m.provider && venueIds.has(m.provider) ? `${m.provider}:${symbol}` : null;
}
