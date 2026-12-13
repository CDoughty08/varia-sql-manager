import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { exportDefaults, formatFromPath, jobSentences, ResultsJobHost, type JobHostDeps, type JobsBackend } from '../src/main/results-jobs'
import { BackendError, sentences } from '../src/main/backend/errors'
import { resultsSaveRequestSchema } from '../src/main/validation'
import type { ResultsCopyParams, ResultsExportParams, ResultsJobProgress, ResultsJobResult } from '../src/shared/contracts'
import type { ResultView } from '../src/renderer/src/results/ResultClient'
import { descriptor, summaryOf } from './fixtures/results'
import { workbenchFixture } from './fixtures/workbench'

const jobId = () => crypto.randomUUID()
const saveRequest = (patch: object = {}) => ({ jobId: jobId(), generation: 1, resultId: 7, suggestedName: 'Query1-Result1', ...patch })
const done: ResultsJobResult = { rows: 12, bytes: 2048, truncatedCells: 0, partial: false, capped: 0 }

const failure = async (promise: Promise<unknown>): Promise<BackendError> => {
  try { await promise } catch (error) { if (error instanceof BackendError) return error; throw error }
  throw new Error('The job succeeded.')
}

function stub() {
  const calls: { method: 'copy' | 'export'; params: ResultsCopyParams | ResultsExportParams; resolve(value: ResultsJobResult): void; reject(error: BackendError): void }[] = []
  let nextId = 1
  const backend: JobsBackend = {
    readyGeneration: () => 1,
    copy: (_generation, params, o) => new Promise((resolve, reject) => { o.onSent(nextId++); calls.push({ method: 'copy', params, resolve, reject }) }),
    export: (_generation, params, o) => new Promise((resolve, reject) => { o.onSent(nextId++); calls.push({ method: 'export', params, resolve, reject }) }),
    credit: () => {},
    cancel: () => {}
  }
  return { backend, calls }
}

function host(patch: Partial<JobHostDeps> = {}) {
  const fake = stub()
  const progress: ResultsJobProgress[] = []
  const dialog = vi.fn<JobHostDeps['showSaveDialog']>(async () => ({ canceled: false, filePath: '/home/me/Documents/out.xlsx' }))
  const deps: JobHostDeps = {
    backend: fake.backend,
    owns: () => true,
    writeClipboard: () => {},
    showSaveDialog: dialog,
    documentsDir: () => '/home/me/Documents',
    progress: value => { progress.push(value) },
    platform: 'linux',
    exportHeaders: async () => true,
    writeFile: vi.fn(async () => {}),
    ...patch
  }
  return { jobs: new ResultsJobHost(deps), ...fake, progress, dialog: deps.showSaveDialog, writeFile: deps.writeFile }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

describe('XLSX export validation (resultsSaveRequestSchema)', () => {
  it('accepts valid single-sheet and multi-sheet xlsx requests up to 64 distinct positive uints', () => {
    const sixtyFour = Array.from({ length: 64 }, (_, i) => i + 1)
    expect(resultsSaveRequestSchema.safeParse(saveRequest({ format: 'xlsx' })).success).toBe(true)
    expect(resultsSaveRequestSchema.safeParse(saveRequest({
      resultId: 1,
      resultIds: sixtyFour,
      sheetNames: sixtyFour.map(n => `Result ${n}`),
      viewIds: sixtyFour.map(n => (n % 2 === 0 ? n * 10 : null)),
      sheetTransposed: sixtyFour.map(n => n === 1),
      sheetHeaderColumns: sixtyFour.map(n => (n === 1 ? 0 : null)),
      format: 'xlsx'
    })).success).toBe(true)
    expect(resultsSaveRequestSchema.safeParse(saveRequest({ windowed: true })).success).toBe(true)
    expect(resultsSaveRequestSchema.safeParse(saveRequest({ windowed: true, format: 'csv' })).success).toBe(true)
  })

  it('rejects empty, >64, duplicate, mismatched, or invalid multi-sheet requests', () => {
    const sixtyFive = Array.from({ length: 65 }, (_, i) => i + 1)
    const invalid = [
      saveRequest({ resultId: 1, resultIds: [], format: 'xlsx' }),
      saveRequest({ resultId: 1, resultIds: sixtyFive, format: 'xlsx' }),
      saveRequest({ resultId: 1, resultIds: [1, 2, 1], format: 'xlsx' }),
      saveRequest({ resultId: 1, resultIds: [2, 1], format: 'xlsx' }),
      saveRequest({ resultId: 1, resultIds: [1, 0], format: 'xlsx' }),
      saveRequest({ resultId: 1, resultIds: [1, 2], format: 'csv' }),
      saveRequest({ resultId: 1, resultIds: [1, 2], format: 'xlsx', viewId: 3 }),
      saveRequest({ resultId: 1, resultIds: [1, 2], format: 'xlsx', transposed: true }),
      saveRequest({ resultId: 1, resultIds: [1, 2], format: 'xlsx', sheetNames: ['OnlyOne'] }),
      saveRequest({ resultId: 1, resultIds: [1, 2], format: 'xlsx', sheetNames: ['A', 'x'.repeat(129)] }),
      saveRequest({ resultId: 1, resultIds: [1, 2], format: 'xlsx', sheetNames: ['A', 'bad\0name'] }),
      saveRequest({ resultId: 1, resultIds: [1, 2], format: 'xlsx', viewIds: [5] }),
      saveRequest({ resultId: 1, resultIds: [1, 2], format: 'xlsx', viewIds: [0, null] }),
      saveRequest({ resultId: 1, resultIds: [1], format: 'xlsx', viewId: 5, viewIds: [5] }),
      saveRequest({ resultId: 1, format: 'csv', viewIds: [5] }),
      saveRequest({ resultId: 1, viewIds: [5] }),
      saveRequest({ resultId: 1, sheetTransposed: [true] }),
      saveRequest({ resultId: 1, resultIds: [1, 2], format: 'xlsx', sheetTransposed: [true] }),
      saveRequest({ resultId: 1, resultIds: [1, 2], format: 'xlsx', sheetHeaderColumns: [0, null] }),
      saveRequest({ resultId: 1, resultIds: [1, 2], format: 'xlsx', sheetTransposed: [false, true], sheetHeaderColumns: [0, null] }),
      saveRequest({ resultId: 1, windowed: true, format: 'xlsx' }),
      saveRequest({ resultId: 1, windowed: true, resultIds: [1] }),
      saveRequest({ resultId: 1, windowed: true, sheetNames: ['Sheet1'] })
    ]
    for (const candidate of invalid) {
      expect(resultsSaveRequestSchema.safeParse(candidate).success, JSON.stringify(candidate)).toBe(false)
    }
  })
})

describe('ResultsJobHost XLSX & LocalSaveFormat separation', () => {
  it('offers Excel Workbook (*.xlsx) for backend saves and detects .xlsx from path', async () => {
    expect(formatFromPath('/a/b.xlsx')).toBe('xlsx')
    expect(formatFromPath('/a/b.XLSX')).toBe('xlsx')
    expect(formatFromPath('/a/b.ods')).toBeUndefined()
    const { jobs, calls, dialog } = host()
    const saving = jobs.save(saveRequest({ format: 'xlsx' }))
    await settle()
    expect(dialog).toHaveBeenCalledWith({
      title: 'Save Grid Results',
      defaultPath: join('/home/me/Documents', 'Query1-Result1.xlsx'),
      filters: [
        { name: 'Excel Workbook', extensions: ['xlsx'] },
        { name: 'CSV (Comma delimited)', extensions: ['csv'] },
        { name: 'Text (Tab delimited)', extensions: ['txt', 'tsv'] },
        { name: 'JSON', extensions: ['json'] },
        { name: 'All Files', extensions: ['*'] }
      ],
      properties: ['showOverwriteConfirmation', 'createDirectory']
    })
    expect(calls[0].params).toMatchObject({ resultId: 7, format: 'xlsx', nullText: exportDefaults.nullText.xlsx })
    calls[0].resolve(done)
    expect(await saving).toMatchObject({ fileName: 'out.xlsx', format: 'xlsx' })
  })

  it('keeps saveLocal strictly CSV/TSV/JSON and falls back to csv after an xlsx backend save', async () => {
    const paths = ['/home/me/Documents/report.xlsx', '/home/me/Documents/local.xlsx']
    const dialog = vi.fn<JobHostDeps['showSaveDialog']>(async () => ({ canceled: false, filePath: paths.shift() }))
    const { jobs, calls } = host({ showSaveDialog: dialog })

    // First save a backend result as .xlsx so lastFormat becomes 'xlsx'.
    const backendSave = jobs.save(saveRequest({ format: 'xlsx' }))
    await settle()
    calls[0].resolve(done)
    await backendSave

    // Next save a local table (Peek/Properties): must fall back to csv and never offer .xlsx.
    const localResult = await jobs.saveLocal({
      suggestedName: 'PeekTable',
      columns: [{ name: 'Id', kind: 'number' }, { name: 'Name' }],
      rows: [['1', 'Alpha']]
    })
    expect(dialog.mock.calls[1][0]).toEqual({
      title: 'Save Grid Results',
      defaultPath: join('/home/me/Documents', 'PeekTable.csv'),
      filters: [
        { name: 'CSV (Comma delimited)', extensions: ['csv'] },
        { name: 'Text (Tab delimited)', extensions: ['txt', 'tsv'] },
        { name: 'JSON', extensions: ['json'] },
        { name: 'All Files', extensions: ['*'] }
      ],
      properties: ['showOverwriteConfirmation', 'createDirectory']
    })
    // Even if the user manually typed .xlsx in local save, it falls back cleanly to 'csv'.
    expect(localResult).toEqual({ fileName: 'local.xlsx', format: 'csv', rows: 1 })
  })

  it('drops .xlsx from Save Results As for windowed BigQuery results and falls back to csv after an Excel export', async () => {
    const paths = ['/home/me/Documents/all.xlsx', '/home/me/Documents/windowed.xlsx']
    const dialog = vi.fn<JobHostDeps['showSaveDialog']>(async () => ({ canceled: false, filePath: paths.shift() }))
    const { jobs, calls } = host({ showSaveDialog: dialog })

    // First run Export All as .xlsx so lastFormat becomes 'xlsx'.
    const first = jobs.save(saveRequest({ resultId: 1, resultIds: [1, 2], sheetNames: ['A', 'B'], format: 'xlsx' }))
    await settle()
    calls[0].resolve({ ...done, sheets: 2 })
    await first

    // Next save a windowed BigQuery result: dialog must exclude .xlsx and default to .csv.
    const second = jobs.save(saveRequest({ resultId: 9, suggestedName: 'BQ-Result1', windowed: true }))
    await settle()
    expect(dialog.mock.calls[1][0]).toEqual({
      title: 'Save Grid Results',
      defaultPath: join('/home/me/Documents', 'BQ-Result1.csv'),
      filters: [
        { name: 'CSV (Comma delimited)', extensions: ['csv'] },
        { name: 'Text (Tab delimited)', extensions: ['txt', 'tsv'] },
        { name: 'JSON', extensions: ['json'] },
        { name: 'All Files', extensions: ['*'] }
      ],
      properties: ['showOverwriteConfirmation', 'createDirectory']
    })
    // Even if the user typed .xlsx manually, windowed saves fall back to 'csv' instead of hitting RemoteRefused.
    expect(calls[1].params).toMatchObject({ resultId: 9, format: 'csv', nullText: exportDefaults.nullText.csv })
    calls[1].resolve(done)
    expect(await second).toMatchObject({ fileName: 'windowed.xlsx', format: 'csv' })
  })

  it('checks owns() for EVERY ID in resultIds both before and after chooseFile', async () => {
    // Pre-dialog check: 3rd ID not owned -> dialog never opens, export never called.
    const ownedPre = new Set([1, 2])
    const dialogPre = vi.fn<JobHostDeps['showSaveDialog']>(async () => ({ canceled: false, filePath: '/x/all.xlsx' }))
    const pre = host({ owns: (_gen, id) => ownedPre.has(id), showSaveDialog: dialogPre })
    expect(await failure(pre.jobs.save(saveRequest({
      resultId: 1,
      resultIds: [1, 2, 3],
      sheetNames: ['One', 'Two', 'Three'],
      format: 'xlsx'
    })))).toMatchObject({ code: 'RESULT_UNAVAILABLE', message: sentences.resultUnavailable })
    expect(dialogPre).not.toHaveBeenCalled()
    expect(pre.calls).toEqual([])

    // Post-dialog check: 2nd ID closed while dialog was open -> export never called.
    const ownedPost = new Set([1, 2, 3])
    const post = host({
      owns: (_gen, id) => ownedPost.has(id),
      showSaveDialog: async () => { ownedPost.delete(2); return { canceled: false, filePath: '/x/all.xlsx' } }
    })
    expect(await failure(post.jobs.save(saveRequest({
      resultId: 1,
      resultIds: [1, 2, 3],
      sheetNames: ['One', 'Two', 'Three'],
      format: 'xlsx'
    })))).toMatchObject({ code: 'RESULT_UNAVAILABLE', message: jobSentences.closedBeforeSave })
    expect(post.calls).toEqual([])

    // Happy path: multi-sheet export restricts dialog to Excel Workbook and forwards resultIds, sheetNames, viewIds, and per-sheet transposed flags.
    const ownedOk = new Set([10, 20])
    const ok = host({
      owns: (_gen, id) => ownedOk.has(id),
      showSaveDialog: vi.fn<JobHostDeps['showSaveDialog']>(async () => ({ canceled: false, filePath: '/x/workbook.xlsx' }))
    })
    const saving = ok.jobs.save(saveRequest({
      resultId: 10,
      resultIds: [10, 20],
      sheetNames: ['Orders', 'Items'],
      viewIds: [77, null],
      sheetTransposed: [false, true],
      sheetHeaderColumns: [null, 1],
      format: 'xlsx',
      suggestedName: 'Report'
    }))
    await settle()
    expect(ok.dialog).toHaveBeenCalledWith({
      title: 'Export All Results to Excel',
      defaultPath: join('/home/me/Documents', 'Report.xlsx'),
      filters: [{ name: 'Excel Workbook', extensions: ['xlsx'] }, { name: 'All Files', extensions: ['*'] }],
      properties: ['showOverwriteConfirmation', 'createDirectory']
    })
    expect(ok.calls[0].params).toMatchObject({
      resultId: 10,
      resultIds: [10, 20],
      sheetNames: ['Orders', 'Items'],
      viewIds: [77, null],
      sheetTransposed: [false, true],
      sheetHeaderColumns: [null, 1],
      format: 'xlsx',
      path: '/x/workbook.xlsx'
    })
    ok.calls[0].resolve({ ...done, sheets: 2 })
    expect(await saving).toMatchObject({ fileName: 'workbook.xlsx', format: 'xlsx', sheets: 2 })
  })
})

describe('Renderer output.exportAllExcel command and ResultsService.saveAllAsExcel', () => {
  const cleanups: (() => void)[] = []
  afterEach(() => { cleanups.splice(0).forEach(fn => fn()) })

  it('enables for 1+ in-memory results, sends #Name / Result N sheet names, and disables with clear reason for windowed BigQuery results', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tab = f.documents.create('Quarterly.sql', 'SELECT 1; SELECT 2;', 'master')

    // No results yet -> disabled.
    expect(f.commands.isEnabled('output.exportAllExcel', { tabId: tab.id })).toBe(false)
    expect(f.results.canExportAllExcel(tab.id)).toEqual({ ok: false, reason: 'Execute a query that returns results first.' })

    // Windowed BigQuery result only -> disabled with clear explanation.
    const windowedOnly = descriptor(10, { index: 0, residence: 'remote', rowsTotal: 500_000, rowsAvailable: 500_000, rowsStored: 0 })
    f.results.begin(tab.id, 'q-bq')
    f.resultClient.emit('q-bq', { type: 'resultSet.opened', descriptor: windowedOnly })
    await f.results.finish(tab.id, 'q-bq', { summary: summaryOf([windowedOnly]) })
    expect(f.commands.isEnabled('output.exportAllExcel', { tabId: tab.id })).toBe(false)
    expect(f.results.canExportAllExcel(tab.id)).toMatchObject({ ok: false, reason: expect.stringContaining('windowed BigQuery') })

    // Mix of two in-memory results (#Name + unnamed) and one windowed BigQuery result -> enabled for the 2 in-memory sets.
    const mem1 = descriptor(11, { index: 0, name: 'Open orders', rowsRead: 4, rowsStored: 4, rowsAvailable: 4 })
    const mem2 = descriptor(12, { index: 1, rowsRead: 6, rowsStored: 6, rowsAvailable: 6 })
    const win3 = descriptor(13, { index: 2, residence: 'remote', rowsTotal: 1_000_000, rowsAvailable: 1_000_000, rowsStored: 0 })
    f.results.begin(tab.id, 'q-mix')
    for (const d of [mem1, mem2, win3]) f.resultClient.emit('q-mix', { type: 'resultSet.opened', descriptor: d })
    await f.results.finish(tab.id, 'q-mix', { summary: summaryOf([mem1, mem2, win3]) })

    expect(f.commands.isEnabled('output.exportAllExcel', { tabId: tab.id })).toBe(true)
    expect(f.results.canExportAllExcel(tab.id)).toEqual({ ok: true, count: 2, windowed: 1 })

    const savedEvents: string[] = []
    f.events.subscribe(event => { if (event.type === 'results.saved') savedEvents.push(event.text) })
    f.api.saveResults.mockResolvedValueOnce({
      ok: true,
      value: { rows: 10, bytes: 4096, truncatedCells: 0, partial: false, capped: 0, sheets: 2, xlsxRowsTruncated: 5, fileName: 'Quarterly.xlsx', format: 'xlsx' }
    })

    await f.commands.execute('output.exportAllExcel', { tabId: tab.id }, 'palette')
    expect(f.api.saveResults).toHaveBeenCalledWith(expect.objectContaining({
      generation: 1,
      resultId: 11,
      resultIds: [11, 12],
      sheetNames: ['Open orders', 'Result 2'],
      format: 'xlsx',
      suggestedName: 'Quarterly'
    }))
    expect(savedEvents).toEqual([
      "Saved 2 sheets (10 rows) to Quarterly.xlsx. Truncated 5 rows past Excel's 1,048,576-row limit. Skipped 1 windowed BigQuery result."
    ])
  })

  it('honours per-sheet views and transposed state in saveAllAsExcel, refuses while a sort is running, and flags windowed saves', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tab = f.documents.create('Views.sql', 'SELECT 1; SELECT 2;', 'master')

    // Windowed BigQuery saveAs sends windowed: true so main excludes .xlsx.
    const win = descriptor(20, { index: 0, residence: 'remote', rowsTotal: 500_000, rowsAvailable: 500_000, rowsStored: 0 })
    f.results.begin(tab.id, 'q-win')
    f.resultClient.emit('q-win', { type: 'resultSet.opened', descriptor: win })
    await f.results.finish(tab.id, 'q-win', { summary: summaryOf([win]) })
    f.api.saveResults.mockResolvedValueOnce({ ok: true, value: { rows: 500_000, bytes: 1024, truncatedCells: 0, partial: false, capped: 0, fileName: 'Views-Result1.csv', format: 'csv' } })
    const winKey = f.results.getSnapshot()[tab.id].sets[0].key
    expect(await f.results.saveAs(tab.id, winKey, 'Views')).toBeUndefined()
    expect(f.api.saveResults).toHaveBeenLastCalledWith(expect.objectContaining({ resultId: 20, windowed: true }))

    // Two in-memory results: result 1 sorted (viewId 42), result 2 transposed with headerColumn 0.
    const m1 = descriptor(21, { index: 0, rowsRead: 100, rowsStored: 100, rowsAvailable: 100 })
    const m2 = descriptor(22, { index: 1, rowsRead: 5, rowsStored: 5, rowsAvailable: 5 })
    f.results.begin(tab.id, 'q-views')
    for (const d of [m1, m2]) f.resultClient.emit('q-views', { type: 'resultSet.opened', descriptor: d })
    await f.results.finish(tab.id, 'q-views', { summary: summaryOf([m1, m2]) })
    const [s1, s2] = f.results.getSnapshot()[tab.id].sets
    const h1 = f.resultClient.handle(21)!

    // While sort is running on result 1, saveAllAsExcel refuses cleanly without calling saveResults.
    let resolveSort!: (view: ResultView) => void
    h1.sort.mockReturnValueOnce(new Promise<ResultView>(resolve => { resolveSort = resolve }))
    f.results.sortBy(tab.id, s1.key, 0, 'descending')
    const refused = await f.results.saveAllAsExcel(tab.id, 'Views')
    expect(refused).toBe('Save the results after they are sorted.')
    expect(f.api.saveResults).toHaveBeenCalledTimes(1)

    // Complete sort (filtered down to 10 rows) and transpose result 2 with column 0 as headers.
    const sortedView: ResultView = {
      ...h1, base: h1, viewId: 42, keys: [{ column: 0, descending: true, mode: 'value' }], filters: [],
      rows: 10, baseRows: 100, complete: true, approximate: false, close: vi.fn(async () => {})
    }
    resolveSort(sortedView)
    await vi.waitFor(() => expect(f.results.sortOf(tab.id, s1.key)?.view).toBe(sortedView))
    f.results.viewShown(tab.id, s1.key, sortedView)
    expect(f.results.setOrientation(tab.id, s2.key, { transposed: true, headerColumn: 0 })).toBe(true)

    f.api.saveResults.mockResolvedValueOnce({
      ok: true,
      value: { rows: 15, bytes: 2048, truncatedCells: 0, partial: false, capped: 0, sheets: 2, fileName: 'Views.xlsx', format: 'xlsx' }
    })
    expect(await f.results.saveAllAsExcel(tab.id, 'Views')).toBeUndefined()
    expect(f.api.saveResults).toHaveBeenLastCalledWith(expect.objectContaining({
      resultId: 21,
      resultIds: [21, 22],
      viewIds: [42, null],
      sheetTransposed: [false, true],
      sheetHeaderColumns: [null, 0],
      format: 'xlsx'
    }))
  })

  it('refuses Export All Results to Excel while the query run is still running even after a first result set completes, then exports all sets once finished', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tab = f.documents.create('MultiBatch.sql', "SELECT 1;\nGO\nWAITFOR DELAY '00:00:10'; SELECT 2;", 'master')

    // Batch 1 finishes its result set while batch 2 is still running.
    const batch1 = descriptor(31, { index: 0, batchNumber: 1, rowsRead: 1, rowsStored: 1, rowsAvailable: 1, state: 'complete' })
    const batch2 = descriptor(32, { index: 1, batchNumber: 2, rowsRead: 1, rowsStored: 1, rowsAvailable: 1, state: 'complete' })
    f.results.begin(tab.id, 'q-batches')
    f.resultClient.emit('q-batches', { type: 'resultSet.opened', descriptor: batch1 })
    f.resultClient.emit('q-batches', { type: 'resultSet.closed', descriptor: batch1 })

    expect(f.results.getSnapshot()[tab.id].status).toBe('running')
    expect(f.resultClient.handle(31)!.getSnapshot().state).toBe('complete')
    expect(f.commands.isEnabled('output.exportAllExcel', { tabId: tab.id })).toBe(false)
    expect(f.results.canExportAllExcel(tab.id)).toEqual({
      ok: false,
      reason: 'Wait for the query to finish before exporting all results to Excel.'
    })
    expect(await f.commands.execute('output.exportAllExcel', { tabId: tab.id }, 'palette')).toBe(false)
    expect(await f.results.saveAllAsExcel(tab.id, 'MultiBatch')).toBe(
      'Wait for the query to finish before exporting all results to Excel.'
    )
    expect(f.api.saveResults).not.toHaveBeenCalled()

    // Batch 2 arrives and the run completes -> both result set IDs are exported together.
    f.resultClient.emit('q-batches', { type: 'resultSet.opened', descriptor: batch2 })
    f.resultClient.emit('q-batches', { type: 'resultSet.closed', descriptor: batch2 })
    await f.results.finish(tab.id, 'q-batches', { summary: summaryOf([batch1, batch2], { completedBatches: 2, totalBatches: 2 }) })

    expect(f.commands.isEnabled('output.exportAllExcel', { tabId: tab.id })).toBe(true)
    expect(f.results.canExportAllExcel(tab.id)).toEqual({ ok: true, count: 2, windowed: 0 })
    f.api.saveResults.mockResolvedValueOnce({
      ok: true,
      value: { rows: 2, bytes: 512, truncatedCells: 0, partial: false, capped: 0, sheets: 2, fileName: 'MultiBatch.xlsx', format: 'xlsx' }
    })
    expect(await f.results.saveAllAsExcel(tab.id, 'MultiBatch')).toBeUndefined()
    expect(f.api.saveResults).toHaveBeenCalledTimes(1)
    expect(f.api.saveResults).toHaveBeenLastCalledWith(expect.objectContaining({
      generation: 1,
      resultId: 31,
      resultIds: [31, 32],
      sheetNames: ['Result 1', 'Result 2'],
      format: 'xlsx',
      suggestedName: 'MultiBatch'
    }))
  })

  it('defers releasing a replaced sheet 2 handle until an in-flight saveAllAsExcel settles', async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const tab = f.documents.create('PivotHold.sql', 'SELECT 1;', 'master')

    const table = descriptor(41, { index: 0, rowsRead: 4, rowsStored: 4, rowsAvailable: 4 })
    f.results.begin(tab.id, 'q-hold')
    f.resultClient.emit('q-hold', { type: 'resultSet.opened', descriptor: table })
    await f.results.finish(tab.id, 'q-hold', { summary: summaryOf([table]) })

    const pivot1 = descriptor(42, { index: 0, kind: 'pivot', rowsRead: 2, rowsStored: 2, rowsAvailable: 2 })
    const pivot2 = descriptor(43, { index: 0, kind: 'pivot', rowsRead: 3, rowsStored: 3, rowsAvailable: 3 })
    const pivotKey = f.results.addSet(tab.id, pivot1, 'Pivot of Result 1', ['1:41'])
    expect(pivotKey).toBeDefined()
    const pivot1Handle = f.resultClient.handle(42)!

    // Hold saveAllAsExcel in flight (e.g. while the Save File dialog is open) over [table(41), pivot1(42)].
    let resolveSave!: (value: { ok: true; value: { rows: number; bytes: number; truncatedCells: number; partial: false; capped: number; sheets: number; fileName: string; format: 'xlsx' } }) => void
    f.api.saveResults.mockReturnValueOnce(new Promise(resolve => { resolveSave = resolve }))
    const saving = f.results.saveAllAsExcel(tab.id, 'PivotHold')
    expect(f.api.saveResults).toHaveBeenCalledWith(expect.objectContaining({ resultId: 41, resultIds: [41, 42], format: 'xlsx' }))

    // Replacing sheet 2 (Pivot rebuild) must defer releasing pivot1(42) until saveAllAsExcel settles.
    expect(f.results.addSet(tab.id, pivot2, 'Pivot of Result 1', ['1:41'])).toBe(pivotKey)
    expect(f.resultClient.released()).not.toContain(42)
    expect(pivot1Handle.dispose).not.toHaveBeenCalled()

    resolveSave({ ok: true, value: { rows: 6, bytes: 1024, truncatedCells: 0, partial: false, capped: 0, sheets: 2, fileName: 'PivotHold.xlsx', format: 'xlsx' } })
    expect(await saving).toBeUndefined()
    await vi.waitFor(() => expect(f.resultClient.released()).toContain(42))
    expect(pivot1Handle.dispose).toHaveBeenCalledTimes(1)
  })
})
