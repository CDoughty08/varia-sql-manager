// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SsisCandidate from '../src/renderer/src/agent/SsisCandidate'
import { SsisCandidateService } from '../src/renderer/src/agent/SsisCandidateService'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { EditorGroupService } from '../src/renderer/src/services/editor-groups'
import { PaneService } from '../src/renderer/src/services/panes'
import type { VariaApi } from '../src/shared/contracts'
import type { SsisExecutionOverview } from '../src/shared/ssis/schema'
import { deferred, documentFixture } from './fixtures/documents'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Answer = Awaited<ReturnType<VariaApi['executionSsis']>>
const answer = (change: Partial<SsisExecutionOverview> = {}, text = 'Reading input'): Answer => ({
  ok: true, value: { elapsedMs: 1, model: {
    overview: {
      id: 41, folder: 'Finance', project: 'Loads', package: 'Daily.dtsx', created: '2026-12-12T09:01:00Z',
      started: '2026-12-12T09:02:00Z', now: '2026-12-12T09:05:00Z', status: 2,
      caller: 'reader', executedAs: 'runner', use32bit: false, ...change
    }, messages: [
      { id: 1, type: 70, time: '2026-12-12T09:03:00Z', message: text },
      { id: 2, type: 70, time: '2026-12-12T09:04:00Z', message: 'Writing output' }
    ], truncated: false,
    counts: [], runs: [], tasks: [], tasksTruncated: false, parameters: []
  } }
})
const cleanups: (() => void)[] = []
afterEach(() => { for (const close of cleanups.splice(0)) close() })

function setup() {
  const { documents } = documentFixture()
  const connections = new ConnectionService()
  const panes = new PaneService()
  const groups = new EditorGroupService(documents)
  panes.set({ ...panes.getSnapshot(), editor: true })
  for (const id of ['local', 'remote']) connections.add({ ...connectionInfo(id), displayName: 'Warehouse' }, connectionOptions)
  const targets: Record<string, string> = { local: 'first', remote: 'second' }
  const api = {
    executionSsis: vi.fn<VariaApi['executionSsis']>(async () => answer()),
    cancelSsis: vi.fn<VariaApi['cancelSsis']>(async () => ({ ok: true, value: { cancelled: 1 } }))
  }
  const service = new SsisCandidateService({ documents, panes, groups, api, connections, targetIdOf: id => targets[id] })
  const source = documents.newQuery('', 'Step', 'local').id
  const open = (connection = 'remote', id = 41, selected = true) => service.open(source, connection, id, false, () => selected)
  cleanups.push(() => { service.dispose(); documents.dispose() })
  return { service, open, api, sources: { source, targets }, documents, groups, panes, connections }
}

describe('Read-only SSIS candidates from job steps', () => {
  it('labels duplicate server choices consistently when the last session opens first', () => {
    const { service, open, connections } = setup()
    for (const [id, login] of [['one', 'alice'], ['two', 'bob'], ['three', 'bob']]) {
      connections.add({ ...connectionInfo(id), server: 'warehouse-sql', login }, connectionOptions)
    }
    expect(service.get(open('three'))?.label).toBe('warehouse-sql · bob (2)')
    expect(service.get(open('one'))?.label).toBe('warehouse-sql · alice')
    expect(service.get(open('two'))?.label).toBe('warehouse-sql · bob')
  })

  it('resolves only the chosen server, keeps candidates separate from trusted actions and reuses a matching candidate', async () => {
    const { service, open, api, documents } = setup()
    const remote = open()
    await vi.waitFor(() => expect(service.get(remote)?.status).toBe('ready'))
    expect(documents.get(remote)).toMatchObject({ kind: 'ssisCandidate', connectionId: 'remote', database: 'SSISDB' })
    expect(api.executionSsis).toHaveBeenCalledWith({ connectionId: 'remote', executionId: 41, requestId: expect.any(String) })
    expect(service.get(remote)?.detail).not.toHaveProperty('parameters')
    expect(open()).toBe(remote)
    expect(api.executionSsis).toHaveBeenCalledTimes(1)
    const local = open('local')
    expect(remote).not.toBe(local)
    expect(documents.get(remote)?.name).not.toBe(documents.get(local)?.name)
    expect(service.get(remote)?.status).toBe('ready')
    expect(api.executionSsis).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: 'local' }))
  })

  it('refuses malformed hints, stale source selections, unconnected targets and non-SQL providers before reading', () => {
    const { open, connections, api } = setup()
    connections.add({ ...connectionInfo('bq'), providerId: 'bigquery' }, connectionOptions)
    for (const input of [0, -1, 3.5, Number.MAX_SAFE_INTEGER + 1]) expect(() => open('remote', input)).toThrow()
    expect(() => open('missing')).toThrow()
    expect(() => open('bq')).toThrow()
    expect(() => open('remote', 41, false)).toThrow()
    connections.remove('local')
    expect(() => open()).toThrow()
    expect(api.executionSsis).not.toHaveBeenCalled()
  })

  it('rechecks the source after opening the destination and before sending a read', () => {
    const { service, api, sources } = setup()
    const selected = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    const id = service.open(sources.source, 'remote', 41, false, selected)
    expect(service.get(id)?.status).toBe('disconnected')
    expect(api.executionSsis).not.toHaveBeenCalled()
  })

  it('drops late answers after a target change even when the handle and server are unchanged', async () => {
    const { open, service, api, sources } = setup()
    const gate = deferred<Answer>()
    api.executionSsis.mockReturnValueOnce(gate.promise)
    const id = open()
    sources.targets.remote = 'replacement'
    gate.resolve(answer())
    await vi.waitFor(() => expect(service.get(id)?.status).toBe('disconnected'))
    expect(service.get(id)?.detail).toBeUndefined()
    service.refresh(id)
    expect(api.executionSsis).toHaveBeenCalledTimes(1)
    expect(open()).not.toBe(id)
  })

  it('requires an explicit new choice after reconnecting the same server', async () => {
    const { open, connections, service, api, documents } = setup()
    const id = open()
    await vi.waitFor(() => expect(service.get(id)?.status).toBe('ready'))
    connections.remove('remote')
    connections.add({ ...connectionInfo('remote', 2), displayName: 'Warehouse' }, connectionOptions)
    expect(service.get(id)).toMatchObject({ status: 'disconnected', detail: undefined })
    service.refresh(id)
    expect(api.executionSsis).toHaveBeenCalledTimes(1)
    const next = open()
    expect(next).not.toBe(id)
    expect(documents.get(next)?.name).not.toBe(documents.get(id)?.name)
  })

  it('cancels hidden and closed reads, discards obsolete messages and reads again only when visible', async () => {
    const { open, documents, groups, service, api, sources } = setup()
    const first = deferred<Answer>(), last = deferred<Answer>()
    api.executionSsis.mockReturnValueOnce(first.promise)
    const id = open()
    const split = (hidden: boolean) => groups.update({ activeGroup: 'job', groups: [
      { id: 'job', documents: [sources.source], active: sources.source }, { id: 'candidate', documents: [id], active: id, hidden }
    ] })
    split(false)
    documents.activate(sources.source)
    expect(service.get(id)?.status).toBe('loading')
    split(true)
    expect(api.cancelSsis).toHaveBeenCalledWith([api.executionSsis.mock.calls[0][0].requestId])
    split(false)
    await vi.waitFor(() => expect(service.get(id)?.status).toBe('ready'))
    first.resolve(answer({}, 'Obsolete data'))
    await first.promise
    expect(service.get(id)?.detail?.messages[0].message).toBe('Reading input')
    api.executionSsis.mockReturnValueOnce(last.promise)
    service.refresh(id)
    service.refresh(id)
    expect(api.executionSsis).toHaveBeenCalledTimes(3)
    await documents.close(id)
    expect(api.cancelSsis).toHaveBeenLastCalledWith([api.executionSsis.mock.calls[2][0].requestId])
    last.resolve(answer())
    await last.promise
    expect(service.get(id)).toBeUndefined()
  })

  it('restores the keyboard-selected message in the mounted grid after returning from the job step', async () => {
    const fixture = workbenchFixture({ windowsClient: true })
    const { documents, api, ssisCandidates, panes } = fixture
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove(); fixture.dispose() })
    panes.set({ ...panes.getSnapshot(), editor: true })
    api.push(readyBackend())
    fixture.connect(connectionInfo('server'))
    api.executionSsis.mockResolvedValue(answer())
    const source = documents.newQuery('', 'Step', 'server').id
    const id = ssisCandidates.open(source, 'server', 41, false, () => true)
    await vi.waitFor(() => expect(ssisCandidates.get(id)?.status).toBe('ready'))
    const show = () => act(async () => {
      documents.activate(id)
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench, children: createElement(SsisCandidate, { documentId: id })
      }))
    })
    const move = (key: string) => act(async () => {
      const grid = host.querySelector<HTMLElement>('[role="grid"]')!
      grid.focus()
      grid.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
    const selected = () => host.querySelector('[aria-label="Selected candidate message"]')?.textContent
    await show()
    await move('ArrowDown')
    expect(selected()).toBe('Writing output')
    await act(async () => {
      documents.activate(source)
      root.render(null)
    })
    await show()
    expect(api.executionSsis).toHaveBeenCalledOnce()
    expect(ssisCandidates.get(id)?.detail?.grid.selection?.active.row).toBe(1)
    expect(selected()).toBe('Writing output')
    await move('ArrowUp')
    expect(selected()).toBe('Reading input')
  })

  it('retains the snapshot, grid and selected message through tab switches and a cancelled refresh', async () => {
    const { open, service, api, documents, sources } = setup()
    const id = open()
    await vi.waitFor(() => expect(service.get(id)?.status).toBe('ready'))
    const detail = service.get(id)!.detail!
    service.selectMessage(id, detail.key, 0)
    for (let i = 0; i < 3; i++) {
      documents.activate(sources.source)
      documents.activate(id)
    }
    expect(api.executionSsis).toHaveBeenCalledTimes(1)
    const pending = deferred<Answer>()
    api.executionSsis.mockReturnValueOnce(pending.promise)
    service.refresh(id)
    documents.activate(sources.source)
    pending.resolve(answer({}, 'Obsolete data'))
    await pending.promise
    documents.activate(id)
    expect(service.get(id)?.detail?.grid).toBe(detail.grid)
    expect(service.get(id)?.detail?.messages).toBe(detail.messages)
    expect(service.get(id)?.detail?.selected).toBe(0)
    expect(api.executionSsis).toHaveBeenCalledTimes(2)
  })

  it.each([{ id: 42 }, { package: 'Another.dtsx' }, { created: '2026-12-11T09:01:00Z' }])('never substitutes a changed occurrence %o', async change => {
    const { open, service, api, documents, sources } = setup()
    const id = open()
    await vi.waitFor(() => expect(service.get(id)?.status).toBe('ready'))
    documents.activate(sources.source)
    api.executionSsis.mockResolvedValueOnce(answer(change))
    documents.activate(id)
    expect(api.executionSsis).toHaveBeenCalledTimes(1)
    service.refresh(id)
    await vi.waitFor(() => expect(service.get(id)?.status).toBe('changed'))
    expect(service.get(id)?.detail).toBeUndefined()
    service.refresh(id)
    expect(api.executionSsis).toHaveBeenCalledTimes(2)
  })

  it('shows access denial as unavailable, permits only a new read and renders the selected target and path', async () => {
    const { open, service, api } = setup()
    api.executionSsis.mockResolvedValueOnce({ ok: false, error: 'Access denied', code: 'PERMISSION_DENIED' })
    const id = open()
    await vi.waitFor(() => expect(service.get(id)?.error).toBe('Access denied'))
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const render = () => renderToStaticMarkup(createElement(WorkbenchProvider, {
      workbench: { ...fixture, ssisCandidates: service } as unknown as Workbench,
      children: createElement(SsisCandidate, { documentId: id })
    }))
    expect(render()).toContain('Access denied')
    service.refresh(id)
    await vi.waitFor(() => expect(service.get(id)?.status).toBe('ready'))
    const view = render()
    for (const text of ['Read-only snapshot', 'SSIS candidate #41', 'remote.example', 'Finance / Loads / Daily.dtsx', '2026-12-12 09:02:00', 'Candidate messages']) expect(view).toContain(text)
    expect(view).not.toMatch(/Stop Operation|Re-run|Execute Package/)
  })
})
