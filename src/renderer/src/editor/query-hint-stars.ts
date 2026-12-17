import {
  expandStarTarget, isDirectStarSource, selectedStarSources, starPathKey, type ExpandStarDefaults, type ExpandedColumnEntry,
  type ExpandStarResult, type StarTarget
} from '../../../shared/completion/expand-star'
import { languageLimits } from '../../../shared/language-service'
import type { LanguageLookupAnswer } from '../../../shared/language-lookup'
import { queryHintLimits, type QueryHintItem, type QueryHintProjection } from '../../../shared/query-hints/facts'
import type { QueryHintsResult } from '../../../shared/query-hints/ipc'

type Star = Extract<QueryHintItem, { kind: 'star' }>
export interface QueryHintStar {
  readonly star: Star
  readonly qualified: boolean
  readonly columns: readonly (ExpandedColumnEntry & { readonly type?: string })[]
  readonly invoke?: () => Promise<void>
}

function answer(projection: QueryHintProjection, big: boolean): LanguageLookupAnswer {
  return {
    state: 'ready', path: projection.path, truncated: false,
    object: { name: projection.path[2], kind: big ? 'bqTable' : 'table', detailed: true, ...!big && { starVisibilityKnown: true as const } },
    items: projection.columns.map(name => ({ kind: big ? 'bqColumn' : 'column', name }))
  }
}

/** Join the two parsers only on the original spans and exact source identities. No lookup cache,
 * background request or fallback to the user's connection is available to this resolver. */
export async function resolveHotStars(
  graph: QueryHintsResult, targets: readonly StarTarget[], defaults: ExpandStarDefaults, length: number, maxColumns: number,
  current: () => boolean, invoke?: (target: StarTarget, result: ExpandStarResult) => Promise<void>, eligible?: (star: Star) => boolean
): Promise<readonly QueryHintStar[]> {
  const items = new Map(graph.items.map(item => [item.id, item]))
  const parsed = new Map(targets.map(target => [target.span.start, target]))
  const projections = new Map(graph.projections?.map(p => [starPathKey(p.path), p]))
  const answers = new Map<string, LanguageLookupAnswer>()
  const results: QueryHintStar[] = []
  let work = 0, characters = 0, attempts = 0
  for (const star of graph.items) {
    if (star.kind !== 'star' || star.source === undefined && !star.sources || eligible && !eligible(star)) continue
    if (!current()) return []
    const target = parsed.get(star.span.start)
    if (!target || target.inExists || target.span.end !== star.span.end) continue
    if (++attempts > 100 || (work += target.sources.length) > queryHintLimits.edges) break
    const selected = selectedStarSources(target, graph.provider)
    const ids = star.sources ?? [star.source!]
    if (selected?.length !== ids.length) continue
    const bound = new Map<typeof selected[number], QueryHintProjection>()
    const proven = selected.every((source, index) => {
      const node = items.get(ids[index])
      if (node?.kind !== 'source' || node.scope !== star.scope || !source.span ||
        source.span.start !== node.span.start || source.span.end !== node.span.end ||
        (node.name && 'value' in node.name ? node.name.value : undefined) !== source.refName) return false
      if (node.local) return isDirectStarSource(target, source)
      if (source.kind !== 'object' || !node.path) return false
      const key = starPathKey(node.path), projection = projections.get(key)
      if (!projection || !source.parts.length || source.parts.length > 3 ||
        source.parts.some((part, i) => part && part !== node.path![3 - source.parts.length + i])) return false
      const big = graph.provider === 'bigquery'
      if (big) {
        if (source.parts.some(part => !part) || source.parts.length < 3 && defaults.project !== node.path[0] ||
          source.parts.length < 2 && defaults.dataset !== node.path[1]) return false
      } else if (source.parts.length < 3 && (source.databaseOverride ?? defaults.database) !== node.path[0]) return false
      if (!answers.has(key)) answers.set(key, answer(projection, big))
      bound.set(source, projection)
      return true
    })
    if (!proven) continue

    // Canonical paths use the verified project and dataset or database and schema. Preserve the original alias.
    const sources = target.sources.map(source => {
      const projection = bound.get(source)
      return source.kind === 'object' && projection ? { ...source, parts: projection.path } : source
    })
    const expanded = await expandStarTarget({ ...target, sources }, {
      dialect: graph.provider, defaults, maxColumns,
      maxReplacementCharacters: languageLimits.documentCharacters - length + star.span.end - star.span.start,
      lookup: async requests => {
        const batch: LanguageLookupAnswer[] = []
        for (const request of requests) {
          const hit = answers.get(starPathKey(request.path))
          if (!hit) return
          batch.push(hit)
        }
        return batch
      }
    })
    if (!current()) return []
    if ((expanded.status !== 'ok' && expanded.status !== 'capExceeded') || expanded.budgetExceeded ||
      !expanded.replacement || !expanded.columns?.length || expanded.columns.length !== expanded.columnCount) continue
    characters += expanded.replacement.length
    if (characters > languageLimits.documentCharacters) break
    // Use positional type evidence only for exact concatenations. EXCEPT can shift an ordinal,
    // REPLACE can change its type and USING can merge several inputs into one output.
    let columns: QueryHintStar['columns'] = expanded.columns
    if (bound.size === selected.length && !target.exceptColumns.length && !target.replaceItems.length &&
      (target.qualifier || !target.block.usingJoins?.length)) {
      const flattened = selected.flatMap(source => {
        const { columns, types } = bound.get(source)!
        return columns.map((name, i) => ({ name, type: types?.[i] }))
      })
      if (flattened.length !== columns.length || columns.some((column, i) => column.name !== flattened[i].name)) continue
      columns = columns.map((column, i) => flattened[i].type ? { ...column, type: flattened[i].type! } : column)
    }
    results.push({ star, qualified: !!target.qualifier, columns, ...invoke && { invoke: () => invoke(target, expanded) } })
  }
  return results
}
