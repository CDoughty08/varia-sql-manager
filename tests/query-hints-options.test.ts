// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { createFakeShortcutsService } from '../src/renderer/src/core/ShortcutsService.fake'
import { ShortcutsProvider } from '../src/renderer/src/core/ShortcutsContext'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import OptionsDialog from '../src/renderer/src/settings/OptionsDialog'
import { SettingsService } from '../src/renderer/src/settings/SettingsService'
import { editOptions, followOptions, optionsWrite, startOptionsEdit } from '../src/renderer/src/settings/options-edit'
import { queryHintSample } from '../src/shared/query-hints/catalog'
import { defaultSettings, settingKeys, type SettingKey, type SettingsValues } from '../src/shared/settings/catalog'
import { activeHintIds, activeHintSettings, hintAppearanceKey, type ActiveHintKey } from '../src/shared/settings/query-hints'
import { guardedSettingsPatchSchema, SettingsConflictError, settingsPatchSchema, type SettingsExpected, type SettingsPatch, type SettingsState } from '../src/shared/settings/schema'
import { queryHintColors } from '../src/shared/theme/query-hints'
import { resolveBuiltin } from '../src/shared/theme/resolve'

const output = 'textEditor.queryHints.outputType.mode'
const engine = 'textEditor.queryHints.outputType.bigquery.mode'
const nulls = 'textEditor.queryHints.nullability.mode'
const ordinal = 'textEditor.queryHints.ordinal.mode'
const align = 'textEditor.queryHints.appearance.align'
const gap = 'textEditor.queryHints.appearance.maxGap'
const width = 'textEditor.queryHints.appearance.maxWidth'
const size = 'textEditor.sql.tabSize'

it('registers the working projection and inspection controls and no future settings', () => {
  expectTypeOf<Extract<SettingKey, `textEditor.queryHints.${string}`>>().toEqualTypeOf<ActiveHintKey>()
  expectTypeOf<SettingsValues[typeof output]>().toEqualTypeOf<'inherit' | 'off' | 'smart' | 'onDemand' | 'statement' | 'always'>()
  expectTypeOf<Extract<SettingKey, 'textEditor.queryHints.viewPlan.children'>>().toBeNever()
  expect(settingsPatchSchema.safeParse({ 'textEditor.queryHints.nullability.states': 'changed' }).success).toBe(true)
  expect(defaultSettings['textEditor.queryHints.nullability.states']).toBe('nullable')
  expect(activeHintIds).toEqual(['outputType', 'nullability', 'ordinal', 'insertTarget', 'setMapping', 'trace', 'lineage', 'starCount', 'starPreview', 'starAction', 'argument', 'relationship', 'partialKey', 'implicitConversion', 'narrowing',
    'cteColumns', 'cteReferences', 'cteSchema', 'tempColumns', 'tempReads', 'tempWrites', 'tempSchema',
    'objectKind', 'objectColumns', 'objectIndexes', 'objectPeek', 'describeSchema', 'scanBytes', 'scanCost', 'estimateDetails',
    'run', 'lastRun', 'duration', 'rowCount', 'viewResults', 'viewHistory', 'viewPlan', 'viewJob', 'ctePreview'])
  expect(settingKeys.filter(key => key.startsWith('textEditor.queryHints.'))).toEqual(activeHintSettings.definitions.map(def => def.key))
  for (const key of ['outputType.computed', 'outputType.aggregates', 'outputType.windows', 'nullability.origin',
    'setMapping.typeDetail', 'insertTarget.targetType', 'implicitConversion.writes', 'narrowing.encoding', 'narrowing.certain']) {
    expect(settingsPatchSchema.safeParse({ ['textEditor.queryHints.' + key]: true }).success).toBe(true)
  }
  const depth = 'textEditor.queryHints.outputType.depth'
  expectTypeOf<SettingsValues[typeof depth]>().toEqualTypeOf<number>()
  expect(activeHintSettings.definitions.find(def => def.key === depth)?.description).toContain('ARRAY<STRUCT<INT64>>')
  for (const value of [-1, 0, 1, 8, 9, 1.5]) {
    expect(settingsPatchSchema.safeParse({ [depth]: value }).success).toBe(Number.isInteger(value) && value >= 0 && value <= 8)
  }
  for (const key of ['viewPlan.children', 'objectIndexes.bigquery.mode']) {
    expect(settingsPatchSchema.safeParse({ ['textEditor.queryHints.' + key]: true }).success).toBe(false)
    expect(Object.hasOwn(defaultSettings, 'textEditor.queryHints.' + key)).toBe(false)
  }
  for (const id of ['lastRun', 'duration', 'rowCount', 'viewResults'] as const)
    expect(defaultSettings[`textEditor.queryHints.${id}.includeBatch`]).toBe(false)
  expect(defaultSettings['textEditor.queryHints.viewJob.children']).toBe(true)
  expect(defaultSettings['textEditor.queryHints.appearance.statementDensity']).toBe('compact')
  expect(defaultSettings['textEditor.queryHints.appearance.actionCap']).toBe(4)
  expect(defaultSettings['textEditor.queryHints.appearance.objectSite']).toBe('source')
  expect(defaultSettings[width]).toBe(400)
  expect(defaultSettings['textEditor.queryHints.nullability.origin']).toBe(true)
  expect(defaultSettings['textEditor.queryHints.narrowing.priority']).toBeGreaterThan(defaultSettings['textEditor.queryHints.outputType.priority'])
  for (const id of ['objectKind', 'objectColumns', 'objectIndexes', 'objectPeek'] as const) {
    expect(defaultSettings[`textEditor.queryHints.${id}.qualification`]).toBe('alias')
  }
  for (const id of ['insertTarget', 'setMapping', 'implicitConversion', 'narrowing', 'starAction', 'ctePreview',
    'scanBytes', 'scanCost', 'duration', 'viewResults', 'viewHistory', 'viewJob', 'viewPlan'] as const) {
    const key = `textEditor.queryHints.${id}.detail` as const
    expect(defaultSettings[key]).toBe('detailed')
    expect(settingsPatchSchema.safeParse({ [key]: 'brief' }).success).toBe(true)
  }
  for (const id of ['outputType', 'nullability', 'ordinal', 'rowCount'] as const)
    expect(defaultSettings[`textEditor.queryHints.${id}.detail`]).toBe('brief')
  expect(defaultSettings['textEditor.queryHints.enabled']).toBe(true)
  expect(defaultSettings['textEditor.queryHints.appearance.hideEditing']).toBe(true)
  expect(defaultSettings['textEditor.queryHints.defaultMode']).toBe('smart')
  expectTypeOf<SettingsValues[typeof align]>().toEqualTypeOf<'off' | 'projection' | 'statement' | 'editor'>()
  expect(defaultSettings[align]).toBe('statement')
  expect(settingsPatchSchema.safeParse({ [align]: true }).success).toBe(false)
  expect(defaultSettings['textEditor.queryHints.viewHistory.includeBatch']).toBe(false)
  expect(defaultSettings['textEditor.queryHints.viewPlan.kind']).toBe('both')
  expect(defaultSettings['textEditor.queryHints.viewPlan.bigquery.mode']).toBe('inherit')
  expect(defaultSettings['textEditor.queryHints.viewPlan.showJobId']).toBe(false)
  expect(queryHintSample('outputType', 'bigquery')).toBe('INT64')
  expect(queryHintSample('implicitConversion')).toBe('Implicit predicate · varchar(12) → int')
  expect(queryHintSample('narrowing')).toBe('Width risk · varchar(128) → varchar(64) · bytes')
  for (const [id, sample] of [['implicitConversion', 'Implicit expression · INT64 → NUMERIC'], ['narrowing', 'Width risk · STRING → STRING(3) · characters']] as const) {
    expect(queryHintSample(id, 'sqlserver')).toBe(queryHintSample(id))
    expect(queryHintSample(id, 'bigquery')).toBe(sample)
    expect(activeHintSettings.definitions.find(def => def.key === `textEditor.queryHints.${id}.bigquery.mode`)?.description)
      .toContain('The editor can show ' + sample + '.')
  }
  const trace = activeHintSettings.definitions.filter(def => def.key.startsWith('textEditor.queryHints.trace.'))
  expect(trace.find(def => def.key === 'textEditor.queryHints.trace.detail')?.description).toContain('Inspect Column Trace')
  for (const setting of trace) {
    expect(setting.description).toContain('trace Revenue back to Orders.Total')
    expect(setting.description).not.toContain('The editor can show')
  }
  expect(queryHintSample('starPreview')).toBe('Preview Columns')
  expect(queryHintSample('viewPlan', 'sqlserver')).toBe('View Actual Plan · Batch 1, iteration 1')
  expect(queryHintSample('viewPlan', 'bigquery')).toBe('Check BigQuery Plan')
  expect(activeHintSettings.definitions.find(def => def.key === 'textEditor.queryHints.viewPlan.showJobId')?.description)
    .toContain('Check BigQuery Plan · job_123')
})

it('guards all keys in a mixed save from first touch, including unfinished numbers, and skips session fallbacks', () => {
  const stored = { ...defaultSettings, [align]: 'off' as const }
  const session = { ...stored, [output]: 'off' as const, [size]: 8 }
  const start = startOptionsEdit(session, stored)
  expect(start.draft[output]).toBe('inherit')
  expect(start.draft[size]).toBe(8)
  const first = editOptions(start, draft => ({ ...draft, [gap]: '', [align]: 'statement', [size]: 3 }))
  const saved = { ...stored, [gap]: 21, [size]: 6, [width]: 180 }
  const second = followOptions(first, saved, saved)
  expect(second.draft[width]).toBe(180)
  expect(second.draft[gap]).toBe('')
  const done = editOptions(second, draft => ({ ...draft, [gap]: 16 }))
  const write = optionsWrite(done, done.draft as SettingsValues)
  expect(write).toEqual({
    patch: { [align]: null, [gap]: 16, [size]: 3 },
    expected: { [align]: 'off', [gap]: 20, [size]: defaultSettings[size] }
  })
  expect(guardedSettingsPatchSchema.safeParse(write).success).toBe(true)
})

describe('Query Hints in Tools › Options', () => {
  let host: HTMLElement, root: Root
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => { act(() => root.unmount()); host.remove() })

  const field = (key: string) => host.querySelector<HTMLInputElement>(`[data-setting="${key}"]`)
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === label)!
  const click = async (target: HTMLElement) => { await act(async () => target.click()) }
  /** As a pointer or the keyboard does it, the button having the focus; answers what has it afterwards. */
  const press = async (target: HTMLElement) => { await act(async () => target.focus()); await click(target); return document.activeElement }
  const page = (id: string) => click(host.querySelector<HTMLElement>(`[data-page="textEditor.queryHints.${id}"]`)!)
  const enter = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const select = input.tagName === 'SELECT'
      Object.getOwnPropertyDescriptor(select ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }))
    })
  }
  const search = (value: string) => enter(host.querySelector<HTMLInputElement>('[data-options-search]')!, value)
  const picker = () => host.querySelector<HTMLInputElement>('[aria-label="Hint to Customize"]')!
  const sample = (type: 'dark' | 'light') => host.querySelector<HTMLElement>(`[data-hint-preview="${type}"]`)!
  const style = hintAppearanceKey('outputType', 'style')
  const font = hintAppearanceKey('outputType', 'fontSize')
  const opacity = hintAppearanceKey('outputType', 'opacity')
  const dark = hintAppearanceKey('outputType', 'darkColor')
  const light = hintAppearanceKey('outputType', 'lightColor')
  const resultsLight = hintAppearanceKey('viewResults', 'lightColor')
  async function mount(name: string, initial: Partial<SettingsValues> = {}, setting?: SettingKey) {
    let values = { ...defaultSettings, ...initial }, revision = 1, notify: (state: SettingsState) => void
    const update = vi.fn(async (patch: SettingsPatch, expected?: SettingsExpected) => {
      const conflicts = (Object.keys(patch) as SettingKey[]).filter(key => expected && expected[key] !== values[key])
      if (conflicts.length) return new SettingsConflictError(conflicts).response
      for (const key of Object.keys(patch) as SettingKey[]) values = { ...values, [key]: patch[key] ?? defaultSettings[key] }
      return { ok: true as const, value: { revision: ++revision, values } }
    })
    const settings = new SettingsService({
      getSettings: async () => ({ ok: true, value: { revision, values } }),
      onSettingsChanged: listener => { notify = listener; return () => {} },
      updateSettings: update
    })
    await settings.load()
    const id = 'textEditor.queryHints.' + name
    settings.openDialog(id, setting)
    const workbench = { settings, platform: 'win32', keybindings: { capture: () => () => {} }, documents: { focusActive: vi.fn() } } as unknown as Workbench
    await act(async () => root.render(createElement(WorkbenchProvider, {
      workbench, children: createElement(ShortcutsProvider, {
        shortcuts: createFakeShortcutsService(), children: createElement(OptionsDialog, { page: id, setting })
      })
    })))
    const push = async (change: Partial<SettingsValues>) => {
      values = { ...values, ...change }
      await act(async () => notify({ revision: ++revision, values }))
    }
    return { settings, update, push }
  }

  it('names a row under its hint only by what differs, and narrows a long page to one hint', async () => {
    await mount('inline')
    const filter = () => host.querySelector<HTMLInputElement>('#options-hint-filter')
    const headings = () => [...host.querySelectorAll('.options-group .options-category')].map(item => item.textContent)
    const label = () => host.querySelector('label[for="setting-' + output.replaceAll('.', '-') + '"]')!
    const all = headings()
    expect(all.length).toBeGreaterThan(5)
    expect(all).toContain('Output type')
    expect(label().closest('.options-group')?.getAttribute('aria-label')).toBe('Output type')
    // The hidden part keeps the whole name for screen readers.
    expect(label().textContent).toBe('Output Type · Visibility')
    expect(label().querySelector('.visually-hidden')?.textContent).toBe('Output Type · ')
    await enter(filter()!, 'Nullability')
    expect(headings()).toEqual(['Nullability'])
    expect(host.querySelector('.options-description strong')?.textContent).toBe('Nullability · Visibility')
    await enter(filter()!, 'all')
    expect(headings()).toEqual(all)
    // Another page starts with all its hints, and search results name the hint in full.
    await enter(filter()!, 'Nullability')
    await page('statement')
    expect(filter()!.value).toBe('all')
    expect(headings().length).toBeGreaterThan(5)
    await search('Output Type')
    expect(label().querySelector('.visually-hidden')).toBeNull()
    expect(label().textContent).toBe('Output Type · Visibility')
    await search('')
    await page('trace')
    expect(filter()).toBeNull()
  })

  it.each([['sqlserver', 'SQL Server'], ['bigquery', 'BigQuery']])('shortens %s override rows only under their heading', async (provider, title) => {
    await mount(provider)
    const key = 'textEditor.queryHints.outputType.' + provider + '.mode'
    const row = () => field(key)!.closest('.options-form-row')!
    const label = () => row().querySelector('.options-label')!
    const summary = () => row().querySelector('.options-hint-effective')!.textContent
    expect(label().textContent).toBe('Output Type · Visibility')
    expect(label().querySelector('.visually-hidden')?.textContent).toBe(' · Visibility')
    await enter(field(key)!, 'off')
    expect(summary()).toBe('Off (provider override)')
    const modified = () => host.querySelector<HTMLButtonElement>('.options-modified-pill')!
    await click(modified())
    const checkFull = () => {
      expect(label().querySelector('.visually-hidden')).toBeNull()
      expect(label().textContent).toBe('Output Type · Visibility')
      expect(summary()).toBe(title + ' · Off (provider override)')
    }
    checkFull()
    await click(modified())
    await search(key)
    checkFull()
  })

  it('previews effective overrides, excludes customizations, stages and undoes a preset and saves once', async () => {
    const { update } = await mount('general', { [engine]: 'always', [ordinal]: 'off' })
    const preview = () => host.querySelector('[aria-label="Preset preview"]')
    const target = host.querySelector('[aria-label="Visibility presets"] option[value=""]')
    expect(target?.textContent).toBe('Per-hint settings')
    const trace = [...preview()!.querySelectorAll('tr')].find(row => row.textContent?.includes('Trace Column References'))
    expect(trace?.textContent).toContain('On demand (per-hint setting)')
    expect(preview()?.textContent).toContain('Always (provider override)')
    expect(preview()?.textContent).not.toContain('Ordinal Column References')
    await click(button('Use Preset'))
    expect(document.activeElement).toBe(button('Undo Preset'))
    const modes = activeHintIds.map(id => `textEditor.queryHints.${id}.mode` as const).filter(key => defaultSettings[key] !== 'onDemand')
    expect(button(`Modified ${modes.length - 1}`)).toBeDefined()
    await click(button('Undo Preset'))
    expect(document.activeElement).toBe(button('Use Preset'))
    expect(button('Modified 0')).toBeDefined()
    expect(update).not.toHaveBeenCalled()
    await click(host.querySelector<HTMLInputElement>('#hint-customized')!)
    await click(button('Use Preset'))
    await click(button('Apply'))
    expect(update).toHaveBeenCalledExactlyOnceWith(Object.fromEntries(modes.map(key => [key, 'onDemand'])),
      Object.fromEntries(modes.map(key => [key, key === ordinal ? 'off' : defaultSettings[key]])))
    expect(button('Undo Preset').disabled).toBe(true)
    expect(button('Modified 0')).toBeDefined()
  })

  it('saves statement settings independently and gates SQL Server index counts by provider', async () => {
    const { update } = await mount('statement')
    const read = 'textEditor.queryHints.tempReads.countBy', list = 'textEditor.queryHints.cteReferences.list'
    const peek = 'textEditor.queryHints.objectPeek.mode'
    await enter(field(read)!, 'reference')
    expect(field('textEditor.queryHints.tempWrites.countBy')?.value).toBe('statement')
    await click(field(list)!)
    await enter(field(peek)!, 'always')
    expect(field(peek)?.getAttribute('aria-description')).toContain('Always (statement setting)')
    await page('bigquery')
    expect(field('textEditor.queryHints.objectIndexes.bigquery.mode')).toBeNull()
    await page('sqlserver')
    expect(field('textEditor.queryHints.objectIndexes.sqlserver.mode')?.value).toBe('inherit')
    await click(button('Apply'))
    expect(update).toHaveBeenCalledExactlyOnceWith({ [read]: 'reference', [list]: false, [peek]: 'always' },
      { [read]: 'statement', [list]: true, [peek]: 'inherit' })
  })

  it('focuses an individual option, resets that hint and its overrides, then resets just one provider', async () => {
    const { update } = await mount('inline', { [output]: 'always', [engine]: 'off', [nulls]: 'smart', [ordinal]: 'off' }, output)
    expect(document.activeElement).toBe(field(output))
    expect(host.textContent).toContain('BigQuery · Off (provider override)')
    await click(button('Reset Hint for Output Type including provider overrides'))
    await click(button('Apply'))
    expect(update).toHaveBeenCalledExactlyOnceWith({ [output]: null, [engine]: null }, { [output]: 'always', [engine]: 'off' })
    await page('bigquery')
    expect(field(engine)?.getAttribute('aria-description')).toContain('The editor can show INT64.')
    await enter(field(engine)!, 'off')
    await click(button('Reset Page'))
    expect(button('Apply').disabled).toBe(true)
    expect(field(engine)?.value).toBe('inherit')
  })

  it('stages one provider independently and discards changes on Cancel', async () => {
    const { settings, update } = await mount('general', { [engine]: 'off' })
    const [preset, target] = host.querySelectorAll<HTMLInputElement>('[aria-label="Visibility presets"] select')
    await enter(preset, 'exploreSchema')
    await enter(target, 'bigquery')
    await click(button('Use Preset'))
    await page('bigquery')
    expect(field(engine)?.value).toBe('off')
    expect(field(engine)?.getAttribute('aria-description')).toContain('Inherit follows each hint setting')
    expect(field('textEditor.queryHints.nullability.bigquery.mode')?.value).toBe('statement')
    expect(field('textEditor.queryHints.ordinal.bigquery.mode')?.value).toBe('onDemand')
    await page('sqlserver')
    expect(field('textEditor.queryHints.nullability.sqlserver.mode')?.value).toBe('inherit')
    expect(field('textEditor.queryHints.trace.sqlserver.mode')?.getAttribute('aria-description')).toContain('Inherit follows each hint setting')
    await page('inline')
    expect(field(nulls)?.value).toBe('inherit')
    await enter(field('textEditor.queryHints.nullability.states')!, 'both')
    expect(field('textEditor.queryHints.nullability.states')?.value).toBe('both')
    await click(button('Cancel'))
    await click(button('Discard Changes'))
    expect(settings.dialog.getSnapshot().open).toBe(false)
    expect(update).not.toHaveBeenCalled()
  })

  it('shares alignment and its gap across General and Appearance, with one saved change per setting', async () => {
    const { update } = await mount('general', { [align]: 'off' })
    expect(field(align)?.value).toBe('off')
    expect(field(gap)).toBeNull()
    await enter(field(align)!, 'editor')
    await enter(field(gap)!, '12')
    await page('appearance')
    expect(field(align)?.value).toBe('editor')
    expect(field(gap)?.value).toBe('12')
    await enter(field(align)!, 'projection')
    await page('general')
    expect(field(align)?.value).toBe('projection')
    await click(button('Reset Page'))
    expect(field(align)?.value).toBe('statement')
    expect(field(gap)?.value).toBe('20')
    await enter(field(gap)!, '15')
    await click(button('Modified 2'))
    for (const key of [align, gap]) expect(host.querySelectorAll(`[data-setting="${key}"]`)).toHaveLength(1)
    await click(button('Apply'))
    expect(update).toHaveBeenCalledExactlyOnceWith({ [align]: null, [gap]: 15 }, { [align]: 'off', [gap]: 20 })
  })

  it('uses the same dependent rows in Search, Modified and Appearance and never blocks Apply on a hidden number', async () => {
    const { update } = await mount('appearance', { [align]: 'off' })
    expect([...field(align)!.querySelectorAll('option')].map(option => [option.value, option.textContent])).toEqual([
      ['off', 'Off'], ['projection', 'Projection group'], ['statement', 'Statement'], ['editor', 'Editor']
    ])
    expect(field(gap)).toBeNull()
    await search('Maximum alignment gap')
    expect(field(gap)).toBeNull()
    await search('')
    await enter(field(align)!, 'editor')
    await enter(field(gap)!, '12')
    await click(button('Modified 2'))
    expect(field(gap)?.value).toBe('12')
    await enter(field(gap)!, '')
    await enter(field(align)!, 'off')
    expect(field(gap)).toBeNull()
    expect(button('Modified 1')).toBeDefined()
    expect(host.textContent).toContain('Maximum Alignment Gap · 12 (pending while hidden)')
    await click(button('Apply'))
    expect(update).toHaveBeenCalledExactlyOnceWith({ [gap]: 12 }, { [gap]: 20 })
  })

  it('mounts one label at a time, previewing all five styles and shared size and opacity in both themes', async () => {
    const { update } = await mount('appearance')
    const labels = new Set<string>(activeHintIds)
    labels.delete('trace')
    expect(new Set([...picker().querySelectorAll('option')].map(option => option.value))).toEqual(labels)
    expect(host.querySelectorAll('[aria-label="Customize a hint"] [data-setting]')).toHaveLength(5)
    expect(field(resultsLight)).toBeNull()
    expect(field(dark)?.placeholder).toBe(queryHintColors.outputType.dark)
    expect(field(light)?.placeholder).toBe(queryHintColors.outputType.light)
    expect(sample('dark').style.fontSize).toBe('12px')
    expect(sample('light').dataset.style).toBe('softFill')
    await enter(field('textEditor.queryHints.appearance.style')!, 'middleDot')
    await enter(field('textEditor.queryHints.appearance.fontSize')!, '17')
    expect(field(font)?.textContent).toContain('Inherit (17 px)')
    expect(sample('light').textContent).toBe('· tinyint')
    const before = sample('dark').style.color
    await enter(field(font)!, '32')
    await enter(field(opacity)!, '70')
    expect(sample('dark').style.color).not.toBe(before)
    for (const [value, label] of Object.entries({ brackets: '[tinyint]', plain: 'tinyint', angleMarks: '⟨tinyint⟩', middleDot: '· tinyint', softFill: 'tinyint' })) {
      await enter(field(style)!, value)
      for (const scheme of ['dark', 'light'] as const) {
        expect(sample(scheme).dataset.style).toBe(value)
        expect(sample(scheme).textContent).toBe(label)
        expect(sample(scheme).style.fontSize).toBe('32px')
        expect(Boolean(sample(scheme).style.backgroundColor)).toBe(value === 'softFill')
      }
    }
    await enter(picker(), 'viewResults')
    expect(field(style)).toBeNull()
    expect(sample('dark').textContent).toBe('· View Retained Results')
    expect(sample('light').style.fontSize).toBe('17px')
    await enter(picker(), 'outputType')
    expect(field(opacity)?.value).toBe('70')
    expect(button('Reset Appearance for Output Type').disabled).toBe(false)
    expect(update).not.toHaveBeenCalled()
  })

  it('previews named actions and metadata with the same wording as the editor', async () => {
    await mount('appearance')
    for (const [id, label] of Object.entries({
      describeSchema: 'Describe Schema…', ctePreview: 'Preview CTE sales · up to 100 rows', cteSchema: 'sales · View Schema',
      tempSchema: '#stage · View Schema', tempWrites: '#stage · 1 write statement', objectKind: 'Orders AS o · table',
      objectPeek: 'Peek Orders AS o', scanBytes: 'Estimated 5.00 GiB scanned'
    })) {
      await enter(picker(), id)
      expect(sample('dark').textContent).toBe(label)
      expect(sample('light').textContent).toBe(label)
    }
    expect(queryHintSample('tempSchema', 'bigquery')).toBe('stage · View Schema')
    expect(queryHintSample('relationship', 'bigquery')).toBe('Unenforced FK · FK_Sales · o → c')
    expect(queryHintSample('partialKey', 'bigquery')).toBe('Unenforced FK also uses TenantId')
  })

  it('preserves unfinished colors and the original guard across hint switches, validation and external updates', async () => {
    const { update, push } = await mount('appearance', { [dark]: '#aabbcc' })
    const ink = sample('dark').style.color
    await enter(field(dark)!, '#12')
    expect(field(dark)?.getAttribute('aria-invalid')).toBe('true')
    expect(sample('dark').style.color).toBe(ink)
    await enter(picker(), 'viewResults')
    await enter(field(resultsLight)!, '#123456')
    await push({ [dark]: '#8899aa' })
    await page('general')
    await click(button('Apply'))
    expect(update).not.toHaveBeenCalled()
    expect(picker().value).toBe('outputType')
    expect(document.activeElement).toBe(field(dark))
    expect(field(dark)?.value).toBe('#12')
    expect(document.getElementById(field(dark)!.getAttribute('aria-errormessage')!)?.textContent).toContain('six-digit')
    await enter(field(dark)!, '#123456')
    await click(button('Apply'))
    expect(update).toHaveBeenCalledExactlyOnceWith({ [dark]: '#123456', [resultsLight]: '#123456' }, { [dark]: '#aabbcc', [resultsLight]: '' })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Output Type · Dark Theme Color')
    expect(await press(button('Keep my changes'))).toBe(button('OK'))
    await click(button('Apply'))
    expect(update).toHaveBeenLastCalledWith({ [dark]: '#123456', [resultsLight]: '#123456' }, { [dark]: '#8899aa', [resultsLight]: '' })
  })

  it('warns on low contrast without blocking save, supports keyboard swatches and resets only the chosen appearance', async () => {
    const { update, settings } = await mount('appearance', { [output]: 'off', [font]: '22', [resultsLight]: '#334455' })
    const swatch = host.querySelector<HTMLInputElement>('[aria-label="Pick Dark Theme Color"]')!
    await act(async () => { swatch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(settings.dialog.getSnapshot().open).toBe(true)
    const background = resolveBuiltin('dark').colors['editor.background']
    await enter(swatch, background)
    expect(field(dark)?.value).toBe(background)
    expect(host.querySelector('[aria-label="Dark preview"]')?.textContent).toContain('Low contrast 1.00:1')
    expect(field(light)?.value).toBe('')
    await click(button('Apply'))
    expect(update).toHaveBeenCalledExactlyOnceWith({ [dark]: background }, { [dark]: '' })
    expect(await press(button('Reset Dark Theme Color'))).toBe(field(dark))
    expect(swatch.value).toBe(queryHintColors.outputType.dark.toLowerCase())
    expect(field(font)?.value).toBe('22')
    expect(await press(button('Reset Appearance for Output Type'))).toBe(picker())
    expect(field(font)?.value).toBe('inherit')
    await click(button('Apply'))
    expect(update).toHaveBeenLastCalledWith({ [dark]: null, [font]: null }, { [dark]: background, [font]: '22' })
    await click(button('Reset Page'))
    await click(button('Apply'))
    expect(update).toHaveBeenLastCalledWith({ [resultsLight]: null }, { [resultsLight]: '#334455' })
    expect(settings.get(output)).toBe('off')
  })

  it('finds the shared style, individual hint styles and alignment by their visible choices', async () => {
    await mount('appearance')
    for (const query of ['brackets', 'soft fill', 'middle dot', 'angle marks', 'plain text']) {
      await search(query)
      expect(field('textEditor.queryHints.appearance.style')).toBeTruthy()
      expect(host.querySelectorAll('[data-setting$=".appearance.style"]')).toHaveLength(2)
    }
    await search('projection group')
    expect(field('textEditor.queryHints.appearance.align')).toBeTruthy()
  })

  it('targets the right hint through links, exact search and Modified, even when the dialog is already open', async () => {
    const { settings, update } = await mount('appearance', {}, resultsLight)
    expect(picker().value).toBe('viewResults')
    expect(document.activeElement).toBe(field(resultsLight))
    await act(async () => { settings.openDialog('textEditor.queryHints.appearance', font) })
    expect(document.activeElement).toBe(field(font))
    await search('Dark theme color')
    const matches = host.querySelector<HTMLInputElement>('.options-search-group .options-hint-selector select')!
    expect(matches.value).toBe('outputType')
    expect(host.querySelectorAll('[data-setting$=".appearance.darkColor"]')).toHaveLength(1)
    await enter(matches, 'nullability')
    expect(field(hintAppearanceKey('nullability', 'darkColor'))).not.toBeNull()
    expect(field(dark)).toBeNull()
    await search(resultsLight)
    expect(host.querySelectorAll('[data-setting]')).toHaveLength(1)
    await enter(field(resultsLight)!, '#abc123')
    await click(host.querySelector<HTMLElement>('.options-search-crumb')!)
    expect(picker().value).toBe('viewResults')
    expect(field(resultsLight)?.value).toBe('#abc123')
    await search('')
    await click(button('Modified 1'))
    await click(button('Revert View Results · Light Theme Color'))
    expect(button('Apply').disabled).toBe(true)
    expect(update).not.toHaveBeenCalled()
  })

  it('lets Modified revert a page reset on a hidden field without exposing an inapplicable control', async () => {
    const length = 'textEditor.queryHints.ordinal.maxLength'
    const { update } = await mount('inline', { [length]: 32 })
    expect(field('textEditor.queryHints.ordinal.expression')?.value).toBe('alias')
    expect(field(length)).toBeNull()
    await click(button('Reset Page'))
    await click(button('Modified 1'))
    expect(field(length)).toBeNull()
    expect(host.textContent).toContain('Ordinal Column References · Maximum Expression Length · 48 (pending while hidden)')
    expect(await press(button('Revert Ordinal Column References · Maximum Expression Length'))).toBe(button('Modified 0'))
    expect(button('Apply').disabled).toBe(true)
    expect(update).not.toHaveBeenCalled()
  })

  it('keeps the saved typing pause while the faster refresh option hides it in General and Search', async () => {
    const wait = 'textEditor.queryHints.appearance.hideEditing', pause = 'textEditor.queryHints.typingPause'
    const { update } = await mount('appearance', { [pause]: 750 })
    await click(field(wait)!)
    await page('general')
    expect(field(pause)).toBeNull()
    await search('typing pause')
    expect(field(pause)).toBeNull()
    expect(field(wait)).not.toBeNull()
    await click(button('Apply'))
    expect(update).toHaveBeenCalledExactlyOnceWith({ [wait]: false }, { [wait]: true })
    await click(field(wait)!)
    await search('')
    await page('general')
    expect(field(pause)?.value).toBe('750')
  })

  it('protects the draft through a pending keyboard save and restores editing and focus on failure', async () => {
    const { settings, update } = await mount('general')
    let fail!: () => void
    update.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('Could not save preferences')) }))
    const pause = field('textEditor.queryHints.typingPause')!
    const form = pause.closest('form')!
    const press = async (target: HTMLElement, key: string) => {
      await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
    }
    await act(async () => pause.focus())
    await enter(pause, '300')
    await press(pause, 'Enter')
    expect(document.activeElement).toBe(form)
    expect(pause.closest('[inert]')).not.toBeNull()
    expect(button('Use Preset').closest('[inert]')).not.toBeNull()
    expect(button('Reset Page').disabled).toBe(true)
    await press(form, 'Enter')
    await press(form, 'Escape')
    expect(update).toHaveBeenCalledOnce()
    expect(settings.dialog.getSnapshot().open).toBe(true)
    await act(async () => fail())
    expect(pause.closest('[inert]')).toBeNull()
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Could not save preferences')
    expect(document.activeElement).toBe(pause)
    expect(pause.value).toBe('300')
    await enter(pause, '350')
    await click(button('Apply'))
    expect(update).toHaveBeenCalledTimes(2)
    expect(button('Modified 0')).toBeDefined()
    expect(button('Reset Page').disabled).toBe(false)
  })

  it('retains an ordinary conflict through reverting the last hint until the user explicitly resolves it', async () => {
    const { update, push } = await mount('inline')
    await enter(field(output)!, 'always')
    await search('Tab Size')
    await enter(field(size)!, '3')
    await search('')
    await push({ [size]: 8 })
    await click(button('Apply'))
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Tab Size')
    await enter(field(output)!, 'inherit')
    await click(button('Apply'))
    expect(update).toHaveBeenLastCalledWith({ [size]: 3 }, { [size]: defaultSettings[size] })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Tab Size')
    await click(button('Keep my changes'))
    await click(button('Apply'))
    expect(update).toHaveBeenLastCalledWith({ [size]: 3 }, { [size]: 8 })
    await search('Tab Size')
    await enter(field(size)!, '5')
    await click(button('Apply'))
    expect(update).toHaveBeenLastCalledWith({ [size]: 5 })
  })

  it('retires resolved conflicts before accepting saved values for the remaining fields', async () => {
    const { update, push } = await mount('inline')
    await enter(field(output)!, 'always')
    await enter(field(ordinal)!, 'off')
    await push({ [output]: 'statement', [ordinal]: 'onDemand' })
    await click(button('Apply'))
    const alert = () => host.querySelector('[role="alert"]')
    expect(alert()?.textContent).toContain('Output Type · Visibility')
    await enter(field(output)!, 'statement')
    expect(alert()?.textContent).not.toContain('Output Type · Visibility')
    expect(alert()?.textContent).toContain('Ordinal Column References · Visibility')
    await enter(field(output)!, 'smart')
    expect(await press(button('Use saved values'))).toBe(button('OK'))
    expect(field(output)?.value).toBe('smart')
    expect(field(ordinal)?.value).toBe('onDemand')
    await click(button('Apply'))
    expect(update).toHaveBeenLastCalledWith({ [output]: 'smart' }, { [output]: 'statement' })
  })

  it.each([true, false])('keeps unrelated edits when choosing whether to retain a conflicting draft (%s)', async keep => {
    const { update, push } = await mount('inline')
    await enter(field(output)!, 'always')
    await enter(field(ordinal)!, 'off')
    await push({ [output]: 'statement', [nulls]: 'smart' })
    expect(field(nulls)?.value).toBe('smart')
    await click(button('Apply'))
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Output Type · Visibility')
    expect(field(output)?.value).toBe('always')
    expect(update).toHaveBeenCalledExactlyOnceWith({ [output]: 'always', [ordinal]: 'off' }, { [output]: 'inherit', [ordinal]: 'inherit' })
    await click(button(keep ? 'Keep my changes' : 'Use saved values'))
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(field(output)?.value).toBe(keep ? 'always' : 'statement')
    await click(button('OK'))
    expect(update).toHaveBeenLastCalledWith(keep ? { [output]: 'always', [ordinal]: 'off' } : { [ordinal]: 'off' },
      keep ? { [output]: 'statement', [ordinal]: 'inherit' } : { [ordinal]: 'inherit' })
  })
})
