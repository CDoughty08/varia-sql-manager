import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// Result values are untrusted SQL data, and so are the table designer's names, live views' series and tables, and SSIS
// Studio's XML/project data: the grid, results, designer, live views and SSIS Studio write text only through Text nodes
// and React, never as markup.
const roots = ['src/renderer/src/grid', 'src/renderer/src/results', 'src/renderer/src/designer', 'src/renderer/src/live', 'src/renderer/src/ssis-studio']
const sinks = /\b(innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|createContextualFragment)\b|document\.write|\.textContent\s*=(?!=)/
// Recursive scan with / normalization so nested subdirectories (canvas/**, editors/**) match literals on Windows too.
const files = roots.flatMap(root => readdirSync(root, { recursive: true, encoding: 'utf8' })
  .map(name => name.replace(/\\/g, '/'))
  .filter(name => /\.(ts|tsx)$/.test(name))
  .map(name => `${root}/${name}`))

describe('grid lint', () => {
  it('finds the grid, results, designer, live and ssis-studio sources', () => {
    expect(files).toEqual(expect.arrayContaining(['src/renderer/src/grid/GridView.ts', 'src/renderer/src/results/OutputPane.tsx', 'src/renderer/src/results/MessagesView.tsx',
      'src/renderer/src/designer/DesignerGrid.tsx', 'src/renderer/src/designer/TableDesigner.tsx', 'src/renderer/src/designer/TableDesignerService.ts',
      'src/renderer/src/live/ChartView.ts', 'src/renderer/src/live/LiveChart.tsx', 'src/renderer/src/live/LiveService.ts', 'src/renderer/src/live/LiveGrid.ts', 'src/renderer/src/live/LiveGridPane.tsx',
      'src/renderer/src/ssis-studio/Shell.tsx', 'src/renderer/src/ssis-studio/StartPage.tsx', 'src/renderer/src/ssis-studio/WorkspaceSwitcher.tsx']))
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
