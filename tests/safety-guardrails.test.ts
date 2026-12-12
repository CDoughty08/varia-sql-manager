import { describe, expect, it, vi } from 'vitest'
import {
  bigQueryConnectionOptionsSchema,
  connectionKey,
  connectionOptionsSchema,
  credentialBinding
} from '../src/shared/connections'
import { bigQueryTargetOptions, connectionTargetOptions } from '../src/shared/connection-targets'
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
    queries.setSafetyGate((tabId, sql, origin, signal) => safetyGuard.beforeExecute(tabId, sql, origin, signal))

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
})
