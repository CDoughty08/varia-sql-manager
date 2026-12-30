import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { dialogWindowKinds } from '../src/shared/popouts'
import { densities, windowControls } from '../src/shared/theme/metrics'
import { computed, withNegations } from './fixtures/css-cascade'

const css = readFileSync(new URL('../src/renderer/src/styles.css', import.meta.url), 'utf8')
/** The declarations of the one top-level rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matches = [...css.matchAll(new RegExp(`^${escaped} \\{([^}]*)\\}`, 'gm'))]
  expect(matches, selector).toHaveLength(1)
  return matches[0][1]
}

describe('UI alignment', () => {
  // The global button rule rounds corners; a window button's hover fill must reach its edges as the OS's do.
  it('fills the whole dialog window button on hover', () => {
    for (const selector of ['.dialog-window-close', '.dialog-window-control']) expect(rule(selector)).toMatch(/border-radius: 0;/)
  })

  // An overlay as tall as the header covers the title bar's bottom border under the native window buttons.
  it('keeps the title bar border under the window-controls overlay', () => {
    for (const density of Object.keys(densities) as (keyof typeof densities)[]) expect(windowControls(density).overlayHeight).toBe(densities[density].header - 1)
    expect(rule('.title-bar[data-overlay="true"]')).toContain('height: calc(env(titlebar-area-height, calc(var(--varia-header) - 1px)) + 1px);')
  })

  // Without a line height the label's box is 15 px and lands on a half pixel, a pixel and a half below the status dot.
  it('centres the SSIS run status label on its dot', () => {
    expect(rule('.ssis-run-status-chip')).toContain('line-height: var(--varia-line-xs);')
  })

  // The same half-pixel drop moved every SSIS pill's and tree tag's text below centre.
  it('centres SSIS pill and tree tag labels', () => {
    for (const selector of ['.ssis-pill', '.ssis-tree-tag']) expect(rule(selector)).toContain('line-height: var(--varia-line-xs);')
  })

  // The count is "…" until the list arrives, and in a narrow window the tray's buttons follow it directly.
  it('keeps the connection tray count as wide while it loads', () => {
    expect(rule('.ssis-conn-count')).toContain('min-width: calc(2ch + 2 * var(--varia-space-1)); justify-content: center; padding-inline: var(--varia-space-1);')
  })

  // The row's buttons lie over it, and covered the top and bottom of the focus ring and the right-click outline.
  it('keeps a Solution Explorer row outline clear of its buttons', () => {
    expect(rule('.ssis-tree-row:focus-visible')).toContain('outline: 1px solid var(--varia-list-focusOutline); outline-offset: -1px;')
    expect(rule('.ssis-tree-acts')).toContain('top: 1px; bottom: 1px;')
  })

  // The controls beside a changed statement's name are fixed in width, so the name gave way down to one letter.
  it('keeps a changed statement readable in a narrow code comparison', () => {
    expect(css).toMatch(/@container ssis-code-diff \(width < 800px\) \{[^@]*\.ssis-diff-monaco-title \{ flex: 1 1 0; min-width: min\(180px, 100%\);/)
    expect(rule('.ssis-diff-monaco-bar')).toContain('flex-wrap: wrap;')
  })

  // A placeholder or value wider than its field ended mid-letter (SSIS search boxes, the Shortcuts search, New Database paths).
  it('ends overflowing input text with an ellipsis', () => {
    expect(rule('input')).toContain('text-overflow: ellipsis;')
  })

  // Rules that stretch a row's spans (its message) also stretched the icon span, pushing the message away from it.
  it('keeps icons at their own size in rows that stretch spans', () => {
    expect(rule('.codicon[data-icon]')).toContain('flex: none;')
  })

  // The file group sets gap: 0 for its dot separators, so the group separator touched "CRLF".
  it('spaces the status bar file group from its separator', () => {
    expect(rule('.editor-status-group.editor-status-file::before')).toContain('margin-right: var(--varia-space-2);')
  })

  // Three lines of description at its line height need 88 px; 72 px clipped the third.
  it('fits three description lines in Options', () => {
    expect(rule('.options-description')).toContain('height: 88px;')
  })

  it('centres SSIS portability pill text', () => {
    for (const selector of ['.ssis-port-target-chip', '.ssis-port-tier-pill', '.ssis-port-hybrid-pill', '.ssis-port-card-hdr']) expect(rule(selector), selector).toContain('line-height: var(--varia-line-xs);')
  })

  it('lets the portability target shorten while the report title and elapsed time stay on one line', () => {
    for (const selector of ['.ssis-port-drawer-title', '.ssis-port-elapsed']) expect(rule(selector), selector).toContain('white-space: nowrap;')
    expect(rule('.ssis-port-target-chip')).toContain('min-width: 0;')
    expect(rule('.ssis-port-drawer')).toContain('container: ssis-port / inline-size;')
    expect(css).toMatch(/@container ssis-port \(width < 320px\) \{[\s\S]*?\.ssis-port-target-chip > \[data-icon\] \{ display: none; \}/)
    expect(rule('.ssis-port-target-chip > span')).toContain('text-overflow: ellipsis;')
    expect(rule('.ssis-port-count-chip')).toContain('padding: 0 var(--varia-space-1);')
    expect(rule('.ssis-port-counts')).toContain('flex-wrap: wrap;')
  })

  it('keeps the solution accent in the page margin', () => {
    expect(rule('.ssis-overview-header')).toContain('position: relative;')
    expect(rule('.ssis-overview-stripe')).toContain('position: absolute;')
    expect(rule('.ssis-overview-stripe')).toContain('inset-inline-end: calc(100% + var(--varia-space-3));')
  })

  it.each([
    ['New SSIS Project', '.ssis-form-field', false],
    ['Connection Manager', '.ssis-form-field', true],
    ['connection expression', '.ssis-cm-fx-inline', true],
    ['Execute SQL Task', '.ssis-ed-field', true],
    ['Script Source', '.ssis-ed-inline-add', true],
    ['plain task editor select', '.ssis-ed-field', false]
  ] as const)('aligns %s select values with the text fields', (_name, field, styled) => {
    const control = withNegations(styled ? ['select', '.ui-field'] : ['select'])
    for (const forced of [false, true]) {
      const form = field === '.ssis-ed-inline-add' ? [['.ssis-ed-field'], [field]] : [[field]]
      const select = computed(control, forced, [['.connection-modal'], ...form])
      expect(select.get('padding-inline-start')).toBe('var(--varia-space-1)')
      expect(select.get('border-inline-start-width')).toBe('1px')
      if (styled) expect(select.get('border-inline')).toBe('var(--varia-space-0) solid transparent')
    }
  })

  // display: flex took the cell out of the table row, offsetting its text and its selection fill.
  it('keeps the Shortcuts source column a table cell', () => {
    expect(css).not.toMatch(/^\.shortcuts-source-cell \{/m)
    expect(rule('.shortcuts-source')).toContain('vertical-align: middle;')
  })

  it('ends a clipped plan statement with an ellipsis', () => {
    expect(rule('.plan-tools select')).toContain('text-overflow: ellipsis;')
  })

  // A filled 5 px bar read as a heavy slab beside the 1 px dock sashes.
  it('draws stacked-results and designer splitters as a line at rest', () => {
    for (const selector of ['.rs-splitter', '.table-designer-splitter']) expect(rule(selector), selector).toContain('background: var(--splitter-line);')
    expect(rule('.rs-splitter, .table-designer-splitter')).toContain('center / 100% 1px no-repeat')
  })

  // Its content is 579 px tall with the title bar and footer, and one line of it may wrap in a wider font.
  it('makes the About window tall enough for its content', () => {
    expect(dialogWindowKinds.about.height).toBeGreaterThanOrEqual(599)
  })

  // The box was 20 px shorter without a progress bar, so the links below jumped as a download started and ended.
  it('keeps the About update box and its button in place while an update downloads', () => {
    expect(rule('.about-update:has(> .about-update-action)')).toContain('min-height: 128px;')
    // The dialog's column would otherwise squeeze a long error to that height, with its button outside the box.
    expect(rule('.about-update')).toMatch(/flex: none;.*flex-direction: column; gap: var\(--varia-space-3\);/)
    expect(rule('.about-update-action')).toContain('margin-top: auto;')
    expect(rule('.about-progress')).toContain('flex: none;')
  })

  it('colors the status bar and its dot by what the backend\'s notice says', () => {
    expect(rule('.status-dot.warning')).toContain('background: var(--varia-warningForeground);')
    expect(rule('.status-dot.error')).toContain('background: var(--varia-errorForeground);')
    expect(rule('.status-bar[data-state="warning"]')).toContain('background: var(--varia-banner-warningBackground); color: var(--varia-banner-warningForeground);')
  })

  // A notice makes the backend's segment a button with an icon, both wider than the plain segment with its dot.
  it('gives the backend segment the same place with a notice as without', () => {
    expect(rule('.state-chip-trigger')).toMatch(/padding: 0 var\(--varia-space-1\);/)
    expect(rule('.status-bar > .backend-status.state-chip-trigger')).toContain('margin-inline: calc(-1 * var(--varia-space-1));')
    // The 12 px icon and its 2 px gap take as much as the 6 px dot and the plain segment's 8 px.
    expect(rule('.status-dot, .dirty-dot')).toContain('flex: 0 0 6px;')
    expect(rule('.status-bar > .backend-status')).toContain('gap: 8px;')
    expect(rule('.state-chip-trigger .codicon')).toContain('font-size: var(--varia-glyph-sm);')
    expect(rule('.status-bar > .backend-status.notice')).toContain('gap: var(--varia-space-0);')
    // Without its word the chip starts where the full one does, so the notice anchored to it stays put, and takes the plain segment's 10 px (-4 + 3 + 12 + 2 - 3).
    expect(rule('.status-bar > .backend-status.compact')).toContain('padding: 0 2px;')
    expect(rule('.status-bar > .backend-status.state-chip-trigger.compact')).toContain('padding: 0 var(--varia-space-0) 0 3px; margin-inline-end: -3px;')
    expect(rule('.status-bar > .status-environment + .backend-status.state-chip-trigger')).toContain('margin-inline-start: 4px;')
    expect(rule('.status-bar > .backend-status.compact + .query-status')).toContain('margin-left: 6px;')
  })

  // Buttons default to nowrap, so the target's description widened the menu and drew a horizontal scrollbar.
  it('wraps Execution Target descriptions inside the menu', () => {
    expect(rule('.ssis-port-target-option')).toContain('white-space: normal;')
    expect(rule('.ssis-port-target-menu')).toContain('overflow-x: hidden;')
  })

  // A title that wrapped pushed its tile's value, or its card's description, below its neighbours'.
  it('reserves two lines for tile captions and lines up the parts of start cards', () => {
    expect(rule('.activity-tile .tile-caption-text')).toContain('min-height: calc(2 * var(--varia-line-xs));')
    expect(rule('.activity-tile .tile-caption')).toContain('align-items: flex-start;')
    // A long path in an SSIS dialog's error or intro must wrap, not scroll the dialog sideways.
    for (const selector of ['.connect-error', '.ssis-modal-body .field-note']) expect(rule(selector)).toContain('overflow-wrap: anywhere;')
    // The cards share their rows, so a title takes a second line only where one of them wraps.
    expect(rule('.ssis-start-card')).toMatch(/grid-template-rows: subgrid; grid-row: span 4;/)
    expect(rule('.ssis-start-card-title')).not.toContain('min-height')
  })

  // The count covered the end of the key it belongs to, and Properties had its own kind of pane header.
  it('keeps the saved password count off its icon and gives Properties the shared pane header', () => {
    expect(rule('.ssis-icon-count')).toContain('top: calc(-1 * var(--varia-space-1)); left: 50%;')
    const pane = readFileSync(new URL('../src/renderer/src/ssis-studio/properties/SsisPropertiesPane.tsx', import.meta.url), 'utf8')
    expect(pane).toContain('<div className="explorer-header pane-header"')
    expect(pane).toContain('<span className="pane-title">Properties</span>')
  })

  it('hides toolbar buttons folded into a More actions menu', () => {
    expect(rule('[data-overflowed]')).toContain('display: none !important;')
  })
})

// SSIS dialogs used class names no stylesheet defines, so they drew unstyled.
describe('SSIS dialog classes', () => {
  const files = ['PackageNameModal.tsx', 'SsisStudioModals.tsx', 'SsisStudioLinkDialog.tsx', 'properties/SsisProjectPasswordModal.tsx']
  it.each(files)('%s uses only defined classes', file => {
    const source = readFileSync(new URL(`../src/renderer/src/ssis-studio/${file}`, import.meta.url), 'utf8')
    // Literal class names, and the literal parts of template-literal ones (`${...}` parts are dropped).
    const literal = [...source.matchAll(/className="([^"]+)"/g)].map(match => match[1])
    const template = [...source.matchAll(/className=\{`([^`]*)`\}/g)].map(match => match[1].replace(/\$\{[^}]*\}/g, ' '))
    const classes = new Set([...literal, ...template].flatMap(text => text.split(/\s+/)).filter(Boolean))
    const missing = [...classes].filter(name => !new RegExp(`\\.${name.replace(/[-]/g, '\\-')}(?![\\w-])`).test(css))
    expect(missing).toEqual([])
  })
})

