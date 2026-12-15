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

export const inspectionSample = provider => {
  const sql = provider === 'sqlserver'
  const stage = sql ? '#stage' : 'stage'
  const table = sql ? 'dbo.Orders' : '`varia-fake.sales.orders`'
  return [
    sql ? 'CREATE TABLE #stage (id int);' : 'CREATE TEMP TABLE stage (id INT64);',
    `INSERT INTO ${stage} VALUES (1);`,
    'WITH sales AS (',
    `    SELECT id FROM ${stage}`,
    ')',
    'SELECT sales.id FROM sales',
    `JOIN ${table} o ON o.id = sales.id`
  ].join('\n')
}

function inspectionReply(result, text, families) {
  const requested = (...ids) => ids.some(id => families.includes(id))
  const sql = result.provider === 'sqlserver'
  const stage = sql ? '#stage' : 'stage'
  const table = sql ? 'dbo.Orders' : '`varia-fake.sales.orders`'
  const span = (fragment, from = 0) => {
    const start = text.indexOf(fragment, from)
    return { start, end: start + fragment.length }
  }
  const write = span('INSERT').start, select = span('WITH').start, outer = span('SELECT sales.id').start
  const name = value => ({ value, evidence: 'syntax' })
  const type = { value: { base: sql ? 'int' : 'INT64' }, evidence: 'syntax' }
  result.items.push(
    { kind: 'scope', id: 0, declarationKind: 'temp', declaration: stage, identifier: span(stage),
      span: { start: 0, end: span(';').end },
      ...requested('tempColumns', 'tempSchema') ? { columnsComplete: true } : {},
      ...requested('tempReads', 'tempWrites') ? { referencesComplete: true } : {} },
    { kind: 'output', id: 1, scope: 0, ordinal: 1, span: span('id'), name: name('id'), ...requested('tempSchema') ? { type } : {} },
    { kind: 'scope', id: 2, span: { start: write, end: span(';', write).end } },
    { kind: 'source', id: 3, scope: 2, span: span(stage, write), usage: 'write', definitionId: 0 },
    { kind: 'scope', id: 4, span: { start: select, end: text.length }, returnsRows: true },
    { kind: 'scope', parent: 4, id: 5, declarationKind: 'cte', declaration: 'sales', identifier: span('sales', select),
      span: { start: span('sales', select).start, end: span(')', select).end },
      ...requested('cteColumns', 'cteSchema') ? { columnsComplete: true } : {},
      ...requested('cteReferences') ? { referencesComplete: true } : {} },
    { kind: 'output', id: 6, scope: 5, ordinal: 1, span: span('id', select), name: name('id'),
      ...requested('cteSchema') ? { type: { ...type, evidence: 'inferred' } } : {} },
    { kind: 'source', id: 7, scope: 5, span: span(stage, select), usage: 'read', definitionId: 0 },
    { kind: 'source', id: 8, scope: 4, span: span('sales', span('FROM', outer).end), usage: 'read', definitionId: 5 }
  )
  if (requested('objectKind', 'objectColumns', 'objectIndexes', 'objectPeek')) {
    const path = sql ? ['AppData', 'dbo', 'Orders'] : ['varia-fake', 'sales', 'orders']
    result.items.push({
      kind: 'source', id: 9, scope: 4, usage: 'read', name: name(path[2]), span: span(table),
      object: { kind: 'table', path, alias: 'o', ...requested('objectColumns') ? { columns: 4 } : {},
        ...sql && requested('objectIndexes') ? { indexes: 2 } : {} }
    })
  }
  return result
}

export function queryHintReply({ context, version, text, families }) {
  const provider = context.providerId
  const items = []
  const result = { version, provider, items, edges: [], isIncomplete: false, reasons: [], ...context.connectionId ? { attachSequence: 0 } : {} }
  if (context.connectionId && text.replaceAll('\r\n', '\n') === inspectionSample(provider)) return inspectionReply(result, text, families)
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
