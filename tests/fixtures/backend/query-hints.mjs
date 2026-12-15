// The smoke test exercises IPC and the real editor. Only these exact, fictional snapshots have indexed facts.
export const hintSamples = {
  sqlserver: 'SELECT\n    a,\n    b\nFROM dbo.SampleColumns\nORDER BY 2',
  bigquery: 'SELECT\n    id,\n    customer\nFROM `varia-fake.sales.orders`\nORDER BY 2'
}

// The caret ends on FROM, outside the existing Quick Fix's automatic wildcard trigger.
export const starSample = 'SELECT *\nFROM dbo.Orders o'
export const wideStarSample = 'SELECT *\nFROM dbo.DailyMetrics o'
export const wideStarColumns = Array.from({ length: 201 }, (_, i) => 'Metric' + String(i + 1).padStart(3, '0'))

export const importSample = 'INSERT INTO Contacts (CustomerId, PostalCode)\n' +
  'SELECT\n    account AS id,\n    zip AS code\nFROM Customers\n' +
  'UNION ALL\nSELECT\n    customer_id,\n    postcode\nFROM Subscribers'

function importReply(result, text, families) {
  const { items, edges } = result
  const span = (part, tail = false) => {
    const start = tail ? text.lastIndexOf(part) : text.indexOf(part)
    return { start, end: start + part.length }
  }
  const name = value => ({ value, evidence: 'syntax' })
  const link = (kind, from, to) => edges.push({ kind, from, to, evidence: 'syntax' })
  items.push(
    { id: 0, kind: 'scope', destination: ['Contacts'], span: span(text) },
    { id: 1, kind: 'target', scope: 0, ordinal: 1, name: name('CustomerId'), span: span('CustomerId') },
    { id: 2, kind: 'target', scope: 0, ordinal: 2, name: name('PostalCode'), span: span('PostalCode') },
    { id: 3, kind: 'scope', parent: 0, span: { start: span('SELECT').start, end: span('Customers').end } },
    { id: 4, kind: 'output', scope: 3, ordinal: 1, name: name('id'), form: 'column', span: span('account'), aliasEnd: span('AS id').end },
    { id: 5, kind: 'output', scope: 3, ordinal: 2, name: name('code'), form: 'column', span: span('zip'), aliasEnd: span('AS code').end },
    { id: 6, kind: 'scope', parent: 0, setOperator: 'union', span: { start: span('SELECT', true).start, end: text.length } },
    { id: 7, kind: 'output', scope: 6, ordinal: 1, name: name('customer_id'), form: 'column', span: span('customer_id') },
    { id: 8, kind: 'output', scope: 6, ordinal: 2, name: name('postcode'), form: 'column', span: span('postcode') }
  )
  if (families.includes('trace') || families.includes('insertTarget')) {
    link('assigns', 4, 1)
    link('assigns', 5, 2)
  }
  if (families.some(id => ['setMapping', 'trace', 'insertTarget'].includes(id))) {
    link('branch', 7, 4)
    link('branch', 8, 5)
  }
  return result
}

export function queryHintReply({ context, version, text, families }) {
  const provider = context.providerId
  const items = []
  const result = { version, provider, items, edges: [], isIncomplete: false, reasons: [], ...context.connectionId ? { attachSequence: 0 } : {} }
  const sample = text.replaceAll('\r\n', '\n')
  if (provider === 'sqlserver' && (sample === starSample || sample === wideStarSample) && context.connectionId && context.database === 'AppData' &&
    families.some(id => ['starCount', 'starAction', 'starPreview'].includes(id))) {
    const wide = sample === wideStarSample
    const table = wide ? 'DailyMetrics' : 'Orders'
    const path = ['AppData', 'dbo', table]
    const start = text.indexOf('dbo.' + table)
    items.push(
      { id: 0, kind: 'scope', span: { start: 0, end: text.length }, returnsRows: true },
      { id: 1, kind: 'star', scope: 0, span: { start: 7, end: 8 }, source: 2 },
      { id: 2, kind: 'source', scope: 0, path, span: { start, end: start + ('dbo.' + table).length }, name: { value: 'o', evidence: 'syntax' } }
    )
    return {
      ...result, isIncomplete: true, reasons: ['unknownWidth'],
      projections: [{
        path, columns: wide ? wideStarColumns : ['OrderId', 'CustomerId', 'PlacedAt', 'TotalAmount'],
        ...families.includes('starPreview') ? { types: wide ? wideStarColumns.map(() => 'int') : ['int', 'int', 'datetime2(3)', 'decimal(19,4)'] } : {}
      }]
    }
  }
  if (sample === importSample) return importReply(result, text, families)
  if (!context.connectionId || sample !== hintSamples[provider]) return result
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
