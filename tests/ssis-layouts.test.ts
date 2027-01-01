import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { LayoutStore } from '../src/main/layout-store'
import { SqlLayoutStore, sqlLayoutName } from '../src/main/sql-layout-store'
import { defaultSqlLayout, sqlLayoutFile, parseSqlLayoutState } from '../src/shared/sql-layouts-v4'
import { parseSqlLayoutFile } from '../src/shared/sql-layout-upgrade'
import {
  defaultSsisLayout,
  emptySsisLayoutState,
  isSsisPopoutPane,
  mergeHiddenSsisPopoutLayout,
  parseSsisLayout,
  parseSsisLayoutFile,
  parseSsisLayoutState,
  ssisDockReference,
  ssisHidesHeader,
  ssisLayoutFile,
  ssisPaneIds,
  ssisPaneTitles,
  withoutSsisHeaderState,
  type SsisLayoutState,
  type SsisWorkspaceLayout
} from '../src/shared/ssis-studio/layouts'

let directory: string
beforeEach(async () => {
  await mkdir('artifacts', { recursive: true })
  directory = await mkdtemp(join(resolve('artifacts'), 'ssis-layout-test-'))
})
afterEach(async () => {
  expect(directory.startsWith(resolve('artifacts') + sep)).toBe(true)
  await rm(directory, { recursive: true, force: true })
})

function makeSsisStore(path: string, extra?: { smokeProfile?: string | null; pathsRefused?: boolean }) {
  return new LayoutStore<SsisWorkspaceLayout, SsisLayoutState>(path, {
    emptyState: emptySsisLayoutState,
    parseState: parseSsisLayoutState,
    parseFile: parseSsisLayoutFile,
    formatFile: ssisLayoutFile,
    invalidStateWarning: 'Saved SSIS Studio layout preferences were invalid.',
    invalidFileError: 'Invalid or unsupported Varia SSIS Studio layout file.',
    ...extra
  })
}

describe('SSIS Studio layout schema and file isolation', () => {
  it('remembers pending Properties across an empty restart without changing named or existing layouts', async () => {
    const path = join(directory, 'ssis-layouts.json')
    const current = defaultSsisLayout(1440, 900)
    const state = { ...emptySsisLayoutState(), current, saved: [{ id: crypto.randomUUID(), name: 'No Properties', layout: current }] }
    await makeSsisStore(path).save({ ...state, deferProperties: true })
    expect((await makeSsisStore(path).load()).state).toEqual({ ...state, deferProperties: true })
    await makeSsisStore(path).save(state)
    expect((await makeSsisStore(path).load()).state).toEqual(state)
    expect(() => parseSsisLayoutState({ ...state, deferProperties: 'yes' })).toThrow()
    expect(() => parseSsisLayoutFile({ ...ssisLayoutFile(current), deferProperties: true })).toThrow()
  })

  it('defers Properties in default empty layout and docks Properties right (332 px) when includeProperties is enabled and wide enough', () => {
    // UI-569 (#1797): Default empty Start Page layout defers Properties to avoid an empty 22% right rail.
    const emptyDefault = defaultSsisLayout(1440, 900)
    expect(Object.keys(emptyDefault.panels).sort()).toEqual(['editor', 'solutionExplorer'])
    expect(emptyDefault.panels.solutionExplorer?.title).toBe(ssisPaneTitles.solutionExplorer)
    expect(emptyDefault.panels.editor?.title).toBe(ssisPaneTitles.editor)
    const emptyChildren = (emptyDefault.grid.root as { data: { size?: number; data: { views: string[] } }[] }).data
    expect(emptyChildren[0].data.views).toEqual(['solutionExplorer'])
    expect(emptyChildren[0].size).toBe(278)
    expect(emptyChildren[1].data.views).toEqual(['editor'])
    expect(emptyChildren[1].size).toBe(1440 - 278)
    expect(emptyDefault.activeGroup).toBe('1')

    // With a solution or package open (`includeProperties: true`), Properties docks right at 332 px when >= 860 px.
    const standard = defaultSsisLayout(1440, 900, { includeProperties: true })
    expect(Object.keys(standard.panels).sort()).toEqual(['editor', 'properties', 'solutionExplorer'])
    expect(standard.panels.properties?.title).toBe('Properties')
    expect(standard.panels.properties?.minimumWidth).toBe(260)
    const rootChildren = (standard.grid.root as { data: { size?: number; data: { views: string[] } }[] }).data
    expect(rootChildren[0].data.views).toEqual(['solutionExplorer'])
    expect(rootChildren[0].size).toBe(278)
    expect(rootChildren[1].data.views).toEqual(['editor'])
    expect(rootChildren[1].size).toBe(1440 - 278 - 332)
    expect(rootChildren[2].data.views).toEqual(['properties'])
    expect(rootChildren[2].size).toBe(332)
    expect(standard.activeGroup).toBe('1')

    for (const [w, h] of [[0, 0], [500, 320], [859, 600]] as const) {
      const built = defaultSsisLayout(w, h, { includeProperties: true })
      expect(Object.keys(built.panels).sort()).toEqual(['editor', 'solutionExplorer'])
    }
    for (const [w, h] of [[860, 600], [1920, 1080]] as const) {
      const built = defaultSsisLayout(w, h, { includeProperties: true })
      expect(Object.keys(built.panels).sort()).toEqual(['editor', 'properties', 'solutionExplorer'])
      const children = (built.grid.root as { data: { size?: number }[] }).data
      expect(children[1].size).toBeGreaterThanOrEqual(320)
    }
  })

  it('validates all six SSIS panes and rejects SQL panes or duplicate references', () => {
    const full = parseSsisLayout({
      grid: {
        width: 1200,
        height: 800,
        orientation: 'HORIZONTAL',
        root: {
          type: 'branch',
          size: 800,
          data: [
            { type: 'leaf', size: 278, data: { id: 'g1', views: ['solutionExplorer'], activeView: 'solutionExplorer' } },
            {
              type: 'branch',
              size: 590,
              data: [
                { type: 'leaf', size: 560, data: { id: 'g2', views: ['editor'], activeView: 'editor' } },
                { type: 'leaf', size: 240, data: { id: 'g3', views: ['variables', 'search'], activeView: 'variables' } }
              ]
            },
            { type: 'leaf', size: 332, data: { id: 'g4', views: ['properties', 'columnLineage'], activeView: 'properties' } }
          ]
        }
      },
      panels: Object.fromEntries(ssisPaneIds.map(id => [id, { id, contentComponent: 'workbench', renderer: 'always' }])),
      activeGroup: 'g2'
    })
    expect(Object.keys(full.panels).sort()).toEqual(['columnLineage', 'editor', 'properties', 'search', 'solutionExplorer', 'variables'])
    expect(full.panels.variables?.title).toBe('Variables')
    expect(full.panels.search?.title).toBe('Find in Solution')
    expect(full.panels.properties?.title).toBe('Properties')
    expect(full.panels.columnLineage?.title).toBe('Column Lineage')

    // SQL pane id rejected in SSIS layout.
    expect(() => parseSsisLayout({
      ...full,
      panels: { ...full.panels, results: { id: 'results', contentComponent: 'workbench', renderer: 'always' } }
    })).toThrow('Invalid or unsupported SSIS Studio layout')

    expect(isSsisPopoutPane('solutionExplorer')).toBe(true)
    expect(isSsisPopoutPane('variables')).toBe(true)
    expect(isSsisPopoutPane('search')).toBe(true)
    expect(isSsisPopoutPane('properties')).toBe(true)
    expect(isSsisPopoutPane('columnLineage')).toBe(true)
    expect(isSsisPopoutPane('editor')).toBe(false)
  })

  it('strictly isolates SQL and SSIS import/export layout files', () => {
    const sqlLayout = defaultSqlLayout(1280, 800)
    const ssisLayout = defaultSsisLayout(1280, 800)

    expect(parseSsisLayoutFile(ssisLayoutFile(ssisLayout))).toEqual(ssisLayout)
    expect(() => parseSsisLayoutFile(sqlLayoutFile(sqlLayout))).toThrow('Invalid or unsupported Varia SSIS Studio layout file.')
    expect(() => parseSqlLayoutFile(ssisLayoutFile(ssisLayout))).toThrow('Invalid or unsupported Varia layout file.')
  })

  it('computes header hiding, dock reference, header stripping, and hidden popout merge cleanly', () => {
    expect(ssisHidesHeader({ location: 'grid', panels: ['solutionExplorer'] }, false)).toBe(true)
    expect(ssisHidesHeader({ location: 'grid', panels: ['solutionExplorer'] }, true)).toBe(false)
    expect(ssisHidesHeader({ location: 'grid', panels: ['variables', 'search'] }, false)).toBe(false)

    const panels = [
      { id: 'solutionExplorer', location: 'grid' },
      { id: 'editor', location: 'grid' },
      { id: 'variables', location: 'grid' }
    ]
    expect(ssisDockReference('variables', panels)?.id).toBe('editor')
    expect(ssisDockReference('editor', panels)?.id).toBe('solutionExplorer')

    const withHeader = defaultSsisLayout(1200, 700)
    ;((withHeader.grid.root as { data: { data: { hideHeader?: boolean } }[] }).data[0].data).hideHeader = true
    const stripped = withoutSsisHeaderState(withHeader)
    expect(((stripped.grid.root as { data: { data: { hideHeader?: boolean } }[] }).data[0].data).hideHeader).toBeUndefined()

    const merged = mergeHiddenSsisPopoutLayout(defaultSsisLayout(1200, 700), [{
      id: crypto.randomUUID(),
      panes: ['variables'],
      active: 'variables',
      bounds: { x: 100, y: 100, width: 500, height: 400 }
    }])
    expect(merged.windows).toHaveLength(1)
    expect(merged.windows?.[0].panes).toEqual(['variables'])
  })

  it('persists ssis-layouts.json atomically, quarantines corrupt files, honors pathsRefused, and leaves workspace-layouts-v4.json untouched', async () => {
    const sqlPath = join(directory, sqlLayoutName)
    const ssisPath = join(directory, 'ssis-layouts.json')
    const sqlStore = new SqlLayoutStore(directory, Promise.resolve())
    await sqlStore.load()
    const sqlState = parseSqlLayoutState({ version: 4, current: defaultSqlLayout(1440, 900), saved: [] })
    await sqlStore.save(sqlState)
    const sqlBytesBefore = await readFile(sqlPath, 'utf8')

    const ssisStore = makeSsisStore(ssisPath)
    const ssisState: SsisLayoutState = {
      version: 1,
      current: defaultSsisLayout(1440, 900),
      saved: [{ id: crypto.randomUUID(), name: 'Package Debug', layout: defaultSsisLayout(1440, 900) }]
    }
    await ssisStore.save(ssisState)
    expect((await ssisStore.load()).state).toEqual(ssisState)
    expect(await readFile(sqlPath, 'utf8')).toBe(sqlBytesBefore)

    // Corrupt ssis-layouts.json is quarantined, never silently overwritten.
    await writeFile(ssisPath, '{not valid json', 'utf8')
    const recovered = await ssisStore.load()
    expect(recovered.state).toEqual(emptySsisLayoutState())
    expect(recovered.warning).toContain('invalid')
    const files = await readdir(directory)
    expect(files.some(name => name.startsWith('ssis-layouts.json.invalid-'))).toBe(true)

    // pathsRefused / smokeProfile refuses disk reads and writes cleanly.
    const refusedPath = join(directory, 'refused-ssis-layouts.json')
    const refusedStore = makeSsisStore(refusedPath, { pathsRefused: true })
    await refusedStore.save(ssisState)
    expect((await refusedStore.load()).state).toEqual(emptySsisLayoutState())
    expect((await readdir(directory)).includes('refused-ssis-layouts.json')).toBe(false)
  })
})
