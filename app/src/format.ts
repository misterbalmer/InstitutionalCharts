// Prices on each exchange's own grid, shown with its own digits — never float noise.
//
// The rule comes with the instrument list (`priceRule`, see crates/market/src/precision.rs,
// which this mirrors): a fixed tick size (Binance, Bybit, OKX), or Hyperliquid's "up to 5
// significant figures, but no more than MAX_DECIMALS − szDecimals decimal places; integer
// prices are always allowed". The backend validates and stores alert levels by the same rule.

export type PriceRule = { kind: 'tick'; tick: number } | { kind: 'significantFigures'; figures: number; maxDecimals: number };

const rules = new Map<string, PriceRule>();

/** Record an instrument's price rule (from its instrument list), by `venue:symbol`. */
export function setPriceRule(key: string, rule: PriceRule | null | undefined): void {
    if (rule) rules.set(key, rule);
}

export function priceRuleOf(key: string): PriceRule | undefined {
    return rules.get(key);
}

/** Fraction digits of a tick size: 0.01 → 2, 0.5 → 1, 5e-7 → 7, 10 → 0. */
export function tickDecimals(tick: number): number {
    for (let d = 0; d <= 15; d++) {
        const scaled = tick * 10 ** d;
        if (Math.abs(scaled - Math.round(scaled)) <= Math.abs(scaled) * 1e-9) return d;
    }
    return 15;
}

/** Digits before the decimal point: 0.0123 → -1, 9.5 → 1, 47673 → 5. */
function intDigits(p: number): number {
    let k = Math.floor(Math.log10(p));
    while (10 ** k > p) k--;
    while (10 ** (k + 1) <= p) k++;
    return k + 1;
}

/** Fraction digits a valid price near `price` carries. */
export function decimalsAt(rule: PriceRule, price: number): number {
    if (rule.kind === 'tick') return tickDecimals(rule.tick);
    if (!(price > 0) || !Number.isFinite(price)) return rule.maxDecimals;
    return Math.min(rule.maxDecimals, Math.max(0, rule.figures - intDigits(price)));
}

/** The distance from `price` to the next valid price above it. */
export function stepAt(rule: PriceRule, price: number): number {
    return rule.kind === 'tick' ? rule.tick : 10 ** -decimalsAt(rule, price);
}

/** The valid price nearest `price`. */
export function roundPrice(rule: PriceRule, price: number): number {
    if (!Number.isFinite(price)) return price;
    if (rule.kind === 'tick') return Number((Math.round(price / rule.tick) * rule.tick).toFixed(tickDecimals(rule.tick)));
    return Number(price.toFixed(decimalsAt(rule, price)));
}

/** Whether `price` is a price the exchange can print. */
export function isValidPrice(rule: PriceRule, price: number): boolean {
    if (!(price > 0) || !Number.isFinite(price)) return false;
    return Math.abs(roundPrice(rule, price) - price) <= stepAt(rule, price) * 1e-6;
}

const formats = new Map<string, Intl.NumberFormat>();

/** Making a number format costs far more than using one, and indicators print hundreds of prices. */
function digits(min: number, max: number): Intl.NumberFormat {
    const key = `${min}/${max}`;
    let f = formats.get(key);
    if (!f) formats.set(key, (f = new Intl.NumberFormat('en-US', { minimumFractionDigits: min, maximumFractionDigits: max })));
    return f;
}

/** `price` with exactly the digits the exchange quotes it with (trailing zeros kept), e.g.
 *  `47,634.80` on a 0.01 tick, `47,673` on Hyperliquid. `at` picks the digits of a
 *  difference (a 24h change reads with the digits of the price it changed). Before the
 *  instrument list has arrived, the price shows with up to 8 digits and no trailing zeros. */
export function formatPrice(key: string, price: number, at: number = price): string {
    if (!Number.isFinite(price)) return '—';
    const rule = rules.get(key);
    if (!rule) return digits(0, price >= 1000 ? 2 : price >= 1 ? 4 : 8).format(price);
    const d = decimalsAt(rule, Math.abs(at));
    return digits(d, d).format(roundPrice(rule.kind === 'tick' ? rule : { kind: 'tick', tick: 10 ** -d }, price));
}

export function formatPct(p: number): string {
    if (!Number.isFinite(p)) return '—';
    return `${p >= 0 ? '+' : ''}${(p * 100).toFixed(2)}%`;
}
