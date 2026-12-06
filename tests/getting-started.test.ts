import { describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { commandIds } from '../src/shared/commands/catalog'
import { defaultRules, resolveKeybinding, type Platform } from '../src/shared/commands/keybindings'
import { gestureIds } from '../src/shared/commands/gestures'
import { guideIds, guideMetadata, isGuideId, matchingGuides } from '../src/shared/help/catalog'
import { lessonCommand, lessonShortcut, settingValueLabel } from '../src/shared/help/references'
import { defaultSettings, settingKeys } from '../src/shared/settings/catalog'
import { defaultTierBDisplayName } from '../src/shared/ssis-studio/scripts'
import { HelpService } from '../src/renderer/src/help/HelpService'
import HelpDocument, { guideLoaders } from '../src/renderer/src/help/HelpDocument'
import { GuideAction } from '../src/renderer/src/help/References'
import { BigQueryResultsSample, MultiServerSample, SsisStudioWorkflowSample, bigQuerySampleResidence, bigQuerySampleResults, multiServerSampleOutcome, ssisStudioSampleSummary } from '../src/renderer/src/help/Samples'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { documentFixture } from './fixtures/documents'
import { workbenchFixture } from './fixtures/workbench'

describe('Getting Started registration and dependencies', () => {
  it('loads exactly one page per registry entry and validates real dependencies and section content', async () => {
    expect(Object.keys(guideLoaders).sort()).toEqual(guideIds.map(id => `./guides/${id}.tsx`).sort())
    const fixture = workbenchFixture()
    try {
      for (const id of guideIds) {
        const guide = guideMetadata(id)
        expect(new Set(guide.sections.map(section => section.id)).size).toBe(guide.sections.length)
        expect(guide.sections.some(section => section.id === 'related')).toBe(false)
        expect(guide.related.every(related => isGuideId(related) && related !== id)).toBe(true)
        expect(guide.commands.every(ref => commandIds.includes(ref.id))).toBe(true)
        expect(guide.settings.every(key => settingKeys.includes(key))).toBe(true)
        expect(guide.gestures.every(key => gestureIds.includes(key))).toBe(true)
        expect(guide.sourceAreas.every(path => existsSync(path))).toBe(true)
        fixture.help.open(id)
        const Page = (await guideLoaders[`./guides/${id}.tsx`]()).default
        const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(Page, { documentId: fixture.help.getSnapshot().documentId! }) }))
        for (const section of guide.sections) expect(html).toContain(section.title)
        expect(new Set([...html.matchAll(/data-help-command="([^"]+)" data-help-context="([^"]+)"/g)].map(match => `${match[1]}:${match[2]}`))).toEqual(new Set(guide.commands.map(ref => `${ref.id}:${ref.context}`)))
        for (const [, command] of html.matchAll(/data-help-action="([^"]+)"/g)) expect(guide.commands.some(ref => ref.id === command)).toBe(true)
        expect(new Set([...html.matchAll(/data-help-setting="([^"]+)"/g)].map(match => match[1]))).toEqual(new Set(guide.settings))
        expect(new Set([...html.matchAll(/data-help-gesture="([^"]+)"/g)].map(match => match[1]))).toEqual(new Set(guide.gestures))
        expect(html).not.toMatch(/<iframe|<script|contenteditable|type="password"/)
      }
      expect(fixture.api.execute).not.toHaveBeenCalled()
    } finally { fixture.dispose() }
  })
  it('searches all words across guide metadata and refuses inherited/unknown route names', () => {
    expect(matchingGuides('copy headers')).toEqual(['results'])
    expect(matchingGuides('  ENTRA ')).toEqual(['connect'])
    expect(matchingGuides('gcloud key file')).toEqual(['bigquery'])
    expect(matchingGuides('cross-engine')).toEqual(['multi-server-query'])
    expect(matchingGuides('ispac column lineage')).toEqual(['ssis-studio'])
    expect(matchingGuides('blueprint data viewer')).toEqual(['ssis-studio'])
    expect(matchingGuides('environment matrix semantic diff')).toEqual(['ssis-studio'])
    expect(matchingGuides('gantt linter')).toEqual(['ssis-studio'])
    expect(matchingGuides('not-a-feature')).toEqual([])
    expect(matchingGuides('')).toEqual(guideIds)
    for (const value of ['constructor', '__proto__', '../connect', 'connect'.repeat(1000), null]) expect(isGuideId(value)).toBe(false)
  })
})

describe('BigQuery results sample', () => {
  it('keeps the residence rule of each Keep results option for the fictional sizes', () => {
    const [small, medium, large] = bigQuerySampleResults.map(result => result.mb)
    expect([small, medium, large].map(mb => bigQuerySampleResidence('automatic', mb))).toEqual(['memory', 'windowed', 'windowed'])
    expect([small, medium, large].map(mb => bigQuerySampleResidence('memory', mb))).toEqual(['memory', 'memory', 'truncated'])
    expect([small, medium, large].map(mb => bigQuerySampleResidence('windowed', mb))).toEqual(['windowed', 'windowed', 'windowed'])
  })
  it('follows the applied Keep results option and never calls the backend', () => {
    const render = (fixture: ReturnType<typeof workbenchFixture>) => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(BigQueryResultsSample) }))
    const automatic = workbenchFixture(), memory = workbenchFixture({ settings: { 'queryResults.bigQuery.residence': 'memory' } })
    try {
      // The default size is the middle one: too large to keep under Automatic, but it fits the free memory to load.
      expect(render(automatic)).toContain('Windowed in BigQuery')
      expect(render(automatic)).toContain('Load into memory fits')
      expect(render(automatic)).toContain('Automatically, by size')
      expect(render(memory)).toContain('Kept in memory: every result tool works')
      expect(render(memory)).toContain('Always in memory')
      expect(automatic.api.execute).not.toHaveBeenCalled()
    } finally { automatic.dispose(); memory.dispose() }
  })
})

describe('Multi-server query sample', () => {
  it('classifies every execution and read-only guard outcome branch cleanly', () => {
    expect(multiServerSampleOutcome({ provider: 'sqlserver', crossEngine: false, sql: 'SELECT 1;' }).outcome).toContain('Coordinated Transaction is available')
    expect(multiServerSampleOutcome({ provider: 'sqlserver', crossEngine: false, sql: 'DBCC CHECKDB;' }).outcome).toContain('non-transactional SQL Server statements')
    expect(multiServerSampleOutcome({ provider: 'bigquery', crossEngine: false, sql: 'CREATE VIEW v AS SELECT 1;' }).outcome).toContain('permanent BigQuery DDL')
    expect(multiServerSampleOutcome({ provider: 'bigquery', crossEngine: false, sql: 'CALL my_dataset.my_proc();' }).outcome).toContain('disabled for this BigQuery statement')
    expect(multiServerSampleOutcome({ provider: 'sqlserver', crossEngine: true, sql: 'SELECT 1;' })).toEqual({ tags: [], outcome: 'Read-only check passed: both dialect panes run together.' })
    expect(multiServerSampleOutcome({ provider: 'sqlserver', crossEngine: true, sql: 'DELETE FROM dbo.T;' }).outcome).toContain('1 violation on Line 1')
    expect(multiServerSampleOutcome({ provider: 'sqlserver', crossEngine: true, sql: 'DELETE FROM dbo.T;\nUPDATE dbo.T SET a = 1;' }).outcome).toContain('2 violations, first on Line 1')
  })
  it('renders real statement classification without executing queries or connecting', () => {
    const fixture = workbenchFixture()
    try {
      const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(MultiServerSample) }))
      expect(html).toContain('SQL Server DML + SELECT')
      expect(html).toContain('BigQuery permanent DDL')
      expect(html).toContain('Cross-Engine blocked write')
      expect(html).toContain('Coordinated Transaction is available')
      expect(fixture.api.execute).not.toHaveBeenCalled()
    } finally { fixture.dispose() }
  })
})

describe('SSIS Studio workflow sample', () => {
  it('describes Restricted Mode and Trusted Tier A / Tier B outcomes accurately', () => {
    expect(ssisStudioSampleSummary('restricted')).toMatchObject({ canInspectAndLint: true, canBuildAndDeploy: false })
    expect(ssisStudioSampleSummary('trustedTierA')).toMatchObject({ canInspectAndLint: true, canBuildAndDeploy: true })
    expect(ssisStudioSampleSummary('trustedTierA').scriptRuntime).toContain('4.7.2')
    expect(ssisStudioSampleSummary('trustedTierB')).toMatchObject({ canInspectAndLint: true, canBuildAndDeploy: true })
    expect(ssisStudioSampleSummary('trustedTierB').scriptRuntime).toContain(defaultTierBDisplayName)
  })
  it('follows ssisStudio.enabled setting and never calls the backend', () => {
    const enabled = workbenchFixture(), disabled = workbenchFixture({ settings: { 'ssisStudio.enabled': false } })
    try {
      const enabledHtml = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: enabled as unknown as Workbench, children: createElement(SsisStudioWorkflowSample) }))
      const disabledHtml = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: disabled as unknown as Workbench, children: createElement(SsisStudioWorkflowSample) }))
      expect(enabledHtml).toContain('Restricted Mode')
      expect(enabledHtml).toContain('Blocked until folder is trusted')
      expect(enabledHtml).toContain('Enable SSIS Studio workspace setting (On)')
      expect(disabledHtml).toContain('Enable SSIS Studio workspace setting (Off)')
      expect(enabled.api.execute).not.toHaveBeenCalled()
      expect(disabled.api.execute).not.toHaveBeenCalled()
    } finally { enabled.dispose(); disabled.dispose() }
  })
})

describe('contextual references', () => {
  it.each<Platform>(['win32', 'linux', 'darwin'])('uses effective rules in lesson focus on %s', platform => {
    const rules = defaultRules(platform)
    expect(lessonShortcut('query.execute', 'queryEditor', platform, rules)).toBe('F5')
    expect(lessonShortcut('query.execute', 'resultsGrid', platform, rules)).toBeUndefined()
    expect(lessonShortcut('output.copy', 'resultsGrid', platform, rules)).toBe(platform === 'darwin' ? '⌘C' : 'Ctrl+C')
    expect(lessonShortcut('output.goToResult1', 'resultsGrid', platform, rules)).toBe(platform === 'darwin' ? '⌘1' : 'Ctrl+1')
    expect(lessonShortcut('output.goToLastResult', 'resultsGrid', platform, rules)).toBe(platform === 'darwin' ? '⌘9' : 'Ctrl+9')
    // Alt+F5 moves between differences only in a comparison's grid.
    expect(lessonShortcut('output.compareNextDifference', 'comparisonGrid', platform, rules)).toBe(platform === 'darwin' ? '⌥F5' : 'Alt+F5')
    expect(lessonShortcut('output.compareNextDifference', 'resultsGrid', platform, rules)).toBeUndefined()
    expect(lessonShortcut('explorer.toggleMultiSelect', 'explorerServer', platform, rules)).toBe('Space')
    expect(lessonShortcut('explorer.toggleMultiSelect', 'queryEditor', platform, rules)).toBeUndefined()
    // In explorerServer, explorerServerFocus prevents explorer.peek's Space binding from matching, leaving Alt+F12.
    expect(lessonShortcut('explorer.peek', 'explorerServer', platform, rules)).toBe(platform === 'darwin' ? '⌥F12' : 'Alt+F12')
    const remappedExplorer = [...rules.filter(rule => rule.command !== 'explorer.toggleMultiSelect'), resolveKeybinding('explorer.toggleMultiSelect', { key: 'shift+space', when: 'explorerFocus && explorerHasSelection && explorerServerFocus' }, platform)!]
    expect(lessonShortcut('explorer.toggleMultiSelect', 'explorerServer', platform, remappedExplorer)).toBe(platform === 'darwin' ? '⇧Space' : 'Shift+Space')
    // A narrower explorerServer rule shadows a global Space rule.
    const globalSpace = resolveKeybinding('file.new', { key: 'space' }, platform)!
    const scopedSpace = resolveKeybinding('explorer.toggleMultiSelect', { key: 'space', when: 'explorerFocus && explorerServerFocus' }, platform)!
    expect(lessonShortcut('file.new', 'workbench', platform, [globalSpace, scopedSpace])).toBe('Space')
    expect(lessonShortcut('file.new', 'explorerServer', platform, [globalSpace, scopedSpace])).toBeUndefined()
    expect(lessonShortcut('query.execute', 'queryEditor', platform, rules.filter(rule => rule.command !== 'query.execute'))).toBeUndefined()
    const remapped = [...rules.filter(rule => rule.command !== 'query.execute'), resolveKeybinding('query.execute', { key: 'mod+shift+enter', when: 'editorFocus || queryBarFocus' }, platform)!]
    expect(lessonShortcut('query.execute', 'queryEditor', platform, remapped)).toBe(platform === 'darwin' ? '⇧⌘↩' : 'Ctrl+Shift+Enter')
    // SSIS Studio lesson contexts isolate SSIS-only shortcuts from SQL Workbench counterparts (Ctrl+Shift+F / Ctrl+F).
    expect(lessonShortcut('workspace.toggle', 'ssisStudio', platform, rules)).toBe(platform === 'darwin' ? '⇧⌘W' : 'Ctrl+Shift+W')
    expect(lessonShortcut('ssis.findInSolution', 'ssisStudio', platform, rules)).toBe(platform === 'darwin' ? '⇧⌘F' : 'Ctrl+Shift+F')
    expect(lessonShortcut('ssis.findAllReferences', 'ssisStudio', platform, rules)).toBe(platform === 'darwin' ? '⇧F12' : 'Shift+F12')
    expect(lessonShortcut('ssis.findInSolution', 'workbench', platform, rules)).toBeUndefined()
    expect(lessonShortcut('ssisDataViewer.find', 'ssisDataViewer', platform, rules)).toBe(platform === 'darwin' ? '⌘F' : 'Ctrl+F')
    expect(lessonShortcut('ssisDataViewer.find', 'resultsGrid', platform, rules)).toBeUndefined()
    expect(lessonShortcut('workbench.search', 'ssisStudio', platform, rules)).toBe(platform === 'win32' ? 'Ctrl+Q' : undefined)
  })
  it('suppresses global shortcuts shadowed by a narrower scope and respects native editor prefixes', () => {
    const queryRule = resolveKeybinding('query.execute', { key: 'f9', when: 'hasActiveDocument && activeDocumentIsText && activeDocumentIsQuery && hasConnection && backendReady' }, 'win32')!
    expect(lessonShortcut('query.execute', 'queryEditor', 'win32', [queryRule])).toBe('F9')
    expect(lessonShortcut('query.execute', 'resultsGrid', 'win32', [queryRule])).toBe('F9')
    expect(lessonShortcut('view.zoomIn', 'workbench', 'win32', defaultRules('win32'))).toBe('Ctrl+=')
    expect(lessonShortcut('edit.copy', 'resultsGrid', 'win32', defaultRules('win32'))).toBeUndefined()
    const global = resolveKeybinding('file.new', { key: 'f5' }, 'win32')!
    const scoped = resolveKeybinding('query.execute', { key: 'f5', when: 'editorFocus || queryBarFocus' }, 'win32')!
    expect(lessonShortcut('file.new', 'workbench', 'win32', [global, scoped])).toBe('F5')
    expect(lessonShortcut('file.new', 'queryEditor', 'win32', [global, scoped])).toBeUndefined()
    const chord = resolveKeybinding('query.execute', { key: 'mod+k mod+e', native: true, bridge: true }, 'win32')!
    const prefix = resolveKeybinding('file.new', { key: 'mod+k' }, 'win32')!
    expect(lessonShortcut('query.execute', 'queryEditor', 'win32', [prefix, chord])).toBe('Ctrl+K Ctrl+E')
    expect(lessonShortcut('file.new', 'queryEditor', 'win32', [prefix, chord])).toBeUndefined()
    expect(lessonShortcut('query.execute', 'workbench', 'win32', [chord])).toBeUndefined()
  })
  it('derives command paths, dynamic titles and setting values from the real catalogs', () => {
    expect(lessonCommand('query.execute', 'win32', defaultSettings)).toEqual({ title: 'Execute', path: 'Query › Execute' })
    expect(lessonCommand('output.copy', 'win32', defaultSettings).path).toBe('Results context menu › Copy')
    expect(lessonCommand('explorer.newMultiServerQuery', 'win32', defaultSettings).path).toBe('Object Explorer context menu › New Multi-Server Query')
    expect(lessonCommand('ssisStudio.compareGitDiff', 'win32', defaultSettings).path).toBe('SSIS Solution Explorer context menu › Compare with Git HEAD / Branch / PR…')
    expect(lessonCommand('ssisCanvas.attachDataViewer', 'win32', defaultSettings).path).toBe('SSIS Canvas context menu › Attach Data Viewer')
    expect(settingValueLabel('queryResults.grid.copyColumnHeaders', { ...defaultSettings, 'queryResults.grid.copyColumnHeaders': true })).toBe('On')
  })
})

describe('read-only guide document', () => {
  it('keeps guides available while the backend starts and follows real command availability for actions', async () => {
    const fixture = workbenchFixture()
    try {
      fixture.backend.receive({ status: 'starting', generation: 1 })
      expect(await fixture.commands.execute('help.gettingStarted', undefined, 'menu')).toBe(true)
      const render = () => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(GuideAction, { command: 'connection.connect', label: 'Open Connect dialog' }) }))
      expect(render()).toContain('disabled=""')
      expect(render()).toContain('The backend is still starting.')
      fixture.backend.receive({ status: 'ready', generation: 1, pid: 123, runtime: 'test', platform: 'linux' })
      expect(render()).not.toContain('disabled=')
      expect(fixture.api.execute).not.toHaveBeenCalled()
    } finally { fixture.dispose() }
  })
  it('reuses a tab, preserves same-route position, bounds search and clears on close without saving or SQL', async () => {
    const fixture = documentFixture(), focus = vi.fn(), help = new HelpService(fixture.documents, focus)
    try {
      help.open()
      const id = help.getSnapshot().documentId!
      help.search('x'.repeat(1000))
      expect(help.getSnapshot().search).toHaveLength(200)
      help.open()
      expect(help.getSnapshot().search).toHaveLength(200)
      help.open('results')
      expect(help.getSnapshot().search).toBe('')
      const route = help.getSnapshot().route, frame = { ...help.getSnapshot().frame, section: 'limits' }
      help.setFrame(route, frame)
      help.open('results')
      expect(help.getSnapshot().frame).toBe(frame)
      help.open('connect')
      help.setFrame(route, frame)
      expect(help.getSnapshot().frame.section).toBe('prepare')
      help.open('constructor')
      expect(help.getSnapshot().route).toEqual({ kind: 'missing' })
      expect(fixture.documents.getSnapshot().documents).toHaveLength(1)
      expect(fixture.models.size).toBe(0)
      expect(fixture.documents.get(id)).toMatchObject({ kind: 'help', dirty: false, connectionId: undefined })
      expect(fixture.documents.savable(id)).toBe(false)
      expect(fixture.documents.inSaveAll(id)).toBe(false)
      expect(fixture.documents.follows(id, 'server')).toBe(false)
      await fixture.documents.close(id)
      expect(help.getSnapshot().documentId).toBeUndefined()
      expect(fixture.api.closeQuerySession).not.toHaveBeenCalled()
    } finally { help.dispose(); fixture.documents.dispose() }
  })
  it('routes menu/palette entry points and opens the actual setting page through Options', async () => {
    const fixture = workbenchFixture()
    try {
      await fixture.commands.execute('help.gettingStarted', undefined, 'palette')
      expect(fixture.help.getSnapshot().route).toEqual({ kind: 'home' })
      await fixture.commands.execute('help.openGuide', { guideId: 'results' }, 'toolbar')
      expect(fixture.help.getSnapshot().route).toEqual({ kind: 'guide', id: 'results' })
      await fixture.commands.execute('preferences.options', { settingsPage: 'queryResults.sqlServer.grid' }, 'toolbar')
      expect(fixture.settings.dialog.getSnapshot()).toMatchObject({ open: true, page: 'queryResults.sqlServer.grid' })
      fixture.help.open('../private-server')
      const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(HelpDocument, { documentId: fixture.help.getSnapshot().documentId! }) }))
      expect(html).toContain('This guide is not available')
      expect(html).not.toContain('private-server')
    } finally { fixture.dispose() }
  })
})
