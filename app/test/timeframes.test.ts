import { describe, expect, it } from 'vitest';
import { chartForm, tfMinutes, venueLabel } from '../src/timeframes';
import { decimalsAt, formatPrice, isValidPrice, roundPrice, setPriceRule, stepAt, tickDecimals, type PriceRule } from '../src/format';

describe('timeframes', () => {
    it('maps chart timeframes to venue labels', () => {
        expect(venueLabel('1')).toBe('1');
        expect(venueLabel('240')).toBe('240');
        expect(venueLabel('D')).toBe('1D');
        expect(venueLabel('1D')).toBe('1D');
        expect(venueLabel('3D')).toBe('3D');
        expect(venueLabel('4320')).toBe('3D');
        expect(venueLabel('W')).toBe('1W');
        expect(venueLabel('M')).toBe('1M');
        expect(venueLabel('3M')).toBe('3M');
    });
    it('rejects what it does not know', () => {
        for (const tf of ['1S', '10T', '', 'X', '0', '-5']) expect(venueLabel(tf)).toBeNull();
        expect(tfMinutes('abc')).toBeNull();
    });
    it('round-trips venue labels through the chart form', () => {
        for (const l of ['1', '3', '5', '15', '30', '60', '120', '240', '360', '720', '1D', '3D', '1W', '1M']) {
            expect(venueLabel(chartForm(l))).toBe(l);
        }
    });
});

describe('price format', () => {
    it('reads the decimals of a tick size', () => {
        expect(tickDecimals(0.01)).toBe(2);
        expect(tickDecimals(0.1)).toBe(1);
        expect(tickDecimals(0.5)).toBe(1);
        expect(tickDecimals(0.25)).toBe(2);
        expect(tickDecimals(1)).toBe(0);
        expect(tickDecimals(10)).toBe(0);
        expect(tickDecimals(5e-7)).toBe(7);
        expect(tickDecimals(0.00001)).toBe(5);
        expect(tickDecimals(1e-8)).toBe(8);
    });
    it('prints the exchange precision without float noise, trailing zeros kept', () => {
        setPriceRule('x:BTC', { kind: 'tick', tick: 0.1 });
        expect(formatPrice('x:BTC', 47504.100000000006)).toBe('47,504.1');
        expect(formatPrice('x:BTC', 47504)).toBe('47,504.0');
        expect(formatPrice('x:BTC', Number.NaN)).toBe('—');
        setPriceRule('x:PEPE', { kind: 'tick', tick: 1e-8 });
        expect(formatPrice('x:PEPE', 0.0000123)).toBe('0.00001230');
        setPriceRule('hl:BTC', { kind: 'significantFigures', figures: 5, maxDecimals: 5 });
        expect(formatPrice('hl:BTC', 47673)).toBe('47,673');
        expect(formatPrice('hl:BTC', 123.4, 47673)).toBe('123');
        setPriceRule('hl:ETH', { kind: 'significantFigures', figures: 5, maxDecimals: 4 });
        expect(formatPrice('hl:ETH', 1457.2)).toBe('1,457.2');
    });
    it('snaps to a tick grid as a decimal', () => {
        const cent: PriceRule = { kind: 'tick', tick: 0.01 };
        expect(roundPrice(cent, 47634.83272940075)).toBe(47634.83);
        expect(isValidPrice(cent, 47634.83)).toBe(true);
        expect(isValidPrice(cent, 47634.835)).toBe(false);
        const half: PriceRule = { kind: 'tick', tick: 0.5 };
        expect(roundPrice(half, 100.26)).toBe(100.5);
        expect(isValidPrice(half, 100.2)).toBe(false);
        expect(roundPrice({ kind: 'tick', tick: 1e-8 }, 0.000012345678912)).toBe(0.00001235);
        expect(isValidPrice({ kind: 'tick', tick: 0.1 }, 123456.7)).toBe(true);
    });
    it("follows Hyperliquid's documented examples", () => {
        const perp0: PriceRule = { kind: 'significantFigures', figures: 5, maxDecimals: 6 };
        const perp1: PriceRule = { kind: 'significantFigures', figures: 5, maxDecimals: 5 };
        expect(isValidPrice(perp0, 1234.5)).toBe(true);
        expect(isValidPrice(perp0, 1234.56)).toBe(false);
        expect(isValidPrice(perp0, 0.001234)).toBe(true);
        expect(isValidPrice(perp0, 0.0012345)).toBe(false);
        expect(isValidPrice(perp1, 0.01234)).toBe(true);
        expect(isValidPrice(perp1, 0.012345)).toBe(false);
        expect(isValidPrice(perp0, 123456)).toBe(true);
        expect(isValidPrice(perp0, 12345.6)).toBe(false);
        expect(isValidPrice({ kind: 'significantFigures', figures: 5, maxDecimals: 7 }, 0.0001234)).toBe(true);
        expect(isValidPrice({ kind: 'significantFigures', figures: 5, maxDecimals: 5 }, 0.0001234)).toBe(false);
        expect(stepAt(perp0, 47673)).toBe(1);
        expect(stepAt(perp0, 9999.9)).toBe(0.1);
        expect(roundPrice(perp0, 99999.6)).toBe(100000);
        expect(decimalsAt(perp0, 1000)).toBe(1);
    });
});
