// The smoke test exercises IPC and the real editor. Only these exact, fictional snapshots have indexed facts.
export const hintSamples = {
  sqlserver: 'SELECT\n    a,\n    b\nFROM dbo.SampleColumns\nORDER BY 2',
  bigquery: 'SELECT\n    id,\n    customer\nFROM `varia-fake.sales.orders`\nORDER BY 2'
}

export const hintParameter = 'SELECT @input AS example'
export const hintPositional = 'SELECT ? AS example'
export const hintInsert = "INSERT INTO dbo.SampleColumns (a, b)\nVALUES (1, 'Example')"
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
  if (!insert && sql !== (big ? hintSamples.bigquery : hintSamples.sqlserver)) return
  const shape = big ? [['id', 'INT64'], ['customer', 'STRING']] : [['a', 'int'], ['b', 'varchar(96)']]
  const sets = insert ? [] : [{ columns: shape.map(([name, type]) => column(name, type)), rows: [['1', 'Example']] }]
  const patch = {
    elapsedMs: 42, recordsAffected: insert ? 1 : -1,
    ...big ? { job: { ...hintJob, statementType: 'SELECT' } } : {},
    ...big && !params.noSession ? { bigQuerySession: { tempTables: [], tempTableCount: 0, transaction: 'none' } } : {}
  }
  const proof = {
    queryId: params.queryId, session: params.runHints.session, contextEpoch: params.runHints.contextEpoch ?? crypto.randomUUID(),
    kind: insert ? 'dml' : 'select', start: 0, end: params.sql.length, ...big ? { jobVerified: true } : {},
    ...!insert && params.runHints.schema ? { schema: shape.map(([name, type], i) => ({ ordinal: i + 1, name, type, nullable: true })) } : {}
  }
  return { sets, patch, proof }
}

export function queryHintReply({ context, version, text, families }) {
  const provider = context.providerId
  const items = []
  const result = { version, provider, items, edges: [], isIncomplete: false, reasons: [], ...context.connectionId ? { attachSequence: 0 } : {} }
  if (context.connectionId && families.includes('run') && text.replaceAll('\r\n', '\n') === 'DELETE FROM Orders;\nSELECT 42') {
    result.executions = [
      { span: { start: 0, end: text.indexOf(';') + 1 }, kind: 'delete', verifiedRead: false },
      { span: { start: text.indexOf('SELECT'), end: text.length }, kind: 'select', verifiedRead: true }
    ]
    return result
  }
  if (provider === 'bigquery' && context.connectionId && (text === hintParameter || text === hintPositional)) {
    // Like the syntax binder, return only the expression and alias spans. The live popover supplies the type.
    const token = text === hintParameter ? '@input' : '?', start = text.indexOf(token)
    items.push({ id: 0, kind: 'scope', span: { start: 0, end: text.length }, returnsRows: true },
      { id: 1, kind: 'output', scope: 0, ordinal: 1, form: 'expression', span: { start, end: start + token.length },
        aliasEnd: text.length, name: { value: 'example', evidence: 'syntax' } })
    return { ...result, isIncomplete: true, reasons: ['unsupported'] }
  }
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
