// The smoke test exercises IPC and the real editor. Only these exact, fictional snapshots have indexed facts.
export const hintSamples = {
  sqlserver: 'SELECT\n    a,\n    b\nFROM dbo.SampleColumns\nORDER BY 2',
  describe: 'SELECT\n    a,\n    UPPER(b) AS customer\nFROM dbo.SampleColumns',
  bigquery: 'SELECT\n    id,\n    customer\nFROM `varia-fake.sales.orders`\nORDER BY 2'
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
  const reviewed = params.runHints.guarded && sql === hintRead[provider]
  if (!reviewed && !insert && sql !== hintSamples[provider]) return
  const shape = reviewed ? [big ? ['matched', 'INT64'] : ['answer', 'int']]
    : big ? [['id', 'INT64'], ['customer', 'STRING']] : [['a', 'int'], ['b', 'varchar(96)']]
  const row = reviewed ? [big ? '17' : '42'] : ['1', 'Example']
  const sets = insert ? [] : [{ columns: shape.map(([name, type]) => column(name, type)), rows: [row] }]
  const patch = {
    elapsedMs: 42, recordsAffected: insert ? 1 : -1,
    ...big ? { job: { ...hintJob, ...reviewed ? { jobId: 'varia_smoke_run_statement' } : {}, statementType: 'SELECT' } } : {},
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
