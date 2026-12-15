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
import { defaultSettings, settingKeys, type SettingKey, type SettingsValues } from '../src/shared/settings/catalog'
import { activeHintIds, activeHintSettings, type ActiveHintKey } from '../src/shared/settings/query-hints'
import { guardedSettingsPatchSchema, SettingsConflictError, settingsPatchSchema, type SettingsExpected, type SettingsPatch, type SettingsState } from '../src/shared/settings/schema'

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
  expectTypeOf<Extract<SettingKey, 'textEditor.queryHints.outputType.depth' | 'textEditor.queryHints.run.mode'>>().toBeNever()
  expect(activeHintIds).toEqual(['outputType', 'nullability', 'ordinal', 'insertTarget', 'setMapping', 'trace', 'lineage',
    'cteColumns', 'cteReferences', 'cteSchema', 'tempColumns', 'tempReads', 'tempWrites', 'tempSchema',
    'objectKind', 'objectColumns', 'objectIndexes', 'objectPeek'])
  expect(settingKeys.filter(key => key.startsWith('textEditor.queryHints.'))).toEqual(activeHintSettings.definitions.map(def => def.key))
  for (const key of ['outputType.computed', 'outputType.depth', 'outputType.aggregates', 'outputType.windows', 'nullability.origin', 'ctePreview.mode', 'objectIndexes.bigquery.mode', 'run.mode']) {
    expect(settingsPatchSchema.safeParse({ ['textEditor.queryHints.' + key]: true }).success).toBe(false)
    expect(Object.hasOwn(defaultSettings, 'textEditor.queryHints.' + key)).toBe(false)
  }
  expect(defaultSettings['textEditor.queryHints.appearance.statementDensity']).toBe('compact')
  expect(defaultSettings['textEditor.queryHints.appearance.actionCap']).toBe(4)
  expect(defaultSettings['textEditor.queryHints.appearance.objectSite']).toBe('statement')
  expect(defaultSettings['textEditor.queryHints.enabled']).toBe(true)
  expect(defaultSettings['textEditor.queryHints.defaultMode']).toBe('smart')
})

it('guards all keys in a mixed save from first touch, including unfinished numbers, and skips session fallbacks', () => {
  const session = { ...defaultSettings, [output]: 'off' as const, [size]: 8 }
  const start = startOptionsEdit(session, defaultSettings)
  expect(start.draft[output]).toBe('inherit')
  expect(start.draft[size]).toBe(8)
  const first = editOptions(start, draft => ({ ...draft, [gap]: '', [align]: true, [size]: 3 }))
  const saved = { ...defaultSettings, [gap]: 21, [size]: 6, [width]: 180 }
  const second = followOptions(first, saved, saved)
  expect(second.draft[width]).toBe(180)
  expect(second.draft[gap]).toBe('')
  const done = editOptions(second, draft => ({ ...draft, [gap]: 16 }))
  const write = optionsWrite(done, done.draft as SettingsValues)
  expect(write).toEqual({
    patch: { [align]: true, [gap]: 16, [size]: 3 },
    expected: { [align]: false, [gap]: 20, [size]: defaultSettings[size] }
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
  const page = (id: string) => click(host.querySelector<HTMLElement>(`[data-page="textEditor.queryHints.${id}"]`)!)
  const enter = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      const select = input.tagName === 'SELECT'
      Object.getOwnPropertyDescriptor(select ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }))
    })
  }
  const search = (value: string) => enter(host.querySelector<HTMLInputElement>('[data-options-search]')!, value)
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

  it('previews effective overrides, excludes customizations, stages and undoes a preset and saves once', async () => {
    const { update } = await mount('general', { [engine]: 'always', [ordinal]: 'off' })
    const preview = () => host.querySelector('[aria-label="Preset preview"]')
    expect(preview()?.textContent).toContain('Always (provider override)')
    expect(preview()?.textContent).not.toContain('Ordinal column references')
    await click(button('Use preset'))
    expect(button(`Modified (${activeHintIds.length - 1})`)).toBeDefined()
    await click(button('Undo preset'))
    expect(button('Modified (0)')).toBeDefined()
    expect(update).not.toHaveBeenCalled()
    await click(host.querySelector<HTMLInputElement>('#hint-customized')!)
    await click(button('Use preset'))
    await click(button('Apply'))
    const modes = activeHintIds.map(id => `textEditor.queryHints.${id}.mode` as const)
    expect(update).toHaveBeenCalledExactlyOnceWith(Object.fromEntries(modes.map(key => [key, 'onDemand'])),
      Object.fromEntries(modes.map(key => [key, key === ordinal ? 'off' : 'inherit'])))
    expect(button('Undo preset').disabled).toBe(true)
    expect(button('Modified (0)')).toBeDefined()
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
    await click(button('Reset Output type including provider overrides'))
    await click(button('Apply'))
    expect(update).toHaveBeenCalledExactlyOnceWith({ [output]: null, [engine]: null }, { [output]: 'always', [engine]: 'off' })
    await page('bigquery')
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
    await click(button('Use preset'))
    await page('bigquery')
    expect(field(engine)?.value).toBe('off')
    expect(field('textEditor.queryHints.nullability.bigquery.mode')?.value).toBe('statement')
    expect(field('textEditor.queryHints.ordinal.bigquery.mode')?.value).toBe('onDemand')
    await page('sqlserver')
    expect(field('textEditor.queryHints.nullability.sqlserver.mode')?.value).toBe('inherit')
    await page('inline')
    expect(field(nulls)?.value).toBe('inherit')
    await enter(field('textEditor.queryHints.nullability.states')!, 'both')
    expect(field('textEditor.queryHints.nullability.states')?.value).toBe('both')
    await click(button('Cancel'))
    await click(button('Discard Changes'))
    expect(settings.dialog.getSnapshot().open).toBe(false)
    expect(update).not.toHaveBeenCalled()
  })

  it('uses the same dependent rows in Search, Modified and Appearance and never blocks Apply on a hidden number', async () => {
    const { update } = await mount('appearance')
    expect(field(gap)).toBeNull()
    await search('Maximum alignment gap')
    expect(field(gap)).toBeNull()
    await search('')
    await click(field(align)!)
    await enter(field(gap)!, '12')
    await click(button('Modified (2)'))
    expect(field(gap)?.value).toBe('12')
    await enter(field(gap)!, '')
    await click(field(align)!)
    expect(field(gap)).toBeNull()
    await click(button('Apply'))
    expect(update).toHaveBeenCalledExactlyOnceWith({ [gap]: 12 }, { [gap]: 20 })
  })

  it.each([true, false])('keeps unrelated edits when choosing whether to retain a conflicting draft (%s)', async keep => {
    const { update, push } = await mount('inline')
    await enter(field(output)!, 'always')
    await enter(field(ordinal)!, 'off')
    await push({ [output]: 'statement', [nulls]: 'smart' })
    expect(field(nulls)?.value).toBe('smart')
    await click(button('Apply'))
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Output type · Visibility')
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
