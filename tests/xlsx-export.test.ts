import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { exportDefaults, formatFromPath, jobSentences, ResultsJobHost, type JobHostDeps, type JobsBackend } from '../src/main/results-jobs'
import { BackendError, sentences } from '../src/main/backend/errors'
import { resultsSaveRequestSchema } from '../src/main/validation'
import type { ResultsCopyParams, ResultsExportParams, ResultsJobProgress, ResultsJobResult } from '../src/shared/contracts'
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
      format: 'xlsx'
    })).success).toBe(true)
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
      saveRequest({ resultId: 1, resultIds: [1, 2], format: 'xlsx', sheetNames: ['A', 'bad\0name'] })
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

    // Happy path: multi-sheet export restricts dialog to Excel Workbook and forwards resultIds + sheetNames.
    const ownedOk = new Set([10, 20])
    const ok = host({
      owns: (_gen, id) => ownedOk.has(id),
      showSaveDialog: vi.fn<JobHostDeps['showSaveDialog']>(async () => ({ canceled: false, filePath: '/x/workbook.xlsx' }))
    })
    const saving = ok.jobs.save(saveRequest({
      resultId: 10,
      resultIds: [10, 20],
      sheetNames: ['Orders', 'Items'],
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
})
