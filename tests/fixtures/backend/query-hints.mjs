// The smoke test exercises IPC and the real editor. Only these exact, fictional snapshots have indexed facts.
export const hintSamples = {
  sqlserver: 'SELECT\n    a,\n    b\nFROM dbo.SampleColumns\nORDER BY 2',
  bigquery: 'SELECT\n    id,\n    customer\nFROM `varia-fake.sales.orders`\nORDER BY 2'
}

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

export const scopeSample = 'WITH sales AS (\n    SELECT o.Total AS amount\n    FROM dbo.Orders AS o\n)\nSELECT sales.amount AS Revenue\nFROM sales'

export const keySample = 'SELECT\n    SUBSTRING(o.Code, 2, 3)\nFROM Sales.Orders o\nJOIN Sales.Customers c\n    ON o.CustomerId = c.Id'
export const fullKeySample = keySample + '\n    AND o.TenantId = c.TenantId'
export const implicitSample = 'INSERT Sales.Staging\nVALUES (7, 42)'

function reviewReply(result, text, families, full) {
  const span = part => {
    const start = text.indexOf(part)
    return { start, end: start + part.length }
  }
  const { items } = result
  items.push({ kind: 'scope', id: 0, returnsRows: true, span: span(text) })
  const kind = full ? 'relationship' : 'partialKey'
  if (families.includes(kind)) {
    items.push({ kind, id: items.length, scope: 0, span: { start: text.indexOf('o.CustomerId'), end: text.length }, key: {
      name: 'FK_Sales', child: 'o', parent: 'c', enforcement: result.provider === 'bigquery' ? 'unenforced' : 'enforced',
      ...full && result.provider === 'sqlserver' ? { unique: true } : {},
      pairs: [{ child: 'CustomerId', parent: 'Id', matched: true }, { child: 'TenantId', parent: 'TenantId', matched: full }]
    } })
  }
  if (families.includes('argument')) {
    const roles = result.provider === 'bigquery' ? ['value', 'position', 'length'] : ['expression', 'start', 'length']
    for (const [i, actual] of ['o.Code', '2', '3'].entries()) {
      items.push({ kind: 'argument', id: items.length, scope: 0, span: span(actual),
        argument: { routine: 'builtIn', parameter: roles[i], literal: i !== 0, sameName: false } })
    }
  }
  return result
}

function implicitReply(result, text) {
  const table = { start: text.indexOf('Sales'), end: text.indexOf('Staging') + 7 }
  const row = { start: text.indexOf('('), end: text.length }
  const target = (id, value) => ({ id, kind: 'target', span: table, scope: 0, ordinal: id, implicit: true,
    name: { value, evidence: 'index' } })
  const output = (id, value) => ({ id, kind: 'output', scope: 3, form: 'literal', ordinal: id - 3,
    span: { start: text.indexOf(value), end: text.indexOf(value) + value.length } })
  result.items.push({ id: 0, kind: 'scope', span: { start: 0, end: text.length }, destination: ['Sales', 'Staging'] },
    target(1, 'CustomerId'), target(2, 'TenantId'), { id: 3, kind: 'scope', parent: 0, valuesRow: 1, span: row },
    output(4, '7'), output(5, '42'))
  for (const to of [1, 2]) result.edges.push({ kind: 'assigns', from: to + 3, to, evidence: 'index' })
  return result
}
export const namedSample = 'SELECT 1 AS id, 2 AS amount\nUNION ALL BY NAME\nSELECT 3 AS amount, 4 AS id'

function scopeReply(result, text, named) {
  const name = value => ({ value, evidence: 'syntax' })
  const span = (part, last = false) => {
    const start = last ? text.lastIndexOf(part) : text.indexOf(part)
    return { start, end: start + part.length }
  }
  const link = (from, to) => result.edges.push({ kind: named ? 'branchByName' : 'contributes', from, to, evidence: 'syntax' })
  result.items.push({ id: 0, kind: 'scope', span: span(text), returnsRows: true })
  if (named) {
    for (const [id, first, last] of [[1, '1', 'amount'], [4, '3', 'id']]) {
      result.items.push({ id, kind: 'scope', parent: 0,
        span: { start: span('SELECT', id === 4).start, end: span(last, id === 4).end },
        ...id === 4 ? { setOperator: 'union' } : {} })
      for (let ordinal = 1; ordinal <= 2; ordinal++) {
        const column = (ordinal === 1) === (id === 1) ? 'id' : 'amount'
        result.items.push({ id: id + ordinal, scope: id, kind: 'output', ordinal, form: 'literal',
          name: name(column), span: span(String(Number(first) + ordinal - 1)), aliasEnd: span(column, id === 4).end })
      }
    }
    link(5, 3)
    link(6, 2)
  } else {
    result.items.push(
      { id: 1, kind: 'scope', parent: 0, declarationKind: 'cte', declaration: 'sales', identifier: span('sales'),
        span: { start: span('sales').start, end: span(')').end } },
      { id: 2, kind: 'source', scope: 1, span: span('dbo.Orders'), usage: 'read' },
      { id: 3, kind: 'output', scope: 1, form: 'column', name: name('amount'), ordinal: 1, span: span('o.Total'),
        aliasEnd: span('amount').end, origin: ['dbo', 'Orders', 'Total'], qualifier: 'o', relation: 2 },
      { id: 4, kind: 'source', scope: 0, span: span('sales', true), definitionId: 1, usage: 'read' },
      { id: 5, kind: 'output', scope: 0, form: 'column', name: name('Revenue'), ordinal: 1, span: span('sales.amount'),
        aliasEnd: span('Revenue').end, origin: ['sales', 'amount'], relation: 4 }
    )
    link(2, 3)
    link(3, 5)
    link(4, 5)
  }
  return result
}

export function queryHintReply({ context, version, text, families }) {
  const provider = context.providerId
  const items = []
  const result = { version, provider, items, edges: [], isIncomplete: false, reasons: [], ...context.connectionId ? { attachSequence: 0 } : {} }
  if (context.connectionId) {
    const sql = text.replaceAll('\r\n', '\n')
    const sample = value => provider === 'bigquery' ? value.replace('SUBSTRING', 'SUBSTR') : value
    if (sql === sample(keySample) || sql === sample(fullKeySample)) return reviewReply(result, text, families, sql === sample(fullKeySample))
    if (provider === 'sqlserver' && sql === implicitSample && families.includes('insertTarget')) return implicitReply(result, text)
  }
  if (text.replaceAll('\r\n', '\n') === importSample) return importReply(result, text, families)
  if (text.replaceAll('\r\n', '\n') === scopeSample) return scopeReply(result, text, false)
  if (provider === 'bigquery' && text.replaceAll('\r\n', '\n') === namedSample) return scopeReply(result, text, true)
  if (!context.connectionId || text.replaceAll('\r\n', '\n') !== hintSamples[provider]) return result
  items.push({ id: 0, kind: 'scope', span: { start: 0, end: text.length }, returnsRows: true })
  const column = (ordinal, name, type, nullable) => {
    const start = text.indexOf('    ' + name) + 4
    items.push({
      id: ordinal, ordinal, kind: 'output', scope: 0, form: 'column', span: { start, end: start + name.length },
      name: { value: name, evidence: 'syntax' },
      ...families.includes('outputType') ? { type: { value: type, evidence: 'index' } } : {},
      ...families.includes('nullability') ? { nullable: { value: nullable, evidence: 'index' } } : {}
    })
  }
  if (provider === 'sqlserver') {
    column(1, 'a', { base: 'tinyint' }, false)
    column(2, 'b', { base: 'varchar', capacity: { size: 64, unit: 'bytes' } }, true)
  } else {
    column(1, 'id', { base: 'INT64' }, false)
    column(2, 'customer', { base: 'STRING' }, true)
  }
  if (families.includes('ordinal')) items.push({
    id: 3, kind: 'ordinal', scope: 0, output: 2, clause: 'orderBy', span: { start: text.length - 1, end: text.length }
  })
  return result
}
