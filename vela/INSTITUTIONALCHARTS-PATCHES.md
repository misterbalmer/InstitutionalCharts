# InstitutionalCharts changes to Vela

This directory is a vendored copy of [Vela](https://velacharts.dev) by LuxAlgo
(Apache-2.0). InstitutionalCharts changes it only where the app needs something Vela did not
offer. Every modified file starts with a `Modified by InstitutionalCharts` line. Nothing was
removed, and the attribution mark is unchanged and enabled.

## 1. Lazy history paging (scroll-back to the start of an instrument's history)

Vela loaded one history window per market. InstitutionalCharts needs scrolling left to keep
loading older candles until the exchange has no more, without moving the view,
without duplicates and without disturbing the live stream.

| File | Change |
|---|---|
| `src/core/ports/MarketDataFeed.ts` | `HistoryPage { bars, exhausted }`, `HistoryPageRequest { before, limit }`, optional `loadPage?()` on the feed port. |
| `src/core/ports/DataProvider.ts` | Optional `getHistoryPage?(ticker, tf, { before, limit })` for providers that know when history ends. Failures throw (they are retried) rather than returning an empty page that would read as "no more history". |
| `src/data/MultiProviderFeed.ts` | `loadPage` routes to the provider's `getHistoryPage`; providers without it fall back to `getBars({ to: before − 1, limit })`, where an empty answer ends paging. |
| `src/data/CachingDataFeed.ts` | `loadPage` passes straight through (pages are not merged into the bar cache). |
| `src/core/engine/EngineOrchestrator.ts` | `maybePageHistory()`: when the left edge of the view comes within half a screen of the oldest loaded bar, one page (500–5,000 bars, sized from the view) is requested. One request in flight at a time, cancelled by a market switch (generation check). Bars older than the oldest loaded bar are prepended with the view preserved. Indicators recompute (`'complete'`). An empty page or `exhausted: true` stops paging for that series. Errors back off 1 s → 16 s (5 automatic tries), then wait for the next scroll. Non-monotonic data stops paging rather than corrupting the series. |
| `src/core/events/types.ts` | Events `history:page { added, loaded, oldestTime, exhausted }` and `history:pageError { message, attempt, retryInMs }`. |
| `src/core/ports/ScriptingEngine.ts` | Documentation: `'complete'` also fires after each page. |
| `src/Vela.ts` | `pagingStatus()`. |
| `test/history-paging.test.ts` | New: 9 tests (trigger, prepend without duplicates, view preserved, exhaustion, error back-off, switch cancels the page in flight, live updates during paging). |

## 2. Host data layers

| File | Change |
|---|---|
| `src/Vela.ts` | `setLayerData(id, data)`: pushes data to a renderer layer registered with `registerRendererLayer` (InstitutionalCharts draws alert levels this way). It refuses Vela's internal channels (`volume`, `vpvr`, `*-pending`). |

## 3. Host-supplied symbol search

InstitutionalCharts's search filters by exchange and market and can add to a watchlist, which the
built-in picker was not designed for. The built-in picker stays the default.

| File | Change |
|---|---|
| `src/widget/symbol-picker.ts` | `SymbolPickerLike`: the interface a shell needs from its search (`open`, `type`, `close`, `destroy`, `relabel`, `setSource`, `isOpen`, `isPicking`). The built-in `SymbolPicker` implements it unchanged. |
| `src/workspace/VelaWorkspace.ts` | Workspace option `symbolPicker?: (opts) => SymbolPickerLike`. When given, the topbar symbol button, type-to-search, `openSymbolSearch` and indicator symbol inputs open the host's search. Without it the built-in `SymbolPicker` is built as before. |

## 4. Venue display names in the status line

| File | Change |
|---|---|
| `src/widget/statusline.ts` | `setVenueLabeler(fn)`: a host-supplied display name for a provider id ("Binance USDⓈ-M Futures" instead of `BINANCE_USDM`). When it returns null, or none is set, the upper-cased id is shown as before. |

## 5. Number field on a value grid (exchange price precision)

The kit's number field had one fixed step and showed every decimal. An exchange price needs
the exchange's grid: a tick size with its own digits (`47,634.80` on a 0.01 tick), or on
Hyperliquid a step that depends on the price (five significant figures). Zag's number machine
already supports changing a running machine's props (`updateProps`); the patch uses that.

| File | Change |
|---|---|
| `packages/vela-ui/src/lib/zag.ts` | `MachineHandle.update(props)`: Zag's `updateProps` on the running machine. |
| `packages/vela-ui/src/components/number-input.ts` | Option `grid?: NumberGrid` (`snap`, `step`, `decimals` per value). Every committed value is snapped to the grid; the steppers and arrow keys step by `grid.step(value)`; the field shows exactly `grid.decimals(value)` digits. Without `grid` the field behaves as before. |
| `test/ui-number-input.test.ts` | Three tests: a 0.5 tick shown with one decimal; a five-significant-figure grid stepping across 10,000 (9999.9 → 10000 → 10001); a decimal point typed where the current value has none. |

## 6. Tick sizes below 1e-8

`tickDecimals` stopped at eight decimals, so a 1e-13 tick (Bybit BABYDOGEUSDT) printed every
price as `0.00000000`, and a 1e-10 tick (OKX PEPE-USDT) dropped two decimals. A double carries
fifteen significant digits, and the host's own `tickDecimals` already went to fifteen.

| File | Change |
|---|---|
| `src/core/format/numbers.ts` | `tickDecimals` counts up to 15 decimals instead of 8. |
| `test/native-ticks.test.ts` | Ticks 1e-10, 1e-13 and 5e-12. |

## 7. Reset chart view, Fit all history, and the `0` key

Vela has two resets. The chart's `0` key restores the opening view (the newest 200 bars,
manual scales dropped); the workspace context menu's "Reset chart view" framed every loaded
bar instead (500 on open, thousands once older history has loaded). Reset chart view now
restores the opening view, and framing all history stays as its own row, "Fit all history",
and on Alt+R (unchanged behaviour; the shortcut list now names it "Fit all history"). No new
viewport logic: both rows call what Vela already had. Separately, `0` on the chart reset the
view and also opened symbol search with "0" typed: the workspace's type-to-search now
ignores a key the chart already handled (`defaultPrevented`); letters still open search.

| File | Change |
|---|---|
| `src/renderers/native/NativeRenderer.ts` | `resetView()` (the `0` key reset) is public. |
| `src/core/ports/IChartRenderer.ts` | Optional `resetView?()`. |
| `src/core/RendererControl.ts` | `resetView()` delegates to the renderer, like `focus()`. |
| `src/workspace/ChartCell.ts` | `resetView()` calls `renderer.resetView()`; new `fitAllHistory()` with the former body (`autoScale` on, preset `ALL`). |
| `src/workspace/VelaWorkspace.ts` | Alt+R runs `fitAllHistory()`; its label reads "Fit all history"; `routeTyping` returns on `ev.defaultPrevented`. |
| `src/widget/context-menu.ts`, `context-menu-model.ts` | Body row `fit-all-history` ("Fit all history", icon `maximize`, order -25) after Reset chart view; callback `fitAllHistory`. |
| `src/locales/en.json`, `catalog.d.ts` | Regenerated (`npm run i18n:extract`). Other languages show the new row in English. |
| `test/workspace-reset-view-key.test.ts` | Alt+R fits all history; Reset chart view calls the renderer reset; `0` on the chart does not reach symbol search, a letter does. |
| `test/context-menu-model.test.ts`, `context-menu-pointer.test.ts` | The new row in the body menu. |

## 8. Axis gestures over drawings that extend under an axis

A drawing is painted clipped to the plot, but its hit test was not: on pointer-down the
drawings layer was asked first (`drawingsClaim`) before the press was classified as a price-
or time-axis gesture. A press on an axis strip where a drawing extended underneath (a Long/Short
Position or rectangle running past the right edge, a horizontal line across the price axis, a
vertical line across the time axis) selected and moved the drawing instead of scaling or
scrolling the axis, selected or not; a double-click there opened the drawing's settings instead
of resetting the axis. Unmodified Vela 0.11.2 (and 0.11.3/0.11.4 on npm) does the same. Now
only a pixel on the plot (`x <= width`, `y <= height`) may reach the drawings: press, hover
cursor and double-click. A drag that starts on a drawing inside the plot still follows the
pointer anywhere (pointer capture), and wheel handling was already axis-first.

| File | Change |
|---|---|
| `src/renderers/native/core/InputController.ts` | Private `inPlot(x, y)`; `drawingsClaim` (pointer-down), `drawingsCursor` (hover cursor) and `drawingsDblClick` (double-click) are consulted only when `inPlot` is true. |
| `test/input-axis-over-drawing.test.ts` | With a drawing under every pixel: a price-axis drag scales, a time-axis drag scrolls, a double-click resets each axis, the axis cursors show, none reaching the drawing; on the plot the drawing still claims press, cursor and double-click. Four of the five fail on the unpatched file. |

Not changed: hovering an axis strip still forwards the move to the drawings layer (it drives
the placing ghost), so a drawing under the pointer may show its hover handles there; they can
no longer be grabbed from the axis.

## Verification

Vela's own suite after these changes: Vitest 3,738 tests pass (2026-12-19, including the
reset-view and axis-over-drawing tests). The two failures (`drawings-settings-panel` timeout, `skills.test`) fail the
same way on the unmodified copy and are unrelated.
