// The smoke test exercises IPC and the real editor. Only these exact, fictional snapshots have indexed facts.
export const hintSamples = {
  sqlserver: 'SELECT\n    a,\n    b\nFROM dbo.SampleColumns\nORDER BY 2',
  bigquery: 'SELECT\n    id,\n    customer\nFROM `varia-fake.sales.orders`\nORDER BY 2'
}

// The caret ends on FROM, outside the existing Quick Fix's automatic wildcard trigger.
export const starSample = 'SELECT *\nFROM dbo.Orders o'

export function queryHintReply({ context, version, text, families }) {
  const provider = context.providerId
  const items = []
  const result = { version, provider, items, edges: [], isIncomplete: false, reasons: [], ...context.connectionId ? { attachSequence: 0 } : {} }
  if (provider === 'sqlserver' && text.replaceAll('\r\n', '\n') === starSample && context.connectionId && context.database === 'AppData' &&
    families.some(id => ['starCount', 'starAction', 'starPreview'].includes(id))) {
    const path = ['AppData', 'dbo', 'Orders']
    const start = text.indexOf('dbo.Orders')
    items.push(
      { id: 0, kind: 'scope', span: { start: 0, end: text.length }, returnsRows: true },
      { id: 1, kind: 'star', scope: 0, span: { start: 7, end: 8 }, source: 2 },
      { id: 2, kind: 'source', scope: 0, path, span: { start, end: start + 'dbo.Orders'.length }, name: { value: 'o', evidence: 'syntax' } }
    )
    return {
      ...result, isIncomplete: true, reasons: ['unknownWidth'],
      projections: [{
        path, columns: ['OrderId', 'CustomerId', 'PlacedAt', 'TotalAmount'],
        ...families.includes('starPreview') ? { types: ['int', 'int', 'datetime2(3)', 'decimal(19,4)'] } : {}
      }]
    }
  }
  if (!context.connectionId || text.replaceAll('\r\n', '\n') !== hintSamples[provider]) return result
  items.push({ id: 0, kind: 'scope', span: { start: 0, end: text.length }, returnsRows: true })
  const column = (ordinal, name, type, nullable) => {
    const start = text.indexOf('    ' + name) + 4
    items.push({
      id: ordinal, ordinal, kind: 'output', scope: 0, form: 'column', span: { start, end: start + name.length },
      name: { value: name, evidence: 'syntax' },
      ...families.includes('outputType') ? { type: { value: type, evidence: 'index' } } : {},
      ...families.includes('nullability') && nullable !== undefined ? { nullable: { value: nullable, evidence: 'index' } } : {}
    })
  }
  if (provider === 'sqlserver') {
    column(1, 'a', { base: 'tinyint' }, false)
    column(2, 'b', { base: 'varchar', capacity: { size: 64, unit: 'bytes' } }, true)
  } else {
    column(1, 'id', { base: 'INT64' })
    column(2, 'customer', { base: 'STRING' })
    // This version of the BigQuery catalog has top-level types, but no column mode.
    if (families.includes('nullability')) {
      result.isIncomplete = true
      result.reasons.push('incompleteMetadata')
    }
  }
  if (families.includes('ordinal')) items.push({
    id: 3, kind: 'ordinal', scope: 0, output: 2, clause: 'orderBy', span: { start: text.length - 1, end: text.length }
  })
  return result
}
