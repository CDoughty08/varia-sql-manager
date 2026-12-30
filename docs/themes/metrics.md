# Metric tokens

Generated from `src/shared/theme/metrics.ts` by `npx vitest run tests/theme-metrics.test.ts -u`; do not edit by hand.

Sizes, spacing, radii, shadows, motion, icon sizes and bar heights are CSS custom properties on `:root` in
`src/renderer/src/styles.css`. They are not theme keys: theme files hold colours only, so no theme can resize the
workbench. No UI text is smaller than 11 px; chart axis ticks, drawn on a canvas, are the only exception.

## Type scale

| Size | Line height | px | Use |
| --- | --- | --- | --- |
| `--varia-size-xs` | `--varia-line-xs` | 11 / 16 | Status bars, counts, captions, keys, grid headers, side-bar section titles. |
| `--varia-size-sm` | `--varia-line-sm` | 12 / 16 | Secondary text, chips, buttons, menus, result cells; what an element without a size of its own inherits. |
| `--varia-size-md` | `--varia-line-md` | 13 / 20 | Body text, tree rows, tabs, dialog fields. |
| `--varia-size-lg` | `--varia-line-lg` | 15 / 20 | Document and dialog titles. |
| `--varia-size-xl` | `--varia-line-xl` | 20 / 26 | Headline numbers in live tiles; full-page headings. |

These surfaces keep their earlier size until they are restyled:

| Surface | Rules | Now | Planned |
| --- | --- | --- | --- |
| Document tabs (buttons) and dialog fields | `button`, `select, input, textarea.property-input` | `sm` | `md` |
| Results grid column headers | `.rg-ch, .rg-corner` | `sm` | `xs` |

## Spacing

| Token | px |
| --- | --- |
| `--varia-space-0` | 2 |
| `--varia-space-1` | 4 |
| `--varia-space-2` | 8 |
| `--varia-space-3` | 12 |
| `--varia-space-4` | 16 |
| `--varia-space-5` | 24 |
| `--varia-space-6` | 32 |

## Radii

| Token | px | Use |
| --- | --- | --- |
| `--varia-radius-sm` | 4 | Controls, menus, banners, inline editors. |
| `--varia-radius-lg` | 8 | Dialogs, popovers, cards. |
| `--varia-radius-pill` | 999 | Status pills and chips. |

## Shadows

Offset and blur only; a rule adds its colour key, as in `box-shadow: var(--varia-shadow-menu) var(--varia-widget-shadow)`.

| Token | Value | Use |
| --- | --- | --- |
| `--varia-shadow-glow` | `0 0px 10px` | Mild outer halo paired with a crisp 1 px semantic border on floating toasts, alert popovers, and canvas HUDs. |
| `--varia-shadow-menu` | `0 4px 12px` | Menus, tooltips, drop-down lists, docking guides. |
| `--varia-shadow-popover` | `0 8px 24px` | The command palette, pickers, Peek cards. |
| `--varia-shadow-dialog` | `0 16px 48px` | Modal dialogs. |

## Motion

One easing curve, `--varia-motion-ease` (`cubic-bezier(0.2, 0, 0, 1)`). With reduced motion on (Tools › Options › Environment › General › Reduce motion when the system asks, off by default, while the system asks for it), `--varia-motion-fast` and `--varia-motion-base` and `--varia-motion-move` are 0 ms, and every looping animation stops, Monaco's codicon spinners included. The renderer marks it with the root class `varia-reduced-motion`; styles.css never reads `prefers-reduced-motion` itself.

Only `:hover` rules carry the fast transition, and rules that mark a state (a selected row, the current page or tab, a menu moved to with the keys) set `transition: none`, so state changes are instant. So does the hover of a button that turns into another under the pointer (Execute and Cancel), whose colors would otherwise fade through each other.

| Token | ms | Use |
| --- | --- | --- |
| `--varia-motion-fast` | 80 | Hover and pressed fills. |
| `--varia-motion-base` | 120 | Menus, popovers and dialogs appearing. |
| `--varia-motion-move` | 180 | List items moving to a new place, in or out, and highlights that follow a selection there (the column profile's cards); transform and opacity only. |
| `--varia-motion-spin` | 1500 | One turn of a loading spinner (a loop). |
| `--varia-motion-pulse` | 2000 | One beat of the live dot, 0.5 Hz (a loop). |
| `--varia-motion-delay` | 300 | The wait before a loading placeholder appears, or a query looks like it is running, so a quick one never flashes. Not motion: reduced motion keeps it. |

## Icon sizes

Icons ([the registry](../icons.md)) are drawn on a 16 px grid, the codicon font's own size. Varia's SVG icons are 1em square, so a rule sizes either kind with `font-size`.

| Token | px | Use | Sized with it |
| --- | --- | --- | --- |
| `--varia-glyph-badge` | 9 | The status or filter mark at a tree icon's corner. | `.oe-icon .oe-badge`, `.oe-filtered .oe-badge` |
| `--varia-glyph-sm` | 12 | Glyphs in status bars and tab strips, beside xs and sm text. | `.tab-close .codicon`, `.tab-pin .codicon`, `.tab-disconnected .codicon`, `.tab-select .tab-readonly`, `.query-shelf-overflow .tab-readonly`, `.tab-select .tab-running`, `.query-shelf-overflow .tab-running`, `.tab-strip-count > .codicon`, `.connect-header-actions .codicon`, `.query-status-state .codicon`, `.output-status .codicon`, `.plan-operator-warning.codicon`, `.query-bar-action .codicon` (inside `.query-bar` at 380 px or less; md otherwise), `.memory-indicator .codicon`, `.discard-status-button .codicon`, `.memory-nerd-toggle > .codicon`, `.memory-group-aside > .codicon`, `.update-status .codicon`, `.oe-active > .codicon`, `.editor-status .codicon`, `.intellisense-popover .codicon`, `.index-status .codicon`, `.status-pill > .codicon`, `.status-pill > .icon`, `.status-scripting .codicon`, `.chip > .codicon`, `.chip > .icon`, `.live-pill > .codicon`, `.stale-badge > .codicon`, `.activity-pane-problem > .codicon`, `.shortcuts-source > .codicon`, `.agent-job-status .codicon, .agent-stopped-status .codicon`, `.agent-job-status .icon`, `.tile-caption > .codicon`, `.inspector-tab-nav > .codicon, .inspector-tab-more > .codicon`, `.inspector-tab-mark > .codicon`, `.fact-grid-copy > .codicon`, `.ssis-crumb-separator > .codicon`, `.agent-job-steps-fill .agent-step-flow .codicon`, `.oe-multi-bar-clear .codicon`, `.oe-server-check .codicon`, `.workspace-switch-btn > .icon, .workspace-switch-btn > .codicon`, `.ssis-start-card-foot > .codicon`, `.ssis-pill > .codicon`, `.notification-bell .codicon`, `.state-chip-trigger .codicon`, `.ssis-problem-status-room .codicon`, `.toast-clear-all .codicon, .toast-more .codicon`, `.connect-swatch-btn > .codicon` |
| `--varia-glyph-md` | 16 | Every other icon: tree rows, toolbars, menus, the palette, tabs, dialogs. | `.icon` |
| `--varia-glyph-lg` | 24 | The brand mark in About Varia. | `.about-brand > .icon`, `.ssis-start-hero-icon > .icon` |

## Indicators

| Token | px | Use |
| --- | --- | --- |
| `--varia-progress` | 4 | A progress bar's track and fill, as under a running step in a StepList. |
| `--varia-progressThin` | 2 | The bar along the top of a results grid while an operation over its result runs, and the ring on its column's sort button. |

## Widths

| Token | px | Use |
| --- | --- | --- |
| `--varia-resultTab` | 240 | A result tab in the Tabs layout, which a long result name (a `#Name` marker) would otherwise widen without bound. |
| `--varia-optionsLabel` | 240 | The label column of a Tools › Options form page, where longer labels wrap; checkboxes span it and the control column. |
| `--varia-optionsControl` | 220 | The control column of an Options form page: every number field and list is this wide, so they line up. |

## Bars and rows

Compact is the default and the only density `:root` sets; Comfortable is planned as an option. The title bar (34 px), toolbar controls (28 px), padded buttons and inputs, dock headers (28 px) and grid rows (20 px) keep their own heights until they are moved onto these tokens.

| Token | Compact px | Comfortable px | Planned for | Sized with it now |
| --- | --- | --- | --- | --- |
| `--varia-header` | 40 | 44 | The title bar. | `.title-bar`, `.dialog-titlebar:not([data-platform="darwin"])` |
| `--varia-bar` | 36 | 40 | Tab strips, the query bar, Object Explorer search row, side-bar headers. | `.ssis-editor-empty > .editor-group-actions`, `.object-search-pane .object-search-bar`, `.explorer-tools-bar`, `.peek-head`, `.plan-tools`, `.query-bar`, `.output-toolbar`, `.document-script-head`, `.inspector-vitals-head`, `.scroll-strip.object-diff-toolbar`, `.agent-job-diff-subbar`, `.qh-header`, `.qh-detail-meta`, `.deadlock-toolbar`, `.deadlock-recent-list-head` |
| `--varia-documentTab` | 40 | 44 | Two-line document tabs, the empty editor menu, shelf overflow buttons, and the Object Explorer header. | `.editor-empty > .editor-group-actions`, `.explorer-header`, `.query-shelf-more`, `.tab-studio-tabs-row` |
| `--varia-control` | 26 | 28 | Buttons, inputs, selects. | `.icon-button`, `.plan-filter-pill`, `.plan-tools .plan-missing-index-chip`, `.search-field`, `.object-search-filter-button`, `.query-connection`, `.query-scope-face`, `.cell-preview-lang`, `.cell-preview-copy`, `.document-verb`, `.property-input`, `.properties-extended .object-dialog-grid td > button`, `.property-field-control > .property-input-action > .property-input`, `.property-value.restore-to`, `.activity-select`, `.activity-tile-toggle`, `.activity-tile-deadlocks`, `.activity-tool`, `.compare-side`, `.pin-baseline-input`, `.agent-proxy-chip`, `.bigquery-params-chip`, `.bigquery-params-type`, `.bigquery-params-input`, `.bigquery-params-set-empty`, `.bigquery-params-array-remove`, `.inspector-pane-flow .property-field-control > select, .inspector-pane-flow select.property-input`, `.ssis-env-status`, `.ssis-exec-table td > button`, `.ssis-interval-select`, `.ssis-monitor .ssis-filter-fold > .ssis-preview-picker`, `.ssis-nav-button`, `.document-actions .ssis-tool`, `.ssis-step`, `.query-shelf-overflow > button`, `.tab-strip-more > button`, `.agent-job-tool`, `.agent-job-start-split > button`, `.agent-job-steps-fill .varia-split-main .agent-step-tools > button`, `.inspector-pane-flow .agent-job-notify > select`, `.agent-job-schedules-main .property-field-control > select, .agent-job-schedules-main select.property-input`, `.ov-check-fix > button`, `.intellisense-popover-primary, .intellisense-popover-secondary`, `.time-field`, `.time-picker-option`, `.tab-studio-query-bar`, `.qh-filter-select`, `.qs-btn`, `.qs-control select, .qs-compare-picker select`, `.zoom-controls > .graph-zoom`, `.deadlock-list-picker select`, `.ssis-filter-field > input, .ssis-filter-field > select`, `.ssis-filter-clear`, `.bq-jobs-range input` |
| `--varia-row` | 22 | 26 | Tree, grid and list rows. | `.explorer-row`, `.explorer-row.has-chips > .oe-end`, `.oe-chips-room`, `.oe-filtered`, `.agent-timeline-head`, `.column-filter-action`, `.dependencies-row`, `.explorer-pin-more`, `.list-box [role="option"], .list-box-group`, `.skeleton-row`, `.document-nav-item`, `.server-files-head`, `.server-files-row`, `.new-database-cell`, `.attach-database-grid .attach-database-cell`, `.user-mapping-head`, `.new-login-credentials-grid th`, `.new-login-credentials-grid td`, `.shortcuts-table td`, `.shortcuts-table thead th`, `.shortcuts-group th`, `.rt-picker-row`, `.compare-match-item`, `.agent-table thead th`, `.agent-table tbody td, .agent-table tbody th`, `.ssis-references-option`, `.bigquery-hygiene-badge`, `.bigquery-spend-chip` |
| `--varia-status` | 24 | 26 | The status bars. | `.status-bar`, `.query-status-bar`, `.activity-pane-status`, `.rg-selection-bar` |
