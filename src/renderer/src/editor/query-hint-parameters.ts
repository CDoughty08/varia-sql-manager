import type { QueryHintsResult } from '../../../shared/query-hints/ipc'
import type { ParameterProof } from '../bigquery/parameter-proof'
import type { OutputOverlay } from './query-hint-output-schema'

/** Only a whole parameter expression has the slot's declared type. Alias ranges, arithmetic,
 * casts and nested references do not. No nullability claims are derived from a current value. */
export function parameterOverlay(facts: QueryHintsResult, proof?: ParameterProof, verified?: OutputOverlay): OutputOverlay | undefined {
  if (!proof?.slots.length || facts.provider !== 'bigquery') return verified
  const byStart = new Map(proof.slots.map(slot => [slot.start, slot]))
  const result = new Map(verified)
  for (const item of facts.items) {
    if (item.kind !== 'output' || item.type && 'value' in item.type) continue
    const slot = byStart.get(item.span.start), prior = verified?.get(item.id)
    if (!slot || item.span.end !== slot.end || prior?.type) continue
    const base = slot.array ? 'ARRAY<' + slot.type + '>' : slot.type
    result.set(item.id, { typeConflict: false, nullabilityConflict: false, ...prior,
      type: { value: { base }, evidence: 'parameter' } })
  }
  return result
}
