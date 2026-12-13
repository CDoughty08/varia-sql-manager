import { expect, it, vi } from 'vitest'
import {
  defaultWorkspaceLayout, maxLayoutFileBytes, maxLayoutStateBytes, outputPaneIds,
  paneIds, paneTitles, parseWorkspaceLayout, popoutPaneIds
} from '../src/shared/legacy-sql-layouts'
import { parseSqlLayoutFile, upgradeSqlLayoutState } from '../src/shared/sql-layout-upgrade'

// The upgrade must still work when the current SQL dock no longer defines output panes.
vi.mock('../src/shared/layouts', () => ({}))

it('keeps the SQL v1–3 reader and its limits independent of the active dock', () => {
  expect(maxLayoutFileBytes).toBe(200_000)
  expect(maxLayoutStateBytes).toBe(1_000_000)
  expect(paneIds).toEqual(['explorer', 'editor', 'results', 'messages', 'plan', 'statistics'])
  expect(outputPaneIds).toEqual(['results', 'messages', 'plan', 'statistics'])
  expect(popoutPaneIds).toEqual(['explorer', ...outputPaneIds])
  expect(paneTitles).toEqual({
    explorer: 'Object Explorer', editor: 'Query editor', results: 'Results', messages: 'Messages',
    plan: 'Execution plan', statistics: 'Client Statistics'
  })
  const current = defaultWorkspaceLayout(1200, 800)
  for (const version of [2, 3]) {
    const upgraded = upgradeSqlLayoutState({ version, current, saved: [] })
    expect(upgraded.report).toBeUndefined()
    expect(upgraded.seed).toBe(0.34)
    const layout = parseSqlLayoutFile({ kind: 'varia-workspace-layout', version, layout: current })
    expect(layout).toEqual(upgraded.state.current)
    expect(Object.keys(layout.panels).sort()).toEqual(['editor', 'explorer'])
  }
  const legacy = {
    grid: { width: 960, height: 700, orientation: 'VERTICAL', root: { type: 'branch', data: [
      { type: 'leaf', size: 420, data: { id: 'a', views: ['editor'] } },
      { type: 'leaf', size: 280, data: { id: 'b', views: ['output'] } }
    ] } },
    panels: { editor: { id: 'editor' }, output: { id: 'output' } }
  }
  expect(upgradeSqlLayoutState({ version: 1, current: legacy, saved: [] }).seed).toBe(0.4)
  expect(() => parseWorkspaceLayout(legacy)).toThrow()
})

it('keeps historical grid, popout and complexity limits on legacy imports', () => {
  const current = defaultWorkspaceLayout(1200, 800)
  const popout = {
    id: crypto.randomUUID(), panes: ['statistics'], active: 'statistics',
    bounds: { x: -32_000, y: 32_000, width: 240, height: 160 }
  }
  const value = { ...current, grid: { ...current.grid, width: 32_000 }, windows: [popout] }
  expect(parseWorkspaceLayout(value).panels.editor.title).toBe('Query editor')
  expect(() => parseWorkspaceLayout({ ...value, grid: { ...value.grid, width: 32_001 } })).toThrow()
  for (const invalid of [{ x: -32_001 }, { height: 159 }, { width: 239 }, { width: 16_001 }]) {
    const windows = [{ ...popout, bounds: { ...popout.bounds, ...invalid } }]
    expect(() => parseWorkspaceLayout({ ...value, windows })).toThrow()
  }
  expect(() => parseWorkspaceLayout(Array(5000).fill(null))).toThrow(/complex/)
})
