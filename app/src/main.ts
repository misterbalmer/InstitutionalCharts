// InstitutionalCharts entry point: boot the Rust side, restore preferences, mount the Vela workspace
// with one provider per exchange market, and wire per-instrument drawings, alerts,
// watchlists, history notices and connection status.
import { VelaWorkspace } from '@vela/workspace';
import type { Vela } from '@vela/Vela';
import { api, type BootPayload } from './ipc';
import { VenueProvider, onStreamStatus } from './providers';
import { Prefs, workspaceStorage } from './prefs';
import { DrawingBook } from './drawings';
import { setVenues, chartInstrument, splitKey, venueName } from './instrument';
import { setPriceRule } from './format';
import { ALERTS_PANEL_ID, attachAlertLines, chime, setAlertsShell, setIndicatorAlerts, startAlerts } from './alerts-ui';
import { IndicatorAlerts } from './indicator-alerts';
import { WATCHLIST_PANEL_ID, registerWatchlist } from './watchlist';
import { WatchlistStore } from './watchlist-store';
import { SymbolSearch } from './symbol-search';
import { registerIndicatorLibrary } from './indicator-library';
import { catalog, venueTitle } from './markets';
import { setVenueLabeler } from '@vela/widget/statusline';
import { APP_PANEL_ID, registerAppPanel } from './app-panel';
import { adoptLegacyWorkspace } from './legacy';
import { venueLabel } from './timeframes';
import { startAiBridge } from './ai-bridge';
import { AI_ACTIVITY_EVENT } from './ai-panel';
// The Connect AI topbar button: registered before the workspace is built.
import './ai-connect';
// The InstitutionalKonsole link, just left of Connect AI.
import './konsole-link';
import './styles.css';
import { registerDefaultEngine } from '@vela/plugin';
import { LIGHT_THEME, resolveTheme } from '@vela/core/theme';
import { LANGUAGE, StudyEngine, awaitedTimeframes, setStudyTheme, studyManifest } from './indicators/engine';
import { attachNotes } from './indicators/notes';
import './indicators/ai-channels';
import './indicators/ai-supertrend-oscillator';
import './indicators/breakout-detector';
import './indicators/htf-candles';
import './indicators/killzones';
import './indicators/master-pattern';
import './indicators/opening-range-breakout';
import './indicators/opening-range-targets';
import './indicators/previous-highs-lows';
import './indicators/session-levels';
import './indicators/supertrend-ai';
import './indicators/trading-sessions';
import './indicators/vwap-period-closes';
import './indicators/zone-intelligence';

registerDefaultEngine(LANGUAGE, () => new StudyEngine());

/** The workspace document's name in the store (`workspace.<name>`). */
const WORKSPACE_KEY = 'institutionalcharts';
/** Vela keeps the chosen theme only while it runs. */
const THEME_KEY = 'theme';

async function main(): Promise<void> {
    let boot: BootPayload;
    try {
        boot = await api.boot();
    } catch (e) {
        fatal(`InstitutionalCharts could not start its local service: ${e instanceof Error ? e.message : String(e)}`);
        return;
    }
    setVenues(boot.venues);
    const prefs = new Prefs(boot.kv);
    adoptLegacyWorkspace(prefs, `workspace.${WORKSPACE_KEY}`, {
        'candledesk.watchlist': WATCHLIST_PANEL_ID,
        'candledesk.alerts': ALERTS_PANEL_ID,
        'candledesk.app': APP_PANEL_ID,
    });
    const drawings = new DrawingBook(await api.drawingsAll().catch(() => ({})));
    const venues = new Map(boot.venues.map((v) => [v.id, v]));

    const providers: Record<string, () => VenueProvider> = {};
    const providerObjs = new Map<string, VenueProvider>();
    for (const v of boot.venues) {
        const p = new VenueProvider(v);
        providerObjs.set(v.id, p);
        providers[v.id] = () => p;
    }

    catalog.load(boot.venues, providerObjs);
    // The chart legend names venues as traders do ("Binance USDⓈ-M Futures").
    setVenueLabeler((provider) => (venues.has(provider) ? venueTitle(provider) : null));
    const watchlists = new WatchlistStore(prefs);
    let symbolSearch: SymbolSearch | null = null;
    registerWatchlist(prefs, watchlists, () => symbolSearch!);
    registerIndicatorLibrary(prefs, (title) => {
        const row = ws.active.libraryRows().findIndex((r) => !r.native && r.name === title);
        if (row >= 0) ws.active.addFromLibrary(row);
    });
    registerAppPanel(prefs, boot);

    if (boot.selftest) await import('./selftest-study');
    const theme = prefs.get(THEME_KEY) ?? 'dark';
    setStudyTheme(resolveTheme(theme));
    const ws = new VelaWorkspace('#app', {
        theme,
        providers,
        persist: WORKSPACE_KEY,
        storage: workspaceStorage(prefs),
        layout: '1',
        symbol: 'binance_spot:BTCUSDT',
        timeframe: '60',
        live: true,
        indicators: studyManifest(),
        drawings: { clearOnSymbolChange: true },
        // The exchange's own digits on the chart. Vela floors a whole-number tick to two
        // decimals ("a price never renders as a bare integer"); Hyperliquid quotes BTC as
        // 47,673 (a tick of 1 under its five-significant-figure rule), so a whole tick
        // reads without decimals. Every other price keeps Vela's built-in formatting.
        formatters: {
            price: (value, ctx) =>
                ctx.mode === 'price' && ctx.mintick != null && ctx.mintick >= 1 && Number.isInteger(ctx.mintick)
                    ? value.toLocaleString(ctx.locale, { useGrouping: ctx.grouping, maximumFractionDigits: 0 })
                    : ctx.fallback(),
        },
        symbolPicker: (o) => (symbolSearch = new SymbolSearch(o, prefs, watchlists)),
        // The bell is Vela's script-alert inbox; InstitutionalCharts's price alerts have their own panel.
        topbar: { right: ['actions', 'panels', 'screenshot', 'fullscreen'] },
    });
    const indicatorAlerts = new IndicatorAlerts(prefs, () => {
        if (prefs.bool('settings.indicatorSound', true)) chime();
    });
    setIndicatorAlerts(indicatorAlerts);
    setAlertsShell(ws.context());
    indicatorAlerts.catchUp(
        ws.cells().map((c) => `${c.chart.market.symbol}|${c.chart.market.timeframe}`),
        (text) => ws.toast(text, 'info', 8000),
    );

    // Price rules for price formatting and alert levels, as each venue's instrument list arrives.
    for (const [id, p] of providerObjs) {
        void p.list().then(
            (m) => {
                for (const i of m.values()) setPriceRule(`${id}:${i.symbol}`, i.priceRule);
            },
            () => {},
        );
    }

    const series = (chart: Vela): [string, string, string] | null => {
        const key = chartInstrument(chart);
        const k = key ? splitKey(key) : null;
        const tf = venueLabel(chart.market.timeframe ?? '');
        return k && tf ? [k.venue, k.symbol, tf] : null;
    };
    const cancelStale = (): void => {
        const keep = ws.cells().flatMap((c) => {
            const own = series(c.chart);
            if (!own) return [];
            const { symbol = '', timeframe = '' } = c.chart.market;
            const others = awaitedTimeframes(symbol, timeframe).flatMap((tf): [string, string, string][] => (venueLabel(tf) ? [[own[0], own[1], venueLabel(tf)!]] : []));
            return [own, ...others];
        });
        void api.cancelStale(keep).catch(() => {});
    };

    const attached = new Map<string, () => void>();
    const attach = (id: string): void => {
        const cell = ws.cell(id);
        if (!cell || attached.has(id)) return;
        const chart = cell.chart;
        const offs = [
            drawings.attach(chart),
            attachAlertLines(chart),
            attachNotes(chart),
            indicatorAlerts.attach(chart),
            chart.on('theme:changed', (t) => {
                setStudyTheme(t);
                prefs.set(THEME_KEY, t === LIGHT_THEME ? 'light' : 'dark');
                ws.context().stateChanged(); // the saved charts carry the theme's colours
            }),
            chart.on('load:start', cancelStale),
            chart.on('history:page', (p) => {
                if (!p.exhausted || !prefs.bool('settings.historyNotices', true)) return;
                const key = chartInstrument(chart);
                const v = key ? venues.get(splitKey(key)!.venue) : undefined;
                const first = p.oldestTime != null ? new Date(p.oldestTime).toISOString().slice(0, 10) : 'unknown';
                ws.toast(`Start of history reached (${first}) for ${key ? splitKey(key)!.symbol : ''} on ${v?.name ?? 'this exchange'}.${v ? ` ${v.historyNote}` : ''}`, 'info', 7000);
            }),
            chart.on('history:pageError', (p) => {
                ws.toast(
                    p.retryInMs != null
                        ? `Older candles could not be loaded (${p.message}); retrying in ${Math.ceil(p.retryInMs / 1000)} s.`
                        : `Older candles could not be loaded: ${p.message}. Scroll left again to retry.`,
                    'error',
                    5000,
                );
            }),
        ];
        attached.set(id, () => offs.forEach((off) => off()));
    };
    for (const c of ws.cells()) attach(c.id);
    ws.on('cell:created', ({ id }) => attach(id));
    ws.on('cell:destroyed', ({ id }) => {
        attached.get(id)?.();
        attached.delete(id);
    });

    // Connection status of the charts' live streams: one quiet pill, loud only when degraded.
    const pill = document.createElement('div');
    pill.className = 'cd-conn';
    pill.hidden = true;
    // Inside the workspace's themed root: the theme's variables apply only there.
    ws.root.appendChild(pill);
    const statuses = new Map<string, { state: string; text: string }>();
    onStreamStatus(({ venue, symbol, tf, status }) => {
        const key = `${venue}:${symbol}:${tf}`;
        const text =
            status.state === 'reconnecting'
                ? `${venueName(venue)}: connection lost (${status.reason}); reconnecting in ${Math.ceil(status.retryInMs / 1000)} s. Candles missed meanwhile are re-read on reconnect.`
                : status.state === 'connecting'
                  ? `${venueName(venue)}: connecting…`
                  : '';
        statuses.set(key, { state: status.state, text });
        const shown = ws.cells().map((c) => series(c.chart)?.join(':'));
        const bad = [...statuses].filter(([k, s]) => s.state !== 'live' && shown.includes(k));
        pill.hidden = bad.length === 0;
        pill.dataset.state = bad.some(([, s]) => s.state === 'reconnecting') ? 'warn' : 'idle';
        pill.textContent = bad[0]?.[1].text ?? '';
    });

    // AI assistants (off until the user allows them): their chart work and a visible notice
    // of every change they make.
    startAiBridge(ws, (a) => {
        window.dispatchEvent(new CustomEvent(AI_ACTIVITY_EVENT, { detail: a }));
        if (a.tool.startsWith('drawings_')) ws.toast(`${a.client}: ${a.summary}`, a.ok ? 'success' : 'error', 5000);
    });

    await startAlerts().catch((e: unknown) => ws.toast(`Alerts could not be loaded: ${e instanceof Error ? e.message : String(e)}`, 'error', 8000));

    if (boot.selftest) void import('./selftest').then((m) => m.runSelftest(ws, boot, providerObjs, { watchlists, search: () => symbolSearch, prefs }));

    const flush = (): void => {
        void prefs.flush();
        void drawings.flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flush();
    });
}

function fatal(message: string): void {
    const box = document.createElement('div');
    box.className = 'cd-fatal';
    box.textContent = message;
    document.body.appendChild(box);
}

void main();
