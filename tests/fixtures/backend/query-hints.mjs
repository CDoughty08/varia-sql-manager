// The smoke test exercises IPC and the real editor. Only these exact, fictional snapshots have indexed facts.
export const hintSamples = {
  sqlserver: 'SELECT\n    a,\n    b\nFROM dbo.SampleColumns\nORDER BY 2',
  describe: 'SELECT\n    a,\n    UPPER(b) AS customer\nFROM dbo.SampleColumns',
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

const basis = 'basis AS (\n    SELECT 24 AS price\n)'
const prices = 'prices AS (\n    SELECT price FROM basis\n)'
const remote = 'remote_prices AS (\n    SELECT * FROM store_prices\n)'
export const cteInput = provider => {
  const clause = 'WITH ' + [basis, remote, prices].join(',\n')
  const insert = 'INSERT INTO Orders (price)'
  return (provider === 'bigquery' ? insert + '\n' + clause : clause + '\n' + insert) + '\nSELECT price FROM prices;'
}
export const cteOutput = (provider, name = 'prices') => 'WITH\n' + basis + (name === 'prices' ? ',\n' + prices : '') + '\n' +
  (provider === 'bigquery' ? 'SELECT * FROM `' + name + '` LIMIT 7;' : 'SELECT TOP (7) * FROM [' + name + '];')

function cteAnchors(text, context) {
  const statement = { start: 0, end: text.length }
  const known = !!(context.connectionId && (context.database || context.project))
  const anchor = (name, def) => {
    const start = text.lastIndexOf(name + ' AS')
    const span = { start, end: start + (text.includes('\r\n') ? def.replaceAll('\n', '\r\n') : def).length }
    return { name, identifier: { start, end: start + name.length }, span, statement, definitions: [span], verifiedDependencies: known && def !== remote }
  }
  const first = anchor('basis', basis), last = anchor('prices', prices)
  last.definitions.unshift(first.span)
  return [first, anchor('remote_prices', remote), last]
}

export const hintInsert = "INSERT INTO dbo.SampleColumns (a, b)\nVALUES (1, 'Example')"
export const hintWrite = 'DELETE FROM Orders WHERE id = 1;'
export const hintRead = {
  sqlserver: 'SELECT 42 AS answer',
  bigquery: 'SELECT COUNT(customer) AS matched FROM `varia-fake.sales.orders`'
}
export const hintJob = { project: 'varia-fake', jobId: 'varia_smoke_query_hint', location: 'US' }
export const hintJobDetails = {
  job: { ...hintJob, referenceVerified: true, state: 'done', type: 'query', statement: 'SELECT', labels: [],
    varia: true, hidden: false, sql: hintSamples.bigquery, processed: 1024, billed: 1024 },
  children: []
}

// Keep execution and indexed evidence distinct, so disabling observed schema has a visible effect.
export function runHintFixture(params, big, column) {
  if (!params.runHints) return
  const sql = params.sql.replaceAll('\r\n', '\n')
  const insert = !big && sql === hintInsert
  const provider = big ? 'bigquery' : 'sqlserver'
  if (params.runHints.guarded && params.readOnly && sql === cteOutput(provider, 'basis')) {
    // Located error in the generated SELECT, with no result or proof of a successful run.
    return { sets: [], patch: { status: 'completedWithErrors',
      messages: [{ kind: 'error', line: 5, text: 'Line 5: Unable to return the preview rows.' }] } }
  }
  const cte = params.runHints.guarded && params.readOnly && sql === cteOutput(provider)
  const reviewed = params.runHints.guarded && sql === hintRead[provider]
  if (!reviewed && !cte && !insert && sql !== hintSamples[provider]) return
  const shape = cte ? [['price', big ? 'INT64' : 'int']]
    : reviewed ? [big ? ['matched', 'INT64'] : ['answer', 'int']]
    : big ? [['id', 'INT64'], ['customer', 'STRING']] : [['a', 'int'], ['b', 'varchar(96)']]
  const row = cte ? ['24'] : reviewed ? [big ? '17' : '42'] : ['1', 'Example']
  const sets = insert ? [] : [{ columns: shape.map(([name, type]) => column(name, type)), rows: [row] }]
  const jobId = cte ? 'varia_smoke_cte_prices' : reviewed ? 'varia_smoke_run_statement' : hintJob.jobId
  const patch = {
    elapsedMs: 42, recordsAffected: insert ? 1 : -1,
    ...big ? { job: { ...hintJob, jobId, statementType: 'SELECT' } } : {},
    ...big && !params.noSession ? { bigQuerySession: { tempTables: [], tempTableCount: 0, transaction: 'none' } } : {}
  }
  const proof = {
    queryId: params.queryId, session: params.runHints.session, contextEpoch: params.runHints.contextEpoch ?? crypto.randomUUID(),
    kind: insert ? 'dml' : 'select', start: 0, end: params.sql.length, ...big ? { jobVerified: true } : {},
    ...!insert && params.runHints.schema ? { schema: shape.map(([name, type], i) => ({ ordinal: i + 1, name, type, nullable: true })) } : {}
  }
  return { sets, patch, proof }
}

function describeFixture(text) {
  const a = text.indexOf('    a') + 4
  const upper = text.indexOf('UPPER(b)')
  return {
    statement: { start: 0, end: text.length },
    columns: [
      { ordinal: 1, name: 'a', span: { start: a, end: a + 1 }, type: { base: 'tinyint' }, nullable: false },
      { ordinal: 2, name: 'customer', span: { start: upper, end: upper + 'UPPER(b)'.length },
        type: { base: 'varchar', capacity: { size: 64, unit: 'bytes' } }, nullable: true }
    ]
  }
}

export function describeOutputReply({ text, version, database }, connection) {
  if (connection?.server !== 'language-server-a' || database !== 'AppData' || text.replaceAll('\r\n', '\n') !== hintSamples.describe)
    return { status: 'unavailable', version }
  return { status: 'available', version, ...describeFixture(text) }
}

export function queryHintReply({ context, version, text, families }) {
  const provider = context.providerId
  const items = []
  const result = { version, provider, items, edges: [], isIncomplete: false, reasons: [], ...context.connectionId ? { attachSequence: 0 } : {} }
  const script = text.replaceAll('\r\n', '\n')
  if (families.includes('ctePreview') && script === cteInput(provider))
    return { ...result, ctePreviews: cteAnchors(text, context) }
  if (script === importSample) return importReply(result, text, families)
  if (script === scopeSample) return scopeReply(result, text, false)
  if (provider === 'bigquery' && script === namedSample) return scopeReply(result, text, true)
  if (context.connectionId && families.includes('run') &&
    (script === hintWrite + '\nSELECT 42' || script === hintWrite + '\n' + hintRead[provider])) {
    result.executions = [
      { span: { start: 0, end: text.indexOf(';') + 1 }, kind: 'delete', verifiedRead: false },
      { span: { start: text.indexOf('SELECT'), end: text.length }, kind: 'select', verifiedRead: !script.endsWith(hintRead.bigquery) }
    ]
    return result
  }
  if (!context.connectionId) return result
  if (provider === 'sqlserver' && script === hintSamples.describe) {
    const { statement, columns: [first, second] } = describeFixture(text)
    items.push({
      id: 0, kind: 'scope', span: statement, returnsRows: true,
      ...families.includes('describeSchema') ? { describeCandidate: true } : {}
    }, {
      id: 1, ordinal: 1, kind: 'output', scope: 0, form: 'column', span: first.span,
      name: { value: first.name, evidence: 'syntax' },
      ...families.includes('outputType') ? { type: { value: first.type, evidence: 'index' } } : {},
      ...families.includes('nullability') ? { nullable: { value: false, evidence: 'index' } } : {}
    }, {
      id: 2, ordinal: 2, kind: 'output', scope: 0, form: 'expression', span: second.span,
      name: { value: second.name, evidence: 'syntax' }, aliasEnd: text.indexOf(second.name) + second.name.length
    })
    if (families.includes('outputType') || families.includes('nullability')) {
      result.isIncomplete = true
      result.reasons.push('unsupported')
    }
    return result
  }
  if (script !== hintSamples[provider]) return result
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
