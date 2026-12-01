import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// Result values are untrusted SQL data, and so are the table designer's names and live views' series and tables: the
// grid, the results views, the designer and the live views write text only through Text nodes and React, never as markup.
const roots = ['src/renderer/src/grid', 'src/renderer/src/results', 'src/renderer/src/designer', 'src/renderer/src/live']
const sinks = /\b(innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|createContextualFragment)\b|document\.write|\.textContent\s*=(?!=)/
// Joined with / on every OS, so the paths match the literals below on Windows too.
const files = roots.flatMap(root => readdirSync(root).filter(name => /\.(ts|tsx)$/.test(name)).map(name => `${root}/${name}`))

describe('grid lint', () => {
  it('finds the grid and results sources', () => {
    expect(files).toEqual(expect.arrayContaining(['src/renderer/src/grid/GridView.ts', 'src/renderer/src/results/OutputPane.tsx', 'src/renderer/src/results/MessagesView.tsx',
      'src/renderer/src/designer/DesignerGrid.tsx', 'src/renderer/src/designer/TableDesigner.tsx', 'src/renderer/src/designer/TableDesignerService.ts',
      'src/renderer/src/live/ChartView.ts', 'src/renderer/src/live/LiveChart.tsx', 'src/renderer/src/live/LiveService.ts', 'src/renderer/src/live/LiveGrid.ts', 'src/renderer/src/live/LiveGridPane.tsx']))
  })
  it('writes no HTML from the grid or the results views', () => {
    const offenders = files.flatMap(file => readFileSync(file, 'utf8').split('\n').map((line, index) => [file, index + 1, line] as const)).filter(([, , line]) => sinks.test(line))
    expect(offenders.map(([file, line]) => `${file}:${line}`)).toEqual([])
  })
  it('writes cell and header text only through Text nodes', () => {
    const source = readFileSync('src/renderer/src/grid/GridView.ts', 'utf8')
    expect(source).toMatch(/\.nodeValue = displayText\(value\)/)
    expect(source).not.toMatch(/\.(innerText|textContent)\b/)
  })
  it('writes chart tooltips and announcements only through Text nodes', () => {
    const source = readFileSync('src/renderer/src/live/ChartView.ts', 'utf8')
    expect(source.match(/Text\.nodeValue = /g)?.length).toBeGreaterThanOrEqual(3)
    expect(source).not.toMatch(/\.(innerText|textContent|innerHTML)\b/)
  })
})

// Tabular data a user may copy shows through the shared grids (LocalGrid for a table the renderer holds; docs/architecture.md,
// Local tables), not a hand-made <table> or role="grid" list. Each surface that still draws its own table is listed with why,
// and with how many it draws, so a new one (or one more in a listed file) fails here until it moves to LocalGrid or is listed.
const ownTables: Record<string, { readonly count: number; readonly why: string }> = {
  'ConnectionDetailsDialog.tsx': { count: 1, why: 'a few detail rows compared side by side, not data' },
  'RecoveryDialog.tsx': { count: 1, why: 'a picker: each row is a checkbox choosing a query to recover' },
  'agent/CreateSeveral.tsx': { count: 3, why: 'editable rows and their resets; the results table is to move to LocalGrid' },
  'agent/FlowRunPanel.tsx': { count: 1, why: 'pending: the passes of a run are to move to LocalGrid' },
  'agent/JobDocument.tsx': { count: 2, why: 'editable: alerts with Remove/Keep, and the stale-edit conflict choices' },
  'agent/JobHistory.tsx': { count: 2, why: 'pending: both step tables are to move to LocalGrid' },
  'agent/JobSteps.tsx': { count: 1, why: 'editable: SSIS step parameter values' },
  'agent/OperatorDocument.tsx': { count: 2, why: 'editable: pager hours and notification checkboxes' },
  'agent/OperatorsDocument.tsx': { count: 1, why: 'editable: the alerts by operators matrix' },
  'agent/SchedulesDocument.tsx': { count: 1, why: 'pending: the schedules list (inline Enabled switch) is to move to LocalGrid' },
  'agent/SchedulesTimeline.tsx': { count: 1, why: 'a timeline drawing, not a table of values' },
  'designer/DesignerGrid.tsx': { count: 1, why: 'editable: Table Designer' },
  'dialogs/pages/AttachDatabasePage.tsx': { count: 2, why: 'editable: Attach As, owner and file paths' },
  'dialogs/pages/DatabaseStatePage.tsx': { count: 2, why: 'the one-row status grid (SSMS); the sessions list is to move to LocalGrid' },
  'dialogs/pages/DeleteObjectPage.tsx': { count: 2, why: 'the one-row status grid (SSMS); the sessions list is to move to LocalGrid' },
  'dialogs/pages/DetachDatabasePage.tsx': { count: 2, why: 'the one-row status grid with its options (SSMS); the files list is to move to LocalGrid' },
  'dialogs/pages/NewLoginPages.tsx': { count: 1, why: 'editable: mapped credentials' },
  'dialogs/pages/SecurablesPage.tsx': { count: 2, why: 'editable: securables and their permission boxes' },
  'dialogs/pages/UserMappingPage.tsx': { count: 1, why: 'editable: user mapping' },
  'explorer/FilterDialog.tsx': { count: 1, why: 'editable: filter operators and values' },
  'help/Samples.tsx': { count: 1, why: 'a fictional Getting Started sample of three rows' },
  'new-database/NewDatabase.tsx': { count: 2, why: 'editable: database files and options' },
  'properties/TableProperties.tsx': { count: 1, why: 'editable: extended properties' },
  'restore/RestoreDatabase.tsx': { count: 2, why: 'editable: backup sets to restore and their options' },
  'restore/RestoreFiles.tsx': { count: 2, why: 'editable: restore-as file paths' },
  'settings/shortcuts/MouseView.tsx': { count: 1, why: 'editable: gesture bindings' },
  'settings/shortcuts/ShortcutTable.tsx': { count: 1, why: 'editable: key bindings' },
  'ssis/SsisOperations.tsx': { count: 1, why: 'a task timeline drawing (bars against the usual end), not a table of values' }
}
const tableMarkup = /<table\b|<[a-zA-Z][\w.]*\b[^<>]*\srole=["'](?:grid|table|treegrid)["']/g
const renderer = 'src/renderer/src'
const tsx = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? tsx(`${dir}/${entry.name}`) : entry.name.endsWith('.tsx') ? [`${dir}/${entry.name}`] : [])

describe('own tables', () => {
  it('draws tabular data only through the shared grids, apart from the surfaces listed with why', () => {
    // The grid's own frame (GridShell, role="grid") is the shared grid.
    const found = Object.fromEntries(tsx(renderer).filter(file => !file.startsWith(`${renderer}/grid/`)).map(file => [file.slice(renderer.length + 1), readFileSync(file, 'utf8').match(tableMarkup)?.length ?? 0] as const).filter(([, count]) => count > 0))
    expect(found).toEqual(Object.fromEntries(Object.entries(ownTables).map(([file, own]) => [file, own.count])))
  })
})
