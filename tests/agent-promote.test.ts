// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { uncategorizedCategory, type AgentJobDocumentModel } from '../src/shared/actions/agent-job'
import { platformSubsystems } from '../src/shared/agent/catalog'
import { copyScheduleChoice, createFromCompare, jobCopySource, withCopyScheduleChoice } from '../src/shared/agent/create-from'
import { flowChecks, stepsFlow } from '../src/shared/agent/flow'
import {
  buildPromoteDraft, buildPromoteUpdateDraft, diffAgentJobs, formatJobDiffSummary, insertKeptDestinationStep, runPromotePreflight, suggestedPromoteJobName,
  type PromoteContext
} from '../src/shared/agent/job-promote'
import { maxPickerDescribeConcurrency } from '../src/renderer/src/agent/JobDiffService'
import JobDiffDocument from '../src/renderer/src/agent/JobDiffDocument'
import JobDocument from '../src/renderer/src/agent/JobDocument'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { modifiedPane } from './fixtures/diff-pane'
import { stylesheetRules } from './fixtures/css-rules'
import { connectionInfo, manualTimers, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

async function mount(workbench: Workbench, element: ReturnType<typeof createElement>): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: element })) })
  cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
  return host
}

function makeJobModel(overrides: Partial<AgentJobDocumentModel> = {}, jobPatch: Partial<NonNullable<AgentJobDocumentModel['job']>> = {}): AgentJobDocumentModel {
  return {
    job: {
      jobId: '11111111-1111-1111-1111-111111111111',
      name: 'Nightly ETL',
      enabled: true,
      description: 'Nightly warehouse refresh',
      category: 'Data Collector',
      owner: 'sa',
      emailLevel: 2,
      emailOperator: 'DBA OnCall',
      pageLevel: 0,
      pageOperator: '',
      netSendLevel: 0,
      netSendOperator: '',
      eventLogLevel: 2,
      deleteLevel: 0,
      created: '2026-01-01T00:00:00',
      modified: '2026-11-20T02:00:00.000',
      version: 4,
      startStepId: 1,
      ...jobPatch
    },
    login: 'sa',
    sysadmin: true,
    platform: 'windows',
    categories: [uncategorizedCategory, 'Data Collector'],
    owners: ['sa', 'CONTOSO\\etl'],
    operators: [
      { name: 'DBA OnCall', enabled: true, email: true, pager: true, netSend: false, pagerDays: 127, weekday: { start: 0, end: 235959 }, saturday: { start: 0, end: 235959 }, sunday: { start: 0, end: 235959 } }
    ],
    proxies: [
      { id: 7, name: 'ETL_Proxy', enabled: true, identity: 'CONTOSO\\svc_etl', subsystems: ['PowerShell', 'CmdExec', 'SSIS'] }
    ],
    databases: ['master', 'SalesDW', 'StagingDB'],
    subsystems: [...platformSubsystems.windows],
    steps: [
      {
        id: 1, name: 'Truncate Stage', subsystem: 'TSQL', databaseName: 'StagingDB',
        command: 'TRUNCATE TABLE dbo.StageOrders;', onSuccessAction: 3, onFailAction: 2, retryAttempts: 1, retryInterval: 5, flags: 0, proxyId: 0
      },
      {
        id: 2, name: 'Run PowerShell Export', subsystem: 'PowerShell', databaseName: '',
        command: 'Export-Csv -Path C:\\exports\\orders.csv', onSuccessAction: 3, onFailAction: 2, retryAttempts: 0, retryInterval: 0, flags: 0, proxyId: 7
      },
      {
        id: 3, name: 'Run SSIS Load', subsystem: 'SSIS', databaseName: '',
        command: String.raw`/ISSERVER "\"\SSISDB\Finance\Warehouse\Load.dtsx\"" /SERVER "\"localhost\"" /CALLERINFO SQLAGENT /REPORTING E`,
        onSuccessAction: 1, onFailAction: 2, retryAttempts: 0, retryInterval: 0, flags: 0, proxyId: 7
      }
    ],
    schedules: [
      {
        id: 10, name: 'Nightly 02:00', enabled: true, jobCount: 1, owner: 'sa', version: 1, modified: '2026-11-01T00:00:00.000',
        freqType: 4, freqInterval: 1, freqSubdayType: 1, freqSubdayInterval: 0, freqRelativeInterval: 0, freqRecurrenceFactor: 1,
        activeStartDate: 20260101, activeEndDate: 99991231, activeStartTime: 20000, activeEndTime: 235959
      }
    ],
    alerts: [
      { id: 1, name: 'High Severity Error', enabled: true, severity: 19, messageId: 0 }
    ],
    alertsEditable: true,
    mail: { checked: true, xps: true, profiles: 1, sysadmin: true, useDatabaseMail: true, agentProfile: 'OpsMail' },
    ...overrides
  }
}

function makeDestinationShell(platform: 'windows' | 'linux' | 'managedInstance', overrides: Partial<AgentJobDocumentModel> = {}): AgentJobDocumentModel {
  return {
    login: 'sa',
    sysadmin: true,
    platform,
    categories: [uncategorizedCategory],
    owners: ['sa'],
    operators: [],
    proxies: platform === 'managedInstance' ? undefined : [],
    databases: ['master', 'msdb'],
    subsystems: [...platformSubsystems[platform]],
    jobs: [],
    steps: [],
    alertsEditable: platform === 'windows',
    mail: { checked: false, sysadmin: true },
    ...overrides
  }
}

const headerVerb = (host: HTMLElement, label: string) => [...host.querySelectorAll<HTMLButtonElement>('.document-header button')].find(button => button.textContent === label)!

describe('QOL-20 Cross-server Job Diff normalization & summary', () => {
  it('reports identical when two described jobs match across line endings and proxy IDs', () => {
    const left = makeJobModel()
    const right = makeJobModel({
      // Different proxy numeric ID (42 vs 7), same proxy name => identical!
      proxies: [{ id: 42, name: 'ETL_Proxy', enabled: true, subsystems: ['PowerShell', 'CmdExec', 'SSIS'] }],
      steps: left.steps.map(step => ({
        ...step,
        command: (step.command ?? '').replace(/\n/g, '\r\n'),
        ...(step.proxyId === 7 ? { proxyId: 42 } : {})
      }))
    })
    const diff = diffAgentJobs(left, right)
    expect(diff.identical).toBe(true)
    expect(diff.totalDifferences).toBe(0)
    expect(formatJobDiffSummary('DEV / Nightly ETL', 'PROD / Nightly ETL', diff)).toContain('Identical (0 differences)')
  })

  it('detects General, Step command/metadata/moved/added/removed, Schedule, Notification, and Alert diffs', () => {
    const left = makeJobModel()
    const right = makeJobModel({
      steps: [
        { ...left.steps[0]!, command: 'TRUNCATE TABLE dbo.StageOrders_V2;', databaseName: 'SalesDW' },
        // Step 2 removed on right; Step 3 moved to step 2 on right; new Step 3 added on right
        { ...left.steps[2]!, id: 2 },
        { id: 3, name: 'Update Stats', subsystem: 'TSQL', databaseName: 'SalesDW', command: 'EXEC sp_updatestats;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ],
      schedules: [
        { ...left.schedules![0]!, activeStartTime: 30000, enabled: false }
      ],
      alerts: []
    }, { enabled: false, owner: 'CONTOSO\\etl', emailLevel: 3 })

    const diff = diffAgentJobs(left, right)
    expect(diff.identical).toBe(false)
    expect(diff.generalDifferences).toBe(2) // enabled, owner
    expect(diff.notificationDifferences).toBe(1) // email
    expect(diff.alertDifferences).toBe(1) // High Severity Error leftOnly
    expect(diff.scheduleDifferences).toBe(1) // Nightly 02:00 modified
    expect(diff.stepDifferences).toBe(4) // step 1 modified, step 2 leftOnly, step 3 moved, Update Stats rightOnly

    const truncStep = diff.steps.find(s => s.left?.name === 'Truncate Stage')!
    expect(truncStep.status).toBe('modified')
    expect(truncStep.commandChanged).toBe(true)
    expect(truncStep.monacoLanguage).toBe('sql')
    expect(truncStep.metadataRows.find(r => r.id === 'database')?.changed).toBe(true)

    const psStep = diff.steps.find(s => s.left?.name === 'Run PowerShell Export')!
    expect(psStep.status).toBe('leftOnly')
    expect(psStep.monacoLanguage).toBe('powershell')

    const ssisStep = diff.steps.find(s => s.left?.name === 'Run SSIS Load')!
    expect(ssisStep.moved).toBe(true)
    expect(ssisStep.title).toContain('Step 3 → 2')

    const addedStep = diff.steps.find(s => s.right?.name === 'Update Stats')!
    expect(addedStep.status).toBe('rightOnly')

    const summary = formatJobDiffSummary('DEV / Nightly ETL', 'PROD / Nightly ETL', diff)
    expect(summary).toContain('## General')
    expect(summary).toContain('## Steps')
    expect(summary).toContain('## Schedules')
    expect(summary).toContain('## Notifications & Alerts')
    expect(summary).toContain('Update Stats')
  })
})

describe('QOL-20 Copy Job to Server & Destination Preflight (platformSubsystems + missing dependencies)', () => {
  it('flags PowerShell, CmdExec, and SSIS as blocking errors on Linux strictly via platformSubsystems', () => {
    const source = makeJobModel({
      steps: [
        { id: 1, name: 'SQL Step', subsystem: 'TSQL', databaseName: 'StagingDB', command: 'SELECT 1;', proxyId: 0 },
        { id: 2, name: 'PS Step', subsystem: 'PowerShell', command: 'Get-Date', proxyId: 7 },
        { id: 3, name: 'Cmd Step', subsystem: 'CmdExec', command: 'dir', proxyId: 0 },
        { id: 4, name: 'SSIS Step', subsystem: 'SSIS', command: String.raw`/ISSERVER "\"\SSISDB\F\P\Pkg.dtsx\"" /CALLERINFO SQLAGENT /REPORTING E`, proxyId: 7 }
      ]
    })
    const linuxDest = makeDestinationShell('linux')
    const { draft, sourceProxyNames } = buildPromoteDraft(source, linuxDest)
    expect(draft.enabled).toBe(false)
    expect(draft.schedules.every(s => s.id === undefined)).toBe(true)

    const context: PromoteContext = {
      sourceConnectionId: 'c-win',
      sourceServer: 'WIN-SQL01',
      sourcePlatform: 'windows',
      sourceJobName: 'Nightly ETL',
      sourceModel: source,
      sourceProxyNames
    }
    const report = runPromotePreflight({ context, destination: linuxDest, draft })

    expect(report.ready).toBe(false)
    const subsystemErrors = report.findings.filter(f => f.category === 'subsystem' && f.severity === 'error')
    expect(subsystemErrors.map(f => f.missingName)).toEqual(['PowerShell', 'CmdExec', 'SSIS'])
    // Linux lacks eventLogNotifications & alerts, plus StagingDB / DBA OnCall / Data Collector / ETL_Proxy are missing
    expect(report.findings.some(f => f.category === 'database' && f.missingName === 'StagingDB')).toBe(true)
    expect(report.findings.some(f => f.category === 'operator' && f.missingName === 'DBA OnCall')).toBe(true)
    expect(report.findings.some(f => f.category === 'category' && f.missingName === 'Data Collector')).toBe(true)
    expect(report.findings.some(f => f.category === 'proxy' && f.missingName === 'ETL_Proxy')).toBe(true)
    expect(report.findings.some(f => f.category === 'platform' && f.notifyKind === 'eventLog')).toBe(true)
    expect(report.findings.some(f => f.category === 'alerts' && f.severity === 'warning')).toBe(true)
  })

  it('flags CmdExec & PowerShell as blocking errors on Azure SQL MI, allows SSIS, and flags proxies/alerts/CPU-idle', () => {
    const source = makeJobModel({
      schedules: [{
        id: 20, name: 'CPU Idle', enabled: true, jobCount: 1, freqType: 128, freqInterval: 0,
        freqSubdayType: 0, freqSubdayInterval: 0, freqRelativeInterval: 0, freqRecurrenceFactor: 0,
        activeStartDate: 20260101, activeEndDate: 99991231, activeStartTime: 0, activeEndTime: 235959
      }]
    })
    const miDest = makeDestinationShell('managedInstance', {
      databases: ['master', 'StagingDB'],
      categories: [uncategorizedCategory, 'Data Collector'],
      operators: [{ name: 'DBA OnCall', enabled: true, email: true, pager: false, netSend: false, pagerDays: 0, weekday: { start: 0, end: 235959 }, saturday: { start: 0, end: 235959 }, sunday: { start: 0, end: 235959 } }]
    })
    const { draft, sourceProxyNames } = buildPromoteDraft(source, miDest)
    const context: PromoteContext = {
      sourceConnectionId: 'c-win',
      sourceServer: 'WIN-SQL01',
      sourcePlatform: 'windows',
      sourceJobName: 'Nightly ETL',
      sourceModel: source,
      sourceProxyNames
    }
    const report = runPromotePreflight({
      context,
      destination: miDest,
      draft,
      ssisPackages: { 'Finance\\Warehouse\\Load.dtsx': { state: 'missing', reason: 'Project not deployed' } }
    })

    expect(report.ready).toBe(false)
    // PowerShell blocked on MI, SSIS allowed on MI!
    const subsystemErrors = report.findings.filter(f => f.category === 'subsystem')
    expect(subsystemErrors).toHaveLength(1)
    expect(subsystemErrors[0]!.missingName).toBe('PowerShell')
    // SSISDB package missing warning reported on MI
    expect(report.findings.some(f => f.category === 'ssis' && f.severity === 'warning' && f.message.includes('Project not deployed'))).toBe(true)
    // Proxies unsupported error on MI (blocking until explicitly accepted)
    expect(report.findings.some(f => f.category === 'platform' && f.severity === 'error' && f.title.includes('Agent Proxies are not supported'))).toBe(true)
    // CPU Idle schedule blocked on MI
    expect(report.findings.some(f => f.category === 'schedule' && f.severity === 'error')).toBe(true)
  })

  it('remaps matching destination proxies by name and passes preflight cleanly on compatible Windows server', () => {
    const source = makeJobModel({ alerts: [] })
    const winDest = makeDestinationShell('windows', {
      databases: ['master', 'StagingDB', 'SalesDW'],
      categories: [uncategorizedCategory, 'Data Collector'],
      operators: [{ name: 'DBA OnCall', enabled: true, email: true, pager: false, netSend: false, pagerDays: 0, weekday: { start: 0, end: 235959 }, saturday: { start: 0, end: 235959 }, sunday: { start: 0, end: 235959 } }],
      proxies: [{ id: 99, name: 'ETL_Proxy', enabled: true, subsystems: ['PowerShell', 'SSIS'] }],
      jobs: ['Other Job']
    })
    const { draft, sourceProxyNames } = buildPromoteDraft(source, winDest)
    expect(draft.steps.steps[1]!.proxyId).toBe(99)
    expect(draft.steps.steps[2]!.proxyId).toBe(99)

    const context: PromoteContext = {
      sourceConnectionId: 'c-dev',
      sourceServer: 'DEV-SQL',
      sourcePlatform: 'windows',
      sourceJobName: 'Nightly ETL',
      sourceModel: source,
      sourceProxyNames
    }
    const report = runPromotePreflight({
      context,
      destination: winDest,
      draft,
      ssisPackages: { 'Finance\\Warehouse\\Load.dtsx': { state: 'found' } }
    })
    expect(report.ready).toBe(true)
    expect(report.blockingCount).toBe(0)
    expect(report.warningCount).toBe(0)
    expect(report.findings).toEqual([])
  })

  it('detects destination job name collisions and suggests unique copy names', () => {
    expect(suggestedPromoteJobName('Nightly ETL', ['Nightly ETL'])).toBe('Nightly ETL (Copy)')
    expect(suggestedPromoteJobName('Nightly ETL', ['Nightly ETL', 'Nightly ETL (Copy)'])).toBe('Nightly ETL (Copy 2)')

    const source = makeJobModel({ steps: [{ id: 1, name: 'S1', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', proxyId: 0 }], alerts: [] }, { category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const dest = makeDestinationShell('windows', { jobs: ['Nightly ETL'] })
    const { draft, sourceProxyNames } = buildPromoteDraft(source, dest)
    const report = runPromotePreflight({
      context: { sourceConnectionId: 'c1', sourceServer: 'DEV', sourcePlatform: 'windows', sourceJobName: 'Nightly ETL', sourceModel: source, sourceProxyNames },
      destination: dest,
      draft
    })
    expect(report.ready).toBe(false)
    expect(report.findings.some(f => f.category === 'name' && f.severity === 'error')).toBe(true)
  })
})

describe('QOL-20 JobDiffDocument & Copy Job to Server UI workflows', () => {
  it('opens JobDiffDocument, swaps sides, copies diff summary, and hands off Update Right Job for same-name jobs with Production confirmation and STALE guard', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c-dev'), server: 'DEV-SQL', displayName: 'DEV-SQL', environment: 'Development', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-prod'), server: 'PROD-SQL', displayName: 'PROD-SQL', environment: 'Production', engineEdition: 3 })

    const devModel = makeJobModel({ alerts: [] })
    const prodModel = makeJobModel({
      steps: [
        { ...devModel.steps[0]!, command: 'TRUNCATE TABLE dbo.StageOrders_Old;' },
        { ...devModel.steps[1]!, proxyId: 55 },
        { ...devModel.steps[2]!, proxyId: 55 }
      ],
      proxies: [{ id: 55, name: 'ETL_Proxy', enabled: true, subsystems: ['PowerShell', 'SSIS'] }],
      databases: ['master', 'StagingDB'],
      jobs: ['Nightly ETL', 'Existing Job'],
      alerts: []
    }, { enabled: false, jobId: '22222222-2222-2222-2222-222222222222', version: 9 })
    const prodDestShell = makeDestinationShell('windows', {
      databases: ['master', 'StagingDB'],
      categories: [uncategorizedCategory, 'Data Collector'],
      operators: [{ name: 'DBA OnCall', enabled: true, email: true, pager: false, netSend: false, pagerDays: 0, weekday: { start: 0, end: 235959 }, saturday: { start: 0, end: 235959 }, sunday: { start: 0, end: 235959 } }],
      proxies: [{ id: 55, name: 'ETL_Proxy', enabled: true, subsystems: ['PowerShell', 'SSIS'] }],
      // Realistic server state: PROD already holds the compared job "Nightly ETL".
      jobs: ['Nightly ETL', 'Existing Job']
    })

    fixture.api.describeObject.mockImplementation(async req => {
      if (req.dialog === 'agentJob' && req.target.kind === 'agent') {
        return { ok: true, value: { agentJobDocument: req.connectionId === 'c-prod' ? prodDestShell : makeDestinationShell('windows', { jobs: ['Nightly ETL'] }), elapsedMs: 1 } }
      }
      return { ok: true, value: { agentJobDocument: req.connectionId === 'c-prod' ? prodModel : devModel, elapsedMs: 1 } }
    })
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: { view: 'package', parameters: [] } as never, elapsedMs: 1 } })
    fixture.api.executeObjectAction.mockResolvedValue({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })

    const diffId = fixture.jobDiff.openDiff({ connectionId: 'c-dev', jobName: 'Nightly ETL' }, { connectionId: 'c-prod', jobName: 'Nightly ETL' })
    await settled()

    const diffHost = await mount(fixture as unknown as Workbench, createElement(JobDiffDocument, { documentId: diffId }))
    expect(diffHost.textContent).toContain('DEV-SQL')
    expect(diffHost.textContent).toContain('PROD-SQL')
    expect(diffHost.textContent).toContain('2 differences')
    // The header of every Agent document: where the job is, its name once, and one row of verbs.
    expect([...diffHost.querySelectorAll('.document-crumb')].map(crumb => crumb.textContent)).toEqual(['DEV-SQL and PROD-SQL', 'SQL Server Agent', 'Jobs'])
    expect([diffHost.querySelector('.document-title')?.textContent, diffHost.querySelector('.document-subtitle')?.textContent]).toEqual(['Nightly ETL', 'Job Comparison'])
    // The writing verb keeps the room of its longer words, so the verbs before it stay put whichever it says.
    expect(headerVerb(diffHost, 'Update Right Job…').dataset.reserve).toBe('Copy Job to Right Server…')
    // Two jobs with different names are both in the title.
    const pairId = fixture.jobDiff.openDiff({ connectionId: 'c-dev', jobName: 'Nightly ETL' }, { connectionId: 'c-prod', jobName: 'Weekly ETL' })
    await settled()
    const pairHost = await mount(fixture as unknown as Workbench, createElement(JobDiffDocument, { documentId: pairId }))
    expect(pairHost.querySelector('.document-title')?.textContent).toBe('Nightly ETL and Weekly ETL')
    expect(headerVerb(pairHost, 'Copy Job to Right Server…').dataset.reserve).toBe('Copy Job to Right Server…')

    // Copy Diff Summary writes structured diff text to clipboard
    await act(async () => {
      headerVerb(diffHost, 'Copy Diff Summary').click()
      await settled()
    })
    expect(fixture.api.writeClipboardText).toHaveBeenCalledWith(expect.stringContaining('# SQL Server Agent Job Diff'))

    // Switch to Steps tab and inspect step command diff fallback
    const stepsTab = [...diffHost.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(el => el.textContent?.includes('Steps'))!
    await act(async () => {
      stepsTab.click()
      await settled()
    })
    expect(diffHost.textContent).toContain('Truncate Stage')
    expect(diffHost.textContent).toContain('Step command diff')

    // Swap sides flips Left and Right
    await act(async () => {
      headerVerb(diffHost, 'Swap Sides').click()
      await settled()
    })
    expect(fixture.jobDiff.view(diffId)?.left.target.serverLabel).toBe('PROD-SQL')
    // Swap back so DEV is Left and PROD is Right
    await act(async () => {
      headerVerb(diffHost, 'Swap Sides').click()
      await settled()
    })

    // Same-name job exists on PROD -> action offers "Update Right Job…" (not a colliding New Job!)
    const updateBtn = headerVerb(diffHost, 'Update Right Job…')
    expect(updateBtn).not.toBeNull()
    expect(updateBtn.disabled).toBe(false)
    await act(async () => {
      updateBtn.click()
      await settled()
    })

    const promoteDocId = fixture.documents.getSnapshot().activeId!
    expect(promoteDocId).not.toBe(diffId)
    expect(fixture.jobDocuments.get(promoteDocId)?.promote?.mode).toBe('update')
    expect(fixture.jobDocuments.get(promoteDocId)?.promote?.sourceServer).toBe('DEV-SQL')
    expect(fixture.jobDocuments.get(promoteDocId)?.server).toBe('PROD-SQL')

    const jobHost = await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: promoteDocId }))
    expect(jobHost.textContent).toContain('Destination Preflight')
    expect(jobHost.textContent).toContain('All checks passed')

    // Attempting Save on Production triggers Production confirmation modal (does NOT execute yet!)
    await act(async () => {
      await fixture.jobDocuments.save(promoteDocId)
      await settled()
    })
    expect(fixture.api.executeObjectAction).not.toHaveBeenCalled()
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.textContent).toContain('Update Job on Production')

    // Confirming executes actions.execute (`agentJob` update with jobId identity and version STALE guard) on PROD-SQL!
    const confirmBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Update on Production')!
    await act(async () => {
      confirmBtn.click()
      await settled()
    })
    expect(fixture.api.executeObjectAction).toHaveBeenCalledWith(expect.objectContaining({
      action: 'agentJob',
      connectionId: 'c-prod',
      target: { kind: 'agentJob', name: 'Nightly ETL' },
      agentIdentity: { jobId: '22222222-2222-2222-2222-222222222222' },
      agentJob: expect.objectContaining({ version: 9 })
    }))
  })

  it('shows the step commands in the layout its switch says at any width, and drops the overview slider while the command fits', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c-dev'), server: 'DEV-SQL', displayName: 'DEV-SQL', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-prod'), server: 'PROD-SQL', displayName: 'PROD-SQL', engineEdition: 3 })
    fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentJobDocument: makeJobModel(), elapsedMs: 1 } }))
    const created: Record<string, unknown>[] = [], updates: Record<string, unknown>[] = [], hosts: HTMLElement[] = []
    const modified = modifiedPane()
    const monaco = {
      ...fixture.monaco, Uri: { parse: (value: string) => ({ toString: () => value }) },
      editor: {
        ...fixture.monaco.editor,
        createDiffEditor: (host: HTMLElement, options: Record<string, unknown>) => {
          hosts.push(host); created.push(options)
          return { createViewModel: () => ({ dispose() {} }), setModel() {}, updateOptions: (next: Record<string, unknown>) => { updates.push(next) }, getModifiedEditor: () => modified.editor, getOriginalEditor: () => ({ updateOptions() {} }), dispose() {} }
        },
        createModel: (text: string) => ({ getValue: () => text, setValue() {}, updateOptions() {}, isDisposed: () => false, dispose() {} })
      }
    }
    const diffId = fixture.jobDiff.openDiff({ connectionId: 'c-dev', jobName: 'Nightly ETL' }, { connectionId: 'c-prod', jobName: 'Nightly ETL' })
    await settled()
    fixture.jobDiff.setSection(diffId, 'steps')
    const host = await mount({ ...fixture, monaco } as unknown as Workbench, createElement(JobDiffDocument, { documentId: diffId }))
    expect(created[0]).toMatchObject({ renderSideBySide: true, useInlineViewWhenSpaceIsLimited: false })
    expect(hosts[0]!.hasAttribute('data-fits')).toBe(true)
    modified.resize(20)
    expect(hosts[0]!.hasAttribute('data-fits')).toBe(false)

    const layout = [...host.querySelectorAll<HTMLElement>('[role="radiogroup"]')].find(group => group.getAttribute('aria-label') === 'Command Diff Layout')!
    const options = [...layout.querySelectorAll<HTMLElement>('[role="radio"]')]
    expect(options.map(option => [option.textContent, option.getAttribute('aria-checked')])).toEqual([['Side by Side', 'true'], ['Inline', 'false']])
    await act(async () => { options[1]!.click(); await settled() })
    expect(options.map(option => option.getAttribute('aria-checked'))).toEqual(['false', 'true'])
    expect(updates.at(-1)).toMatchObject({ renderSideBySide: false })
    const rules = stylesheetRules()
    expect(rules.find(rule => rule.selector === '[data-fits] > .monaco-diff-editor .diffOverview .diffViewport')?.declarations).toEqual([{ property: 'visibility', value: 'hidden' }])
  })

  it('shows only the icons of the verbs beside the writing one in a narrow comparison, their names still read out', () => {
    const verb = '.agent-job-diff-document .document-verb:not(.outline)', narrow = stylesheetRules().filter(rule => rule.at.join() === '@container (max-width: 860px)')
    expect(narrow.find(rule => rule.selector === verb)?.declarations).toEqual(expect.arrayContaining([{ property: 'width', value: 'var(--varia-control)' }, { property: 'padding', value: '0' }]))
    const label = narrow.find(rule => rule.selector === `${verb} > .document-verb-label`)?.declarations
    expect(label).toEqual(expect.arrayContaining([{ property: 'position', value: 'absolute' }, { property: 'width', value: '1px' }, { property: 'clip-path', value: 'inset(50%)' }]))
    expect(label!.some(({ property }) => property === 'display' || property === 'visibility')).toBe(false)
  })

  it('enables Copy Job to Right Server when right job is notFound and creates a new job on destination', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c-dev'), server: 'DEV-SQL', displayName: 'DEV-SQL', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-qa'), server: 'QA-SQL', displayName: 'QA-SQL', engineEdition: 3 })

    const devModel = makeJobModel({ alerts: [] })
    const qaShell = makeDestinationShell('windows', {
      databases: ['master', 'StagingDB'],
      categories: [uncategorizedCategory, 'Data Collector'],
      operators: [{ name: 'DBA OnCall', enabled: true, email: true, pager: false, netSend: false, pagerDays: 0, weekday: { start: 0, end: 235959 }, saturday: { start: 0, end: 235959 }, sunday: { start: 0, end: 235959 } }],
      proxies: [{ id: 55, name: 'ETL_Proxy', enabled: true, subsystems: ['PowerShell', 'SSIS'] }],
      jobs: ['Other Job']
    })

    fixture.api.describeObject.mockImplementation(async req => {
      if (req.dialog === 'agentJob' && req.target.kind === 'agent') {
        return { ok: true, value: { agentJobDocument: qaShell, elapsedMs: 1 } }
      }
      if (req.connectionId === 'c-qa') {
        return { ok: true, value: { error: { code: 'NOT_FOUND', message: 'Job not found on QA-SQL.', retryable: false }, elapsedMs: 1 } }
      }
      return { ok: true, value: { agentJobDocument: devModel, elapsedMs: 1 } }
    })
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: { view: 'package', parameters: [] } as never, elapsedMs: 1 } })
    fixture.api.executeObjectAction.mockResolvedValue({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })

    const diffId = fixture.jobDiff.openDiff({ connectionId: 'c-dev', jobName: 'Nightly ETL' }, { connectionId: 'c-qa', jobName: 'Nightly ETL' })
    await settled()
    expect(fixture.jobDiff.view(diffId)?.left.status).toBe('ready')
    expect(fixture.jobDiff.view(diffId)?.right.status).toBe('notFound')

    const diffHost = await mount(fixture as unknown as Workbench, createElement(JobDiffDocument, { documentId: diffId }))
    const copyBtn = headerVerb(diffHost, 'Copy Job to Right Server…')
    expect(copyBtn).not.toBeNull()
    expect(copyBtn.disabled).toBe(false)

    await act(async () => {
      copyBtn.click()
      await settled()
    })
    const promoteDocId = fixture.documents.getSnapshot().activeId!
    expect(fixture.jobDocuments.get(promoteDocId)?.promote?.mode).toBe('create')
    expect(fixture.jobDocuments.canSave(promoteDocId)).toBe(true)
    await act(async () => {
      const saved = await fixture.jobDocuments.save(promoteDocId)
      expect(saved).toBe(true)
      await settled()
    })
    expect(fixture.api.executeObjectAction).toHaveBeenCalledWith(expect.objectContaining({
      action: 'agentJob',
      connectionId: 'c-qa',
      target: { kind: 'agent' }
    }))
  })

  it('gates Compare Job Quick-Picker via agentPlatform() and prioritizes same-name jobs on other servers', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c-dev'), server: 'DEV-SQL', displayName: 'DEV-SQL', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-stage'), server: 'STAGE-SQL', displayName: 'STAGE-SQL', engineEdition: 3 })
    // Express (4), Azure SQL DB (5), and BigQuery must be excluded by agentPlatform()!
    fixture.connect({ ...connectionInfo('c-express'), server: 'EXPRESS-SQL', displayName: 'EXPRESS-SQL', engineEdition: 4 })
    fixture.connect({ ...connectionInfo('c-azdb'), server: 'AZDB-SQL', displayName: 'AZDB-SQL', engineEdition: 5 })
    fixture.connect({ ...connectionInfo('c-bq'), server: 'bq-proj', displayName: 'bq-proj', providerId: 'bigquery' })

    fixture.api.describeObject.mockImplementation(async req => {
      if (req.connectionId === 'c-dev') return { ok: true, value: { agentJobDocument: makeDestinationShell('windows', { jobs: ['Nightly ETL', 'Cleanup'] }), elapsedMs: 1 } }
      if (req.connectionId === 'c-stage') return { ok: true, value: { agentJobDocument: makeDestinationShell('windows', { jobs: ['Nightly ETL', 'Weekly Report'] }), elapsedMs: 1 } }
      return { ok: true, value: { agentJobDocument: makeDestinationShell('windows', { jobs: ['Should Not Appear'] }), elapsedMs: 1 } }
    })

    expect(fixture.jobDiff.eligibleConnections().map(c => c.id)).toEqual(['c-dev', 'c-stage'])

    fixture.jobDiff.pickAndCompare({ connectionId: 'c-dev', jobName: 'Nightly ETL' })
    await settled()
    const snap = fixture.quickInput.getSnapshot()
    expect(snap.visible).toBe(true)
    const items = snap.rows.map(row => row.item)
    // First item must be same-name job on STAGE-SQL, grouped under 'Same job on other servers'
    expect(items[0]).toMatchObject({ label: 'Nightly ETL', group: 'Same job on other servers' })
    expect(items.some(item => item.label === 'Should Not Appear')).toBe(false)
    // Other jobs (Weekly Report on STAGE-SQL, Cleanup on DEV-SQL) are still selectable
    expect(items.some(item => item.label === 'Weekly Report')).toBe(true)
    expect(items.some(item => item.label === 'Cleanup')).toBe(true)

    // The comparison picked takes the keyboard, on its section's tab once both jobs are read.
    const focus = vi.spyOn(fixture.jobDiff, 'focus')
    let land = () => {}
    const reading = new Promise<void>(resolve => { land = resolve })
    fixture.api.describeObject.mockImplementation(async () => { await reading; return { ok: true, value: { agentJobDocument: makeJobModel(), elapsedMs: 1 } } })
    fixture.quickInput.accept(0)
    const compared = fixture.documents.active!
    expect(compared.kind).toBe('agentJobDiff')
    expect(focus.mock.calls).toEqual([[compared.id]])
    const host = await mount(fixture as unknown as Workbench, createElement(JobDiffDocument, { documentId: compared.id }))
    await act(async () => { land(); await settled() })
    expect(document.activeElement).toBe(host.querySelector('[role="tab"][aria-selected="true"]'))

    // M8: openDiff rejects non-Agent-capable connections (Express, Azure SQL DB, BigQuery)
    expect(() => fixture.jobDiff.openDiff({ connectionId: 'c-dev', jobName: 'Nightly ETL' }, { connectionId: 'c-express', jobName: 'X' }))
      .toThrow(/SQL Server Agent/)
  })

  it('H1/H2/M6/M8/L1/L3: covers promote schedule isolation, SSIS re-verification & server/envref/unparsed warnings, TSQL proxy clear, problem dedup, and scheduleSentence diff', async () => {
    const baseSched = makeJobModel().schedules![0]!
    const makeSched = (patch: Partial<typeof baseSched>) => ({ ...baseSched, ...patch })
    const baseStep = makeJobModel().steps[0]!
    const makeSt = (patch: Partial<typeof baseStep>) => ({ ...baseStep, ...patch })

    // L3: diffSchedules distinguishes Daily-every-1-day vs Weekly-Sun-Sat
    const dailySched = makeSched({ id: 1, name: 'Every Day', freqType: 4, freqInterval: 1, freqRecurrenceFactor: 0 })
    const weeklyAllDays = makeSched({ id: 2, name: 'Every Day', freqType: 8, freqInterval: 127, freqRecurrenceFactor: 1 })
    const schedDiff = diffAgentJobs(
      makeJobModel({ schedules: [dailySched] }),
      makeJobModel({ schedules: [weeklyAllDays] })
    )
    expect(schedDiff.scheduleDifferences).toBe(1)
    expect(schedDiff.schedules[0]!.rows.find(r => r.id === 'frequency')?.changed).toBe(true)

    // H2 + M6: SSIS server mismatch, server-local /ENVREFERENCE, unparsed SSIS, and TSQL proxy clearing
    const ssisSource = makeJobModel({
      proxies: [{ id: 10, name: 'CmdProxy', enabled: true, identity: 'CONTOSO\\svc_cmd', subsystems: ['CmdExec', 'SSIS'] }],
      steps: [
        makeSt({ id: 1, name: 'Run SSIS Catalog', subsystem: 'SSIS', databaseName: '', proxyId: 10, command: String.raw`/ISSERVER "\"\SSISDB\ETL\Sales\Load.dtsx\"" /SERVER "\"SRC-SQL\"" /ENVREFERENCE 42 /CALLERINFO SQLAGENT /REPORTING E` }),
        makeSt({ id: 2, name: 'Run SSIS File', subsystem: 'SSIS', databaseName: '', proxyId: 0, command: '/FILE "C:\\Packages\\Legacy.dtsx"' }),
        makeSt({ id: 3, name: 'Shell Step', subsystem: 'CmdExec', databaseName: '', proxyId: 10, command: 'echo hi' })
      ]
    })
    const winDest = makeDestinationShell('windows', {
      databases: ['AppDB', 'master'],
      proxies: []
    })
    const { draft, sourceProxyNames, sourceSsisEnvRefs } = buildPromoteDraft(ssisSource, winDest)
    const context: PromoteContext = {
      sourceConnectionId: 'c-src',
      sourceServer: 'SRC-SQL',
      sourcePlatform: 'windows',
      sourceJobName: 'Nightly ETL',
      sourceModel: ssisSource,
      sourceProxyNames,
      sourceSsisEnvRefs
    }
    const report = runPromotePreflight({
      context,
      destination: winDest,
      draft,
      destinationServer: 'DEST-SQL',
      ssisPackages: { 'ETL\\Sales\\Load.dtsx': { state: 'found' } }
    })
    expect(report.findings.some(f => f.id === 'ssis:server:s1')).toBe(true)
    expect(report.findings.some(f => f.id === 'ssis:envref:s1')).toBe(true)
    expect(report.findings.some(f => f.id === 'ssis:unparsed:s2')).toBe(true)
    expect(report.findings.some(f => f.id === 'proxy:missing:s3')).toBe(true)

    // M6: Converting proxied CmdExec step 3 to TSQL clears the proxy warning
    const convertedDraft = {
      ...draft,
      steps: {
        ...draft.steps,
        steps: draft.steps.steps.map(step => step.key === 's3' ? { ...step, subsystem: 'TSQL', proxyId: 0 } : step)
      }
    }
    const afterConvert = runPromotePreflight({
      context,
      destination: winDest,
      draft: convertedDraft,
      destinationServer: 'DEST-SQL',
      ssisPackages: { 'ETL\\Sales\\Load.dtsx': { state: 'found' } }
    })
    expect(afterConvert.findings.some(f => f.id === 'proxy:missing:s3')).toBe(false)

    // H1 + H2 (re-verify SSIS on updateStep) + M8 (deduplicate source:truncated & schedule:cpuIdle:*)
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c-src'), server: 'SRC-SQL', displayName: 'SRC-SQL', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-dst'), server: 'DEST-SQL', displayName: 'DEST-SQL', engineEdition: 8 }) // Azure SQL MI

    const srcSchedule = makeSched({ id: 1, name: 'Source Idle Sched', freqType: 128, activeStartTime: 20000 })
    const dstSharedSchedule = makeSched({ id: 1, name: 'WRONG DEST SHARED SCHEDULE', freqType: 4, activeStartTime: 90000 })
    const srcJob = makeJobModel({
      stepsTruncated: true,
      schedules: [srcSchedule],
      steps: [
        makeSt({ id: 1, name: 'Load', subsystem: 'SSIS', databaseName: '', command: String.raw`/ISSERVER "\"\SSISDB\ETL\Sales\Load.dtsx\"" /SERVER "\".\"" /CALLERINFO SQLAGENT /REPORTING E` })
      ]
    })
    const miDest = makeDestinationShell('managedInstance', {
      databases: ['AppDB', 'master'],
      jobs: []
    })
    fixture.api.describeObject.mockImplementation(async req => {
      if (req.dialog === 'agentJob' && req.target.kind === 'agent') {
        return { ok: true, value: { agentJobDocument: miDest, elapsedMs: 1 } }
      }
      if (req.dialog === 'agentSchedules') {
        return { ok: true, value: { agentSchedulesDocument: { platform: 'managedInstance', sysadmin: true, readOnly: false, schedules: [dstSharedSchedule] } as never, elapsedMs: 1 } }
      }
      return { ok: true, value: { agentJobDocument: srcJob, elapsedMs: 1 } }
    })
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: { view: 'package', parameters: [] } as never, elapsedMs: 1 } })

    const docId = fixture.jobDocuments.promoteJob('c-src', 'Nightly ETL', 'c-dst')
    await settled()

    // M8: source:truncated and schedule:cpuIdle:* must NOT be double-counted in problems()
    const probs = fixture.jobDocuments.problems(docId)
    expect(probs.filter(p => p.field === 'steps' && p.message.includes('50 steps')).length).toBe(1)
    expect(probs.filter(p => p.field === 'schedules' && p.message.toLowerCase().includes('idle')).length).toBe(1)

    // H1: setCopySchedule ignores 'share' on promote and copies from source schedules (never destination state.shared!)
    fixture.jobDocuments.setCopySchedule(docId, 1, 'share')
    expect(fixture.jobDocuments.get(docId)?.draft?.schedules.some(s => s.attached)).toBe(false)
    fixture.jobDocuments.setCopySchedule(docId, 1, 'leave')
    fixture.jobDocuments.setCopySchedule(docId, 1, 'copy')
    const copiedSched = fixture.jobDocuments.get(docId)?.draft?.schedules.find(s => !s.remove)
    expect(copiedSched?.fields.name).toContain('Source Idle Sched')
    expect(copiedSched?.fields.name).not.toContain('WRONG DEST SHARED SCHEDULE')

    // H2: Editing an SSIS step command on a Windows promote draft triggers verifyPromoteSsis for the new package
    fixture.connect({ ...connectionInfo('c-win'), server: 'WIN-DST', displayName: 'WIN-DST', engineEdition: 3 })
    const winShell = makeDestinationShell('windows', { databases: ['AppDB', 'master'], jobs: [] })
    fixture.api.describeObject.mockImplementation(async req => {
      if (req.dialog === 'agentJob' && req.target.kind === 'agent') {
        return { ok: true, value: { agentJobDocument: winShell, elapsedMs: 1 } }
      }
      return { ok: true, value: { agentJobDocument: makeJobModel({ steps: [makeSt({ id: 1, name: 'Load', subsystem: 'SSIS', databaseName: '', command: String.raw`/ISSERVER "\"\SSISDB\ETL\Sales\Load.dtsx\"" /SERVER "\".\"" /CALLERINFO SQLAGENT /REPORTING E` })] }), elapsedMs: 1 } }
    })
    const winDocId = fixture.jobDocuments.promoteJob('c-src', 'Nightly ETL', 'c-win')
    await settled()
    fixture.api.describeSsis.mockClear()
    fixture.jobDocuments.updateStep(winDocId, 's1', {
      command: String.raw`/ISSERVER "\"\SSISDB\ETL\Sales\LoadV2.dtsx\"" /SERVER "\".\"" /CALLERINFO SQLAGENT /REPORTING E`
    })
    await settled()
    expect(fixture.api.describeSsis).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'c-win',
      target: expect.objectContaining({ name: 'LoadV2.dtsx' })
    }))
  })

  it('M5 & M7: JobDiffDocument renders persistent tablist with roving arrow-key nav and PromoteProductionModal traps Tab focus', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c-dev'), server: 'DEV-SQL', displayName: 'DEV-SQL', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-prod'), server: 'PROD-SQL', displayName: 'PROD-SQL', engineEdition: 3, environment: 'Production' })

    const devModel = makeJobModel({ job: { ...makeJobModel().job!, enabled: true } })
    const prodModel = makeJobModel({ job: { ...makeJobModel().job!, enabled: false } })
    fixture.api.describeObject.mockImplementation(async req => {
      if (req.dialog === 'agentJob' && req.target.kind === 'agent') {
        return { ok: true, value: { agentJobDocument: makeDestinationShell('windows', {
          jobs: [],
          proxies: [{ id: 7, name: 'ETL_Proxy', enabled: true, subsystems: ['PowerShell', 'CmdExec', 'SSIS'] }]
        }), elapsedMs: 1 } }
      }
      return { ok: true, value: { agentJobDocument: req.connectionId === 'c-prod' ? prodModel : devModel, elapsedMs: 1 } }
    })

    const diffId = fixture.jobDiff.openDiff({ connectionId: 'c-dev', jobName: 'Nightly ETL' }, { connectionId: 'c-prod', jobName: 'Nightly ETL' })
    const diffHost = await mount(fixture as unknown as Workbench, createElement(JobDiffDocument, { documentId: diffId }))
    // M5: Subbar + tablist are rendered even while loading (zero layout shift) with disabled tabs
    const tablist = diffHost.querySelector<HTMLElement>('.agent-job-diff-tabs[role="tablist"]')!
    expect(tablist).not.toBeNull()
    await settled()
    const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    expect(tabs[0]!.tabIndex).toBe(0)
    expect(tabs[1]!.tabIndex).toBe(-1)
    await act(async () => {
      tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      await settled()
    })
    expect(fixture.jobDiff.view(diffId)?.section).toBe('steps')
    expect(tabs[1]!.tabIndex).toBe(0)
    expect(tabs[0]!.tabIndex).toBe(-1)

    // The scrollable changes, including long lists of removed steps and proxies, are inside the focus trap.
    const promoteId = fixture.jobDocuments.promoteJob('c-dev', 'Nightly ETL', 'c-prod')
    await settled()
    await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: promoteId }))
    await act(async () => {
      await fixture.jobDocuments.save(promoteId)
      await settled()
    })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button')]
    expect(buttons.map(b => b.textContent)).toEqual(['Create on Production', 'Cancel'])
    expect(document.activeElement).toBe(buttons[1])
    const details = dialog.querySelector<HTMLElement>('[role="region"][aria-label="Production job changes"]')!
    expect(details.tabIndex).toBe(0)
    // happy-dom has no layout, so expose the region and buttons to the shared focus trap.
    for (const item of [details, ...buttons]) item.getClientRects = () => [{}] as unknown as DOMRectList
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    })
    expect(document.activeElement).toBe(details)
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
    })
    expect(document.activeElement).toBe(buttons[1])
  })

  it('Round 2 H1/H2/M1/M2: destinationHost matches conn.server (with/without port), SSIS envref resolves via edit/confirm/clear, crossServer schedules never collide, and createFromCompare uses distinct source/copy proxies', async () => {
    const baseSched = makeJobModel().schedules![0]!
    const baseStep = makeJobModel().steps[0]!
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    // H1: Destination has friendly displayName "Prod ERP" while actual hostname is "prod-sql-01.corp,1433"
    fixture.connect({ ...connectionInfo('c-src'), server: 'dev-sql-01.corp', displayName: 'Dev ERP', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-dst'), server: 'prod-sql-01.corp,1433', displayName: 'Prod ERP', engineEdition: 3 })

    const srcJob = makeJobModel({
      proxies: [{ id: 1, name: 'Source_ETL_Proxy', enabled: true, identity: 'CORP\\src_etl', subsystems: ['SSIS', 'CmdExec'] }],
      schedules: [{ ...baseSched, id: 1, name: 'Source Nightly' }],
      steps: [
        {
          ...baseStep,
          id: 1,
          name: 'Run Catalog Pkg',
          subsystem: 'SSIS',
          databaseName: '',
          proxyId: 1,
          command: String.raw`/ISSERVER "\"\SSISDB\ETL\Sales\Load.dtsx\"" /SERVER "\"prod-sql-01.corp\"" /ENVREFERENCE 42 /CALLERINFO SQLAGENT /REPORTING E`
        }
      ]
    })
    const dstShell = makeDestinationShell('windows', {
      databases: ['master'],
      jobs: [],
      // M2: Same numeric proxy id=1 on destination has a DIFFERENT name; matching proxy has id=99!
      proxies: [
        { id: 1, name: 'Dest_Unrelated_Proxy', enabled: true, identity: 'CORP\\other', subsystems: ['SSIS'] },
        { id: 99, name: 'Source_ETL_Proxy', enabled: true, identity: 'CORP\\dst_etl', subsystems: ['SSIS'] }
      ]
    })

    fixture.api.describeObject.mockImplementation(async req => {
      if (req.dialog === 'agentJob' && req.target.kind === 'agent') {
        return { ok: true, value: { agentJobDocument: dstShell, elapsedMs: 1 } }
      }
      return { ok: true, value: { agentJobDocument: srcJob, elapsedMs: 1 } }
    })
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: { view: 'package', parameters: [] } as never, elapsedMs: 1 } })

    const docId = fixture.jobDocuments.promoteJob('c-src', 'Nightly ETL', 'c-dst')
    await settled()

    // H1: `/SERVER "prod-sql-01.corp"` matches `conn.server` `"prod-sql-01.corp,1433"` (NOT displayName `"Prod ERP"`), so NO ssis:server warning!
    const preflight1 = fixture.jobDocuments.promotePreflight(docId)!
    expect(preflight1.findings.some(f => f.id === 'ssis:server:s1')).toBe(false)
    // H2: Source /ENVREFERENCE 42 is flagged initially
    expect(preflight1.findings.some(f => f.id === 'ssis:envref:s1')).toBe(true)

    // H2: Editing SSIS command to destination /ENVREFERENCE 77 resolves ssis:envref:s1!
    fixture.jobDocuments.updateStep(docId, 's1', {
      command: String.raw`/ISSERVER "\"\SSISDB\ETL\Sales\Load.dtsx\"" /SERVER "\"prod-sql-01.corp\"" /ENVREFERENCE 77 /CALLERINFO SQLAGENT /REPORTING E`
    })
    expect(fixture.jobDocuments.promotePreflight(docId)!.findings.some(f => f.id === 'ssis:envref:s1')).toBe(false)

    // H2: Also verify confirmPromoteSsisEnv and clearPromoteSsisEnv on fresh promote draft
    const docId2 = fixture.jobDocuments.promoteJob('c-src', 'Nightly ETL', 'c-dst')
    await settled()
    expect(fixture.jobDocuments.promotePreflight(docId2)!.findings.some(f => f.id === 'ssis:envref:s1')).toBe(true)
    fixture.jobDocuments.confirmPromoteSsisEnv(docId2, 's1')
    expect(fixture.jobDocuments.promotePreflight(docId2)!.findings.some(f => f.id === 'ssis:envref:s1')).toBe(false)

    const docId3 = fixture.jobDocuments.promoteJob('c-src', 'Nightly ETL', 'c-dst')
    await settled()
    fixture.jobDocuments.clearPromoteSsisEnv(docId3, 's1')
    expect(fixture.jobDocuments.get(docId3)?.draft?.steps.steps[0]?.command).not.toContain('/ENVREFERENCE')
    expect(fixture.jobDocuments.promotePreflight(docId3)!.findings.some(f => f.id === 'ssis:envref:s1')).toBe(false)

    // M2: Proxy id=1 on source ("Source_ETL_Proxy") remapped to id=99 on destination ("Source_ETL_Proxy") -> compareRows shows NO bogus proxy diff!
    const compare = fixture.jobDocuments.compareRows(docId)
    expect(compare.some(row => row.field === 'Run As')).toBe(false)
    // And when user switches destination step to id=1 ("Dest_Unrelated_Proxy"), compareRows shows Source_ETL_Proxy -> Dest_Unrelated_Proxy!
    fixture.jobDocuments.updateStep(docId, 's1', { proxyId: 1 })
    const compareAfter = fixture.jobDocuments.compareRows(docId)
    expect(compareAfter.find(row => row.field === 'Run As')).toMatchObject({ source: 'Source_ETL_Proxy', copy: 'Dest_Unrelated_Proxy' })

    // M1: Attaching a destination shared schedule with the SAME numeric id=1 as source schedule id=1
    // must NOT be treated as sharing the source schedule, must NOT be deleted when toggling source schedule,
    // and must appear as a newly attached destination shared schedule in createFromCompare!
    const destSharedSched = { ...baseSched, id: 1, name: 'Dest Shared Schedule #1' }
    const draftWithDestShared = {
      ...fixture.jobDocuments.get(docId)!.draft!,
      schedules: [
        ...fixture.jobDocuments.get(docId)!.draft!.schedules,
        { key: 's:1', id: 1, attached: true as const, base: destSharedSched, fields: { ...destSharedSched } }
      ]
    }
    const sourceRecord = srcJob.schedules![0]!
    expect(copyScheduleChoice(draftWithDestShared.schedules, sourceRecord, { crossServer: true })).toBe('copy')
    const afterLeave = withCopyScheduleChoice(draftWithDestShared.schedules, srcJob.schedules!, sourceRecord, 'leave', { crossServer: true })
    // Destination shared schedule id=1 MUST survive intact!
    expect(afterLeave.some(entry => entry.id === 1 && entry.fields.name === 'Dest Shared Schedule #1')).toBe(true)
    const compareSchedRows = createFromCompare(jobCopySource(srcJob), { ...draftWithDestShared, schedules: afterLeave }, srcJob.proxies, { crossServer: true, copyProxies: dstShell.proxies })
    expect(compareSchedRows.some(row => row.group === "Schedule 'Dest Shared Schedule #1'" && row.source === '(none)' && row.copy.startsWith('Shared Dest Shared Schedule #1'))).toBe(true)

    // Round 3 M1: Leave out source schedule id=1 -> attach destination shared schedule id=1 -> copySchedule('s:1')
    // must NOT alias key to 'n:copy:1', copyScheduleChoice must stay 'leave', and compareRows must show the copy as a new schedule!
    fixture.jobDocuments.setCopySchedule(docId, 1, 'leave')
    fixture.jobDocuments.updateDraft(docId, {
      schedules: [
        ...fixture.jobDocuments.get(docId)!.draft!.schedules,
        { key: 's:1', id: 1, attached: true as const, base: destSharedSched, fields: { ...destSharedSched } }
      ]
    })
    fixture.jobDocuments.copySchedule(docId, 's:1')
    const afterCopySchedules = fixture.jobDocuments.get(docId)!.draft!.schedules
    expect(afterCopySchedules.some(entry => entry.key === 'n:copy:1')).toBe(false)
    expect(copyScheduleChoice(afterCopySchedules, sourceRecord, { crossServer: true })).toBe('leave')
    const copiedNew = afterCopySchedules.find(entry => entry.id === undefined && !entry.remove)
    expect(copiedNew?.fields.name).toContain('Dest Shared Schedule #1')
    const compareAfterCopy = fixture.jobDocuments.compareRows(docId)
    expect(compareAfterCopy.some(row => row.source === '(none)' && row.copy.startsWith(`New schedule ${copiedNew!.fields.name}`))).toBe(true)

    // Round 3 L2: Explicit port mismatch (sqlhost,1433 vs sqlhost,1434) MUST flag ssis:server warning, while matching ports pass!
    fixture.jobDocuments.updateStep(docId, 's1', {
      command: String.raw`/ISSERVER "\"\SSISDB\ETL\Sales\Load.dtsx\"" /SERVER "\"prod-sql-01.corp,1434\"" /CALLERINFO SQLAGENT /REPORTING E`
    })
    expect(fixture.jobDocuments.promotePreflight(docId)!.findings.some(f => f.id === 'ssis:server:s1')).toBe(true)
    fixture.jobDocuments.updateStep(docId, 's1', {
      command: String.raw`/ISSERVER "\"\SSISDB\ETL\Sales\Load.dtsx\"" /SERVER "\"prod-sql-01.corp,1433\"" /CALLERINFO SQLAGENT /REPORTING E`
    })
    expect(fixture.jobDocuments.promotePreflight(docId)!.findings.some(f => f.id === 'ssis:server:s1')).toBe(false)
  })

  it('PR review fixes: truncated diff never reports Identical, missing proxy blocks Save until mapped or confirmed, Convert to T-SQL removed, missing SSIS not re-described on unrelated edits, picker bounds concurrency, and Create Job Like This keeps steps-only tab dot', async () => {
    // 1. Compare respects stepsTruncated (never reports Identical when 50 matching steps are truncated)
    const steps50 = Array.from({ length: 50 }, (_, idx) => ({
      id: idx + 1, name: `Step ${idx + 1}`, subsystem: 'TSQL', databaseName: 'master',
      command: `SELECT ${idx + 1};`, onSuccessAction: 3, onFailAction: 2, proxyId: 0
    }))
    const truncLeft = makeJobModel({ steps: steps50, stepsTruncated: true })
    const truncRight = makeJobModel({ steps: steps50, stepsTruncated: true })
    const truncDiff = diffAgentJobs(truncLeft, truncRight)
    expect(truncDiff.truncated).toBe(true)
    expect(truncDiff.totalDifferences).toBe(0)
    expect(truncDiff.identical).toBe(false)
    const truncSummary = formatJobDiffSummary('DEV / Big', 'PROD / Big', truncDiff)
    expect(truncSummary).not.toContain('Identical (0 differences)')
    expect(truncSummary).toContain('truncated')

    // 2. Missing proxy on non-T-SQL step is a blocking error and refuses Save until mapped or acceptedServiceAccountKeys confirmed
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c-src'), server: 'SRC-SQL', displayName: 'SRC-SQL', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-dst'), server: 'DST-SQL', displayName: 'DST-SQL', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-lin'), server: 'LIN-SQL', displayName: 'LIN-SQL', engineEdition: 3 })

    const proxiedSource = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Run PowerShell', subsystem: 'PowerShell', databaseName: '', command: 'Get-Process', onSuccessAction: 1, onFailAction: 2, proxyId: 7 }
      ]
    })
    const dstNoProxy = makeDestinationShell('windows', {
      databases: ['master', 'StagingDB'],
      categories: [uncategorizedCategory, 'Data Collector'],
      operators: [{ name: 'DBA OnCall', enabled: true, email: true, pager: false, netSend: false, pagerDays: 0, weekday: { start: 0, end: 235959 }, saturday: { start: 0, end: 235959 }, sunday: { start: 0, end: 235959 } }],
      proxies: [],
      jobs: []
    })
    const linuxShell = makeDestinationShell('linux', { databases: ['master'], jobs: [] })
    fixture.api.describeObject.mockImplementation(async req => {
      if (req.dialog === 'agentJob' && req.target.kind === 'agent') {
        return { ok: true, value: { agentJobDocument: req.connectionId === 'c-lin' ? linuxShell : dstNoProxy, elapsedMs: 1 } }
      }
      return { ok: true, value: { agentJobDocument: proxiedSource, elapsedMs: 1 } }
    })
    fixture.api.executeObjectAction.mockResolvedValue({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })

    const proxyDocId = fixture.jobDocuments.promoteJob('c-src', 'Nightly ETL', 'c-dst')
    await settled()
    const proxyReport = fixture.jobDocuments.promotePreflight(proxyDocId)!
    expect(proxyReport.ready).toBe(false)
    expect(proxyReport.findings.find(f => f.id === 'proxy:missing:s1')?.severity).toBe('error')
    expect(fixture.jobDocuments.canSave(proxyDocId)).toBe(false)
    expect(await fixture.jobDocuments.save(proxyDocId)).toBe(false)
    expect(fixture.api.executeObjectAction).not.toHaveBeenCalled()

    // Confirming "Use Agent service account" clears the blocking error and allows Save
    fixture.jobDocuments.acceptPromoteServiceAccount(proxyDocId, 's1')
    expect(fixture.jobDocuments.promotePreflight(proxyDocId)!.ready).toBe(true)
    expect(fixture.jobDocuments.canSave(proxyDocId)).toBe(true)

    // 3. One-click "Convert to T-SQL" is NOT rendered on Linux subsystem error (must edit step or remove step)
    const linDocId = fixture.jobDocuments.promoteJob('c-src', 'Nightly ETL', 'c-lin')
    await settled()
    const linHost = await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: linDocId }))
    expect(linHost.textContent).not.toContain('Convert to T-SQL')
    expect(linHost.textContent).toContain('Edit step')
    expect(linHost.textContent).toContain('Remove step')

    // 4. Missing SSIS package is NOT re-described on unrelated /SERVER or parameter edits, but IS re-checked on package path change or explicit recheckPromoteSsis
    const ssisSrc = makeJobModel({
      alerts: [],
      steps: [{
        id: 1, name: 'Load', subsystem: 'SSIS', databaseName: '', proxyId: 0,
        command: String.raw`/ISSERVER "\"\SSISDB\ETL\Sales\Missing.dtsx\"" /SERVER "\"SRC-SQL\"" /CALLERINFO SQLAGENT /REPORTING E`
      }]
    })
    fixture.api.describeObject.mockImplementation(async req => {
      if (req.dialog === 'agentJob' && req.target.kind === 'agent') {
        return { ok: true, value: { agentJobDocument: dstNoProxy, elapsedMs: 1 } }
      }
      return { ok: true, value: { agentJobDocument: ssisSrc, elapsedMs: 1 } }
    })
    fixture.api.describeSsis.mockClear()
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { error: { code: 'NOT_FOUND', message: 'Not deployed', retryable: false }, elapsedMs: 1 } })

    const ssisDocId = fixture.jobDocuments.promoteJob('c-src', 'Nightly ETL', 'c-dst')
    await settled()
    expect(fixture.api.describeSsis).toHaveBeenCalledTimes(1)
    expect(fixture.jobDocuments.get(ssisDocId)?.promoteSsis?.['ETL\\Sales\\Missing.dtsx']?.state).toBe('missing')

    // Edit /SERVER on the same missing package -> MUST NOT call describeSsis again!
    fixture.jobDocuments.updateStep(ssisDocId, 's1', {
      command: String.raw`/ISSERVER "\"\SSISDB\ETL\Sales\Missing.dtsx\"" /SERVER "\"DST-SQL\"" /CALLERINFO SQLAGENT /REPORTING E`
    })
    await settled()
    expect(fixture.api.describeSsis).toHaveBeenCalledTimes(1)

    // Explicit Re-check DOES call describeSsis again
    await fixture.jobDocuments.recheckPromoteSsis(ssisDocId)
    expect(fixture.api.describeSsis).toHaveBeenCalledTimes(2)

    // Changing the package path DOES call describeSsis for the new package
    fixture.jobDocuments.updateStep(ssisDocId, 's1', {
      command: String.raw`/ISSERVER "\"\SSISDB\ETL\Sales\Other.dtsx\"" /SERVER "\"DST-SQL\"" /CALLERINFO SQLAGENT /REPORTING E`
    })
    await settled()
    expect(fixture.api.describeSsis).toHaveBeenCalledTimes(3)

    // 5. Compare picker bounds concurrent New Job describes to maxPickerDescribeConcurrency (4) across 8 servers
    const fleetFixture = workbenchFixture()
    cleanups.push(() => fleetFixture.dispose())
    fleetFixture.api.push(readyBackend())
    for (let i = 1; i <= 8; i++) {
      fleetFixture.connect({ ...connectionInfo(`c-f${i}`), server: `SQL-${i}`, displayName: `SQL-${i}`, engineEdition: 3 })
    }
    let inFlight = 0
    let maxInFlight = 0
    fleetFixture.api.describeObject.mockImplementation(async () => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise(resolve => setTimeout(resolve, 15))
      inFlight--
      return { ok: true, value: { agentJobDocument: makeDestinationShell('windows', { jobs: ['Nightly ETL'] }), elapsedMs: 1 } }
    })
    fleetFixture.jobDiff.pickAndCompare({ connectionId: 'c-f1', jobName: 'Nightly ETL' })
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(maxInFlight).toBeGreaterThan(0)
    expect(maxInFlight).toBeLessThanOrEqual(maxPickerDescribeConcurrency)

    // 6. Plain Create Job Like This does NOT light Changes from source tab dot for notification/schedule-only errors
    const likeSrc = makeJobModel({
      alerts: [],
      steps: [{ id: 1, name: 'S1', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', proxyId: 0 }]
    }, { emailLevel: 2, emailOperator: '' }) // notification error (operatorRequired), no general/steps error
    fixture.api.describeObject.mockImplementation(async req => {
      if (req.dialog === 'agentJob' && req.target.kind === 'agent') {
        return { ok: true, value: { agentJobDocument: dstNoProxy, elapsedMs: 1 } }
      }
      return { ok: true, value: { agentJobDocument: likeSrc, elapsedMs: 1 } }
    })
    const likeId = fixture.jobDocuments.createLike('c-src', 'Nightly ETL')
    await settled()
    const likeHost = await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: likeId }))
    const changesTab = [...likeHost.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(el => el.textContent?.includes('Changes from source'))!
    expect(changesTab).not.toBeNull()
    expect(changesTab.querySelector('.inspector-tab-dot[data-kind="problem"]')).toBeNull()

    // 7. buildPromoteUpdateDraft preserves destination name/enabled/schedules and matches steps by name
    const updDest = makeJobModel({
      steps: [{ id: 1, name: 'Run PowerShell', subsystem: 'PowerShell', command: 'Old', proxyId: 0 }]
    }, { name: 'Prod ETL', enabled: true })
    const { draft: updDraft } = buildPromoteUpdateDraft(proxiedSource, updDest)
    expect(updDraft.name).toBe('Prod ETL')
    expect(updDraft.enabled).toBe(true)
    expect(updDraft.steps.steps[0]?.from).toBe(1)
    expect(updDraft.steps.steps[0]?.command).toBe('Get-Process')
  })

  it('Adversarial fixes H2, M2, M3, L2, L3: switchPromoteToUpdate handles disconnect & canonical casing + closes superseded copy, readOnly update stays clean, and STALE reloadKeep/reloadDiscard remap/clear promote state', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c-src'), server: 'SRC-SQL', displayName: 'SRC-SQL', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-dst'), server: 'DST-SQL', displayName: 'DST-SQL', engineEdition: 3 })

    const srcJob = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Run PowerShell', subsystem: 'PowerShell', databaseName: '', command: 'Get-Process', onSuccessAction: 1, onFailAction: 2, proxyId: 7 }
      ]
    }, { name: 'nightly etl' })
    const dstShellWithCanonical = makeDestinationShell('windows', {
      databases: ['master'],
      categories: [uncategorizedCategory, 'Data Collector'],
      operators: [{ name: 'DBA OnCall', enabled: true, email: true, pager: false, netSend: false, pagerDays: 0, weekday: { start: 0, end: 235959 }, saturday: { start: 0, end: 235959 }, sunday: { start: 0, end: 235959 } }],
      proxies: [],
      jobs: ['Nightly ETL']
    })
    const dstExistingJob = makeJobModel({
      alerts: [],
      proxies: [],
      steps: [
        { id: 1, name: 'Run PowerShell', subsystem: 'PowerShell', databaseName: '', command: 'Old-Cmd', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { jobId: '33333333-3333-3333-3333-333333333333', name: 'Nightly ETL', enabled: true, version: 5 })

    fixture.api.describeObject.mockImplementation(async req => {
      if (req.dialog === 'agentJob' && req.target.kind === 'agent') {
        return { ok: true, value: { agentJobDocument: dstShellWithCanonical, elapsedMs: 1 } }
      }
      if (req.connectionId === 'c-dst') {
        return { ok: true, value: { agentJobDocument: dstExistingJob, elapsedMs: 1 } }
      }
      return { ok: true, value: { agentJobDocument: srcJob, elapsedMs: 1 } }
    })

    // H2 + L2: Open colliding Create promote draft with lowercase name 'nightly etl'
    const copyDocId = fixture.jobDocuments.promoteJob('c-src', 'nightly etl', 'c-dst')
    await settled()
    expect(fixture.jobDocuments.promotePreflight(copyDocId)?.findings.some(f => f.id === 'name:collision')).toBe(true)

    // H2: When destination disconnects, switchPromoteToUpdate must NOT throw and must surface a clean CONNECTION_LOST error
    fixture.connections.markLostBefore(2)
    expect(() => fixture.jobDocuments.switchPromoteToUpdate(copyDocId)).not.toThrow()
    expect(fixture.jobDocuments.get(copyDocId)?.error?.code).toBe('CONNECTION_LOST')

    // Reconnect c-dst -> switchPromoteToUpdate resolves canonical 'Nightly ETL', opens Update doc, and closes superseded copyDocId!
    fixture.connect({ ...connectionInfo('c-dst'), generation: 2, server: 'DST-SQL', displayName: 'DST-SQL', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-src'), generation: 2, server: 'SRC-SQL', displayName: 'SRC-SQL', engineEdition: 3 })
    const updateDocId = fixture.jobDocuments.switchPromoteToUpdate(copyDocId)
    await settled()
    expect(updateDocId).toBeDefined()
    expect(fixture.jobDocuments.get(copyDocId)).toBeUndefined()
    expect(fixture.jobDocuments.get(updateDocId!)?.target).toEqual({ kind: 'agentJob', name: 'Nightly ETL' })
    expect(fixture.jobDocuments.get(updateDocId!)?.promote?.mode).toBe('update')

    // L3: Update mode renders update-appropriate copy in JobCopyChanges
    const updHost = await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: updateDocId! }))
    expect(updHost.textContent).toContain('Nothing changes on the destination server until you save.')
    expect(updHost.textContent).toContain('Keeps the destination job\'s current enabled state by default.')

    // M2 (reloadKeep): Accept service account on s1, trigger STALE where server inserted a new step at id 1 (shifting Run PowerShell to id 2 -> key s2)
    fixture.jobDocuments.acceptPromoteServiceAccount(updateDocId!, 's1')
    const serverShifted = makeJobModel({
      alerts: [],
      proxies: [],
      steps: [
        { id: 1, name: 'Prep Step', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Run PowerShell', subsystem: 'PowerShell', databaseName: '', command: 'Old-Cmd', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { jobId: '33333333-3333-3333-3333-333333333333', name: 'Nightly ETL', enabled: true, version: 6 })
    fixture.api.executeObjectAction.mockResolvedValueOnce({
      ok: true,
      value: { steps: [], messages: [], error: { code: 'STALE', message: 'Job changed on server.', retryable: false }, elapsedMs: 1 }
    })
    fixture.api.describeObject.mockResolvedValueOnce({ ok: true, value: { agentJobDocument: serverShifted, elapsedMs: 1 } })
    await act(async () => {
      expect(await fixture.jobDocuments.save(updateDocId!)).toBe(false)
      await settled()
    })
    expect(fixture.jobDocuments.get(updateDocId!)?.stale).toBeDefined()

    await act(async () => {
      fixture.jobDocuments.reloadKeep(updateDocId!)
      await settled()
    })
    const afterKeep = fixture.jobDocuments.get(updateDocId!)!
    // Step 'Run PowerShell' moved from s1 -> s2; sourceProxyNames & acceptedServiceAccountKeys MUST remap to s2!
    expect(afterKeep.promote?.sourceProxyNames['s2']).toBe('ETL_Proxy')
    expect(afterKeep.promote?.sourceProxyNames['s1']).toBeUndefined()
    expect(afterKeep.promote?.acceptedServiceAccountKeys).toEqual(['s2'])

    // M2 (reloadDiscard): Trigger STALE again and discard -> promote/source cleared and frame leaves jobCopySection
    fixture.api.executeObjectAction.mockResolvedValueOnce({
      ok: true,
      value: { steps: [], messages: [], error: { code: 'STALE', message: 'Job changed again.', retryable: false }, elapsedMs: 1 }
    })
    fixture.api.describeObject.mockResolvedValueOnce({ ok: true, value: { agentJobDocument: serverShifted, elapsedMs: 1 } })
    await act(async () => {
      await fixture.jobDocuments.save(updateDocId!)
      await settled()
    })
    await act(async () => {
      fixture.jobDocuments.reloadDiscard(updateDocId!)
      await settled()
    })
    const afterDiscard = fixture.jobDocuments.get(updateDocId!)!
    expect(afterDiscard.promote).toBeUndefined()
    expect(afterDiscard.source).toBeUndefined()
    expect(afterDiscard.frame.section).not.toBe('changes')

    // M3: Updating a readOnly destination job must NOT overwrite draft or mark dirty, and surfaces a clean PERMISSION_DENIED error
    const readOnlyDst = makeJobModel({
      readOnly: 'Owned by sa.',
      alerts: [],
      steps: [{ id: 1, name: 'Run PowerShell', subsystem: 'PowerShell', databaseName: '', command: 'Keep-Me', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }]
    }, { jobId: '44444444-4444-4444-4444-444444444444', name: 'Locked ETL', enabled: true })
    fixture.api.describeObject.mockImplementation(async req => ({
      ok: true,
      value: { agentJobDocument: req.connectionId === 'c-dst' ? readOnlyDst : srcJob, elapsedMs: 1 }
    }))
    const roDocId = fixture.jobDocuments.promoteUpdateJob('c-src', 'nightly etl', 'c-dst', 'Locked ETL', srcJob)
    await settled()
    const roState = fixture.jobDocuments.get(roDocId)!
    expect(roState.changes).toBe(0)
    expect(fixture.documents.get(roDocId)?.dirty).toBe(false)
    expect(roState.draft?.steps.steps[0]?.command).toBe('Keep-Me')
    expect(roState.error?.code).toBe('PERMISSION_DENIED')
  })

  it('updates an open job in its own tab, but not in one whose last save could not be read back', async () => {
    const fixture = workbenchFixture({ windowsClient: true })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c-src'))
    fixture.connect(connectionInfo('c-dst'))
    const source = makeJobModel({ alerts: [] }, { description: 'From the source' }), destination = makeJobModel({ alerts: [] })
    fixture.api.describeObject.mockImplementation(async request => ({ ok: true, value: { agentJobDocument: request.connectionId === 'c-dst' ? destination : source, elapsedMs: 1 } }))
    const update = () => fixture.jobDocuments.promoteUpdateJob('c-src', 'Nightly ETL', 'c-dst', 'Nightly ETL', source)
    const open = fixture.jobDocuments.openJob('c-dst', 'Nightly ETL')
    await settled()
    fixture.jobDocuments.updateDraft(open, { description: 'Mine' })
    fixture.api.executeObjectAction.mockResolvedValueOnce({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
    fixture.api.describeObject.mockResolvedValueOnce({ ok: false, error: 'The connection dropped.' })
    expect(await fixture.jobDocuments.save(open)).toBe(true)
    expect(fixture.jobDocuments.get(open)).toMatchObject({ phase: 'ready', unread: true, changes: 0 })
    const copy = update()
    await settled()
    expect(copy).not.toBe(open)
    expect(fixture.jobDocuments.get(open)?.promote).toBeUndefined()
    expect(fixture.jobDocuments.get(copy)?.draft?.description).toBe('From the source')
    // Read again, the open one takes the next copy.
    await fixture.documents.close(copy)
    fixture.jobDocuments.reload(open)
    await settled()
    expect(update()).toBe(open)
  })

  it('Round 2 PR review fixes: preserves/gates destination proxies on update, flags/blocks destination-only step deletions on Production, detects per-step commandTruncated, rekeys reordered update steps, blocks MI proxy fallback until confirmed, and avoids 128-char name collisions', async () => {
    // Nit 1: suggestedPromoteJobName at 128-char limit never collides back onto itself
    const maxName = 'J'.repeat(128)
    const firstCopy = suggestedPromoteJobName(maxName, [maxName])
    expect(firstCopy).toHaveLength(128)
    expect(firstCopy).not.toBe(maxName)
    expect(firstCopy.endsWith(' (Copy)')).toBe(true)
    const secondCopy = suggestedPromoteJobName(maxName, [maxName, firstCopy])
    expect(secondCopy).toHaveLength(128)
    expect(secondCopy).not.toBe(maxName)
    expect(secondCopy).not.toBe(firstCopy)
    expect(secondCopy.endsWith(' (Copy 2)')).toBe(true)

    // Must fix 1: Update Right Job preserves matched PROD proxy LeastPriv by default, and blocks Save if cleared or unavailable
    const devNoProxy = makeJobModel({
      alerts: [],
      proxies: [],
      steps: [
        { id: 1, name: 'Export', subsystem: 'CmdExec', databaseName: '', command: 'export.exe --v2', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { name: 'Export Job', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const prodWithLeastPriv = makeJobModel({
      alerts: [],
      proxies: [{ id: 9, name: 'LeastPriv', enabled: true, identity: 'CORP\\svc_least', subsystems: ['CmdExec'] }],
      steps: [
        { id: 1, name: 'Export', subsystem: 'CmdExec', databaseName: '', command: 'export.exe --v1', onSuccessAction: 1, onFailAction: 2, proxyId: 9 }
      ]
    }, { name: 'Export Job', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })

    const preserved = buildPromoteUpdateDraft(devNoProxy, prodWithLeastPriv)
    expect(preserved.draft.steps.steps[0]?.from).toBe(1)
    expect(preserved.draft.steps.steps[0]?.key).toBe('s1')
    expect(preserved.draft.steps.steps[0]?.proxyId).toBe(9)
    expect(preserved.destinationProxyNames['s1']).toBe('LeastPriv')
    const preservedCtx: PromoteContext = {
      mode: 'update',
      sourceConnectionId: 'c-dev',
      sourceServer: 'DEV-SQL',
      destinationEnvironment: 'Production',
      sourcePlatform: 'windows',
      sourceJobName: 'Export Job',
      sourceModel: devNoProxy,
      sourceProxyNames: preserved.sourceProxyNames,
      destinationProxyNames: preserved.destinationProxyNames,
      sourceSsisEnvRefs: preserved.sourceSsisEnvRefs
    }
    expect(runPromotePreflight({ context: preservedCtx, destination: prodWithLeastPriv, draft: preserved.draft }).ready).toBe(true)

    // If the draft clears proxyId to 0 (or if LeastPriv is disabled/incompatible on destination), runPromotePreflight MUST refuse Save until mapped or accepted!
    const clearedDraft = {
      ...preserved.draft,
      steps: {
        ...preserved.draft.steps,
        steps: preserved.draft.steps.steps.map(step => ({ ...step, proxyId: 0 }))
      }
    }
    const clearedReport = runPromotePreflight({ context: preservedCtx, destination: prodWithLeastPriv, draft: clearedDraft })
    expect(clearedReport.ready).toBe(false)
    expect(clearedReport.findings.some(f => f.id === 'proxy:cleared:s1' && f.severity === 'error' && f.missingName === 'LeastPriv')).toBe(true)

    // Disabled destination proxy -> buildPromoteUpdateDraft cannot preserve it -> runPromotePreflight refuses Save!
    const prodDisabledProxy = makeJobModel({
      ...prodWithLeastPriv,
      proxies: [{ id: 9, name: 'LeastPriv', enabled: false, identity: 'CORP\\svc_least', subsystems: ['CmdExec'] }]
    }, prodWithLeastPriv.job!)
    const disabledBuilt = buildPromoteUpdateDraft(devNoProxy, prodDisabledProxy)
    expect(disabledBuilt.draft.steps.steps[0]?.proxyId).toBe(0)
    const disabledReport = runPromotePreflight({
      context: { ...preservedCtx, sourceProxyNames: disabledBuilt.sourceProxyNames, destinationProxyNames: disabledBuilt.destinationProxyNames },
      destination: prodDisabledProxy,
      draft: disabledBuilt.draft
    })
    expect(disabledReport.ready).toBe(false)
    expect(disabledReport.findings.some(f => f.id === 'proxy:cleared:s1' && f.severity === 'error')).toBe(true)

    // Accepting Agent Service Account clears the proxy:cleared error
    const acceptedCleared = runPromotePreflight({
      context: { ...preservedCtx, acceptedServiceAccountKeys: ['s1'] },
      destination: prodWithLeastPriv,
      draft: clearedDraft
    })
    expect(acceptedCleared.ready).toBe(true)

    // Should fix 2: Reordered steps in buildPromoteUpdateDraft follow s<from> convention and remap go-to targets, startKey, sourceProxyNames, and sourceSsisEnvRefs
    const reorderedSrc = makeJobModel({
      alerts: [],
      proxies: [{ id: 7, name: 'ETL_Proxy', enabled: true, subsystems: ['SSIS', 'CmdExec'] }],
      steps: [
        {
          id: 1, name: 'Extract', subsystem: 'SSIS', databaseName: '', proxyId: 7,
          command: String.raw`/ISSERVER "\"\SSISDB\ETL\Sales\Extract.dtsx\"" /SERVER "\".\"" /ENVREFERENCE 12 /CALLERINFO SQLAGENT /REPORTING E`,
          onSuccessAction: 4, onSuccessStepId: 2, onFailAction: 2
        },
        {
          id: 2, name: 'Load', subsystem: 'TSQL', databaseName: 'master', proxyId: 0,
          command: 'EXEC dbo.LoadSales;', onSuccessAction: 1, onFailAction: 4, onFailStepId: 1
        },
        {
          id: 3, name: 'Publish', subsystem: 'TSQL', databaseName: 'master', proxyId: 0,
          command: 'EXEC dbo.Publish;', onSuccessAction: 1, onFailAction: 2
        }
      ]
    }, { name: 'Reordered ETL', startStepId: 1 })
    const reorderedDst = makeJobModel({
      alerts: [],
      proxies: [],
      steps: [
        { id: 1, name: 'Load', subsystem: 'TSQL', databaseName: 'master', command: 'OLD', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Extract', subsystem: 'SSIS', databaseName: '', command: 'OLD', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { name: 'Reordered ETL', startStepId: 1 })
    const reordered = buildPromoteUpdateDraft(reorderedSrc, reorderedDst)
    expect(reordered.draft.steps.steps.map(s => [s.key, s.from, s.name])).toEqual([
      ['s2', 2, 'Extract'],
      ['s1', 1, 'Load'],
      ['n1', undefined, 'Publish']
    ])
    expect(reordered.draft.steps.startKey).toBe('s2')
    expect(reordered.draft.steps.steps[0]?.onSuccessTarget).toBe('s1')
    expect(reordered.draft.steps.steps[1]?.onFailTarget).toBe('s2')
    expect(reordered.sourceProxyNames).toEqual({ s2: 'ETL_Proxy' })
    expect(reordered.sourceSsisEnvRefs).toEqual({ s2: 12 })

    // Should fix 1: Per-step commandTruncated folds into diff.truncated and prevents Identical
    const cutText = 'SELECT 1; -- ' + 'A'.repeat(200)
    const cutLeft = makeJobModel({
      steps: [{ id: 1, name: 'Huge SQL', subsystem: 'TSQL', databaseName: 'master', command: cutText, commandTruncated: true, onSuccessAction: 1, onFailAction: 2, proxyId: 0 }]
    })
    const cutRight = makeJobModel({
      steps: [{ id: 1, name: 'Huge SQL', subsystem: 'TSQL', databaseName: 'master', command: cutText, commandTruncated: true, onSuccessAction: 1, onFailAction: 2, proxyId: 0 }]
    })
    const cutDiff = diffAgentJobs(cutLeft, cutRight)
    expect(cutDiff.truncated).toBe(true)
    expect(cutDiff.stepCommandsTruncated).toBe(true)
    expect(cutDiff.totalDifferences).toBe(0)
    expect(cutDiff.identical).toBe(false)
    expect(cutDiff.steps[0]?.commandTruncated).toBe(true)
    const cutSummary = formatJobDiffSummary('DEV / Huge', 'PROD / Huge', cutDiff)
    expect(cutSummary).not.toContain('Identical (0 differences)')
    expect(cutSummary).toContain('Command was cut')

    // Should fix 3: On Managed Instance, SSIS step under ETL_Proxy blocks Save (error) until confirmed via "Use Agent service account"
    const ssisProxiedSrc = makeJobModel({
      alerts: [],
      schedules: [],
      steps: [{
        id: 1, name: 'SSIS Load', subsystem: 'SSIS', databaseName: '', proxyId: 7,
        command: String.raw`/ISSERVER "\"\SSISDB\Finance\Warehouse\Load.dtsx\"" /SERVER "\".\"" /CALLERINFO SQLAGENT /REPORTING E`,
        onSuccessAction: 1, onFailAction: 2
      }]
    }, { category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const miDest = makeDestinationShell('managedInstance', {
      databases: ['master'],
      categories: [uncategorizedCategory],
      jobs: []
    })
    const miBuilt = buildPromoteDraft(ssisProxiedSrc, miDest)
    const miContext: PromoteContext = {
      sourceConnectionId: 'c-win',
      sourceServer: 'WIN-SQL',
      sourcePlatform: 'windows',
      sourceJobName: 'Nightly ETL',
      sourceModel: ssisProxiedSrc,
      sourceProxyNames: miBuilt.sourceProxyNames,
      sourceSsisEnvRefs: miBuilt.sourceSsisEnvRefs
    }
    const miReport = runPromotePreflight({
      context: miContext,
      destination: miDest,
      draft: miBuilt.draft,
      ssisPackages: { 'Finance\\Warehouse\\Load.dtsx': { state: 'found' } }
    })
    expect(miReport.ready).toBe(false)
    expect(miReport.findings.find(f => f.id === 'proxy:unsupported:s1')?.severity).toBe('error')

    // Verify MI UI offers "Use Agent service account" and clears blocking error on click
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c-dev'), server: 'DEV-SQL', displayName: 'DEV-SQL', environment: 'Development', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-mi'), server: 'MI-SQL', displayName: 'MI-SQL', engineEdition: 8 })
    fixture.connect({ ...connectionInfo('c-prod'), server: 'PROD-SQL', displayName: 'PROD-SQL', environment: 'Production', engineEdition: 3 })
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: { view: 'package', parameters: [] } as never, elapsedMs: 1 } })
    fixture.api.executeObjectAction.mockResolvedValue({ ok: true, value: { steps: [], messages: [], elapsedMs: 1 } })
    fixture.api.describeObject.mockImplementation(async req => {
      if (req.connectionId === 'c-mi') return { ok: true, value: { agentJobDocument: miDest, elapsedMs: 1 } }
      return { ok: true, value: { agentJobDocument: ssisProxiedSrc, elapsedMs: 1 } }
    })
    const miDocId = fixture.jobDocuments.promoteJob('c-dev', 'Nightly ETL', 'c-mi')
    await settled()
    expect(fixture.jobDocuments.canSave(miDocId)).toBe(false)
    const miHost = await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: miDocId }))
    const acceptMiBtn = [...miHost.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Use Agent service account')!
    expect(acceptMiBtn).not.toBeNull()
    await act(async () => {
      acceptMiBtn.click()
      await settled()
    })
    expect(fixture.jobDocuments.promotePreflight(miDocId)?.ready).toBe(true)
    expect(fixture.jobDocuments.canSave(miDocId)).toBe(true)

    // Must fix 2: Update Right Job with destination-only step 'Prod Notify' blocks Production until confirmed & names 'Prod Notify' in Production modal
    const twoStepSrc = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Extract_V2;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Load', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Load_V2;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { name: 'Warehouse ETL', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const threeStepProd = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Extract_V1;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Load', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Load_V1;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 3, name: 'Prod Notify', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.NotifyOps;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { jobId: '55555555-5555-5555-5555-555555555555', name: 'Warehouse ETL', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0, version: 3 })

    fixture.api.describeObject.mockImplementation(async req => {
      if (req.connectionId === 'c-prod') return { ok: true, value: { agentJobDocument: threeStepProd, elapsedMs: 1 } }
      return { ok: true, value: { agentJobDocument: twoStepSrc, elapsedMs: 1 } }
    })

    const prodUpdId = fixture.jobDocuments.promoteUpdateJob('c-dev', 'Warehouse ETL', 'c-prod', 'Warehouse ETL', twoStepSrc)
    await settled()
    const prodPreflightBefore = fixture.jobDocuments.promotePreflight(prodUpdId)!
    expect(prodPreflightBefore.ready).toBe(false)
    expect(prodPreflightBefore.findings.find(f => f.id === 'step:removed:3')).toMatchObject({
      severity: 'error',
      missingName: 'Prod Notify',
      removedStepId: 3
    })
    expect(fixture.jobDocuments.canSave(prodUpdId)).toBe(false)
    expect(await fixture.jobDocuments.save(prodUpdId)).toBe(false)
    expect(fixture.api.executeObjectAction).not.toHaveBeenCalled()

    // Non-Production update surfaces warning (does not block Save)
    const nonProdBuilt = buildPromoteUpdateDraft(twoStepSrc, threeStepProd)
    const nonProdReport = runPromotePreflight({
      context: {
        mode: 'update', sourceConnectionId: 'c-dev', sourceServer: 'DEV-SQL', destinationEnvironment: 'Staging',
        sourcePlatform: 'windows', sourceJobName: 'Warehouse ETL', sourceModel: twoStepSrc,
        sourceProxyNames: nonProdBuilt.sourceProxyNames, destinationProxyNames: nonProdBuilt.destinationProxyNames
      },
      destination: threeStepProd,
      draft: nonProdBuilt.draft
    })
    expect(nonProdReport.ready).toBe(true)
    expect(nonProdReport.findings.find(f => f.id === 'step:removed:3')?.severity).toBe('warning')

    // On Production UI: clicking "Confirm removal" unblocks Save, and Save opens Production modal naming 'Prod Notify'
    const prodHost = await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: prodUpdId }))
    expect(prodHost.textContent).toContain('Prod Notify')
    const confirmRemovalBtn = [...prodHost.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Confirm removal')!
    expect(confirmRemovalBtn).not.toBeNull()
    await act(async () => {
      confirmRemovalBtn.click()
      await settled()
    })
    expect(fixture.jobDocuments.promotePreflight(prodUpdId)?.ready).toBe(true)
    expect(fixture.jobDocuments.canSave(prodUpdId)).toBe(true)

    await act(async () => {
      await fixture.jobDocuments.save(prodUpdId)
      await settled()
    })
    expect(fixture.api.executeObjectAction).not.toHaveBeenCalled()
    const modal = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(modal).not.toBeNull()
    expect(modal.textContent).toContain('Prod Notify')

    // Cancel modal and test "Keep destination step" brings 'Prod Notify' back into draft AND restores predecessor flow so it is reachable
    await act(async () => {
      fixture.jobDocuments.cancelProductionSave(prodUpdId)
      fixture.jobDocuments.keepPromoteDestinationStep(prodUpdId, 3)
      await settled()
    })
    const keptDraft = fixture.jobDocuments.get(prodUpdId)!.draft!
    expect(keptDraft.steps.steps.map(s => [s.key, s.from, s.name, s.onSuccess])).toEqual([
      ['s1', 1, 'Extract', 3],
      ['s2', 2, 'Load', 3],
      ['s3', 3, 'Prod Notify', 1]
    ])
    expect(stepsFlow(keptDraft.steps).reachable).toEqual([true, true, true])
    expect(flowChecks(keptDraft.steps)).toEqual([])
    expect(fixture.jobDocuments.stepProblems(prodUpdId).some(p => p.key === 's3')).toBe(false)
    expect(fixture.jobDocuments.promotePreflight(prodUpdId)?.findings.some(f => f.category === 'steps')).toBe(false)
    expect(fixture.jobDocuments.canSave(prodUpdId)).toBe(true)

    // Defense-in-depth: if user later edits s2 back to Quit reporting success so kept s3 becomes unreachable, Production Save blocks with step:kept:unreachable:s3
    await act(async () => {
      fixture.jobDocuments.updateStep(prodUpdId, 's2', { onSuccess: 1 })
      await settled()
    })
    const unreachableReport = fixture.jobDocuments.promotePreflight(prodUpdId)!
    expect(unreachableReport.ready).toBe(false)
    expect(unreachableReport.findings.find(f => f.id === 'step:kept:unreachable:s3')?.severity).toBe('error')
    expect(fixture.jobDocuments.canSave(prodUpdId)).toBe(false)
    // Restoring s2 -> next step clears the blocking unreachable error
    await act(async () => {
      fixture.jobDocuments.updateStep(prodUpdId, 's2', { onSuccess: 3 })
      await settled()
    })
    expect(fixture.jobDocuments.promotePreflight(prodUpdId)?.ready).toBe(true)
    expect(fixture.jobDocuments.canSave(prodUpdId)).toBe(true)

    // Verify JobDiffDocument UI shows "Command was cut" (never "Identical" / "Command identical") for cut step commands
    fixture.api.describeObject.mockImplementation(async req => ({
      ok: true,
      value: { agentJobDocument: req.connectionId === 'c-prod' ? cutRight : cutLeft, elapsedMs: 1 }
    }))
    const cutDiffId = fixture.jobDiff.openDiff({ connectionId: 'c-dev', jobName: 'Nightly ETL' }, { connectionId: 'c-prod', jobName: 'Nightly ETL' })
    await settled()
    const cutDiffHost = await mount(fixture as unknown as Workbench, createElement(JobDiffDocument, { documentId: cutDiffId }))
    expect(cutDiffHost.textContent).toContain('Truncated (step command was cut)')
    expect(cutDiffHost.textContent).not.toContain('Identical')
    const cutStepsTab = [...cutDiffHost.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(el => el.textContent?.includes('Steps'))!
    await act(async () => {
      cutStepsTab.click()
      await settled()
    })
    expect(cutDiffHost.textContent).toContain('Command was cut')
    expect(cutDiffHost.textContent).not.toContain('Command identical')
  })

  it('Round 2 adversarial polish: refreshes open Script drawer on acceptPromoteServiceAccount & confirmPromoteRemovedStep, distinguishes cleared eligible proxy text, drops colliding dangling go-to targets, and names both truncation causes in tooltip', async () => {
    // 2. Eligible destination proxy manually cleared to proxyId = 0 must NOT falsely claim it is not granted to the subsystem
    const srcProxied = makeJobModel({
      alerts: [],
      proxies: [{ id: 7, name: 'ETL_Proxy', enabled: true, subsystems: ['CmdExec'] }],
      steps: [{ id: 1, name: 'Export', subsystem: 'CmdExec', databaseName: '', command: 'export.exe', onSuccessAction: 1, onFailAction: 2, proxyId: 7 }]
    }, { category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const dstWithEligible = makeDestinationShell('windows', {
      databases: ['master'],
      categories: [uncategorizedCategory],
      proxies: [{ id: 19, name: 'ETL_Proxy', enabled: true, subsystems: ['CmdExec'] }],
      jobs: []
    })
    const builtEligible = buildPromoteDraft(srcProxied, dstWithEligible)
    expect(builtEligible.draft.steps.steps[0]?.proxyId).toBe(19)
    const manuallyCleared = {
      ...builtEligible.draft,
      steps: {
        ...builtEligible.draft.steps,
        steps: builtEligible.draft.steps.steps.map(step => ({ ...step, proxyId: 0 }))
      }
    }
    const clearedEligibleReport = runPromotePreflight({
      context: {
        sourceConnectionId: 'c-src', sourceServer: 'DEV-SQL', sourcePlatform: 'windows',
        sourceJobName: 'Nightly ETL', sourceModel: srcProxied, sourceProxyNames: builtEligible.sourceProxyNames
      },
      destination: dstWithEligible,
      draft: manuallyCleared
    })
    const clearedFinding = clearedEligibleReport.findings.find(f => f.id === 'proxy:missing:s1')!
    expect(clearedFinding).toBeDefined()
    expect(clearedFinding.severity).toBe('error')
    expect(clearedFinding.message).toContain('is available on destination for CmdExec')
    expect(clearedFinding.message).not.toContain('not granted')

    // 3. Dangling source go-to targets colliding with remapped draft keys or destination step IDs drop to quit; non-colliding dangling targets survive
    const danglingSrc = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', onSuccessAction: 4, onSuccessStepId: 2, onFailAction: 4, onFailStepId: 3, proxyId: 0 },
        { id: 4, name: 'KeepDangling', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 2;', onSuccessAction: 4, onSuccessStepId: 49, onFailAction: 2, proxyId: 0 }
      ]
    })
    const danglingDst = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Other', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 0;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 3, name: 'DestOnly', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 3;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    })
    const danglingBuilt = buildPromoteUpdateDraft(danglingSrc, danglingDst)
    // Extract remaps to s2; its dangling onSuccess -> s2 (collides with remapped s2) quits with success (1),
    // and its dangling onFail -> s3 (collides with destination step id 3) quits with failure (2).
    const extractDraft = danglingBuilt.draft.steps.steps[0]!
    expect(extractDraft.key).toBe('s2')
    expect(extractDraft.onSuccess).toBe(1)
    expect(extractDraft.onSuccessTarget).toBeUndefined()
    expect(extractDraft.onFail).toBe(2)
    expect(extractDraft.onFailTarget).toBeUndefined()
    // KeepDangling (n1) has onSuccess -> s49 (no collision with draft or destination) -> preserved as dangling target s49.
    const keepDraft = danglingBuilt.draft.steps.steps[1]!
    expect(keepDraft.key).toBe('n1')
    expect(keepDraft.onSuccess).toBe(4)
    expect(keepDraft.onSuccessTarget).toBe('s49')

    // 1. Open Script drawer refreshes immediately after acceptPromoteServiceAccount & confirmPromoteRemovedStep
    const clock = manualTimers()
    const fixture = workbenchFixture({ timers: clock.timers })
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c-dev'), server: 'DEV-SQL', displayName: 'DEV-SQL', environment: 'Development', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-prod'), server: 'PROD-SQL', displayName: 'PROD-SQL', environment: 'Production', engineEdition: 3 })

    const dstNoProxy = makeDestinationShell('windows', { databases: ['master'], categories: [uncategorizedCategory], proxies: [], jobs: [] })
    const twoStepSrc = makeJobModel({
      alerts: [],
      steps: [{ id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 2;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }]
    }, { name: 'Prod ETL', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const twoStepProd = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Prod Notify', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 9;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { jobId: '66666666-6666-6666-6666-666666666666', name: 'Prod ETL', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0, version: 2 })

    fixture.api.describeObject.mockImplementation(async req => {
      if (req.dialog === 'agentJob' && req.target.kind === 'agent') {
        return { ok: true, value: { agentJobDocument: dstNoProxy, elapsedMs: 1 } }
      }
      if (req.connectionId === 'c-prod') return { ok: true, value: { agentJobDocument: twoStepProd, elapsedMs: 1 } }
      return { ok: true, value: { agentJobDocument: srcProxied, elapsedMs: 1 } }
    })
    fixture.api.scriptObjectAction.mockResolvedValue({ ok: true, value: { text: 'EXEC msdb.dbo.sp_add_job ...;', database: 'msdb', warnings: [] } })

    const createId = fixture.jobDocuments.promoteJob('c-dev', 'Nightly ETL', 'c-prod')
    await settled()
    // Open Script drawer while proxy:missing blocks saving -> stays idle (0 scriptObjectAction calls)
    fixture.jobDocuments.setFrame(createId, { ...fixture.jobDocuments.get(createId)!.frame, scriptOpen: true })
    clock.advance(0)
    await settled()
    expect(fixture.api.scriptObjectAction).not.toHaveBeenCalled()
    expect(fixture.jobDocuments.get(createId)?.script.state).toBe('idle')

    // Accepting Agent Service Account clears the block AND refreshes the open Script drawer immediately!
    fixture.jobDocuments.acceptPromoteServiceAccount(createId, 's1')
    clock.advance(0)
    await settled()
    expect(fixture.api.scriptObjectAction).toHaveBeenCalledTimes(1)
    expect(fixture.jobDocuments.get(createId)?.script).toMatchObject({ state: 'ready', text: 'EXEC msdb.dbo.sp_add_job ...;' })

    // Same for confirmPromoteRemovedStep on Production update draft with Script drawer open
    fixture.api.scriptObjectAction.mockClear()
    const updId = fixture.jobDocuments.promoteUpdateJob('c-dev', 'Prod ETL', 'c-prod', 'Prod ETL', twoStepSrc)
    await settled()
    fixture.jobDocuments.setFrame(updId, { ...fixture.jobDocuments.get(updId)!.frame, scriptOpen: true })
    clock.advance(0)
    await settled()
    expect(fixture.api.scriptObjectAction).not.toHaveBeenCalled()
    expect(fixture.jobDocuments.get(updId)?.script.state).toBe('idle')

    fixture.jobDocuments.confirmPromoteRemovedStep(updId, 2)
    clock.advance(0)
    await settled()
    expect(fixture.api.scriptObjectAction).toHaveBeenCalledTimes(1)
    expect(fixture.jobDocuments.get(updId)?.script.state).toBe('ready')

    // 4. JobDiffDocument's header status pill tooltip mentions BOTH stepsTruncated and stepCommandsTruncated when both are set
    const bothCutLeft = makeJobModel({
      stepsTruncated: true,
      steps: [{ id: 1, name: 'Huge SQL', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', commandTruncated: true, onSuccessAction: 1, onFailAction: 2, proxyId: 0 }]
    })
    const bothCutRight = makeJobModel({
      stepsTruncated: true,
      steps: [{ id: 1, name: 'Huge SQL', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', commandTruncated: true, onSuccessAction: 1, onFailAction: 2, proxyId: 0 }]
    })
    fixture.api.describeObject.mockImplementation(async req => ({
      ok: true,
      value: { agentJobDocument: req.connectionId === 'c-prod' ? bothCutRight : bothCutLeft, elapsedMs: 1 }
    }))
    const bothDiffId = fixture.jobDiff.openDiff({ connectionId: 'c-dev', jobName: 'Nightly ETL' }, { connectionId: 'c-prod', jobName: 'Nightly ETL' })
    await settled()
    const bothHost = await mount(fixture as unknown as Workbench, createElement(JobDiffDocument, { documentId: bothDiffId }))
    const pill = bothHost.querySelector<HTMLElement>('.document-heading > .status-pill')!
    expect(pill).not.toBeNull()
    expect(pill.textContent).toContain('Truncated (steps & commands cut)')
    expect(pill.getAttribute('title')).toContain('50 steps')
    expect(pill.getAttribute('title')).toContain('step commands were cut')
  })

  it('Round 3 fixes: preserves destination owner & notifications on update, handles kept start/onFail/unreachable steps, flags proxy:changed in preflight & Production modal, and memoizes promotePreflight', async () => {
    // Should fix 1: DEV (CORP\dev, no alerting) -> PROD (CORP\svc_prod, DBA OnCall email/page/netSend/eventLog) preserves destination owner & notifications
    const devSrc = makeJobModel({
      alerts: [],
      owners: ['sa', 'CORP\\dev'],
      steps: [{ id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 2;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }]
    }, {
      name: 'Nightly Billing',
      owner: 'CORP\\dev',
      enabled: false,
      emailLevel: 0,
      emailOperator: '',
      pageLevel: 0,
      pageOperator: '',
      netSendLevel: 0,
      netSendOperator: '',
      eventLogLevel: 0,
      deleteLevel: 0
    })
    const prodDst = makeJobModel({
      alerts: [],
      owners: ['sa', 'CORP\\svc_prod', 'CORP\\dev'],
      operators: [
        { name: 'DBA OnCall', enabled: true, email: true, pager: false, netSend: true, pagerDays: 127, weekday: { start: 0, end: 235959 }, saturday: { start: 0, end: 235959 }, sunday: { start: 0, end: 235959 } },
        { name: 'Pager Ops', enabled: true, email: false, pager: true, netSend: false, pagerDays: 127, weekday: { start: 0, end: 235959 }, saturday: { start: 0, end: 235959 }, sunday: { start: 0, end: 235959 } }
      ],
      steps: [{ id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }]
    }, {
      jobId: '77777777-7777-7777-7777-777777777777',
      name: 'Nightly Billing',
      owner: 'CORP\\svc_prod',
      enabled: true,
      emailLevel: 2,
      emailOperator: 'DBA OnCall',
      pageLevel: 2,
      pageOperator: 'Pager Ops',
      netSendLevel: 2,
      netSendOperator: 'DBA OnCall',
      eventLogLevel: 2,
      deleteLevel: 0
    })
    const preservedUpdate = buildPromoteUpdateDraft(devSrc, prodDst)
    expect(preservedUpdate.draft.owner).toBe('CORP\\svc_prod')
    expect(preservedUpdate.draft.enabled).toBe(true)
    expect(preservedUpdate.draft.emailLevel).toBe(2)
    expect(preservedUpdate.draft.emailOperator).toBe('DBA OnCall')
    expect(preservedUpdate.draft.pageLevel).toBe(2)
    expect(preservedUpdate.draft.pageOperator).toBe('Pager Ops')
    expect(preservedUpdate.draft.netSendLevel).toBe(2)
    expect(preservedUpdate.draft.netSendOperator).toBe('DBA OnCall')
    expect(preservedUpdate.draft.eventLogLevel).toBe(2)

    // Must fix 1 additional shapes: kept start step & kept onFail go-to target + non-Production warning for unreachable kept step
    const prodWithStartAndFail = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'PreCheck', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 0;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', onSuccessAction: 1, onFailAction: 4, onFailStepId: 3, proxyId: 0 },
        { id: 3, name: 'AlertFail', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Alert;', onSuccessAction: 2, onFailAction: 2, proxyId: 0 }
      ]
    }, { name: 'Nightly Billing', startStepId: 1 })
    const startBuilt = buildPromoteUpdateDraft(devSrc, prodWithStartAndFail)
    // Keeping step 1 (PreCheck) inserts at index 0 and restores startKey to s1 so PreCheck -> Extract both run
    const withPreCheck = insertKeptDestinationStep(startBuilt.draft.steps, prodWithStartAndFail, 1)!
    expect(withPreCheck.steps.steps.map(s => s.key)).toEqual(['s1', 's2'])
    expect(withPreCheck.steps.startKey).toBe('s1')
    expect(stepsFlow(withPreCheck.steps).reachable).toEqual([true, true])
    // Keeping step 3 (AlertFail) restores Extract's onFail -> go to step s3 so AlertFail is reachable
    const withAlertFail = insertKeptDestinationStep(withPreCheck.steps, prodWithStartAndFail, 3)!
    expect(withAlertFail.steps.steps.map(s => s.key)).toEqual(['s1', 's2', 's3'])
    expect(withAlertFail.steps.steps[1]).toMatchObject({ onFail: 4, onFailTarget: 's3' })
    expect(stepsFlow(withAlertFail.steps).reachable).toEqual([true, true, true])
    expect(flowChecks(withAlertFail.steps)).toEqual([])
    // Non-Production unreachable kept step surfaces warning (not blocking error)
    const brokenSteps = {
      ...withAlertFail.steps,
      steps: withAlertFail.steps.steps.map(s => s.key === 's2' ? { ...s, onFail: 2 as const, onFailTarget: undefined } : s)
    }
    const stagingUnreachable = runPromotePreflight({
      context: {
        mode: 'update', sourceConnectionId: 'c-dev', sourceServer: 'DEV-SQL', destinationEnvironment: 'Staging',
        sourcePlatform: 'windows', sourceJobName: 'Nightly Billing', sourceModel: devSrc,
        sourceProxyNames: {}, keptDestinationStepKeys: ['s3']
      },
      destination: prodWithStartAndFail,
      draft: { ...startBuilt.draft, steps: brokenSteps }
    })
    expect(stagingUnreachable.ready).toBe(true)
    expect(stagingUnreachable.findings.find(f => f.id === 'step:kept:unreachable:s3')?.severity).toBe('warning')

    // Nit 1: proxy:changed:<stepKey> info note in preflight and Production modal when update maps destination proxy to a different proxy by name
    const srcAdminProxy = makeJobModel({
      alerts: [],
      proxies: [{ id: 1, name: 'Admin', enabled: true, subsystems: ['CmdExec'] }],
      steps: [{ id: 1, name: 'Export', subsystem: 'CmdExec', databaseName: '', command: 'export.exe', onSuccessAction: 1, onFailAction: 2, proxyId: 1 }]
    }, { name: 'Export Job', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const prodLeastPriv = makeJobModel({
      alerts: [],
      proxies: [
        { id: 9, name: 'LeastPriv', enabled: true, subsystems: ['CmdExec'] },
        { id: 10, name: 'Admin', enabled: true, subsystems: ['CmdExec'] }
      ],
      steps: [{ id: 1, name: 'Export', subsystem: 'CmdExec', databaseName: '', command: 'export_old.exe', onSuccessAction: 1, onFailAction: 2, proxyId: 9 }]
    }, { jobId: '88888888-8888-8888-8888-888888888888', name: 'Export Job', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0, version: 2 })

    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c-dev'), server: 'DEV-SQL', displayName: 'DEV-SQL', environment: 'Development', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-prod'), server: 'PROD-SQL', displayName: 'PROD-SQL', environment: 'Production', engineEdition: 3 })
    fixture.api.describeObject.mockImplementation(async req => ({
      ok: true,
      value: { agentJobDocument: req.connectionId === 'c-prod' ? prodLeastPriv : srcAdminProxy, elapsedMs: 1 }
    }))

    const proxyDocId = fixture.jobDocuments.promoteUpdateJob('c-dev', 'Export Job', 'c-prod', 'Export Job', srcAdminProxy)
    await settled()
    const proxyReport = fixture.jobDocuments.promotePreflight(proxyDocId)!
    expect(proxyReport.ready).toBe(true)
    expect(proxyReport.findings.find(f => f.id === 'proxy:changed:s1')).toMatchObject({
      severity: 'info',
      category: 'proxy',
      stepKey: 's1'
    })
    expect(proxyReport.findings.find(f => f.id === 'proxy:changed:s1')?.title).toContain('LeastPriv')
    expect(proxyReport.findings.find(f => f.id === 'proxy:changed:s1')?.title).toContain('Admin')

    // Nit 2: promotePreflight is memoized across repeated calls (problems / problemSections / canSave / promotePreflight) and invalidates on draft edit
    expect(fixture.jobDocuments.promotePreflight(proxyDocId)).toBe(proxyReport)
    fixture.jobDocuments.problems(proxyDocId)
    fixture.jobDocuments.problemSections(proxyDocId)
    fixture.jobDocuments.canSave(proxyDocId)
    expect(fixture.jobDocuments.promotePreflight(proxyDocId)).toBe(proxyReport)

    await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: proxyDocId }))
    await act(async () => {
      await fixture.jobDocuments.save(proxyDocId)
      await settled()
    })
    const modal = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(modal).not.toBeNull()
    expect(modal.textContent).toContain('LeastPriv')
    expect(modal.textContent).toContain('Admin')

    // Editing draft invalidates the memo and returns a fresh PromotePreflightReport
    await act(async () => {
      fixture.jobDocuments.cancelProductionSave(proxyDocId)
      fixture.jobDocuments.updateStep(proxyDocId, 's1', { proxyId: 9 })
      await settled()
    })
    const afterRevert = fixture.jobDocuments.promotePreflight(proxyDocId)!
    expect(afterRevert).not.toBe(proxyReport)
    expect(afterRevert.findings.some(f => f.id === 'proxy:changed:s1')).toBe(false)
  })

  it('Round 3 adversarial fixes: never orphans newly added/reordered/jumped promoted steps on Keep, guards any unreachable step after Keep, bridges sequential removed gaps safely, and renders accurate update-mode JobCopyChanges text', async () => {
    const prodTrailing = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Extract_V1;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Load', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Load_V1;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 3, name: 'Prod Notify', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.NotifyOps;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { name: 'Warehouse ETL', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })

    // Repro A: DEV adds a new trailing step 'Refresh Cache' + PROD has trailing 'Prod Notify' -> Keep appends Prod Notify after Refresh Cache and chains Refresh Cache -> Prod Notify
    const devAddedStep = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Extract_V2;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Load', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Load_V2;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 3, name: 'Refresh Cache', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.RefreshCache;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { name: 'Warehouse ETL', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const builtA = buildPromoteUpdateDraft(devAddedStep, prodTrailing)
    const keptA = insertKeptDestinationStep(builtA.draft.steps, prodTrailing, 3)!
    expect(keptA.steps.steps.map(s => [s.key, s.name, s.onSuccess])).toEqual([
      ['s1', 'Extract', 3],
      ['s2', 'Load', 3],
      ['n1', 'Refresh Cache', 3],
      ['s3', 'Prod Notify', 1]
    ])
    expect(stepsFlow(keptA.steps).reachable).toEqual([true, true, true, true])
    expect(flowChecks(keptA.steps)).toEqual([])

    // Repro B: DEV reorders [Load, Extract] + PROD has [Extract, Load, Prod Notify] -> Keep appends Prod Notify after Extract without orphaning Extract
    const devReordered = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Load', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Load_V2;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Extract_V2;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { name: 'Warehouse ETL', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const builtB = buildPromoteUpdateDraft(devReordered, prodTrailing)
    const keptB = insertKeptDestinationStep(builtB.draft.steps, prodTrailing, 3)!
    expect(keptB.steps.steps.map(s => [s.key, s.name, s.onSuccess])).toEqual([
      ['s2', 'Load', 3],
      ['s1', 'Extract', 3],
      ['s3', 'Prod Notify', 1]
    ])
    expect(stepsFlow(keptB.steps).reachable).toEqual([true, true, true])
    expect(flowChecks(keptB.steps)).toEqual([])

    // Repro C: PROD had Extract (onSuccess: 4 -> 3) skipping Legacy -> Prod Notify, DEV has [Extract -> next, Transform -> quit] -> Keep refuses destructive jump over Transform and appends Prod Notify after Transform
    const prodJump = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Extract_V1;', onSuccessAction: 4, onSuccessStepId: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Legacy', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 0;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 },
        { id: 3, name: 'Prod Notify', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.NotifyOps;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { name: 'Warehouse ETL', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const devTransform = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Extract_V2;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Transform', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Transform;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { name: 'Warehouse ETL', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const builtC = buildPromoteUpdateDraft(devTransform, prodJump)
    const keptC = insertKeptDestinationStep(builtC.draft.steps, prodJump, 3)!
    expect(keptC.steps.steps.map(s => [s.key, s.name, s.onSuccess])).toEqual([
      ['s1', 'Extract', 3],
      ['n1', 'Transform', 3],
      ['s3', 'Prod Notify', 1]
    ])
    expect(stepsFlow(keptC.steps).reachable).toEqual([true, true, true])
    expect(flowChecks(keptC.steps)).toEqual([])

    // Defense-in-depth in runPromotePreflight: any non-kept promoted step left unreachable after keeping a destination step blocks Production Save
    const orphanedPromotedSteps = {
      ...keptA.steps,
      steps: keptA.steps.steps.map(s => s.key === 's2' ? { ...s, onSuccess: 4 as const, onSuccessTarget: 's3' } : s)
    }
    const prodOrphanReport = runPromotePreflight({
      context: {
        mode: 'update', sourceConnectionId: 'c-dev', sourceServer: 'DEV-SQL', destinationEnvironment: 'Production',
        sourcePlatform: 'windows', sourceJobName: 'Warehouse ETL', sourceModel: devAddedStep,
        sourceProxyNames: {}, keptDestinationStepKeys: ['s3']
      },
      destination: prodTrailing,
      draft: { ...builtA.draft, steps: orphanedPromotedSteps }
    })
    expect(prodOrphanReport.ready).toBe(false)
    expect(prodOrphanReport.findings.find(f => f.id === 'step:kept:unreachable:n1')?.severity).toBe('error')

    // Low 4: Sequential-only gap bridging when immediate destination predecessor was removed
    const devSingle = makeJobModel({
      alerts: [],
      steps: [{ id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Extract_V2;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }]
    }, { name: 'Warehouse ETL', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const builtGap = buildPromoteUpdateDraft(devSingle, prodTrailing)
    const keptGap = insertKeptDestinationStep(builtGap.draft.steps, prodTrailing, 3)!
    expect(keptGap.steps.steps.map(s => [s.key, s.name, s.onSuccess])).toEqual([
      ['s1', 'Extract', 3],
      ['s3', 'Prod Notify', 1]
    ])
    expect(stepsFlow(keptGap.steps).reachable).toEqual([true, true])

    // When the removed intermediate step did NOT flow sequentially (onSuccessAction: 1), do NOT falsely bridge
    const prodBrokenChain = makeJobModel({
      alerts: [],
      steps: [
        { id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Extract_V1;', onSuccessAction: 3, onFailAction: 2, proxyId: 0 },
        { id: 2, name: 'Load', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.Load_V1;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 },
        { id: 3, name: 'Prod Notify', subsystem: 'TSQL', databaseName: 'master', command: 'EXEC dbo.NotifyOps;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }
      ]
    }, { name: 'Warehouse ETL', category: uncategorizedCategory, emailLevel: 0, emailOperator: '', eventLogLevel: 0 })
    const builtBroken = buildPromoteUpdateDraft(devSingle, prodBrokenChain)
    const keptBroken = insertKeptDestinationStep(builtBroken.draft.steps, prodBrokenChain, 3)!
    expect(stepsFlow(keptBroken.steps).reachable).toEqual([true, false])

    // Medium 2: Update-mode JobCopyChanges omits source notifications from "Also copied", lists preserved settings, uses "Use <owner>" for sysadmin, and shows accurate non-sysadmin owner note
    const devWithNotify = makeJobModel({
      alerts: [],
      owners: ['CORP\\dev'],
      steps: [{ id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 2;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }]
    }, { name: 'Notify ETL', owner: 'CORP\\dev', emailLevel: 2, emailOperator: 'Dev Alerts', eventLogLevel: 0 })
    const prodSysadmin = makeJobModel({
      alerts: [],
      sysadmin: true,
      owners: ['CORP\\svc_prod', 'CORP\\dev'],
      steps: [{ id: 1, name: 'Extract', subsystem: 'TSQL', databaseName: 'master', command: 'SELECT 1;', onSuccessAction: 1, onFailAction: 2, proxyId: 0 }]
    }, { jobId: '99999999-9999-9999-9999-999999999999', name: 'Notify ETL', owner: 'CORP\\svc_prod', emailLevel: 0, emailOperator: '', eventLogLevel: 0, version: 2 })
    const prodNonSysadmin = { ...prodSysadmin, sysadmin: false, login: 'CORP\\operator' }

    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect({ ...connectionInfo('c-dev'), server: 'DEV-SQL', displayName: 'DEV-SQL', environment: 'Development', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-prod-sa'), server: 'PROD-SA', displayName: 'PROD-SA', environment: 'Production', engineEdition: 3 })
    fixture.connect({ ...connectionInfo('c-prod-user'), server: 'PROD-USER', displayName: 'PROD-USER', environment: 'Production', engineEdition: 3 })
    fixture.api.describeObject.mockImplementation(async req => ({
      ok: true,
      value: {
        agentJobDocument: req.connectionId === 'c-prod-sa'
          ? prodSysadmin
          : req.connectionId === 'c-prod-user'
            ? prodNonSysadmin
            : devWithNotify,
        elapsedMs: 1
      }
    }))

    const saDocId = fixture.jobDocuments.promoteUpdateJob('c-dev', 'Notify ETL', 'c-prod-sa', 'Notify ETL', devWithNotify)
    await settled()
    const saHost = await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: saDocId }))
    const details = [...saHost.querySelectorAll('details.agent-copy-more')]
    const alsoCopied = details.find(el => el.querySelector('summary')?.textContent === 'Also copied')!
    const keptOnDest = details.find(el => el.querySelector('summary')?.textContent === 'Kept on destination')!
    expect(alsoCopied.textContent).not.toContain('Dev Alerts')
    expect(alsoCopied.textContent).not.toContain('e-mail')
    expect(keptOnDest.textContent).toContain('owner, enabled state, schedules, notifications')
    expect([...saHost.querySelectorAll<HTMLButtonElement>('button')].some(b => b.textContent === 'Use CORP\\dev')).toBe(true)
    expect([...saHost.querySelectorAll<HTMLButtonElement>('button')].some(b => b.textContent === 'Keep CORP\\dev')).toBe(false)

    const userDocId = fixture.jobDocuments.promoteUpdateJob('c-dev', 'Notify ETL', 'c-prod-user', 'Notify ETL', devWithNotify)
    await settled()
    const userHost = await mount(fixture as unknown as Workbench, createElement(JobDocument, { documentId: userDocId }))
    expect(userHost.textContent).toContain("Keeps the destination job's current owner.")
    expect(userHost.textContent).not.toContain('The copy is yours.')
  })
})
