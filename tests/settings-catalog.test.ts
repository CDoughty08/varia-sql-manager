import { describe, expect, it } from 'vitest'
import { requestSchemas } from '../src/main/validation'
import { limits } from '../src/shared/ipc/wire/protocol'
import { defaultScriptingOptions, scriptingOptionDefs, scriptingOptionGroupLabels } from '../src/shared/scripting/options'
import { selectTopRowsScript } from '../src/shared/sql/identifiers'
import {
  commandTitle, defaultSettings, pageById, pagePath, scriptingOptionsFrom, settingDef, settingDefs, settingKeyPattern, settingKeys, settingPages, settingsLimits, settingTitle,
  visibleSettings, type SettingDef
} from '../src/shared/settings/catalog'
import { renderSettingsDocs } from '../src/shared/settings/docs'
import { valueSchema } from '../src/shared/settings/schema'

/**
 * The Options tree, in SSMS 22's names and order: `title` (page id). Later PRs add their pages here, where SSMS has them.
 */
const expectedTree = [
  'Environment',
  '  General (environment.general)',
  '  AutoRecover (environment.autoRecover)',
  '  Documents (environment.documents)',
  '  Fonts and Colors (environment.fontsAndColors)',
  '  Shortcuts (environment.shortcuts)',
  '  Product Updates (environment.productUpdates)',
  '  Live Data (environment.liveData)',
  '  Object Explorer (environment.objectExplorer)',
  '  Network (environment.network)',
  '  Connections (environment.connections)',
  '  Query History (environment.queryHistory)',
  'Text Editor',
  '  General (textEditor.general)',
  '  Editor Tab and Status Bar (textEditor.editorTabAndStatusBar)',
  '  Transact-SQL',
  '    General (textEditor.transactSql.general)',
  '    IntelliSense (textEditor.transactSql.intelliSense)',
  '    Tabs (textEditor.transactSql.tabs)',
  '  GoogleSQL',
  '    General (textEditor.googleSql.general)',
  '  Monaco Advanced (textEditor.monacoAdvanced)',
  '  SQL Formatting (textEditor.sqlFormatting)',
  '  Query Hints',
  '    General (textEditor.queryHints.general)',
  '    Inline (textEditor.queryHints.inline)',
  '    Statements (textEditor.queryHints.statement)',
  '    Tracing (textEditor.queryHints.trace)',
  '    Appearance (textEditor.queryHints.appearance)',
  '    SQL Server overrides (textEditor.queryHints.sqlserver)',
  '    BigQuery overrides (textEditor.queryHints.bigquery)',
  'Query Execution',
  '  General (queryExecution.general)',
  '  SQL Server',
  '    General (queryExecution.sqlServer.general)',
  '    Advanced (queryExecution.sqlServer.advanced)',
  '  BigQuery',
  '    Cost (queryExecution.bigQuery.cost)',
  '    Sessions (queryExecution.bigQuery.sessions)',
  '  Safety & Guardrails (queryExecution.safety)',
  'Query Results',
  '  SQL Server',
  '    Results to Grid (queryResults.sqlServer.grid)',
  '  BigQuery',
  '    Results (queryResults.bigQuery.results)',
  'SQL Server Object Explorer',
  '  Commands (objectExplorer.commands)',
  '  Scripting (objectExplorer.scripting)',
  'Activity Monitor (activityMonitor)',
  'SQL Server Integration Services',
  '  General (integrationServices.general)',
  '  Remote Execution Host (integrationServices.remoteHost)'
]
function treeLines(): string[] {
  const lines: string[] = []
  const walk = (parent: string | undefined, depth: number) => {
    for (const page of settingPages.filter(node => node.parent === parent)) {
      lines.push('  '.repeat(depth) + page.title + (page.layout ? ` (${page.id})` : ''))
      walk(page.id, depth + 1)
    }
  }
  walk(undefined, 0)
  return lines
}

describe('settings catalogue', () => {
  it('has unique dotted keys within the length limit', () => {
    expect(new Set(settingKeys).size).toBe(settingKeys.length)
    for (const key of settingKeys) {
      expect(key, key).toMatch(settingKeyPattern)
      expect(key.length, key).toBeLessThanOrEqual(settingsLimits.keyChars)
    }
  })
  it('lays out exactly SSMS\'s tree, every page id unique and every parent a category before it', () => {
    expect(treeLines()).toEqual(expectedTree)
    expect(new Set(settingPages.map(page => page.id)).size).toBe(settingPages.length)
    settingPages.forEach((page, index) => {
      if (!page.parent) return
      const parent = pageById(page.parent)
      expect(parent?.layout, page.id).toBeUndefined()
      expect(settingPages.indexOf(parent!), page.id).toBeLessThan(index)
    })
    expect(pagePath('queryExecution.sqlServer.general').map(page => page.title)).toEqual(['Query Execution', 'SQL Server', 'General'])
  })
  it('puts every setting on a page with a layout, with a default its own schema accepts', () => {
    for (const def of settingDefs) {
      expect(pageById(def.page)?.layout, def.key).toBeDefined()
      expect(valueSchema(def).safeParse(def.default).success, def.key).toBe(true)
      if (def.type === 'integer') {
        for (const bound of [def.min, def.default, def.max]) expect(Number.isSafeInteger(bound), def.key).toBe(true)
        expect(def.min <= def.default && def.default <= def.max, def.key).toBe(true)
      }
      if (def.type === 'enum') expect(new Set(def.values.map(item => item.value)).size, def.key).toBe(def.values.length)
    }
    expect(Object.isFrozen(defaultSettings)).toBe(true)
    expect(settingDef('environment.queryHistory.enabled').default).toBe(false)
    expect(defaultSettings['environment.queryHistory.enabled']).toBe(false)
  })
  it('bounds integers as their consumers do', () => {
    const execute = (patch: Record<string, unknown>) => requestSchemas['query.execute'].safeParse({
      connectionId: crypto.randomUUID(), sessionId: crypto.randomUUID(), database: 'master', sql: 'SELECT 1', queryId: crypto.randomUUID(), maxRows: 0, timeoutSeconds: 0, ...patch
    }).success
    const timeout = settingDef('queryExecution.executionTimeout'), resultSets = settingDef('queryResults.grid.maxResultSets'), top = settingDef('objectExplorer.selectTopRows')
    if (timeout.type !== 'integer' || resultSets.type !== 'integer' || top.type !== 'integer') throw new Error('Expected integer settings.')
    expect([execute({ timeoutSeconds: timeout.min }), execute({ timeoutSeconds: timeout.max }), execute({ timeoutSeconds: timeout.max + 1 })]).toEqual([true, true, false])
    expect([resultSets.min, resultSets.max]).toEqual([limits.maxResultSets.min, limits.maxResultSets.max])
    // The row limit Options sets is the one query.execute takes: none (0) to the most it accepts.
    const rows = settingDef('queryResults.grid.maxRows')
    if (rows.type !== 'integer') throw new Error('Expected an integer setting.')
    expect([rows.min, rows.max, rows.default]).toEqual([0, limits.maxRows, 0])
    expect([execute({ maxRows: rows.max }), execute({ maxRows: rows.max + 1 }), execute({ maxRows: -1 })]).toEqual([true, false, false])
    expect(execute({ maxResultSets: resultSets.max })).toBe(true)
    const maxText = settingDef('queryResults.grid.maxTextChars'), maxDoc = settingDef('queryResults.grid.maxDocumentChars'), maxBin = settingDef('queryResults.grid.maxBinaryBytes')
    if (maxText.type !== 'integer' || maxDoc.type !== 'integer' || maxBin.type !== 'integer') throw new Error('Expected integer cell cap settings.')
    expect([maxText.min, maxText.max, maxText.default]).toEqual([limits.cell.min, limits.cell.maxText, limits.cell.text])
    expect([maxDoc.min, maxDoc.max, maxDoc.default]).toEqual([limits.cell.min, limits.cell.maxDocument, limits.cell.document])
    expect([maxBin.min, maxBin.max, maxBin.default]).toEqual([limits.cell.min, limits.cell.maxBinary, limits.cell.binary])
    expect(maxText.max).toBeLessThan(limits.rowBytes)
    expect(maxDoc.max).toBeLessThan(limits.rowBytes)
    expect(maxBin.max).toBeLessThan(limits.rowBytes)
    expect([execute({ maxTextChars: maxText.min }), execute({ maxTextChars: maxText.max }), execute({ maxTextChars: maxText.max + 1 }), execute({ maxTextChars: 0 })]).toEqual([true, true, false, false])
    expect([execute({ maxDocumentChars: maxDoc.min }), execute({ maxDocumentChars: maxDoc.max }), execute({ maxDocumentChars: maxDoc.max + 1 }), execute({ maxDocumentChars: 0 })]).toEqual([true, true, false, false])
    expect([execute({ maxBinaryBytes: maxBin.min }), execute({ maxBinaryBytes: maxBin.max }), execute({ maxBinaryBytes: maxBin.max + 1 }), execute({ maxBinaryBytes: 0 })]).toEqual([true, true, false, false])
    const source = { database: 'd', schema: 's', name: 'n', columns: [], truncated: false }
    expect(top.min).toBe(1)
    expect(selectTopRowsScript(source, top.min)).toContain('TOP (1)')
    expect(selectTopRowsScript(source, top.max)).toContain('TOP (2147483647)')
    expect(() => selectTopRowsScript(source, top.min - 1)).toThrow()
  })
  it('greys rows only after settings on the same page', () => {
    for (const def of settingDefs) {
      if (def.disabledWhen !== undefined) {
        const other = settingDefs.find(item => item.key === def.disabledWhen)
        expect(other?.type, def.key).toBe('boolean')
        expect(other?.page, def.key).toBe(def.page)
      }
      const rule = def.enabledBy
      if (rule === undefined) continue
      if (typeof rule === 'string') {
        const other = settingDefs.find(item => item.key === rule)
        expect(other?.type, def.key).toBe('boolean')
        expect(other?.page, def.key).toBe(def.page)
      } else if ('values' in rule) {
        const other = settingDefs.find(item => item.key === rule.key)
        expect(other?.type, def.key).toBe('enum')
        expect(other?.page, def.key).toBe(def.page)
        expect(rule.values.length, def.key).toBeGreaterThan(0)
        if (other?.type === 'enum') {
          const valid = new Set(other.values.map(choice => choice.value))
          for (const value of rule.values) expect(valid.has(value), `${def.key} -> ${value}`).toBe(true)
        }
      } else {
        const base = settingDefs.find(item => item.key === rule.defaultKey)
        expect(base?.type, def.key).toBe('enum')
        expect(base?.page, def.key).toBe(def.page)
        if (base?.type === 'enum') expect(base.values.some(choice => choice.value === rule.value), def.key).toBe(true)
        expect(rule.routes.length, def.key).toBeGreaterThan(0)
        for (const routeKey of rule.routes) {
          const route = settingDefs.find(item => item.key === routeKey)
          expect(route?.type, `${def.key} -> ${routeKey}`).toBe('enum')
          expect(route?.page, `${def.key} -> ${routeKey}`).toBe(def.page)
          if (route?.type === 'enum') {
            expect(route.values.some(choice => choice.value === 'default'), routeKey).toBe(true)
            expect(route.values.some(choice => choice.value === rule.value), routeKey).toBe(true)
          }
        }
      }
    }
  })
  it('hosts the 36 scripting options one-to-one, in order, from src/shared/scripting/options.ts', () => {
    const entries = settingDefs.filter(def => def.page === 'objectExplorer.scripting')
    expect(entries.map(def => def.key)).toEqual(scriptingOptionDefs.map(def => 'objectExplorer.scripting.' + def.key))
    entries.forEach((entry, index) => {
      const def = scriptingOptionDefs[index]
      expect([entry.label, entry.description, entry.default, entry.group, entry.type]).toEqual([def.label, def.description, def.default, scriptingOptionGroupLabels[def.group], def.type])
      expect(entry.disabledWhen).toBe('disabledWhen' in def ? 'objectExplorer.scripting.' + def.disabledWhen : undefined)
    })
    expect(scriptingOptionsFrom(defaultSettings)).toEqual(defaultScriptingOptions)
    expect(scriptingOptionsFrom({ ...defaultSettings, 'objectExplorer.scripting.scriptUseDatabase': false }).scriptUseDatabase).toBe(false)
  })
  it('shows a setting only on its platforms, and never a hidden one', () => {
    const base = { page: 'environment.general', label: 'Fixture', description: 'A fixture.', type: 'boolean', default: false } as const
    const fixtures: SettingDef[] = [{ ...base, key: 'fixture.everywhere' }, { ...base, key: 'fixture.windows', platforms: ['win32'] }, { ...base, key: 'fixture.hidden', hidden: true }]
    expect(visibleSettings('win32', fixtures).map(def => def.key)).toEqual(['fixture.everywhere', 'fixture.windows'])
    expect(visibleSettings('darwin', fixtures).map(def => def.key)).toEqual(['fixture.everywhere'])
    // View White Space and Panel Tabs are persisted menu toggles (Edit › Advanced, Window), and the Memory panel's Nerd metrics
    // remember whether they are open: SSMS's Options has no row for them.
    expect(settingDefs.filter(def => !visibleSettings('linux').includes(def)).map(def => def.key)).toEqual(['environment.layout.panelTabs', 'environment.statusBar.memoryNerdMetrics', 'textEditor.sql.viewWhiteSpace'])
  })
  it('names a key or modifier in a description shown on every platform only with what macOS uses', () => {
    // macOS has no Alt+Z for Word Wrap, and its Monaco copies a drag with Option, not Ctrl.
    const keyed = [...settingDefs, ...settingPages].filter(item => /\b(Ctrl|Alt)\b/.test(item.description ?? '') && !('platforms' in item && item.platforms))
    expect(keyed.filter(item => !/macOS|Windows and Linux/.test(item.description ?? '')).map(item => 'key' in item ? item.key : item.id)).toEqual([])
    expect(keyed.length).toBeGreaterThan(0)
  })
  it('puts every setting of a sectioned page in one of its sections, and leaves no section empty', () => {
    for (const page of settingPages.filter(item => item.sections)) {
      const labels = page.sections!.map(section => section.label), defs = settingDefs.filter(def => def.page === page.id)
      expect(new Set(labels).size, page.id).toBe(labels.length)
      expect(page.layout, page.id).toBe('form')
      for (const def of defs) expect(labels, `${def.key} names a section of ${page.id}`).toContain(def.group)
      for (const label of labels) expect(defs.some(def => def.group === label && !def.hidden), `${page.id} › ${label}`).toBe(true)
      for (const section of page.sections!) if (section.description) expect(section.description, `${page.id} › ${section.label}`).toMatch(/^[A-Z].*\.$/)
    }
    // The owner's example: Results to Grid as four sections, its execution plan rows together.
    expect(pageById('queryResults.sqlServer.grid')?.sections?.map(section => section.label)).toEqual(['Grid display', 'Copy and save', 'Limits and memory', 'Execution plan', 'Comparisons'])
    expect(settingDefs.filter(def => def.group === 'Execution plan').map(def => def.key)).toEqual(settingDefs.filter(def => def.key.startsWith('queryResults.plan.')).map(def => def.key))
  })
  it('gives a short label leaning on its section a full title, and keeps units and hints out of labels', () => {
    for (const def of settingDefs) {
      expect(def.label, def.key).not.toMatch(/\(\d+: /)
      if (def.title !== undefined) { expect(def.group, def.key).toBeDefined(); expect(def.title, def.key).not.toBe(def.label) }
      if (def.hint !== undefined) expect(def.hint.length, def.key).toBeLessThanOrEqual(40)
    }
    expect(settingTitle('queryResults.plan.outline')).toBe('Show execution plan outline')
    expect(settingTitle('textEditor.sql.tabSize')).toBe('Tab Size')
  })
  it('titles Select Top Rows from its setting, and leaves other commands and invalid values alone', () => {
    expect(commandTitle('explorer.selectTopRows')).toBe('Select Top 1000 Rows')
    expect(commandTitle('explorer.selectTopRows', { ...defaultSettings, 'objectExplorer.selectTopRows': 50 })).toBe('Select Top 50 Rows')
    expect(commandTitle('explorer.selectTopRows', { ...defaultSettings, 'objectExplorer.selectTopRows': 'x' as unknown as number })).toBe('Select Top 1000 Rows')
    expect(commandTitle('file.save', { ...defaultSettings, 'objectExplorer.selectTopRows': 50 })).toBe('Save')
  })
  it('describes settings on their own terms, without comparing them to SSMS', () => {
    const texts = [
      ...settingPages.flatMap(page => [page.title, page.description ?? '', ...(page.sections ?? []).flatMap(section => [section.label, section.description ?? ''])]),
      ...settingDefs.flatMap(def => [def.label, def.title ?? '', def.description, def.hint ?? '', ...def.type === 'enum' ? def.values.map(item => item.label) : []])
    ]
    expect(texts.filter(text => /\bSSMS\b/.test(text))).toEqual([])
    expect(renderSettingsDocs()).not.toMatch(/\bSSMS\b/)
  })
  it('keeps docs/settings.md in sync', async () => {
    await expect(renderSettingsDocs()).toMatchFileSnapshot('../docs/settings.md')
  })
})
