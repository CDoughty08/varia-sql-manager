// A local table's column filters (LocalGrid's `filterable`): the header funnel's popover over the table's own values, and
// value filters kept by column and applied in memory, as an Activity Monitor pane's are in the backend (ActivityFilter.cs's
// Matches, mirrored here). The rows are the renderer's already (docs/architecture.md, Grid): nothing is read again.
import type { LiveFacet } from '../../../shared/live/schema'
import type { LocalCell, LocalTableData } from '../../../shared/results/local-table'
import type { ColumnFilterSource } from '../results/ColumnFilterPopover'
import { liveFilterSource, type LiveValueFilter } from '../live/live-filter'

/** A table's value filters by column index. */
export type LocalFilters = ReadonlyMap<number, LiveValueFilter>
export const noFilters: LocalFilters = new Map()

interface CompiledFilter {
  readonly column: number
  readonly blanks: boolean
  readonly nonBlanks: boolean
  readonly exclude: boolean
  readonly values: ReadonlySet<string> | undefined
}

const compileFilters = (filters: LocalFilters, except?: number): CompiledFilter[] => {
  const compiled: CompiledFilter[] = []
  for (const [column, filter] of filters) {
    if (column === except) continue
    compiled.push({
      column,
      blanks: !!filter.blanks,
      nonBlanks: !!filter.nonBlanks,
      exclude: !!filter.exclude,
      values: filter.values?.length ? new Set(filter.values) : undefined
    })
  }
  return compiled
}

const cellPassesCompiled = (cell: LocalCell, filter: CompiledFilter): boolean => {
  if (cell === null || cell === '') return filter.blanks
  return filter.exclude ? !filter.values?.has(cell) : filter.nonBlanks || !!filter.values?.has(cell)
}

const rowPassesCompiled = (row: readonly LocalCell[], filters: readonly CompiledFilter[]): boolean => {
  for (let i = 0; i < filters.length; i++) {
    const filter = filters[i]
    if (!cellPassesCompiled(row[filter.column] ?? null, filter)) return false
  }
  return true
}

/** Whether a cell passes a column's value filter: a blank (NULL or empty) cell passes only with (Blanks), another value when
 *  it is named (or, with `exclude`, when it is not), or with (Non-blanks). */
export function cellPasses(cell: LocalCell, filter: LiveValueFilter): boolean {
  if (cell === null || cell === '') return !!filter.blanks
  return filter.exclude ? !filter.values?.includes(cell) : !!filter.nonBlanks || !!filter.values?.includes(cell)
}

/** The indexes of the table's rows every filter keeps, in table order, or undefined when nothing filters. */
export function keptRows(table: LocalTableData, filters: LocalFilters): number[] | undefined {
  if (filters.size === 0) return undefined
  const compiled = compileFilters(filters)
  const kept: number[] = []
  for (let index = 0; index < table.rows.length; index++) {
    if (rowPassesCompiled(table.rows[index], compiled)) kept.push(index)
  }
  return kept
}

/** A column's values and counts over the rows the other columns' filters keep (blank text is (Blanks)), so the popover lists
 *  what the grid can show and a column's own filter never empties its list. */
export function localFacet(table: LocalTableData, column: number, filters: LocalFilters): LiveFacet {
  const compiled = compileFilters(filters, column)
  const counts = new Map<string, number>()
  for (let index = 0; index < table.rows.length; index++) {
    const row = table.rows[index]
    if (compiled.length > 0 && !rowPassesCompiled(row, compiled)) continue
    const text = row[column] ?? ''
    counts.set(text, (counts.get(text) ?? 0) + 1)
  }
  return { column: String(column), values: [...counts].map(([text, count]) => ({ text, count })) }
}

/** The most values one column's filter names; a local table holds at most localTableLimits.rows distinct ones. */
const maxValues = 10_000

/** The funnel source for a local table: its values from `table()` and `filters()` as they are when the popover opens, and OK
 *  hands `apply` the column's new filter (undefined: none). */
export function localFilterSource(o: { table(): LocalTableData; filters(): LocalFilters; apply(column: number, filter: LiveValueFilter | undefined): void }): ColumnFilterSource {
  const live = liveFilterSource({
    columnId: column => column >= 0 && column < o.table().columns.length ? String(column) : undefined,
    facet: id => localFacet(o.table(), Number(id), o.filters()),
    filterOf: id => o.filters().get(Number(id)),
    apply: (id, filter) => o.apply(Number(id), filter),
    maxValues
  })
  return { ...live, note: () => undefined }
}

/** The filters with one column's set or taken off. */
export function withFilter(filters: LocalFilters, column: number, filter: LiveValueFilter | undefined): LocalFilters {
  const next = new Map(filters)
  if (filter) next.set(column, filter)
  else next.delete(column)
  return next
}
