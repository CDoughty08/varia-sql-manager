// @vitest-environment happy-dom
// The results strip names the result memory budget a query stopped at, not the figure in force now: the limit can be changed
// while the backend runs (results.setMemoryLimit), so a query that filled an 8 GiB budget must not say a 1 GiB one was full.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadingText, loadOffer, plainHighlightNote, plainNote, previewCapped, truncationText, windowedFullText, windowedNoRoomText, windowedText } from '../src/renderer/src/grid/ResultGrid'

const GiB = 1024 ** 3
const now = { usedBytes: 0, globalBytes: 1 * GiB, queryBytes: GiB / 2, generation: 1, seq: 4 }

describe('the truncation strip\'s budget figure', () => {
  it('names the figure the query stopped at when the summary has one', () => {
    const text = truncationText({ truncated: 'globalBudget', rowsStored: 10, rowsRead: 20, budget: { ...now, stoppedBytes: 8 * GiB } })
    expect(text).toContain('(8,192 MB)')
    expect(text).not.toContain('(1,024 MB)')
    expect(truncationText({ truncated: 'queryBudget', rowsStored: 10, rowsRead: 20, budget: { ...now, stoppedBytes: 4 * GiB } })).toContain('(4,096 MB)')
  })

  it('is a plain description for a Pivot or highlights, a warning only for cut, partial or outdated ones', () => {
    const pivoted = { approximate: false }
    expect(plainHighlightNote({ pivoted, outOfDate: false })).toBe(true)
    expect(plainHighlightNote({ outOfDate: false, marked: { truncated: false } })).toBe(true)
    expect(plainHighlightNote({ outOfDate: false, marked: { truncated: true } })).toBe(false)
    expect(plainHighlightNote({ pivoted, outOfDate: true })).toBe(false)
    expect(plainHighlightNote({ pivoted: { approximate: true }, outOfDate: false })).toBe(false)
    expect(plainHighlightNote({ pivoted: { approximate: false, partial: true }, outOfDate: false })).toBe(false)
  })

  it('is a plain description for a windowed result and what is on its way, a warning only for missing rows', () => {
    for (const text of [windowedText, windowedFullText, windowedNoRoomText]) expect(plainNote(text, undefined)).toBe(true)
    const progress = loadingText('loading', { rowsAvailable: 1, rowsTotal: 9, residence: 'memory' })
    expect(plainNote(progress, progress)).toBe(true)
    expect(plainNote(truncationText({ truncated: 'rowLimit', rowsStored: 0, rowsRead: 500, residence: 'remote', rowsAvailable: 100 }), undefined)).toBe(false)
    expect(plainNote('Showing the first 4,095 rows as columns. ' + windowedText, undefined)).toBe(false)
    expect(plainNote(undefined, undefined)).toBe(false)
  })

  it('says a windowed BigQuery result is capped at the rows a grid reads or the rows-kept limit, never that 0 rows are shown', () => {
    const text = truncationText({ truncated: 'rowLimit', rowsStored: 0, rowsRead: 3_000_000_000, residence: 'remote', rowsAvailable: 2_147_483_647 })
    expect(text).toBe('Only the first 2,147,483,647 of 3,000,000,000 rows can be shown: a grid reads at most 2,147,483,647 rows of a result windowed in BigQuery.')
    expect(truncationText({ rowsStored: 0, rowsRead: 500, residence: 'remote', rowsAvailable: 500 })).toBeUndefined()
    // A windowed result of exactly the cap that is not truncated (the backend truncates only past it) says nothing either.
    expect(truncationText({ rowsStored: 0, rowsRead: 2_147_483_647, residence: 'remote', rowsAvailable: 2_147_483_647 })).toBeUndefined()
    // Capped by Rows kept per execution instead: the strip names that limit, with the rows the grid can read.
    // It says where that limit is set, which BigQuery results follow too, and that BigQuery ran the query in full.
    const bigQueryLimit = 'Only the first 1,000 of 1,000,000 rows are shown: the limit on rows kept per execution was reached (Rows kept per execution, in Tools › Options › Query Results › SQL Server › Results to Grid, applies to BigQuery results too). The query ran in full.'
    expect(truncationText({ truncated: 'rowLimit', rowsStored: 0, rowsRead: 1_000_000, residence: 'remote', rowsAvailable: 1000 })).toBe(bigQueryLimit)
    expect(truncationText({ truncated: 'rowLimit', rowsStored: 1000, rowsRead: 1_000_000, residence: 'memory', bigQuery: true })).toBe(bigQueryLimit)
    expect(truncationText({ truncated: 'rowLimit', rowsStored: 1000, rowsRead: 1_000_000 }))
      .toBe('Only the first 1,000 of 1,000,000 rows are shown: the limit on rows kept per execution was reached (Tools › Options › Query Results › SQL Server › Results to Grid). Execution continued.')
    // The grid hands it the snapshot whole, so its residence and the rows it can read are never left out.
    const grid = readFileSync(join(__dirname, '..', 'src', 'renderer', 'src', 'grid', 'ResultGrid.tsx'), 'utf8')
    expect(grid.match(/truncationText\(/g)).toHaveLength(2)
    expect(grid).toContain("{ ...snapshot, budget, bigQuery: provider === 'bigquery', preview: previewed }")
  })

  it('says how much of a table Preview Rows reads, as a fact and with no limit to change', () => {
    const preview = { truncated: 'rowLimit' as const, rowsStored: 1000, rowsRead: 60_000, bigQuery: true, preview: true }
    expect(truncationText(preview)).toBe('First 1,000 of 60,000 rows (Preview Rows reads at most 1,000).')
    expect(previewCapped(preview)).toBe(true)
    // A lower limit of the user's, or a full budget, stopped it before that.
    expect(truncationText({ ...preview, rowsStored: 500 })).toContain('the limit on rows kept per execution was reached')
    expect(truncationText({ ...preview, truncated: 'globalBudget', budget: now })).toContain('(1,024 MB)')
    expect(previewCapped({ ...preview, truncated: 'globalBudget' })).toBe(false)
    expect(previewCapped({ ...preview, preview: false })).toBe(false)
  })

  it('falls back to the current half or whole budget without one', () => {
    expect(truncationText({ truncated: 'globalBudget', rowsStored: 10, rowsRead: 20, budget: now })).toContain('(1,024 MB)')
    expect(truncationText({ truncated: 'queryBudget', rowsStored: 10, rowsRead: 20, budget: now })).toContain('(512 MB)')
    expect(truncationText({ truncated: 'queryBudget', rowsStored: 10, rowsRead: 20 })).toContain('the result memory budget is full')
  })
})

describe('a windowed result loading into memory', () => {
  it('says how many rows have loaded of those it showed, or that it is stopping', () => {
    expect(loadingText('', { rowsAvailable: 0 })).toBeUndefined()
    expect(loadingText('loading', { rowsAvailable: 1_200, rowsExpected: 5_000, rowsTotal: 9_000, residence: 'memory' })).toBe('Loading into memory: 1,200 of 5,000 rows.')
    expect(loadingText('loading', { rowsAvailable: 0, rowsTotal: 9_000, residence: 'memory' })).toBe('Loading into memory: 0 of 9,000 rows.')
    // Before the switch (and after a refused load switched back) the windowed rows are not the load's: no count.
    expect(loadingText('loading', { rowsAvailable: 5_000, rowsTotal: 5_000, residence: 'remote' })).toBe('Loading into memory…')
    expect(loadingText('stopping', { rowsAvailable: 10 })).toBe('Stopping the load: the result stays windowed in BigQuery.')
  })
})

describe('what a windowed result strip offers about loading', () => {
  it('offers Stop while loading, and Load only beside the windowed note', () => {
    expect(loadOffer({ loading: 'loading', loadable: false, other: 'Loading into memory…', stopping: false })).toBe('stop')
    expect(loadOffer({ loading: 'stopping', loadable: false, other: 'Stopping', stopping: false })).toBeUndefined()
    expect(loadOffer({ loading: '', loadable: true, other: windowedText, stopping: false })).toBe('load')
    // Too large for the memory free: the strip says so and offers nothing.
    expect(loadOffer({ loading: '', loadable: false, other: windowedFullText, stopping: false })).toBeUndefined()
    expect(windowedFullText).toContain('too large to load')
    // Beside a truncation, a highlight count or the run's Stop query, Load is not offered.
    expect(loadOffer({ loading: '', loadable: true, other: 'Only the first 2,147,483,647 of 3,000,000,000 rows can be shown', stopping: false })).toBeUndefined()
    expect(loadOffer({ loading: '', loadable: true, other: windowedText, stopping: true })).toBeUndefined()
    expect(loadOffer({ loading: '', loadable: false, other: windowedText, stopping: false })).toBeUndefined()
  })
})
