import { describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { commandIds } from '../src/shared/commands/catalog'
import { defaultRules, resolveKeybinding, type Platform } from '../src/shared/commands/keybindings'
import { gestureIds } from '../src/shared/commands/gestures'
import { guideIds, guideMetadata, isGuideId, matchingGuides } from '../src/shared/help/catalog'
import { lessonCommand, lessonShortcut, settingValueLabel } from '../src/shared/help/references'
import { defaultSettings, settingKeys } from '../src/shared/settings/catalog'
import { defaultTierBDisplayName } from '../src/shared/ssis-studio/scripts'
import { HelpService } from '../src/renderer/src/help/HelpService'
import GuidePage from '../src/renderer/src/help/GuidePage'
import Variants from '../src/renderer/src/help/Variants'
import { activityPanes, paneSpecs } from '../src/shared/activity/catalog'
import ActivityMonitorGuide from '../src/renderer/src/help/guides/activity-monitor'
import HelpDocument, { guideLoaders } from '../src/renderer/src/help/HelpDocument'
import { CommandRef, GestureRef, GuideAction, SettingRef } from '../src/renderer/src/help/References'
import { BigQueryResultsSample, MultiServerSample, SsisStudioWorkflowSample, bigQuerySampleResidence, bigQuerySampleResults, multiServerSampleOutcome, ssisStudioSampleSummary } from '../src/renderer/src/help/Samples'
import {
  SsisAnalyzeTrioVisual,
  SsisCleanGitTreeVisual,
  SsisCrossPlatformExecutionVisual,
  SsisDeployPipelineVisual,
  SsisReuseWalkthroughVisual,
  SsisRunAndGanttVisual,
  SsisSsdtCompatMatrix,
  SsisToolboxAndSchemaVisual,
  SsisTrustModeVisual,
  SsisWorkflowRoadmap,
  filterSsdtCompatItems,
  ssdtCompatFilters,
  ssisExecutionModes,
  ssisReuseModes,
  ssisSsdtCompatItems,
  ssisWorkflowStages
} from '../src/renderer/src/help/SsisGuideVisuals'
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
        expect(new Set(guide.settings).size, id).toBe(guide.settings.length)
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
        if (id === 'bigquery') {
          expect(html).toContain('data-help-setting="environment.network.proxy"')
          expect(html).toContain('Environment › Network')
          expect(html).not.toContain('system proxy settings, which Varia uses')
        }
        expect(html).not.toMatch(/<iframe|<script|contenteditable|type="password"/)
      }
      expect(fixture.api.execute).not.toHaveBeenCalled()
    } finally { fixture.dispose() }
  })
  it('describes the formatter\'s skipped-statement warning as SqlFormattingService keeps it', async () => {
    const fixture = workbenchFixture()
    try {
      fixture.help.open('run-query')
      const Page = (await guideLoaders['./guides/run-query.tsx']()).default
      const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(Page, { documentId: fixture.help.getSnapshot().documentId! }) }))
      const text = html.replace(/<[^>]+>/g, '')
      // A whole-document run (Format Document or a format on save) updates or closes the script's warning; a range run that
      // skips a statement adds its own beside it, which a clean range run over those statements closes.
      expect(html).toMatch(/A script keeps one warning for its whole text: a later <[^>]*data-help-command="edit\.formatDocument"[^>]*>.*? of that script, or a format on save, updates it, and one that skips nothing closes it/)
      expect(text).toContain('Formatting only a selection or the statement at the caret leaves that warning open; if it skips a statement, it shows a warning of its own beside it, which a later clean format of a selection covering those statements closes')
      expect(text).toContain('A Cross-Engine Split query keeps separate warnings for its SQL Server and BigQuery panes, and leaving split view closes the BigQuery pane’s warnings')
      // A refused or failed run learned nothing about skipped statements, so it leaves the warning (SqlFormattingService.notifyFailure).
      expect(text).toContain('A format refused on a read-only query, or one that fails, leaves the warning open. A script shows only its latest failure’s error, and the next format of the whole script that completes closes it, unless another query’s latest failure is the same error: the same error from several queries shows once, counted, and stays until none of them still has it.')
      // A failure several editors share stays while any of them still has it as its latest (SqlFormattingService.releaseFailure).
      expect(text).not.toMatch(/failure’s error replaces the script’s previous one|the whole script that completes closes it\./)
      expect(text).not.toContain('One warning per script')
      expect(text).not.toContain('closes when a later format skips nothing')
      // T-SQL re-cases and re-indents the statements it falls back on, so only GoogleSQL's are kept exactly as written.
      expect(text).toContain('a skipped GoogleSQL statement keeps its text as written, also when you format a selection inside it; a skipped T-SQL statement may still be re-cased and re-indented')
      expect(text).not.toContain('A statement the formatter cannot handle stays exactly as written')
    } finally { fixture.dispose() }
  })
  it('searches all words across guide metadata and refuses inherited/unknown route names', () => {
    expect(matchingGuides('codelens ordinal')).toEqual(['query-hints'])
    expect(matchingGuides('last run view job')).toEqual(['query-hints'])
    expect(matchingGuides('view in history estimated plan')).toContain('query-hints')
    expect(matchingGuides('hidden output')).toEqual(['query-output'])
    expect(matchingGuides('split resize')).toEqual(['query-output'])
    expect(matchingGuides('client statistics')).toEqual(['query-output'])
    expect(matchingGuides('copy headers')).toEqual(['results'])
    expect(matchingGuides('  ENTRA ')).toEqual(['connect'])
    expect(matchingGuides('gcloud key file')).toEqual(['bigquery'])
    expect(matchingGuides('cross-engine')).toEqual(['multi-server-query'])
    expect(matchingGuides('ispac column lineage')).toEqual(['ssis-studio'])
    expect(matchingGuides('blueprint data viewer')).toEqual(['ssis-studio'])
    expect(matchingGuides('environment matrix semantic diff')).toEqual(['ssis-studio'])
    expect(matchingGuides('gantt linter')).toEqual(['ssis-studio'])
    expect(matchingGuides('ssdt compatibility')).toEqual(['ssis-studio'])
    expect(matchingGuides('visual studio round-trip toolbox')).toEqual(['ssis-studio'])
    expect(matchingGuides('hybrid split mtls')).toEqual(['ssis-studio'])
    expect(matchingGuides('varia-ssis-run plugins.lock.json')).toEqual(['ssis-studio'])
    // Section titles are searchable too (M8).
    expect(matchingGuides('Know the limits')).toEqual(['results'])
    expect(matchingGuides('Read the outcome')).toEqual(['run-query'])
    expect(matchingGuides('Before you connect')).toEqual(['connect', 'bigquery'])
    expect(matchingGuides('If Agent is unavailable')).toEqual(['sql-server-agent'])
    expect(matchingGuides('Query Store')).toEqual(['activity-monitor'])
    expect(matchingGuides('Inspect Query Store regressions')).toEqual(['activity-monitor'])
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
    expect(ssisStudioSampleSummary('restricted').guidance).toContain('Working Tree, Branch vs Branch and PR Link modes')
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

describe('SSIS Studio visual user guide and SSDT compatibility matrix', () => {
  it('maps every 6-stage workflow card to a real registered ssis-studio guide section', () => {
    const sections = new Set(guideMetadata('ssis-studio').sections.map(section => section.id))
    expect(ssisWorkflowStages).toHaveLength(6)
    expect(ssisWorkflowStages.map(stage => stage.sectionId)).toEqual(['projects', 'design', 'reuse', 'run', 'analyze', 'deploy'])
    for (const stage of ssisWorkflowStages) expect(sections.has(stage.sectionId), stage.sectionId).toBe(true)
    expect(sections.has('ssdt-compat')).toBe(true)
  })
  it('filters the Visual Studio SSDT round-trip compatibility matrix across every category accurately', () => {
    expect(ssdtCompatFilters.map(item => item.id)).toEqual(['all', 'full', 'enhanced', 'limits'])
    expect(filterSsdtCompatItems('all')).toHaveLength(9)
    expect(filterSsdtCompatItems('full').map(item => item.id)).toEqual(['standard-files', 'blueprints', 'tier-a-scripts', 'cross-platform-open'])
    expect(filterSsdtCompatItems('enhanced').map(item => item.id)).toEqual(['varia-sidecars', 'tier-b-scripts', 'cross-platform-plugins'])
    expect(filterSsdtCompatItems('limits').map(item => item.id)).toEqual(['dpapi-userkey', 'winforms-local-auth'])
    for (const item of ssisSsdtCompatItems) {
      expect(item.ssdtBehavior.length).toBeGreaterThan(20)
      expect(item.runtimeBehavior.length).toBeGreaterThan(20)
      expect(item.guidance.length).toBeGreaterThan(20)
    }
    expect(ssisExecutionModes.map(item => item.id)).toEqual(['local-cp', 'local-win', 'remote-win', 'hybrid'])
    const executionMode = (id: string) => ssisExecutionModes.find(item => item.id === id)!, reuseMode = (id: string) => ssisReuseModes.find(item => item.id === id)!
    expect(executionMode('local-cp').engine).toContain('Varia.Ssis.Runner')
    expect(executionMode('remote-win').badgeLabel).toContain('mTLS')
    expect(executionMode('hybrid').telemetryTag).toContain('[Remote:')
    expect(ssisReuseModes.map(item => item.id)).toEqual(['linked-script', 'blueprint'])
    expect(reuseMode('linked-script').folder).toContain('shared-scripts/')
    expect(reuseMode('blueprint').folder).toContain('blueprints/')
  })
  it('renders every visual walkthrough card with fictional names, live setting bindings and zero backend calls', () => {
    const enabled = workbenchFixture(), disabled = workbenchFixture({ settings: { 'ssisStudio.enabled': false } })
    const render = (fixture: ReturnType<typeof workbenchFixture>, element: ReturnType<typeof createElement>) =>
      renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: element }))
    try {
      const heroHtml = render(enabled, createElement(SsisWorkflowRoadmap))
      expect(heroHtml).toContain('End-to-End SSIS Studio Workflow')
      expect(heroHtml).toContain('SSDT Round-Trip Compatibility')
      expect(heroHtml).toContain('data-workflow-target="projects"')
      expect(heroHtml).toContain('data-workflow-target="deploy"')

      const treeHtml = render(enabled, createElement(SsisCleanGitTreeVisual))
      expect(treeHtml).toContain('SalesEtl.sln')
      expect(treeHtml).toContain('data-icon="ssis-project"')
      expect(treeHtml).toContain('SalesDW/OrdersLoad.dtsx')
      expect(treeHtml).toContain('shared-scripts/AuditLogger/')
      expect(treeHtml).toContain('blueprints/StagingLoad/')
      expect(treeHtml).toContain('.varia/OrdersLoad.dtsx.varia.json')

      const trustOnHtml = render(enabled, createElement(SsisTrustModeVisual))
      const trustOffHtml = render(disabled, createElement(SsisTrustModeVisual))
      expect(trustOnHtml).toContain('Restricted Mode: ContosoEtl')
      expect(trustOnHtml).toContain('Git Diff (except Local File)')
      expect(trustOnHtml).toContain('Git Diff in Local File mode')
      expect(trustOnHtml).toContain('the Windows SSIS editor')
      expect(trustOnHtml).toContain('Blocked until trusted')
      expect(trustOnHtml).toContain('Enable SSIS Studio workspace setting (On)')
      expect(trustOffHtml).toContain('Enable SSIS Studio workspace setting (Off)')

      const designHtml = render(enabled, createElement(SsisToolboxAndSchemaVisual))
      expect(designHtml).toContain('Control Flow + SSIS Toolbox')
      expect(designHtml).toContain('CustomerName wstr(200)')
      expect(designHtml).toContain('1-Click Undo Ready')

      const reuseHtml = render(enabled, createElement(SsisReuseWalkthroughVisual))
      expect(reuseHtml).toContain('Linked shared script')
      expect(reuseHtml).toContain('Cross-Project Blueprint')
      expect(reuseHtml).toContain('[SsisInput]')

      const cpExecHtml = render(enabled, createElement(SsisCrossPlatformExecutionVisual))
      expect(cpExecHtml).toContain('Unified RunBar Target | Portability Split-Pill')
      expect(cpExecHtml).toContain('Local (.NET Cross-Platform)')
      expect(cpExecHtml).toContain('Remote Windows Host')
      expect(cpExecHtml).toContain('Hybrid Split Execution')
      expect(cpExecHtml).toContain('Tier 1 · Default')
      expect(cpExecHtml).toContain('Tier 2A · Stream')
      expect(cpExecHtml).toContain('Tier 2B · RDS')
      expect(cpExecHtml).toContain('.varia/plugins.lock.json')
      expect(cpExecHtml).toContain('dts-facade/')

      const runHtml = render(enabled, createElement(SsisRunAndGanttVisual))
      // As the app shows it: one Paused chip, and red only for what failed, which this run did not.
      expect(runHtml).toContain('Paused</span>')
      expect(runHtml).not.toContain('PID')
      expect(runHtml).not.toContain('is-critical')
      expect(runHtml).toContain('Live Data Viewer')
      expect(runHtml).toContain('+42% vs avg')

      const analyzeHtml = render(enabled, createElement(SsisAnalyzeTrioVisual))
      expect(analyzeHtml).toContain('SSIS001')
      expect(analyzeHtml).toContain('SQL-DEV')
      expect(analyzeHtml).toContain('SQL-PROD')
      expect(analyzeHtml).toContain('Git Diff in four layers')
      expect(analyzeHtml).toContain('[Encrypted value unchanged]')

      const deployHtml = render(enabled, createElement(SsisDeployPipelineVisual))
      expect(deployHtml).toContain('bin/Development/SalesDW.ispac')
      expect(deployHtml).toContain('Pre-deploy diff')
      expect(deployHtml).toContain('27123')

      const compatHtml = render(enabled, createElement(SsisSsdtCompatMatrix))
      expect(compatHtml).toContain('Showing 9 of 9')
      expect(compatHtml).toContain('Lossless Open on Every OS')
      expect(compatHtml).toContain('Full SSDT Round-Trip')
      expect(compatHtml).toContain('Varia-Enhanced')
      expect(compatHtml).toContain('Windows / Auth Limits')
      expect(compatHtml).toContain('EncryptSensitiveWithUserKey')
      expect(compatHtml).toContain(defaultTierBDisplayName)

      expect(enabled.api.execute).not.toHaveBeenCalled()
      expect(disabled.api.execute).not.toHaveBeenCalled()
    } finally { enabled.dispose(); disabled.dispose() }
  })
})

describe('contextual references', () => {
  it.each<Platform>(['win32', 'linux', 'darwin'])('uses effective rules in lesson focus on %s', platform => {
    const rules = defaultRules(platform)
    expect(lessonShortcut('query.execute', 'queryEditor', platform, rules)).toBe('F5')
    expect(lessonShortcut('query.execute', 'resultsGrid', platform, rules)).toBe('F5')
    expect(lessonShortcut('query.executeStatementAtCaret', 'resultsGrid', platform, rules)).toBeUndefined()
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
    expect(lessonShortcut('query.executeStatementAtCaret', 'queryEditor', platform, rules)).toBe(platform === 'darwin' ? '⇧⌘↩' : 'Ctrl+Shift+Enter')
    expect(lessonShortcut('query.execute', 'queryEditor', platform, rules.filter(rule => rule.command !== 'query.execute'))).toBeUndefined()
    const remapped = [...rules.filter(rule => rule.command !== 'query.execute'), resolveKeybinding('query.execute', { key: 'mod+alt+enter', when: 'editorFocus || queryBarFocus' }, platform)!]
    expect(lessonShortcut('query.execute', 'queryEditor', platform, remapped)).toBe(platform === 'darwin' ? '⌥⌘↩' : 'Ctrl+Alt+Enter')
    expect(lessonShortcut('view.toggleResultsPane', 'queryEditor', platform, rules)).toBe(platform === 'darwin' ? '⌘R' : 'Ctrl+R')
    expect(lessonShortcut('window.switchPane', 'queryEditor', platform, rules)).toBe('F6')
    const outputOnly = resolveKeybinding('view.toggleOutputPosition', { key: 'f9', when: 'outputPaneVisible && resultsFocus' }, platform)!
    expect(lessonShortcut('view.toggleOutputPosition', 'resultsGrid', platform, [outputOnly])).toBe('F9')
    expect(lessonShortcut('view.toggleOutputPosition', 'queryEditor', platform, [outputOnly])).toBeUndefined()
    // SSIS Studio lesson contexts isolate SSIS-only shortcuts from SQL Workbench counterparts (Ctrl+Shift+F / Ctrl+F).
    expect(lessonShortcut('workspace.toggle', 'ssisStudio', platform, rules)).toBe(platform === 'darwin' ? '⇧⌘W' : 'Ctrl+Shift+W')
    expect(lessonShortcut('ssis.findInSolution', 'ssisStudio', platform, rules)).toBe(platform === 'darwin' ? '⇧⌘F' : 'Ctrl+Shift+F')
    expect(lessonShortcut('ssis.findAllReferences', 'ssisStudio', platform, rules)).toBe(platform === 'darwin' ? '⇧F12' : 'Shift+F12')
    expect(lessonShortcut('ssis.findInSolution', 'workbench', platform, rules)).toBeUndefined()
    expect(lessonShortcut('ssisDataViewer.find', 'ssisDataViewer', platform, rules)).toBe(platform === 'darwin' ? '⌘F' : 'Ctrl+F')
    expect(lessonShortcut('ssisDataViewer.find', 'resultsGrid', platform, rules)).toBeUndefined()
    expect(lessonShortcut('ssis.openExecution', 'ssisOperationsGrid', platform, rules)).toBe(platform === 'darwin' ? '↩' : 'Enter')
    expect(lessonShortcut('ssis.openExecution', 'resultsGrid', platform, rules)).toBeUndefined()
    const customOpen = resolveKeybinding('ssis.openExecution', { key: 'shift+enter', when: 'activeDocumentIsSsisOperations && liveGridFocus' }, platform)!
    expect(lessonShortcut('ssis.openExecution', 'ssisOperationsGrid', platform, [customOpen])).toBe(platform === 'darwin' ? '⇧↩' : 'Shift+Enter')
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
    expect(lessonCommand('view.toggleOutputPosition', 'win32', defaultSettings).path).toBe('Window › Toggle Output Position')
    expect(lessonCommand('editor.moveToNewWindow', 'win32', defaultSettings).path).toBe('Query tab context menu › Move into New Window')
    expect(lessonCommand('output.copy', 'win32', defaultSettings).path).toBe('Results context menu › Copy')
    expect(lessonCommand('explorer.newMultiServerQuery', 'win32', defaultSettings).path).toBe('Object Explorer context menu › New Multi-Server Query')
    expect(lessonCommand('ssisStudio.compareGitDiff', 'win32', defaultSettings).path).toBe('SSIS Solution Explorer context menu › Git Diff…')
    expect(lessonCommand('ssisCanvas.attachDataViewer', 'win32', defaultSettings).path).toBe('SSIS Canvas context menu › Attach Data Viewer')
    expect(settingValueLabel('queryResults.grid.copyColumnHeaders', { ...defaultSettings, 'queryResults.grid.copyColumnHeaders': true })).toBe('On')
  })
})

describe('references in guide text', () => {
  it('keep a sentence whole: a setting and a gesture are links, and a command without a key says nothing about keys', () => {
    const fixture = { ...workbenchFixture(), platform: 'win32' as const }
    try {
      const render = (child: ReactElement) => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: child }))
      const inline = render(createElement(SettingRef, { id: 'queryResults.grid.copyColumnHeaders' }))
      expect(inline).toMatch(/<button type="button" class="link-button" title="Open Options › [^"]+">Include column headers when copying the results: Off<\/button><\/span>$/)
      expect(inline).not.toContain('Open This Options Page')
      // A setting on a line of its own has room for the page's path and a button.
      expect(render(createElement(SettingRef, { id: 'queryResults.grid.copyColumnHeaders', ownLine: true }))).toContain('aria-label="Open This Options Page for Include column headers when copying the results"')
      expect(render(createElement(GestureRef, { id: 'grid.addToSelection' }))).toMatch(/<button type="button" class="link-button"[^>]*>[^<]+<\/button> <span>[^<]+<\/span><\/span>$/)
      const text = (html: string) => html.replace(/<[^>]+>/g, '')
      expect(text(render(createElement(CommandRef, { id: 'file.new', context: 'workbench' })))).toMatch(/ › New Query .+ \(.+\)$/)
      expect(lessonShortcut('deadlocks.recent', 'workbench', fixture.platform, fixture.keybindings.getRules())).toBeUndefined()
      expect(text(render(createElement(CommandRef, { id: 'deadlocks.recent', context: 'workbench' })))).toBe('View › View Recent Deadlocks…')
    } finally { fixture.dispose() }
  })
})

describe('sample variants', () => {
  it('shows the chosen variant first and holds the others\' room without exposing them', () => {
    const render = (shown: number, inline?: boolean) => renderToStaticMarkup(createElement(Variants<string>, { of: ['Pause', 'Resume'], shown, inline, children: label => label }))
    expect(render(0)).toBe('<div class="help-variants"><div>Pause</div><div aria-hidden="true">Resume</div></div>')
    expect(render(1, true)).toBe('<span class="help-variants"><span>Resume</span><span aria-hidden="true">Pause</span></span>')
  })
})

describe('read-only guide document', () => {
  it('keeps only the title above the text, and starts the text with the summary', () => {
    const fixture = workbenchFixture()
    try {
      fixture.help.open('connect')
      const documentId = fixture.help.getSnapshot().documentId!, { summary, sections } = guideMetadata('connect')
      const render = (child: ReactElement) => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: child }))
      // The guide's module has not loaded here, so this is the pinned frame alone.
      expect(render(createElement(HelpDocument, { documentId }))).not.toContain(summary)
      const page = render(createElement(GuidePage<'connect'>, { id: 'connect', documentId, content: Object.fromEntries(sections.map(section => [section.id, section.id])) as never }))
      const column = page.indexOf('document-sections'), lead = page.indexOf(summary)
      expect(column).toBeGreaterThan(-1)
      expect(lead).toBeGreaterThan(column)
      expect(page.indexOf('help-prose')).toBeGreaterThan(lead)
    } finally { fixture.dispose() }
  })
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
      const page = () => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(ActivityMonitorGuide, { documentId: fixture.help.getSnapshot().documentId! }) })).replaceAll('&amp;', '&')
      for (const pane of activityPanes) expect(page()).toContain(paneSpecs[pane].title)
      expect(page()).not.toContain('Processes')
      fixture.help.open('../private-server')
      const html = renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(HelpDocument, { documentId: fixture.help.getSnapshot().documentId! }) }))
      expect(html).toContain('This guide is not available')
      expect(html).not.toContain('private-server')
    } finally { fixture.dispose() }
  })
})
