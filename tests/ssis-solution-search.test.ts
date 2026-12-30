import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import {
  ssisFindReferencesSchema,
  ssisSearchLimits,
  ssisSearchQuerySchema,
  type SsisSolutionSearchMatch,
  type SsisSolutionSearchResult
} from '../src/shared/ssis-studio/search'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { defaultRules, platforms } from '../src/shared/commands/keybindings'
import { findConflicts } from '../src/shared/commands/conflicts'
import {
  findSsisReferences,
  registerSsisStudioSearchIpc,
  searchSsisSolution
} from '../src/main/ssis-studio/search'
import { searchGroups, seeAllSsisResults } from '../src/renderer/src/contributions/palette'
import SsisSearchDock from '../src/renderer/src/ssis-studio/SsisSearchDock'
import { workbenchFixture } from './fixtures/workbench'

describe('PR 7C: SSIS Solution Search & Find All References', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('enforces strict Zod bounds on search and find-references inputs', () => {
    expect(ssisSearchQuerySchema.safeParse({ pattern: 'SalesOrders' }).success).toBe(true)
    expect(ssisSearchQuerySchema.safeParse({ pattern: 'a'.repeat(ssisSearchLimits.maxPatternChars + 1) }).success).toBe(false)
    expect(ssisSearchQuerySchema.safeParse({ pattern: 'bad\0pat' }).success).toBe(false)
    expect(ssisSearchQuerySchema.safeParse({ pattern: 'ok', maxMatches: ssisSearchLimits.maxMatches + 1 }).success).toBe(false)
    expect(ssisSearchQuerySchema.safeParse({ pattern: 'ok', extraField: true }).success).toBe(false)
    expect(ssisSearchQuerySchema.safeParse({ pattern: 'ok', categories: ['invalid' as never] }).success).toBe(false)

    expect(ssisFindReferencesSchema.safeParse({ symbolName: 'User::BatchId', symbolKind: 'variable' }).success).toBe(true)
    expect(ssisFindReferencesSchema.safeParse({ symbolName: '' }).success).toBe(false)
    expect(ssisFindReferencesSchema.safeParse({ symbolName: 'a'.repeat(ssisSearchLimits.maxPatternChars + 1) }).success).toBe(false)
    expect(ssisFindReferencesSchema.safeParse({ symbolName: 'User::A', unknown: 1 }).success).toBe(false)
  })

  it('preserves zero Ctrl+Q keybinding collisions across win32, linux, and darwin', () => {
    expect(commandDescriptor('window.close').keybindings).toEqual([
      { win: 'alt+f4', native: true },
      { linux: 'ctrl+q', native: true }
    ])
    expect(commandDescriptor('workbench.search').keybindings).toEqual([{ win: 'ctrl+q' }])
    expect(commandDescriptor('ssis.findInSolution').workspaces).toEqual(['ssis'])
    expect(commandDescriptor('ssis.findInSolution').keybindings).toEqual([{ key: 'mod+shift+f' }])
    expect(commandDescriptor('ssis.findAllReferences').workspaces).toEqual(['ssis'])
    expect(commandDescriptor('ssis.findAllReferences').keybindings).toEqual([{ key: 'shift+f12' }])

    for (const platform of platforms) {
      expect(findConflicts(defaultRules(platform), platform), platform).toEqual([])
    }
  })

  it('maps backend search hits to opaque jump targets without leaking filesystem paths and blocks untrusted IPC senders', async () => {
    const backendMock = vi.fn(async (method: string) => {
      if (method === 'ssisStudio.search.query') {
        return {
          matches: [
            {
              category: 'sql',
              projectKey: 'proj-key-1',
              projectName: 'SalesETL',
              packageRelativePath: 'LoadSales.dtsx',
              packageName: 'LoadSales',
              surface: 'dataFlow',
              nodeId: 'Package\\Load DFT\\OLE DB Source',
              parentTaskId: '{DFT-GUID}',
              line: 2,
              column: 15,
              symbolName: 'OLE DB Source',
              locationLabel: 'LoadSales › Load DFT › OLE DB Source › SqlCommand',
              snippet: 'SELECT * FROM dbo.SalesOrders',
              matchStart: 14,
              matchLength: 15
            },
            {
              category: 'scripts',
              projectKey: 'proj-key-1',
              projectName: 'SalesETL',
              packageName: 'LoadSales',
              surface: 'script',
              nodeId: 'ValidateBatch',
              scriptRelativePath: 'scripts/LoadSales/ValidateBatch/ScriptMain.cs',
              line: 12,
              column: 9,
              symbolName: 'ScriptMain.cs',
              locationLabel: 'scripts/LoadSales/ValidateBatch/ScriptMain.cs',
              snippet: 'var b = Dts.Variables["User::BatchId"];',
              matchStart: 22,
              matchLength: 13
            }
          ],
          totalMatches: 2,
          truncated: false,
          timedOut: false,
          filesIndexed: 5,
          filesTruncated: false,
          fromCache: true,
          lockedProjectsSkipped: ['LockedFinance'],
          elapsedMs: 4
        }
      }
      return {
        matches: [],
        totalMatches: 0,
        truncated: false,
        timedOut: false,
        filesIndexed: 5,
        filesTruncated: false,
        fromCache: true,
        lockedProjectsSkipped: ['LockedFinance'],
        elapsedMs: 2,
        normalizedSymbol: 'User::BatchId',
        symbolKind: 'variable'
      }
    })

    const session = {
      resolveSearchWorkspace: () => ({
        solutionSessionId: 'sess-1',
        projects: [
          {
            projectId: 'opaque-proj-1',
            projectKey: 'proj-key-1',
            projectName: 'SalesETL',
            rootPath: 'C:\\secret\\local\\workspace',
            projectPath: 'C:\\secret\\local\\workspace\\SalesETL\\SalesETL.dtproj',
            locked: false,
            unloaded: false,
            packages: [
              {
                id: 'opaque-pkg-1',
                name: 'LoadSales.dtsx',
                relativePath: 'LoadSales.dtsx',
                entryPoint: true,
                protectionLevel: 'DontSaveSensitive' as const,
                executableCount: 2,
                hasLayoutSidecar: true
              }
            ],
            externalScripts: [
              {
                id: 'opaque-script-1',
                name: 'ScriptMain.cs',
                relativePath: 'scripts/LoadSales/ValidateBatch/ScriptMain.cs',
                packageName: 'LoadSales',
                taskName: 'ValidateBatch'
              }
            ]
          }
        ]
      }),
      requestTrackedBackend: backendMock as never
    }

    const res = await searchSsisSolution(session, { pattern: 'SalesOrders', categories: ['sql', 'scripts'] })
    expect(res.lockedProjectsSkipped).toEqual(['LockedFinance'])
    expect(res.matches).toHaveLength(2)
    expect(res.matches[0]!.target).toEqual({
      projectId: 'opaque-proj-1',
      packageId: 'opaque-pkg-1',
      surface: 'dataFlow',
      nodeId: 'Package\\Load DFT\\OLE DB Source',
      parentTaskId: '{DFT-GUID}',
      line: 2,
      column: 15
    })
    expect(res.matches[1]!.target).toEqual({
      projectId: 'opaque-proj-1',
      surface: 'script',
      nodeId: 'ValidateBatch',
      scriptPath: 'scripts/LoadSales/ValidateBatch/ScriptMain.cs',
      line: 12,
      column: 9
    })
    // Ensure zero raw filesystem paths leak in serialized IPC payload
    const serialized = JSON.stringify(res)
    expect(serialized).not.toContain('C:\\\\secret')
    expect(serialized).not.toContain('SalesETL.dtproj')

    await expect(searchSsisSolution(session, { pattern: 'x', projectId: 'unknown-id' })).rejects.toThrow(/not registered/)

    const refRes = await findSsisReferences(session, { symbolName: 'User::BatchId', symbolKind: 'variable' })
    expect(refRes.normalizedSymbol).toBe('User::BatchId')
    expect(refRes.symbolKind).toBe('variable')

    // Verify IPC registration rejects untrusted sender
    const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>()
    registerSsisStudioSearchIpc({
      ipcMain: { handle: (ch: string, fn: (e: unknown, a: unknown) => Promise<unknown>) => { handlers.set(ch, fn) } } as never,
      trusted: (event: unknown) => event === 'trusted-event',
      session
    })
    const untrusted = await handlers.get('varia:ssis-studio-search')!('evil-event', { pattern: 'foo' })
    expect(untrusted).toEqual({ ok: false, error: 'Untrusted IPC sender.' })
    const trusted = await handlers.get('varia:ssis-studio-search')!('trusted-event', { pattern: 'SalesOrders' })
    expect((trusted as { ok: boolean }).ok).toBe(true)
  })

  it('plugs SSIS Solution Search into workbench.search when activeWorkspace === ssis', async () => {
    vi.useFakeTimers()
    try {
      const fixture = workbenchFixture()
      try {
        const searchResult: SsisSolutionSearchResult = {
          matches: [
            {
              category: 'sql',
              projectName: 'SalesETL',
              packageName: 'LoadSales',
              symbolName: 'Truncate Staging',
              locationLabel: 'LoadSales › Truncate Staging › SqlStatementSource',
              snippet: 'DELETE FROM dbo.SalesOrders',
              matchStart: 12,
              matchLength: 15,
              target: {
                projectId: 'p1',
                packageId: 'pkg1',
                surface: 'controlFlow',
                nodeId: '{E1}',
                line: 1,
                column: 13
              }
            }
          ],
          totalMatches: 1,
          truncated: false,
          timedOut: false,
          filesIndexed: 3,
          filesTruncated: false,
          fromCache: true,
          lockedProjectsSkipped: ['LockedProj'],
          elapsedMs: 2
        }

        const navigateSpy = vi.spyOn(fixture.ssisStudio, 'navigateToSearchTarget')
        const openDockSpy = vi.spyOn(fixture.ssisStudio, 'openSearchDock')
        vi.spyOn(fixture.ssisStudio, 'searchSolution').mockResolvedValue(searchResult)
        vi.spyOn(fixture.ssisStudio, 'getSnapshot').mockReturnValue({
          ...fixture.ssisStudio.getSnapshot(),
          workspace: {
            ...fixture.ssisStudio.getSnapshot().workspace,
            kind: 'solution',
            name: 'EnterpriseETL',
            projects: [['p1', 'SalesETL', 'loaded'], ['p2', 'Finance', 'unloaded']].map(([id, name, state]) => ({ id, name, state, packages: [], connectionManagers: [], externalScripts: [], variaLayouts: [] })) as never
          }
        })
        fixture.workspace.switchTo('ssis')

        // workbenchFixture() already registers paletteContribution(fixture).
        await fixture.commands.execute('workbench.search', undefined, 'palette')
        expect(fixture.quickInput.visible).toBe(true)
        fixture.quickInput.setValue('SalesOrders', 'end')
        await vi.advanceTimersByTimeAsync(100)

        const snap = fixture.quickInput.getSnapshot()
        const ssisRows = snap.rows.filter(row => row.item.group === searchGroups.ssis)
        expect(ssisRows.some(r => r.item.label === 'Truncate Staging')).toBe(true)
        expect(ssisRows.some(r => r.item.label === seeAllSsisResults)).toBe(true)

        expect(snap.message?.text).toBe('1 locked and 1 unloaded project skipped')

        // Accept the hit -> jumps directly to target
        const hitIdx = snap.rows.findIndex(r => r.item.label === 'Truncate Staging')
        expect(hitIdx).toBeGreaterThanOrEqual(0)
        fixture.quickInput.accept(hitIdx)
        expect(navigateSpy).toHaveBeenCalledWith(searchResult.matches[0]!.target, searchResult.matches[0])

        // Open again and accept "See all in Find in SSIS Solution" -> opens SsisSearchDock
        await fixture.commands.execute('workbench.search', undefined, 'palette')
        fixture.quickInput.setValue('SalesOrders', 'end')
        await vi.advanceTimersByTimeAsync(100)
        const seeAllIdx = fixture.quickInput.getSnapshot().rows.findIndex(r => r.item.label === seeAllSsisResults)
        expect(seeAllIdx).toBeGreaterThanOrEqual(0)
        fixture.quickInput.accept(seeAllIdx)
        expect(openDockSpy).toHaveBeenCalledWith({ mode: 'search', query: 'SalesOrders', autoRun: true })
      } finally {
        fixture.dispose()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders SsisSearchDock with category pills, locked project warning, and Find All References badges', () => {
    const match: SsisSolutionSearchMatch = {
      category: 'expressions',
      projectName: 'SalesETL',
      packageName: 'LoadSales',
      symbolName: 'AuditTag',
      locationLabel: 'LoadSales › Load DFT › Derived Audit › AuditTag',
      snippet: '@[$Project::TargetEnv] + "_" + @[User::BatchId]',
      matchStart: 31,
      matchLength: 16,
      referenceKind: 'expression',
      target: {
        projectId: 'p1',
        packageId: 'pkg1',
        surface: 'dataFlow',
        nodeId: 'Package\\Load DFT\\Derived Audit',
        parentTaskId: '{DFT}',
        line: 1,
        column: 32
      }
    }
    const result: SsisSolutionSearchResult = {
      matches: [match],
      totalMatches: 1,
      truncated: false,
      timedOut: false,
      filesIndexed: 6,
      filesTruncated: false,
      fromCache: true,
      lockedProjectsSkipped: ['PayrollEncrypted'],
      elapsedMs: 3,
      normalizedSymbol: 'User::BatchId',
      symbolKind: 'variable'
    }

    const searchHtml = renderToStaticMarkup(createElement(SsisSearchDock, {
      mode: 'search',
      query: 'BatchId',
      categories: ['expressions'],
      projectId: null,
      projects: [],
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
      symbolKind: 'auto',
      loading: false,
      error: '',
      result,
      focusToken: 1,
      onOptionsChange: () => {},
      onRunSearch: () => {},
      onNavigate: () => {},
      onFindReferencesForSymbol: () => {}
    }))
    expect(searchHtml).toContain('Variables &amp; Params')
    expect(searchHtml).toContain('PayrollEncrypted')
    expect(searchHtml).toContain('ssis-search-highlight')
    expect(searchHtml).toContain('AuditTag')

    const refsHtml = renderToStaticMarkup(createElement(SsisSearchDock, {
      mode: 'references',
      query: 'User::BatchId',
      categories: [],
      projectId: null,
      projects: [],
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
      symbolKind: 'variable',
      loading: false,
      error: '',
      result,
      focusToken: 1,
      onOptionsChange: () => {},
      onRunSearch: () => {},
      onNavigate: () => {},
      onFindReferencesForSymbol: () => {}
    }))
    expect(refsHtml).toMatch(/role="radiogroup" aria-label="Search mode"/)
    // Choosing a mode moves nothing in the bar: the control comes first, Find keeps its name, and each mode's filters have the row below.
    for (const [html, filters] of [[searchHtml, 'Search category filters'], [refsHtml, 'Reference filters']] as const) {
      const [bar, below] = html.split('</form>') as [string, string]
      expect(bar).toMatch(/<form[^>]*><div[^>]*role="radiogroup"/)
      expect(bar).toMatch(/type="submit"[^>]*><span[^>]*><\/span><span>Find<\/span>/)
      expect(bar).not.toContain('<select')
      expect(below.startsWith(`<div class="ssis-search-categories" role="group" aria-label="${filters}">`)).toBe(true)
    }
    expect(refsHtml.split('</form>')[1]).toContain('aria-label="Reference symbol kind" title="Variable"')
    expect(refsHtml).toMatch(/data-value="references"[^>]* aria-checked="true"[^>]*><span[^>]*><\/span><span class="segmented-text">Find All References</)
    expect(refsHtml).toContain('User::BatchId')
    expect(refsHtml).toContain('Expression')
  })

  it('names the chosen solution and project in full in the tooltips of their lists', () => {
    const projects = [{ id: 'p1', name: 'Regional Sales Warehouse Nightly Load', state: 'loaded' }, { id: 'p2', name: 'Finance', state: 'loaded' }]
    const workspaces = [{ solutionId: 's1', name: 'Warehouse', alias: 'Enterprise Data Warehouse', projects }, { solutionId: 's2', name: 'Ops', projects: [] }]
    const titles = (solutionId: string | null, projectId: string | null) => {
      const html = renderToStaticMarkup(createElement(SsisSearchDock, {
        mode: 'search', query: '', categories: [], solutionId, projectId, workspaces, projects,
        caseSensitive: false, wholeWord: false, useRegex: false, symbolKind: 'auto', loading: false, error: '', result: null, focusToken: 1,
        onOptionsChange: () => {}, onRunSearch: () => {}, onNavigate: () => {}, onFindReferencesForSymbol: () => {}
      } as never))
      return ['solution', 'project'].map(kind => new RegExp(`aria-label="Filter by ${kind}" title="([^"]*)"`).exec(html)?.[1])
    }
    expect(titles(null, null)).toEqual(['All Solutions (2)', 'All Projects (2)'])
    expect(titles('s1', 'p1')).toEqual(['Enterprise Data Warehouse', 'Regional Sales Warehouse Nightly Load'])
  })
})
