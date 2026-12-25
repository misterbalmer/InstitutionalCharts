// Price alerts in the window: the model (mirrors the Rust store), the lines drawn on every
// chart showing an instrument with alerts, the "Add alert" right-click row, the Alerts side
// panel (list, editor, trigger history) and the chime. Evaluation itself runs in Rust and
// keeps running whatever this window does (see src-tauri/src/alerts.rs).
import type { Vela } from '@vela/Vela';
import type { RendererLayerArgs, RendererLayerInstance } from '@vela/renderers/native/layers';
import type { WidgetContext } from '@vela/widget/contributions';
import { registerRendererLayer, registerWidgetAction, registerSidePanel, registerIcon } from '@vela/plugin';
import { api, events, type Alert, type AlertEvent, type AlertFired, type Condition, type StreamStatus } from './ipc';
import { chartInstrument, splitKey, venueName } from './instrument';
import { venueLabel } from './timeframes';
import { decimalsAt, formatPrice, isValidPrice, priceRuleOf, roundPrice, stepAt } from './format';
import { Select } from '@luxalgo/vela-ui/select';
import { NumberInput } from '@luxalgo/vela-ui/number-input';
import { Checkbox } from '@luxalgo/vela-ui/checkbox';
import { Input } from '@luxalgo/vela-ui/input';
import { el, clear, button, confirmAction } from './dom';
import type { IndicatorAlerts } from './indicator-alerts';

export const ALERTS_PANEL_ID = 'institutionalcharts.alerts';
const LAYER_ID = 'institutionalcharts-alerts';

const CONDITION_LABEL: Record<Condition, string> = {
    crossing: 'Crossing',
    crossingUp: 'Crossing up',
    crossingDown: 'Crossing down',
};
const CONDITION_GLYPH: Record<Condition, string> = { crossing: '↕', crossingUp: '↑', crossingDown: '↓' };

registerIcon(
    'cd-bell',
    '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/></svg>',
);
registerIcon(
    'cd-bell-plus',
    '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 16V11a6 6 0 0 1 8-5.6"/><path d="M18 13v3l1.5 2h-15"/><path d="M10 20a2 2 0 0 0 4 0"/><path d="M18 3v6M15 6h6"/></svg>',
);

// ── model ─────────────────────────────────────────────────────────

type Listener = () => void;

class AlertsModel {
    alerts: Alert[] = [];
    history: AlertEvent[] = [];
    statuses = new Map<string, StreamStatus>();
    lastPrices = new Map<string, number>();
    private readonly listeners = new Set<Listener>();

    async load(): Promise<void> {
        const [alerts, history, feeds] = await Promise.all([api.alerts(), api.alertEvents(200), api.alertFeeds()]);
        this.alerts = alerts;
        this.history = history;
        this.statuses = new Map(Object.entries(feeds.statuses));
        this.lastPrices = new Map(Object.entries(feeds.lastPrices));
        this.emit();
    }

    on(cb: Listener): () => void {
        this.listeners.add(cb);
        return () => this.listeners.delete(cb);
    }

    emit(): void {
        for (const l of this.listeners) l();
    }

    forInstrument(key: string): Alert[] {
        return this.alerts.filter((a) => a.instrument === key);
    }

    async save(a: Alert): Promise<Alert> {
        const saved = await api.alertSave(a);
        const i = this.alerts.findIndex((x) => x.id === saved.id);
        if (i >= 0) this.alerts[i] = saved;
        else this.alerts.push(saved);
        this.emit();
        return saved;
    }

    async remove(id: number): Promise<void> {
        await api.alertDelete(id);
        this.alerts = this.alerts.filter((a) => a.id !== id);
        this.emit();
    }

    async clearHistory(): Promise<void> {
        await api.alertEventsClear();
        this.history = [];
        this.emit();
    }

    fired(p: AlertFired): void {
        this.history.unshift(p.event);
        if (this.history.length > 500) this.history.length = 500;
        if (p.alert) {
            const i = this.alerts.findIndex((x) => x.id === p.alert!.id);
            if (i >= 0) this.alerts[i] = p.alert;
        } else {
            // One-time alerts disable themselves: reload the authoritative row.
            void api.alerts().then((list) => {
                this.alerts = list;
                this.emit();
            });
        }
        this.emit();
    }
}

export const alertsModel = new AlertsModel();

// ── chime ─────────────────────────────────────────────────────────

let audio: AudioContext | null = null;
function audioContext(): AudioContext | null {
    try {
        audio ??= new AudioContext();
        return audio;
    } catch {
        return null;
    }
}
// Webviews start audio suspended until the user interacts; any interaction unlocks it.
for (const type of ['pointerdown', 'keydown']) {
    window.addEventListener(type, () => void audioContext()?.resume(), { capture: true, passive: true });
}

export function chime(): void {
    const ctx = audioContext();
    if (!ctx) return;
    void ctx.resume().then(() => {
        const now = ctx.currentTime;
        for (const [i, freq] of [880, 1318.5].entries()) {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.value = freq;
            const t0 = now + i * 0.16;
            gain.gain.setValueAtTime(0.0001, t0);
            gain.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.45);
            osc.connect(gain).connect(ctx.destination);
            osc.start(t0);
            osc.stop(t0 + 0.5);
        }
    });
}

// ── chart lines ───────────────────────────────────────────────────

interface LineSpec {
    price: number;
    label: string;
    enabled: boolean;
}

class AlertLinesLayer implements RendererLayerInstance {
    private canvas: HTMLCanvasElement | null = null;
    private inked = false;

    mount(canvas: HTMLCanvasElement): void {
        this.canvas = canvas;
    }

    render(args: RendererLayerArgs): void {
        const canvas = this.canvas;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx) return;
        if (this.inked) {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            this.inked = false;
        }
        const lines = Array.isArray(args.data) ? (args.data as LineSpec[]) : [];
        if (lines.length === 0) return;
        const { coords, scale, bounds, theme } = args;
        ctx.setTransform(coords.dpr, 0, 0, coords.dpr, 0, 0);
        ctx.direction = 'ltr';
        const width = coords.width;
        ctx.font = `11px ${theme.fontFamily}`;
        ctx.textBaseline = 'middle';
        for (const line of lines) {
            const y = Math.round(coords.priceToY(line.price, scale, bounds)) + 0.5;
            if (!Number.isFinite(y) || y < bounds.top || y > bounds.top + bounds.height) continue;
            const color = line.enabled ? '#f5a623' : theme.textColor; // palette-exempt: alert accent
            ctx.globalAlpha = line.enabled ? 0.9 : 0.35;
            ctx.strokeStyle = color;
            ctx.lineWidth = 1;
            ctx.setLineDash([6, 4]);
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(width, y);
            ctx.stroke();
            ctx.setLineDash([]);
            const text = line.label;
            const w = ctx.measureText(text).width + 10;
            const x = width - w - 4;
            ctx.globalAlpha = line.enabled ? 1 : 0.6;
            ctx.fillStyle = color;
            ctx.fillRect(x, y - 8, w, 16);
            ctx.fillStyle = line.enabled ? '#141821' : theme.background; // palette-exempt: text on the accent
            ctx.fillText(text, x + 5, y);
            this.inked = true;
        }
        ctx.globalAlpha = 1;
    }

    destroy(): void {
        this.canvas = null;
    }
}

registerRendererLayer({ id: LAYER_ID, placement: 'top', create: () => new AlertLinesLayer() });

const charts = new Set<Vela>();
/** The latest close each chart received (prefills a new alert's price). */
const lastClose = new WeakMap<Vela, number>();

function pushLines(chart: Vela): void {
    const key = chartInstrument(chart);
    const lines: LineSpec[] = key
        ? alertsModel.forInstrument(key).map((a) => ({
              price: a.price,
              enabled: a.enabled,
              label: `${CONDITION_GLYPH[a.condition]} ${formatPrice(key, a.price)}${a.enabled ? '' : ' (off)'}`,
          }))
        : [];
    try {
        chart.setLayerData(LAYER_ID, lines.length > 0 ? lines : undefined);
    } catch (e) {
        console.warn('[institutionalcharts] alert lines', e);
    }
}

/** Show alert lines on `chart`, following its instrument. */
export function attachAlertLines(chart: Vela): () => void {
    charts.add(chart);
    pushLines(chart);
    const offs = [
        chart.on('load:start', () => {
            lastClose.delete(chart);
            pushLines(chart);
        }),
        chart.on('market:changed', () => pushLines(chart)),
        chart.on('bar', (b) => lastClose.set(chart, b.close)),
    ];
    return () => {
        charts.delete(chart);
        for (const off of offs) off();
    };
}

alertsModel.on(() => {
    for (const c of charts) pushLines(c);
});

// ── shell glue: toasts, the right-click row, the panel ─────────────

let shell: WidgetContext | null = null;
let indicatorAlerts: IndicatorAlerts | null = null;
/** The indicators' notifications, listed in the panel's history. */
export function setIndicatorAlerts(a: IndicatorAlerts): void {
    indicatorAlerts = a;
}
/** Set by the panel/attachment mount: the toast host and the panel toggle. */
export function setAlertsShell(ctx: WidgetContext): void {
    shell = ctx;
}

let pendingCreate: { instrument: string; price: number } | null = null;
let openEditor: ((seed: Partial<Alert> & { instrument: string }) => void) | null = null;

let fieldSeq = 0;

/** A labelled form field: the caption names the control (`for`), so a click on it focuses it. */
function field(caption: string, control: HTMLElement, id: string): HTMLElement {
    return el('div', { class: 'cd-field' }, [el('label', { for: id }, [caption]), control]);
}

/** A price picked on the chart starts on the exchange's grid: the nearest price it can print. */
function startCreate(instrument: string, picked: number): void {
    const rule = priceRuleOf(instrument);
    const price = rule && picked > 0 ? roundPrice(rule, picked) : picked;
    if (openEditor) openEditor({ instrument, price });
    else pendingCreate = { instrument, price };
    shell?.togglePanel(ALERTS_PANEL_ID, true);
}

registerWidgetAction({
    id: 'institutionalcharts.alert-at-price',
    target: 'context:body',
    label: 'Add alert…',
    icon: 'cd-bell-plus',
    order: -90,
    when: (ctx) => ctx.pointer?.paneKind === 'price' && ctx.pointer.price != null && chartInstrument(ctx.chart) != null,
    run: (ctx) => {
        setAlertsShell(ctx);
        const key = chartInstrument(ctx.chart);
        if (key && ctx.pointer?.price != null) startCreate(key, ctx.pointer.price);
    },
});

export function describeStatus(s: StreamStatus | undefined): { text: string; tone: 'ok' | 'warn' | 'idle' } {
    if (!s) return { text: 'waiting', tone: 'idle' };
    if (s.state === 'live') return { text: 'live', tone: 'ok' };
    if (s.state === 'connecting') return { text: 'connecting', tone: 'idle' };
    return { text: `reconnecting (${Math.ceil(s.retryInMs / 1000)} s)`, tone: 'warn' };
}

function fmtTime(ms: number): string {
    const d = new Date(ms);
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function instrumentLabel(key: string): string {
    const k = splitKey(key);
    return k ? `${k.symbol} · ${venueName(k.venue)}` : key;
}

registerSidePanel({
    id: ALERTS_PANEL_ID,
    title: 'Alerts',
    icon: 'cd-bell',
    order: 40,
    width: 340,
    resizable: true,
    minWidth: 280,
    maxWidth: 560,
    mount: (ctx, body) => {
        setAlertsShell(ctx);
        const root = el('div', { class: 'cd-panel' });
        body.appendChild(root);
        let tab: 'alerts' | 'history' = 'alerts';
        let editing: (Partial<Alert> & { instrument: string }) | null = null;

        const render = (): void => {
            clear(root);
            const tabs = el('div', { class: 'cd-tabs' }, [
                button(`Alerts (${alertsModel.alerts.length})`, () => ((tab = 'alerts'), render()), { pressed: tab === 'alerts' }),
                button('History', () => ((tab = 'history'), render()), { pressed: tab === 'history' }),
            ]);
            root.appendChild(tabs);
            if (editing) {
                root.appendChild(editor(editing));
                return;
            }
            if (tab === 'alerts') renderList();
            else renderHistory();
            root.appendChild(
                el('details', { class: 'cd-note' }, [
                    el('summary', {}, ['When do alerts run?']),
                    el('p', {}, [
                        'Alerts are checked by InstitutionalCharts on this computer, on each exchange’s live 1-minute candles (their highs and lows, so a brief spike counts). ',
                        'They keep running while you look at other charts and while the window is minimized or closed to the tray.',
                    ]),
                    el('p', {}, [
                        'They cannot run while InstitutionalCharts is quit, while the computer sleeps, or without a network connection. ',
                        'When the connection returns, the missed candles are re-read and crossings are reported then. ',
                        'When InstitutionalCharts starts again, it checks the candles of the time it was not running (up to 90 days) and reports crossings it finds as “late”.',
                    ]),
                    el('p', {}, [
                        'Indicators can notify you too: choose the events under “Notify me about” in the settings of an indicator that offers them. ',
                        'They are checked while the indicator is shown on an open chart, also when the window is minimized or closed to the tray.',
                    ]),
                ]),
            );
        };

        const renderList = (): void => {
            const active = chartInstrument(ctx.chart);
            const actions = el('div', { class: 'cd-row cd-actions' }, [
                button('New alert on this chart', () => {
                    const key = chartInstrument(ctx.chart);
                    if (!key) return;
                    const last = alertsModel.lastPrices.get(key) ?? lastClose.get(ctx.chart);
                    editing = { instrument: key, ...(last != null ? { price: last } : {}) };
                    render();
                }, { disabled: !active, primary: true }),
            ]);
            root.appendChild(actions);
            if (alertsModel.alerts.length === 0) {
                root.appendChild(el('p', { class: 'cd-empty' }, ['No alerts yet. Right-click a price on the chart and pick “Add alert…”, or use the button above.']));
                return;
            }
            // The instrument on screen first, then the others alphabetically.
            const groups = new Map<string, Alert[]>();
            for (const a of [...alertsModel.alerts].sort((x, y) => x.instrument.localeCompare(y.instrument) || x.price - y.price)) {
                const g = groups.get(a.instrument) ?? [];
                g.push(a);
                groups.set(a.instrument, g);
            }
            const keys = [...groups.keys()].sort((a, b) => (a === active ? -1 : b === active ? 1 : a.localeCompare(b)));
            for (const key of keys) {
                const status = describeStatus(alertsModel.statuses.get(key));
                const anyEnabled = groups.get(key)!.some((a) => a.enabled);
                const last = alertsModel.lastPrices.get(key);
                root.appendChild(
                    el('div', { class: 'cd-group-head' }, [
                        el('button', { class: 'cd-link', title: 'Show on the chart', onclick: () => ctx.setSymbol(key) }, [instrumentLabel(key)]),
                        el('span', { class: `cd-dot cd-${anyEnabled ? status.tone : 'idle'}`, title: anyEnabled ? `price feed: ${status.text}` : 'no enabled alert' }),
                        last != null ? el('span', { class: 'cd-muted' }, [formatPrice(key, last)]) : el('span'),
                    ]),
                );
                for (const a of groups.get(key)!) {
                    const toggle = new Checkbox({ size: 'sm', checked: a.enabled, onCheckedChange: (on) => void alertsModel.save({ ...a, enabled: on }).catch(report) });
                    toggle.el.title = a.enabled ? 'Enabled' : 'Disabled';
                    root.appendChild(
                        el('div', { class: `cd-alert${a.enabled ? '' : ' cd-off'}` }, [
                            toggle.el,
                            el('div', { class: 'cd-alert-main' }, [
                                el('div', {}, [`${CONDITION_LABEL[a.condition]} ${formatPrice(key, a.price)}`]),
                                el('div', { class: 'cd-muted' }, [
                                    a.frequency === 'once' ? 'Once' : `Every time (≥ ${Math.round(a.cooldownMs / 60_000)} min apart)`,
                                    a.triggerCount > 0 ? ` · fired ${a.triggerCount}× (last ${fmtTime(a.lastTriggeredAt ?? 0)})` : '',
                                    a.note ? ` · ${a.note}` : '',
                                ]),
                            ]),
                            button('Edit', () => ((editing = { ...a }), render())),
                            button('Delete', () => {
                                void confirmAction(root, `Delete the alert ${CONDITION_LABEL[a.condition].toLowerCase()} ${formatPrice(key, a.price)} on ${instrumentLabel(key)}?`, 'Delete').then((yes) => {
                                    if (yes) void alertsModel.remove(a.id).catch(report);
                                });
                            }),
                        ]),
                    );
                }
            }
        };

        const renderHistory = (): void => {
            root.appendChild(
                el('div', { class: 'cd-row cd-actions' }, [
                    button('Clear history', () => {
                        void confirmAction(root, 'Clear the alert trigger history?', 'Clear').then((yes) => {
                            if (!yes) return;
                            indicatorAlerts?.clear();
                            void alertsModel.clearHistory().catch(report);
                        });
                    }, { disabled: alertsModel.history.length === 0 && !indicatorAlerts?.history.length }),
                ]),
            );
            const ofIndicators = (indicatorAlerts?.history ?? []).map((ev) => ({
                at: ev.at,
                row: el('div', { class: 'cd-event' }, [
                    el('div', {}, [el('button', { class: 'cd-link', onclick: () => ctx.setSymbol(ev.symbol) }, [instrumentLabel(ev.symbol)]), `${ev.timeframe ? ` · ${venueLabel(ev.timeframe) ?? ev.timeframe}` : ''} · ${ev.title}`]),
                    el('div', { class: 'cd-muted' }, [`${fmtTime(ev.late ? ev.time : ev.at)} · ${ev.indicator} · ${ev.message}`, ev.late ? ' · late: happened while InstitutionalCharts was not running' : '']),
                ]),
            }));
            if (alertsModel.history.length + ofIndicators.length === 0) {
                root.appendChild(el('p', { class: 'cd-empty' }, ['No alert has fired yet.']));
                return;
            }
            const ofPrices = alertsModel.history.map((ev) => ({
                at: ev.at,
                row: el('div', { class: 'cd-event' }, [
                        el('div', {}, [
                            el('button', { class: 'cd-link', onclick: () => ctx.setSymbol(ev.instrument) }, [instrumentLabel(ev.instrument)]),
                            ` ${ev.direction === 'up' ? 'crossed above' : 'crossed below'} ${formatPrice(ev.instrument, ev.level)}`,
                        ]),
                        el('div', { class: 'cd-muted' }, [
                            `${fmtTime(ev.at)} · last ${formatPrice(ev.instrument, ev.price)}`,
                            ev.late ? ' · late: happened while InstitutionalCharts was not running' : '',
                            ev.note ? ` · ${ev.note}` : '',
                        ]),
                    ]),
            }));
            for (const { row } of [...ofPrices, ...ofIndicators].sort((x, y) => y.at - x.at)) root.appendChild(row);
        };

        const editor = (seed: Partial<Alert> & { instrument: string }): HTMLElement => {
            const isNew = seed.id == null;
            const form = el('form', { class: 'cd-form', novalidate: 'true' }) as HTMLFormElement;
            const uid = `cd-alert-${++fieldSeq}`;
            // The level lives on the exchange's price grid: a typed price snaps to the nearest
            // price the exchange can print, the steppers and arrow keys move one tick (on
            // Hyperliquid, one step of its five significant figures), and the field shows the
            // exchange's own digits. The backend checks the same rule before it stores.
            const rule = priceRuleOf(seed.instrument);
            const price = new NumberInput({
                id: `${uid}-price`,
                value: seed.price ?? 0,
                min: 0,
                required: true,
                ...(rule ? { grid: { snap: (v: number) => (v > 0 ? roundPrice(rule, v) : v), step: (v: number) => stepAt(rule, v), decimals: (v: number) => decimalsAt(rule, v) } } : { step: 0.01 }),
            });
            const condition = new Select({
                id: `${uid}-condition`,
                options: (Object.keys(CONDITION_LABEL) as Condition[]).map((c) => ({ value: c, label: CONDITION_LABEL[c] })),
                value: seed.condition ?? 'crossing',
            });
            const cooldown = new NumberInput({ id: `${uid}-cooldown`, value: Math.round((seed.cooldownMs ?? 60_000) / 60_000), min: 0, step: 1, integer: true });
            const cooldownRow = field('Minimum minutes between triggers', cooldown.el, `${uid}-cooldown`);
            const syncCooldown = (v: string): void => {
                cooldownRow.style.display = v === 'recurring' ? '' : 'none';
            };
            const frequency = new Select({
                id: `${uid}-frequency`,
                options: [
                    { value: 'once', label: 'Once, then disable' },
                    { value: 'recurring', label: 'Every time' },
                ],
                value: seed.frequency ?? 'once',
                onValueChange: (v) => syncCooldown(v),
            });
            syncCooldown(frequency.value);
            const sound = new Checkbox({ id: `${uid}-sound`, checked: seed.sound ?? true });
            const enabled = new Checkbox({ id: `${uid}-enabled`, checked: seed.enabled ?? true });
            const note = new Input({ id: `${uid}-note`, value: seed.note ?? '', placeholder: 'Optional message' });
            note.input.maxLength = 200;
            const last = alertsModel.lastPrices.get(seed.instrument);
            form.append(
                el('h3', {}, [isNew ? 'New alert' : 'Edit alert']),
                el('div', { class: 'cd-muted' }, [instrumentLabel(seed.instrument), last != null ? ` · last ${formatPrice(seed.instrument, last)}` : '']),
                field('Condition', condition.el, `${uid}-condition`),
                field('Price', price.el, `${uid}-price`),
                field('Trigger', frequency.el, `${uid}-frequency`),
                cooldownRow,
                el('div', { class: 'cd-check' }, [sound.el, el('label', { for: `${uid}-sound` }, ['Play a sound'])]),
                el('div', { class: 'cd-check' }, [enabled.el, el('label', { for: `${uid}-enabled` }, ['Enabled'])]),
                field('Message', note.el, `${uid}-note`),
                el('div', { class: 'cd-row cd-actions' }, [
                    el('button', { type: 'submit', class: 'cd-btn cd-primary' }, [isNew ? 'Create' : 'Save']),
                    button('Cancel', () => ((editing = null), render())),
                ]),
            );
            price.input.addEventListener('input', () => price.input.setCustomValidity(''));
            form.addEventListener('submit', (e) => {
                e.preventDefault();
                // A value still being typed commits (and snaps) first.
                if (document.activeElement === price.input) price.input.blur();
                const p = price.value;
                const problem = !Number.isFinite(p) || p <= 0 ? 'Enter a price above zero.' : rule && !isValidPrice(rule, p) ? `Not a price this market trades at; the nearest is ${formatPrice(seed.instrument, roundPrice(rule, p))}.` : '';
                if (problem) {
                    price.input.setCustomValidity(problem);
                    price.input.reportValidity();
                    return;
                }
                const alert: Alert = {
                    id: seed.id ?? 0,
                    instrument: seed.instrument,
                    condition: condition.value as Condition,
                    price: p,
                    frequency: frequency.value as Alert['frequency'],
                    cooldownMs: Math.max(0, Math.round(cooldown.value || 0)) * 60_000,
                    enabled: enabled.checked,
                    sound: sound.checked,
                    note: note.value.trim(),
                    createdAt: seed.createdAt ?? 0,
                    lastTriggeredAt: seed.lastTriggeredAt ?? null,
                    triggerCount: seed.triggerCount ?? 0,
                };
                void alertsModel
                    .save(alert)
                    .then(() => {
                        editing = null;
                        tab = 'alerts';
                        render();
                    })
                    .catch(report);
            });
            queueMicrotask(() => price.input.focus());
            return form;
        };

        const report = (e: unknown): void => {
            ctx.toast(`Alert not saved: ${e instanceof Error ? e.message : String(e)}`, 'error');
        };

        openEditor = (seed) => {
            editing = seed;
            render();
        };
        if (pendingCreate) {
            editing = { instrument: pendingCreate.instrument, price: pendingCreate.price };
            pendingCreate = null;
        }
        const refresh = (): void => {
            if (!editing) render();
        };
        const offPrices = alertsModel.on(refresh);
        const offIndicators = indicatorAlerts?.on(refresh);
        const off = (): void => {
            offPrices();
            offIndicators?.();
        };
        render();
        let offMarket: (() => void) | null = null;
        return {
            onChart: (chart) => {
                offMarket?.();
                offMarket = chart.on('market:changed', () => {
                    if (!editing) render();
                });
                if (!editing) render();
            },
            destroy: () => {
                off();
                offMarket?.();
                openEditor = null;
            },
        };
    },
});

/** Wire the Rust events: history, statuses, toasts, the chime. */
export async function startAlerts(): Promise<void> {
    await alertsModel.load();
    await events.onAlertFired((p) => {
        alertsModel.fired(p);
        if (p.sound) chime();
        const ev = p.event;
        shell?.toast(
            `${instrumentLabel(ev.instrument)} ${ev.direction === 'up' ? 'crossed above' : 'crossed below'} ${formatPrice(ev.instrument, ev.level)}${ev.late ? ' (while InstitutionalCharts was closed)' : ''}`,
            'info',
        );
    });
    await events.onAlertFeed(({ instrument, status }) => {
        alertsModel.statuses.set(instrument, status);
        alertsModel.emit();
    });
    // Last prices for the list (the feeds update them in Rust; a light poll keeps the panel current).
    setInterval(() => {
        if (alertsModel.alerts.length === 0) return;
        void api.alertFeeds().then((f) => {
            alertsModel.lastPrices = new Map(Object.entries(f.lastPrices));
            alertsModel.statuses = new Map(Object.entries(f.statuses));
            alertsModel.emit();
        });
    }, 5_000);
}
