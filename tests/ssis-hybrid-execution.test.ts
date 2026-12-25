// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { cancelReasons } from '../src/shared/ipc/wire/protocol'
import type { SsisHostMethods } from '../src/shared/ssis-host/methods'
import {
  SSIS_TARGET_AUTO_ID,
  SSIS_TARGET_LOCAL_CP_ID,
  hybridTargetIdForRemote,
  isHybridTargetId,
  type SsisExecutionTargetCapabilities,
  type SsisExecutionTargetsSnapshot
} from '../src/shared/ssis-studio/portability'
import type { SsisExecutionSpan } from '../src/shared/ssis-studio/execution'
import { buildLiveLocalPerfSnapshot, buildLocalPerfSnapshot } from '../src/shared/ssis-studio/perf'
import {
  HYBRID_LOCAL_ORIGIN,
  HybridExecutionCoordinator,
  SsisExecutionRouter,
  filterNonSensitiveHybridMutations,
  formatRemoteHostOrigin,
  type HybridLeafCompleteParams,
  type HybridLocalProviderLike,
  type ISsisExecutionProvider
} from '../src/main/ssis-studio'
import { SsisExecutionService } from '../src/main/ssis-studio/execution'
import ExecutionOutputLog, { type ExecutionOutputLogEntry } from '../src/renderer/src/ssis-studio/ExecutionOutputLog'
import ExecutionTimelineDock from '../src/renderer/src/ssis-studio/ExecutionTimelineDock'
import RunBar from '../src/renderer/src/ssis-studio/RunBar'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
const containers: HTMLDivElement[] = []

function mount(element: ReturnType<typeof createElement>): HTMLDivElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  roots.push(root)
  containers.push(host)
  return host
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!
    act(() => { root.unmount() })
  }
  while (containers.length > 0) {
    containers.pop()!.remove()
  }
})

function makeCaps(overrides: Partial<SsisExecutionTargetCapabilities>): SsisExecutionTargetCapabilities {
  return {
    targetId: 'target',
    kind: 'localCrossPlatform',
    os: 'linux',
    arch: 'x64',
    installedProviders: ['Microsoft.Data.SqlClient'],
    supportsWindowsAuth: false,
    supportsMsdtc: false,
    supportsUnixOdbc: true,
    ...overrides
  }
}

function makeValidateOk(): SsisHostMethods['ssisHost.exec.validate']['result'] {
  return {
    ok: true,
    status: 'succeeded',
    mode: 'package',
    elapsedMs: 12,
    errorCount: 0,
    warningCount: 0,
    infoCount: 0,
    truncated: false,
    diagnostics: [],
    message: 'Validation succeeded.'
  }
}

function makeSuccessResult(
  extra: Partial<SsisHostMethods['ssisHost.exec.run']['result']> = {}
): SsisHostMethods['ssisHost.exec.run']['result'] {
  return {
    ok: true,
    status: 'succeeded',
    elapsedMs: 120,
    ssisHostPid: 4242,
    errorCount: 0,
    warningCount: 0,
    droppedEvents: 0,
    skippedExecutableIds: [],
    message: 'Execution succeeded.',
    ...extra
  }
}

describe('PR 8F-1 — HybridExecutionCoordinator (variable sync, leaf-only proxy, sensitive exclusion)', () => {
  it('runs parent ForLoop and cross-platform tasks locally while proxying only the Windows-only leaf with variable round-trip sync and sensitive exclusion', async () => {
    const leafCompleted: HybridLeafCompleteParams[] = []
    const remoteRunCalls: SsisHostMethods['ssisHost.exec.run']['params'][] = []
    const forwardedEvents: unknown[] = []

    const leafCompletions = new Map<string, (p: HybridLeafCompleteParams) => void>()

    const localProvider: HybridLocalProviderLike = {
      targetId: SSIS_TARGET_LOCAL_CP_ID,
      kind: 'localCrossPlatform',
      label: 'Local .NET Engine',
      shortLabel: 'Local .NET',
      description: 'Cross-platform engine',
      supported: true,
      getCapabilities: async () => makeCaps({ targetId: SSIS_TARGET_LOCAL_CP_ID, kind: 'localCrossPlatform' }),
      runExecution: async (params, options) => {
        options?.onSent?.(101, 1)
        expect(params.hybridMode?.remoteHostLabel).toBe('WIN-ETL-01')
        expect(params.hybridMode?.remoteTargetNodeIds).toEqual(['{LEAF-EXCEL-01}'])

        // Emit local ForLoop start + local task log (no hostOrigin -> coordinator stamps Local .NET).
        options?.onEvent?.({
          type: 'execution.nodeStatus',
          runId: params.runId,
          updates: [{ nodeId: '{LOOP-PARENT}', state: 'running' }]
        }, 64)
        options?.onEvent?.({
          type: 'execution.log',
          runId: params.runId,
          entries: [{
            seq: 1,
            ts: new Date().toISOString(),
            level: 'info',
            source: 'ForEach Region',
            nodeId: '{LOOP-PARENT}',
            message: 'Starting local iteration loop'
          }]
        }, 128)

        // Two loop iterations: each dispatches ONLY the leaf executable (never the parent loop).
        let runningTotal = 10
        for (let iter = 1; iter <= 2; iter++) {
          const proxyCallId = `call-${iter}`
          const waitLeaf = new Promise<HybridLeafCompleteParams>(resolve => {
            leafCompletions.set(proxyCallId, resolve)
          })
          options?.onEvent?.({
            type: 'execution.hybridLeafRequest',
            runId: params.runId,
            proxyCallId,
            executableId: '{LEAF-EXCEL-01}',
            executableRefId: 'Package\\ForEach Region\\Load Excel Forecast',
            executableName: 'Load Excel Forecast',
            creationName: 'Microsoft.Pipeline',
            parentNodeId: '{LOOP-PARENT}',
            iterationIndex: iter,
            variableOverrides: {
              'User::BatchTotal': { dataType: 'Int32', value: runningTotal },
              'User::ApiPassword': { dataType: 'String', value: 'SHOULD-NEVER-LEAVE' },
              'System::PackageName': { dataType: 'String', value: 'FORBIDDEN' }
            },
            parameterOverrides: {
              '$Package::Region': { dataType: 'String', value: iter === 1 ? 'EMEA' : 'AMER' },
              '$Project::DbSecretToken': { dataType: 'String', value: 'SECRET-TOKEN' }
            }
          }, 256)
          const done = await waitLeaf
          expect(done.ok).toBe(true)
          expect(done.hostOrigin).toBe('Remote: WIN-ETL-01')
          expect(done.variableMutations?.['User::BatchTotal']?.value).toBe(runningTotal + 5)
          // Defense-in-depth: coordinator also strips any sensitive mutation returned by a remote host.
          expect(done.variableMutations?.['User::SecretKey']).toBeUndefined()
          runningTotal = Number(done.variableMutations?.['User::BatchTotal']?.value ?? runningTotal)
        }

        return makeSuccessResult({
          spans: [
            {
              spanId: 'sp-loop',
              nodeId: '{LOOP-PARENT}',
              executableId: '{LOOP-PARENT}',
              executableName: 'ForEach Region',
              executablePath: 'Package\\ForEach Region',
              kind: 'ForEachLoop',
              status: 'succeeded',
              startedAtMs: 0,
              endedAtMs: 120,
              durationMs: 120,
              iterationIndex: 1
            },
            {
              spanId: 'sp-leaf-1',
              nodeId: '{LEAF-EXCEL-01}',
              parentNodeId: '{LOOP-PARENT}',
              executableId: '{LEAF-EXCEL-01}',
              executableName: 'Load Excel Forecast',
              executablePath: 'Package\\ForEach Region\\Load Excel Forecast',
              kind: 'DataFlow',
              status: 'succeeded',
              startedAtMs: 20,
              endedAtMs: 60,
              durationMs: 40,
              iterationIndex: 1,
              rowsProcessed: 4200,
              hostOrigin: 'Remote: WIN-ETL-01'
            }
          ]
        })
      },
      completeHybridLeaf: async p => {
        leafCompleted.push(p)
        leafCompletions.get(p.proxyCallId)?.(p)
        return { runId: p.runId, proxyCallId: p.proxyCallId, completed: true, found: true }
      },
      resumeExecution: async p => ({ runId: p.runId, resumed: true, found: true }),
      stopExecution: async p => ({ runId: p.runId, stopped: true, found: true }),
      validatePackage: async () => makeValidateOk()
    }

    const remoteProvider: ISsisExecutionProvider = {
      targetId: 'remote:win-etl-01',
      kind: 'remoteWindows',
      label: 'Remote Windows (WIN-ETL-01)',
      shortLabel: 'WIN-ETL-01',
      description: 'Remote SSIS 17.0 host',
      supported: true,
      getCapabilities: async () => makeCaps({
        targetId: 'remote:win-etl-01',
        kind: 'remoteWindows',
        os: 'win32',
        ssisBand: '17.0',
        installedProviders: ['MSOLEDBSQL19', 'Microsoft.ACE.OLEDB.16.0'],
        supportsWindowsAuth: true,
        supportsMsdtc: true,
        latencyMs: 14
      }),
      runExecution: async (params, options) => {
        remoteRunCalls.push(params)
        options?.onSent?.(200 + remoteRunCalls.length, 7)

        // Emit sub-run started & nodeStatus (BOTH must be suppressed by H6!) + remote log + rowCounts (must be tagged Remote: WIN-ETL-01).
        options?.onEvent?.({ type: 'execution.started', runId: params.runId, ssisHostPid: 9999 }, 32)
        options?.onEvent?.({
          type: 'execution.nodeStatus',
          runId: params.runId,
          updates: [{ nodeId: '{LEAF-EXCEL-01}', state: 'running', startedAtMs: 0 }]
        }, 64)
        options?.onEvent?.({
          type: 'execution.log',
          runId: params.runId,
          entries: [{
            seq: 1,
            ts: new Date().toISOString(),
            level: 'info',
            source: 'Load Excel Forecast',
            nodeId: '{LEAF-EXCEL-01}',
            message: `Loaded ACE.OLEDB rows for ${params.parameterOverrides?.['$Package::Region']?.value}`
          }]
        }, 128)
        options?.onEvent?.({
          type: 'execution.rowCounts',
          runId: params.runId,
          updates: [{ taskId: '{LEAF-EXCEL-01}', pathId: 'Path1', rows: 4200 }]
        }, 64)

        const curVal = Number(params.variableOverrides?.['User::BatchTotal']?.value ?? 0)
        return makeSuccessResult({
          elapsedMs: 38,
          variableMutations: {
            'User::BatchTotal': { dataType: 'Int32', value: curVal + 5 },
            // Even if a rogue remote host tries to leak a sensitive variable, coordinator strips it.
            'User::SecretKey': { dataType: 'String', value: 'LEAK-ATTEMPT' }
          }
        })
      },
      resumeExecution: async p => ({ runId: p.runId, resumed: true, found: true }),
      stopExecution: async p => ({ runId: p.runId, stopped: true, found: true }),
      validatePackage: async () => makeValidateOk()
    }

    const coordinator = new HybridExecutionCoordinator(localProvider, remoteProvider)
    expect(coordinator.targetId).toBe(hybridTargetIdForRemote('remote:win-etl-01'))
    expect(isHybridTargetId(coordinator.targetId)).toBe(true)
    expect(formatRemoteHostOrigin('WIN-ETL-01')).toBe('Remote: WIN-ETL-01')

    const caps = await coordinator.getCapabilities()
    expect(caps.kind).toBe('hybridSplit')
    expect(caps.supportsMsdtc).toBe(false)
    expect(caps.installedProviders).toContain('Microsoft.ACE.OLEDB.16.0')
    expect(caps.installedProviders).toContain('Microsoft.Data.SqlClient')

    const sampleXmlB64 = Buffer.from('<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" />', 'utf8').toString('base64')
    const result = await coordinator.runExecution({
      trusted: true,
      runId: 'hybrid-run-1',
      kind: 'package',
      scope: 'package',
      packageXmlBase64: sampleXmlB64,
      hybridMode: {
        remoteHostLabel: 'WIN-ETL-01',
        remoteTargetNodeIds: ['{LEAF-EXCEL-01}']
      }
    }, {
      onEvent: ev => { forwardedEvents.push(ev) }
    })

    expect(result.ok).toBe(true)
    expect(remoteRunCalls).toHaveLength(2)
    expect(leafCompleted).toHaveLength(2)

    // Assert NEVER dispatching parent ForLoop container remotely — only targeted leaf runs.
    for (const call of remoteRunCalls) {
      expect(call.scope).toBe('container')
      expect(call.targetExecutableId).toBe('{LEAF-EXCEL-01}')
      expect(call.variableOverrides?.['User::ApiPassword']).toBeUndefined()
      expect(call.variableOverrides?.['System::PackageName']).toBeUndefined()
      expect(call.parameterOverrides?.['$Project::DbSecretToken']).toBeUndefined()
    }
    expect(remoteRunCalls[0]?.variableOverrides?.['User::BatchTotal']?.value).toBe(10)
    expect(remoteRunCalls[1]?.variableOverrides?.['User::BatchTotal']?.value).toBe(15)

    // Verify sub-run execution.started AND remote execution.nodeStatus (H6) were suppressed, while remote logs were rewritten to parent runId + Remote origin.
    expect(forwardedEvents.some(e => (e as { type?: string }).type === 'execution.started')).toBe(false)
    const nodeStatusEvents = forwardedEvents.filter(e => (e as { type?: string }).type === 'execution.nodeStatus') as {
      updates: { nodeId: string; hostOrigin?: string }[]
    }[]
    expect(nodeStatusEvents.every(e => e.updates.every(u => u.nodeId !== '{LEAF-EXCEL-01}'))).toBe(true)
    const logEvents = forwardedEvents.filter(e => (e as { type?: string }).type === 'execution.log') as {
      runId: string
      entries: { hostOrigin?: string; message: string }[]
    }[]
    expect(logEvents.some(e => e.runId === 'hybrid-run-1' && e.entries[0]?.hostOrigin === HYBRID_LOCAL_ORIGIN)).toBe(true)
    expect(logEvents.some(e => e.runId === 'hybrid-run-1' && e.entries[0]?.hostOrigin === 'Remote: WIN-ETL-01')).toBe(true)

    // Verify final spans carry both Local .NET (stamped) and Remote: WIN-ETL-01 (preserved).
    expect(result.spans?.find(s => s.spanId === 'sp-loop')?.hostOrigin).toBe(HYBRID_LOCAL_ORIGIN)
    expect(result.spans?.find(s => s.spanId === 'sp-leaf-1')?.hostOrigin).toBe('Remote: WIN-ETL-01')
  })

  it('dynamically routes viewerControl (Pause/Resume/Step/Detach) and stopExecution/cancel across local & remote providers', async () => {
    const localViewerCalls: { runId: string; viewerId: string; action: string }[] = []
    const remoteViewerCalls: { runId: string; viewerId: string; action: string }[] = []
    const localStops: string[] = []
    const localCancels: number[] = []
    const init = { nodeId: 'init', executableName: 'Init BatchTag', kind: 'ExpressionTask', status: 'succeeded' as const, minStartMs: 0, maxEndMs: 900, totalDurationMs: 700, executionCount: 14_607 }
    const remoteStops: string[] = []
    const remoteCancels: { gen: number; id: number; reason: number }[] = []

    let releaseRemoteLeaf!: () => void
    const remoteLeafGate = new Promise<void>(r => { releaseRemoteLeaf = r })
    let remoteLeafStarted!: () => void
    const waitRemoteLeafStarted = new Promise<void>(r => { remoteLeafStarted = r })
    let finishLocal!: () => void
    const localRunGate = new Promise<void>(r => { finishLocal = r })

    const localProvider: HybridLocalProviderLike = {
      targetId: SSIS_TARGET_LOCAL_CP_ID,
      kind: 'localCrossPlatform',
      label: 'Local .NET Engine',
      shortLabel: 'Local .NET',
      description: 'Cross-platform engine',
      supported: true,
      getCapabilities: async () => makeCaps({ targetId: SSIS_TARGET_LOCAL_CP_ID }),
      runExecution: async (params, options) => {
        options?.onSent?.(50, 2)
        options?.onEvent?.({
          type: 'execution.hybridLeafRequest',
          runId: params.runId,
          proxyCallId: 'call-viewer',
          executableId: '{LEAF-DF}',
          executableName: 'Load Excel Forecast'
        }, 128)
        await localRunGate
        return makeSuccessResult({ ok: false, status: 'cancelled', message: 'Canceled by user.', nodeStats: [init] })
      },
      completeHybridLeaf: async p => {
        finishLocal()
        return { runId: p.runId, proxyCallId: p.proxyCallId, completed: true, found: true }
      },
      controlDataViewer: async p => {
        localViewerCalls.push(p)
        return { runId: p.runId, viewerId: p.viewerId, action: p.action, applied: true, found: true, state: 'paused' }
      },
      resumeExecution: async p => ({ runId: p.runId, resumed: true, found: true }),
      stopExecution: async p => {
        localStops.push(p.runId)
        return { runId: p.runId, stopped: true, found: true }
      },
      cancel: (_gen, id) => { localCancels.push(id) },
      validatePackage: async () => makeValidateOk()
    }

    const remoteProvider: ISsisExecutionProvider = {
      targetId: 'remote:win-etl-01',
      kind: 'remoteWindows',
      label: 'Remote Windows (WIN-ETL-01)',
      shortLabel: 'WIN-ETL-01',
      description: 'Remote host',
      supported: true,
      getCapabilities: async () => makeCaps({ targetId: 'remote:win-etl-01', kind: 'remoteWindows', os: 'win32' }),
      runExecution: async (params, options) => {
        options?.onSent?.(88, 9)
        expect(params.dataViewers?.map(v => v.viewerId)).toEqual(['v-remote'])
        remoteLeafStarted()
        await remoteLeafGate
        return makeSuccessResult({ ok: false, status: 'cancelled', message: 'Remote leaf canceled.' })
      },
      controlDataViewer: async p => {
        remoteViewerCalls.push(p)
        return { runId: p.runId, viewerId: p.viewerId, action: p.action, applied: true, found: true, state: 'stepping' }
      },
      resumeExecution: async p => ({ runId: p.runId, resumed: true, found: true }),
      stopExecution: async p => {
        remoteStops.push(p.runId)
        releaseRemoteLeaf()
        return { runId: p.runId, stopped: true, found: true }
      },
      cancel: (gen, id, reason) => {
        remoteCancels.push({ gen, id, reason })
      },
      validatePackage: async () => makeValidateOk()
    }

    const coordinator = new HybridExecutionCoordinator(localProvider, remoteProvider)
    const runPromise = coordinator.runExecution({
      trusted: true,
      runId: 'hyb-ctrl-1',
      kind: 'package',
      scope: 'package',
      packageXmlBase64: Buffer.from('<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" />').toString('base64'),
      dataViewers: [
        { viewerId: 'v-local', taskId: '{LOCAL-DF}', pathId: 'PathLocal' },
        { viewerId: 'v-remote', taskId: '{LEAF-DF}', pathId: 'PathRemote' }
      ],
      hybridMode: {
        remoteHostLabel: 'WIN-ETL-01',
        remoteTargetNodeIds: ['{LEAF-DF}']
      }
    })

    await waitRemoteLeafStarted

    // Local viewer control routes to localProvider; remote viewer control routes to remoteProvider with remoteRunId!
    const localCtrl = await coordinator.controlDataViewer({ runId: 'hyb-ctrl-1', viewerId: 'v-local', action: 'pause' })
    expect(localCtrl.applied).toBe(true)
    expect(localViewerCalls).toEqual([{ runId: 'hyb-ctrl-1', viewerId: 'v-local', action: 'pause' }])

    const remoteCtrl = await coordinator.controlDataViewer({ runId: 'hyb-ctrl-1', viewerId: 'v-remote', action: 'stepBuffer' })
    expect(remoteCtrl.applied).toBe(true)
    expect(remoteCtrl.runId).toBe('hyb-ctrl-1')
    expect(remoteViewerCalls).toHaveLength(1)
    expect(remoteViewerCalls[0]?.viewerId).toBe('v-remote')
    expect(remoteViewerCalls[0]?.action).toBe('stepBuffer')
    expect(remoteViewerCalls[0]?.runId).toMatch(/^hyb_/)

    // Stop cancels BOTH remote leaf (cancel + stopExecution) and local runner!
    await coordinator.stopExecution({ runId: 'hyb-ctrl-1' })
    const finalRes = await runPromise
    expect(finalRes.status).toBe('cancelled')
    expect(remoteCancels).toEqual([{ gen: 9, id: 88, reason: cancelReasons.user }])
    expect(remoteStops).toHaveLength(1)
    expect(localStops).toEqual(['hyb-ctrl-1'])
    // A CANCEL would end the local run before it answers with its totals.
    expect(localCancels).toEqual([])
    expect(finalRes.nodeStats?.find(stat => stat.nodeId === 'init')?.executionCount).toBe(14_607)
  })

  it('refuses ineligible packages fail-closed with HYBRID_INELIGIBLE and keeps hybridSplit opt-in in SsisExecutionRouter', async () => {
    const localProvider: HybridLocalProviderLike = {
      targetId: SSIS_TARGET_LOCAL_CP_ID,
      kind: 'localCrossPlatform',
      label: 'Local .NET Engine',
      shortLabel: 'Local .NET',
      description: 'Cross-platform engine',
      supported: true,
      getCapabilities: async () => makeCaps({ targetId: SSIS_TARGET_LOCAL_CP_ID }),
      runExecution: vi.fn(async () => makeSuccessResult()),
      completeHybridLeaf: async p => ({ runId: p.runId, proxyCallId: p.proxyCallId, completed: true, found: true }),
      resumeExecution: async p => ({ runId: p.runId, resumed: true, found: true }),
      stopExecution: async p => ({ runId: p.runId, stopped: true, found: true }),
      validatePackage: async () => makeValidateOk()
    }
    const remoteProvider: ISsisExecutionProvider = {
      targetId: 'remote:win-01',
      kind: 'remoteWindows',
      label: 'Remote Windows (WIN-01)',
      shortLabel: 'WIN-01',
      description: 'Remote host',
      supported: true,
      getCapabilities: async () => makeCaps({ targetId: 'remote:win-01', kind: 'remoteWindows', os: 'win32' }),
      runExecution: vi.fn(async () => makeSuccessResult()),
      resumeExecution: async p => ({ runId: p.runId, resumed: true, found: true }),
      stopExecution: async p => ({ runId: p.runId, stopped: true, found: true }),
      validatePackage: async () => makeValidateOk()
    }

    const coordinator = new HybridExecutionCoordinator(localProvider, remoteProvider, {
      evaluateEligibility: () => ({
        eligible: false,
        remoteTargetNodeIds: [],
        blockedReasons: ['Shared RetainSameConnection="True" connection manager spans local and Windows-only tasks.']
      })
    })

    // Router auto selection must NEVER auto-pick hybridSplit (strictly opt-in).
    const router = new SsisExecutionRouter({ initialSelectedTargetId: SSIS_TARGET_AUTO_ID })
    router.register(localProvider)
    router.register(remoteProvider)
    router.register(coordinator)
    expect(router.resolveProvider(SSIS_TARGET_AUTO_ID)?.targetId).toBe(SSIS_TARGET_LOCAL_CP_ID)
    expect(router.resolveProvider(coordinator.targetId)?.kind).toBe('hybridSplit')

    const denied = await coordinator.runExecution({
      trusted: true,
      runId: 'hyb-blocked',
      kind: 'package',
      scope: 'package',
      packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64')
    })
    expect(denied.ok).toBe(false)
    expect(denied.code).toBe('HYBRID_INELIGIBLE')
    expect(denied.message).toContain('RetainSameConnection')
    expect(denied.message).toContain('Remote Windows (WIN-01)')
    expect(localProvider.runExecution).not.toHaveBeenCalled()
    expect(remoteProvider.runExecution).not.toHaveBeenCalled()

    // Direct helper check on filterNonSensitiveHybridMutations (M2: warehouse keys allowed, secrets & inline creds stripped)
    const filtered = filterNonSensitiveHybridMutations({
      'User::RowCount': { dataType: 'Int32', value: 42 },
      'User::PrimaryKey': { dataType: 'Int32', value: 1001 },
      'User::BatchKey': { dataType: 'String', value: 'B2026' },
      'User::DbPassword': { dataType: 'String', value: 'p@ss' },
      'User::OAuthToken': { dataType: 'String', value: 'tok' },
      'User::ApiKey': { dataType: 'String', value: 'k' },
      'User::TargetConnectionString': { dataType: 'String', value: 'Server=x' },
      'User::InlineBearer': { dataType: 'String', value: 'Bearer secret_jwt_token_999' },
      'User::InlineUrl': { dataType: 'String', value: 'https://etl:mysecret@api.internal/v1' },
      '@[System::MachineName]': { dataType: 'String', value: 'HOST' },
      'System::MachineName': { dataType: 'String', value: 'HOST' }
    })
    expect(Object.keys(filtered ?? {})).toEqual(['User::RowCount', 'User::PrimaryKey', 'User::BatchKey'])
  })

  it('H3+H4+M6: enforces trusted/eligibility fail-closed gates, cancels orphaned remote leaves on local crash, safely disposes remote without killing localProvider, and bounds stagedPayloads TTL', async () => {
    const localStopSpy = vi.fn(async () => {})
    const remoteStopSpy = vi.fn(async (p: { readonly runId: string }) => ({ runId: p.runId, stopped: true, found: true }))
    const remoteCancelSpy = vi.fn()
    let remoteLeafStarted!: () => void
    const waitLeafStarted = new Promise<void>(r => { remoteLeafStarted = r })

    const localProvider: HybridLocalProviderLike = {
      targetId: SSIS_TARGET_LOCAL_CP_ID,
      kind: 'localCrossPlatform',
      label: 'Local .NET Engine',
      shortLabel: 'Local .NET',
      description: 'Cross-platform engine',
      supported: true,
      getCapabilities: async () => makeCaps({ targetId: SSIS_TARGET_LOCAL_CP_ID }),
      stageSnapshot: async (bytes, opts) => ({ stageId: `st-${Math.random().toString(36).slice(2)}`, generation: 1, bytes: bytes.byteLength, sha256: 'abc' + opts.kind }),
      runExecution: async (params, options) => {
        options?.onSent?.(77, 1)
        options?.onEvent?.({
          type: 'execution.hybridLeafRequest',
          runId: params.runId,
          proxyCallId: 'orphan-call',
          executableId: '{WIN-LEAF}',
          executableName: 'Slow Remote Leaf'
        }, 64)
        await waitLeafStarted
        // Simulate abrupt local runner crash (HOST_LOST) while remote leaf is still running!
        throw new Error('HOST_LOST: local runner exited unexpectedly')
      },
      completeHybridLeaf: async p => ({ runId: p.runId, proxyCallId: p.proxyCallId, completed: true, found: true }),
      resumeExecution: async p => ({ runId: p.runId, resumed: true, found: true }),
      stopExecution: async p => ({ runId: p.runId, stopped: true, found: true }),
      validatePackage: async () => makeValidateOk(),
      stop: localStopSpy
    }

    const remoteProvider: ISsisExecutionProvider = {
      targetId: 'remote:win-02',
      kind: 'remoteWindows',
      label: 'Remote Windows (WIN-02)',
      shortLabel: 'WIN-02',
      description: 'Remote host',
      supported: true,
      getCapabilities: async () => makeCaps({ targetId: 'remote:win-02', kind: 'remoteWindows', os: 'win32' }),
      runExecution: async (_params, options) => {
        options?.onSent?.(99, 5)
        remoteLeafStarted()
        // Never settles on its own — proves H3 bounded grace timeout prevents 30-min hang!
        return new Promise(() => {})
      },
      resumeExecution: async p => ({ runId: p.runId, resumed: true, found: true }),
      stopExecution: remoteStopSpy,
      cancel: remoteCancelSpy,
      validatePackage: async () => makeValidateOk()
    }

    const coordinator = new HybridExecutionCoordinator(localProvider, remoteProvider, {
      maxStagedPayloads: 2,
      stagedPayloadTtlMs: 60,
      leafShutdownGraceMs: 80
    })

    // H4: Untrusted run fails closed with SSIS_UNTRUSTED_WORKSPACE
    const untrustedRes = await coordinator.runExecution({
      trusted: false as unknown as true,
      runId: 'hyb-untrusted',
      kind: 'package',
      scope: 'package',
      packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64'),
      hybridMode: { remoteHostLabel: 'WIN-02', remoteTargetNodeIds: ['{WIN-LEAF}'] }
    })
    expect(untrustedRes.ok).toBe(false)
    expect(untrustedRes.code).toBe('SSIS_UNTRUSTED_WORKSPACE')

    // H4: Missing hybridMode / empty remoteTargetNodeIds without evaluateEligibility fails closed with HYBRID_INELIGIBLE
    const noTargetsRes = await coordinator.runExecution({
      trusted: true,
      runId: 'hyb-no-targets',
      kind: 'package',
      scope: 'package',
      packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64')
    })
    expect(noTargetsRes.ok).toBe(false)
    expect(noTargetsRes.code).toBe('HYBRID_INELIGIBLE')

    // H3: Local crash cancels + stops orphaned remote leaf and settles within bounded grace timeout
    await expect(coordinator.runExecution({
      trusted: true,
      runId: 'hyb-crash',
      kind: 'package',
      scope: 'package',
      packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64'),
      hybridMode: { remoteHostLabel: 'WIN-02', remoteTargetNodeIds: ['{WIN-LEAF}'] }
    })).rejects.toThrow(/HOST_LOST/)
    expect(remoteCancelSpy).toHaveBeenCalledWith(5, 99, cancelReasons.shutdown)
    expect(remoteStopSpy).toHaveBeenCalledTimes(1)

    // H3-R2: Normal-return early exit (e.g. sibling parallel branch failed -> localProvider resolves { ok: false, status: 'failed' })
    // while an orphaned remote leaf never settles on its own MUST ALSO cancel + stop the remote leaf and return within leafShutdownGraceMs!
    let r2LeafStarted!: () => void
    const waitR2LeafStarted = new Promise<void>(r => { r2LeafStarted = r })
    const r2CancelSpy = vi.fn()
    const r2StopSpy = vi.fn(async (p: { readonly runId: string }) => ({ runId: p.runId, stopped: true, found: true }))
    const r2Local: HybridLocalProviderLike = {
      ...localProvider,
      runExecution: async (params, options) => {
        options?.onSent?.(78, 1)
        options?.onEvent?.({
          type: 'execution.hybridLeafRequest',
          runId: params.runId,
          proxyCallId: 'orphan-normal-return',
          executableId: '{WIN-LEAF}',
          executableName: 'Orphan Remote Leaf'
        }, 64)
        await waitR2LeafStarted
        return makeSuccessResult({ ok: false, status: 'failed', message: 'Sibling parallel branch failed.' })
      }
    }
    const r2Remote: ISsisExecutionProvider = {
      ...remoteProvider,
      runExecution: async (_params, options) => {
        options?.onSent?.(105, 6)
        r2LeafStarted()
        return new Promise(() => {})
      },
      cancel: r2CancelSpy,
      stopExecution: r2StopSpy
    }
    const r2Coordinator = new HybridExecutionCoordinator(r2Local, r2Remote, { leafShutdownGraceMs: 80 })
    const startedAt = Date.now()
    const earlyExitRes = await r2Coordinator.runExecution({
      trusted: true,
      runId: 'hyb-early-resolve',
      kind: 'package',
      scope: 'package',
      packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64'),
      hybridMode: { remoteHostLabel: 'WIN-02', remoteTargetNodeIds: ['{WIN-LEAF}'] }
    })
    const elapsedMs = Date.now() - startedAt
    expect(earlyExitRes.ok).toBe(false)
    expect(earlyExitRes.status).toBe('failed')
    expect(r2CancelSpy).toHaveBeenCalledWith(6, 105, cancelReasons.shutdown)
    expect(r2StopSpy).toHaveBeenCalledTimes(1)
    expect(elapsedMs).toBeLessThan(2000)

    // M6: stagedPayloads enforces max cap and expires via TTL
    await coordinator.stageSnapshot(Buffer.from('pkg-1'), { kind: 'package' })
    await coordinator.stageSnapshot(Buffer.from('pkg-2'), { kind: 'package' })
    await expect(coordinator.stageSnapshot(Buffer.from('pkg-3'), { kind: 'package' })).rejects.toThrow(/staging cache exceeded limit/)
    await new Promise(r => setTimeout(r, 90))
    // After TTL expiry, new snapshot stages cleanly!
    await expect(coordinator.stageSnapshot(Buffer.from('pkg-4'), { kind: 'package' })).resolves.toMatchObject({ bytes: 5 })

    // H3: disposeRemote() cleans up coordinator without killing shared localProvider!
    await coordinator.disposeRemote()
    expect(localStopSpy).not.toHaveBeenCalled()
  })

  it('M4: SsisExecutionService forwards strictly hybridLeafNodeIds (excluding Connection Managers) and sharedFileRoots', async () => {
    const startMock = vi.fn(async () => ({ supported: true as const, runId: 'run-m4' }))
    const invokeBackendMock = vi.fn(async (method: string) => {
      if (method === 'ssisStudio.portability.analyze') {
        return {
          packageName: 'Mixed.dtsx',
          protectionLevel: 'DontSaveSensitive',
          overallTier: 'windowsRequired',
          summary: {
            overallTier: 'windowsRequired',
            nativeCount: 1,
            translatedCount: 0,
            windowsRequiredCount: 1,
            missingDependencyCount: 0,
            hybridEligible: true,
            hybridBlockedReasons: [],
            hybridLeafNodeIds: ['{WIN-LEAF-ONLY}']
          },
          findings: [],
          nodeTiers: {
            '{CONN-MGR-ID}': 'windowsRequired',
            '{WIN-LEAF-ONLY}': 'windowsRequired'
          },
          truncated: false,
          elapsedMs: 4
        }
      }
      return {
        packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64'),
        packageName: 'Mixed.dtsx'
      }
    })

    const fakeHybridProvider = {
      targetId: 'hybrid:remote:win-01',
      kind: 'hybridSplit' as const,
      label: 'Hybrid Split (Local .NET + WIN-01)',
      shortLabel: 'Hybrid (WIN-01)',
      remoteHostLabel: 'WIN-01',
      sharedFileRoots: ['C:\\SharedEtl'],
      supported: true
    }

    const svc = new SsisExecutionService({
      session: {
        resolvePackageTarget: () => ({
          workspaceId: 'ws-1',
          packageId: 'pkg-1',
          packageName: 'Mixed.dtsx',
          canonicalRoot: '/tmp/ws',
          canonicalPath: '/tmp/ws/Mixed.dtsx',
          isStandalone: true
        }),
        invokeBackend: invokeBackendMock
      } as never,
      trust: { isTrusted: async () => true },
      client: {
        supported: true,
        getActiveRuns: () => [],
        start: startMock,
        resume: vi.fn(),
        stop: vi.fn(),
        reset: vi.fn()
      } as never,
      router: {
        resolveProvider: () => fakeHybridProvider as never,
        resolveExecutableProvider: () => fakeHybridProvider as never
      }
    })

    await svc.start({ packageId: 'pkg-1', scope: 'package' })
    expect(invokeBackendMock).toHaveBeenCalledWith(
      'ssisStudio.portability.analyze',
      expect.objectContaining({ sharedFileRoots: ['C:\\SharedEtl'] })
    )
    expect(startMock).toHaveBeenCalledWith(
      expect.objectContaining({
        hybridMode: {
          remoteHostLabel: 'WIN-01',
          remoteTargetNodeIds: ['{WIN-LEAF-ONLY}']
        }
      })
    )
  })

  it('SsisExecutionService refuses ineligible packages on hybridSplit targets upfront before spawning', async () => {
    const startMock = vi.fn()
    const fakeSession = {
      resolvePackageTarget: () => ({
        workspaceId: 'ws-1',
        packageId: 'pkg-1',
        packageName: 'HybridGuard.dtsx',
        canonicalRoot: '/tmp/ws',
        canonicalPath: '/tmp/ws/HybridGuard.dtsx',
        isStandalone: true
      }),
      invokeBackend: vi.fn(async (method: string) => {
        if (method === 'ssisStudio.portability.analyze') {
          return {
            packageName: 'HybridGuard.dtsx',
            protectionLevel: 'DontSaveSensitive',
            overallTier: 'windowsRequired',
            summary: {
              overallTier: 'windowsRequired',
              nativeCount: 1,
              translatedCount: 0,
              windowsRequiredCount: 1,
              missingDependencyCount: 0,
              hybridEligible: false,
              hybridBlockedReasons: [
                'Package or parent container uses TransactionOption="Required" (MSDTC/distributed transaction).'
              ]
            },
            findings: [],
            nodeTiers: { '{WIN-LEAF}': 'windowsRequired' },
            truncated: false,
            elapsedMs: 5
          }
        }
        return {
          packageXmlBase64: Buffer.from('<DTS:Executable />').toString('base64'),
          packageName: 'HybridGuard.dtsx'
        }
      })
    }

    const fakeHybridProvider = {
      targetId: 'hybrid:remote:win-01',
      kind: 'hybridSplit' as const,
      label: 'Hybrid Split (Local .NET + WIN-01)',
      shortLabel: 'Hybrid (WIN-01)',
      remoteHostLabel: 'WIN-01',
      supported: true
    }

    const svc = new SsisExecutionService({
      session: fakeSession as never,
      trust: { isTrusted: async () => true },
      client: {
        supported: true,
        getActiveRuns: () => [],
        start: startMock,
        resume: vi.fn(),
        stop: vi.fn(),
        reset: vi.fn()
      } as never,
      router: {
        resolveProvider: () => fakeHybridProvider as never,
        resolveExecutableProvider: () => fakeHybridProvider as never
      }
    })

    const res = await svc.start({ packageId: 'pkg-1', scope: 'package' })
    expect(res.supported).toBe(false)
    if (!res.supported) {
      expect(res.message).toContain('TransactionOption="Required"')
      expect(res.message).toContain('Remote Windows')
    }
    expect(startMock).not.toHaveBeenCalled()
  })
})

describe('PR 8F-1 — Live Hybrid UI Badges (ExecutionOutputLog, ExecutionTimelineDock, RunBar)', () => {
  it('renders [Remote: <host>] and Local .NET badge pills in Grouped and Flat Output Log', () => {
    const entries: ExecutionOutputLogEntry[] = [
      {
        seq: 1,
        timestamp: '2026-12-06T12:00:00.000Z',
        level: 'info',
        source: 'Prepare Staging',
        nodeId: '{LOCAL-1}',
        message: 'Staging table truncated on Local .NET',
        hostOrigin: 'Local .NET'
      },
      {
        seq: 2,
        timestamp: '2026-12-06T12:00:01.000Z',
        level: 'info',
        source: 'Load Excel Forecast',
        nodeId: '{WIN-LEAF}',
        message: 'Read 12,400 rows via Microsoft.ACE.OLEDB.16.0',
        hostOrigin: 'Remote: WIN-ETL-01'
      }
    ]

    const host = mount(createElement(ExecutionOutputLog, {
      entries,
      packageName: 'DailyWarehouseLoad.dtsx',
      status: 'succeeded',
      errorCount: 0,
      warningCount: 0,
      droppedCount: 0,
      onClear: () => {}
    }))

    const badges = Array.from(host.querySelectorAll('[data-testid="ssis-exec-host-origin-badge"]')).map(el => el.textContent?.trim())
    expect(badges).toContain('Local .NET')
    expect(badges).toContain('[Remote: WIN-ETL-01]')

    // Toggle to Flat mode and verify per-entry host-origin pills render too.
    const flatBtn = Array.from(host.querySelectorAll('button[role="radio"]'))
      .find(b => b.textContent?.trim() === 'Flat') as HTMLButtonElement
    expect(flatBtn).toBeTruthy()
    act(() => { flatBtn.click() })
    const entryBadges = Array.from(host.querySelectorAll('[data-testid="ssis-exec-entry-host-origin"]')).map(el => el.textContent?.trim())
    expect(entryBadges).toContain('Local .NET')
    expect(entryBadges).toContain('[Remote: WIN-ETL-01]')
  })

  it('renders Hybrid Split source badge and Local .NET / Remote: <host> pills on Gantt rows while preserving metrics', () => {
    const spans: SsisExecutionSpan[] = [
      {
        spanId: 'sp-seq',
        nodeId: 'seq-main',
        executableId: 'seq-main',
        executableName: 'Seq_Warehouse',
        executablePath: 'Package\\Seq_Warehouse',
        kind: 'Sequence',
        status: 'succeeded',
        startedAtMs: 0,
        endedAtMs: 2500,
        durationMs: 2500,
        iterationIndex: 1,
        hostOrigin: 'Local .NET'
      },
      {
        spanId: 'sp-sql',
        nodeId: 'sql-prep',
        parentNodeId: 'seq-main',
        executableId: 'sql-prep',
        executableName: 'Prepare Staging',
        executablePath: 'Package\\Seq_Warehouse\\Prepare Staging',
        kind: 'ExecuteSql',
        status: 'succeeded',
        startedAtMs: 20,
        endedAtMs: 520,
        durationMs: 500,
        iterationIndex: 1,
        hostOrigin: 'Local .NET'
      },
      {
        spanId: 'sp-excel',
        nodeId: 'df-excel',
        parentNodeId: 'seq-main',
        executableId: 'df-excel',
        executableName: 'Load Excel Forecast',
        executablePath: 'Package\\Seq_Warehouse\\Load Excel Forecast',
        kind: 'DataFlow',
        status: 'succeeded',
        startedAtMs: 520,
        endedAtMs: 2450,
        durationMs: 1930,
        iterationIndex: 1,
        rowsProcessed: 48_250,
        rowsPerSec: 25_000,
        hostOrigin: 'Remote: WIN-ETL-01'
      }
    ]

    const snap = buildLocalPerfSnapshot({
      packageId: 'pkg-1',
      runId: 'hyb-perf-1',
      packageName: 'DailyWarehouseLoad.dtsx',
      status: 'succeeded',
      elapsedMs: 2500,
      spans,
      nodeStats: [],
      spansTruncated: false,
      totalSpanCount: spans.length
    })

    // Also verify buildLiveLocalPerfSnapshot preserves hostOrigin.
    const liveSnap = buildLiveLocalPerfSnapshot({
      packageId: 'pkg-1',
      runId: 'hyb-perf-live',
      packageName: 'DailyWarehouseLoad.dtsx',
      status: 'running',
      startedAtMs: Date.now() - 1000,
      nowMs: Date.now(),
      nodeStatuses: [
        {
          nodeId: 'df-excel',
          executableName: 'Load Excel Forecast',
          kind: 'DataFlow',
          status: 'running',
          startedAtMs: 500,
          hostOrigin: 'Remote: WIN-ETL-01'
        }
      ]
    })
    expect(liveSnap.spans[0]?.hostOrigin).toBe('Remote: WIN-ETL-01')

    const host = mount(createElement(ExecutionTimelineDock, {
      snapshot: snap,
      selectedNodeId: null,
      heatMapEnabled: false,
      onToggleHeatMap: () => {},
      onSelectNode: () => {},
      onOpenImportSsisDb: () => {},
      onClear: () => {}
    }))

    expect(host.querySelector('.ssis-gantt-source-badge')?.textContent).toContain('Hybrid Split')
    const pills = Array.from(host.querySelectorAll('[data-testid="ssis-gantt-host-origin-pill"]')).map(el => el.textContent?.trim())
    expect(pills).toContain('Local .NET')
    expect(pills).toContain('Remote: WIN-ETL-01')
    // Existing Gantt metrics preserved
    expect(host.textContent).toContain('Critical Path:')
    expect(host.textContent).toContain('Peak Parallelism:')
    expect(host.textContent).toContain('25.0k/s')
  })

  it('renders Hybrid Split pill in RunBar when hybridSplit target is selected', () => {
    const targets: SsisExecutionTargetsSnapshot = {
      selectedTargetId: 'hybrid:remote:win-etl-01',
      resolvedTargetId: 'hybrid:remote:win-etl-01',
      targets: [
        {
          targetId: 'hybrid:remote:win-etl-01',
          kind: 'hybridSplit',
          label: 'Hybrid Split (Local .NET + WIN-ETL-01)',
          shortLabel: 'Hybrid (WIN-ETL-01)',
          description: 'Task-level hybrid split',
          available: true,
          capabilities: makeCaps({ targetId: 'hybrid:remote:win-etl-01', kind: 'hybridSplit' })
        }
      ]
    }

    const host = mount(createElement(RunBar, {
      status: 'running',
      startedAtMs: Date.now() - 1200,
      selectedCount: 0,
      pauseAtStart: false,
      outputOpen: true,
      errorCount: 0,
      warningCount: 0,
      onRunPackage: () => {},
      onRunSelected: () => {},
      onTogglePauseAtStart: () => {},
      onStop: () => {},
      onToggleOutput: () => {},
      executionTargets: targets,
      portabilityReport: null,
      portabilityLoading: false,
      onSelectTarget: () => {},
      onTogglePortability: () => {}
    }))

    expect(host.textContent).toContain('Hybrid (WIN-ETL-01)')
    expect(host.textContent).toContain('Hybrid Split')
    expect(host.querySelector('button[aria-label="Pause at Start"]')?.getAttribute('title')).toBe('Pause before the first task for debugger attach (Hybrid Split (Local .NET + WIN-ETL-01))')
  })
})
