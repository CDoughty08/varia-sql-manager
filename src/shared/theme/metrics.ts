// The non-colour half of the design language: type scale, spacing, radii, shadows, motion, icon sizes and bar heights.
// They are not theme keys, so theme files stay colour-only and a theme cannot resize the workbench (fonts are fixed for
// the same reason, in fonts.ts). styles.css's :root mirrors `metricVariables()` and tests/theme-css.test.ts compares the two;
// docs/themes/metrics.md is generated from this file (npx vitest run tests/theme-metrics.test.ts -u).

/** No UI text is smaller than this; chart axis ticks, drawn on a canvas, are the only exception. */
export const minimumFontSize = 11

export interface TypeStep { readonly size: number; readonly line: number; readonly use: string }
/** `--varia-size-<step>` and `--varia-line-<step>`, in px. */
export const typeScale = {
  xs: { size: 11, line: 16, use: 'Status bars, counts, captions, keys, grid headers, side-bar section titles.' },
  sm: { size: 12, line: 16, use: 'Secondary text, chips, buttons, menus, result cells; what an element without a size of its own inherits.' },
  md: { size: 13, line: 20, use: 'Body text, tree rows, tabs, dialog fields.' },
  lg: { size: 15, line: 20, use: 'Document and dialog titles.' },
  xl: { size: 20, line: 26, use: 'Headline numbers in live tiles; full-page headings.' }
} as const satisfies Record<string, TypeStep>
export type TypeStepName = keyof typeof typeScale

export interface PendingTypeStep { readonly what: string; readonly selectors: readonly string[]; readonly now: TypeStepName; readonly planned: TypeStepName }
/**
 * Surfaces that keep the size they had before the type scale until the explorer, shell and results PRs restyle them, with
 * the styles.css rules that size them. tests/theme-metrics.test.ts holds each rule to its current step, so moving one to
 * its planned step means removing its entry here.
 */
export const typeScalePending: readonly PendingTypeStep[] = [
  { what: 'Document tabs (buttons) and dialog fields', selectors: ['button', 'select, input, textarea.property-input'], now: 'sm', planned: 'md' },
  { what: 'Results grid column headers', selectors: ['.rg-ch, .rg-corner'], now: 'sm', planned: 'xs' }
]

/** `--varia-space-0` … `--varia-space-6`, in px: gaps and padding of new surfaces. */
export const spaceScale = [2, 4, 8, 12, 16, 24, 32] as const

/** `--varia-radius-<name>`, in px. Circles (status dots) use 50 %, and 1-2 px indicators keep their own. */
export const radii = {
  sm: { px: 4, use: 'Controls, menus, banners, inline editors.' },
  lg: { px: 8, use: 'Dialogs, popovers, cards.' },
  pill: { px: 999, use: 'Status pills and chips.' }
} as const

/**
 * `--varia-shadow-<name>`: offset and blur only, so a rule adds the colour key it draws with
 * (`box-shadow: var(--varia-shadow-menu) var(--varia-widget-shadow)`). Surfaces and cards never cast one.
 */
export const shadows = {
  glow: { y: 0, blur: 10, use: 'Mild outer halo paired with a crisp 1 px semantic border on floating toasts, alert popovers, and canvas HUDs.' },
  menu: { y: 4, blur: 12, use: 'Menus, tooltips, drop-down lists, docking guides.' },
  popover: { y: 8, blur: 24, use: 'The command palette, pickers, Peek cards.' },
  dialog: { y: 16, blur: 48, use: 'Modal dialogs.' }
} as const

/**
 * `--varia-motion-<name>`, in ms, and one easing curve. Transitions are 80 ms for hover and pressed fills, carried only
 * by `:hover` rules so that selection and other state changes are instant, 120 ms for menus, popovers and dialogs,
 * and 180 ms for list items moving to a new place, in or out (the column profile's cards, which follow the grid's
 * selection, and their highlight), animating only transform and opacity; reduced motion (`reducedMotionClass` on the
 * root) sets all three to 0. The loops (Varia's spinners, Monaco's codicon spinners and the live dot) have their own
 * periods and stop under reduced motion through `animation: none`. `delay` holds a loading
 * placeholder back (as an animation delay), and the look of a running query, and is not motion, so reduced motion leaves it alone.
 */
export const motion = {
  fast: { ms: 80, use: 'Hover and pressed fills.' },
  base: { ms: 120, use: 'Menus, popovers and dialogs appearing.' },
  move: { ms: 180, use: 'List items moving to a new place, in or out, and highlights that follow a selection there (the column profile\'s cards); transform and opacity only.' },
  spin: { ms: 1500, use: 'One turn of a loading spinner (a loop).' },
  pulse: { ms: 2000, use: 'One beat of the live dot, 0.5 Hz (a loop).' },
  delay: { ms: 300, use: 'The wait before a loading placeholder appears, or a query looks like it is running, so a quick one never flashes. Not motion: reduced motion keeps it.' }
} as const
export const motionEasing = 'cubic-bezier(0.2, 0, 0, 1)'
/** The transitions reduced motion turns off; loops are stopped per rule instead. */
export const reducedMotion = ['fast', 'base', 'move'] as const satisfies readonly (keyof typeof motion)[]
/**
 * The root class that turns reduced motion on. The renderer sets it only while the user follows the system's preference
 * (`environment.reduceMotionWithSystem`) and the system asks for reduced motion, so by default every animation plays.
 * styles.css keys its reduced-motion rules off it, never off the `prefers-reduced-motion` media query.
 */
export const reducedMotionClass = 'varia-reduced-motion'
/** The selector every reduced-motion rule in styles.css starts with. */
export const reducedMotionRoot = `:root.${reducedMotionClass}`

/**
 * `--varia-glyph-<name>`, in px: icon sizes (src/shared/icons.ts). Icons are drawn on the 16 px grid, md, which is also
 * the codicon font's own size. Varia's SVG icons are 1em square, so the font size sizes both kinds.
 */
export const glyphSizes = {
  badge: { px: 9, use: 'The status or filter mark at a tree icon\'s corner.' },
  sm: { px: 12, use: 'Glyphs in status bars and tab strips, beside xs and sm text.' },
  md: { px: 16, use: 'Every other icon: tree rows, toolbars, menus, the palette, tabs, dialogs.' },
  lg: { px: 24, use: 'The brand mark in About Varia.' }
} as const
export type GlyphSizeName = keyof typeof glyphSizes
/** The styles.css rules sized with each glyph size; tests/theme-metrics.test.ts checks the list both ways. */
export const glyphUse: Readonly<Record<GlyphSizeName, readonly string[]>> = {
  badge: ['.oe-icon .oe-badge', '.oe-filtered .oe-badge'],
  sm: [
    '.tab-close .codicon', '.tab-pin .codicon', '.tab-disconnected .codicon', '.tab-select .tab-readonly', '.query-shelf-overflow .tab-readonly', '.tab-select .tab-running', '.query-shelf-overflow .tab-running', '.tab-strip-count > .codicon', '.connect-header-actions .codicon', '.query-status-state .codicon', '.output-status .codicon', '.plan-operator-warning.codicon', '.query-bar-action .codicon', '.memory-indicator .codicon', '.discard-status-button .codicon', '.memory-nerd-toggle > .codicon', '.memory-group-aside > .codicon', '.update-status .codicon', '.oe-active > .codicon',
    '.editor-status .codicon', '.intellisense-popover .codicon', '.index-status .codicon', '.status-pill > .codicon', '.status-pill > .icon', '.status-scripting .codicon', '.chip > .codicon', '.chip > .icon', '.live-pill > .codicon', '.stale-badge > .codicon', '.activity-pane-problem > .codicon', '.shortcuts-source > .codicon', '.agent-job-status .codicon, .agent-stopped-status .codicon', '.agent-job-status .icon',
    '.tile-caption > .codicon', '.inspector-tab-nav > .codicon, .inspector-tab-more > .codicon', '.inspector-tab-mark > .codicon', '.fact-grid-copy > .codicon', '.ssis-crumb-separator > .codicon', '.agent-job-steps-fill .agent-step-flow .codicon', '.oe-multi-bar-clear .codicon', '.oe-server-check .codicon', '.workspace-switch-btn > .icon, .workspace-switch-btn > .codicon', '.ssis-start-card-foot > .codicon', '.ssis-pill > .codicon', '.notification-bell .codicon', '.state-chip-trigger .codicon', '.ssis-problem-status-room .codicon', '.toast-clear-all .codicon, .toast-more .codicon', '.connect-swatch-btn > .codicon'
  ],
  md: ['.icon'],
  lg: ['.about-brand > .icon', '.ssis-start-hero-icon > .icon']
}
/** Glyph overrides that apply only inside a narrow size container; outside it the normal toolbar grid applies. */
export const glyphConditions: Readonly<Record<string, { readonly container: string; readonly maxWidth: number; readonly outside: GlyphSizeName }>> = {
  '.query-bar-action .codicon': { container: '.query-bar', maxWidth: 380, outside: 'md' }
}

/** `--varia-<name>`, in px: the thickness of indicators that are neither text nor icons. */
export const indicators = {
  progress: { px: 4, use: 'A progress bar\'s track and fill, as under a running step in a StepList.' },
  progressThin: { px: 2, use: 'The bar along the top of a results grid while an operation over its result runs, and the ring on its column\'s sort button.' }
} as const

/** `--varia-<name>`, in px: the widest some surfaces that show user text grow before the text ends in an ellipsis; the
 *  whole text stays in their tooltip and accessible name. */
export const widths = {
  resultTab: { px: 240, use: 'A result tab in the Tabs layout, which a long result name (a `#Name` marker) would otherwise widen without bound.' },
  optionsLabel: { px: 240, use: 'The label column of a Tools › Options form page, where longer labels wrap; checkboxes span it and the control column.' },
  optionsControl: { px: 220, use: 'The control column of an Options form page: every number field and list is this wide, so they line up.' }
} as const

/** The planned use of each height; `densityUse` lists the rules that take it today. */
export interface DensityMetrics {
  /** `--varia-header`: the title bar. */
  readonly header: number
  /** `--varia-bar`: tab strips, the query bar, side-bar headers. */
  readonly bar: number
  /** `--varia-documentTab`: two-line document tabs and their shelf overflow buttons. */
  readonly documentTab: number
  /** `--varia-control`: buttons, inputs, selects. */
  readonly control: number
  /** `--varia-row`: tree, grid and list rows. */
  readonly row: number
  /** `--varia-status`: the status bars. */
  readonly status: number
}
export const densityPlanned: Readonly<Record<keyof DensityMetrics, string>> = {
  header: 'The title bar.', bar: 'Tab strips, the query bar, Object Explorer search row, side-bar headers.', documentTab: 'Two-line document tabs, the empty editor menu, shelf overflow buttons, and the Object Explorer header.', control: 'Buttons, inputs, selects.', row: 'Tree, grid and list rows.', status: 'The status bars.'
}
/**
 * The styles.css rules whose height is each token today; tests/theme-metrics.test.ts checks the list both ways. The title
 * bar (34 px), toolbar controls (28 px), padded buttons and inputs, dock headers (28 px) and grid rows (20 px)
 * keep their sizes until the shell, results and density PRs move them onto the tokens.
 */
export const densityUse: Readonly<Record<keyof DensityMetrics, readonly string[]>> = {
  header: ['.title-bar', '.dialog-titlebar:not([data-platform="darwin"])'],
  bar: ['.ssis-editor-empty > .editor-group-actions', '.object-search-pane .object-search-bar', '.explorer-tools-bar', '.peek-head', '.plan-tools', '.query-bar', '.output-toolbar', '.document-script-head', '.inspector-vitals-head', '.scroll-strip.object-diff-toolbar', '.agent-job-diff-subbar', '.qh-header', '.qh-detail-meta', '.deadlock-toolbar', '.deadlock-recent-list-head'],
  documentTab: ['.editor-empty > .editor-group-actions', '.explorer-header', '.query-shelf-more', '.tab-studio-tabs-row'],
  control: ['.icon-button', '.plan-filter-pill', '.plan-tools .plan-missing-index-chip', '.search-field', '.object-search-filter-button', '.query-connection', '.query-scope-face', '.cell-preview-lang', '.cell-preview-copy', '.document-verb', '.property-input', '.properties-extended .object-dialog-grid td > button', '.property-field-control > .property-input-action > .property-input', '.property-value.restore-to', '.activity-select', '.activity-tile-toggle', '.activity-tile-deadlocks', '.activity-tool', '.compare-side', '.pin-baseline-input', '.agent-proxy-chip', '.bigquery-params-chip', '.bigquery-params-type', '.bigquery-params-input', '.bigquery-params-set-empty', '.bigquery-params-array-remove', '.inspector-pane-flow .property-field-control > select, .inspector-pane-flow select.property-input', '.ssis-env-status', '.ssis-exec-table td > button', '.ssis-interval-select', '.ssis-monitor .ssis-filter-fold > .ssis-preview-picker', '.ssis-nav-button', '.document-actions .ssis-tool', '.ssis-step', '.query-shelf-overflow > button', '.tab-strip-more > button', '.agent-job-tool', '.agent-job-start-split > button', '.agent-job-steps-fill .varia-split-main .agent-step-tools > button', '.inspector-pane-flow .agent-job-notify > select', '.agent-job-schedules-main .property-field-control > select, .agent-job-schedules-main select.property-input', '.ov-check-fix > button', '.intellisense-popover-primary, .intellisense-popover-secondary', '.time-field', '.time-picker-option', '.tab-studio-query-bar', '.qh-filter-select', '.qs-btn', '.qs-control select, .qs-compare-picker select', '.zoom-controls > .graph-zoom', '.deadlock-list-picker select', '.ssis-filter-field > input, .ssis-filter-field > select', '.ssis-filter-clear', '.bq-jobs-range input'],
  row: ['.explorer-row', '.explorer-row.has-chips > .oe-end', '.oe-chips-room', '.oe-filtered', '.agent-timeline-head', '.column-filter-action', '.dependencies-row', '.explorer-pin-more', '.list-box [role="option"], .list-box-group', '.skeleton-row', '.document-nav-item', '.server-files-head', '.server-files-row', '.new-database-cell', '.attach-database-grid .attach-database-cell', '.user-mapping-head', '.new-login-credentials-grid th', '.new-login-credentials-grid td', '.shortcuts-table td', '.shortcuts-table thead th', '.shortcuts-group th', '.rt-picker-row', '.compare-match-item', '.agent-table thead th', '.agent-table tbody td, .agent-table tbody th', '.ssis-references-option', '.bigquery-hygiene-badge', '.bigquery-spend-chip'],
  status: ['.status-bar', '.query-status-bar', '.activity-pane-status', '.rg-selection-bar']
}
/** Bar and row heights in px. Compact is the default and the only one :root sets; Comfortable is the planned option. */
export const densities = {
  compact: { header: 40, bar: 36, documentTab: 40, control: 26, row: 22, status: 24 },
  comfortable: { header: 44, bar: 40, documentTab: 44, control: 28, row: 26, status: 26 }
} as const satisfies Record<string, DensityMetrics>
export type Density = keyof typeof densities
export const defaultDensity: Density = 'compact'
/**
 * The native window controls, centred in a header of this density: the window-controls overlay's height on Windows and
 * Linux (the header less its 1 px bottom border, which then runs under the controls), and the traffic lights' position on macOS (16 px tall). Main sets them when it creates a window; a density
 * setting must set them again (setTitleBarOverlay, setWindowButtonPosition) when it changes.
 */
export function windowControls(density: Density = defaultDensity): { readonly overlayHeight: number; readonly trafficLights: { readonly x: number; readonly y: number } } {
  const { header } = densities[density]
  return { overlayHeight: header - 1, trafficLights: { x: 12, y: (header - 16) / 2 } }
}

/** The native window-controls overlay height in screen DIPs for a page at `zoomFactor`, so `env(titlebar-area-height)`
 *  stays at one header row of CSS pixels at every zoom level. */
export function scaledOverlayHeight(zoomFactor: number, density: Density = defaultDensity): number {
  const scale = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1
  return Math.max(1, Math.round(windowControls(density).overlayHeight * scale))
}

const px = (value: number) => `${value}px`
const ms = (value: number) => `${value}ms`

/** Every metric custom property with its value, in the order styles.css's :root declares them. */
export function metricVariables(density: Density = defaultDensity): Readonly<Record<string, string>> {
  return {
    ...Object.fromEntries(Object.entries(typeScale).flatMap(([name, step]) => [[`--varia-size-${name}`, px(step.size)], [`--varia-line-${name}`, px(step.line)]])),
    ...Object.fromEntries(spaceScale.map((value, index) => [`--varia-space-${index}`, px(value)])),
    ...Object.fromEntries(Object.entries(radii).map(([name, radius]) => [`--varia-radius-${name}`, px(radius.px)])),
    ...Object.fromEntries(Object.entries(shadows).map(([name, shadow]) => [`--varia-shadow-${name}`, `0 ${px(shadow.y)} ${px(shadow.blur)}`])),
    ...Object.fromEntries(Object.entries(motion).map(([name, entry]) => [`--varia-motion-${name}`, ms(entry.ms)])),
    '--varia-motion-ease': motionEasing,
    ...Object.fromEntries(Object.entries(glyphSizes).map(([name, glyph]) => [`--varia-glyph-${name}`, px(glyph.px)])),
    ...Object.fromEntries(Object.entries(indicators).map(([name, indicator]) => [`--varia-${name}`, px(indicator.px)])),
    ...Object.fromEntries(Object.entries(widths).map(([name, width]) => [`--varia-${name}`, px(width.px)])),
    ...densityVariables(density)
  }
}

/** A density's bar and row heights, `--varia-header` … `--varia-status`. */
export function densityVariables(density: Density): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(densities[density]).map(([name, value]) => [`--varia-${name}`, px(value)]))
}

/** What styles.css's reduced-motion rule (`reducedMotionRoot`) sets on :root. */
export function reducedMotionVariables(): Readonly<Record<string, string>> {
  return Object.fromEntries(reducedMotion.map(name => [`--varia-motion-${name}`, ms(0)]))
}

const table = (head: readonly string[], rows: readonly (readonly (string | number)[])[]) =>
  [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map(row => `| ${row.join(' | ')} |`)].join('\n')

/** docs/themes/metrics.md. */
export function renderMetricDocs(): string {
  const densityRows = (Object.keys(densities.compact) as (keyof DensityMetrics)[]).map(name => [`\`--varia-${name}\``, densities.compact[name], densities.comfortable[name], densityPlanned[name],
    densityUse[name].length ? densityUse[name].map(selector => `\`${selector}\``).join(', ') : 'Not yet'])
  return [
    '# Metric tokens',
    '',
    'Generated from `src/shared/theme/metrics.ts` by `npx vitest run tests/theme-metrics.test.ts -u`; do not edit by hand.',
    '',
    'Sizes, spacing, radii, shadows, motion, icon sizes and bar heights are CSS custom properties on `:root` in',
    '`src/renderer/src/styles.css`. They are not theme keys: theme files hold colours only, so no theme can resize the',
    `workbench. No UI text is smaller than ${minimumFontSize} px; chart axis ticks, drawn on a canvas, are the only exception.`,
    '',
    '## Type scale',
    '',
    table(['Size', 'Line height', 'px', 'Use'], Object.entries(typeScale).map(([name, step]) => [`\`--varia-size-${name}\``, `\`--varia-line-${name}\``, `${step.size} / ${step.line}`, step.use])),
    '',
    'These surfaces keep their earlier size until they are restyled:',
    '',
    table(['Surface', 'Rules', 'Now', 'Planned'], typeScalePending.map(entry => [entry.what, entry.selectors.map(selector => `\`${selector}\``).join(', '), `\`${entry.now}\``, `\`${entry.planned}\``])),
    '',
    '## Spacing',
    '',
    table(['Token', 'px'], spaceScale.map((value, index) => [`\`--varia-space-${index}\``, value])),
    '',
    '## Radii',
    '',
    table(['Token', 'px', 'Use'], Object.entries(radii).map(([name, radius]) => [`\`--varia-radius-${name}\``, radius.px, radius.use])),
    '',
    '## Shadows',
    '',
    'Offset and blur only; a rule adds its colour key, as in `box-shadow: var(--varia-shadow-menu) var(--varia-widget-shadow)`.',
    '',
    table(['Token', 'Value', 'Use'], Object.entries(shadows).map(([name, shadow]) => [`\`--varia-shadow-${name}\``, `\`0 ${shadow.y}px ${shadow.blur}px\``, shadow.use])),
    '',
    '## Motion',
    '',
    `One easing curve, \`--varia-motion-ease\` (\`${motionEasing}\`). With reduced motion on (Tools › Options › Environment › General › Reduce motion when the system asks, off by default, while the system asks for it), ${reducedMotion.map(name => `\`--varia-motion-${name}\``).join(' and ')} are 0 ms, and every looping animation stops, Monaco's codicon spinners included. The renderer marks it with the root class \`${reducedMotionClass}\`; styles.css never reads \`prefers-reduced-motion\` itself.`,
    '',
    'Only `:hover` rules carry the fast transition, and rules that mark a state (a selected row, the current page or tab, a menu moved to with the keys) set `transition: none`, so state changes are instant. So does the hover of a button that turns into another under the pointer (Execute and Cancel), whose colors would otherwise fade through each other.',
    '',
    table(['Token', 'ms', 'Use'], Object.entries(motion).map(([name, entry]) => [`\`--varia-motion-${name}\``, entry.ms, entry.use])),
    '',
    '## Icon sizes',
    '',
    'Icons ([the registry](../icons.md)) are drawn on a 16 px grid, the codicon font\'s own size. Varia\'s SVG icons are 1em square, so a rule sizes either kind with `font-size`.',
    '',
    table(['Token', 'px', 'Use', 'Sized with it'], (Object.keys(glyphSizes) as GlyphSizeName[]).map(name => [`\`--varia-glyph-${name}\``, glyphSizes[name].px, glyphSizes[name].use,
      glyphUse[name].map(selector => {
        const condition = glyphConditions[selector]
        return `\`${selector}\`` + (condition ? ` (inside \`${condition.container}\` at ${condition.maxWidth} px or less; ${condition.outside} otherwise)` : '')
      }).join(', ')])),
    '',
    '## Indicators',
    '',
    table(['Token', 'px', 'Use'], Object.entries(indicators).map(([name, indicator]) => [`\`--varia-${name}\``, indicator.px, indicator.use])),
    '',
    '## Widths',
    '',
    table(['Token', 'px', 'Use'], Object.entries(widths).map(([name, width]) => [`\`--varia-${name}\``, width.px, width.use])),
    '',
    '## Bars and rows',
    '',
    `Compact is the default and the only density \`:root\` sets; Comfortable is planned as an option. The title bar (34 px), toolbar controls (28 px), padded buttons and inputs, dock headers (28 px) and grid rows (20 px) keep their own heights until they are moved onto these tokens.`,
    '',
    table(['Token', 'Compact px', 'Comfortable px', 'Planned for', 'Sized with it now'], densityRows),
    ''
  ].join('\n')
}
