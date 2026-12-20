import { describe, expect, it, vi } from 'vitest';
import { iconMarkup } from '@vela/plugin';
import { widgetActions } from '@vela/widget/contributions';
import { KONSOLE_ACTION_ID, KONSOLE_ICON_ID, KONSOLE_URL, openKonsole, toolbarGlyph } from '../src/konsole-link';
import '../src/ai-connect';

describe('InstitutionalKonsole link', () => {
    it('is an icon-only topbar button immediately left of Connect AI', () => {
        const ids = widgetActions('topbar').map((a) => a.id);
        const i = ids.indexOf(KONSOLE_ACTION_ID);
        expect(i).toBeGreaterThanOrEqual(0);
        expect(ids[i + 1]).toBe('institutionalcharts.connect-ai');
        const a = widgetActions('topbar')[i]!;
        expect(a).toMatchObject({ iconOnly: true, align: 'right', label: 'InstitutionalKonsole' });
    });

    it('draws the logo in its original colours at the icon size', () => {
        const svg = iconMarkup(KONSOLE_ICON_ID)!;
        expect(svg).toContain('width="1em" height="1em"');
        for (const colour of ['#C9A84C', '#F08030', '#8B1A1A']) expect(svg).toContain(`stroke="${colour}"`);
        expect(svg).not.toContain('currentColor');
        expect(svg).not.toContain('<title>');
        expect(toolbarGlyph('<svg role="img"><path fill="#fff"/></svg>')).toBe(
            '<svg width="1em" height="1em" aria-hidden="true"><path fill="#fff"/></svg>',
        );
    });

    it('opens exactly the site address, with nothing added', () => {
        const assign = vi.fn();
        openKonsole({ location: { assign } as unknown as Location });
        expect(assign).toHaveBeenCalledWith(KONSOLE_URL);
        expect(KONSOLE_URL).toBe('https://institutionalkonsole.com');
    });
});
