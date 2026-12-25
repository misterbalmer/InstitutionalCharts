import { describe, expect, it } from 'vitest';
import { contrastRatio } from '@luxalgo/vela-ui/color';
import { DARK_CHART, LIGHT_CHART } from '@luxalgo/vela-ui/theme';
import { INK, note, table, tint } from '../src/indicators/style';

describe('visual standard', () => {
    it('keeps the transparency the user chose', () => {
        expect(tint('#089981', 0.5)).toBe('#08998180');
        expect(tint('#08998180', 0.5)).toBe('#08998140');
        expect(tint('#08998100', 0.5)).toBe('#08998100');
    });

    it('leaves text over the chart to the theme', () => {
        const n = note({ id: 'a', x: 0, y: 0, text: 'x' });
        expect(n.noFill).toBe(true);
        expect('textColor' in n || 'color' in n).toBe(false);
        for (const t of [DARK_CHART, LIGHT_CHART]) expect(contrastRatio(t.textColor, t.background)!).toBeGreaterThan(4.5);
    });

    it('tables read on their own plate, also in direction colours', () => {
        for (const theme of [DARK_CHART, LIGHT_CHART]) {
        const t = table({ id: 't', theme, position: 'Bottom Left', size: 'Small', rows: [['a', 'b'], ['c', { text: 'd', color: INK.down }], ['e', { text: 'f', color: INK.neutral }]] });
        expect(t.position).toBe('bottom_left');
        for (const c of t.cells.flat()) expect(contrastRatio(c!.textColor!, theme.background)!).toBeGreaterThan(4.45); // channels are rounded
        }
    });

    it('no indicator has a colour of its own', () => {
        const files = import.meta.glob<string>('../src/indicators/*.ts', { query: '?raw', import: 'default', eager: true });
        expect(Object.keys(files).length).toBeGreaterThan(2);
        for (const [f, text] of Object.entries(files))
            expect(text.match(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/gi), f).toBeNull();
    });
});