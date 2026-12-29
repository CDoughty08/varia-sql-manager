import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { releaseNoteGroups, releaseNotesMarkdown, releaseNotesSchema, type ReleaseNotes } from '../src/shared/releases/schema'
import ReleaseNotesView, { releaseVersionOptions } from '../src/renderer/src/release-notes/ReleaseNotes'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { workbenchFixture } from './fixtures/workbench'
import { releaseRecord } from './fixtures/releases'

// A synthetic grouped release beside the real archive, so the reader can be rendered without a published grouped record.
const grouped: ReleaseNotes = vi.hoisted(() => ({
  schema: 1, version: '9.0.0', releasedOn: '2026-12-01', summary: 'A grouped update.',
  changes: [
    { category: 'added', title: 'Lead change', text: 'Leads the section without an area.' },
    { category: 'added', area: 'Google BigQuery', title: 'Windowed results', text: 'Rows stay in BigQuery.' },
    { category: 'added', area: 'SQL Server Agent', title: 'Job document', text: 'A job opens in its own tab.' },
    { category: 'added', area: 'Google BigQuery', title: 'Job History', text: 'Lists the project jobs.' },
    { category: 'fixed', title: 'Flat fix', text: 'A category without areas stays a flat list.' }
  ]
}) as ReleaseNotes)
vi.mock('../src/shared/releases/catalog', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/shared/releases/catalog')>()
  const bundledReleaseNotes = [grouped, ...actual.bundledReleaseNotes]
  return { bundledReleaseNotes, releaseNotesFor: (version: string | undefined) => bundledReleaseNotes.find(record => record.version === version) }
})

describe('release note areas', () => {
  it('are optional, bounded plain text, and a record is not capped at a fixed number of changes', () => {
    expect(releaseNotesSchema.parse(grouped)).toEqual(grouped)
    const record = releaseRecord(), change = record.changes[0]
    for (const area of ['', '<b>x</b>', 'x'.repeat(81)]) expect(releaseNotesSchema.safeParse({ ...record, changes: [{ ...change, area }] }).success).toBe(false)
    const many = Array.from({ length: 200 }, (_, index) => ({ category: 'fixed' as const, area: `Area ${index % 7}`, title: `Fix ${index}`, text: 'Fixed.' }))
    expect(releaseNotesSchema.safeParse({ ...record, changes: many }).success).toBe(true)
  })
  it('group a category with ungrouped changes first, then areas in first-appearance order', () => {
    const groups = releaseNoteGroups(grouped.changes.filter(change => change.category === 'added'))
    expect(groups.map(group => [group.area, group.changes.map(change => change.title)])).toEqual([
      [undefined, ['Lead change']], ['Google BigQuery', ['Windowed results', 'Job History']], ['SQL Server Agent', ['Job document']]
    ])
  })
  it('export as subheadings one level below the category, and leave flat records unchanged', () => {
    expect(releaseNotesMarkdown(grouped, 'changelog')).toContain([
      '### New and improved', '', '- **Lead change:** Leads the section without an area\\.', '', '#### Google BigQuery', '',
      '- **Windowed results:** Rows stay in BigQuery\\.', '- **Job History:** Lists the project jobs\\.', '', '#### SQL Server Agent', '',
      '- **Job document:** A job opens in its own tab\\.', '', '### Fixes', '', '- **Flat fix:**'
    ].join('\n'))
    expect(releaseNotesMarkdown(grouped)).toContain('## New and improved\n\n- **Lead change:** Leads the section without an area\\.\n\n### Google BigQuery\n')
    const flat = releaseRecord()
    expect(releaseNotesMarkdown(flat, 'changelog')).toBe('## [1.2.3] - 2026-01-02\n\nAn update for everyday work\\.\n\n### New and improved\n\n- **A new capability:** A useful behavior is now available\\.\n\n### Things to know\n\n- **Availability:** This capability requires a supported server\\.\n')
  })
  it('render as labelled area sections in the reader, with flat categories and records drawn as before', async () => {
    const fixture = workbenchFixture()
    await Promise.resolve()
    fixture.api.pushUpdate({ currentVersion: '0.8.0', kind: 'nsis', enabled: true, status: 'idle' })
    fixture.releaseNotes.open('9.0.0')
    const render = () => renderToStaticMarkup(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(ReleaseNotesView, { documentId: fixture.releaseNotes.getSnapshot().documentId! }) }))
    const html = render()
    expect(html).toContain('<section class="release-note"><h3>Lead change</h3>')
    expect(html).toContain('<section class="release-note-area" aria-label="Google BigQuery"><h3 class="release-note-area-title">Google BigQuery</h3><section class="release-note"><h4>Windowed results</h4>')
    expect(html.indexOf('Job History')).toBeLessThan(html.indexOf('SQL Server Agent'))
    fixture.releaseNotes.select('0.8.0')
    const flat = render()
    expect(flat).not.toContain('release-note-area')
    expect(flat).not.toContain('<h4>')
    // UI-296: choosing an older release keeps the Release picker newest-first instead of moving it to the top.
    const optionValues = [...flat.matchAll(/<option[^>]*value="([^"]+)"/g)].map(match => match[1])
    expect(optionValues[0]).toBe('9.0.0')
    expect(optionValues).toContain('0.8.0')
    expect(optionValues.indexOf('0.8.0')).toBeGreaterThan(optionValues.indexOf('0.10.0'))
    fixture.dispose()
  })

  it('keeps release picker options newest-first and inserts missing versions in numeric version order (UI-296)', () => {
    const bundled = ['0.13.2', '0.13.1', '0.11.0', '0.10.0', '0.9.1']
    expect(releaseVersionOptions(bundled, '0.11.0', '0.13.2')).toEqual(bundled)
    expect(releaseVersionOptions(bundled, '0.9.5', '0.13.3')).toEqual(['0.13.3', '0.13.2', '0.13.1', '0.11.0', '0.10.0', '0.9.5', '0.9.1'])
    expect(releaseVersionOptions(bundled, '0.10.2', '0.8.0')).toEqual(['0.13.2', '0.13.1', '0.11.0', '0.10.2', '0.10.0', '0.9.1', '0.8.0'])
  })
})
