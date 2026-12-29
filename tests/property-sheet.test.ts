import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { databaseOptionDefs, optionDef, scopedConfigurationDefs } from '../src/shared/actions/database'
import { contrastPairs } from '../src/shared/theme/contrast-pairs'
import { densityUse } from '../src/shared/theme/metrics'
import { databaseChangeCount, databaseChanged, initialDatabaseDraft, setOption } from '../src/renderer/src/dialogs/database-properties'
import { initialFrameState } from '../src/renderer/src/kit/document-frame'
import PropertyField, { FieldHintStrip, fieldAria, nextHints, shownHint } from '../src/renderer/src/kit/PropertyField'
import { FilegroupsSection, FilesSection, GeneralSection, OptionField, optionProps, type SectionProps } from '../src/renderer/src/properties/DatabaseProperties'
import type { DatabasePropertiesService, PropertiesState } from '../src/renderer/src/properties/DatabasePropertiesService'
import Segmented, { segmentedMaximum, segmentKey } from '../src/renderer/src/kit/Segmented'
import Switch from '../src/renderer/src/kit/Switch'
import { applyVerb, databaseMemoryRatio, databaseSpaceRatio, databaseStatusPill, fieldControl, problemSections, switchStates } from '../src/renderer/src/properties/fields'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { databaseModel } from './fixtures/database-properties'
import { computed, selectorParts } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'
import { workbenchFixture } from './fixtures/workbench'

const html = (element: ReactElement) => renderToStaticMarkup(element)
/** Files draws its list as a local grid, which reads the workbench. */
const inWorkbench = (element: ReactElement) => html(createElement(WorkbenchProvider, { workbench: { ...workbenchFixture(), platform: 'win32' } as unknown as Workbench, children: element }))
const rules = stylesheetRules()
const valueOf = (selector: string, property: string, at: readonly string[] = []) =>
  rules.filter(rule => rule.selector === selector && rule.at.join(' ') === at.join(' ')).flatMap(rule => rule.declarations).find(declaration => declaration.property === property)?.value
const forced = ['@media (forced-colors: active)']
const allDefs = [...databaseOptionDefs, ...scopedConfigurationDefs]
/** A declaration of a rule one of whose selectors is `selector`, in the at-rules `at`. */
const declared = (selector: string, property: string, at: readonly string[] = []) =>
  rules.filter(rule => selectorParts(rule.selector).includes(selector) && rule.at.join(' ') === at.join(' ')).flatMap(rule => rule.declarations).findLast(declaration => declaration.property === property)?.value
/** Database Properties' sections as a loaded document renders them, without the workbench. */
function sectionProps(): SectionProps {
  const model = databaseModel(), target = { kind: 'database', name: 'AppData' } as const
  const state: PropertiesState = { id: 'doc', target, label: 'AppData', server: 'srv', phase: 'ready', model, draft: initialDatabaseDraft(model), revision: 1, edits: 0, changed: false, stale: false, frame: initialFrameState([]), script: { state: 'idle', message: '' } }
  return { state, model, draft: state.draft!, editable: true, errors: new Map(), service: { updateDraft: () => {} } as unknown as DatabasePropertiesService }
}

describe('property sheet controls', () => {
  it('shows booleans as switches, short enums as segments, long or server-supplied ones as lists, and what Varia does not change as text', () => {
    for (const def of allDefs) {
      const control = fieldControl(def)
      if (!def.settable || def.control === 'text') expect(control, def.key).toBe('fact')
      else if (def.control === 'bool') expect(control, def.key).toBe('switch')
      else if (control === 'segmented') expect(def.choices!.length, def.key).toBeLessThanOrEqual(segmentedMaximum)
    }
    expect(['recoveryModel', 'containmentType', 'restrictAccess', 'delayedDurability', 'pageVerify', 'legacyCardinalityEstimation'].map(key => fieldControl(optionDef(key)!))).toEqual(Array(6).fill('segmented'))
    // Eight compatibility levels and the server's collations keep a list.
    expect(['compatibilityLevel', 'collation'].map(key => fieldControl(optionDef(key)!))).toEqual(['select', 'select'])
    expect(fieldControl(optionDef('targetRecoveryTime')!)).toBe('integer')
    expect(fieldControl(optionDef('maxDopForSecondary')!)).toBe('combo')
    expect(fieldControl(optionDef('nestedTriggersEnabled')!)).toBe('fact')
    expect(switchStates(optionDef('autoClose')!)).toEqual({ on: 'True', off: 'False' })
  })
  it('moves through segments as radio buttons do: arrows wrap, Home and End jump, and a value no segment has starts at an end', () => {
    expect([segmentKey('ArrowRight', 3, 0), segmentKey('ArrowDown', 3, 2), segmentKey('ArrowLeft', 3, 0), segmentKey('ArrowUp', 3, 1)]).toEqual([1, 0, 2, 0])
    expect([segmentKey('Home', 3, 2), segmentKey('End', 3, 0), segmentKey('Enter', 3, 0), segmentKey('ArrowRight', 0, 0)]).toEqual([0, 2, undefined, undefined])
    expect([segmentKey('ArrowRight', 3, -1), segmentKey('ArrowLeft', 3, -1)]).toEqual([0, 2])
  })
  it('draws a switch as a checkbox with the switch role, and segments as one radio group with one tab stop', () => {
    const on = html(createElement(Switch, { id: 'p-autoClose', checked: true, onChange: () => {}, states: { on: 'True', off: 'False' }, changed: true, 'aria-describedby': 'p-autoClose-description' }))
    expect(on).toContain('type="checkbox"')
    expect(on).toContain('role="switch"')
    expect(on).toContain('checked=""')
    expect(on).toContain('data-changed="true"')
    expect(on).toContain('aria-describedby="p-autoClose-description"')
    expect(on).toContain('<span class="switch-state" aria-hidden="true">True</span>')
    const segments = html(createElement(Segmented, { id: 'p-recovery', labelledBy: 'p-recovery-label', segments: [{ value: 'FULL', label: 'Full' }, { value: 'BULK_LOGGED', label: 'Bulk-logged' }, { value: 'SIMPLE', label: 'Simple' }], value: 'SIMPLE', onChange: () => {} }))
    expect(segments).toContain('role="radiogroup" aria-labelledby="p-recovery-label"')
    expect(segments.match(/role="radio"/g)).toHaveLength(3)
    expect(segments.match(/tabindex="0"/g)).toHaveLength(1)
    expect(segments).toMatch(/aria-checked="true" tabindex="0"[^>]*>Simple</)
    // A value no segment has: none chosen, and the first segment is the tab stop.
    const unknown = html(createElement(Segmented, { id: 'x', labelledBy: 'x-label', segments: [{ value: 'A', label: 'A' }, { value: 'B', label: 'B' }], value: 'C', onChange: () => {} }))
    expect(unknown).not.toContain('aria-checked="true"')
    expect(unknown).toMatch(/aria-checked="false" tabindex="0"[^>]*>A</)
  })
  it('labels a field, describes its control with whether it changed, its description and note, and points an error at its message', () => {
    expect(fieldAria('f', { description: 'd', note: 'n', error: 'e' })).toEqual({ 'aria-describedby': 'f-description f-note', 'aria-invalid': true, 'aria-errormessage': 'f-error' })
    expect(fieldAria('f', { description: 'd', changed: true })).toEqual({ 'aria-describedby': 'f-changed f-description' })
    expect(fieldAria('f', {})).toEqual({})
    const field = html(createElement(PropertyField, { id: 'f', label: 'Auto Close', description: 'Shuts down cleanly.', note: 'Not on master.', error: 'Bad.', changed: true, children: createElement('input', { id: 'f' }) }))
    expect(field).toContain('<div class="property-field-label"><label id="f-label" for="f" title="Shuts down cleanly.">Auto Close</label>')
    // The description is the control's description, and shows whole in the hint strip rather than in the row.
    expect(field).toContain('<p class="property-field-description" id="f-description" hidden="">Shuts down cleanly.</p>')
    expect(field).toContain('id="f-note"')
    expect(field).toContain('id="f-error"')
    // The Changed mark sits beside the label, outside it, so it is never part of the control's name; it is part of its description.
    expect(field).toContain('<span class="property-field-changed" id="f-changed" aria-hidden="true">Changed</span>')
    const radios = html(createElement(PropertyField, { id: 'r', label: 'Recovery model', labelFor: false, children: createElement('div') }))
    expect(radios).not.toContain('for="r"')
  })
})

describe('property sheet hints and sections', () => {
  const autoClose = { id: 'a', label: 'Auto Close', description: 'Shuts down cleanly.' }, autoShrink = { id: 'b', label: 'Auto Shrink', description: 'Shrinks.' }
  const recovery = { id: 'c', label: 'Recovery model', description: 'Recovers.' }
  it('shows the description of the row the pointer entered or the control that took focus, whichever came last', () => {
    let hints = nextHints({}, 'focused', 'a', autoClose)
    expect(shownHint(hints)).toBe(autoClose)
    hints = nextHints(hints, 'hovered', 'b', autoShrink)
    expect(shownHint(hints)).toBe(autoShrink)
    // Tabbing on while the pointer rests on a row: the focused control's description shows, not the resting row's.
    hints = nextHints(hints, 'focused', 'c', recovery)
    expect(shownHint(hints)).toBe(recovery)
    // Leaving falls back to the other; entering the next row before leaving the last one, the late leave clears nothing.
    expect(shownHint(nextHints(hints, 'focused', 'c', undefined))).toBe(autoShrink)
    hints = nextHints(nextHints(hints, 'hovered', 'a', autoClose), 'hovered', 'b', undefined)
    expect(shownHint(hints)).toBe(autoClose)
    expect(shownHint(nextHints(nextHints(hints, 'hovered', 'a', undefined), 'focused', 'c', undefined))).toBeUndefined()
    expect(nextHints(hints, 'hovered', 'a', autoClose)).toBe(hints)
  })
  it('shows the whole description in the strip, hidden from screen readers, which have it as the control\'s description, and nothing without one', () => {
    expect(html(createElement(FieldHintStrip, { hint: autoClose }))).toBe('<div class="field-hint-dock" aria-hidden="true"><div class="field-hint" data-field="a"><span class="field-hint-label">Auto Close</span> Shuts down cleanly.</div></div>')
    // Empty, so :empty hides it: no blank well where no row has a description (General, Filegroups).
    expect(html(createElement(FieldHintStrip))).toBe('<div class="field-hint-dock" aria-hidden="true"><div class="field-hint"></div></div>')
  })
  it('shows what Varia does not change as read-only text that takes focus, named by its label and described, never as a live region', () => {
    const props = sectionProps()
    const facts = allDefs.filter(def => fieldControl(def) === 'fact' && props.model.options[def.key] !== undefined)
    expect(facts.length).toBeGreaterThan(3)
    expect(facts.some(def => def.description)).toBe(true)
    for (const def of facts) {
      const field = html(createElement(OptionField, { ...optionProps(props), def })), id = `properties-doc-${def.key}`
      expect(field, def.key).not.toMatch(/<output|role="status"|aria-live/)
      // A stop of its own, as SSMS's read-only rows can be selected: focus fills the hint strip, and a screen reader hears
      // the label, the value and the description rather than run-on text.
      const described = def.description ? ` aria-describedby="${id}-description"` : ''
      expect(field, def.key).toContain(`<span id="${id}" class="property-value" role="textbox" aria-readonly="true" tabindex="0" aria-labelledby="${id}-label"${described}>`)
      expect(field, def.key).toContain(`<label id="${id}-label"`)
      if (def.description) expect(field, def.key).toContain(`id="${id}-description"`)
    }
  })
  it('lists the database files in a page grid, as the results grid draws rows, not an HTML table', () => {
    const files = inWorkbench(createElement(FilesSection, sectionProps()))
    expect(files).not.toContain('<table')
    expect(files).toMatch(/<div class="properties-grid"><div class="rg-frame local-grid" data-local-grid="page" data-local-fit="" style="height:\d+px;flex:none">/)
    expect(files).toContain('aria-label="Database files"')
  })
  it('puts Files\' facts and its Owner field in groups of their own', () => {
    const files = inWorkbench(createElement(FilesSection, sectionProps()))
    expect([...files.matchAll(/<h3 class="properties-group-title"[^>]*>([^<]+)<\/h3>/g)].map(match => match[1])).toEqual(['Database', 'Ownership', 'Database files'])
    expect(files.indexOf('Ownership')).toBeLessThan(files.indexOf('for="properties-doc-owner"'))
    expect(files.indexOf('Use full-text indexing')).toBeLessThan(files.indexOf('Ownership'))
    expect(files).toContain('<dl class="fact-grid">')
  })
  it('renders General facts in FactGrid with space and memory RatioBars, and renders Files and Filegroups at natural height', () => {
    const props = sectionProps()
    const general = html(createElement(GeneralSection, { model: props.model }))
    expect(general).toContain('<dl class="fact-grid">')
    expect(general).toContain('aria-label="Copy Name"')
    expect(general).toContain('Database Space')
    expect(general).not.toContain('Memory-Optimized Objects')
    const withMemory = databaseModel({ general: { ...props.model.general, memoryAllocatedMb: 128, memoryUsedMb: 48 } })
    const memoryHtml = html(createElement(GeneralSection, { model: withMemory }))
    expect(memoryHtml).toContain('Memory-Optimized Objects')
    expect(databaseSpaceRatio({ sizeMb: 16, spaceAvailableMb: 5.25 })?.segments.map(s => [s.id, s.value])).toEqual([['used', 10.75], ['available', 5.25]])
    expect(databaseSpaceRatio({ sizeMb: 16, spaceAvailableMb: 20 })?.segments.map(s => [s.id, s.value])).toEqual([['used', 0], ['available', 16]])
    expect(databaseSpaceRatio({ sizeMb: 0, spaceAvailableMb: 0 })).toBeUndefined()
    expect(databaseSpaceRatio({ sizeMb: 16 })).toBeUndefined()
    expect(databaseMemoryRatio({ memoryAllocatedMb: 100, memoryUsedMb: 40 })?.segments.map(s => [s.id, s.value])).toEqual([['used', 40], ['unused', 60]])
    expect(databaseMemoryRatio({ memoryAllocatedMb: 0, memoryUsedMb: 0 })).toBeUndefined()
    // Files and Filegroups render at natural height (zero nested vertical scroll even above 12 rows).
    const manyFiles = Array.from({ length: 20 }, (_, i) => ({ ...props.model.files[0], name: `F${i}`, fileName: `F${i}.ndf`, isPrimary: i === 0 }))
    const manyGroups = Array.from({ length: 20 }, (_, i) => ({ ...props.model.filegroups[0], name: `FG${i}`, isDefault: i === 0 }))
    const bigModel = databaseModel({ files: manyFiles, filegroups: manyGroups })
    const filesHtml = inWorkbench(createElement(FilesSection, { ...props, model: bigModel }))
    expect(filesHtml).toContain(`style="height:${22 + 20 * 20 + 2}px;flex:none"`)
    const groupsHtml = inWorkbench(createElement(FilegroupsSection, { state: props.state, model: bigModel }))
    expect(groupsHtml).toContain(`style="height:${22 + 20 * 20 + 2}px;flex:none"`)
  })
})

describe('Database Properties document rules', () => {
  it('is changed while the draft differs from what was read, and not once it is back', () => {
    const model = databaseModel(), draft = initialDatabaseDraft(model)
    expect(databaseChanged(model, draft)).toBe(false)
    expect(databaseChanged(model, setOption(draft, 'autoClose', 'true'))).toBe(true)
    expect(databaseChanged(model, setOption(setOption(draft, 'autoClose', 'true'), 'autoClose', 'false'))).toBe(false)
    expect(databaseChanged(model, setOption(draft, 'maxDop', '4'))).toBe(true)
    expect(databaseChanged(model, { ...draft, owner: 'AppUser' })).toBe(true)
    // Apply says how many values it would change, options, scoped configurations and the owner alike.
    const edited = setOption(setOption({ ...draft, owner: 'AppUser' }, 'autoClose', 'true'), 'maxDop', '4')
    expect([databaseChangeCount(model, draft), databaseChangeCount(model, edited)]).toEqual([0, 3])
    expect([0, 3].map(count => applyVerb('databaseProperties.apply', {}, count).label)).toEqual(['Apply', 'Apply · 3'])
    expect(applyVerb('databaseProperties.apply', {}, 0).reserve, 'the first change moves no button beside it').toBe('Apply · 10')
  })
  it('marks Files for the owner and Options for every option', () => {
    expect([...problemSections(new Map([['owner', 'x'], ['autoClose', 'y'], ['maxDop', 'z']]))].sort()).toEqual(['files', 'options'])
    expect(problemSections(new Map()).size).toBe(0)
  })
  it('says the database\'s state in SMO\'s words, with a tone that only repeats them', () => {
    const pill = (general: Partial<ReturnType<typeof databaseModel>['general']>, options: Record<string, string> = {}) => databaseStatusPill(databaseModel({ general: { ...databaseModel().general, ...general } }, options))
    expect(pill({})).toEqual({ tone: 'success', label: 'Normal' })
    expect(pill({}, { readOnly: 'true' })).toEqual({ tone: 'warning', label: 'Normal, Read-Only' })
    expect(pill({}, { restrictAccess: 'SINGLE_USER' })).toEqual({ tone: 'warning', label: 'Normal, Single User' })
    expect(pill({ status: 'RESTORING', standby: true })).toEqual({ tone: 'running', label: 'Restoring, Standby' })
    expect(pill({ status: 'SUSPECT' })).toEqual({ tone: 'critical', label: 'Suspect' })
    expect(pill({ status: 'OFFLINE' })).toEqual({ tone: 'critical', label: 'Offline' })
  })
})

describe('property sheet styles', () => {
  it('shows a description whole in a strip of its own under the rows, never cut in the row and never over a field, and always shows notes and errors', () => {
    // The row has no description of its own to cut or to show: the strip under the sections shows it, wrapping.
    expect(rules.filter(rule => rule.selector.includes('.property-field-description')).map(rule => rule.selector)).toEqual(['.document-frame:not(:has(.property-field-description:not([role="tabpanel"][hidden] *))) > .field-hint-dock'])
    expect(valueOf('.property-field', 'grid-template-columns')).toBe('minmax(160px, 30%) minmax(0, 360px)')
    // The strip has a fixed place in the document's column, and its text is out of the flow, so showing it moves no row and
    // covers none; a page where no row has a description has no blank band, even with a tab that has some mounted behind it.
    expect([valueOf('.field-hint-dock', 'position'), valueOf('.field-hint-dock', 'flex'), valueOf('.field-hint-dock', 'pointer-events'), valueOf('.field-hint-dock', 'height')])
      .toEqual(['relative', 'none', 'none', 'calc(var(--field-hint-lines) * var(--varia-line-xs) + 2 * var(--varia-space-1) + 1px)'])
    // A narrower document wraps a description over more lines, and the place is as tall as they need.
    expect([[], ...[760, 520, 400].map(width => [`@container (max-width: ${width}px)`])].map(at => valueOf('.field-hint-dock', '--field-hint-lines', at))).toEqual(['2', '3', '4', '5'])
    expect(valueOf('.document-frame:not(:has(.property-field-description:not([role="tabpanel"][hidden] *))) > .field-hint-dock', 'display')).toBe('none')
    expect([valueOf('.field-hint', 'position'), valueOf('.field-hint', 'bottom'), valueOf('.field-hint', 'overflow-wrap'), valueOf('.field-hint:empty', 'display')]).toEqual(['absolute', '0', 'anywhere', 'none'])
    expect(valueOf('.field-hint', 'background')).toBe('var(--varia-editor-background)')
    expect(rules.filter(rule => rule.selector.startsWith('.field-hint')).flatMap(rule => rule.declarations).map(declaration => declaration.property)).not.toContain('white-space')
    expect(computed(['.property-field-note']).get('display')).toBe('flex')
    expect(computed(['.property-field-error']).get('color')).toBe('var(--varia-errorForeground)')
  })
  it('stops a field reached from the keyboard clear of the column\'s edges, so the strip never cuts its focus ring', () => {
    expect(valueOf('.document-sections', 'scroll-padding-block')).toBe('var(--varia-space-2)')
  })
  it('lines a document\'s fields up with the facts above them, in one label style under headings that stand out', () => {
    const field = ':where(.document-sections) .property-field', label = field + '-label'
    // The fact grid's columns, with the field's own cap on its width.
    expect(valueOf(field, 'grid-template-columns')?.split(' minmax(0')[0]).toBe(valueOf('.fact-grid', 'grid-template-columns')?.split(' minmax(0')[0])
    expect([valueOf(field, 'grid-template-columns'), valueOf(field, 'column-gap')]).toEqual(['minmax(156px, min(28%, 220px)) minmax(0, 360px)', '0'])
    for (const property of ['color', 'padding-right']) expect(valueOf(label, property), property).toBe(valueOf('.fact-grid-row > dt', property))
    expect(valueOf(label, 'font-size')).toBe(valueOf('.fact-grid', 'font-size'))
    expect(declared('.document-sections .properties-group-title', 'color')).toBe('var(--varia-foreground)')
    // Table Properties' headings are the same.
    expect(declared('.inspector-pane-flow .table-inspector-heading', 'color')).toBe('var(--varia-foreground)')
    for (const heading of ['.table-inspector-heading', '.properties-group-title']) expect(declared(heading, 'margin'), heading).toBe('var(--varia-space-3) 0 var(--varia-space-1)')
  })
  it('sets a plain value in the size of the controls beside it, not the body\'s', () => {
    expect([valueOf('.property-value', 'font-size'), valueOf('.property-value', 'line-height')]).toEqual(['var(--varia-size-md)', 'var(--varia-line-md)'])
    // Among the inputs of Extended properties it has their size.
    expect([valueOf('.properties-table .property-value', 'font-size'), valueOf('.properties-table .property-value', 'line-height')]).toEqual(['var(--varia-size-sm)', 'var(--varia-line-sm)'])
    expect(valueOf('.ssis-exec-advanced .checkbox-label, .ssis-exec-advanced .property-field-label', 'font-size')).toBe('var(--varia-size-sm)')
  })
  it('marks the chosen segment by fill, outline and weight, at once, hovered or not, and in the selection colors under forced colors', () => {
    const chosen = ['button', '.segmented-option', '[aria-checked="true"]']
    for (const state of [[], [':hover', ':not(:disabled)']]) {
      const style = computed([...chosen, ...state]), name = state.join('') || 'rest'
      expect([style.get('background-color'), style.get('color'), style.get('box-shadow'), style.get('font-weight'), style.get('transition')], name)
        .toEqual(['var(--varia-chip-activeBackground)', 'var(--varia-chip-activeForeground)', 'inset 0 0 0 1px var(--varia-chip-activeBorder)', '600', 'none'])
      const strong = computed([...chosen, ...state], true)
      expect([strong.get('forced-color-adjust'), strong.get('background-color'), strong.get('color')], name).toEqual(['none', 'Highlight', 'HighlightText'])
    }
  })
  it('moves the switch\'s thumb and fills its track when on, in the theme and under forced colors', () => {
    expect([valueOf('.switch::before', 'left'), valueOf('.switch:checked::before', 'left')]).toEqual(['2px', '14px'])
    expect([valueOf('.switch:checked', 'background'), valueOf('.switch:checked::before', 'background')]).toEqual(['var(--varia-button-background)', 'var(--varia-button-foreground)'])
    expect([valueOf('.switch:checked', 'background', forced), valueOf('.switch:checked::before', 'background', forced), valueOf('.switch', 'forced-color-adjust', forced)]).toEqual(['Highlight', 'HighlightText', 'none'])
    // State changes are instant, as selection is.
    expect(rules.filter(rule => /\.switch/.test(rule.selector)).flatMap(rule => rule.declarations).filter(declaration => declaration.property.startsWith('transition'))).toEqual([])
    // Its own colours keep the theme's focus ring, which can miss 3:1 on a forced-colors canvas: the ring takes the system's text colour.
    expect(declared('.switch:focus-visible', 'outline-color', forced)).toBe('CanvasText')
  })
  it('greys every disabled property control the same way, under forced colors in GrayText', () => {
    for (const selector of ['.property-input:disabled', '.property-browse:disabled', '.segmented-option:disabled', '.segmented-option[aria-disabled="true"]', '.switch:disabled', '.switch:disabled + .switch-state']) expect(declared(selector, 'opacity'), selector).toBe('.5')
    const chosen = computed(['button', '.segmented-option', '[aria-checked="true"]', ':disabled'], true)
    expect([chosen.get('background-color'), chosen.get('color'), chosen.get('outline-color')]).toEqual(['Canvas !important', 'GrayText !important', '3px solid GrayText !important'])
    expect(computed(['.switch', ':disabled'], true).get('border-color')).toBe('GrayText')
  })
  it('stacks each label over its control when the sections column is narrow, measured on that column', () => {
    expect(valueOf('.document-sections', 'container')).toBe('document-sections / inline-size')
    expect(valueOf('.property-field', 'grid-template-columns', ['@container document-sections (max-width: 540px)'])).toBe('minmax(0, 1fr)')
    expect(valueOf('.document-sections .fact-grid:not(.compact)', 'grid-template-columns', ['@container document-sections (max-width: 540px)'])).toBe('minmax(0, 1fr)')
    // No property rule follows the frame's width, which counts the section list too.
    expect(rules.filter(rule => rule.at.some(at => /^@container \(/.test(at)) && /\.propert/.test(rule.selector))).toEqual([])
  })
  it('sizes the editable tables (New Database\'s files and filegroups, Restore\'s files) to their text and wraps a long value rather than cutting it, keeping words whole that fit', () => {
    expect(declared('.properties-table > .object-dialog-grid', 'table-layout')).toBe('auto')
    // anywhere would let the auto layout size each column to one letter and split words that fit (Not Applicabl|e).
    for (const cell of ['.properties-table > .object-dialog-grid td', '.properties-table > .object-dialog-grid th']) {
      expect([declared(cell, 'white-space'), declared(cell, 'overflow-wrap'), declared(cell, 'text-overflow')], cell).toEqual(['normal', 'break-word', 'clip'])
    }
    expect(declared('.properties-table > .object-dialog-grid [data-wrap="never"]', 'white-space')).toBe('nowrap')
    // Only a path breaks anywhere: it takes the width the names and words leave.
    expect(declared('.properties-table > .object-dialog-grid [data-wrap="anywhere"]', 'overflow-wrap')).toBe('anywhere')
  })
  it('sizes its fields from the control token and checks the controls\' contrast on the document', () => {
    expect(densityUse.control).toContain('.property-input')
    const on = (foreground: string, background: readonly string[], minimum = 3) => contrastPairs.some(pair => pair.foreground === foreground && pair.background.join() === background.join() && pair.minimum >= minimum)
    expect(on('input.border', ['editor.background'], 1.5)).toBe(true)
    expect(on('button.background', ['editor.background'])).toBe(true)
    expect(on('button.foreground', ['editor.background', 'button.background'])).toBe(true)
    expect(on('descriptionForeground', ['input.background'])).toBe(true)
  })
})
