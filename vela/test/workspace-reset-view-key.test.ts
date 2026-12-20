// @vitest-environment jsdom
// The chart menu's two view rows and their keys. "Reset chart view" (and the chart's `0`
// key) restores the opening view; "Fit all history" (and Alt+R) frames every loaded bar.
// Both resume auto scale on a price scale the user dragged (Alt+R used to frame the
// history only, so a dragged price scale stayed frozen). The `0` key the chart acts on
// is not also typed into symbol search.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { VelaWorkspace } from '../src/workspace/VelaWorkspace';
import { installCanvasStandIn } from './support/canvas-stand-in';

(globalThis as { CSS?: unknown }).CSS ??= { escape: (v: string) => v };
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
};

const WORKSPACE_TIMEOUT = 30_000;

let restoreCanvas: () => void;
beforeAll(() => {
    restoreCanvas = installCanvasStandIn();
});
afterAll(() => restoreCanvas());

const disposers: Array<() => void> = [];
afterEach(() => {
    while (disposers.length) disposers.pop()!();
    document.body.replaceChildren();
});

describe('the view keys and rows', () => {
    const workspace = (): VelaWorkspace => {
        const host = document.createElement('div');
        document.body.append(host);
        const ws = new VelaWorkspace(host, { layout: false } as never);
        disposers.push(() => ws.destroy());
        return ws;
    };

    it('Alt+R fits all history the same way the Fit all history row does', () => {
        const ws = workspace();
        const fit = vi.spyOn(ws.active, 'fitAllHistory');
        const preset = vi.spyOn(ws.active.chart, 'setVisibleRangePreset');
        const setAuto = vi.spyOn(ws.active.chart.renderer, 'set');

        const handled = ws.keymap.handleKeydown(new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', altKey: true }));

        expect(handled).toBe(true);
        expect(fit).toHaveBeenCalledTimes(1);
        expect(preset).toHaveBeenCalledWith('ALL');
        expect(setAuto).toHaveBeenCalledWith('autoScale', true); // a dragged price scale fits the data again
    }, WORKSPACE_TIMEOUT);

    it('Reset chart view restores the opening view, the chart\'s own 0 key reset', () => {
        const ws = workspace();
        const reset = vi.spyOn(ws.active.chart.renderer, 'resetView');
        const preset = vi.spyOn(ws.active.chart, 'setVisibleRangePreset');
        const setAuto = vi.spyOn(ws.active.chart.renderer, 'set');

        ws.active.resetView();

        expect(reset).toHaveBeenCalledTimes(1);
        expect(preset).not.toHaveBeenCalled();
        expect(setAuto).toHaveBeenCalledWith('autoScale', true);
    }, WORKSPACE_TIMEOUT);

    it('0 on the chart resets the view and does not open symbol search', () => {
        const ws = workspace();
        const typed = vi.spyOn((ws as unknown as { symbolPicker: { type(text: string): void } }).symbolPicker, 'type');
        const surface = ws.root.querySelector<HTMLElement>('canvas[tabindex]');
        expect(surface).not.toBeNull();

        const zero = new KeyboardEvent('keydown', { key: '0', bubbles: true, cancelable: true });
        surface!.dispatchEvent(zero);
        expect(zero.defaultPrevented).toBe(true); // the chart took it
        expect(typed).not.toHaveBeenCalled();

        const letter = new KeyboardEvent('keydown', { key: 'e', bubbles: true, cancelable: true });
        surface!.dispatchEvent(letter);
        expect(typed).toHaveBeenCalledWith('E'); // typing a ticker from the chart still opens symbol search
    }, WORKSPACE_TIMEOUT);
});
