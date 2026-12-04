import { describe, expect, it } from 'vitest'
import { datasetOverride, sessionChipModel, sessionCommandArgs } from '../src/renderer/src/BigQuerySessionChip'
import { CommandService } from '../src/renderer/src/core/commands'
import { contextRecord } from '../src/shared/commands/context-keys'
import type { BigQuerySessionInfo } from '../src/shared/contracts'
import { bigQuerySessionInfoSchema } from '../src/shared/bigquery/session'

const none: BigQuerySessionInfo = { tempTables: [], tempTableCount: 0, transaction: 'none' }

describe('BigQuery session chip and Dataset override (docs/bigquery.md, Session defaults)', () => {
  it('overrides the Dataset box only while the session sets another project or a dataset', () => {
    expect(datasetOverride(undefined, 'billing', 'sales')).toBeUndefined()
    expect(datasetOverride(none, 'billing', 'sales')).toBeUndefined()
    // SET to the billing project itself changes nothing the box says.
    expect(datasetOverride({ ...none, defaultProject: 'billing', defaultProjectSet: true }, 'billing', 'sales')).toBeUndefined()
    // Another project: Varia sends no default dataset, so none applies.
    const project = datasetOverride({ ...none, defaultProject: 'acme-analytics', defaultProjectSet: true }, 'billing', 'sales')!
    expect(project).toMatchObject({ project: 'acme-analytics', text: 'acme-analytics.<no default dataset>' })
    expect(project.dataset).toBeUndefined()
    expect(project.title).toContain('Jobs still bill to billing.')
    // The session's dataset wins over the box, in either project.
    expect(datasetOverride({ ...none, defaultDataset: 'web' }, 'billing', 'sales')).toMatchObject({ dataset: 'web', text: 'web' })
    expect(datasetOverride({ ...none, defaultProject: 'acme-analytics', defaultProjectSet: true, defaultDataset: 'web' }, 'billing', 'sales')).toMatchObject({ text: 'acme-analytics.web' })
    // Set to a value Varia could not read back: still an override, named as such.
    expect(datasetOverride({ ...none, defaultProjectSet: true }, 'billing', 'sales')).toMatchObject({ unread: true, text: 'session project.<no default dataset>' })
  })
  it('counts what a fresh run would not have, and says Fresh each run in that mode', () => {
    expect(sessionChipModel(undefined, false, 'billing')).toMatchObject({ label: 'Session', count: 0, changed: false })
    expect(sessionChipModel({ defaultProject: 'other', defaultProjectSet: true, defaultDataset: 'web', tempTables: ['a'], tempTableCount: 300, transaction: 'open' }, false, 'billing')).toMatchObject({ count: 303, changed: true })
    expect(sessionChipModel({ ...none, defaultProject: 'billing', defaultProjectSet: true }, false, 'billing').count).toBe(0)
    expect(sessionChipModel({ ...none, transaction: 'unknown' }, false, 'billing').count).toBe(1)
    expect(sessionChipModel({ ...none, tempTableCount: 2 }, true, 'billing')).toMatchObject({ label: 'Fresh each run', count: 0 })
  })
  it('accepts the backend\'s session info strictly, with Unicode temp table names and at most 64 named', () => {
    expect(bigQuerySessionInfoSchema.parse({ defaultProject: 'acme-analytics', defaultProjectSet: true, defaultDataset: 'sales', tempTables: ['café_rows'], tempTableCount: 1, transaction: 'open' })).toBeTruthy()
    expect(bigQuerySessionInfoSchema.safeParse({ ...none, extra: 1 }).success).toBe(false)
    expect(bigQuerySessionInfoSchema.safeParse({ ...none, defaultProject: 'Bad Project' }).success).toBe(false)
    expect(bigQuerySessionInfoSchema.safeParse({ ...none, defaultProjectSet: false }).success).toBe(false)
    expect(bigQuerySessionInfoSchema.safeParse({ ...none, tempTables: ['a-b'] }).success).toBe(false)
    expect(bigQuerySessionInfoSchema.safeParse({ ...none, tempTables: Array.from({ length: 65 }, (_, i) => `t${i}`), tempTableCount: 65 }).success).toBe(false)
    expect(bigQuerySessionInfoSchema.safeParse({ ...none, transaction: 'maybe' }).success).toBe(false)
  })
})

describe('BigQuery session IPC', () => {
  it('takes Fresh each run (noSession) only from BigQuery queries, and Reset only with a session id', async () => {
    const { validateRequest, validateResult } = await import('../src/main/validation')
    const { optionsAllow, methodPolicies } = await import('../src/shared/ipc/methods')
    const base = { connectionId: crypto.randomUUID(), sessionId: crypto.randomUUID(), queryId: crypto.randomUUID(), sql: 'SELECT 1', maxRows: 0, timeoutSeconds: 0 }
    expect(validateRequest('query.execute', { ...base, noSession: true })).toMatchObject({ noSession: true })
    expect(() => validateRequest('query.execute', { ...base, noSession: false })).toThrow('Invalid request')
    expect(optionsAllow('query.execute', 'bigquery', { ...base, noSession: true })).toBe(true)
    expect(optionsAllow('query.execute', 'sqlserver', { ...base, noSession: true })).toBe(false)
    expect(validateRequest('bigquery.resetSessionDefaults', { connectionId: base.connectionId, sessionId: base.sessionId })).toBeTruthy()
    expect(() => validateRequest('bigquery.resetSessionDefaults', { connectionId: base.connectionId, sessionId: 'tab' })).toThrow('Invalid request')
    expect(validateResult('bigquery.resetSessionDefaults', none)).toEqual(none)
    expect(methodPolicies['bigquery.resetSessionDefaults'].providers).toEqual(['bigquery'])
  })
})

describe('BigQuery session commands from a bar that is not the active tab', () => {
  it("checks Reset against the bar's own tab: allowed while the active tab is SQL Server, refused while its own query runs", () => {
    // The active document is a running SQL Server query; the bar's own BigQuery tab is idle and connected.
    const commands = new CommandService({ state: () => contextRecord('win32', { activeDocumentIsQuery: true, activeDocumentProvider: 'sqlserver', activeDocumentConnected: true, queryRunning: true, backendReady: true }) })
    commands.register('query.resetBigQuerySessionDefaults', { run: () => {} })
    expect(commands.isEnabled('query.resetBigQuerySessionDefaults', sessionCommandArgs('tab', true, false))).toBe(true)
    expect(commands.isEnabled('query.resetBigQuerySessionDefaults', sessionCommandArgs('tab', true, true))).toBe(false)
    expect(commands.isEnabled('query.resetBigQuerySessionDefaults', { tabId: 'tab' })).toBe(false)
  })
})
