// Tiny DOM builders for the app's panels (no framework; themed by Vela's CSS variables).
import { Dialog } from '@luxalgo/vela-ui/dialog';
import { createButton } from '@luxalgo/vela-ui/button';
import { floatingLayerHost } from '@luxalgo/vela-ui/theme';
type Child = Node | string | null | undefined | false;

export function el(tag: string, attrs: Record<string, string | ((e: Event) => void) | boolean> = {}, children: Child[] = []): HTMLElement {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (typeof v === 'function') node.addEventListener(k.replace(/^on/, ''), v as EventListener);
        else if (typeof v === 'boolean') {
            if (v) node.setAttribute(k, '');
        } else node.setAttribute(k, v);
    }
    for (const c of children) {
        if (c == null || c === false) continue;
        node.append(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
}

export function clear(node: HTMLElement): void {
    while (node.firstChild) node.removeChild(node.firstChild);
}

export function button(label: string, onClick: () => void, opts: { pressed?: boolean; disabled?: boolean; primary?: boolean; title?: string } = {}): HTMLButtonElement {
    const b = el('button', { type: 'button', class: `cd-btn${opts.primary ? ' cd-primary' : ''}` }, [label]) as HTMLButtonElement;
    if (opts.pressed !== undefined) b.setAttribute('aria-pressed', String(opts.pressed));
    if (opts.disabled) b.disabled = true;
    if (opts.title) b.title = opts.title;
    b.addEventListener('click', (e) => {
        e.preventDefault();
        onClick();
    });
    return b;
}

/** Ask the user to confirm a destructive action, on the kit's dialog in the themed layer
 *  `from` belongs to (the webview's own `confirm()` is a GTK window outside the theme). */
export function confirmAction(from: HTMLElement, message: string, confirmLabel: string): Promise<boolean> {
    return new Promise((resolve) => {
        let answered = false;
        const finish = (yes: boolean): void => {
            if (answered) return;
            answered = true;
            dialog.hide();
            resolve(yes);
        };
        const cancel = createButton({ text: 'Cancel', variant: 'secondary', onClick: () => finish(false) });
        const ok = createButton({ text: confirmLabel, variant: 'destructive', onClick: () => finish(true) });
        const dialog: Dialog = new Dialog({
            title: 'Please confirm',
            host: floatingLayerHost(from, document.body),
            align: 'center',
            dimBackdrop: true,
            content: (body) => body.append(el('p', { class: 'cd-confirm-text' }, [message])),
            footer: (f) => f.append(cancel.el, ok.el),
            initialFocusEl: () => cancel.el,
            onOpenChange: (open) => {
                if (open) return;
                if (!answered) {
                    answered = true;
                    resolve(false);
                }
                setTimeout(() => dialog.destroy(), 300);
            },
        });
        dialog.show();
    });
}
