import { describe, expect, it } from 'vitest'
import { queryHintCatalog, queryHintIds, type QueryHintId } from '../src/shared/query-hints/catalog'

const inline: QueryHintId[] = [
  'outputType', 'nullability', 'insertTarget', 'implicitConversion', 'narrowing', 'lineage', 'ordinal', 'argument',
  'starCount', 'starPreview', 'starAction', 'relationship', 'partialKey', 'setMapping', 'trace'
]
const statement: QueryHintId[] = [
  'run', 'describeSchema', 'lastRun', 'duration', 'rowCount', 'viewResults', 'viewHistory', 'viewPlan', 'viewJob',
  'cteColumns', 'cteReferences', 'cteSchema', 'ctePreview', 'tempColumns', 'tempReads', 'tempWrites', 'tempSchema',
  'objectKind', 'objectColumns', 'objectIndexes', 'objectPeek', 'scanBytes', 'scanCost', 'estimateDetails'
]

describe('query hint catalogue', () => {
  it('gives each independent inline hint and statement hint a stable ID', () => {
    expect(queryHintIds).toHaveLength(39)
    expect(queryHintIds.filter(id => queryHintCatalog[id].surface === 'inline').sort()).toEqual(inline.toSorted())
    expect(queryHintIds.filter(id => queryHintCatalog[id].surface === 'statement').sort()).toEqual(statement.toSorted())
  })

  it('scopes engine-specific hints without hiding shared features', () => {
    for (const id of queryHintIds) {
      const expected = ['describeSchema', 'objectIndexes'].includes(id) ? ['sqlserver']
        : ['viewJob', 'scanBytes', 'scanCost', 'estimateDetails'].includes(id) ? ['bigquery']
          : ['sqlserver', 'bigquery']
      expect(queryHintCatalog[id].providers, id).toEqual(expected)
    }
  })

  it('keeps the three server actions on demand and lets every other hint inherit the general mode', () => {
    for (const id of queryHintIds) {
      const explicit = ['run', 'describeSchema', 'ctePreview'].includes(id)
      expect(queryHintCatalog[id].defaultMode, id).toBe(explicit ? 'onDemand' : 'inherit')
      if (explicit) expect(queryHintCatalog[id].topic, id).toBeNull()
    }
  })

  it('groups mappings, schema exploration and execution evidence independently', () => {
    const inTopic = (topic: string | null) => queryHintIds.filter(id => queryHintCatalog[id].topic === topic).sort()
    expect(inTopic('reviewImports')).toEqual(['implicitConversion', 'insertTarget', 'narrowing', 'setMapping', 'trace'])
    expect(inTopic('reviewExecution')).toEqual(['duration', 'estimateDetails', 'lastRun', 'rowCount', 'scanBytes', 'scanCost', 'viewHistory', 'viewJob', 'viewPlan', 'viewResults'])
    expect(inTopic(null)).toEqual(['ctePreview', 'describeSchema', 'ordinal', 'run'])
    expect(inTopic('exploreSchema')).toHaveLength(20)
  })

  it('has distinct labels and single-line samples without style markers', () => {
    const labels = new Set<string>()
    for (const id of queryHintIds) {
      const { label, sample } = queryHintCatalog[id]
      for (const text of [label, sample]) {
        expect(text.trim(), id).not.toBe('')
        expect(text, id).toBe(text.trim())
        expect(text, id).not.toMatch(/[\r\n\t]/)
      }
      expect(sample, id).not.toMatch(/^\[.*\]$|^⟨.*⟩$|^· /)
      expect(labels.has(label.toLowerCase()), id).toBe(false)
      labels.add(label.toLowerCase())
    }
    expect(queryHintCatalog.outputType.sample).toBe('tinyint')
    expect(queryHintCatalog.insertTarget.sample).toBe('→ INSERT FirstName')
  })
})
