// The InstitutionalKonsole link: an icon-only topbar button (Vela's registerWidgetAction),
// immediately to the left of Connect AI, that opens https://institutionalkonsole.com in the
// system's default browser. Nothing is embedded and nothing is added to the address.
//
// Opening: the page only navigates to the address; the main window's navigation handler
// (`build_main_window` in src-tauri/src/lib.rs) hands every http(s) address to the system
// browser through the opener plugin and keeps the window on the app. The page itself gets
// no shell or opener permission.
import { registerIcon, registerWidgetAction } from '@vela/plugin';
import logo from '../../assets/institutionalkonsole.svg?raw';

export const KONSOLE_ACTION_ID = 'institutionalcharts.institutionalkonsole';
export const KONSOLE_URL = 'https://institutionalkonsole.com';
export const KONSOLE_ICON_ID = 'cd-institutionalkonsole';

/** The logo as a toolbar glyph: in its own brand colours, sized like the built-in icons
 *  (1em); the button's label names it, so the drawing itself is hidden from screen readers. */
export function toolbarGlyph(svg: string): string {
    return svg
        .replace(/<title>[\s\S]*?<\/title>|<desc>[\s\S]*?<\/desc>/g, '')
        .replace(/\srole="img"/, ' aria-hidden="true"')
        .replace('<svg ', '<svg width="1em" height="1em" ');
}

registerIcon(KONSOLE_ICON_ID, toolbarGlyph(logo));

/** Open the address in the default browser (see the note at the top). */
export function openKonsole(win: Pick<Window, 'location'> = window): void {
    win.location.assign(KONSOLE_URL);
}

registerWidgetAction({
    id: KONSOLE_ACTION_ID,
    target: 'topbar',
    label: 'InstitutionalKonsole',
    icon: KONSOLE_ICON_ID,
    iconOnly: true,
    align: 'right',
    mobile: 'menu',
    // Topbar actions sort by `order` (Connect AI keeps the default, 0): this one comes first.
    order: -1,
    run: () => openKonsole(),
});
