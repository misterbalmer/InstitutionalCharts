// The chart's timeframe strings ↔ the labels the Rust side reports per venue.
// Chart: bare minutes ('1', '240', '4320'), 'D' / 'W' / 'M' with an optional count.
// Venue labels (Timeframe::source_label): '1' … '720', '1D', '2D', '3D', '1W', '1M', '3M'.

const UNIT_MINUTES: Record<string, number> = { '': 1, D: 1_440, W: 10_080, M: 43_200 };

/** Minutes in a chart timeframe, or null for one the app does not know (seconds, ticks, ranges). */
export function tfMinutes(tf: string): number | null {
    const m = /^(\d*)([DWM]?)$/.exec(tf.trim());
    if (!m || (m[1] === '' && m[2] === '')) return null;
    const count = m[1] === '' ? 1 : Number(m[1]);
    const unit = UNIT_MINUTES[m[2] ?? ''];
    if (!Number.isFinite(count) || count <= 0 || unit === undefined) return null;
    return count * unit;
}

/** The venue label for a chart timeframe ('240' → '240', 'D' → '1D', '4320' → '3D'). */
export function venueLabel(tf: string): string | null {
    const min = tfMinutes(tf);
    if (min == null) return null;
    if (min % 43_200 === 0) return `${min / 43_200}M`;
    if (min % 10_080 === 0) return `${min / 10_080}W`;
    if (min % 1_440 === 0) return `${min / 1_440}D`;
    return String(min);
}

/** The chart's canonical form of a venue label, for `SymbolInfo.timeframes.list`. */
export function chartForm(label: string): string {
    if (label === '1W') return 'W';
    if (label === '1D') return 'D';
    if (label === '1M') return 'M';
    return label;
}
