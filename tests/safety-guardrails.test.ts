import { describe, expect, it, vi } from 'vitest'
import {
  bigQueryConnectionOptionsSchema,
  connectionKey,
  connectionOptionsSchema,
  credentialBinding
} from '../src/shared/connections'
import { bigQueryTargetOptions, changedConnectionDetails, connectionTargetOptions } from '../src/shared/connection-targets'
import { savedConnection } from '../src/shared/connections'
import { methodPolicies } from '../src/shared/ipc/methods'
import {
  defaultEnvironmentSafetyPolicy,
  filterFlaggedStatements,
  requiresTypedConfirmationTarget,
  resolveSafetyPolicy,
  type ClassifiedStatement,
  type SafetyPolicySettings
} from '../src/shared/safety/guardrails'
import { defaultSettings } from '../src/shared/settings/catalog'
import { validateRequest, validateResult } from '../src/main/validation'
import { EventBus } from '../src/renderer/src/core/events'
import { DocumentService } from '../src/renderer/src/services/documents'
import { QueryService } from '../src/renderer/src/services/queries'
import { SafetyGuardService, safetyReadOnlyMarkerOwner } from '../src/renderer/src/services/safety-guard'
import { SafetyPromptService } from '../src/renderer/src/services/safety-prompts'
import { executeMultiTab } from '../src/renderer/src/services/multi-execute'
import { applySavedDetails } from '../src/renderer/src/services/saved-connection-details'
import { bigQueryFormShape } from '../src/renderer/src/bigquery-connect-form'
import { ConnectionService, detailsOf } from '../src/renderer/src/services/connections'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { ConnectionStore } from '../src/main/connection-store'
import { BigQueryConnectionStore } from '../src/main/bigquery-connection-store'
import { settle } from '../src/main/connection-requests'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const defaultSafetySettings = (): SafetyPolicySettings => ({
  'queryExecution.safety.enabled': defaultSettings['queryExecution.safety.enabled'],
  'queryExecution.safety.productionPrompt': defaultSettings['queryExecution.safety.productionPrompt'],
  'queryExecution.safety.stagingPrompt': defaultSettings['queryExecution.safety.stagingPrompt'],
  'queryExecution.safety.nonProdPrompt': defaultSettings['queryExecution.safety.nonProdPrompt'],
  'queryExecution.safety.customEnvironmentRules': defaultSettings['queryExecution.safety.customEnvironmentRules'],
  'queryExecution.safety.exemptTempObjects': defaultSettings['queryExecution.safety.exemptTempObjects'],
  'queryExecution.safety.confirmDatabaseNameOnProd': defaultSettings['queryExecution.safety.confirmDatabaseNameOnProd'],
  'queryExecution.safety.allowDeclareInReadOnly': defaultSettings['queryExecution.safety.allowDeclareInReadOnly']
})

const makeStatement = (overrides: Partial<ClassifiedStatement>): ClassifiedStatement => ({
  category: 'readOnly',
  kind: 'SELECT',
  startLine: 1,
  startColumn: 1,
  endLine: 1,
  endColumn: 10,
  batchNumber: 1,
  tempOnly: false,
  readOnlyAllowed: true,
  summary: 'SELECT query',
  ...overrides
})

function makeModel(initial = '') {
  let value = initial
  let version = 1
  const listeners = new Set<() => void>()
  return {
    uri: { toString: () => 'varia-sql://query/test' },
    getValue: () => value,
    getValueLength: () => value.length,
    getLineCount: () => value.split('\n').length,
    getLineMaxColumn: (line: number) => (value.split('\n')[line - 1]?.length ?? 0) + 1,
    getVersionId: () => version,
    getAlternativeVersionId: () => version,
    isDisposed: () => false,
    updateOptions: () => {},
    setEOL: () => {},
    pushStackElement: () => {},
    onDidChangeContent: (cb: () => void) => {
      listeners.add(cb)
      return { dispose: () => { listeners.delete(cb) } }
    },
    setValue: (next: string) => {
      value = next
      version++
      for (const cb of [...listeners]) cb()
    },
    dispose: () => { listeners.clear() }
  }
}

describe('Environment-aware safety policies & presets', () => {
  it('applies default presets for Production, Staging, Test, Development, and None', () => {
    const settings = defaultSafetySettings()

    expect(defaultEnvironmentSafetyPolicy('Production')).toEqual({
      dmlScoped: false,
      dmlUnscoped: true,
      destructiveDdl: true,
      dynamicSql: true,
      otherWrite: false,
      unparsed: true
    })
    expect(resolveSafetyPolicy('Production', settings)).toEqual(defaultEnvironmentSafetyPolicy('Production'))

    expect(resolveSafetyPolicy('Staging', settings)).toEqual({
      dmlScoped: false,
      dmlUnscoped: false,
      destructiveDdl: true,
      dynamicSql: false,
      otherWrite: false,
      unparsed: false
    })

    for (const env of ['Test', 'Development', undefined]) {
      expect(resolveSafetyPolicy(env, settings)).toEqual({
        dmlScoped: false,
        dmlUnscoped: false,
        destructiveDdl: false,
        dynamicSql: false,
        otherWrite: false,
        unparsed: false
      })
    }
  })

  it('keeps destructive statements in a GO n batch eligible for Staging and typed Production confirmation', () => {
    const settings = defaultSafetySettings()
    const repeat = makeStatement({ category: 'unparsed', kind: 'GO 2', readOnlyAllowed: false, summary: 'Batch repetition' })
    const truncate = makeStatement({
      category: 'destructiveDdl', kind: 'TRUNCATE TABLE', readOnlyAllowed: false, summary: 'TRUNCATE TABLE dbo.Orders'
    })
    const batch = [repeat, truncate]

    expect(filterFlaggedStatements(batch, resolveSafetyPolicy('Staging', settings), true)).toEqual([truncate])
    const production = filterFlaggedStatements(batch, resolveSafetyPolicy('Production', settings), true)
    expect(production).toEqual(batch)
    expect(requiresTypedConfirmationTarget(production, 'Production', true)).toBe(true)
  })

  it('guards destructive DDL and unscoped DML regardless of the case of custom categories', () => {
    const settings = {
      ...defaultSafetySettings(),
      'queryExecution.safety.customEnvironmentRules': 'Production=destructiveDDL,DMLunscoped'
    }
    const write = makeStatement({ category: 'dmlUnscoped', kind: 'DELETE' })
    const drop = makeStatement({ category: 'destructiveDdl', kind: 'DROP TABLE' })
    const policy = resolveSafetyPolicy('Prod', settings)
    expect(filterFlaggedStatements([write, drop], policy)).toEqual([write, drop])
    expect(policy.dynamicSql).toBe(false)
  })

  it('supports the Production and destructive presets without changing the Staging default', () => {
    const settings = {
      ...defaultSafetySettings(),
      'queryExecution.safety.customEnvironmentRules': 'Production=productionLike; Staging; QA=DESTRUCTIVEONLY; Test=ProductionLike'
    }
    for (const env of ['Production', 'Test']) {
      expect(resolveSafetyPolicy(env, settings)).toEqual(defaultEnvironmentSafetyPolicy('Production'))
    }
    expect(resolveSafetyPolicy('stage', settings)).toEqual(defaultEnvironmentSafetyPolicy('Staging'))
    expect(resolveSafetyPolicy('QA', settings)).toEqual({ ...defaultEnvironmentSafetyPolicy('Staging'), unparsed: true })
  })

  it.each([
    'Production=', 'Production=typo', 'Production=destructiveDdl,typo', 'Production=off,', 'Prod=off; Production=typo', 'Production=typo; Prod=off',
    'Production=dmlUnscoped; Production=destructiveDdl', 'Production=destructiveDdl; Prod=off', 'prod=off; Production=allWrites; PROD=off'
  ])(
    'ignores a malformed saved override (%s) and keeps the normal environment policy', entry => {
      const settings = {
        ...defaultSafetySettings(),
        'queryExecution.safety.customEnvironmentRules': entry + '; QA=allWrites'
      }
      expect(resolveSafetyPolicy('Production', settings)).toEqual(defaultEnvironmentSafetyPolicy('Production'))
      expect(resolveSafetyPolicy('prod', { ...settings, 'queryExecution.safety.productionPrompt': 'allWrites' }).dmlScoped).toBe(true)
      expect(resolveSafetyPolicy('QA', settings).dmlScoped).toBe(true)
    }
  )

  it('supports custom per-environment overrides and respects temp object exemptions', () => {
    const settings: SafetyPolicySettings = {
      ...defaultSafetySettings(),
      'queryExecution.safety.customEnvironmentRules': 'QA=destructiveDdl,dmlUnscoped; Sandbox=off; Production=allWrites'
    }

    expect(resolveSafetyPolicy('QA', settings)).toEqual({
      dmlScoped: false,
      dmlUnscoped: true,
      destructiveDdl: true,
      dynamicSql: false,
      otherWrite: false,
      unparsed: false
    })
    expect(resolveSafetyPolicy('Production', settings).dmlScoped).toBe(true)

    const prodDefault = defaultEnvironmentSafetyPolicy('Production')
    const stmts = [
      makeStatement({ category: 'dmlUnscoped', kind: 'DELETE (no WHERE)', tempOnly: true, readOnlyAllowed: false, summary: 'DELETE FROM #tmp' }),
      makeStatement({ category: 'destructiveDdl', kind: 'DROP TABLE', tempOnly: true, readOnlyAllowed: false, summary: 'DROP TABLE #tmp' }),
      makeStatement({ category: 'dmlUnscoped', kind: 'DELETE (no WHERE)', tempOnly: false, readOnlyAllowed: false, summary: 'DELETE FROM ##globalTmp' }),
      makeStatement({ category: 'destructiveDdl', kind: 'TRUNCATE TABLE', tempOnly: false, readOnlyAllowed: false, summary: 'TRUNCATE TABLE dbo.Orders' })
    ]

    const filtered = filterFlaggedStatements(stmts, prodDefault, true)
    expect(filtered.map(s => s.summary)).toEqual([
      'DELETE FROM ##globalTmp',
      'TRUNCATE TABLE dbo.Orders'
    ])

    expect(requiresTypedConfirmationTarget(filtered, 'Production', false)).toBe(false)
    expect(requiresTypedConfirmationTarget(filtered, 'Production', true)).toBe(true)
    expect(requiresTypedConfirmationTarget(filtered, 'Staging', true)).toBe(false)
  })
})

describe('IPC schemas & connection readOnly preference isolation', () => {
  it('validates language.classifySafety and readOnly execution flags', () => {
    expect(methodPolicies['language.classifySafety']).toMatchObject({
      kind: 'unary',
      lane: 'lookup',
      providers: ['sqlserver', 'bigquery']
    })

    const req = validateRequest('language.classifySafety', {
      sql: 'SELECT 1',
      dialect: 'sqlserver',
      allowDeclareInReadOnly: false
    })
    expect(req).toEqual({ sql: 'SELECT 1', dialect: 'sqlserver', allowDeclareInReadOnly: false })

    const res = validateResult('language.classifySafety', {
      dialect: 'bigquery',
      statements: [makeStatement({ category: 'readOnly', kind: 'SELECT' })],
      hasSyntaxErrors: false,
      readOnlySafe: true
    })
    expect(res).toMatchObject({ dialect: 'bigquery', readOnlySafe: true })

    expect(() => validateRequest('query.execute', {
      connectionId: '11111111-1111-4111-8111-111111111111',
      sessionId: '22222222-2222-4222-8222-222222222222',
      database: 'master',
      sql: 'SELECT 1',
      queryId: '33333333-3333-4333-8333-333333333333',
      maxRows: 100,
      timeoutSeconds: 30,
      readOnly: true,
      allowDeclareInReadOnly: true
    })).not.toThrow()
  })

  it('keeps readOnly out of connectionKey, credentialBinding, and canonical target snapshots', () => {
    const baseSql = {
      server: 'prod.db.internal',
      database: 'AppDb',
      authentication: 'sql' as const,
      username: 'reader',
      trustServerCertificate: false
    }
    const withReadOnlySql = connectionOptionsSchema.parse({ ...baseSql, readOnly: true })
    expect(withReadOnlySql.readOnly).toBe(true)
    expect(connectionKey(baseSql)).toBe(connectionKey(withReadOnlySql))
    expect(credentialBinding(baseSql)).toBe(credentialBinding(withReadOnlySql))
    expect(connectionTargetOptions(withReadOnlySql)).toEqual(connectionTargetOptions(baseSql))

    const baseBq = {
      provider: 'bigquery' as const,
      project: 'prod-analytics',
      authentication: 'gcloud' as const
    }
    const withReadOnlyBq = bigQueryConnectionOptionsSchema.parse({ ...baseBq, readOnly: true })
    expect(withReadOnlyBq.readOnly).toBe(true)
    expect(connectionKey(baseBq)).toBe(connectionKey(withReadOnlyBq))
    expect(credentialBinding(baseBq)).toBe(credentialBinding(withReadOnlyBq))
    expect(bigQueryTargetOptions(withReadOnlyBq)).toEqual(bigQueryTargetOptions(baseBq))
  })
})

describe('Read-Only Lock, SafetyGuardService, and multi-target evaluation', () => {
  it('defaults tabs to readOnlyLock when connection.readOnly is true, blocks writes with Monaco markers, and clears on unlock', async () => {
    const events = new EventBus()
    const models = new Map<string, ReturnType<typeof makeModel>>()
    const markers: { owner: string; count: number }[] = []
    const monaco = {
      MarkerSeverity: { Error: 8 },
      editor: {
        setModelMarkers: (_model: unknown, owner: string, next: readonly unknown[]) => {
          markers.push({ owner, count: next.length })
        }
      }
    } as never

    const connections = new Map([
      ['11111111-1111-4111-8111-111111111111', {
        id: '11111111-1111-4111-8111-111111111111',
        server: 'prod-sql',
        database: 'AppDb',
        serverVersion: '16.0',
        generation: 1,
        environment: 'Production',
        readOnly: true
      }]
    ])

    const docs = new DocumentService(
      (text, uri) => {
        const model = makeModel(text)
        models.set(uri, model)
        return model as never
      },
      { saveSqlFile: vi.fn(), closeQuerySession: vi.fn() } as never,
      events,
      cb => { cb(); return 1 },
      {
        server: id => connections.get(id)?.server,
        provider: () => 'sqlserver',
        readOnly: id => !!connections.get(id)?.readOnly
      }
    )

    const api = {
      execute: vi.fn().mockResolvedValue({ ok: true, value: { status: 'completed', rowsAffected: 0, elapsedMs: 1, resultSets: [], messages: [], messagesTruncated: false, discardedResultSets: 0, completedAt: '' } }),
      cancel: vi.fn(),
      confirmSessions: vi.fn(),
      querySessionState: vi.fn(),
      classifySafety: vi.fn().mockResolvedValue({
        ok: true,
        value: {
          dialect: 'sqlserver',
          statements: [makeStatement({ category: 'dmlUnscoped', kind: 'DELETE (no WHERE)', readOnlyAllowed: false, readOnlyReason: 'DELETE is not allowed in Read-Only mode.' })],
          hasSyntaxErrors: false,
          readOnlySafe: false
        }
      })
    }

    const queries = new QueryService(
      docs,
      api as never,
      id => connections.get(id) as never,
      events,
      { begin: vi.fn(), finish: vi.fn().mockResolvedValue(undefined) } as never,
      undefined,
      undefined,
      () => defaultSettings
    )

    const safetyPrompts = new SafetyPromptService()
    const safetyGuard = new SafetyGuardService({
      api,
      monaco,
      documents: docs,
      connections: { get: id => connections.get(id) as never },
      queries,
      settings: { getSnapshot: () => ({ values: defaultSettings }) },
      safetyPrompts,
      events
    })
    queries.setSafetyGate((tabId, sql, origin, signal, map, guard) => safetyGuard.beforeExecute(tabId, sql, origin, signal, map, guard))

    const tab = docs.newQuery('DELETE FROM dbo.Orders;', 'Test.sql', '11111111-1111-4111-8111-111111111111')
    expect(tab.readOnlyLock).toBe(true)

    await queries.execute(tab.id)
    expect(api.execute).not.toHaveBeenCalled()
    expect(queries.getSnapshot()[tab.id]?.readOnlyBlocked?.statements.length).toBe(1)
    expect(markers.some(m => m.owner === safetyReadOnlyMarkerOwner && m.count === 1)).toBe(true)

    // Unlocking clears readOnlyBlocked and Monaco markers.
    docs.update(tab.id, { readOnlyLock: false })
    expect(docs.get(tab.id)?.readOnlyLock).toBe(false)
    expect(queries.getSnapshot()[tab.id]?.readOnlyBlocked).toBeUndefined()
    expect(markers.at(-1)).toEqual({ owner: safetyReadOnlyMarkerOwner, count: 0 })

    // An initial review cannot substitute for the normal safety check at the point of execution.
    // Staging's ordinary policy does not prompt for unparsed text.
    connections.get(tab.connectionId!)!.environment = 'Staging'
    const warning = vi.fn()
    queries.notify = warning
    let current = true
    const lens = { kind: 'delete' as const, current: () => current, request: { session: 'initial' as const, schema: false } }
    const guarded = () => queries.execute(tab.id, undefined, undefined, { sql: 'DELETE FROM dbo.Orders;', startLine: 1, startColumn: 1, lens })
    for (const response of [{ ok: false, error: 'Classify failed' }, { ok: true, value: {
      dialect: 'sqlserver', statements: [makeStatement({})], hasSyntaxErrors: false, readOnlySafe: true
    } }]) {
      api.classifySafety.mockResolvedValueOnce(response)
      await guarded()
      expect(api.execute).not.toHaveBeenCalled()
      expect(warning.mock.calls).toEqual([['Varia could not verify statement safety. The statement was not run.']])
      warning.mockClear()
    }
    api.classifySafety.mockRejectedValueOnce(new Error('private diagnostic'))
    await guarded()
    expect(warning.mock.calls).toEqual([['Varia could not verify statement safety. The statement was not run.']])
    warning.mockClear()
    api.classifySafety.mockImplementationOnce(async () => { current = false; return { ok: false, error: 'private diagnostic' } })
    await guarded()
    expect(api.execute).not.toHaveBeenCalled()

    api.classifySafety.mockResolvedValueOnce({ ok: false, error: 'Classify failed' })
    expect(await safetyGuard.beforeExecute(tab.id, 'DELETE FROM dbo.Orders;', { line: 1, column: 1 },
      new AbortController().signal)).toEqual({ allowed: true })
    expect(warning).not.toHaveBeenCalled()
    connections.get(tab.connectionId!)!.environment = 'Production'

    // Re-lock and run a clean SELECT -> passes readOnly: true to backend execute.
    docs.update(tab.id, { readOnlyLock: true })
    api.classifySafety.mockResolvedValueOnce({
      ok: true,
      value: { dialect: 'sqlserver', statements: [makeStatement({ category: 'readOnly', readOnlyAllowed: true })], hasSyntaxErrors: false, readOnlySafe: true }
    })
    await queries.execute(tab.id)
    expect(api.execute).toHaveBeenCalledTimes(1)
    expect(api.execute.mock.calls[0]?.[0]).toMatchObject({ readOnly: true })

    safetyGuard.dispose()
    safetyPrompts.dispose()
    queries.dispose()
    docs.dispose()
  })

  it('evaluates safety policies independently per target environment in executeMultiTab', async () => {
    const prodConn = {
      id: '11111111-1111-4111-8111-111111111111',
      server: 'prod-sql',
      database: 'AppDb',
      serverVersion: '16.0',
      generation: 1,
      providerId: 'sqlserver' as const,
      environment: 'Production',
      options: { server: 'prod-sql', database: 'AppDb', authentication: 'sql' as const, trustServerCertificate: false }
    }
    const devConn = {
      id: '22222222-2222-4222-8222-222222222222',
      server: 'dev-sql',
      database: 'AppDb',
      serverVersion: '16.0',
      generation: 1,
      providerId: 'sqlserver' as const,
      environment: 'Development',
      options: { server: 'dev-sql', database: 'AppDb', authentication: 'sql' as const, trustServerCertificate: false }
    }
    const connectionsById = new Map([
      [prodConn.id, prodConn],
      [devConn.id, devConn]
    ])

    const safetyPrompts = new SafetyPromptService()
    const askSpy = vi.spyOn(safetyPrompts, 'ask').mockResolvedValue(false)
    const executeMulti = vi.fn().mockResolvedValue(undefined)

    const outcome = await executeMultiTab('tab-1', {
      documents: {
        get: () => ({
          id: 'tab-1',
          name: 'Multi.sql',
          database: '',
          dirty: false,
          savedVersionId: 1,
          multiMode: 'same',
          multiTargets: [
            { targetKey: 't1', connectionId: prodConn.id, provider: 'sqlserver', database: 'AppDb', enabled: true },
            { targetKey: 't2', connectionId: devConn.id, provider: 'sqlserver', database: 'AppDb', enabled: true }
          ]
        } as never),
        getExecuteText: () => ({ sql: 'DELETE FROM dbo.Orders;', startLine: 1, startColumn: 1 }),
        getCrossEngineScripts: () => ({ ok: false, reason: '' }) as never,
        getSnapshot: () => ({ documents: [], activeId: 'tab-1', busy: false }),
        revision: () => 1
      },
      connections: {
        get: id => connectionsById.get(id) as never,
        isLive: id => connectionsById.has(id)
      },
      queries: {
        isRunning: () => false,
        executeMulti,
        refuseReadOnly: vi.fn()
      },
      settings: { get: key => defaultSettings[key] },
      api: {
        bigQueryDryRun: vi.fn(),
        classifySafety: vi.fn().mockResolvedValue({
          ok: true,
          value: {
            dialect: 'sqlserver',
            statements: [makeStatement({ category: 'dmlUnscoped', kind: 'DELETE (no WHERE)', readOnlyAllowed: false, summary: 'DELETE FROM dbo.Orders without WHERE clause' })],
            hasSyntaxErrors: false,
            readOnlySafe: false
          }
        })
      },
      optOut: { asks: () => true, refresh: vi.fn(), dontAsk: vi.fn(), threshold: () => undefined },
      costPrompts: { ask: vi.fn(), askMulti: vi.fn() },
      multiExecutePrompts: { ask: vi.fn() },
      safetyPrompts,
      notify: vi.fn()
    })

    expect(outcome).toEqual({ status: 'cancelled' })
    expect(askSpy).toHaveBeenCalledTimes(1)
    const askedRequest = askSpy.mock.calls[0]![0]
    // Production target was flagged; Development target was skipped by its own environment policy.
    expect(askedRequest.groups).toHaveLength(1)
    expect(askedRequest.groups[0]?.targetKey).toBe(prodConn.id)
    expect(askedRequest.groups[0]?.environment).toBe('Production')
    expect(executeMulti).not.toHaveBeenCalled()
    safetyPrompts.dispose()
  })

  it('fails closed in executeMultiTab when classifySafety errors or has syntax errors without flagged items', async () => {
    const prodConn = {
      id: '11111111-1111-4111-8111-111111111111',
      server: 'prod-sql',
      database: 'AppDb',
      serverVersion: '16.0',
      generation: 1,
      providerId: 'sqlserver' as const,
      environment: 'Production',
      options: { server: 'prod-sql', database: 'AppDb', authentication: 'sql' as const, trustServerCertificate: false }
    }
    let locked = false
    const baseDeps = (classifySafety: () => Promise<unknown>) => {
      const safetyPrompts = new SafetyPromptService()
      const askSpy = vi.spyOn(safetyPrompts, 'ask').mockResolvedValue(false)
      const executeMulti = vi.fn().mockResolvedValue(undefined)
      const deps = {
        documents: {
          get: () => ({
            id: 'tab-1',
            name: 'Multi.sql',
            database: '',
            dirty: false,
            savedVersionId: 1,
            multiMode: 'same',
            readOnlyLock: locked,
            multiTargets: [{ targetKey: 't1', connectionId: prodConn.id, provider: 'sqlserver', database: 'AppDb', enabled: true }]
          } as never),
          getExecuteText: () => ({ sql: 'SELECT * FROM', startLine: 1, startColumn: 1 }),
          getCrossEngineScripts: () => ({ ok: false, reason: '' }) as never,
          getSnapshot: () => ({ documents: [], activeId: 'tab-1', busy: false }),
          revision: () => 1
        },
        connections: { get: () => prodConn as never, isLive: () => true },
        queries: { isRunning: () => false, executeMulti, refuseReadOnly: vi.fn() },
        settings: { get: (key: keyof typeof defaultSettings) => defaultSettings[key] } as never,
        api: { bigQueryDryRun: vi.fn(), classifySafety: classifySafety as never },
        optOut: { asks: () => true, refresh: vi.fn(), dontAsk: vi.fn(), threshold: () => undefined },
        costPrompts: { ask: vi.fn(), askMulti: vi.fn() },
        multiExecutePrompts: { ask: vi.fn() },
        safetyPrompts,
        notify: vi.fn()
      }
      return { deps, askSpy, executeMulti, safetyPrompts }
    }

    const rpcErr = baseDeps(async () => ({ ok: false, error: 'backend timeout' }))
    expect(await executeMultiTab('tab-1', rpcErr.deps)).toEqual({ status: 'cancelled' })
    expect(rpcErr.askSpy).toHaveBeenCalledTimes(1)
    expect(rpcErr.askSpy.mock.calls[0]![0].groups[0]?.statements[0]?.category).toBe('unparsed')
    expect(rpcErr.executeMulti).not.toHaveBeenCalled()
    rpcErr.safetyPrompts.dispose()

    const synErr = baseDeps(async () => ({
      ok: true,
      value: { dialect: 'sqlserver', statements: [], hasSyntaxErrors: true, readOnlySafe: false }
    }))
    expect(await executeMultiTab('tab-1', synErr.deps)).toEqual({ status: 'cancelled' })
    expect(synErr.askSpy).toHaveBeenCalledTimes(1)
    expect(synErr.askSpy.mock.calls[0]![0].groups[0]?.statements[0]?.category).toBe('unparsed')
    expect(synErr.executeMulti).not.toHaveBeenCalled()
    synErr.safetyPrompts.dispose()

    // A newly locked tab must not dispatch the unlocked request captured before classification.
    const drift = baseDeps(async () => {
      await Promise.resolve()
      locked = true
      return { ok: true, value: { dialect: 'sqlserver', statements: [], hasSyntaxErrors: false, readOnlySafe: true } }
    })
    expect(await executeMultiTab('tab-1', drift.deps)).toEqual({ status: 'cancelled' })
    expect(drift.executeMulti).not.toHaveBeenCalled()
    expect(drift.deps.notify).toHaveBeenCalledWith(expect.stringContaining('Read-Only lock changed'), 'warning')
    drift.safetyPrompts.dispose()

    const unlocked = baseDeps(async () => {
      locked = false
      return { ok: true, value: { dialect: 'sqlserver', statements: [], hasSyntaxErrors: true, readOnlySafe: false } }
    })
    expect(await executeMultiTab('tab-1', unlocked.deps)).toEqual({ status: 'cancelled' })
    expect(unlocked.executeMulti).not.toHaveBeenCalled()
    expect(unlocked.deps.notify).toHaveBeenCalledWith(expect.stringContaining('Read-Only lock changed'), 'warning')
    unlocked.safetyPrompts.dispose()
  })

  it('persists, keeps, and explicitly clears connection readOnly across stores, settle, and applySavedDetails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'varia-ro-'))
    try {
      const sqlStore = new ConnectionStore(join(dir, 'connections.json'))
      const bqStore = new BigQueryConnectionStore(join(dir, 'bq.json'), { path: () => undefined } as never)

      const baseSql = {
        server: 'prod-sql',
        database: 'AppDb',
        authentication: 'sql' as const,
        username: 'sa',
        trustServerCertificate: true
      }
      expect(savedConnection({ ...baseSql, readOnly: false }).readOnly).toBeUndefined()

      // Save with readOnly: true, reconnect omitting readOnly keeps it, explicit readOnly: false clears it.
      await sqlStore.rememberEntry({ ...baseSql, readOnly: true }, false)
      const keptSql = await sqlStore.rememberEntry({ ...baseSql }, true)
      expect(keptSql.readOnly).toBe(true)
      const clearedSql = await sqlStore.rememberEntry({ ...baseSql, readOnly: false }, true)
      expect(clearedSql.readOnly).toBeUndefined()
      expect((await sqlStore.load()).library.profiles[0]?.options.readOnly).toBeUndefined()

      const baseBq = { provider: 'bigquery' as const, project: 'prod-proj', authentication: 'gcloud' as const }
      await bqStore.rememberEntry({ ...baseBq, readOnly: true }, false)
      const keptBq = await bqStore.rememberEntry({ ...baseBq }, true)
      expect(keptBq.readOnly).toBe(true)
      const clearedBq = await bqStore.rememberEntry({ ...baseBq, readOnly: false }, true)
      expect(clearedBq.readOnly).toBeUndefined()

      // Background settle preserves explicit readOnly: true and strips explicit readOnly: false.
      const bgTrue = await settle(
        { method: 'connections.connect', validated: { ...baseSql, readOnly: true }, params: { ...baseSql, readOnly: true }, context: { mode: 'background' }, injected: false },
        { ok: true, value: { id: 'c1', server: 'prod-sql', database: 'AppDb', serverVersion: '16.0', generation: 1 } },
        { authentication: { prepare: ((_o: unknown, c: unknown) => c) as never, remember: () => ({ established: false }) } as never, savedPasswords: {} as never, connections: {} as never }
      )
      expect(bgTrue.ok && (bgTrue.value as { readOnly?: boolean }).readOnly).toBe(true)

      const bgFalse = await settle(
        { method: 'connections.connect', validated: { ...baseSql, readOnly: false }, params: { ...baseSql, readOnly: false }, context: { mode: 'background' }, injected: false },
        { ok: true, value: { id: 'c1', server: 'prod-sql', database: 'AppDb', serverVersion: '16.0', generation: 1, readOnly: true } },
        { authentication: { prepare: ((_o: unknown, c: unknown) => c) as never, remember: () => ({ established: false }) } as never, savedPasswords: {} as never, connections: {} as never }
      )
      expect(bgFalse.ok && (bgFalse.value as { readOnly?: boolean }).readOnly).toBeUndefined()

      // changedConnectionDetails & applySavedDetails propagate readOnly edits cleanly.
      expect(changedConnectionDetails({ readOnly: true, autoReconnect: 'inherit' }, { autoReconnect: 'inherit' })).toEqual(['readOnly'])
      const targets = new ConnectionTargetService()
      const connections = new ConnectionService(targets)
      const connId = '11111111-1111-4111-8111-111111111111'
      const attempt = connections.beginConnect({ ...baseSql, readOnly: true }, 1, undefined, detailsOf({ ...baseSql, readOnly: true }))!
      connections.accept(
        { id: connId, server: 'prod-sql', database: 'AppDb', serverVersion: '16.0', generation: 1, readOnly: true },
        { ...baseSql, readOnly: true },
        attempt.operation.targetId,
        { principal: { provider: 'sqlserver', authentication: 'sql', id: 'sa' } },
        attempt
      )
      expect(connections.getSnapshot()[0]?.readOnly).toBe(true)

      const changed = applySavedDetails(connections, [{ options: baseSql }], { options: baseSql }, detailsOf({ ...baseSql, readOnly: true }))
      expect(changed).toBe(1)
      expect(connections.getSnapshot()[0]?.readOnly).toBeUndefined()
      expect(connections.details(connId)?.readOnly).toBeUndefined()
      expect(bigQueryFormShape({ ...baseBq, readOnly: false }, 'inherit')).toBe(bigQueryFormShape(baseBq, 'inherit'))
      expect(bigQueryFormShape({ ...baseBq, readOnly: true }, 'inherit')).not.toBe(bigQueryFormShape(baseBq, 'inherit'))
      connections.dispose()
      targets.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
