// BigQuery Job History end to end (docs/bigquery.md, Job History): the real backend in emulator mode against a loopback REST
// fake standing in for BigQuery's jobs API (VARIA_TEST_BIGQUERY_ENDPOINT; no Google project, no credential, nothing billed).
// Connect opens a BigQuery connection, the server node's menu opens Job History with the jobs newest first and their tones,
// Cancel Job asks, then posts jobs.cancel and the row turns Cancelled, Enter shows a script's details and statements, which
// also show under it in the grid, All users refused by BigQuery turns back to My jobs and says why, Last 14 days lists only the
// older days it adds, and closing ends the view.
import { electron, expect } from './fixtures/smoke.mjs'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { resizeContent } from './fixtures/window-resize.mjs'
import { sizeOutput } from './fixtures/results-pane.mjs'
import { chooseExplorerMenuItem, expandExplorerPath } from './fixtures/explorer-tree.mjs'
import {
  columnProfile, connectDialogWindow, documentFrame, documentTab, editorText, editorTextbox, dockPanelSash, gridCell, gridPart,
  gridTones, liveGrid, liveGridSelector, moreResultsTools, outputPane, outputPosition, outputStatus, outputView, profileCard, queryBar, queryBarButtonStarts, queryEstimateCutWidths, queryEstimateWhole,
  placesDuring, queryTransactionChip, queryTransactionChipGap, resultGrid, resultsToolsMenu, seeToast, statusBar, serverTypeChoice, submitConnect, toolbarButton
} from './fixtures/ui.mjs'

const project = 'varia-emulator'
const started = Date.now()
const at = seconds => String(started - seconds * 1000)
/** BigQuery's jobs as the fake holds them: a running Varia query, a finished script with two statements, a failed insert and a
 *  cancelled query (REST shapes, docs/bigquery.md). Cancelling one turns it DONE with reason stopped. */
const jobs = new Map([
  ['varia_running', { state: 'RUNNING', created: 30, statement: 'SELECT', sql: 'SELECT customer, SUM(total) FROM sales.orders GROUP BY customer', labels: { varia_client: 'varia' } }],
  ['script_1', { state: 'DONE', created: 600, statement: 'SCRIPT', sql: 'DECLARE x INT64 DEFAULT 1;\nSELECT x;', children: 2, billed: '10485760' }],
  ['failed_1', { state: 'DONE', created: 900, statement: 'INSERT', sql: 'INSERT INTO sales.missing VALUES (1)', error: { reason: 'notFound', message: 'Not found: Table varia-emulator:sales.missing' } }],
  ['cancelled_1', { state: 'DONE', created: 1200, statement: 'SELECT', sql: 'SELECT * FROM sales.big', error: { reason: 'stopped', message: 'Job execution was cancelled: User requested cancellation' } }]
])
const children = [
  { id: 'script_1_a', created: 598, statement: 'DECLARE', sql: 'DECLARE x INT64 DEFAULT 1' },
  {
    id: 'script_1_b', created: 597, statement: 'SELECT', sql: 'SELECT x',
    queryPlan: [
      {
        id: '0', name: 'S00: Input', status: 'COMPLETE', slotMs: '1200',
        waitMsAvg: '10', waitMsMax: '20', waitRatioAvg: 0.05, waitRatioMax: 0.1,
        readMsAvg: '80', readMsMax: '120', readRatioAvg: 0.4, readRatioMax: 0.5,
        computeMsAvg: '100', computeMsMax: '150', computeRatioAvg: 0.45, computeRatioMax: 0.6,
        writeMsAvg: '20', writeMsMax: '30', writeRatioAvg: 0.1, writeRatioMax: 0.15,
        recordsRead: '100', recordsWritten: '1', shuffleOutputBytes: '1024', shuffleOutputBytesSpilled: '0',
        parallelInputs: '1', completedParallelInputs: '1', inputStages: [],
        steps: [{ kind: 'READ', substeps: ['$1:x', 'FROM __script__'] }]
      }
    ],
    timeline: [
      { elapsedMs: '100', totalSlotMs: '400', activeUnits: '1', pendingUnits: '0', completedUnits: '0' },
      { elapsedMs: '500', totalSlotMs: '1200', activeUnits: '0', pendingUnits: '0', completedUnits: '1' }
    ]
  }
]
const resource = (id, job, parent) => ({
  kind: 'bigquery#job', id: `${project}:US.${id}`, jobReference: { projectId: project, jobId: id, location: 'US' }, state: job.state ?? 'DONE', user_email: 'smoke@example.com',
  statistics: { creationTime: at(job.created), startTime: at(job.created - 1), ...job.state === 'RUNNING' ? {} : { endTime: at(job.created - 5) }, ...parent ? { parentJobId: parent } : {},
    ...job.children ? { numChildJobs: String(job.children) } : {}, query: { statementType: job.statement, ...job.billed ? { totalBytesBilled: job.billed } : {}, ...job.queryPlan ? { queryPlan: job.queryPlan, totalSlotMs: '1200', totalBytesProcessed: '1024' } : {}, ...job.timeline ? { timeline: job.timeline } : {} } },
  configuration: { jobType: 'QUERY', ...job.labels ? { labels: job.labels } : {}, query: { query: job.sql } },
  status: { state: job.state ?? 'DONE', ...job.error ? { errorResult: job.error } : {} }
})
/** jobs.list's minimal projection (and its default) leaves out each job's configuration and statistics.query, as a real
 *  project showed, and parentJobId too, to be safe: only projection=full names a child's statement. */
const listed = (url, job) => {
  if (url.searchParams.get('projection') === 'full') return job
  const minimal = { ...job, statistics: { ...job.statistics } }
  delete minimal.configuration
  delete minimal.statistics.query
  delete minimal.statistics.parentJobId
  return minimal
}
const requests = []
const dynamicJobs = new Map()
const copyJobs = new Set()
const profileJobs = new Set()
let allowCopyDone = false
let refuseJobs = false
let copyStarted = Promise.withResolvers()
let profileStarted = Promise.withResolvers()
let profileGate = Promise.withResolvers()
let nextJobSeq = 0
const queryPlanStages = [
  {
    id: '0', name: 'S00: Input', status: 'COMPLETE', slotMs: '640',
    waitMsAvg: '5', waitMsMax: '10', waitRatioAvg: 0.05, waitRatioMax: 0.1,
    readMsAvg: '40', readMsMax: '60', readRatioAvg: 0.35, readRatioMax: 0.45,
    computeMsAvg: '50', computeMsMax: '80', computeRatioAvg: 0.45, computeRatioMax: 0.6,
    writeMsAvg: '15', writeMsMax: '25', writeRatioAvg: 0.15, writeRatioMax: 0.2,
    recordsRead: '200', recordsWritten: '200', shuffleOutputBytes: '4096', shuffleOutputBytesSpilled: '0',
    parallelInputs: '1', completedParallelInputs: '1', inputStages: [],
    steps: [{ kind: 'READ', substeps: ['$1:order_id, $2:region', 'FROM sales.orders'] }]
  }
]
const queryTimeline = [
  { elapsedMs: '50', totalSlotMs: '220', activeUnits: '1', pendingUnits: '0', completedUnits: '0' },
  { elapsedMs: '200', totalSlotMs: '640', activeUnits: '0', pendingUnits: '0', completedUnits: '1' }
]
const querySchema = {
  fields: [
    { name: 'order_id', type: 'INT64', mode: 'NULLABLE' },
    { name: 'region', type: 'STRING', mode: 'NULLABLE' }
  ]
}
const queryRows = Array.from({ length: 200 }, (_, i) => ({
  f: [{ v: String(i + 1) }, { v: i % 2 === 0 ? 'APAC' : 'US' }]
}))
/** What a job says of a transaction statement: its type, and the session it runs in. */
const transactionOf = sql => {
  const type = /^(BEGIN|ROLLBACK) TRANSACTION/.exec(sql)?.[1]
  return type && { statistics: { creationTime: String(Date.now()), startTime: String(Date.now()), endTime: String(Date.now() + 1), sessionInfo: { sessionId: 'smoke_session_1' }, query: { statementType: `${type}_TRANSACTION`, totalBytesProcessed: '0', totalBytesBilled: '0' } } }
}
const futureExpiry = String(Date.now() + 12 * 60 * 60 * 1000)

const server = createServer((request, response) => {
  const chunks = []
  request.on('data', chunk => { chunks.push(chunk) })
  request.on('end', async () => {
    const url = new URL(request.url, 'http://127.0.0.1')
    requests.push({ method: request.method, path: url.pathname, query: url.searchParams })
    const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
    const denied = message => send(403, { error: { code: 403, message, errors: [{ message, domain: 'global', reason: 'accessDenied' }], status: 'PERMISSION_DENIED' } })
    let body = {}
    if (chunks.length) {
      const raw = Buffer.concat(chunks)
      const text = (request.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8')
      if (text) body = JSON.parse(text)
    }
    const base = `/bigquery/v2/projects/${project}`
    if (request.method === 'GET' && url.pathname === '/bigquery/v2/projects') {
      return send(200, { kind: 'bigquery#projectList', projects: [{ id: project, numericId: '1', friendlyName: project }] })
    }
    if (request.method === 'POST' && url.pathname === `${base}/jobs`) {
      const id = body.jobReference?.jobId ?? `smoke_job_${++nextJobSeq}`
      if (body.configuration?.dryRun === true) {
        return send(200, {
          kind: 'bigquery#job',
          jobReference: { projectId: project, jobId: id, location: 'US' },
          status: { state: 'DONE' },
          statistics: { totalBytesProcessed: '4096', query: { statementType: 'SELECT', totalBytesProcessed: '4096', totalBytesBilled: '10485760', cacheHit: false } }
        })
      }
      if (body.configuration?.copy) {
        copyJobs.add(id)
        dynamicJobs.set(id, { kind: 'copy', id })
        copyStarted.resolve(id)
        return send(200, {
          kind: 'bigquery#job',
          jobReference: { projectId: project, jobId: id, location: 'US' },
          status: { state: allowCopyDone ? 'DONE' : 'RUNNING' }
        })
      }
      const sql = body.configuration?.query?.query ?? ''
      if (sql.includes('COUNTIF(')) {
        profileJobs.add(id)
        dynamicJobs.set(id, { kind: 'profile', id, sql })
        profileStarted.resolve(id)
        return send(200, {
          kind: 'bigquery#job',
          jobReference: { projectId: project, jobId: id, location: 'US' },
          status: { state: 'DONE' },
          statistics: { totalBytesProcessed: '4096', query: { statementType: 'SELECT', totalBytesProcessed: '4096', totalBytesBilled: '10485760', cacheHit: false } }
        })
      }
      dynamicJobs.set(id, { kind: 'query', id, sql })
      return send(200, {
        kind: 'bigquery#job',
        jobReference: { projectId: project, jobId: id, location: 'US' },
        status: { state: 'DONE' },
        configuration: {
          jobType: 'QUERY',
          query: { query: sql, useLegacySql: false, destinationTable: { projectId: project, datasetId: '_anon_smoke', tableId: 'anon_res_1' } }
        },
        statistics: {
          creationTime: String(Date.now()), startTime: String(Date.now()), endTime: String(Date.now() + 1),
          totalBytesProcessed: '8192',
          query: { statementType: 'SELECT', totalBytesProcessed: '8192', totalBytesBilled: '10485760', totalSlotMs: '640', cacheHit: false, queryPlan: queryPlanStages, timeline: queryTimeline }
        },
        ...transactionOf(sql)
      })
    }
    if (request.method === 'GET' && url.pathname === `${base}/jobs`) {
      if (url.searchParams.get('allUsers') === 'true') return denied(`Access Denied: Project ${project}: User does not have bigquery.jobs.list permission in project ${project}.`)
      if (refuseJobs) return send(400, { error: { code: 400, message: 'Listing jobs failed.', errors: [{ message: 'Listing jobs failed.', reason: 'backendError' }] } })
      if (url.searchParams.get('parentJobId') === 'script_1') return send(200, { kind: 'bigquery#jobList', jobs: children.map(child => listed(url, resource(child.id, child, 'script_1'))) })
      return send(200, { kind: 'bigquery#jobList', jobs: [...jobs].map(([id, job]) => listed(url, resource(id, job))) })
    }
    const queryMatch = /^\/bigquery\/v2\/projects\/[^/]+\/queries\/([\w-]+)$/.exec(url.pathname)
    if (request.method === 'GET' && queryMatch) {
      const dyn = dynamicJobs.get(queryMatch[1])
      if (dyn?.kind === 'profile') {
        await profileGate.promise
        return send(200, {
          kind: 'bigquery#getQueryResultsResponse',
          jobReference: { projectId: project, jobId: dyn.id, location: 'US' },
          jobComplete: true,
          totalRows: '1',
          rows: [{ f: [{ v: '200' }, { v: '4' }, { v: '180' }, { v: '1' }, { v: '999' }, { v: '2' }, { v: '5' }, { v: 'APAC' }, { v: 'US' }] }]
        })
      }
      if (dyn?.kind === 'query') {
        const start = url.searchParams.get('pageToken') ? Number(url.searchParams.get('pageToken').slice(5)) : Number(url.searchParams.get('startIndex') ?? 0)
        const max = Number(url.searchParams.get('maxResults') ?? 50)
        const end = Math.min(queryRows.length, start + Math.min(max, 50))
        return send(200, {
          kind: 'bigquery#getQueryResultsResponse',
          jobReference: { projectId: project, jobId: dyn.id, location: 'US' },
          jobComplete: true,
          schema: querySchema,
          totalRows: String(queryRows.length),
          totalBytesProcessed: '8192',
          cacheHit: false,
          rows: queryRows.slice(start, end),
          ...end < queryRows.length ? { pageToken: `page-${end}` } : {}
        })
      }
    }
    const job = /^\/bigquery\/v2\/projects\/[^/]+\/jobs\/([\w-]+)(\/cancel)?$/.exec(url.pathname)
    if (job) {
      const held = jobs.get(job[1])
      if (held) {
        if (request.method === 'POST' && job[2]) {
          // BigQuery answers at once with the job as it was, and ends it shortly after: later reads see it cancelled.
          const answer = resource(job[1], held)
          Object.assign(held, { state: 'DONE', error: { reason: 'stopped', message: 'Job execution was cancelled: User requested cancellation' } })
          return send(200, { kind: 'bigquery#jobCancelResponse', job: answer })
        }
        if (request.method === 'GET' && !job[2]) return send(200, resource(job[1], held))
      }
      const child = children.find(c => c.id === job[1])
      if (child && request.method === 'GET' && !job[2]) return send(200, resource(child.id, child, 'script_1'))
      const dyn = dynamicJobs.get(job[1])
      if (dyn) {
        if (request.method === 'POST' && job[2]) {
          return send(200, { kind: 'bigquery#jobCancelResponse' })
        }
        if (request.method === 'GET' && !job[2]) {
          if (dyn.kind === 'copy') {
            return send(200, {
              kind: 'bigquery#job',
              jobReference: { projectId: project, jobId: dyn.id, location: 'US' },
              status: { state: allowCopyDone ? 'DONE' : 'RUNNING' }
            })
          }
          if (dyn.kind === 'profile') {
            return send(200, {
              kind: 'bigquery#job',
              jobReference: { projectId: project, jobId: dyn.id, location: 'US' },
              status: { state: 'DONE' },
              statistics: { totalBytesProcessed: '4096', query: { statementType: 'SELECT', totalBytesProcessed: '4096', totalBytesBilled: '10485760', cacheHit: false } }
            })
          }
          return send(200, {
            kind: 'bigquery#job',
            jobReference: { projectId: project, jobId: dyn.id, location: 'US' },
            status: { state: 'DONE' },
            configuration: {
              jobType: 'QUERY',
              query: { query: dyn.sql, useLegacySql: false, destinationTable: { projectId: project, datasetId: '_anon_smoke', tableId: 'anon_res_1' } }
            },
            statistics: {
              totalBytesProcessed: '8192',
              query: { statementType: 'SELECT', totalBytesProcessed: '8192', totalBytesBilled: '10485760', totalSlotMs: '640', cacheHit: false, queryPlan: queryPlanStages, timeline: queryTimeline }
            },
            ...transactionOf(dyn.sql)
          })
        }
      }
    }
    if (request.method === 'GET' && url.pathname === `${base}/datasets`) {
      return send(200, { kind: 'bigquery#datasetList', datasets: [{ datasetReference: { projectId: project, datasetId: 'sales' }, location: 'US' }] })
    }
    if (request.method === 'GET' && url.pathname === `${base}/datasets/sales`) {
      return send(200, { kind: 'bigquery#dataset', datasetReference: { projectId: project, datasetId: 'sales' }, location: 'US', maxTimeTravelHours: '168' })
    }
    if (request.method === 'GET' && url.pathname === `${base}/datasets/sales/tables`) {
      return send(200, { kind: 'bigquery#tableList', tables: [{ kind: 'bigquery#table', id: `${project}:sales.orders`, tableReference: { projectId: project, datasetId: 'sales', tableId: 'orders' }, type: 'TABLE' }] })
    }
    if (request.method === 'GET' && /^\/bigquery\/v2\/projects\/[^/]+\/datasets\/sales\/(routines|models)$/.test(url.pathname)) {
      return send(200, { kind: 'bigquery#list' })
    }
    if (request.method === 'GET' && url.pathname === `${base}/datasets/sales/tables/orders`) {
      return send(200, {
        kind: 'bigquery#table', id: `${project}:sales.orders`,
        tableReference: { projectId: project, datasetId: 'sales', tableId: 'orders' },
        type: 'TABLE', location: 'US', numRows: '200', numBytes: '16384', schema: querySchema
      })
    }
    if (request.method === 'GET' && url.pathname === `${base}/datasets/_anon_smoke/tables/anon_res_1`) {
      return send(200, {
        kind: 'bigquery#table', id: `${project}:_anon_smoke.anon_res_1`,
        tableReference: { projectId: project, datasetId: '_anon_smoke', tableId: 'anon_res_1' },
        location: 'US', numRows: '200', numBytes: '16384', expirationTime: futureExpiry, schema: querySchema
      })
    }
    if (request.method === 'GET' && url.pathname === `${base}/datasets/_anon_smoke/tables/anon_res_1/data`) {
      const start = url.searchParams.get('pageToken') ? Number(url.searchParams.get('pageToken').slice(5)) : Number(url.searchParams.get('startIndex') ?? 0)
      const max = Number(url.searchParams.get('maxResults') ?? 50)
      const end = Math.min(queryRows.length, start + Math.min(max, 50))
      return send(200, {
        kind: 'bigquery#tableDataList', totalRows: String(queryRows.length),
        rows: queryRows.slice(start, end), ...end < queryRows.length ? { pageToken: `page-${end}` } : {}
      })
    }
    send(404, { error: { code: 404, message: 'Not found.', errors: [{ message: 'Not found.', domain: 'global', reason: 'notFound' }], status: 'NOT_FOUND' } })
  })
})
await new Promise(done => server.listen(0, '127.0.0.1', done))
const endpoint = `http://127.0.0.1:${server.address().port}/`

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'bigquery-jobs-profile-'))
await writeFile(join(profile, 'settings.json'), JSON.stringify({ version: 1, values: { 'queryResults.grid.layout': 'stacked', 'queryResults.bigQuery.residence': 'windowed' } }))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BIGQUERY_ENDPOINT: endpoint }
delete env.ELECTRON_RUN_AS_NODE
delete env.VARIA_TEST_BACKEND
// The fake has no Storage Read endpoint: a local emulator's must not reach the app.
delete env.VARIA_TEST_BIGQUERY_STORAGE_ENDPOINT
// Playwright adds --no-sandbox on Linux unless chromiumSandbox is set; only root (cloud sessions) needs it, as Chromium will not start sandboxed there.
const app = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
const watchdog = setTimeout(() => { console.error('BigQuery Job History suite exceeded its time limit.'); app.process()?.kill(); process.exitCode = 1 }, 180000)
const page = await app.firstWindow()
page.setDefaultTimeout(15000)
const failures = []
let step = 'start'
page.on('pageerror', error => failures.push(error.message))

const tabName = `Job History - ${project}`
const frame = () => documentFrame(page, 'Job History')
const grid = () => liveGrid(page, 'Jobs')
const parts = { grid: liveGridSelector('Jobs'), row: gridPart.row, cell: gridPart.cell, tones: gridTones }
/** The jobs shown, top to bottom: state and job id (the grid draws only the columns in view), and tone. */
const rows = () => page.evaluate(({ grid, row, cell, tones }) => {
  const toneOf = element => Object.keys(tones).find(tone => element.matches(tones[tone])) ?? 'none'
  const text = (element, column) => [...element.querySelectorAll(cell)].find(item => item.style.display !== 'none' && item.getAttribute('aria-colindex') === String(column + 2))?.textContent
  return [...document.querySelectorAll(`${grid} ${row}`)].filter(element => element.style.display !== 'none' && element.hasAttribute('aria-rowindex'))
    .map(element => ({ index: Number(element.getAttribute('aria-rowindex')) - 2, state: text(element, 0), job: text(element, 1)?.trim(), tone: toneOf(element) }))
    .sort((a, b) => a.index - b.index)
}, parts)
const jobCell = id => grid().locator(gridPart.row, { has: page.locator(gridPart.cell, { hasText: new RegExp(`^(?:[▸▾] )?${id}$`) }) }).locator(gridPart.cell).nth(2)
const views = () => page.evaluate(() => window.__variaLive.snapshot().handles.filter(handle => handle.source === 'bigquery.jobs'))
// Job History's listings, not Object Explorer's running-jobs chip (minimal pages of 1,000 filtered to open jobs).
const chipListing = request => request.query.get('projection') === 'minimal' && request.query.get('maxResults') === '1000' && request.query.getAll('stateFilter').length > 0
const listings = () => requests.filter(request => request.method === 'GET' && request.path.endsWith('/jobs') && !chipListing(request))

try {
  step = 'connect'
  await expect(statusBar(page)).toContainText(/Ready/, { timeout: 30000 })
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await toolbarButton(page, 'Connect').click()
  const { window: connectWindow, dialog } = await connectDialogWindow(app)
  await serverTypeChoice(dialog, 'BigQuery').click()
  await expect(dialog.getByText(/^Emulator account /)).toBeVisible({ timeout: 20000 })
  await dialog.getByLabel('Project', { exact: true }).fill(project)
  await submitConnect(connectWindow, dialog, { timeout: 30000 })

  step = 'open'
  await chooseExplorerMenuItem(page, [project], 'Job History')
  await expect(documentTab(page, tabName)).toHaveAttribute('aria-selected', 'true')
  await expect(frame()).toBeVisible()
  await expect.poll(async () => (await rows()).map(row => `${row.state} ${row.job} ${row.tone}`), { timeout: 20000 })
    .toEqual(['Running varia_running running', 'Done ▸ script_1 none', 'Failed failed_1 error', 'Canceled cancelled_1 muted'])
  const first = listings()[0]
  expect(first.query.get('projection')).toBe('full')
  expect(first.query.get('maxResults')).toBe('1000')
  expect(first.query.has('allUsers')).toBe(false)
  await expect(frame().getByRole('status').filter({ hasText: '4 jobs · 1 running or pending' })).toBeVisible()
  await page.screenshot({ path: 'artifacts/bigquery-jobs-dark.png' })
  console.log('Open passed: the server node\'s menu opens Job History with the jobs newest first and their tones.')

  step = 'cancel'
  // Cancel Job from the grid's menu asks first; Keep running sends nothing, Cancel Job posts jobs.cancel in the job's location.
  // The open menu greys what the row's cells rule out once they are read (until then every item is offered).
  const menu = page.getByRole('menu', { name: 'Job History', exact: true })
  const jobsGrid = () => frame().getByRole('grid', { name: /^Jobs/ })
  await jobCell('varia_running').click()
  await jobCell('varia_running').click({ button: 'right' })
  await expect(menu.getByRole('menuitem', { name: 'Open Results', exact: true })).toBeDisabled({ timeout: 15000 })
  await menu.getByRole('menuitem', { name: 'Cancel Job…', exact: true }).click()
  const question = page.getByRole('alertdialog', { name: 'Cancel Job', exact: true })
  await expect(question).toContainText(/^Cancel job varia_running, started .*ago\?/)
  await expect(question.getByRole('button', { name: 'Keep Running', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(question).toHaveCount(0)
  expect(requests.filter(request => request.method === 'POST')).toEqual([])
  await expect(jobsGrid()).toBeFocused()
  // Neither the question nor what came of it moves the jobs.
  expect(await placesDuring(jobsGrid(), async () => {
    await frame().getByRole('button', { name: 'Cancel Job', exact: true }).click()
    await question.getByRole('button', { name: 'Cancel Job', exact: true }).click()
    await seeToast(page, 'Cancel sent for job varia_running.')
  })).toHaveLength(1)
  const cancels = requests.filter(request => request.method === 'POST')
  expect(cancels.map(request => [request.path, request.query.get('location')])).toEqual([[`/bigquery/v2/projects/${project}/jobs/varia_running/cancel`, 'US']])
  await expect.poll(async () => (await rows()).find(row => row.job === 'varia_running')).toMatchObject({ state: 'Canceled', tone: 'muted' })
  console.log('Cancel passed: Cancel Job asks, posts jobs.cancel once, and the row turns Canceled.')

  step = 'details'
  // Enter opens the details pane on the selected script: its SQL and statements; Show statements in grid lists them under it.
  await jobCell('script_1').click()
  await page.keyboard.press('Enter')
  const details = frame().getByRole('region', { name: 'Job details', exact: true })
  await expect(details.getByLabel('SQL', { exact: true })).toContainText('DECLARE x INT64 DEFAULT 1;')
  await expect(details).toContainText('Statements (2)')
  await expect(frame().getByRole('button', { name: 'Details', exact: true })).toHaveAttribute('aria-pressed', 'true')
  // The rarer actions are under More, each greyed where it does not apply; Escape gives More the focus back.
  const moreActions = details.getByRole('button', { name: 'More Job Actions', exact: true })
  await moreActions.click()
  await expect(menu.getByRole('menuitem', { name: 'Re-run…', exact: true })).toBeEnabled()
  await expect(menu.getByRole('menuitem', { name: 'Cancel Job…', exact: true })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(moreActions).toBeFocused()
  // In the smallest window's narrow pane a statement's SQL has a line of its own under its type; in a wide pane they share one.
  const sqlBelowType = () => details.getByRole('listitem').first().evaluate(item => {
    const top = text => [...item.querySelectorAll('*')].find(element => !element.children.length && element.textContent === text).getBoundingClientRect().top
    return top('DECLARE x INT64 DEFAULT 1') - top('DECLARE') > 8
  })
  const detailsSize = await page.evaluate(() => [innerWidth, innerHeight])
  await resizeContent(app, page, 1024, 700)
  await expect.poll(sqlBelowType).toBe(true)
  await details.evaluate(pane => { pane.style.flex = 'none'; pane.style.width = '600px' })
  await expect.poll(sqlBelowType).toBe(false)
  await details.evaluate(pane => { pane.style.flex = pane.style.width = '' })
  await resizeContent(app, page, ...detailsSize)
  await details.getByRole('button', { name: 'Show Statements in Grid', exact: true }).click()
  await expect.poll(async () => (await rows()).map(row => row.job)).toEqual(['varia_running', '▾ script_1', '↳ script_1_a', '↳ script_1_b', 'failed_1', 'cancelled_1'])
  const childListings = listings().filter(request => request.query.get('parentJobId') === 'script_1')
  expect(childListings.length).toBeGreaterThan(0)
  expect(childListings.map(request => request.query.get('projection'))).toEqual(childListings.map(() => 'full'))
  await details.getByRole('button', { name: 'Close Details', exact: true }).click()
  await expect(details).toHaveCount(0)
  await expect(frame().getByRole('grid', { name: /^Jobs/ })).toBeFocused()
  console.log('Details passed: Enter shows the script\'s SQL and statements, which then show under it.')

  step = 'all users'
  // BigQuery refuses All users here: the toggle turns back to My jobs and says why.
  // The arrow key only moves to it, since each scope is a listing of its own; Enter picks.
  await frame().getByRole('radio', { name: 'My jobs', exact: true }).press('ArrowRight')
  await expect(frame().getByRole('radio', { name: 'All users', exact: true })).toBeFocused()
  await expect(frame().getByRole('radio', { name: 'My jobs', exact: true })).toHaveAttribute('aria-checked', 'true')
  expect(listings().some(request => request.query.get('allUsers') === 'true')).toBe(false)
  expect(await placesDuring(jobsGrid(), async () => {
    await page.keyboard.press('Enter')
    await seeToast(page, 'BigQuery refused listing every user\'s jobs', { timeout: 20000 })
  })).toHaveLength(1)
  await expect(frame().getByRole('radio', { name: 'My jobs', exact: true })).toHaveAttribute('aria-checked', 'true')
  expect(listings().some(request => request.query.get('allUsers') === 'true')).toBe(true)
  // A change of scope folds the scripts again: My jobs lists its four top-level jobs anew.
  await expect.poll(async () => (await rows()).map(row => row.job)).toEqual(['varia_running', '▸ script_1', 'failed_1', 'cancelled_1'])
  console.log('All users passed: a refusal turns back to My jobs and says why.')

  step = 'range'
  // Last 14 days lists its older days in day windows (maxCreationTime), the rows already held staying, and the status says the
  // jobs once the range is whole.
  const before = listings().length
  await frame().getByLabel('Range', { exact: true }).selectOption({ label: 'Last 14 days' })
  await expect.poll(() => listings().slice(before).filter(request => request.query.has('maxCreationTime') && !request.query.has('pageToken')).length, { timeout: 20000 }).toBe(13)
  await expect(frame().getByRole('status').filter({ hasText: /^4 jobs/ })).toBeVisible({ timeout: 20000 })
  await expect.poll(async () => (await rows()).map(row => row.job)).toEqual(['varia_running', '▸ script_1', 'failed_1', 'cancelled_1'])
  // Custom… opens From and To over the page, so neither the filters nor the jobs move; the status line names the range.
  const range = page.getByRole('dialog', { name: 'Custom range', exact: true })
  expect(await placesDuring(jobsGrid(), async () => {
    await frame().getByLabel('Range', { exact: true }).selectOption({ label: 'Custom…' })
    await expect(range.getByLabel('From', { exact: true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(range).toHaveCount(0)
    await expect(frame().getByRole('status').filter({ hasText: /^\d{4}-\d\d-\d\d \d\d:\d\d to .* · 4 jobs/ })).toBeVisible({ timeout: 20000 })
  })).toHaveLength(1)
  await frame().getByLabel('Range', { exact: true }).selectOption({ label: 'Last 14 days' })
  await expect.poll(async () => (await rows()).map(row => row.job), { timeout: 20000 }).toEqual(['varia_running', '▸ script_1', 'failed_1', 'cancelled_1'])
  console.log('Range passed: Last 14 days lists only the 13 older days, keeping the rows held, and Custom… moves nothing.')

  step = 'failed refresh'
  // At the smallest window a failed refresh's chip has room of its own beside the scope, the stale badge and the verbs.
  const jobsSize = await page.evaluate(() => [innerWidth, innerHeight])
  await resizeContent(app, page, 1024, 700)
  // The scope and the verbs stay put as the stale badge comes and goes, at the left end of a row of their own and at the right end of a wide header.
  const places = () => Promise.all([frame().getByRole('radio', { name: 'My jobs', exact: true }), ...['Cancel Job', 'Details', 'Refresh', 'Pause'].map(name => frame().getByRole('group', { name: 'Job History actions', exact: true }).getByRole('button', { name, exact: true }))]
    .map(async control => { const box = await control.boundingBox(); return [Math.round(box.x), Math.round(box.y)] }))
  const placed = await places()
  refuseJobs = true
  await frame().getByRole('button', { name: 'Refresh', exact: true }).click()
  const unread = frame().getByRole('button', { name: 'Jobs not read', exact: true })
  await expect(unread).toBeVisible({ timeout: 20000 })
  const scope = await frame().getByRole('radio', { name: 'My jobs', exact: true }).boundingBox(), chip = await unread.boundingBox()
  expect(chip.x + chip.width <= scope.x || chip.y + chip.height <= scope.y).toBe(true)
  await expect(frame().getByText(/^Stale since /)).toBeVisible()
  expect(await places()).toEqual(placed)
  await resizeContent(app, page, ...jobsSize)
  const wide = await places()
  await unread.click()
  refuseJobs = false
  await page.getByRole('dialog', { name: 'Jobs', exact: true }).getByRole('button', { name: 'Retry', exact: true }).click()
  await expect(unread).toHaveCount(0, { timeout: 20000 })
  await expect.poll(async () => (await rows()).map(row => row.job), { timeout: 20000 }).toEqual(['varia_running', '▸ script_1', 'failed_1', 'cancelled_1'])
  await expect(frame().getByText(/^Stale since /)).toHaveCount(0)
  expect(await places()).toEqual(wide)
  console.log('Failed refresh passed: the header names it beside the scope at the smallest window, and Retry reads the jobs again.')

  step = 'view plan'
  // View Query Plan from the Job History context menu opens the standalone Query Plan tab (script_1 -> child statement script_1_b stage DAG & inspector)
  // and transfers keyboard focus out of the hidden Job History grid into the plan viewer on first open (SF5).
  await jobCell('script_1').click()
  await expect(async () => {
    if (await menu.isVisible()) await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await jobCell('script_1').click({ button: 'right' })
    await expect(menu.getByRole('menuitem', { name: 'View Query Plan', exact: true })).toBeEnabled({ timeout: 1000 })
  }).toPass({ timeout: 15000 })
  await menu.getByRole('menuitem', { name: 'View Query Plan', exact: true }).click()
  const planTabName = 'Query Plan - script_1'
  await expect(documentTab(page, planTabName)).toHaveAttribute('aria-selected', 'true', { timeout: 15000 })
  const planToolbar = page.getByRole('toolbar', { name: 'BigQuery query plan toolbar', exact: true })
  await expect(planToolbar).toBeVisible({ timeout: 15000 })
  // The plan takes the tab's whole width.
  await expect.poll(() => planToolbar.evaluate(bar => Math.round(bar.closest('[data-bq-plan-tab]').getBoundingClientRect().right - bar.getBoundingClientRect().right))).toBe(0)
  const firstChildBtn = page.getByRole('button', { name: /DECLARE\s+DECLARE x/ })
  await expect(firstChildBtn).toBeFocused({ timeout: 15000 })
  const childSelectBtn = page.getByRole('button', { name: /SELECT\s+SELECT x/ })
  await expect(childSelectBtn).toBeVisible({ timeout: 15000 })
  // Every statement's SQL starts at one position, also beside a much longer type.
  const sqlStarts = () => Promise.all([firstChildBtn.getByText('DECLARE x INT64 DEFAULT 1', { exact: true }), childSelectBtn.getByText('SELECT x', { exact: true })].map(async sql => Math.round((await sql.boundingBox()).x)))
  const typed = await firstChildBtn.getByText('DECLARE', { exact: true }).elementHandle(), shortStarts = await sqlStarts()
  await typed.evaluate(type => { type.firstChild.nodeValue = 'CREATE_TABLE_AS_SELECT' })
  const longStarts = await page.getByRole('button', { name: /CREATE_TABLE_AS_SELECT\s+DECLARE x/ }).getByText('DECLARE x INT64 DEFAULT 1', { exact: true }).boundingBox()
  const besideLong = await childSelectBtn.getByText('SELECT x', { exact: true }).boundingBox()
  await typed.evaluate(type => { type.firstChild.nodeValue = 'DECLARE' })
  expect(shortStarts[0]).toBe(shortStarts[1])
  expect(longStarts.x).toBeGreaterThan(shortStarts[0])
  expect(Math.round(longStarts.x)).toBe(Math.round(besideLong.x))
  await childSelectBtn.focus()
  await childSelectBtn.click()
  const inspector = page.getByRole('complementary', { name: 'Stage inspector', exact: true })
  await expect(inspector).toContainText('S00: Input', { timeout: 15000 })
  await expect(inspector).toContainText('FROM __script__')
  const dagRegion = page.getByRole('region', { name: 'BigQuery query plan stage DAG', exact: true })
  const fallbackList = page.getByRole('listbox', { name: 'Query plan stages', exact: true })
  const firstFallbackOption = fallbackList.getByRole('option').first()
  await expect(dagRegion.or(fallbackList)).toBeVisible({ timeout: 15000 })
  await expect.poll(async () => {
    if (await dagRegion.isVisible()) {
      const dagFocused = await dagRegion.evaluate(
        el => el === document.activeElement && el.getAttribute('aria-description') === 'Arrow keys select stages; + and - zoom; 0 resets; F fits.',
        undefined,
        { timeout: 500 }
      ).catch(() => false)
      if (dagFocused) return 'dag'
    }
    if (await firstFallbackOption.isVisible()) {
      const fallbackFocused = await firstFallbackOption.evaluate(el => el === document.activeElement, undefined, { timeout: 500 }).catch(() => false)
      if (fallbackFocused) return 'fallback'
    }
    return null
  }, { timeout: 15000 }).toMatch(/^(dag|fallback)$/)
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY')
  await page.getByRole('button', { name: `Close ${planTabName}`, exact: true }).click()
  await expect(documentTab(page, tabName)).toHaveAttribute('aria-selected', 'true', { timeout: 15000 })
  console.log('View Query Plan passed: opened standalone plan tab with focus, picked child statement, and rendered stage inspector.')

  step = 'close'
  await page.getByRole('button', { name: `Close ${tabName}`, exact: true }).click()
  await expect.poll(async () => (await views()).length).toBe(0)
  console.log('Close passed: closing ends the view.')

  step = 'output execution plan'
  // 1. Run a windowed BigQuery query, open Execution plan in OutputPane, and assert the plan toolbar renders.
  await toolbarButton(page, 'New Query').click()
  await editorTextbox(page).focus()
  await page.keyboard.insertText('SELECT order_id, region FROM sales.orders')
  // At minimum size the scope label's room gives way before the estimate beside it does.
  const initialSize = await page.evaluate(() => [innerWidth, innerHeight])
  await resizeContent(app, page, 1024, 700)
  await expect.poll(() => queryEstimateWhole(page)).toBe(true)
  // An open transaction's chip keeps its width there, and in the narrower bar beside a wider Object Explorer: the estimate gives way.
  const setQuery = async sql => {
    await editorTextbox(page).focus()
    await page.keyboard.press('Control+A')
    await page.keyboard.insertText(sql)
  }
  // The emulator's own estimate. A number is what the last run processed, which leaves by itself once the text changes.
  const estimated = () => expect(queryBar(page).getByRole('status', { name: 'Estimate: No estimate', exact: true })).toBeVisible({ timeout: 20000 })
  await setQuery('BEGIN TRANSACTION')
  await page.keyboard.press('F5')
  await expect(queryTransactionChip(page)).toBeVisible({ timeout: 20000 })
  await setQuery('SELECT order_id, region FROM sales.orders')
  await estimated()
  expect(await queryTransactionChipGap(page)).toBeGreaterThan(0)
  for (const wider of [20, 60]) {
    const divider = await dockPanelSash(page).boundingBox(), y = divider.y + divider.height / 2
    await page.mouse.move(divider.x + divider.width / 2, y)
    await page.mouse.down()
    await page.mouse.move(divider.x + wider, y, { steps: 4 })
    await page.mouse.up()
    await expect.poll(async () => (await dockPanelSash(page).boundingBox()).x).toBeGreaterThan(divider.x + wider / 2)
    await expect.poll(() => queryTransactionChipGap(page), { message: `chip beside the estimate, Object Explorer ${wider}px wider` }).toBeGreaterThan(0)
  }
  // Beside the Parameters button a bar over 860px has the label's room, a narrower one none: neither moves the button as a transaction starts.
  const parameterQuery = 'SELECT order_id, region FROM sales.orders WHERE region = @region'
  // The docks lay out a frame after the window's resize event, and Object Explorer keeps its width: the bar has followed once the rest is as wide as before.
  const resizeBar = async width => {
    const beside = () => queryBar(page).evaluate(bar => Math.round(innerWidth - bar.getBoundingClientRect().width))
    const before = await beside()
    await resizeContent(app, page, width, 700)
    await expect.poll(beside, { message: `query bar laid out in a ${width}px window` }).toBe(before)
  }
  const wideStarts = async () => {
    await setQuery(parameterQuery)
    await expect(queryBar(page).getByRole('button', { name: /^Parameters \(1\)/ })).toBeVisible({ timeout: 20000 })
    await expect(queryBar(page).getByRole('status', { name: /^Estimate: Set parameters/ })).toBeVisible({ timeout: 20000 })
    if (!await queryTransactionChip(page).count()) expect(await queryEstimateCutWidths(page, '≈ 10.00 MiB · < $0.01', [760, 1200])).toEqual([])
    const starts = []
    for (const width of [1120, 1240]) {
      await resizeBar(width)
      const bar = (await queryBar(page).boundingBox()).width
      expect(bar).toBeGreaterThan(700)
      expect(bar).toBeLessThan(900)
      starts.push(await queryBarButtonStarts(page))
    }
    await resizeBar(1024)
    return starts
  }
  const roomyStarts = await wideStarts()
  // The estimate has a room of its own: no button moves as one comes or goes (the Parameters button does).
  await resizeBar(1240)
  await setQuery(' ')
  await expect(queryBar(page).getByRole('status', { name: /^Estimate/ })).toHaveCount(0, { timeout: 20000 })
  const emptyStarts = await queryBarButtonStarts(page)
  await setQuery('SELECT order_id, region FROM sales.orders')
  await estimated()
  expect(await queryBarButtonStarts(page)).toEqual(emptyStarts)
  await resizeBar(1024)
  await setQuery('SELECT order_id, region FROM sales.orders')
  await estimated()
  // This bar is too narrow for the scope label, so the chip and the estimate come after the buttons: none moves as the transaction ends.
  expect((await queryBar(page).boundingBox()).width).toBeLessThanOrEqual(700)
  const buttonStarts = await queryBarButtonStarts(page)
  await setQuery('ROLLBACK TRANSACTION')
  await page.keyboard.press('F5')
  await expect(queryTransactionChip(page)).toHaveCount(0, { timeout: 20000 })
  await setQuery('SELECT order_id, region FROM sales.orders')
  await estimated()
  await expect.poll(() => queryBarButtonStarts(page)).toEqual(buttonStarts)
  expect(await wideStarts()).toEqual(roomyStarts)
  await setQuery('SELECT order_id, region FROM sales.orders')
  await estimated()
  await resizeContent(app, page, ...initialSize)
  await editorTextbox(page).focus()
  await page.keyboard.press('F5')
  await expect(outputStatus(page)).toContainText(/^Completed · /, { timeout: 30000 })
  const result = resultGrid(page, 'Result 1')
  await expect(gridCell(result, 0, 1)).toHaveText('APAC', { timeout: 20000 })
  await outputView(page, 'Execution plan').click()
  await expect(page.getByRole('toolbar', { name: 'BigQuery query plan toolbar', exact: true })).toBeVisible({ timeout: 15000 })
  await expect(page.getByRole('complementary', { name: 'Stage inspector', exact: true })).toContainText('S00: Input', { timeout: 15000 })
  const timeline = page.getByRole('region', { name: 'Slot timeline', exact: true })
  const timelineToggle = timeline.getByRole('button', { name: 'Slot Timeline', exact: true })
  await expect(timelineToggle).toBeInViewport({ ratio: 1 })
  await expect(timeline).toContainText('Last sample: 200 ms')
  await expect(timelineToggle).toHaveAttribute('aria-expanded', 'false')
  // At minimum size the plan toolbar wraps. The full toggle must remain above the status bar.
  await resizeContent(app, page, 1024, 700)
  await expect(timelineToggle).toBeInViewport({ ratio: 1 })
  await timelineToggle.click()
  const chart = timeline.getByRole('img', { name: /^BigQuery Slot Timeline/ })
  await expect(chart).toBeInViewport()
  await expect(timelineToggle).toBeInViewport({ ratio: 1 })
  await expect(timeline).toContainText('Last sample: 200 ms')
  await timelineToggle.press('Tab')
  await expect(chart).toBeFocused()
  const sample = timeline.getByRole('status')
  await chart.press('Home')
  await expect(sample).toContainText('Active units 0') // job start, before the first reported point
  await chart.press('ArrowRight')
  await expect(sample).toContainText('Active units 1')
  await chart.press('End')
  await expect(sample).toContainText('Completed units 1')
  await chart.press('Escape')
  await expect(sample).toBeEmpty()
  await timelineToggle.click()
  await resizeContent(app, page, ...initialSize)
  const zoomReset = planToolbar.getByRole('button', { name: 'Reset Zoom to 100%', exact: true })
  await expect(zoomReset).toBeVisible()
  expect((await zoomReset.boundingBox()).height).toBe((await planToolbar.getByRole('button', { name: 'Zoom In', exact: true }).boundingBox()).height)
  // In the smallest window Job details show under the jobs' own bar, which stays, and closing them brings the card's header back.
  await resizeContent(app, page, 1024, 700)
  await outputView(page, /^Messages/).click()
  const jobCard = page.getByRole('region', { name: /^BigQuery job / }), jobsBar = page.getByRole('button', { name: /^BigQuery job\b/ })
  await jobCard.getByRole('button', { name: 'Job details' }).click()
  await expect(jobCard.locator('dl dt').first()).toBeInViewport({ ratio: 1 })
  await expect(jobsBar).toBeInViewport({ ratio: 1 })
  await jobCard.getByRole('button', { name: 'Hide job details' }).click()
  await expect(jobCard.getByRole('button', { name: 'Job details' })).toBeInViewport({ ratio: 1 })
  await expect(jobsBar).toBeInViewport({ ratio: 1 })
  // At the default 1440x900 height (262 px output pane), short facts come first so at least two rows of facts fit in view on open.
  await resizeContent(app, page, 1440, 900)
  const outputBefore = Math.round((await outputPane(page).boundingBox()).height)
  if (outputBefore < 262) await sizeOutput(page, 262)
  await jobCard.getByRole('button', { name: 'Job details' }).click()
  await expect.poll(async () => jobCard.evaluate(card => {
    const view = card.parentElement.getBoundingClientRect()
    const head = card.firstElementChild.getBoundingClientRect()
    const top = Math.max(view.top, head.bottom)
    const tops = new Set()
    for (const fact of card.querySelectorAll('dl > div')) {
      const box = fact.getBoundingClientRect()
      if (box.top >= top - 1 && box.bottom <= view.bottom + 1) tops.add(Math.round(box.top))
    }
    return tops.size
  })).toBeGreaterThanOrEqual(2)
  await jobCard.getByRole('button', { name: 'Hide job details' }).click()
  if (outputBefore < 262) await sizeOutput(page, outputBefore)
  await resizeContent(app, page, 1024, 700)
  // Beside the query the card is at its narrowest: its buttons take another row, and none leaves it.
  await outputPosition(page).click()
  await expect.poll(async () => (await jobCard.boundingBox())?.width ?? 0).toBeLessThan(480)
  const pastCard = () => jobCard.evaluate(card => [...card.querySelectorAll('button')].filter(button => button.getBoundingClientRect().right > card.getBoundingClientRect().right).map(button => button.textContent || button.getAttribute('aria-label')))
  await expect(jobCard.getByRole('button', { name: 'Inspect Properties' })).toHaveCount(1)
  await expect.poll(pastCard).toEqual([])
  await outputPosition(page).click()
  await resizeContent(app, page, ...initialSize)
  console.log('Output Execution plan passed: running a query renders BigQueryPlanViewer toolbar and inspector in OutputPane.')

  step = 'save to table'
  // 2. Open Save Results to BigQuery Table…, choose Overwrite (WRITE_TRUNCATE), verify OK stays disabled until confirmed,
  // press Escape mid-copy, and assert the completion toast appears once the copy settles.
  await outputView(page, /^Results/).click()
  await gridCell(result, 0, 0).click()
  await moreResultsTools(page).click()
  await resultsToolsMenu(page).getByRole('menuitem', { name: 'Save Results to BigQuery Table…', exact: true }).click()
  const saveDialog = page.getByRole('dialog', { name: 'Save Results to BigQuery Table', exact: true })
  await expect(saveDialog).toBeVisible({ timeout: 15000 })
  // A reason under a field takes a line that is already there: the dialog keeps its place and size.
  const saveBox = await saveDialog.boundingBox(), billing = await saveDialog.getByLabel('Project', { exact: true }).inputValue()
  for (const [field, bad, reason] of [['Table', 'bad name!', /^Use only letters, digits, underscores/], ['Dataset', 'bad-set', /^Use only letters, digits and/], ['Project', 'BAD', /^Use 6 to 30/]]) {
    await saveDialog.getByLabel(field, { exact: true }).fill(bad)
    await expect(saveDialog.getByRole('alert').filter({ hasText: reason })).toBeVisible()
  }
  expect(await saveDialog.boundingBox()).toEqual(saveBox)
  await saveDialog.getByLabel('Project', { exact: true }).fill(billing)
  await saveDialog.getByLabel('Dataset', { exact: true }).fill('sales')
  await saveDialog.getByLabel('Table', { exact: true }).fill('saved_orders')
  await saveDialog.getByLabel('Write Mode', { exact: true }).selectOption('WRITE_TRUNCATE')
  const overwriteBtn = saveDialog.getByRole('button', { name: 'Overwrite Table', exact: true })
  await expect(overwriteBtn).toBeDisabled()
  const longName = 'saved_orders_'.repeat(28) + 'verified_suffix'
  await saveDialog.getByLabel('Table', { exact: true }).fill(longName)
  const warning = saveDialog.getByRole('alert').filter({ hasText: longName })
  await expect(warning).toBeVisible()
  expect(await warning.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await saveDialog.getByLabel('Table', { exact: true }).fill('saved_orders')
  await saveDialog.getByRole('checkbox').check()
  await expect(overwriteBtn).toBeEnabled()
  await overwriteBtn.click()
  await copyStarted.promise
  // The emulator can see the request before React disables the submit button and restores focus to the form.
  await expect(saveDialog).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(saveDialog).toHaveCount(0)
  allowCopyDone = true
  // Dismissed, since it would lie over Run Profile below until it went by itself.
  await seeToast(page, 'Overwrote BigQuery table varia-emulator.sales.saved_orders', { timeout: 20000 })
  console.log('Save to Table passed: WRITE_TRUNCATE confirmation gated OK, Escape mid-copy delivered completion toast.')

  step = 'windowed profile'
  // 3. Open Column Profile on the windowed result, run the push-down profile, switch to Messages mid-run and back,
  // and assert 0 cancels and the profile cards appear (tests MF1 live in Electron!).
  await moreResultsTools(page).click()
  await resultsToolsMenu(page).getByRole('menuitemcheckbox', { name: 'Column Profile', exact: true }).click()
  const profilePanel = columnProfile(page)
  await expect(profilePanel).toBeVisible({ timeout: 15000 })
  const runProfileBtn = profilePanel.getByRole('button', { name: 'Run Profile', exact: true })
  await expect(runProfileBtn).toBeEnabled({ timeout: 20000 })
  // Held Enter repeats: the profile starts once, and the Stop its button turned into is not pressed.
  await runProfileBtn.focus()
  for (let press = 0; press < 3; press++) await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  const profileJobId = await profileStarted.promise
  await expect(profilePanel.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled()
  await outputView(page, /^Messages/).click()
  expect(requests.some(r => r.method === 'POST' && r.path.endsWith(`/jobs/${profileJobId}/cancel`))).toBe(false)
  profileGate.resolve()
  await outputView(page, /^Results/).click()
  await expect(profileCard(page, 'order_id')).toBeVisible({ timeout: 20000 })
  await expect(profileCard(page, 'order_id')).toContainText('999')
  await expect(profilePanel).toContainText('Scanned 4.00 KiB · Billed 10.00 MiB')
  await expect(profileCard(page, 'region')).toContainText('APAC')
  expect(requests.some(r => r.method === 'POST' && r.path.endsWith(`/jobs/${profileJobId}/cancel`))).toBe(false)
  console.log('Windowed profile passed: billed push-down profile survived switching to Messages mid-run and rendered cards on return.')

  step = 'time travel'
  // 4. Open Time Travel from a BigQuery table node and assert FOR SYSTEM_TIME AS OF appears in the new query tab.
  await expandExplorerPath(page, project, project, 'sales', 'Tables')
  await chooseExplorerMenuItem(page, [project, project, 'sales', 'Tables', 'orders'], 'Query at Point in Time…')
  const ttDialog = page.getByRole('dialog', { name: 'BigQuery Time Travel', exact: true })
  await expect(ttDialog).toBeVisible({ timeout: 15000 })
  await ttDialog.getByRole('button', { name: 'Open SQL in New Tab', exact: true }).click()
  await expect(ttDialog).toHaveCount(0)
  const queryText = async () => (await editorText(page)).replaceAll(String.fromCharCode(0xa0), ' ')
  await expect.poll(queryText, { timeout: 15000 }).toContain('FOR SYSTEM_TIME AS OF TIMESTAMP')
  await expect.poll(queryText, { timeout: 15000 }).toContain('`varia-emulator`.`sales`.`orders`')
  console.log('Time Travel passed: table context menu opened new tab with FOR SYSTEM_TIME AS OF query.')

  if (failures.length) throw new Error('Page errors: ' + failures.join(' | '))
  console.log('BigQuery Job History suite passed.')
} catch (error) {
  console.error(`BigQuery Job History suite failed at "${step}":`, error)
  await page.screenshot({ path: 'artifacts/bigquery-jobs-failure.png' }).catch(() => {})
  process.exitCode = 1
} finally {
  clearTimeout(watchdog)
  await app.close().catch(() => app.process()?.kill())
  server.close()
  await rm(profile, { recursive: true, force: true }).catch(() => {})
}
