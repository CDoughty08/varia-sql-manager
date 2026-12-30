import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionOptions } from '../src/shared/contracts'
import type { ConnectionAuthentication, ConnectionDetails } from '../src/shared/connection-targets'
import { adoptConnection, capturePendingQuery, executePendingQuery, finishConnectionDetails, needsDetailsConfirmation, pendingQueryCallbacks } from '../src/renderer/src/services/connection-opening'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { ConnectionService, type ConnectionAttempt, type TargetConnectionInfo } from '../src/renderer/src/services/connections'
import { ConnectionTargetService, type ConnectionCompletion } from '../src/renderer/src/services/connection-targets'
import { connectionOptions, workbenchFixture } from './fixtures/workbench'
import type { SqlServerTargetOptions } from '../src/shared/connection-targets'

const uuid = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const authentication: ConnectionAuthentication = { principal: { provider: 'sqlserver', authentication: 'sql', id: 'reader' } }
const current: ConnectionDetails = { displayName: 'Reporting', color: '#123456', environment: 'Test', autoReconnect: 'inherit' }
const selected: ConnectionDetails = { displayName: 'Production reporting', color: '#abcdef', environment: 'Production', autoReconnect: 'off' }
const options: ConnectionOptions = { ...connectionOptions, displayName: current.displayName, color: current.color, environment: current.environment }
const receipt = (target = 1, handle = 101, generation = 1): TargetConnectionInfo => ({
  id: uuid(handle), targetId: uuid(target), generation, server: options.server, database: options.database, serverVersion: '17.0', authentication
})
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
function fixture() {
  const targets = new ConnectionTargetService(), connections = new ConnectionService(targets)
  cleanups.push(() => { connections.dispose(); targets.dispose() })
  return { connections, targets }
}
function open(connections: ConnectionService, info = receipt(), chosen = options, details = current) {
  const previous = connections.get(info.targetId ?? info.id)
  const attempt = previous && connections.isLive(previous.id) ? undefined : connections.beginConnect(chosen, info.generation, info.targetId, details)
  return adoptConnection(connections, info, chosen, details, attempt)
}

describe('successful connection adoption', () => {
  it('uses the main target receipt to reuse the exact authenticated live handle without another root or details prompt', () => {
    const { connections, targets } = fixture(), info = receipt()
    const first = open(connections, info)!
    expect(first).toMatchObject({ id: info.id, targetId: info.targetId, generation: 1, reused: false })
    expect(needsDetailsConfirmation(first)).toBe(false)
    const before = targets.getSnapshot()
    const again = adoptConnection(connections, info, options)!
    expect(again).toMatchObject({ id: info.id, targetId: info.targetId, previousId: info.id, reused: true })
    expect(needsDetailsConfirmation(again)).toBe(false)
    expect(finishConnectionDetails(connections, again, 'current')?.id).toBe(info.id)
    expect(targets.getSnapshot()).toEqual(before)
    expect(connections.getSnapshot()).toHaveLength(1)
    expect(connections.get(info.targetId!)?.id).toBe(info.id)
    expect(JSON.stringify(targets.exportWorkspace())).not.toMatch(/password|never-keep-this|lifecycle|generation/)
  })

  it('keeps distinct main target IDs separate even when their nonsecret settings and account evidence are equal', () => {
    const { connections, targets } = fixture()
    const first = open(connections, receipt(1, 101))!, second = open(connections, receipt(2, 102))!
    expect([first.reused, second.reused]).toEqual([false, false])
    expect(targets.getSnapshot().map(target => target.id)).toEqual([uuid(1), uuid(2)])
    expect(targets.get(uuid(1))?.options).toEqual(targets.get(uuid(2))?.options)
    expect(connections.getSnapshot().map(connection => connection.id)).toEqual([uuid(101), uuid(102)])
  })

  it('reconnects one stable target in its original position while replacing only its runtime handle', () => {
    const { connections, targets } = fixture()
    open(connections, receipt(1, 101))
    open(connections, receipt(2, 102))
    connections.disconnected(uuid(101))
    expect(connections.get(uuid(1))).toMatchObject({ id: uuid(101), targetId: uuid(1), lost: true, inExplorer: true })
    const reconnected = open(connections, receipt(1, 103))!
    expect(reconnected).toMatchObject({ id: uuid(103), targetId: uuid(1), previousId: uuid(101), reused: true })
    expect(targets.getSnapshot().map(target => target.id)).toEqual([uuid(1), uuid(2)])
    expect(connections.getSnapshot().map(connection => connection.id)).toEqual([uuid(103), uuid(102)])
    expect(targets.get(uuid(1))?.details).toEqual(current)
    expect(connections.get(uuid(101))).toBeUndefined()
  })

  it('rejects an older-generation receipt without adopting it or replacing the remembered target', () => {
    const { connections, targets } = fixture()
    open(connections)
    connections.markLostBefore(2)
    const before = targets.getSnapshot()
    expect(adoptConnection(connections, receipt(1, 103, 1), options)).toBeUndefined()
    expect(targets.getSnapshot()).toBe(before)
    expect(connections.get(uuid(1))).toMatchObject({ id: uuid(101), lost: true })
  })

  it('rejects receipts without authoritative target and account evidence', () => {
    const { connections } = fixture()
    const { targetId: _targetId, authentication: _authentication, ...first } = receipt()
    expect(adoptConnection(connections, first, options)).toBeUndefined()
    expect(adoptConnection(connections, { ...first, targetId: uuid(1) }, options)).toBeUndefined()
    expect(adoptConnection(connections, { ...first, authentication }, options)).toBeUndefined()
    expect(adoptConnection(connections, first, options)).toBeUndefined()
    expect(connections.getSnapshot()).toEqual([])
  })
})

describe('registry connection attempt ownership', () => {
  it('keeps a new provisional root new and retains its selected reconnect preference after authentication', () => {
    const { connections, targets } = fixture()
    const attempt = connections.beginConnect(options, 1, uuid(1), selected)!
    expect(attempt.created).toBe(true)
    expect(targets.get(uuid(1))?.lifecycle.state).toBe('connecting')
    const opened = adoptConnection(connections, receipt(), options, selected, attempt)!
    expect(opened.reused).toBe(false)
    expect(opened.previousId).toBeUndefined()
    expect(needsDetailsConfirmation(opened)).toBe(false)
    expect(targets.get(uuid(1))?.details).toEqual(selected)
    expect(connections.get(uuid(1))).toMatchObject({ id: uuid(101), targetId: uuid(1), lifecycle: { state: 'connected' } })
  })

  it('requires a current operation before adopting a new authenticated handle', () => {
    const { connections, targets } = fixture()
    expect(connections.accept(receipt(), options, uuid(1), authentication)).toEqual({ status: 'stale', dispose: { id: uuid(101), generation: 1 } })
    expect(targets.getSnapshot()).toEqual([])
    expect(connections.getSnapshot()).toEqual([])
  })

  it.each(['cancel', 'remove', 'loss', 'replacement'] as const)('rejects a late authenticated handle after attempt %s without restoring its target', change => {
    const { connections, targets } = fixture()
    const attempt = connections.beginConnect(options, 1, uuid(1), current)!
    if (change === 'cancel') connections.cancelAttempt(attempt)
    if (change === 'remove') targets.removeFromExplorer(uuid(1))
    if (change === 'loss') connections.markLostBefore(2)
    let replacement: ConnectionAttempt | undefined
    if (change === 'replacement') {
      targets.cancelConnect(uuid(1))
      replacement = connections.beginConnect(options, 1, uuid(1), current)!
    }
    const before = targets.getSnapshot()
    expect(connections.accept(receipt(), options, uuid(1), authentication, attempt)).toEqual({ status: 'stale', dispose: { id: uuid(101), generation: 1 } })
    expect(targets.getSnapshot()).toBe(before)
    expect(connections.isLive(uuid(1))).toBe(false)
    if (change === 'remove') expect(targets.get(uuid(1))?.inExplorer).toBe(false)
    if (replacement) {
      expect(targets.operation(uuid(1))).toBe(replacement.operation)
      expect(connections.accept(receipt(1, 103), options, uuid(1), authentication, replacement)).toEqual({ status: 'accepted' })
      expect(connections.get(uuid(1))?.id).toBe(uuid(103))
    }
  })

  it('adopts the main owner of an equivalent connect and retires the caller\'s provisional root', () => {
    const { connections, targets } = fixture()
    open(connections)
    const ownerBefore = targets.get(uuid(1)), attempt = connections.beginConnect(options, 1, uuid(2), selected)!
    const opened = adoptConnection(connections, receipt(), options, selected, attempt)!
    expect(opened).toMatchObject({ id: uuid(101), targetId: uuid(1), reused: true, current, selected })
    expect(needsDetailsConfirmation(opened)).toBe(true)
    expect(targets.getSnapshot().map(target => target.id)).toEqual([uuid(1)])
    expect(targets.get(uuid(1))?.lifecycle).toEqual(ownerBefore?.lifecycle)
    expect(connections.getSnapshot()).toHaveLength(1)
  })

  it('does not let a cancelled joining caller adopt or dispose an accepted owner\'s handle', () => {
    const { connections, targets } = fixture()
    open(connections)
    const attempt = connections.beginConnect(options, 1, uuid(2), selected)!
    connections.cancelAttempt(attempt)
    const before = targets.getSnapshot(), completions: ConnectionCompletion[] = []
    expect(adoptConnection(connections, receipt(), options, selected, attempt, completion => completions.push(completion))).toBeUndefined()
    expect(completions).toEqual([{ status: 'in-use', targetId: uuid(1) }])
    expect(targets.getSnapshot()).toBe(before)
    expect(connections.get(uuid(1))).toMatchObject({ id: uuid(101), lifecycle: { state: 'connected' } })
  })

  it('reuses an offline main-selected target in its original position and keeps its details until the user chooses', () => {
    const { connections, targets } = fixture()
    open(connections)
    open(connections, receipt(2, 102))
    connections.disconnected(uuid(101))
    const attempt = connections.beginConnect(options, 1, uuid(3), selected)!
    const opened = adoptConnection(connections, receipt(1, 103), options, selected, attempt)!
    expect(opened).toMatchObject({ id: uuid(103), targetId: uuid(1), previousId: uuid(101), reused: true, current, selected })
    expect(needsDetailsConfirmation(opened)).toBe(true)
    expect(targets.getSnapshot().map(target => target.id)).toEqual([uuid(1), uuid(2)])
    expect(targets.get(uuid(1))?.details).toEqual(current)
    expect(connections.getSnapshot().map(connection => connection.id)).toEqual([uuid(103), uuid(102)])
    expect(finishConnectionDetails(connections, opened, 'current')?.id).toBe(uuid(103))
    expect(targets.get(uuid(1))?.details).toEqual(current)
  })

  it.each(['remove', 'remove-and-reveal', 'replacement'] as const)('rejects offline reuse after an intervening %s even if its final state looks the same', change => {
    const { connections, targets } = fixture()
    open(connections)
    connections.disconnected(uuid(101))
    const attempt = connections.beginConnect(options, 1, uuid(3), selected)!
    if (change === 'remove' || change === 'remove-and-reveal') expect(targets.removeFromExplorer(uuid(1))).toBe(true)
    if (change === 'remove-and-reveal') expect(targets.reveal(uuid(1))).toBe(true)
    if (change === 'replacement') {
      expect(open(connections, receipt(1, 104))).toBeDefined()
      connections.disconnected(uuid(104))
    }
    const before = targets.get(uuid(1)), completions: ConnectionCompletion[] = []
    expect(adoptConnection(connections, receipt(1, 103), options, selected, attempt, completion => completions.push(completion))).toBeUndefined()
    expect(completions).toEqual([{ status: 'stale', dispose: { id: uuid(103), generation: 1 } }])
    expect(targets.get(uuid(1))).toEqual(before)
    expect(targets.get(uuid(3))).toBeUndefined()
    expect(targets.get(uuid(1))?.lifecycle.state).toBe('disconnected')
    expect(targets.get(uuid(1))?.details).toEqual(current)
    expect(connections.isLive(uuid(1))).toBe(false)
    if (change === 'remove') expect(targets.get(uuid(1))?.inExplorer).toBe(false)
    if (change === 'replacement') expect(connections.get(uuid(1))?.id).toBe(uuid(104))
  })

  it('allows presentation edits during offline authentication and rejects a review made stale by another presentation edit', () => {
    const { connections, targets } = fixture()
    open(connections)
    connections.disconnected(uuid(101))
    const attempt = connections.beginConnect(options, 1, uuid(3), selected)!
    const renamed = { ...current, displayName: 'Renamed during authentication' }
    targets.setDetails(uuid(1), renamed)
    const opened = adoptConnection(connections, receipt(1, 103), options, selected, attempt)!
    expect(opened).toMatchObject({ id: uuid(103), targetId: uuid(1), reused: true, current: renamed })
    expect(targets.getSnapshot().map(target => target.id)).toEqual([uuid(1)])
    expect(needsDetailsConfirmation(opened)).toBe(true)
    const editedAgain = { ...renamed, environment: 'Staging' }
    targets.setDetails(uuid(1), editedAgain)
    expect(finishConnectionDetails(connections, opened, 'selected')).toBeUndefined()
    expect(finishConnectionDetails(connections, opened, 'current')).toBeUndefined()
    expect(targets.get(uuid(1))?.details).toEqual(editedAgain)
    expect(connections.get(uuid(1))).toMatchObject({ id: uuid(103), lifecycle: { state: 'connected' } })
  })
  it('rejects a late offline receipt after its target was pruned and recreated with identical persisted details', () => {
    const { connections, targets } = fixture()
    open(connections)
    connections.disconnected(uuid(101))
    const original = targets.exportWorkspace().targets[0]
    const attempt = connections.beginConnect(options, 1, uuid(3), selected)!
    targets.removeFromExplorer(uuid(1))
    expect(targets.pruneUnreferenced(new Set([uuid(3)]))).toEqual([uuid(1)])
    targets.add(original)
    expect(adoptConnection(connections, receipt(1, 103), options, selected, attempt)).toBeUndefined()
    expect(targets.getSnapshot().map(target => target.id)).toEqual([uuid(1)])
    expect(targets.get(uuid(1))?.lifecycle.state).toBe('disconnected')
  })

  it('shadows a legacy entry when its stable target is provisionally registered, leaving exactly one Explorer root', () => {
    const { connections, targets } = fixture()
    const { targetId: _targetId, authentication: _authentication, ...legacy } = receipt()
    connections.add(legacy, options)
    const legacyTarget = connections.get(legacy.id)!.targetId!
    connections.disconnected(legacy.id)
    const attempt = connections.beginConnect(options, 1, legacyTarget, current)!
    expect(attempt.created).toBe(true)
    expect(connections.getSnapshot()).toHaveLength(1)
    expect(connections.getSnapshot()[0]).toMatchObject({ id: legacy.id, targetId: legacyTarget, lost: true, lifecycle: { state: 'connecting' } })
    const opened = adoptConnection(connections, { ...receipt(1, 103), targetId: legacyTarget }, options, current, attempt)!
    expect(opened).toMatchObject({ id: uuid(103), targetId: legacyTarget })
    expect(targets.getSnapshot()).toHaveLength(1)
    expect(connections.getSnapshot()).toHaveLength(1)
    expect(connections.getSnapshot()[0]).toMatchObject({ id: uuid(103), targetId: legacyTarget, lifecycle: { state: 'connected' } })
    expect(connections.get(legacy.id)).toBeUndefined()
    connections.disconnected(uuid(103))
    connections.remove(uuid(103))
    expect(targets.pruneUnreferenced(new Set())).toEqual([legacyTarget])
    expect(connections.getSnapshot()).toEqual([])
  })
})

describe('selected connection details confirmation', () => {
  it('refuses a stale review and pending Execute after a same-handle authoritative binding change', async () => {
    const workbench = workbenchFixture(), { connections, connectionTargets, documents, targets, queries } = workbench
    cleanups.push(workbench.dispose)
    const opened = open(connections)!, review = adoptConnection(connections, receipt(), options, selected)!
    const query = documents.create('pending.sql', 'SELECT 1', 'Sales')
    documents.update(query.id, { targetId: opened.targetId, attachWanted: true })
    targets.attachTarget(opened.targetId!, opened.id)
    const execute = vi.spyOn(queries, 'execute').mockResolvedValue()
    expect(review.bindingRevision).toBe(0)
    connections.bindingsChanged({ generation: 1, changes: [{ targetId: opened.targetId!, handle: { id: opened.id, generation: opened.generation }, revision: 1,
      options: connectionTargets.get(opened.targetId!)!.options as SqlServerTargetOptions, authentication }] })
    expect(finishConnectionDetails(connections, review, 'selected')).toBeUndefined()
    expect(finishConnectionDetails(connections, review, 'current')).toBeUndefined()
    await executePendingQuery({ ...workbench, tabId: query.id, opened })
    expect(execute).not.toHaveBeenCalled()
    expect(connectionTargets.get(opened.targetId!)?.details).toEqual(current)
    expect(documents.get(query.id)?.database).toBe('Sales')
  })
  it.each(['selected', 'current', 'cancel'] as const)('%s changes only the chosen target details and preserves attached query sessions', choice => {
    const workbench = workbenchFixture(), { connections, connectionTargets, documents, queries, api, host } = workbench
    cleanups.push(workbench.dispose)
    const info = receipt()
    open(connections, info)
    documents.create('sales.sql', 'SELECT 1', 'Sales', info.id)
    documents.create('warehouse.sql', 'SELECT 2', 'Warehouse', info.id)
    const documentsBefore = documents.getSnapshot(), sessionsBefore = queries.getSnapshot(), handleBefore = connectionTargets.get(info.targetId!)!.lifecycle
    const opened = adoptConnection(connections, info, { ...options, displayName: selected.displayName, color: selected.color, environment: selected.environment }, selected)!
    expect(needsDetailsConfirmation(opened)).toBe(true)
    expect(connectionTargets.get(info.targetId!)?.details).toEqual(current)
    const answer = finishConnectionDetails(connections, opened, choice)
    expect(answer?.id).toBe(choice === 'cancel' ? undefined : info.id)
    expect(connectionTargets.get(info.targetId!)?.details).toEqual(choice === 'selected' ? selected : current)
    expect(connectionTargets.get(info.targetId!)?.lifecycle).toEqual(handleBefore)
    expect(documents.getSnapshot()).toBe(documentsBefore)
    expect(queries.getSnapshot()).toBe(sessionsBefore)
    expect(api.execute).not.toHaveBeenCalled()
    expect(host.disconnect).not.toHaveBeenCalled()
    expect(connectionTargets.getSnapshot()).toHaveLength(1)
  })

  it.each([
    { displayName: 'Another name' }, { color: '#654321' }, { environment: 'Production' }, { autoReconnect: 'on' }
  ] as const)('requires confirmation for each changed target detail: %j', change => {
    const { connections } = fixture()
    open(connections)
    const opened = adoptConnection(connections, receipt(), options, { ...current, ...change })!
    expect(needsDetailsConfirmation(opened)).toBe(true)
  })

  it.each(['disconnecting', 'disconnect', 'remove', 'loss', 'replacement'] as const)('does not apply a stale prompt after %s', change => {
    const { connections, targets } = fixture()
    open(connections)
    const opened = adoptConnection(connections, receipt(), options, selected)!
    if (change === 'disconnecting') expect(targets.beginDisconnect(uuid(1), uuid(201))).toBeDefined()
    if (change === 'disconnect' || change === 'remove' || change === 'replacement') connections.disconnected(uuid(101))
    if (change === 'remove') connections.remove(uuid(101))
    if (change === 'loss') connections.markLostBefore(2)
    if (change === 'replacement') open(connections, receipt(1, 103))
    const before = targets.getSnapshot()
    expect(finishConnectionDetails(connections, opened, 'selected')).toBeUndefined()
    expect(finishConnectionDetails(connections, opened, 'current')).toBeUndefined()
    expect(targets.getSnapshot()).toBe(before)
    expect(targets.get(uuid(1))?.details).toEqual(current)
    if (change === 'remove') expect(targets.get(uuid(1))?.inExplorer).toBe(false)
  })
})

describe('explicit Execute after reconnect', () => {
  function pendingSelection() {
    const workbench = workbenchFixture({ settings: { 'textEditor.sqlFormatting.formatOnExecute': true } })
    cleanups.push(workbench.dispose)
    const { documents } = workbench
    const query = documents.create('disconnected.sql', '-- before\n  SELECT 11;\nSELECT 22;', '')
    const model = documents.getModel(query.id)!
    const range = { startLineNumber: 2, startColumn: 3, endLineNumber: 2, endColumn: 13, isEmpty: () => false }
    const editor = { getModel: () => model, getSelection: () => range }
    const shown = vi.spyOn(documents, 'editorOf').mockImplementation(id => id === query.id ? editor as never : undefined)
    return { workbench, query, model, range, shown }
  }

  it('runs only the original selection once when Connect finishes after a tab switch', async () => {
    const { workbench, query, shown } = pendingSelection()
    const { api, documents, connections } = workbench
    const pending = capturePendingQuery(workbench, query.id)!
    shown.mockReturnValue(undefined)
    documents.activate(documents.create('other.sql', 'SELECT 33;', '').id)
    const opened = open(connections)!
    await pending.resume(opened)
    await pending.resume(opened)
    await vi.waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1))
    expect(api.execute.mock.calls[0][0]).toMatchObject({ sessionId: query.id, connectionId: opened.id, sql: 'SELECT 11;', startLine: 2 })
    expect(api.formatSql).not.toHaveBeenCalled()
  })

  it.each(['edit', 'close', 'change database', 'change target', 'switch workspace', 'choose another server', 'edit during attachment'])('cancels the pending selection on %s', async change => {
    const { workbench, query, model } = pendingSelection()
    const { api, documents, connections, targets, queries, notifications } = workbench
    if (change === 'choose another server') documents.update(query.id, { targetId: uuid(2), attachWanted: true })
    const pending = capturePendingQuery(workbench, query.id)!
    const execute = vi.spyOn(queries, 'execute')
    const notify = vi.spyOn(notifications, 'notify')
    const opened = open(connections)!
    if (change === 'switch workspace') workbench.workspace.switchTo('ssis')
    if (change === 'edit') model.setValue('SELECT 44;')
    if (change === 'close') await documents.close(query.id)
    if (change === 'change database') documents.update(query.id, { database: 'other' })
    if (change === 'change target') documents.update(query.id, { targetId: uuid(2) })
    if (change === 'edit during attachment') {
      const attach = targets.changeConnection.bind(targets)
      vi.spyOn(targets, 'changeConnection').mockImplementation(async (...args) => {
        await attach(...args)
        model.setValue('SELECT 44;')
      })
    }
    await pending.resume(opened)
    expect(execute).not.toHaveBeenCalled()
    expect(api.execute).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('canceled') }))
  })

  it('respects an explicit disconnect from the remembered server while Connect is open', async () => {
    const { workbench, query } = pendingSelection()
    const { documents, targets, queries, connections } = workbench
    documents.update(query.id, { targetId: uuid(1), attachWanted: true })
    const pending = capturePendingQuery(workbench, query.id)!
    await targets.changeConnection(query.id, undefined)
    const opened = open(connections)!
    targets.attachTarget(opened.targetId!, opened.id)
    const execute = vi.spyOn(queries, 'execute')
    await pending.resume(opened)
    expect(documents.get(query.id)).toMatchObject({ targetId: uuid(1), attachWanted: false })
    expect(documents.get(query.id)?.connectionId).toBeUndefined()
    expect(execute).not.toHaveBeenCalled()
  })

  it('never runs a canceled selection on retry or widens a whitespace selection into a batch', async () => {
    const { workbench, query, range } = pendingSelection()
    const pending = capturePendingQuery(workbench, query.id)!
    pending.cancel()
    const opened = open(workbench.connections)!
    await pending.resume(opened)
    range.startColumn = 1
    range.endColumn = 3
    await capturePendingQuery(workbench, query.id)!.resume(opened)
    expect(workbench.documents.get(query.id)?.connectionId).toBe(opened.id)
    expect(workbench.api.execute).not.toHaveBeenCalled()
  })

  it.each([true, false])('runs the requested query once after accepted reconnect when attachWanted was %s, preserving its database', async attachWanted => {
    const workbench = workbenchFixture(), { connections, documents, targets, queries, api } = workbench
    cleanups.push(workbench.dispose)
    const opened = open(connections)!, query = documents.create('pending.sql', 'SELECT 1', 'Sales')
    documents.update(query.id, { targetId: opened.targetId, attachWanted })
    const execute = vi.spyOn(queries, 'execute').mockResolvedValue()
    targets.attachTarget(opened.targetId!, opened.id)
    expect(execute).not.toHaveBeenCalled()
    await executePendingQuery({ ...workbench, tabId: query.id, opened })
    expect(execute).toHaveBeenCalledExactlyOnceWith(query.id)
    expect(documents.get(query.id)).toMatchObject({ connectionId: opened.id, targetId: opened.targetId, attachWanted: true, database: 'Sales' })
    expect(api.execute).not.toHaveBeenCalled()
  })

  it('never executes or retargets a pending query that moved to another live target, closed, or is busy', async () => {
    const workbench = workbenchFixture(), { connections, documents, queries } = workbench
    cleanups.push(workbench.dispose)
    const opened = open(connections)!, other = open(connections, receipt(2, 102))!
    const moved = documents.create('moved.sql', 'SELECT 2', 'Warehouse', other.id)
    const execute = vi.spyOn(queries, 'execute').mockResolvedValue()
    await executePendingQuery({ ...workbench, tabId: moved.id, opened })
    expect(documents.get(moved.id)).toMatchObject({ connectionId: other.id, targetId: other.targetId, database: 'Warehouse' })
    await executePendingQuery({ ...workbench, tabId: 'closed-query', opened })
    await documents.runTask(() => executePendingQuery({ ...workbench, tabId: moved.id, opened }))
    expect(execute).not.toHaveBeenCalled()
  })

  it('does not execute when an accepted handle was replaced before the pending continuation', async () => {
    const workbench = workbenchFixture(), { connections, documents, targets, queries } = workbench
    cleanups.push(workbench.dispose)
    const opened = open(connections)!, query = documents.create('pending.sql', 'SELECT 1', 'Sales')
    documents.update(query.id, { targetId: opened.targetId, attachWanted: true })
    targets.attachTarget(opened.targetId!, opened.id)
    connections.disconnected(opened.id)
    const next = open(connections, receipt(1, 103))!
    targets.attachTarget(next.targetId!, next.id)
    const offline = documents.create('still-offline.sql', 'SELECT 3', 'Audit')
    documents.update(offline.id, { targetId: opened.targetId, attachWanted: true })
    const execute = vi.spyOn(queries, 'execute').mockResolvedValue()
    await executePendingQuery({ ...workbench, tabId: query.id, opened })
    await executePendingQuery({ ...workbench, tabId: offline.id, opened })
    expect(execute).not.toHaveBeenCalled()
    expect(documents.get(query.id)?.connectionId).toBe(next.id)
    expect(documents.get(offline.id)).toMatchObject({ connectionId: undefined, attachWanted: true, targetId: opened.targetId })
  })

  it('runs formatOnExecute before executing a pending batch after connect even while a modal dialog is mounted and another tab is active (SF3)', async () => {
    const formatCalls: string[] = []
    let modalMounted = true
    const workbench = workbenchFixture({
      modal: () => modalMounted,
      settings: { 'textEditor.sqlFormatting.formatOnExecute': true }
    })
    cleanups.push(workbench.dispose)
    workbench.api.formatSql.mockImplementation(async req => {
      formatCalls.push(req.sql)
      return {
        ok: true as const,
        value: {
          dialect: 'sqlserver' as const,
          formattedSql: req.sql.toUpperCase(),
          changed: true,
          wouldChange: true,
          aborted: false,
          report: {
            verified: true,
            idempotent: true,
            changed: true,
            wouldChange: true,
            lintOnly: false,
            aborted: false,
            linesOverWidth: 0,
            changedTokensByClass: { layout: 0, casing: 1, normalize: 0, rewrite: 0 },
            inactiveRules: [],
            conflicts: [],
            skippedSpans: [],
            ambiguousColumns: [],
            directivesSeen: [],
            sentinelsMasked: 0
          }
        }
      }
    })
    const opened = open(workbench.connections)!
    const query = workbench.documents.create('disconnected.sql', 'select 1;', 'Sales')
    workbench.documents.update(query.id, { targetId: opened.targetId, attachWanted: true })
    workbench.targets.attachTarget(opened.targetId!, opened.id)

    // Switch active tab to a non-query tab while the Connect modal is still mounted so query.execute's default active-tab precondition is false
    const otherTab = workbench.documents.openCustom('help', 'Guide', undefined, '')
    workbench.documents.activate(otherTab.id)
    expect(workbench.documents.getSnapshot().activeId).toBe(otherTab.id)
    expect(workbench.commands.isEnabled('query.execute')).toBe(false)
    expect(workbench.commands.isEnabled('query.execute', { tabId: query.id })).toBe(true)
    expect(workbench.commands.isEnabled('query.execute', { tabId: 'nonexistent-tab-id' })).toBe(false)

    let sqlAtExecute = ''
    const execute = vi.spyOn(workbench.queries, 'execute').mockImplementation(async id => {
      sqlAtExecute = workbench.documents.getModel(id ?? query.id)?.getValue() ?? ''
    })

    // Passing 'keybinding' while a modal is mounted would be silently dropped by CommandService; 'api' + targetState executes cleanly!
    expect(await workbench.commands.execute('query.execute', { tabId: query.id }, 'keybinding')).toBe(false)
    expect(execute).not.toHaveBeenCalled()

    await executePendingQuery({
      ...workbench,
      tabId: query.id,
      opened,
      ...pendingQueryCallbacks(workbench)
    })

    await vi.waitFor(() => {
      expect(execute).toHaveBeenCalledExactlyOnceWith(query.id)
    })
    expect(formatCalls).toEqual(['select 1;'])
    expect(sqlAtExecute).toBe('SELECT 1;')
    expect(workbench.documents.getModel(query.id)?.getValue()).toBe('SELECT 1;')
    modalMounted = false
  })

  it('runs formatOnExecute before executing a pending statement-at-caret after connect via pendingQueryCallbacks (SF2)', async () => {
    const formatCalls: string[] = []
    let modalMounted = true
    const resolveForExecution = vi.fn()
    const statementPreview = {
      clear: vi.fn(),
      resolveForExecution,
      flashExecuted: vi.fn()
    } as unknown as Workbench['statementPreview']

    const workbench = workbenchFixture({
      modal: () => modalMounted,
      settings: { 'textEditor.sqlFormatting.formatOnExecute': true },
      statementPreview
    })
    cleanups.push(workbench.dispose)

    workbench.api.formatSql.mockImplementation(async req => {
      formatCalls.push(req.sql)
      const lines = req.sql.split('\n')
      if (req.range) {
        const idx = req.range.startLine - 1
        if (lines[idx] !== undefined) lines[idx] = lines[idx].replace(/\bselect\b/g, 'SELECT')
      } else {
        for (let i = 0; i < lines.length; i++) lines[i] = lines[i]!.replace(/\bselect\b/g, 'SELECT')
      }
      return {
        ok: true as const,
        value: {
          dialect: 'sqlserver' as const,
          formattedSql: lines.join('\n'),
          changed: true,
          wouldChange: true,
          aborted: false,
          report: {
            verified: true,
            idempotent: true,
            changed: true,
            wouldChange: true,
            lintOnly: false,
            aborted: false,
            linesOverWidth: 0,
            changedTokensByClass: { layout: 0, casing: 1, normalize: 0, rewrite: 0 },
            inactiveRules: [],
            conflicts: [],
            skippedSpans: [],
            ambiguousColumns: [],
            directivesSeen: [],
            sentinelsMasked: 0
          }
        }
      }
    })

    const opened = open(workbench.connections)!
    const query = workbench.documents.create('disconnected-stmt.sql', 'select 1;\nselect 2;', 'Sales')
    workbench.documents.update(query.id, { targetId: opened.targetId, attachWanted: true })
    workbench.targets.attachTarget(opened.targetId!, opened.id)

    resolveForExecution.mockImplementation(async (tabId: string) => {
      const text = workbench.documents.getModel(tabId)?.getValue() ?? ''
      const line2 = text.split('\n')[1] ?? ''
      return {
        kind: 'statement' as const,
        status: () => 'current' as const,
        resolved: {
          dialect: 'sqlserver' as const,
          found: true,
          primaryRange: { startLine: 2, startColumn: 1, endLine: 2, endColumn: line2.length + 1, kind: 'SELECT' },
          preambleRanges: [],
          batchRange: { startLine: 1, startColumn: 1, endLine: 2, endColumn: line2.length + 1, kind: 'BATCH' },
          effectiveSql: line2,
          lineMap: [{ effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1 }],
          summary: 'Line 2',
          notes: [],
          isSingleQuery: true,
          fallbackToBatch: false
        }
      }
    })

    const otherTab = workbench.documents.openCustom('help', 'Guide', undefined, '')
    workbench.documents.activate(otherTab.id)
    expect(workbench.commands.isEnabled('query.executeStatementAtCaret')).toBe(false)
    expect(workbench.commands.isEnabled('query.executeStatementAtCaret', { tabId: query.id })).toBe(true)

    const execute = vi.spyOn(workbench.queries, 'execute').mockResolvedValue()

    // Passing 'keybinding' while a modal is mounted is blocked; pendingQueryCallbacks uses 'api'
    expect(await workbench.commands.execute('query.executeStatementAtCaret', { tabId: query.id }, 'keybinding')).toBe(false)
    expect(execute).not.toHaveBeenCalled()

    await executePendingQuery({
      ...workbench,
      tabId: query.id,
      kind: 'statement',
      opened,
      ...pendingQueryCallbacks(workbench)
    })

    await vi.waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(1)
    })
    expect(formatCalls).toEqual(['select 1;\nselect 2;'])
    expect(workbench.documents.getModel(query.id)?.getValue()).toBe('select 1;\nSELECT 2;')
    expect(execute).toHaveBeenCalledWith(query.id, undefined, undefined, expect.objectContaining({ sql: 'SELECT 2;' }))
    modalMounted = false
  })
})
