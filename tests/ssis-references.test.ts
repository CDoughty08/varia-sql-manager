import { afterEach, describe, expect, it } from 'vitest'
import type { ApiResult } from '../src/shared/contracts'
import { commandDescriptor } from '../src/shared/commands/catalog'
import type { SsisDescribeResult, SsisExecuteRequest, SsisExecuteResult, SsisProjectModel } from '../src/shared/ssis/schema'
import { ssisActionSchema } from '../src/shared/ssis/schema'
import { alreadyReferenced, bindingName, lostByRemoving, referenceFolderOf, referenceName, referenceTree, sameChoice, suppliedByReference, unsupplied } from '../src/renderer/src/ssis/references'
import { referencesReadOnlyReason } from '../src/renderer/src/ssis/SsisPropertiesService'
import { referencesTable, referencesText } from '../src/renderer/src/ssis/SsisReferences'
import type { ExplorerMenuNode } from '../src/renderer/src/menus/targets'
import { deferred } from './fixtures/documents'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'
import { cpuNow } from './fixtures/cpu-clock'

// Finance › Loads references Finance\Test (relative) and Shared\Prod (absolute). Port is bound to PortVariable, which only Test
// holds; Path is bound to PathVariable, which both hold; Mode is bound to ModeVariable, which no environment holds.
const project: SsisProjectModel = {
  view: 'project', id: 3, folder: 'Finance', name: 'Loads', formatVersion: 1, deployedBy: 'CONTOSO\\etl', deployed: '2026-11-01T10:00:00Z', created: '2026-11-01T10:00:00Z', versionLsn: 42, validationStatus: 'N',
  packages: [], parameters: [],
  references: [{ id: 7, type: 'R', environment: 'Test', validationStatus: 'N' }, { id: 8, type: 'A', folder: 'Shared', environment: 'Prod', validationStatus: 'V' }],
  environments: [{ folder: 'Finance', name: 'Test', variables: 2 }, { folder: 'Finance', name: 'Dev', variables: 0 }, { folder: 'Shared', name: 'Prod', variables: 1 }, { folder: 'Shared', name: 'Test', variables: 4 }],
  bindings: [{ parameter: 'Port', variable: 'PortVariable' }, { object: 'Daily.dtsx', parameter: 'Path', variable: 'PathVariable' }, { parameter: 'Mode', variable: 'ModeVariable' }],
  bindingVariables: [{ folder: 'Finance', environment: 'Test', variable: 'PortVariable' }, { folder: 'Finance', environment: 'Test', variable: 'PathVariable' }, { folder: 'Shared', environment: 'Prod', variable: 'PathVariable' }],
  truncated: false
}
const [port, path, mode] = project.bindings

describe('References helpers', () => {
  it('matches names case-insensitively, as SSISDB\'s collation does', () => {
    const folded: SsisProjectModel = {
      ...project, folder: 'finance',
      references: [{ id: 7, type: 'R', environment: 'test', validationStatus: 'N' }, { id: 8, type: 'A', folder: 'SHARED', environment: 'prod', validationStatus: 'N' }],
      bindings: [{ parameter: 'Port', variable: 'portvariable' }],
      bindingVariables: [{ folder: 'Finance', environment: 'Test', variable: 'PortVariable' }]
    }
    expect(suppliedByReference(folded, folded.references[0])).toEqual([folded.bindings[0]])
    expect(unsupplied(folded, folded.references)).toEqual([])
    expect(lostByRemoving(folded, 7)).toEqual([folded.bindings[0]])
    expect(alreadyReferenced(folded, { type: 'A', folder: 'Shared', environment: 'Prod' })).toBe(true)
    expect(referenceTree(folded, '').find(group => group.id === 'local')?.items.map(item => [item.choice.environment, item.taken])).toEqual([['Test', true], ['Dev', false]])
    expect(referencesTable(folded).rows.map(row => row.slice(0, 3))).toEqual([['test', '.', '2'], ['prod', 'SHARED', '1']])
  })
  it('names references and bindings as SSMS does, and resolves a relative reference in the project\'s folder', () => {
    expect(project.references.map(reference => referenceName(reference))).toEqual(['.\\Test', 'Shared\\Prod'])
    expect(project.references.map(reference => referenceFolderOf(reference, 'Finance'))).toEqual(['Finance', 'Shared'])
    expect(project.bindings.map(bindingName)).toEqual(['Port', 'Daily.dtsx › Path', 'Mode'])
  })
  it('works out what each reference supplies, what none supplies and what a removal would leave unsupplied', () => {
    expect(suppliedByReference(project, project.references[0])).toEqual([port, path])
    expect(suppliedByReference(project, project.references[1])).toEqual([path])
    expect(unsupplied(project, project.references)).toEqual([mode])
    expect(unsupplied(project, [])).toEqual([port, path, mode])
    // Removing Test loses Port (Prod still supplies Path); removing Prod loses nothing.
    expect(lostByRemoving(project, 7)).toEqual([port])
    expect(lostByRemoving(project, 8)).toEqual([])
  })
  it('lists the Add reference tree as SSMS\'s Browse Environments, marking references the project holds', () => {
    const tree = referenceTree(project, '')
    expect(tree.map(group => [group.id, group.label, group.level, group.items.map(item => `${item.choice.type} ${referenceName(item.choice)}${item.taken ? ' taken' : ''}`)])).toEqual([
      ['local', 'Local folder (Finance)', 1, ['R .\\Test taken', 'R .\\Dev']],
      ['catalog', 'SSISDB', 1, []],
      ['folder:Finance', 'Finance', 2, ['A Finance\\Test', 'A Finance\\Dev']],
      ['folder:Shared', 'Shared', 2, ['A Shared\\Prod taken', 'A Shared\\Test']]
    ])
    // The filter matches "folder\environment", case-insensitively, and drops empty groups.
    expect(referenceTree(project, 'shared\\').map(group => group.id)).toEqual(['catalog', 'folder:Shared'])
    expect(referenceTree(project, 'DEV').map(group => [group.id, group.items.length])).toEqual([['local', 1], ['catalog', 0], ['folder:Finance', 1]])
    expect(referenceTree(project, 'nothing')).toEqual([])
    // An absolute reference to the project's own folder is a different reference from the relative one, as in SSISDB.
    expect(alreadyReferenced(project, { type: 'A', folder: 'Finance', environment: 'Test' })).toBe(false)
    expect(alreadyReferenced(project, { type: 'A', folder: 'Shared', environment: 'Prod' })).toBe(true)
    expect([sameChoice({ type: 'R', folder: 'Finance', environment: 'Test' }, { type: 'R', folder: 'Finance', environment: 'Test' }), sameChoice({ type: 'R', folder: 'Finance', environment: 'Test' }, { type: 'A', folder: 'Finance', environment: 'Test' }), sameChoice(undefined, undefined)]).toEqual([true, false, false])
  })
  it('hedges counts when the project\'s read was cut short', () => {
    expect(referencesText.bound(3, true)).toBe('At least 3 parameters are bound to environment variables.')
    expect(referencesText.bound(1)).toBe('1 parameter is bound to environment variables.')
  })
  it('stays quick at the row cap: the list and the tree derive in linear time', () => {
    const rows = 2048
    const big: SsisProjectModel = {
      ...project, truncated: true,
      references: Array.from({ length: rows }, (_, index) => ({ id: index + 1, type: 'A' as const, folder: `F${index % 64}`, environment: `E${index}`, validationStatus: 'N' })),
      environments: Array.from({ length: rows }, (_, index) => ({ folder: `F${index % 64}`, name: `E${index}`, variables: 3 })),
      bindings: Array.from({ length: rows }, (_, index) => ({ parameter: `P${index}`, variable: `V${index % 512}` })),
      bindingVariables: Array.from({ length: rows }, (_, index) => ({ folder: `F${index % 64}`, environment: `E${index}`, variable: `V${index % 512}` }))
    }
    const started = cpuNow()
    referencesTable(big)
    for (const filter of ['', 'f1', 'f1\\e1', 'e20']) referenceTree(big, filter)
    lostByRemoving(big, 1)
    // Quadratic derivations took over a second here; linear ones take a few milliseconds.
    expect(cpuNow() - started).toBeLessThan(700)
  })
  it('shows the list with the environment folder, variables and what each reference supplies', () => {
    expect(referencesTable(project).rows).toEqual([['Test', '.', '2', '2 (Port, Daily.dtsx › Path)', 'Not validated'], ['Prod', 'Shared', '1', '1 (Daily.dtsx › Path)', 'V']])
  })
  it('validates reference actions strictly: a relative reference is to the project\'s own folder', () => {
    const add = { verb: 'addReference', folder: 'Finance', project: 'Loads', type: 'R', environmentFolder: 'Finance', environment: 'Test' }
    expect(ssisActionSchema.safeParse(add).success).toBe(true)
    expect(ssisActionSchema.safeParse({ ...add, environmentFolder: 'Shared' }).success).toBe(false)
    expect(ssisActionSchema.safeParse({ ...add, type: 'A', environmentFolder: 'Shared' }).success).toBe(true)
    expect(ssisActionSchema.safeParse({ ...add, environment: '' }).success).toBe(false)
    expect(ssisActionSchema.safeParse({ ...add, environment: 'x'.repeat(129) }).success).toBe(false)
    expect(ssisActionSchema.safeParse({ ...add, environment: 'a\u0000b' }).success).toBe(false)
    expect(ssisActionSchema.safeParse({ ...add, extra: 1 }).success).toBe(false)
    expect(ssisActionSchema.safeParse({ verb: 'removeReference', folder: 'Finance', project: 'Loads', referenceId: 7 }).success).toBe(true)
    expect(ssisActionSchema.safeParse({ verb: 'removeReference', folder: 'Finance', project: 'Loads', referenceId: -1 }).success).toBe(false)
    expect(commandDescriptor('ssis.addReference')).toMatchObject({ menus: [{ menu: 'output.context', when: "outputView == 'live' && outputLiveRows == 'ssisReference'" }] })
  })
})

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
const settled = async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) }

function opened(authentication?: 'sql') {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.api.describeSsis.mockImplementation(async () => ({ ok: true, value: { model: project, revision: 'a'.repeat(64), elapsedMs: 1 } }))
  fixture.connect({ ...connectionInfo('c1'), engineEdition: 3, ...authentication ? { authentication: { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' } } } : {} })
  const service = fixture.ssisProperties
  const id = service.open({ id: 1, connectionId: 'c1', kind: 'ssisProject', lost: false, ref: { type: 'object', object: { kind: 'ssisProject', ssisFolder: 'Finance', name: 'Loads' } } } as unknown as ExplorerMenuNode)
  return { ...fixture, service, id }
}

describe('Project Properties References editing', () => {
  it('adds a reference through ssis.execute, notifies via toast, reads the project again and selects the new row', async () => {
    const { service, api, notifications, id } = opened()
    await settled()
    expect(service.canEditReferences(id)).toBe(true)
    service.openAddReference(id)
    service.chooseReference(id, { type: 'A', folder: 'Shared', environment: 'Test' })
    expect(service.get(id)!.references).toMatchObject({ adding: true, choice: { environment: 'Test' } })
    const write = deferred<ApiResult<SsisExecuteResult>>()
    api.executeSsis.mockReturnValueOnce(write.promise)
    const after: SsisProjectModel = {
      ...project,
      references: [...project.references, { id: 9, type: 'A', folder: 'Shared', environment: 'Test', validationStatus: 'N' }]
    }
    api.describeSsis.mockResolvedValueOnce({ ok: true, value: { model: after, revision: 'b'.repeat(64), elapsedMs: 1 } })
    const reads = api.describeSsis.mock.calls.length
    const confirm = service.confirmAddReference(id)
    expect(service.get(id)!.references).toMatchObject({ adding: false, writing: { text: 'Add the reference to Shared\\Test' } })
    // One write at a time: nothing else starts while it runs.
    expect(service.canEditReferences(id)).toBe(false)
    expect((api.executeSsis.mock.calls[0][0] as SsisExecuteRequest)).toMatchObject({ connectionId: 'c1', action: { verb: 'addReference', folder: 'Finance', project: 'Loads', type: 'A', environmentFolder: 'Shared', environment: 'Test' } })
    write.resolve({ ok: true, value: { steps: [{ status: 'done', title: 'Add the environment reference' }], elapsedMs: 1 } })
    await confirm
    await settled()
    expect(service.get(id)!.references).toMatchObject({ writing: undefined, selected: 9, selectAdded: { id: 9, seq: 1 } })
    service.consumeAddedReference(id, 1)
    expect(service.get(id)!.references.selectAdded).toBeUndefined()
    expect(notifications.getSnapshot().visible.at(-1)).toMatchObject({ severity: 'success', key: 'ssis.catalog.action', message: 'Add the reference to Shared\\Test: done.' })
    expect(api.describeSsis.mock.calls.length).toBe(reads + 1)
  })
  it('reads the project again after a write, superseding a read that started during it', async () => {
    const { service, api, id } = opened()
    await settled()
    service.selectReference(id, 8)
    service.askRemoveReference(id)
    const write = deferred<ApiResult<SsisExecuteResult>>()
    api.executeSsis.mockReturnValueOnce(write.promise)
    const confirm = service.confirmRemoveReference(id)
    // F5 during the write: its read may see the catalog before the write commits.
    const early = deferred<ApiResult<SsisDescribeResult>>()
    api.describeSsis.mockReturnValueOnce(early.promise)
    service.refresh(id)
    expect(service.get(id)!.loading).toBe(true)
    const before = api.describeSsis.mock.calls.length
    const after = { ...project, references: [project.references[0]] }
    api.describeSsis.mockResolvedValueOnce({ ok: true, value: { model: after, revision: 'b'.repeat(64), elapsedMs: 1 } })
    write.resolve({ ok: true, value: { steps: [{ status: 'done', title: 'Remove the environment reference' }], elapsedMs: 1 } })
    await confirm
    await settled()
    expect(api.describeSsis.mock.calls.length).toBe(before + 1)
    expect(api.cancelSsis).toHaveBeenCalledWith([(api.describeSsis.mock.calls[before - 1][0] as { requestId: string }).requestId])
    // The early read answers last, with the old list: it is dropped.
    early.resolve({ ok: true, value: { model: project, revision: 'a'.repeat(64), elapsedMs: 1 } })
    await settled()
    expect(service.get(id)!.model).toEqual(after)
  })
  it('drops the choice when the filter hides it, so Add never adds what the list no longer shows', async () => {
    const { service, api, id } = opened()
    await settled()
    service.openAddReference(id)
    service.chooseReference(id, { type: 'A', folder: 'Shared', environment: 'Test' })
    service.setReferenceFilter(id, 'shared')
    expect(service.get(id)!.references.choice).toEqual({ type: 'A', folder: 'Shared', environment: 'Test' })
    service.setReferenceFilter(id, 'dev')
    expect(service.get(id)!.references).toMatchObject({ filter: 'dev', choice: undefined })
    await service.confirmAddReference(id)
    expect(api.executeSsis).not.toHaveBeenCalled()
  })
  it('refuses a reference the project already holds without asking the server', async () => {
    const { service, api, id } = opened()
    await settled()
    service.openAddReference(id)
    service.chooseReference(id, { type: 'R', folder: 'Finance', environment: 'Test' })
    await service.confirmAddReference(id)
    expect(api.executeSsis).not.toHaveBeenCalled()
  })
  it('asks before removing, and reports the catalog\'s refusal via notification', async () => {
    const { service, api, notifications, id } = opened()
    await settled()
    expect(service.canRemoveReference(id)).toBe(false)
    service.selectReference(id, 7)
    expect(service.canRemoveReference(id)).toBe(true)
    service.askRemoveReference(id)
    expect(service.get(id)!.references).toMatchObject({ removing: 7, selected: 7 })
    // A reference the model does not hold is not asked about.
    service.closeReferencePanels(id)
    service.askRemoveReference(id, 99)
    expect(service.get(id)!.references.removing).toBeUndefined()
    service.askRemoveReference(id, 7)
    api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [], elapsedMs: 1, error: { code: 'PERMISSION_DENIED', message: 'You need MODIFY on the project.', retryable: false } } })
    await service.confirmRemoveReference(id)
    await settled()
    expect((api.executeSsis.mock.calls[0][0] as SsisExecuteRequest).action).toEqual({ verb: 'removeReference', folder: 'Finance', project: 'Loads', referenceId: 7 })
    expect(service.get(id)!.references).toMatchObject({ removing: undefined, writing: undefined })
    expect(notifications.getSnapshot().visible.at(-1)).toMatchObject({ severity: 'error', key: 'ssis.catalog.action', message: 'You need MODIFY on the project.' })
    // A failure of main's is a notification too.
    service.askRemoveReference(id, 7)
    api.executeSsis.mockResolvedValueOnce({ ok: false, error: 'The SQL backend stopped.', code: 'BACKEND_LOST' })
    await service.confirmRemoveReference(id)
    await settled()
    expect(notifications.getSnapshot().visible.at(-1)).toMatchObject({ severity: 'error', key: 'ssis.catalog.action', message: 'The SQL backend stopped.' })
  })
  it('stays read-only for a SQL Server login on a box server, as SSISDB refuses it', async () => {
    const { service, id } = opened('sql')
    await settled()
    expect(service.referencesReadOnly(id)).toBe(referencesReadOnlyReason)
    expect(service.canEditReferences(id)).toBe(false)
    service.openAddReference(id)
    expect(service.get(id)!.references.adding).toBe(false)
  })
})
