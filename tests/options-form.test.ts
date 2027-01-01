import { describe, expect, it } from 'vitest'
import {
  ancestorIds, clampOptionsRailWidth, commitOptions, draftFrom, firstPage, followTheme, followValues, pageForm, patchFrom, pendingSettingsCount, resetPage, resetSetting, rowDisabled, rowNotes, ruleDescription, setDraftValue, themePatchFrom, themePreferenceChanged, treeRows, unsavedSettings, validateDraft, type OptionsDraft, type SettingRow
} from '../src/renderer/src/settings/options-form'
import { FORMAT_RULES, FORMAT_RULE_UI_BY_KEY } from '../src/shared/formatting'
import { highlightParts, normalizeQuery, searchAllOptions, searchPages } from '../src/renderer/src/settings/search'
import { defaultThemePreference } from '../src/shared/theme/format'
import { scriptingOptionKeys } from '../src/shared/scripting/options'
import { defaultSettings, settingDef, settingDefs, settingPages, settingsLimits, type SettingDef, type SettingKey, type SettingsValues } from '../src/shared/settings/catalog'

const draft: OptionsDraft = draftFrom(defaultSettings)
const scripting = (value: OptionsDraft) => pageForm('objectExplorer.scripting', value, 'win32').groups.flatMap(group => group.rows)
const row = (value: OptionsDraft, key: string): SettingRow => scripting(value).find(item => item.key === 'objectExplorer.scripting.' + key)!
const set = (value: OptionsDraft, key: string, text: string) => setDraftValue(value, key as SettingKey, text)
const versionRows = ['targetEngineEdition', 'targetEngineType', 'targetServerVersion'].map(key => 'objectExplorer.scripting.' + key)
const fixture = (patch: Partial<SettingDef> & Pick<SettingDef, 'key'>): SettingDef =>
  ({ page: 'environment.general', label: 'Fixture', description: 'A fixture.', type: 'boolean', default: false, ...patch }) as SettingDef

describe('Options page tree', () => {
  it('shows top-level categories collapsed, and a category\'s children once expanded', () => {
    expect(treeRows(new Set()).map(row => row.page.title)).toEqual(['Environment', 'Text Editor', 'Query Execution', 'Query Results', 'SQL Server Object Explorer', 'Activity Monitor', 'SQL Server Integration Services'])
    const open = treeRows(new Set(['textEditor', 'textEditor.transactSql']))
    expect(open.map(row => `${row.level}:${row.page.title}:${row.expandable ? row.expanded : '-'}`)).toEqual([
      '1:Environment:false', '1:Text Editor:true', '2:General:-', '2:Editor Tab and Status Bar:-', '2:Transact-SQL:true', '3:General:-', '3:IntelliSense:-', '3:Tabs:-', '2:GoogleSQL:false', '2:Monaco Advanced:-', '2:SQL Formatting:-', '2:Query Hints:false', '1:Query Execution:false', '1:Query Results:false', '1:SQL Server Object Explorer:false', '1:Activity Monitor:-', '1:SQL Server Integration Services:false'
    ])
  })
  it('shows a category\'s first page when it is selected, with the path to it expanded', () => {
    expect(firstPage('queryExecution')).toBe('queryExecution.general')
    expect(firstPage('queryExecution.sqlServer')).toBe('queryExecution.sqlServer.general')
    expect(firstPage('textEditor.transactSql')).toBe('textEditor.transactSql.general')
    expect(firstPage('objectExplorer.scripting')).toBe('objectExplorer.scripting')
    // A top-level category selects its first child page; a top-level leaf page is its own first page.
    expect(firstPage('integrationServices')).toBe('integrationServices.general')
    expect(firstPage('activityMonitor')).toBe('activityMonitor')
    expect(ancestorIds('queryExecution.sqlServer.general')).toEqual(['queryExecution', 'queryExecution.sqlServer'])
  })
})

describe('Options search', () => {
  it('filters the tree to matching pages and their ancestors, matching labels case-insensitively', () => {
    const found = searchPages('  TIME-out ', 'win32')!
    expect(found.pages).toEqual(['queryExecution.sqlServer.general'])
    expect(treeRows(new Set(), found.shown).map(row => row.page.title)).toEqual(['Query Execution', 'SQL Server', 'General'])
    expect(highlightParts('Execution Time-Out', ' TIME-out')).toEqual([{ text: 'Execution ', match: false }, { text: 'Time-Out', match: true }])
  })
  it('matches descriptions, keywords, page paths, the theme note and the Shortcuts page\'s words', () => {
    expect(searchPages('waits indefinitely', 'win32')!.pages).toEqual(['queryExecution.sqlServer.general'])
    expect(searchPages('csv', 'win32')!.pages).toEqual(['queryResults.sqlServer.grid'])
    expect(searchPages('transact-sql', 'win32')!.pages).toEqual(['textEditor.transactSql.general', 'textEditor.transactSql.intelliSense', 'textEditor.transactSql.tabs', 'textEditor.monacoAdvanced'])
    expect(searchPages('color theme', 'win32')!.pages).toContain('environment.general')
    // SSMS calls the page Keyboard; it also answers to Visual Studio Code's and other tools' words, and to mouse gestures.
    for (const word of ['shortcut', 'keybinding', 'hotkey', 'keymap', 'chord'])
      expect(searchPages(word, 'win32')!.pages, word).toEqual(['environment.shortcuts'])
    expect(searchPages('mapping', 'win32')!.pages).toEqual([
      'environment.shortcuts', 'textEditor.queryHints.inline', 'textEditor.queryHints.appearance',
      'textEditor.queryHints.sqlserver', 'textEditor.queryHints.bigquery'
    ])
    // The execution plan outline setting also describes its keyboard support.
    expect(searchPages('Keyboard', 'win32')!.pages).toEqual(['environment.shortcuts', 'queryResults.sqlServer.grid'])
    // Text Editor › General has a mouse gesture setting too.
    expect(searchPages('mouse', 'win32')!.pages).toEqual(['environment.shortcuts', 'textEditor.general'])
    expect(searchPages('gesture', 'win32')!.pages).toEqual(['environment.shortcuts', 'textEditor.general', 'textEditor.queryHints.general'])
    expect(searchPages('follow active query', 'win32')!.pages).toEqual(['environment.objectExplorer'])
    // The result limits answer to the words their labels and the grid's strip use, shortened as people type them.
    for (const words of ['max rows', 'row limit', 'rows kept', 'max result sets', 'result set limit', 'result memory limit', 'discard'])
      expect(searchPages(words, 'win32')!.pages, words).toEqual(['queryResults.sqlServer.grid'])
    // Two memories have a limit: results', and the Search Objects index's.
    expect(searchPages('memory limit', 'win32')!.pages).toEqual(['queryResults.sqlServer.grid', 'objectExplorer.commands'])
    expect(searchPages('index memory', 'win32')!.pages).toEqual(['objectExplorer.commands'])
    // Live Data (Fleet), Query History, SQL Server grid, and BigQuery's window cache all have storage/memory/statement budgets.
    expect(searchPages('budget', 'win32')!.pages).toEqual(['environment.liveData', 'environment.queryHistory', 'queryResults.sqlServer.grid', 'queryResults.bigQuery.results'])
  })
  it('finds what a page shows besides its settings, with a row that opens the page', () => {
    const only = (text: string) => { const pages = searchAllOptions(text, 'win32')!.pages; expect(pages, text).toHaveLength(1); return pages[0] }
    const formatting = only('keyword case')
    expect(formatting).toMatchObject({ page: { id: 'textEditor.sqlFormatting' }, settings: [], opensPage: true })
    expect(formatting.contents).toContain('Keyword Case')
    expect(formatting.count).toBe(formatting.contents.length)
    for (const rule of FORMAT_RULES) {
      const label = FORMAT_RULE_UI_BY_KEY[rule.key].label
      expect(searchAllOptions(label, 'win32')!.pages.find(item => item.page.id === 'textEditor.sqlFormatting')?.contents, label).toContain(label)
    }
    expect(only('leading comma').contents).toEqual(['Comma Position'])
    // The page's own commands and choices beside its rules, as it names them.
    for (const [text, contents] of [['detect style', 'Formatting profiles'], ['import profile', 'Formatting profiles'], ['new profile', 'Formatting profiles'], ['duplicate profile', 'Formatting profiles'], ['rename profile', 'Formatting profiles'], ['extends', 'Formatting profiles'],
      ['folder trust', 'Folder Trust'], ['.varia-format.json', 'Folder Trust'], ['rule classes', 'Rule classes in this profile'], ['scoped formatting', 'Scoped formatting defaults'], ['formatting report', 'Live Preview'], ['apply to query', 'Live Preview']]) {
      expect(only(text), text).toMatchObject({ page: { id: 'textEditor.sqlFormatting' }, opensPage: true })
      expect(only(text).contents, text).toContain(contents)
    }
    expect(only('clear history')).toMatchObject({ page: { id: 'environment.queryHistory' }, contents: ['Clear History'], opensPage: true })
    expect(only('proxy password')).toMatchObject({ page: { id: 'environment.network' }, contents: ['Proxy sign-in'], opensPage: true })
    expect(only('pairing')).toMatchObject({ page: { id: 'integrationServices.remoteHost' }, contents: ['Live pairing code & host fingerprint', 'Paired clients'], count: 2 })
    expect(searchPages('create custom theme', 'win32')!.pages).toEqual(['environment.general'])
    // What the theme cards, the Shortcuts toolbar, the tab styles, the previews and the hint sections are called there.
    for (const [text, page] of [['follow system', 'environment.general'], ['mapping scheme', 'environment.shortcuts'], ['record keys', 'environment.shortcuts'], ['conflicts', 'environment.shortcuts'], ['unbound', 'environment.shortcuts'],
      ['bottom bar', 'textEditor.editorTabAndStatusBar'], ['classic bold', 'textEditor.editorTabAndStatusBar'], ['theme accent', 'textEditor.editorTabAndStatusBar'], ['left accent bar width', 'textEditor.editorTabAndStatusBar'],
      ['customize a hint', 'textEditor.queryHints.appearance'], ['label defaults', 'textEditor.queryHints.appearance'], ['hint to customize', 'textEditor.queryHints.appearance']]) expect(searchPages(text, 'win32')!.pages, text).toContain(page)
    expect(searchPages('live preview', 'win32')!.pages).toEqual(['textEditor.editorTabAndStatusBar', 'textEditor.monacoAdvanced', 'textEditor.sqlFormatting'])
    // Found by its name or its description alone, a page with no settings still has something to open.
    for (const text of ['remote execution host', 'SSIS installed on a Windows', 'mTLS']) expect(searchAllOptions(text, 'win32')!.pages.find(item => item.page.id === 'integrationServices.remoteHost'), text).toMatchObject({ settings: [], opensPage: true })
    // Off Windows that page has only a note, which its name still finds.
    expect(searchPages('pairing', 'darwin')!.pages).toEqual([])
    expect(searchPages('remote execution host', 'darwin')!.pages).toContain('integrationServices.remoteHost')
    // A page that lists its settings needs no such row.
    expect(only('time-out')).toMatchObject({ contents: [], opensPage: false })
  })
  it('finds nothing for text nothing has, and filters nothing for an empty query', () => {
    expect(searchPages('zzz-no-such-setting', 'win32')).toEqual({ pages: [], shown: new Set() })
    expect(searchPages('   ', 'win32')).toBeUndefined()
    expect(normalizeQuery('x'.repeat(settingsLimits.searchChars + 10))).toHaveLength(settingsLimits.searchChars)
  })
  it('never matches a setting Options does not show on this platform, or a hidden one', () => {
    const defs = [fixture({ key: 'fixture.mac', label: 'Unicorn option', platforms: ['darwin'] }), fixture({ key: 'fixture.hidden', label: 'Unicorn hidden', hidden: true })]
    expect(searchPages('unicorn', 'win32', defs)!.pages).toEqual([])
    expect(searchPages('unicorn', 'darwin', defs)!.pages).toEqual(['environment.general'])
  })
})

describe('Options pages', () => {
  it('lists the Scripting page\'s four categories and 36 rows in the docs page\'s order', () => {
    const groups = pageForm('objectExplorer.scripting', draft, 'win32').groups
    expect(groups.map(group => [group.label, group.rows.length])).toEqual([
      ['General scripting options', 6], ['Object scripting options', 7], ['Table/View options', 19], ['Version options', 4]
    ])
    expect(scripting(draft).map(item => item.key)).toEqual(scriptingOptionKeys.map(key => 'objectExplorer.scripting.' + key))
    expect(row(draft, 'scriptUseDatabase')).toMatchObject({ value: 'true', choices: [{ value: 'true', label: 'True' }, { value: 'false', label: 'False' }], changed: false, disabled: false })
    expect(row(draft, 'targetServerVersion').choices?.map(choice => choice.value)).toEqual(['130', '140', '150', '160', '170'])
  })
  it('marks exactly the values that differ from their defaults, which a property grid shows in bold', () => {
    expect(scripting(draft).filter(item => item.changed)).toEqual([])
    let next = set(draft, 'objectExplorer.scripting.scriptUseDatabase', 'false')
    next = set(next, 'objectExplorer.scripting.targetServerVersion', '130')
    expect(scripting(next).filter(item => item.changed).map(item => item.key)).toEqual(['objectExplorer.scripting.scriptUseDatabase', 'objectExplorer.scripting.targetServerVersion'])
    expect(row(set(next, 'objectExplorer.scripting.scriptUseDatabase', 'true'), 'scriptUseDatabase').changed).toBe(false)
  })
  it('greys rows while a disabledWhen setting is True or an enabledBy setting is False', () => {
    const greyed = (value: OptionsDraft) => scripting(value).filter(item => item.disabled).map(item => item.key)
    expect(greyed(draft)).toEqual(versionRows)
    expect(greyed(set(draft, 'objectExplorer.scripting.matchSourceSettings', 'false'))).toEqual([])
    const interval = fixture({ key: 'environment.fixtureInterval', enabledBy: 'objectExplorer.scripting.matchSourceSettings' })
    const withInterval = { ...draft, [interval.key]: interval.default } as OptionsDraft
    expect(rowDisabled(interval, withInterval)).toBe(false)
    expect(rowDisabled(interval, set(withInterval, 'objectExplorer.scripting.matchSourceSettings', 'false'))).toBe(true)
  })
  it('renders a provider page\'s note first, then its own settings; hides hidden settings and other platforms\'', () => {
    const defs = [fixture({ key: 'environment.everywhere' }), fixture({ key: 'environment.mac', platforms: ['darwin'] }), fixture({ key: 'environment.hidden', hidden: true })]
    const general = pageForm('environment.general', draft, 'win32', defs)
    expect(general.provider).toBe('theme')
    expect(general.groups.flatMap(group => group.rows.map(item => item.key))).toEqual(['environment.everywhere'])
    expect(pageForm('environment.general', draft, 'darwin', defs).groups.flatMap(group => group.rows.map(item => item.key))).toEqual(['environment.everywhere', 'environment.mac'])
    expect(pageForm('textEditor.transactSql.tabs', draft, 'win32').groups.map(group => group.label)).toEqual(['Tab'])
  })
  it('lays a sectioned page out in its sections\' order, whatever the catalogue\'s, and leaves out sections with no rows', () => {
    const page = 'queryResults.sqlServer.grid'
    const defs = [fixture({ key: 'queryResults.plan', page, group: 'Execution plan' }), fixture({ key: 'queryResults.display', page, group: 'Grid display' }), fixture({ key: 'queryResults.display2', page, group: 'Grid display' })]
    const groups = pageForm(page, draft, 'win32', defs).groups
    expect(groups.map(group => group.label)).toEqual(['Grid display', 'Execution plan'])
    expect(groups.map(group => group.rows.map(row => row.key))).toEqual([['queryResults.display', 'queryResults.display2'], ['queryResults.plan']])
    expect(groups[0].description).toBe('How results look in the grid.')
  })
  it('finds settings by their section and by their full name outside it', () => {
    expect(searchPages('limits and memory', 'win32')!.pages).toEqual(['queryResults.sqlServer.grid'])
    expect(searchPages('show execution plan outline', 'win32')!.pages).toEqual(['queryResults.sqlServer.grid'])
  })
  it('sets values only from a row\'s own choices, and keeps an integer field\'s text until OK checks it', () => {
    expect(set(draft, 'textEditor.sql.wordWrap', 'true')['textEditor.sql.wordWrap']).toBe(true)
    for (const [key, text] of [['textEditor.sql.wordWrap', 'True'], ['textEditor.sql.tabs', 'both'], ['textEditor.unknown', 'true']] as const) expect(set(draft, key, text), `${key} ${text}`).toBe(draft)
    expect(set(draft, 'textEditor.sql.tabSize', ' 2 ')['textEditor.sql.tabSize']).toBe(2)
    expect(set(draft, 'textEditor.sql.tabSize', '2.5')['textEditor.sql.tabSize']).toBe('2.5')
    expect(set(draft, 'textEditor.sql.tabSize', '')['textEditor.sql.tabSize']).toBe('')
  })
  it('resets only the shown page, in the draft', () => {
    let next = set(draft, 'textEditor.sql.tabSize', '2')
    next = set(next, 'queryExecution.executionTimeout', '7')
    const reset = resetPage(next, 'textEditor.transactSql.tabs', 'win32')
    expect(reset['textEditor.sql.tabSize']).toBe(4)
    expect(reset['queryExecution.executionTimeout']).toBe(7)
    expect(next['textEditor.sql.tabSize']).toBe(2)
  })
})

describe('Options OK', () => {
  it('identifies malformed environment rules on the safety field, accepting mixed case and presets', () => {
    const key = 'queryExecution.safety.customEnvironmentRules'
    for (const [text, problem] of [
      ['Production=productionLike; Staging', /Staging/],
      ['Production=dmlUnscoped; Production=destructiveDdl', /Rule 2 repeats Production/],
      ['Production=destructiveDdl; prod=off', /Rule 2 repeats Production/],
      ['QA=allWrites; Test=off; qa=off', /Rule 3 repeats QA/],
      ['Production=destructiveDdl,misspelled', /misspelled/],
      ['Production=', /Production/],
      ['=allWrites', /tag/i],
      ['Production=dynamicSql,,unparsed', /Production/]
    ] as const) {
      const result = validateDraft(set(draft, key, text))
      expect(result).toEqual({ ok: false, errors: [{ key, page: 'queryExecution.safety', message: expect.stringMatching(problem) }] })
    }
    expect(validateDraft(set(draft, key, 'Production=destructiveDDL,DMLunscoped; QA=ProductionLike; Staging=destructiveOnly')).ok).toBe(true)
  })

  it('names the bounds of an integer that is empty, not whole or out of range, first invalid field first in tree order', () => {
    let next = set(draft, 'objectExplorer.selectTopRows', '0')
    next = set(next, 'queryExecution.executionTimeout', '99999')
    next = set(next, 'textEditor.sql.tabSize', '')
    const result = validateDraft(next)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors).toEqual([
      { key: 'textEditor.sql.tabSize', page: 'textEditor.transactSql.tabs', message: 'Enter a whole number from 1 to 60.' },
      { key: 'queryExecution.executionTimeout', page: 'queryExecution.sqlServer.general', message: 'Enter a whole number from 0 to 86,400.' },
      { key: 'objectExplorer.selectTopRows', page: 'objectExplorer.commands', message: 'Enter a whole number from 1 to 2,147,483,647.' }
    ])
    expect(validateDraft(set(draft, 'textEditor.sql.indentSize', '1.5')).ok).toBe(false)
    expect(validateDraft(draft)).toEqual({ ok: true, values: draft })
    // Areas registered out of tree order (a later area's pages early in the tree) still report in tree order.
    const reversed = [...settingDefs].reverse()
    const late = validateDraft(next, reversed)
    expect(late.ok ? [] : late.errors.map(error => error.key)).toEqual(['textEditor.sql.tabSize', 'queryExecution.executionTimeout', 'objectExplorer.selectTopRows'])
  })
  it('sends only the settings that differ from what main stored', () => {
    const stored: SettingsValues = { ...defaultSettings, 'textEditor.sql.wordWrap': true }
    let next = draftFrom(stored)
    expect(patchFrom(stored, next as SettingsValues)).toEqual({})
    next = set(next, 'textEditor.sql.wordWrap', 'false')
    next = set(next, 'queryExecution.executionTimeout', '7')
    expect(patchFrom(stored, next as SettingsValues)).toEqual({ 'textEditor.sql.wordWrap': false, 'queryExecution.executionTimeout': 7 })
  })
  it('follows settings changed outside Options while it is open, keeping the rows the user changed, so OK puts nothing back', () => {
    const before = draftFrom({ ...defaultSettings })
    let draft = set(before, 'queryExecution.executionTimeout', '7')
    // Alt+Z in the main window turns word wrap on, and something else changes the time-out the user has edited.
    const after = draftFrom({ ...defaultSettings, 'textEditor.sql.wordWrap': true, 'queryExecution.executionTimeout': 30 })
    draft = followValues(draft, before, after)
    expect(draft['textEditor.sql.wordWrap']).toBe(true)
    expect(draft['queryExecution.executionTimeout']).toBe(7)
    expect(patchFrom(after as SettingsValues, draft as SettingsValues)).toEqual({ 'queryExecution.executionTimeout': 7 })
    // Nothing changed outside: the same draft comes back.
    expect(followValues(draft, after, after)).toBe(draft)
  })
  it('notes the numbers a setting takes, with their unit, and when a change applies', () => {
    expect(rowNotes(settingDef('environment.autoRecover.keepDays'))).toEqual(['Allowed: 1 to 90 days.'])
    expect(rowNotes(settingDef('queryExecution.executionTimeout'))).toEqual(['Allowed: 0 to 86,400 seconds.', 'Applies to the next execution.'])
    expect(rowNotes(settingDef('queryExecution.stopOnError'))).toEqual(['Applies to the next execution.'])
    expect(rowNotes(settingDef('textEditor.sql.wordWrap'))).toEqual([])
    expect(rowNotes(settingDef('textEditor.editorTab.inactiveTabOpacity'))).toEqual(['Allowed: 45 to 100%.'])
    expect(rowNotes(settingDef('queryResults.grid.memoryLimitGiB'))).toEqual(['Allowed: 0 to 1,024 GiB.'])
    expect(rowNotes(settingDef('queryResults.grid.maxRows'))).toEqual(['Allowed: 0 to 2,147,483,647.', 'Applies to the next execution.'])
  })
})

describe('the description pane on SQL Formatting', () => {
  it('says what a rule does, its class, its dialect and the numbers it takes', () => {
    expect(ruleDescription('maxLineWidth')).toEqual({ title: 'Max Line Width', text: expect.stringContaining('line length'), notes: ['Layout rule.', 'Allowed: 40 to 240 cols.'] })
    for (const rule of FORMAT_RULES) expect(ruleDescription(rule.key).text, rule.key).not.toBe('')
    expect(ruleDescription(FORMAT_RULES.find(rule => rule.dialects.length === 1 && rule.dialects[0] === 'tsql')!.key).notes).toContain('T-SQL only.')
  })
})

describe('Options pages', () => {
  it('draws every settings page as the same form, with the unit of each memory and disk limit', () => {
    expect(settingPages.flatMap(page => 'layout' in page && page.layout !== 'form' ? [page.id] : [])).toEqual(['environment.shortcuts'])
    for (const key of ['objectExplorer.search.memoryLimitMiB', 'objectExplorer.search.diskLimitMiB'] as const) expect(rowNotes(settingDef(key))[0]).toMatch(/ MiB\.$/)
  })
})

describe('Options v2 search, reset, rail clamping and Apply/theme commit', () => {
  it('searches all visible Options pages with grouped breadcrumbs, theme/shortcuts hits and platform filtering', () => {
    expect(searchAllOptions('   ', 'win32')).toBeUndefined()
    const timeout = searchAllOptions('time-out', 'win32')!
    expect(timeout.pages.map(entry => entry.page.id)).toEqual(['queryExecution.sqlServer.general'])
    expect(timeout.pages[0]?.path).toBe('Query Execution › SQL Server › General')
    expect(timeout.totalMatches).toBeGreaterThan(0)
    expect(timeout.shown).toEqual(new Set(['queryExecution', 'queryExecution.sqlServer', 'queryExecution.sqlServer.general']))

    const theme = searchAllOptions('color theme', 'win32')!
    expect(theme.pages.find(entry => entry.page.id === 'environment.general')?.matchTheme).toBe(true)
    const keys = searchAllOptions('shortcut', 'win32')!
    expect(keys.pages.find(entry => entry.page.id === 'environment.shortcuts')?.matchShortcuts).toBe(true)

    // Matching by page path ("Environment") includes both Shortcuts and General's Color theme section with matching counts.
    const env = searchAllOptions('Environment', 'win32')!
    const envShortcuts = env.pages.find(entry => entry.page.id === 'environment.shortcuts')
    const envGeneral = env.pages.find(entry => entry.page.id === 'environment.general')
    expect(envShortcuts).toMatchObject({ matchShortcuts: true, count: 1 })
    expect(envGeneral?.matchTheme).toBe(true)
    expect(envGeneral?.count).toBe((envGeneral?.settings.length ?? 0) + 1)
    // Matching a specific setting on Environment › General does not drag in ThemeSection.
    const motion = searchAllOptions('reduce motion', 'win32')!
    expect(motion.pages.find(entry => entry.page.id === 'environment.general')?.matchTheme).toBe(false)

    const defs = [fixture({ key: 'fixture.mac', label: 'Unicorn option', platforms: ['darwin'] }), fixture({ key: 'fixture.hidden', label: 'Unicorn hidden', hidden: true })]
    expect(searchAllOptions('unicorn', 'win32', defs)?.pages).toEqual([])
    expect(searchAllOptions('unicorn', 'darwin', defs)?.pages).toHaveLength(1)
  })

  it('resets a single setting and tracks unsaved and pending counts', () => {
    let next = set(draft, 'queryExecution.executionTimeout', '30')
    next = set(next, 'textEditor.sql.wordWrap', 'true')
    expect(unsavedSettings(next, draft, 'win32').map(def => def.key)).toEqual(['textEditor.sql.wordWrap', 'queryExecution.executionTimeout'])
    // Saved values that differ from their defaults are not unsaved edits; an edit back to the saved value is none either.
    expect(unsavedSettings(next, next, 'win32')).toEqual([])
    expect(unsavedSettings(set(next, 'textEditor.sql.wordWrap', 'false'), next, 'win32').map(def => def.key)).toEqual(['textEditor.sql.wordWrap'])
    expect(unsavedSettings(set(set(next, 'textEditor.sql.wordWrap', 'false'), 'textEditor.sql.wordWrap', 'true'), next, 'win32')).toEqual([])
    expect(pendingSettingsCount(defaultSettings, next)).toBe(2)

    const singleReset = resetSetting(next, 'queryExecution.executionTimeout')
    expect(singleReset['queryExecution.executionTimeout']).toBe(defaultSettings['queryExecution.executionTimeout'])
    expect(singleReset['textEditor.sql.wordWrap']).toBe(true)
    expect(resetSetting(singleReset, 'queryExecution.executionTimeout')).toBe(singleReset)
    expect(pendingSettingsCount(defaultSettings, singleReset)).toBe(1)
  })

  it('follows a stored theme change field by field, keeping what the user changed in the dialog', () => {
    const base = defaultThemePreference
    // Create Custom Theme selects its starter in the store while the user has an unapplied Mode change here.
    const draft = { ...base, mode: 'light' as const }, stored = { ...base, darkTheme: 'custom-theme' }
    const followed = followTheme(draft, base, stored)
    expect(followed).toEqual({ ...base, mode: 'light', darkTheme: 'custom-theme' })
    expect(themePatchFrom(stored, followed)).toEqual({ mode: 'light' })
    // A field the user changed keeps the user's choice; an untouched draft follows the store whole; no change keeps the draft itself.
    expect(followTheme({ ...base, darkTheme: 'mine' }, base, stored).darkTheme).toBe('mine')
    expect(followTheme(base, base, stored)).toEqual(stored)
    expect(followTheme(draft, base, base)).toBe(draft)
  })

  it.each(['dark', 'light', 'system'] as const)('lets an explicit %s choice replace only the pending mode, even if stored already', mode => {
    const base = defaultThemePreference
    const palettes = { darkTheme: 'mine-dark', lightTheme: 'mine-light' }
    const draft = { ...base, ...palettes, mode: mode === 'light' ? 'system' as const : 'light' as const }
    const stored = { ...base, mode }
    const followed = followTheme(draft, base, stored, true)
    expect(followed).toEqual({ ...stored, ...palettes })
    expect(themePatchFrom(stored, followed)).toEqual(palettes)
    expect(followTheme(draft, base, stored)).toBe(draft)
  })

  it('computes theme preference diffs and saves theme patches through commitOptions', async () => {
    const edited = { ...defaultThemePreference, mode: 'light' as const }
    expect(themePreferenceChanged(defaultThemePreference, edited)).toBe(true)
    expect(themePatchFrom(defaultThemePreference, defaultThemePreference)).toBeUndefined()
    expect(themePatchFrom(defaultThemePreference, edited)).toEqual({ mode: 'light' })

    const calls: string[] = []
    const ok = await commitOptions({
      update: async () => { calls.push('update') },
      saveTheme: async patch => { calls.push(`theme:${patch.mode}`) },
      saveShortcuts: async () => ({ ok: true, value: { revision: 1 } })
    }, { 'textEditor.sql.wordWrap': true }, undefined, { themePatch: { mode: 'light' } })
    expect(ok).toEqual({ ok: true })
    expect(calls).toEqual(['update', 'theme:light'])

    const fail = await commitOptions({
      update: async () => {},
      saveTheme: async () => { throw new Error('disk full') },
      saveShortcuts: async () => ({ ok: true, value: { revision: 1 } })
    }, {}, undefined, { themePatch: { mode: 'light' } })
    expect(fail).toEqual({ ok: false, stage: 'theme', message: 'disk full' })
  })

  it('clamps navigation rail widths within 180..340 px and 42% of the dialog width', () => {
    expect(clampOptionsRailWidth(100, 960)).toBe(180)
    expect(clampOptionsRailWidth(260, 960)).toBe(260)
    expect(clampOptionsRailWidth(500, 960)).toBe(340)
    expect(clampOptionsRailWidth(340, 640)).toBe(269)
    expect(clampOptionsRailWidth(Number.NaN, 960)).toBe(224)
  })

  it('picks the first matching page under a category when filtered (UI-126)', () => {
    const found = searchAllOptions('word wrap', 'win32')!
    expect(firstPage('textEditor', found.shown)).toBe('textEditor.transactSql.general')
    expect(firstPage('textEditor')).toBe('textEditor.general')
    expect(firstPage('textEditor', new Set())).toBe('textEditor.general')
  })

  it('greys proxy fields and word wrap column when the controlling choice switches them off (UI-141)', () => {
    const row = (page: string, key: string, overrides: Partial<OptionsDraft> = {}) =>
      pageForm(page, { ...draftFrom(defaultSettings), ...overrides }, 'win32').groups.flatMap(g => g.rows).find(r => r.key === key)!

    // Word wrap column is disabled on Viewport edge ('on'), enabled on At wrap column and Bounded.
    expect(row('textEditor.monacoAdvanced', 'textEditor.monaco.wordWrapColumn', { 'textEditor.monaco.wordWrapMode': 'on' }).disabled).toBe(true)
    expect(row('textEditor.monacoAdvanced', 'textEditor.monaco.wordWrapColumn', { 'textEditor.monaco.wordWrapMode': 'wordWrapColumn' }).disabled).toBe(false)
    expect(row('textEditor.monacoAdvanced', 'textEditor.monaco.wordWrapColumn', { 'textEditor.monaco.wordWrapMode': 'bounded' }).disabled).toBe(false)

    // Proxy server and Bypass proxy for are disabled while Proxy and every Per use route are Automatic/None.
    for (const key of ['environment.network.proxyServer', 'environment.network.proxyBypass']) {
      expect(row('environment.network', key, { 'environment.network.proxy': 'automatic' }).disabled, `${key} automatic`).toBe(true)
      expect(row('environment.network', key, { 'environment.network.proxy': 'none' }).disabled, `${key} none`).toBe(true)
      expect(row('environment.network', key, { 'environment.network.proxy': 'manual' }).disabled, `${key} manual`).toBe(false)
      // Enabled when a single Per use route selects 'manual', even with Proxy on Automatic.
      expect(row('environment.network', key, { 'environment.network.proxy': 'automatic', 'environment.network.updates': 'manual' }).disabled, `${key} updates manual`).toBe(false)
      expect(row('environment.network', key, { 'environment.network.proxy': 'automatic', 'environment.network.bigQuery': 'manual' }).disabled, `${key} bigQuery manual`).toBe(false)
      // Disabled when Proxy is manual but every Per use route overrides it to Automatic or None.
      expect(row('environment.network', key, {
        'environment.network.proxy': 'manual',
        'environment.network.bigQuery': 'none',
        'environment.network.bigQueryStorage': 'automatic',
        'environment.network.entra': 'none',
        'environment.network.updates': 'automatic'
      }).disabled, `${key} all overridden`).toBe(true)
    }

    // A value that cannot be saved keeps its field open, whatever the controlling choice.
    expect(row('textEditor.monacoAdvanced', 'textEditor.monaco.wordWrapColumn', { 'textEditor.monaco.wordWrapMode': 'on', 'textEditor.monaco.wordWrapColumn': 10 }).disabled).toBe(false)
    expect(row('environment.network', 'environment.network.proxyServer', { 'environment.network.proxyServer': 'http://u@x' }).disabled).toBe(false)
  })
})
