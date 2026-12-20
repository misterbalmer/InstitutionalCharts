import { describe, it, expect, vi } from 'vitest';
import { InputController, type InputControllerDeps } from '../src/renderers/native/core/InputController';
import { CoordinateSystem } from '../src/renderers/native/core/CoordinateSystem';

// ── a drawing that extends under an axis strip (a position or rectangle running past the
// right edge, a horizontal line across the price axis, a vertical line across the time
// axis) is clipped to the plot, so a press, hover or double-click on the axis keeps the
// axis gesture: it never reaches the drawing. On the plot the drawing still claims it. ──

function fakeElement() {
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    return {
        addEventListener(type: string, fn: (e: unknown) => void) {
            (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn);
        },
        removeEventListener(type: string, fn: (e: unknown) => void) {
            listeners.get(type)?.delete(fn);
        },
        getBoundingClientRect: () => ({ left: 0, top: 0 }),
        style: { cursor: '', setProperty() {} } as unknown as CSSStyleDeclaration,
        setPointerCapture() {},
        releasePointerCapture() {},
        fire(type: string, e: Record<string, unknown>) {
            for (const fn of [...(listeners.get(type) ?? [])]) fn(e);
        },
    };
}

/** A plot of 800×200 px (price axis right of x = 800, time axis below y = 200) with a
 *  drawing under every pixel: the drawings layer would claim any press it is asked about. */
function harness() {
    const cs = new CoordinateSystem();
    cs.setSize(800, 200, 1);
    cs.setBars([1000, 2000, 3000, 4000, 5000]);
    cs.setViewport({ barSpacing: 50, rightOffset: 2 });
    const deps = {
        getCoords: () => cs,
        apply: vi.fn(),
        zoomTo: vi.fn(),
        fling: vi.fn(),
        onPointerMove: vi.fn(),
        onClick: vi.fn(),
        beginPriceScale: vi.fn(),
        priceScaleBy: vi.fn(),
        beginPricePan: () => false,
        pricePanBy: vi.fn(),
        resetPriceScale: vi.fn(),
        dataDblClick: vi.fn(),
        paneSeparatorAt: () => false,
        beginPaneResize: vi.fn(),
        paneResizeBy: vi.fn(),
        resetPaneSize: vi.fn(),
        resetView: vi.fn(),
        drawingsClaim: vi.fn(() => true),
        drawingsPointerDown: vi.fn(),
        drawingsPointerMove: vi.fn(),
        drawingsPointerUp: vi.fn(),
        drawingsCursor: vi.fn(() => 'pointer'),
        drawingsDblClick: vi.fn(() => true),
    } satisfies InputControllerDeps;
    const ctl = new InputController(deps);
    const el = fakeElement();
    ctl.attach(el as unknown as HTMLElement);
    const at = (x: number, y: number, t: number) => ({ button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', clientX: x, clientY: y, timeStamp: t, shiftKey: false, ctrlKey: false, metaKey: false, preventDefault() {} });
    const drag = (x: number, y: number, dx: number, dy: number): void => {
        el.fire('pointerdown', at(x, y, 0));
        el.fire('pointermove', at(x + dx, y + dy, 20));
        el.fire('pointerup', at(x + dx, y + dy, 40));
    };
    const hover = (x: number, y: number): string => {
        el.fire('pointermove', { ...at(x, y, 0), buttons: 0 });
        return el.style.cursor;
    };
    const dblclick = (x: number, y: number): void => el.fire('dblclick', at(x, y, 0));
    return { deps, drag, hover, dblclick };
}

describe('an axis gesture over a drawing that extends under the axis', () => {
    it('a price-axis drag scales the price axis and never reaches the drawing', () => {
        const h = harness();
        h.drag(850, 100, 0, -50);
        expect(h.deps.drawingsClaim).not.toHaveBeenCalled();
        expect(h.deps.drawingsPointerDown).not.toHaveBeenCalled();
        expect(h.deps.beginPriceScale).toHaveBeenCalledTimes(1);
        expect(h.deps.priceScaleBy).toHaveBeenCalled();
    });

    it('a time-axis drag scrolls the time axis and never reaches the drawing', () => {
        const h = harness();
        h.drag(400, 220, 50, 0);
        expect(h.deps.drawingsClaim).not.toHaveBeenCalled();
        expect(h.deps.drawingsPointerDown).not.toHaveBeenCalled();
        expect(h.deps.apply).toHaveBeenCalled();
    });

    it('a double-click on either axis resets that axis instead of opening the drawing', () => {
        const h = harness();
        h.dblclick(850, 100);
        h.dblclick(400, 220);
        expect(h.deps.drawingsDblClick).not.toHaveBeenCalled();
        expect(h.deps.resetPriceScale).toHaveBeenCalledTimes(1);
        expect(h.deps.resetView).toHaveBeenCalledTimes(1);
    });

    it('hovering an axis shows the axis cursor, not the drawing pointer', () => {
        const h = harness();
        expect(h.hover(850, 100)).toBe('ns-resize');
        expect(h.hover(400, 220)).toBe('ew-resize');
    });

    it('on the plot the drawing still claims the press, the double-click and the cursor', () => {
        const h = harness();
        h.drag(400, 100, 30, 10);
        expect(h.deps.drawingsClaim).toHaveBeenCalledWith(400, 100);
        expect(h.deps.drawingsPointerDown).toHaveBeenCalledTimes(1);
        expect(h.deps.beginPriceScale).not.toHaveBeenCalled();
        expect(h.hover(400, 100)).toBe('pointer');
        h.dblclick(400, 100);
        expect(h.deps.drawingsDblClick).toHaveBeenCalledTimes(1);
    });
});
