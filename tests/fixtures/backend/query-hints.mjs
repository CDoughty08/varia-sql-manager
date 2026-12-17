// The smoke test exercises IPC and the real editor. Only these exact, fictional snapshots have indexed facts.
export const hintSamples = {
  clipped: 'SELECT *\nFROM `varia-fake.sales.wide_orders`',
  sqlserver: 'SELECT\n    a,\n    b\nFROM dbo.SampleColumns\nORDER BY 2',
  capped: 'SELECT a\nFROM dbo.SampleColumns;\nSELECT b\nFROM dbo.SampleColumns',
  describe: 'SELECT\n    a,\n    UPPER(b) AS customer\nFROM dbo.SampleColumns',
  bigquery: 'SELECT\n    id,\n    customer\nFROM `varia-fake.sales.orders`\nORDER BY 2'
}

// Retained-plan links in the hint scenario refer to the same single SELECT and one returned row.
function hintPlan(actual) {
  const text = hintSamples.sqlserver
  const runtime = actual ? '<RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="1" ActualExecutions="1" ActualElapsedms="42" ActualCPUms="1" /></RunTimeInformation>' : ''
  const xml = '<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.6" Build="16.0.1000.6"><BatchSequence><Batch><Statements>' +
    '<StmtSimple StatementId="1" StatementType="SELECT" StatementText="' + text.replaceAll('\n', '&#10;') + '" StatementSubTreeCost="0.04"><QueryPlan>' +
    '<RelOp NodeId="0" PhysicalOp="Sort" LogicalOp="Sort" EstimateRows="1" EstimatedTotalSubtreeCost="0.04">' + runtime +
    '<Sort Distinct="false"><OrderBy><OrderByColumn Ascending="true"><ColumnReference Column="[b]" /></OrderByColumn></OrderBy>' +
    '<RelOp NodeId="1" PhysicalOp="Table Scan" LogicalOp="Table Scan" EstimateRows="1" EstimatedTotalSubtreeCost="0.03">' + runtime +
    '<TableScan Ordered="false"><Object Database="[AppData]" Schema="[dbo]" Table="[SampleColumns]" /></TableScan></RelOp></Sort></RelOp>' +
    '</QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>'
  const node = (id, op, estimatedCost, object = '') => ({
    id, nodeId: id, parentId: id === '0' ? null : '0', physicalOp: op, logicalOp: op, object, estimatedRows: 1, estimatedCost,
    actualRows: actual ? 1 : null, executions: actual ? 1 : null, elapsedMs: actual ? 42 : null, cpuMs: actual ? 1 : null, warnings: [], properties: []
  })
  const nodes = [node('0', 'Sort', 0.04), node('1', 'Table Scan', 0.03, '[AppData].[dbo].[SampleColumns]')]
  return { xml, model: { version: '1.6', build: '16.0.1000.6', notices: [], statements: [
    { id: 's0', text, type: 'SELECT', estimatedCost: 0.04, warnings: [], nodes }
  ] } }
}
export const hintActualPlan = hintPlan(true), hintEstimatedPlan = hintPlan(false)

export const hintParameter = 'SELECT @input AS example'
export const hintPositional = 'SELECT ? AS example'
export const hintBatch = {
  sqlserver: 'SET NOCOUNT ON;\nSELECT 10 AS orders;\nSELECT 20 AS returns;',
  bigquery: 'DECLARE n INT64;\nSELECT 10 AS orders;\nSELECT 20 AS returns;'
}
export const scriptJob = { project: 'varia-fake', jobId: 'varia_smoke_batch', location: 'US' }
export function batchJobDetails(id) {
  const index = [scriptJob.jobId + '_1', scriptJob.jobId + '_2'].indexOf(id)
  if (index < 0 && id !== scriptJob.jobId) return
  return {
    job: { ...hintJobDetails.job, jobId: id, ...index < 0 ? { statement: 'SCRIPT', sql: hintBatch.bigquery }
      : { parentJobId: scriptJob.jobId, sql: hintBatch.bigquery.split('\n')[index + 1] } },
    // BigQuery may list statements without returning numChildJobs on the parent.
    children: index < 0 ? [1, 2].map(n => ({ jobId: scriptJob.jobId + '_' + n, state: 'done', statement: 'SELECT', hidden: false })) : []
  }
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
export const hintJobPlan = {
  ...hintJob, state: 'done', statementType: 'SELECT', totalSlotMs: 42, totalBytesProcessed: 1024, cacheHit: false,
  stages: [
    { id: '0', name: 'S00: Input', status: 'COMPLETE', slotMs: 18, recordsRead: 1, recordsWritten: 1,
      readRatioAvg: 0.7, computeRatioAvg: 0.2, writeRatioAvg: 0.1, inputStages: [],
      steps: [{ kind: 'READ', substeps: ['$1:id, $2:customer', 'FROM varia-fake.sales.orders'] }] },
    { id: '1', name: 'S01: Sort', status: 'COMPLETE', slotMs: 24, recordsRead: 1, recordsWritten: 1,
      waitRatioAvg: 0.1, readRatioAvg: 0.2, computeRatioAvg: 0.4, writeRatioAvg: 0.3, inputStages: ['0'],
      steps: [{ kind: 'SORT', substeps: ['ORDER BY $2 ASC'] }, { kind: 'WRITE', substeps: ['$1, $2'] }] }
  ],
  timeline: [
    { elapsedMs: 10, totalSlotMs: 10, activeUnits: 1, pendingUnits: 1, completedUnits: 0 },
    { elapsedMs: 18, totalSlotMs: 18, activeUnits: 1, pendingUnits: 0, completedUnits: 1 },
    { elapsedMs: 42, totalSlotMs: 42, activeUnits: 0, pendingUnits: 0, completedUnits: 2 }
  ]
}
export const hintJobDetails = {
  job: { ...hintJob, referenceVerified: true, state: 'done', type: 'query', statement: 'SELECT', labels: [],
    varia: true, hidden: false, sql: hintSamples.bigquery, processed: 1024, billed: 1024 },
  children: []
}

// Keep execution and indexed evidence distinct, so disabling observed schema has a visible effect.
export function runHintFixture(params, big, column) {
  if (!params.runHints) return
  const sql = params.sql.replaceAll('\r\n', '\n')
  if (sql === (big ? hintBatch.bigquery : hintBatch.sqlserver)) {
    const type = big ? 'INT64' : 'int', names = ['orders', 'returns']
    const sets = names.map((name, index) => ({ columns: [column(name, type)], rows: [[String((index + 1) * 10)]],
      ...big ? { rowsTotal: 1 } : {} }))
    const parts = names.map((name, index) => {
      const start = index === 0 ? params.sql.indexOf('SELECT') : params.sql.lastIndexOf('SELECT')
      return { start, end: params.sql.indexOf(';', start) + 1, index, batchNumber: 1, width: 1,
        ...big ? { jobId: scriptJob.jobId + '_' + (index + 1), totalVerified: true } : {},
        ...params.runHints.schema ? { schema: [{ ordinal: 1, name, type, nullable: false }] } : {} }
    })
    return {
      sets, patch: { elapsedMs: 63, ...big ? { job: { ...scriptJob, statementType: 'SCRIPT' } } : {},
        ...big && !params.noSession ? { bigQuerySession: { tempTables: [], tempTableCount: 0, transaction: 'none' } } : {} },
      proof: { queryId: params.queryId, session: params.runHints.session, contextEpoch: params.runHints.contextEpoch ?? crypto.randomUUID(),
        kind: 'batch', start: 0, end: params.sql.length, batches: 1, parts, ...big ? { jobVerified: true } : {} }
    }
  }
  const insert = !big && sql === hintInsert
  const clipped = big && sql === hintSamples.clipped
  const provider = big ? 'bigquery' : 'sqlserver'
  if (params.runHints.guarded && params.readOnly && sql === cteOutput(provider, 'basis')) {
    // Located error in the generated SELECT, with no result or proof of a successful run.
    return { sets: [], patch: { status: 'completedWithErrors',
      messages: [{ kind: 'error', line: 5, text: 'Line 5: Unable to return the preview rows.' }] } }
  }
  const cte = params.runHints.guarded && params.readOnly && sql === cteOutput(provider)
  const reviewed = params.runHints.guarded && sql === hintRead[provider]
  if (!reviewed && !cte && !insert && !clipped && sql !== hintSamples[provider]) return
  const shape = cte ? [['price', big ? 'INT64' : 'int']]
    : reviewed ? [big ? ['matched', 'INT64'] : ['answer', 'int']]
    : big ? [['id', 'INT64'], ['customer', 'STRING']] : [['a', 'int'], ['b', 'varchar(96)']]
  const row = cte ? ['24'] : reviewed ? [big ? '17' : '42'] : ['1', 'Example']
  const sets = insert ? [] : [{ columns: shape.map(([name, type]) => column(name, type)), rows: [row], ...big ? { rowsTotal: 1 } : {} }]
  const jobId = clipped ? 'varia_smoke_wide_orders' : cte ? 'varia_smoke_cte_prices' : reviewed ? 'varia_smoke_run_statement' : hintJob.jobId
  const patch = {
    elapsedMs: 42, recordsAffected: insert ? 1 : -1,
    ...big ? { job: { ...hintJob, jobId, statementType: 'SELECT' } } : {},
    ...big && !params.noSession ? { bigQuerySession: { tempTables: [], tempTableCount: 0, transaction: 'none' } } : {}
  }
  const proof = {
    queryId: params.queryId, session: params.runHints.session, contextEpoch: params.runHints.contextEpoch ?? crypto.randomUUID(),
    kind: insert ? 'dml' : 'select', start: 0, end: params.sql.length, ...big ? { jobVerified: true, totalVerified: true } : {},
    ...clipped ? { columnsTruncated: true }
      : !insert && params.runHints.schema ? { schema: shape.map(([name, type], i) => ({ ordinal: i + 1, name, type, nullable: true })) } : {}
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

// The caret ends on FROM, outside the existing Quick Fix's automatic wildcard trigger.
export const starSample = 'SELECT *\nFROM dbo.Orders o'
export const starMappingSample = 'INSERT INTO Archive (OrderKey, BuyerKey)\nSELECT *\nFROM dbo.OrderKeys o'
export const googleStarSample = 'SELECT *\nFROM `varia-fake.sales.orders` o'
export const wideStarSample = 'SELECT *\nFROM dbo.DailyMetrics o'
export const wideStarColumns = Array.from({ length: 201 }, (_, i) => 'Metric' + String(i + 1).padStart(3, '0'))
export const inferenceSample = 'SELECT\n' +
  '    s.price * s.rate AS fee,\n' +
  '    SUM(s.price) AS total,\n' +
  '    ROW_NUMBER() OVER (ORDER BY s.price) AS row_no,\n' +
  '    p.code AS promo\n' +
  'FROM dbo.Sales AS s\n' +
  'LEFT JOIN dbo.Promos AS p ON p.id = s.promo_id\n' +
  'GROUP BY s.price, s.rate, p.code'

function inferenceReply(result, text, families) {
  const { items } = result
  items.push({ id: 0, kind: 'scope', span: { start: 0, end: text.length }, returnsRows: true })
  // The fixture's price and rate are decimal(12,2) and decimal(10,4). Promos.code is NOT NULL.
  const projections = [
    ['s.price * s.rate', 'fee', { base: 'decimal', precision: 23, scale: 6 }],
    ['SUM(s.price)', 'total', { base: 'decimal', precision: 38, scale: 2 }, 'aggregate'],
    ['ROW_NUMBER() OVER (ORDER BY s.price)', 'row_no', { base: 'bigint' }, 'window', false],
    ['p.code', 'promo', { base: 'varchar', capacity: { size: 12, unit: 'bytes' } }, undefined, true]
  ]
  for (const [expression, alias, type, computation, nullable] of projections) {
    const start = text.indexOf(expression)
    const column = alias === 'promo'
    const item = {
      id: items.length, ordinal: items.length, kind: 'output', form: column ? 'column' : 'expression', scope: 0,
      span: { start, end: start + expression.length }, aliasEnd: text.indexOf('AS ' + alias, start) + 3 + alias.length,
      name: { value: alias, evidence: 'syntax' }
    }
    if (computation) item.computation = computation
    if (families.includes('outputType')) item.type = { value: type, evidence: column ? 'index' : 'inferred' }
    if (families.includes('nullability') && nullable !== undefined) {
      item.nullable = { value: nullable, evidence: 'inferred' }
      if (column) item.nullExtended = true
    }
    items.push(item)
  }
  if (families.includes('nullability')) {
    result.isIncomplete = true
    result.reasons.push('unsupported')
  }
  return result
}

export const importSample = 'INSERT INTO Contacts (CustomerId, PostalCode)\n' +
  'SELECT\n    account AS id,\n    zip AS code\nFROM Customers\n' +
  'UNION ALL\nSELECT\n    customer_id,\n    postcode\nFROM Subscribers'
export const valuesSample = "INSERT INTO Contacts (CustomerId, PostalCode)\nVALUES\n    (101, '60601'),\n    (202, '94107')"
export const traceSample = 'SELECT\n    subtotal + tax AS gross,\n    customer_id\nFROM Invoices'
export const groupedSample = hintSamples.bigquery.replace('ORDER BY 2', 'GROUP BY 1, 2')

function mappingReply(result, text, families, sample) {
  const { items, edges } = result
  const span = (part, tail = false) => {
    const start = tail ? text.lastIndexOf(part) : text.indexOf(part)
    return { start, end: start + part.length }
  }
  const name = value => ({ value, evidence: 'syntax' })
  const link = (kind, from, to) => edges.push({ kind, from, to, evidence: 'syntax' })
  if (sample === traceSample) {
    if (!families.includes('trace')) return result
    items.push(
      { id: 0, kind: 'scope', span: span(text), returnsRows: true },
      { id: 1, kind: 'output', scope: 0, ordinal: 1, form: 'expression', span: span('subtotal + tax'), aliasEnd: span('gross').end, name: name('gross') },
      { id: 2, kind: 'output', scope: 0, ordinal: 2, form: 'column', span: span('customer_id'), name: name('customer_id') },
      { id: 3, kind: 'source', scope: 0, span: span('Invoices'), name: name('Invoices') },
      { id: 4, kind: 'expression', scope: 0, span: span('subtotal'), name: name('subtotal') },
      { id: 5, kind: 'expression', scope: 0, span: span('tax'), name: name('tax') }
    )
    for (const operand of [4, 5]) {
      link('contributes', operand, 1)
      link('contributes', 3, operand)
    }
    link('contributes', 3, 2)
    return result
  }
  if (!families.includes('insertTarget') && !families.includes('trace') &&
    (sample === valuesSample || !families.includes('setMapping'))) return result
  items.push(
    { id: 0, kind: 'scope', destination: ['Contacts'], span: span(text) },
    { id: 1, kind: 'target', scope: 0, ordinal: 1, name: name('CustomerId'), span: span('CustomerId') },
    { id: 2, kind: 'target', scope: 0, ordinal: 2, name: name('PostalCode'), span: span('PostalCode') }
  )
  if (sample === valuesSample) {
    for (const [index, [customer, postal]] of [['101', "'60601'"], ['202', "'94107'"]].entries()) {
      const id = items.length
      items.push(
        { id, kind: 'scope', parent: 0, valuesRow: index + 1, span: span('(' + customer + ', ' + postal + ')') },
        { id: id + 1, kind: 'output', scope: id, ordinal: 1, form: 'literal', span: span(customer) },
        { id: id + 2, kind: 'output', scope: id, ordinal: 2, form: 'literal', span: span(postal) }
      )
      link('assigns', id + 1, 1)
      link('assigns', id + 2, 2)
    }
    return result
  }
  items.push(
    { id: 3, kind: 'scope', parent: 0, span: { start: span('SELECT').start, end: span('Customers').end } },
    { id: 4, kind: 'output', scope: 3, ordinal: 1, name: name('id'), form: 'column', span: span('account'), aliasEnd: span('AS id').end },
    { id: 5, kind: 'output', scope: 3, ordinal: 2, name: name('code'), form: 'column', span: span('zip'), aliasEnd: span('AS code').end },
    { id: 6, kind: 'scope', parent: 0, setOperator: 'union', span: { start: span('SELECT', true).start, end: text.length } },
    { id: 7, kind: 'output', scope: 6, ordinal: 1, name: name('customer_id'), form: 'column', span: span('customer_id') },
    { id: 8, kind: 'output', scope: 6, ordinal: 2, name: name('postcode'), form: 'column', span: span('postcode') }
  )
  if (result.provider === 'sqlserver' && result.attachSequence !== undefined) {
    const postal = size => ({ base: 'varchar', capacity: { size, unit: 'bytes' }, collation: 'Latin1_General_100_BIN2' })
    const indexed = value => ({ value, evidence: 'index' })
    if (families.includes('insertTarget')) {
      items[1].type = indexed({ base: 'bigint' })
      items[2].type = indexed(postal(12))
    }
    if (families.includes('setMapping') || families.includes('outputType')) {
      items[4].setType = { value: { base: 'bigint' }, evidence: 'inferred' }
      items[5].setType = { value: postal(10), evidence: 'inferred' }
    }
    if (families.includes('outputType')) {
      items[4].type = indexed({ base: 'int' })
      items[5].type = indexed(postal(5))
      items[7].type = indexed({ base: 'bigint' })
      items[8].type = indexed(postal(10))
    }
  }
  if (families.includes('trace') || families.includes('insertTarget')) {
    link('assigns', 4, 1)
    link('assigns', 5, 2)
  }
  if (families.some(id => ['setMapping', 'trace', 'insertTarget'].includes(id)) || items[4].setType) {
    link('branch', 7, 4)
    link('branch', 8, 5)
  }
  if (families.includes('trace')) {
    items.push(
      { id: 9, kind: 'source', scope: 3, span: span('Customers'), name: name('Customers') },
      { id: 10, kind: 'source', scope: 6, span: span('Subscribers'), name: name('Subscribers') }
    )
    link('contributes', 9, 4)
    link('contributes', 9, 5)
    link('contributes', 10, 7)
    link('contributes', 10, 8)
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

export const nestedSample = 'SELECT\n' +
  '    [item] AS entries,\n' +
  '    item.x AS qty,\n' +
  '    item.x / 2 AS half,\n' +
  '    SUM(item.x) OVER () AS total\n' +
  'FROM UNNEST([STRUCT(7 AS x)]) AS item'

function nestedReply(result, text, families) {
  const { items } = result
  items.push({ id: 0, kind: 'scope', span: { start: 0, end: text.length }, returnsRows: true })
  for (const [part, alias, base] of [
    ['[item]', 'entries', 'ARRAY<STRUCT<INT64>>'],
    ['item.x', 'qty', 'INT64'],
    ['item.x / 2', 'half', 'FLOAT64'],
    ['SUM(item.x) OVER ()', 'total', 'INT64']
  ]) {
    const start = text.indexOf(part)
    const item = {
      id: items.length, ordinal: items.length, kind: 'output', scope: 0, form: alias === 'qty' ? 'column' : 'expression',
      span: { start, end: start + part.length }, aliasEnd: text.indexOf('AS ' + alias, start) + 3 + alias.length,
      name: { value: alias, evidence: 'syntax' }
    }
    if (alias === 'total') item.computation = 'window'
    if (families.includes('outputType')) item.type = { value: { base }, evidence: 'inferred' }
    if (families.includes('nullability')) item.nullable = { value: alias === 'total', evidence: 'inferred' }
    items.push(item)
  }
  return result
}

function scopeReply(result, text, families) {
  const named = result.provider === 'bigquery'
  const name = value => ({ value, evidence: 'syntax' })
  const span = (part, last = false) => {
    const start = last ? text.lastIndexOf(part) : text.indexOf(part)
    return { start, end: start + part.length }
  }
  const link = (from, to) => result.edges.push({ kind: named ? 'branchByName' : 'contributes', from, to, evidence: 'syntax' })
  result.items.push({ id: 0, kind: 'scope', span: span(text), returnsRows: true })
  if (named) {
    const typed = families.includes('outputType') || families.includes('setMapping')
    const int64 = { value: { base: 'INT64' }, evidence: 'inferred' }
    for (const [id, first, last] of [[1, '1', 'amount'], [4, '3', 'id']]) {
      result.items.push({ id, kind: 'scope', parent: 0,
        span: { start: span('SELECT', id === 4).start, end: span(last, id === 4).end },
        ...id === 4 ? { setOperator: 'union' } : {} })
      for (let ordinal = 1; ordinal <= 2; ordinal++) {
        const column = (ordinal === 1) === (id === 1) ? 'id' : 'amount'
        result.items.push({ id: id + ordinal, scope: id, kind: 'output', ordinal, form: 'literal',
          // Both arms have local types, but only the first owns the combined result.
          ...typed ? { type: int64 } : {}, ...typed && id === 1 ? { setType: int64 } : {},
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
    // Leave room for a full read or write action beside the name in a split editor.
    sql ? 'CREATE TABLE' : 'CREATE TEMP TABLE',
    sql ? '  #stage (id int);' : '  stage (id INT64);',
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

export const conversionSql = {
  sqlserver: "INSERT dbo.Contacts (Code)\nSELECT\n    s.Reference\nFROM dbo.Incoming s\nWHERE s.Units > 2;\nSELECT CAST('west' AS varchar(2))",
  bigquery: "INSERT Sales.Contacts (Code)\nSELECT\n    'west'\nFROM Sales.Incoming s\nWHERE s.Units > NUMERIC '2'"
}

function conversionReply(result, text, families) {
  const { items, edges } = result
  if (!families.includes('implicitConversion') && !families.includes('narrowing')) return result
  const google = result.provider === 'bigquery'
  const first = google ? text.length : text.indexOf(';') + 1
  const span = word => ({ start: text.indexOf(word), end: text.indexOf(word) + word.length })
  const sized = size => ({ base: 'varchar', capacity: { size, unit: 'bytes' } })
  const operand = span(google ? "'west'" : 's.Reference')
  items.push({ kind: 'scope', id: 0, span: { start: 0, end: first }, destination: [google ? 'Sales' : 'dbo', 'Contacts'] },
    { kind: 'target', id: 1, scope: 0, span: span('Code'), ordinal: 1, name: { value: 'Code', evidence: 'syntax' } },
    { kind: 'scope', id: 2, parent: 0, span: { start: text.indexOf('SELECT'), end: first } },
    { kind: 'output', id: 3, scope: 2, span: operand, ordinal: 1, form: google ? 'literal' : 'column' },
    { kind: 'conversion', id: 4, scope: 2, span: operand, conversion: {
      context: 'write', column: !google, explicit: false,
      ...google ? { from: { base: 'STRING' }, to: { base: 'STRING', capacity: { size: 3, unit: 'characters' } },
        literalLength: 4, certainLoss: true } : { from: sized(12), to: sized(3) }
    } },
    { kind: 'conversion', id: 5, scope: 2, span: span('s.Units'), conversion: {
      context: 'predicate', column: true, explicit: false, from: { base: google ? 'INT64' : 'smallint' },
      to: { base: google ? 'NUMERIC' : 'int' }
    } })
  edges.push({ kind: 'assigns', from: 3, to: 1, evidence: 'syntax' })
  if (!google && families.includes('narrowing')) {
    items.push({ kind: 'scope', id: 6, returnsRows: true, span: { start: text.lastIndexOf('SELECT'), end: text.length } },
      { kind: 'conversion', id: 7, scope: 6, span: span("'west'"), conversion: {
        context: 'expression', column: false, explicit: true, certainLoss: true, from: sized(4), to: sized(2)
      } })
  }
  return result
}

export function queryHintReply({ context, version, text, families, focus }) {
  const provider = context.providerId
  const items = []
  const result = { version, provider, items, edges: [], isIncomplete: false, reasons: [], ...context.connectionId ? { attachSequence: 0 } : {} }
  const sample = text.replaceAll('\r\n', '\n')
  if (provider === 'sqlserver' && context.connectionId && context.database === 'AppData' &&
    sample === hintSamples.capped && families.includes('outputType')) {
    // Simulate a budget cut at a statement boundary without needing a huge script.
    // Each reply starts its own IDs but spans always refer to the complete model.
    const later = text.lastIndexOf('SELECT')
    if (focus && focus.start < later) return result
    const span = focus ? { start: later, end: text.length } : { start: 0, end: text.indexOf(';') + 1 }
    const start = span.start + 'SELECT '.length
    const value = focus ? { base: 'varchar', capacity: { size: 64, unit: 'bytes' } } : { base: 'tinyint' }
    items.push(
      { id: 0, kind: 'scope', span, returnsRows: true },
      { id: 1, kind: 'output', scope: 0, ordinal: 1, form: 'column', span: { start, end: start + 1 },
        name: { value: text[start], evidence: 'syntax' }, type: { value, evidence: 'index' } }
    )
    return focus ? result : { ...result, isIncomplete: true, reasons: ['budget'] }
  }
  if (families.includes('ctePreview') && sample === cteInput(provider))
    return { ...result, ctePreviews: cteAnchors(text, context) }
  if (context.connectionId && families.includes('run') &&
    (sample === hintWrite + '\nSELECT 42' || sample === hintWrite + '\n' + hintRead[provider])) {
    result.executions = [
      { span: { start: 0, end: text.indexOf(';') + 1 }, kind: 'delete', verifiedRead: false },
      { span: { start: text.indexOf('SELECT'), end: text.length }, kind: 'select', verifiedRead: !sample.endsWith(hintRead.bigquery) }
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
  if (context.connectionId && provider === 'sqlserver' && sample === hintSamples.describe) {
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
  if (context.connectionId) {
    if (sample === inspectionSample(provider)) return inspectionReply(result, text, families)
    if (sample === conversionSql[provider]) return conversionReply(result, text, families)
    if (provider === 'sqlserver' && sample === inferenceSample) return inferenceReply(result, text, families)
    const dialect = value => provider === 'bigquery' ? value.replace('SUBSTRING', 'SUBSTR') : value
    if (sample === dialect(keySample) || sample === dialect(fullKeySample)) return reviewReply(result, text, families, sample === dialect(fullKeySample))
    if (provider === 'sqlserver' && sample === implicitSample && families.includes('insertTarget')) return implicitReply(result, text)
  }
  if (provider === 'sqlserver' && sample === starMappingSample && context.connectionId && context.database === 'AppData' &&
    families.some(id => ['insertTarget', 'trace', 'lineage', 'implicitConversion', 'narrowing'].includes(id))) {
    const path = ['AppData', 'dbo', 'OrderKeys']
    const typed = families.some(id => id === 'narrowing' || id === 'implicitConversion')
    const width = size => ({ base: 'varchar', capacity: { size, unit: 'bytes' } })
    const span = part => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length })
    const name = value => ({ value, evidence: 'syntax' })
    items.push(
      { id: 0, kind: 'scope', span: span(text), destination: ['Archive'] },
      { id: 1, kind: 'target', scope: 0, ordinal: 1, name: name('OrderKey'), span: span('OrderKey') },
      { id: 2, kind: 'target', scope: 0, ordinal: 2, name: name('BuyerKey'), span: span('BuyerKey'),
        ...typed ? { type: { value: width(8), evidence: 'index' } } : {} },
      { id: 3, kind: 'scope', parent: 0, span: { start: span('SELECT').start, end: text.length }, wildcardMatch: 'position' },
      { id: 4, kind: 'star', scope: 3, span: span('*'), source: 5 },
      { id: 5, kind: 'source', scope: 3, path, span: span('dbo.OrderKeys'), name: name('o') }
    )
    return { ...result, isIncomplete: true, reasons: ['unknownWidth'], projections: [
      { path, columns: ['OrderId', 'CustomerId'], ...typed ? { dataTypes: [null, width(64)] } : {} }
    ] }
  }
  if (provider === 'bigquery' && sample === googleStarSample && context.connectionId &&
    families.some(id => ['starCount', 'starAction', 'starPreview'].includes(id))) {
    const path = ['varia-fake', 'sales', 'orders']
    const start = text.indexOf('`'), end = text.lastIndexOf('`') + 1
    items.push(
      { id: 0, kind: 'scope', span: { start: 0, end: text.length }, returnsRows: true },
      { id: 1, kind: 'source', scope: 0, path, span: { start, end }, name: { value: 'o', evidence: 'syntax' } },
      { id: 2, kind: 'star', scope: 0, span: { start: 7, end: 8 }, source: 1 }
    )
    return { ...result, isIncomplete: true, reasons: ['unknownWidth'], projections: [{
      path, columns: ['id', 'customer', 'tags', 'order_total'],
      ...families.includes('starPreview') ? { types: ['INT64', 'STRING', 'ARRAY<STRING>', 'NUMERIC'] } : {}
    }] }
  }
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
  if (provider === 'sqlserver' && sample === scopeSample || provider === 'bigquery' && sample === namedSample)
    return scopeReply(result, text, families)
  if (provider === 'sqlserver' && [importSample, traceSample, valuesSample].includes(sample))
    return mappingReply(result, text, families, sample)
  if (provider === 'bigquery' && sample === nestedSample) return nestedReply(result, text, families)
  const grouped = provider === 'bigquery' && sample === groupedSample
  if (!context.connectionId || !grouped && sample !== hintSamples[provider]) return result
  items.push({ id: 0, kind: 'scope', span: { start: 0, end: text.length }, returnsRows: true })
  const column = (ordinal, name, type, nullable) => {
    const start = text.indexOf('    ' + name) + 4
    items.push({
      id: ordinal, ordinal, kind: 'output', scope: 0, form: 'column', span: { start, end: start + name.length },
      name: { value: name, evidence: 'syntax' },
      ...families.includes('outputType') && !grouped ? { type: { value: type, evidence: 'index' } } : {},
      ...families.includes('nullability') && nullable !== undefined ? { nullable: { value: nullable, evidence: 'index' } } : {}
    })
  }
  if (provider === 'sqlserver') {
    column(1, 'a', { base: 'tinyint' }, false)
    column(2, 'b', { base: 'varchar', capacity: { size: 64, unit: 'bytes' } }, true)
  } else {
    column(1, 'id', { base: 'INT64' })
    column(2, 'customer', { base: 'STRING' })
    // Grouped outputs keep their positions without inheriting the input types.
    if (grouped && (families.includes('outputType') || families.includes('nullability'))) {
      result.isIncomplete = true
      result.reasons.push('unsupported')
    } else if (families.includes('nullability')) {
      // This version of the BigQuery catalog has top-level types, but no column mode.
      result.isIncomplete = true
      result.reasons.push('incompleteMetadata')
    }
  }
  if (grouped && families.includes('ordinal')) items.push(
    { id: 3, kind: 'ordinal', scope: 0, output: 1, clause: 'groupBy', span: { start: text.length - 4, end: text.length - 3 } },
    { id: 4, kind: 'ordinal', scope: 0, output: 2, clause: 'groupBy', span: { start: text.length - 1, end: text.length } }
  )
  else if (families.includes('ordinal')) items.push({
    id: 3, kind: 'ordinal', scope: 0, output: 2, clause: 'orderBy', span: { start: text.length - 1, end: text.length }
  })
  return result
}
