import { describe, expect, expectTypeOf, it } from 'vitest'
import { QueryHintDraft } from '../src/renderer/src/settings/query-hint-draft'
import { providerIds } from '../src/shared/providers'
import { queryHintCatalog, queryHintIds, queryHintSample } from '../src/shared/query-hints/catalog'
import { requestsHint, resolveHintMode, showsHint, type HintSite } from '../src/shared/query-hints/visibility'
import { settingDefs, settingKeyPattern, settingsLimits, type SettingDef } from '../src/shared/settings/catalog'
import {
  activeHintIds, activeHintSettings, hintAppearanceKey, hintModeKey, hintStyles, isHintColor, makeHintSettings, supportsHint,
  type HintMode, type HintStyle, type HintValues
} from '../src/shared/settings/query-hints'
import { guardedSettingsPatchSchema, parseStoredSettings, settingsPatchSchema, storedSettings, valueSchema } from '../src/shared/settings/schema'

const fixtures = makeHintSettings(queryHintIds)
const defaults = fixtures.defaults
const output = 'textEditor.queryHints.outputType.mode'
const engine = 'textEditor.queryHints.outputType.bigquery.mode'
const view = { provider: 'bigquery' } as const
const focused: HintSite = { smart: true, current: true, selected: false, hasSelection: false }
const distant = { ...focused, smart: false, current: false }

describe('independent query hint settings', () => {
  it('uses the visible schema action and provider-specific temporary table names in examples', () => {
    expect(queryHintSample('cteSchema')).toBe('sales · View schema')
    expect(queryHintSample('tempSchema', 'sqlserver')).toBe('#stage · View schema')
    expect(queryHintSample('tempSchema', 'bigquery')).toBe('stage · View schema')
    expect(queryHintSample('tempReads', 'bigquery')).toBe('stage · 3 read statements')
    expect(queryHintSample('objectPeek')).toBe('Peek Orders AS o')
  })

  it('disambiguates conflict titles across providers and can filter indexed views independently', () => {
    const titles = fixtures.rows.filter(row => row.id === 'outputType' && row.def.key.endsWith('.mode'))
      .map(({ def }) => def.title ?? def.label)
    expect(titles).toEqual(['Output type · Visibility', 'SQL Server overrides · Output type · Visibility', 'BigQuery overrides · Output type · Visibility'])
    const draft = new QueryHintDraft(fixtures, {})
    draft.set('textEditor.queryHints.objectIndexes.views', false)
    expect(draft.values['textEditor.queryHints.objectIndexes.tables']).toBe(true)
    expect(draft.pending()?.patch).toEqual({ 'textEditor.queryHints.objectIndexes.views': false })
  })

  it('shows provider-specific types and units in conversion visibility overrides', () => {
    const example = (key: string) => fixtures.definitions.find(row => row.key === `textEditor.queryHints.${key}.mode`)?.description
    expect(example('implicitConversion.bigquery')).toContain('INT64 → NUMERIC')
    expect(example('narrowing.bigquery')).toContain('STRING → STRING(3) · characters')
    expect(example('implicitConversion.sqlserver')).toContain('varchar(12) → int')
    expect(example('narrowing.sqlserver')).toContain('varchar(128) → varchar(64) · bytes')
  })

  it('keeps literal keys, per-option value types, and only the requested features', () => {
    expectTypeOf<HintValues[typeof output]>().toEqualTypeOf<HintMode>()
    expectTypeOf<HintValues['textEditor.queryHints.run.scope']>().toEqualTypeOf<'all' | 'statement'>()
    expectTypeOf<HintValues['textEditor.queryHints.outputType.length']>().toEqualTypeOf<boolean>()
    expectTypeOf<HintValues['textEditor.queryHints.outputType.depth']>().toEqualTypeOf<number>()
    const partial = makeHintSettings(['outputType', 'outputType'])
    expect(makeHintSettings([]).pages).toEqual([])
    expect(Object.keys(partial.defaults)).not.toContain('textEditor.queryHints.resultSchema')
    expect(Object.keys(partial.defaults)).not.toContain('textEditor.queryHints.appearance.actionCap')
    expectTypeOf<'textEditor.queryHints.describeSchema.bigquery.mode' extends keyof HintValues ? true : false>().toEqualTypeOf<false>()
    expectTypeOf<'textEditor.queryHints.objectIndexes.bigquery.mode' extends keyof HintValues ? true : false>().toEqualTypeOf<false>()
    expect(new Set(partial.rows.map(row => row.id))).toEqual(new Set([undefined, 'outputType']))
    expect(partial.pages.some(page => page.title === 'Statements')).toBe(false)
    expect(resolveHintMode(partial.defaults, 'run', { ...view, modes: { run: 'always' } }).source).toBe('unavailable')
    expect(resolveHintMode({}, 'outputType', view).mode).toBe('off')
    expect(() => hintModeKey('describeSchema', 'bigquery')).toThrow()
  })

  it('keeps withheld per-provider modes unavailable even under a tab override', () => {
    const early = makeHintSettings(['viewPlan'], [
      'textEditor.queryHints.viewPlan.bigquery.mode', 'textEditor.queryHints.viewPlan.children', 'textEditor.queryHints.viewPlan.showJobId'
    ])
    expectTypeOf<'textEditor.queryHints.viewPlan.bigquery.mode' extends typeof early.definitions[number]['key'] ? true : false>().toEqualTypeOf<false>()
    expect(early.rows.some(row => row.provider === 'bigquery')).toBe(false)
    expect(early.pages.some(page => page.title === 'BigQuery overrides')).toBe(false)
    expect(resolveHintMode(early.defaults, 'viewPlan', { ...view, modes: { viewPlan: 'always' } }).source).toBe('unavailable')
    expect(resolveHintMode(early.defaults, 'viewPlan', { provider: 'sqlserver' }).mode).toBe('smart')
  })

  it('omits inline controls from statement-only catalogs, including their literal keys', () => {
    for (const id of ['starPreview', 'starAction'] as const) {
      const wildcard = makeHintSettings([id])
      expect(wildcard.defaults['textEditor.queryHints.appearance.icons']).toBe(true)
      expect(wildcard.defaults['textEditor.queryHints.appearance.actionCap']).toBe(4)
    }
    const statements = makeHintSettings(['viewPlan'])
    type InlineSetting = `textEditor.queryHints.appearance.${'inlineDensity' | 'align' | 'maxGap' | 'labels'}`
    expectTypeOf<Extract<typeof statements.definitions[number]['key'], InlineSetting>>().toEqualTypeOf<never>()
    for (const name of ['inlineDensity', 'align', 'maxGap', 'labels']) {
      const key = `textEditor.queryHints.appearance.${name}`
      expect(statements.rows.some(row => row.def.key === key)).toBe(false)
      expect(Object.hasOwn(statements.defaults, key)).toBe(false)
    }
    expect(statements.defaults['textEditor.queryHints.appearance.actionCap']).toBe(4)
    expect(statements.defaults['textEditor.queryHints.appearance.style']).toBe('softFill')
    expect(statements.defaults[hintAppearanceKey('viewPlan', 'style')]).toBe('inherit')
  })

  it('gives each valid row one bounded key and one searchable label on its page', () => {
    const ids = new Set(fixtures.pages.filter(page => page.layout).map(page => page.id))
    const keys = new Set<string>()
    const labels = new Set<string>()
    for (const { def, provider, id } of fixtures.rows) {
      expect(def.key).toMatch(settingKeyPattern)
      expect(def.key.length).toBeLessThanOrEqual(settingsLimits.keyChars)
      expect(keys.has(def.key), def.key).toBe(false)
      keys.add(def.key)
      const label = def.page + '/' + def.label.toLowerCase()
      expect(labels.has(label), label).toBe(false)
      labels.add(label)
      expect(ids.has(def.page)).toBe(true)
      expect(valueSchema(def).safeParse(def.default).success, def.key).toBe(true)
      if (provider && id) expect(supportsHint(id, provider)).toBe(true)
    }
    expect(keys.size).toEqual(Object.keys(defaults).length)
    expect(new QueryHintDraft(fixtures, {}).visible({ search: '  CODElens ' }).length).toBeGreaterThan(queryHintIds.length)
  })

  for (const provider of providerIds) {
    it.each(queryHintIds)(provider + ' isolates %s with every sibling on or off', id => {
      const active = queryHintIds.filter(key => supportsHint(key, provider))
      const supported = active.includes(id)
      for (const inverted of [false, true]) {
        const values = { ...defaults }
        for (const key of queryHintIds) values[hintModeKey(key)] = (key === id) !== inverted ? 'always' : 'off'
        const shown = queryHintIds.filter(key => showsHint(values, key, { provider, reveal: true }, focused))
        expect(shown).toEqual(active.filter(key => (key === id) !== inverted))
      }
      if (!supported) {
        expect(resolveHintMode(defaults, id, { provider, modes: { [id]: 'always' } }).source).toBe('unsupported')
        return
      }
      const stored = { ...defaults, [hintModeKey(id)]: 'always' as const, [hintModeKey(id, provider)]: 'off' as const }
      expect(resolveHintMode(stored, id, { provider })).toEqual({ mode: 'off', source: 'provider' })
      const tab = { provider, modes: { [id]: 'smart' as const } }
      expect(resolveHintMode(stored, id, tab)).toEqual({ mode: 'smart', source: 'tab' })
      expect(resolveHintMode(stored, id, { ...tab, muted: true }).source).toBe('mute')
      expect(resolveHintMode({ ...stored, 'textEditor.queryHints.enabled': false }, id, tab).source).toBe('master')
    })
  }

  it('reveals on demand without bypassing scope or selection restrictions', () => {
    const reveal = { ...view, reveal: true }
    expect(resolveHintMode(defaults, 'outputType', view)).toEqual({ mode: 'smart', source: 'general' })
    expect(showsHint(defaults, 'outputType', view, distant)).toBe(false)
    expect(showsHint(defaults, 'outputType', reveal, distant)).toBe(true)
    expect(requestsHint('onDemand')).toBe(false)
    expect(requestsHint('onDemand', true)).toBe(true)
    expect(showsHint(defaults, 'run', view, focused)).toBe(false)
    expect(showsHint(defaults, 'run', reveal, focused)).toBe(true)
    const selection = { ...focused, hasSelection: true, selected: true }
    expect(showsHint(defaults, 'run', reveal, selection)).toBe(false)
    const restricted = { ...defaults, 'textEditor.queryHints.outputType.scope': 'selection' as const }
    expect(showsHint(restricted, 'outputType', reveal, focused)).toBe(false)
    expect(showsHint(restricted, 'outputType', reveal, selection)).toBe(true)
    expect(showsHint({ ...restricted, 'textEditor.queryHints.outputType.scope': 'statement' }, 'outputType', reveal, distant)).toBe(false)
    expect(showsHint({ ...defaults, [output]: 'statement' }, 'outputType', view, { ...distant, current: true })).toBe(true)
  })
})

describe('query hint appearance', () => {
  const page = 'textEditor.queryHints.appearance'
  const style = hintAppearanceKey('outputType', 'style')
  const size = hintAppearanceKey('outputType', 'fontSize')
  const opacity = hintAppearanceKey('viewResults', 'opacity')
  const dark = hintAppearanceKey('outputType', 'darkColor')
  const light = hintAppearanceKey('outputType', 'lightColor')

  it('offers five independent controls for every current and planned label, excluding range highlighting', () => {
    expectTypeOf(style).toEqualTypeOf<'textEditor.queryHints.outputType.appearance.style'>()
    expectTypeOf<HintValues[typeof style]>().toEqualTypeOf<'inherit' | HintStyle>()
    expectTypeOf<HintValues[typeof dark]>().toEqualTypeOf<string>()
    expectTypeOf<Extract<keyof HintValues, `textEditor.queryHints.trace.appearance.${string}`>>().toEqualTypeOf<never>()
    expectTypeOf<Extract<keyof HintValues, 'textEditor.queryHints.appearance.brackets'>>().toEqualTypeOf<never>()
    for (const [catalog, ids] of [[fixtures, queryHintIds], [activeHintSettings, activeHintIds]] as const) {
      const rows = catalog.rows.filter(row => row.def.page === page && row.id)
      const expected = new Set(ids)
      expected.delete('trace')
      expect(new Set(rows.map(row => row.id))).toEqual(expected)
      for (const id of expected) {
        expect(rows.filter(row => row.id === id).map(({ def }) => [def.key, def.default])).toEqual([
          [`textEditor.queryHints.${id}.appearance.style`, 'inherit'],
          [`textEditor.queryHints.${id}.appearance.fontSize`, 'inherit'],
          [`textEditor.queryHints.${id}.appearance.opacity`, 'inherit'],
          [`textEditor.queryHints.${id}.appearance.darkColor`, ''],
          [`textEditor.queryHints.${id}.appearance.lightColor`, '']
        ])
      }
    }
    expect(defaults['textEditor.queryHints.nullability.style']).toBe('words')
    expect(defaults[hintAppearanceKey('nullability', 'style')]).toBe('inherit')
    expect(fixtures.rows.find(row => row.def.key === 'textEditor.queryHints.trace.style')?.def.description).toContain('SQL ranges')
  })

  it('orders Inherit before all styles and every valid size and opacity, with numeric shared defaults', () => {
    expect(defaults['textEditor.queryHints.appearance.fontSize']).toBe(12)
    expect(defaults['textEditor.queryHints.appearance.opacity']).toBe(85)
    expect(hintStyles).toEqual({ softFill: 'Soft fill', middleDot: 'Middle dot', angleMarks: 'Angle marks', plain: 'Plain text', brackets: 'Brackets' })
    const choices = (key: string) => {
      const def = settingDefs.find(row => row.key === key)
      if (def?.type !== 'enum') throw new Error('Expected choices for ' + key)
      return def.values.map(row => row.value)
    }
    expect(choices(page + '.style')).toEqual(Object.keys(hintStyles))
    expect(choices(style)).toEqual(['inherit', ...Object.keys(hintStyles)])
    expect(choices(size)).toEqual(['inherit', ...Array.from({ length: 22 }, (_, i) => String(i + 11))])
    expect(choices(opacity)).toEqual(['inherit', ...Array.from({ length: 31 }, (_, i) => String(i + 70))])
    for (const patch of [{ [style]: 'other' }, { [size]: 12 }, { [size]: '33' }, { [opacity]: '69' }, { [page + '.style']: 'inherit' }, { [page + '.brackets']: true }]) {
      expect(settingsPatchSchema.safeParse(patch).success).toBe(false)
    }
    const stored = { [page + '.style']: 'brackets', [style]: 'middleDot', [size]: '11', [opacity]: '100' }
    expect(parseStoredSettings(storedSettings(stored))?.overrides).toEqual(stored)
  })

  it('rejects CSS, malformed colors and non-string values on writes and when reading settings', () => {
    const draft = new QueryHintDraft(activeHintSettings, {})
    for (const color of ['#000000', '#aBC123', '#FFFFFF']) {
      expect(isHintColor(color)).toBe(true)
      expect(settingsPatchSchema.safeParse({ [dark]: color, [light]: color }).success).toBe(true)
    }
    expect(isHintColor('')).toBe(false)
    expect(settingsPatchSchema.safeParse({ [dark]: '', [light]: null }).success).toBe(true)
    for (const color of ['red', '#abc', '#abcdef12', '#12gg00', ' #abcde', '#123456\n', 'var(--theme)', '#345678;display:none']) {
      expect(isHintColor(color)).toBe(false)
      expect(() => draft.set(dark, color)).toThrow()
      expect(settingsPatchSchema.safeParse({ [light]: color }).success).toBe(false)
    }
    expect(settingsPatchSchema.safeParse({ [light]: 123456 }).success).toBe(false)
    const read = parseStoredSettings(storedSettings({ [dark]: '#FA11ac', [light]: 'url(x)' }))
    expect(read?.invalidKeys).toEqual([light])
    expect(read?.overrides).toEqual({ [dark]: '#FA11ac' })
    expect(draft.pending()).toBeUndefined()
  })

  it('isolates draft changes and guarded resets by hint, provider, key and page', () => {
    const saved = { [dark]: '#334455', [light]: '#556677', [opacity]: '80', [output]: 'off' } as const
    const draft = new QueryHintDraft(activeHintSettings, saved)
    draft.set(size, '32')
    draft.set(style, 'angleMarks')
    draft.set(dark, '')
    draft.reset({ provider: 'bigquery' })
    expect(draft.pending()?.patch).toEqual({ [size]: '32', [style]: 'angleMarks', [dark]: null })
    expect(guardedSettingsPatchSchema.safeParse(draft.pending()).success).toBe(true)
    draft.reset({ key: size })
    expect(draft.values[size]).toBe('inherit')
    draft.reset({ id: 'outputType', page })
    expect(draft.pending()?.patch).toEqual({ [dark]: null, [light]: null })
    draft.reset({ id: 'outputType' })
    expect(draft.pending()?.patch).toEqual({ [output]: null, [dark]: null, [light]: null })
    expect(draft.values[opacity]).toBe('80')
    draft.cancel()
    draft.reset({ page })
    expect(draft.pending()?.patch).toEqual({ [dark]: null, [light]: null, [opacity]: null })
    expect(draft.values[output]).toBe('off')
  })
})

describe('query hint draft', () => {
  it('undoes only remaining preset changes after edits and resets to individual rows', () => {
    const draft = new QueryHintDraft(fixtures, {})
    draft.applyPreset('all')
    draft.set('textEditor.queryHints.appearance.fontSize', 16)
    draft.set(output, 'off')
    draft.reset({ id: 'ordinal' })
    draft.undoPreset()
    expect(draft.pending()?.patch).toEqual({ 'textEditor.queryHints.appearance.fontSize': 16, [output]: 'off' })
    draft.applyPreset('quiet', { includeCustomized: true })
    draft.reset({ key: output })
    draft.undoPreset()
    expect(draft.pending()?.patch).toEqual({ 'textEditor.queryHints.appearance.fontSize': 16 })
  })

  it('previews without mutating, excludes customizations by default and leaves unrelated options alone', () => {
    const draft = new QueryHintDraft(fixtures, { [output]: 'off', [engine]: 'always' })
    draft.set('textEditor.queryHints.trace.mode', 'off')
    const before = draft.values
    const suggestions = draft.preview('reviewImports')
    expect(draft.values).toEqual(before)
    expect(suggestions.every(row => row.key.endsWith('.mode'))).toBe(true)
    draft.applyPreset('reviewImports')
    expect(draft.values[output]).toBe('off')
    expect(draft.values['textEditor.queryHints.trace.mode']).toBe('off')
    expect(draft.values['textEditor.queryHints.insertTarget.mode']).toBe('statement')
    expect(draft.effective('outputType', 'bigquery')).toEqual({ mode: 'always', source: 'provider' })
    draft.undoPreset()
    expect(draft.values).toEqual(before)
    draft.applyPreset('quiet', { includeCustomized: true })
    expect(draft.values[output]).toBe('onDemand')
    expect(draft.values[engine]).toBe('always')
    draft.applyPreset('all', { provider: 'sqlserver' })
    expect(draft.effective('outputType', 'sqlserver')).toEqual({ mode: 'always', source: 'provider' })
    draft.cancel()
    expect(draft.pending()).toBeUndefined()
  })

  it('never resurrects excluded edits after a concurrent save and reset during a preset', () => {
    const draft = new QueryHintDraft(fixtures, {})
    draft.set(output, 'always')
    draft.applyPreset('quiet')
    expect(draft.pending()!.patch).toHaveProperty(['textEditor.queryHints.ordinal.mode'], 'onDemand')
    draft.reconcile({ [output]: 'always' })
    draft.reconcile({ [output]: 'inherit' })
    draft.undoPreset()
    expect(draft.values[output]).toBe('inherit')
    expect(draft.pending()).toBeUndefined()
  })

  it('restores included edits with their original guard when undoing a preset', () => {
    const draft = new QueryHintDraft(fixtures, {})
    draft.set(output, 'always')
    draft.applyPreset('quiet', { includeCustomized: true })
    draft.reconcile({ [output]: 'statement' })
    draft.undoPreset()
    expect(draft.conflicts).toEqual([output])
    expect(draft.pending()).toEqual({ patch: { [output]: 'always' }, expected: { [output]: 'inherit' } })
  })

  it('promotes only the requested preset topics, leaving other families on demand', () => {
    for (const topic of ['reviewImports', 'exploreSchema', 'reviewExecution'] as const) {
      const draft = new QueryHintDraft(fixtures, {})
      draft.applyPreset(topic)
      for (const id of queryHintIds) {
        expect(draft.values[hintModeKey(id)]).toBe(queryHintCatalog[id].topic === topic ? 'statement' : 'onDemand')
      }
    }
  })

  it('resets one key, hint, page or provider without clearing siblings', () => {
    const draft = new QueryHintDraft(fixtures, { [output]: 'off', [engine]: 'always', 'textEditor.queryHints.nullability.mode': 'always' })
    expect(draft.visible({ modified: true })).toHaveLength(0)
    draft.reset({ key: output })
    expect(draft.visible({ modified: true }).map(row => row.def.key)).toEqual([output])
    expectTypeOf(draft.pending()!.patch[output]).toEqualTypeOf<HintMode | null | undefined>()
    expectTypeOf(draft.pending()!.expected[output]).toEqualTypeOf<HintMode | undefined>()
    expect(draft.pending()).toEqual({ patch: { [output]: null }, expected: { [output]: 'off' } })
    draft.reset({ id: 'outputType' })
    expect(Object.keys(draft.pending()!.patch).sort()).toEqual([output, engine].sort())
    draft.cancel()
    draft.reset({ provider: 'bigquery' })
    expect(draft.pending()!.patch).toEqual({ [engine]: null })
    draft.reset({ page: 'textEditor.queryHints.inline' })
    expect(Object.keys(draft.pending()!.patch)).toHaveLength(3)
  })

  it('preserves the original base of a dirty value as other windows change their settings', () => {
    const draft = new QueryHintDraft(fixtures, {})
    draft.set(output, 'always')
    draft.reconcile({ [engine]: 'off' })
    expect(draft.conflicts).toEqual([])
    draft.reconcile({ [engine]: 'off', [output]: 'statement' })
    expect(draft.conflicts).toEqual([output])
    expect(draft.pending()).toEqual({ patch: { [output]: 'always' }, expected: { [output]: 'inherit' } })
    expect(draft.values[engine]).toBe('off')
    draft.set(output, 'statement')
    expect(draft.pending()).toBeUndefined()
  })

  it('keeps dependencies consistent across search and modified rows', () => {
    const draft = new QueryHintDraft(fixtures, {})
    const inline = 'textEditor.queryHints.describeSchema.inline'
    const length = 'textEditor.queryHints.ordinal.maxLength'
    draft.set(inline, true)
    draft.set(length, 32)
    draft.set('textEditor.queryHints.describedSchema', false)
    for (const filter of [{}, { search: 'codelens' }, { modified: true }]) {
      for (const key of [inline, length] as const) expect(draft.visible({ key, ...filter })).toHaveLength(0)
    }
    draft.set('textEditor.queryHints.describedSchema', true)
    draft.set('textEditor.queryHints.ordinal.expression', 'expression')
    for (const filter of [{}, { search: 'codelens' }, { modified: true }]) {
      for (const key of [inline, length] as const) expect(draft.visible({ key, ...filter })).toHaveLength(1)
    }
    const gap = 'textEditor.queryHints.appearance.maxGap'
    const align = 'textEditor.queryHints.appearance.align'
    draft.set(align, 'off')
    draft.set(gap, 12)
    for (const filter of [{}, { search: 'alignment' }, { modified: true }]) expect(draft.visible({ key: gap, ...filter })).toHaveLength(0)
    for (const mode of ['projection', 'statement', 'editor'] as const) {
      draft.set(align, mode)
      for (const filter of [{}, { search: 'alignment' }, { modified: true }]) expect(draft.visible({ key: gap, ...filter })).toHaveLength(1)
    }
    expect(() => draft.set(gap, 10000)).toThrow()
    expect(() => new QueryHintDraft(makeHintSettings(['outputType']), {}).set('textEditor.queryHints.run.mode', 'always')).toThrow()
  })
})

function longestOverride(def: SettingDef) {
  if (def.type === 'boolean') return !def.default
  if (def.type === 'integer') return def.max === def.default ? def.max - 1 : def.max
  if (def.type === 'enum') return def.values.map(row => row.value).filter(v => v !== def.default).sort((a, b) => b.length - a.length)[0]
  return '#FFFFFF'
}

it('fits the longest hint overrides alongside unrelated preferences and preserves a bounded downgrade', () => {
  const overrides = Object.fromEntries(fixtures.rows.map(({ def }) => [def.key, longestOverride(def)]))
  const existing = Object.fromEntries(settingDefs.filter(def => def.type !== 'text').map(def => [def.key, longestOverride(def)]))
  const unknown = Object.fromEntries(Array.from({ length: settingsLimits.unknownKeys }, (_, i) => ['future.label' + i, 'Résumé'.repeat(16)]))
  const file = storedSettings({ ...existing, ...overrides, 'environment.network.proxyServer': 'http://proxy.example.com:8080' }, unknown)
  expect(Buffer.byteLength(JSON.stringify(file, null, 2) + '\n')).toBeLessThanOrEqual(settingsLimits.fileBytes)
  // Keep one recognized family and simulate an older reader by moving the rest into a
  // future namespace. The downgrade still reaches its limit as more families ship.
  const future = Object.fromEntries(Object.entries(overrides).map(([key, value]) => [
    key.startsWith('textEditor.queryHints.outputType.') ? key : key.replace('.queryHints.', '.futureHints.'), value
  ]))
  const downgraded = parseStoredSettings(storedSettings(future))!
  const retained = Object.entries(downgraded.unknown)
  expect(retained).toHaveLength(settingsLimits.unknownKeys)
  const rewritten = JSON.parse(JSON.stringify(storedSettings({ ...downgraded.overrides, 'textEditor.sql.tabSize': 2 }, downgraded.unknown)))
  const knownKey = (key: string) => key.replace('.futureHints.', '.queryHints.')
  const restored = Object.fromEntries(Object.entries(rewritten.values).map(([key, value]) => [knownKey(key), value]))
  const upgraded = new QueryHintDraft(fixtures, restored)
  expect(upgraded.values[output]).toBe(overrides[output])
  for (const [key, value] of retained) expect(upgraded.values[knownKey(key) as keyof HintValues]).toBe(value)
  const discarded = Object.keys(overrides).filter(key => key.endsWith('.mode') && !Object.hasOwn(restored, key)) as (keyof HintValues)[]
  expect(discarded.length).toBeGreaterThan(0)
  for (const key of discarded) expect(upgraded.values[key]).toBe(defaults[key])
  expect(upgraded.values).not.toHaveProperty(['textEditor.sql.tabSize'])
})
