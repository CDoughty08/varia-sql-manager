import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToastInput } from '../src/renderer/src/core/notifications'
import { EditorGroupService, type EditorGroupHost, type EditorGroupInfo } from '../src/renderer/src/services/editor-groups'
import { placeRunTab } from '../src/renderer/src/services/run-tab-placement'

const group = (id: string, ...documents: string[]): EditorGroupInfo => ({ id, documents, active: documents[0] })
const source = group('left', 'source')
const other = group('right', 'other')
const popout = { ...group('child', 'query'), windowId: 'win' }

function setup(initial: EditorGroupInfo[], delayed = false) {
  const groups = new EditorGroupService({
    getSnapshot: () => ({ documents: [], activeId: '' }),
    get: id => ({ id }),
    move: vi.fn(),
    canPopOut: id => id === 'query'
  })
  const notices: ToastInput[] = []
  const update = (items: EditorGroupInfo[]) => groups.update({ groups: items, activeGroup: items.find(g => g.documents.includes('source'))?.id ?? '' })
  const move = vi.fn<EditorGroupHost['move']>((id, to) => {
    const before = groups.getSnapshot().groups.map(g => ({ ...g, documents: g.documents.filter(tab => tab !== id) }))
    if ('split' in to) update([...before, group('new', id)])
    if ('group' in to) update(before.map(g => g.id === to.group ? group(g.id, id, ...g.documents) : g))
  })
  const host = groups.attach({
    move, focusGroup: vi.fn(), join: vi.fn(), capture: vi.fn(), restore: vi.fn(), focusedDocument: vi.fn(), focusTab: vi.fn()
  })
  update(initial)
  const activate = vi.fn((id: string) => {
    update(groups.getSnapshot().groups.map(g => g.documents.includes(id) ? { ...g, active: id } : g))
  })
  const attach = () => update(initial.map(g => g.documents.includes('source') ? group(g.id, 'run', ...g.documents) : g))
  const create = vi.fn(() => {
    expect(groups.pendingTargetGroup()).toBe(groups.groupOf('source')!.id)
    if (!delayed) attach()
    return 'run'
  })
  const valid = vi.fn(() => true)
  const open = (existingId?: string) => placeRunTab({
    groups, sourceId: 'source', create, existingId, activate, valid, notify: notice => notices.push(notice)
  })
  return { open, groups, update, move, create, activate, attach, notices, valid, host }
}

afterEach(() => { vi.useRealTimers() })

describe('Open run beside', () => {
  it('attaches the new run to the source first, preserving the sole source tab and ignoring popouts', async () => {
    const f = setup([source, popout], true)
    expect(f.open()).toBe('run')
    expect(f.groups.pendingTargetGroup()).toBeUndefined()
    expect(f.move).not.toHaveBeenCalled()
    f.attach()
    await Promise.resolve()
    expect(f.move).toHaveBeenCalledExactlyOnceWith('run', { split: 'right', beside: 'left' })
    expect(f.groups.groupOf('source')).toEqual(source)
    expect(f.groups.groupOf('run')?.id).toBe('new')
    expect(f.notices).toEqual([])
  })

  it('moves an existing sibling without cloning and focuses a run already in another group', () => {
    const f = setup([group('left', 'source', 'run')])
    expect(f.open('run')).toBe('run')
    expect(f.open('run')).toBe('run')
    expect(f.create).not.toHaveBeenCalled()
    expect(f.move).toHaveBeenCalledTimes(1)
    expect(f.activate).toHaveBeenLastCalledWith('run')
  })

  it.each([false, true])('asks before covering another tab from either side (reverse %s)', reverse => {
    const f = setup(reverse ? [other, source, popout] : [source, other, popout])
    f.open()
    expect(f.move).not.toHaveBeenCalled()
    expect(f.groups.groupOf('other')).toEqual(other)
    f.notices[0].actions![0].run()
    expect(f.move).toHaveBeenCalledExactlyOnceWith('run', { group: 'right' })
    expect(f.groups.groupOf('run')?.documents).toEqual(['run', 'other'])
    expect(f.groups.groupOf('source')).toEqual(source)
  })

  it.each(['selection', 'destination', 'source closed', 'host detached'])('cancels a stale move when %s changes', change => {
    const f = setup([source, other])
    f.open()
    if (change === 'selection') f.valid.mockReturnValue(false)
    if (change === 'destination') f.update([group('left', 'run', 'source'), group('right', 'new', 'other')])
    if (change === 'source closed') f.update([group('left', 'run'), other])
    if (change === 'host detached') f.host.dispose()
    f.notices[0].actions![0].run()
    expect(f.move).not.toHaveBeenCalled()
    expect(f.activate).not.toHaveBeenCalled()
    expect(f.notices.at(-1)?.severity).toBe('warning')
  })

  it('does not move a source onto itself or duplicate a tab when the host refuses the split', () => {
    const f = setup([source])
    expect(f.open('source')).toBe('source')
    expect(f.move).not.toHaveBeenCalled()
    f.move.mockImplementationOnce(() => {})
    expect(f.open()).toBe('run')
    expect(f.create).toHaveBeenCalledTimes(1)
    expect(f.groups.groupOf('source')?.documents).toEqual(['run', 'source'])
    expect(f.notices.at(-1)?.severity).toBe('warning')
  })

  it('releases the attachment listener after a timeout and ignores late attachment', async () => {
    vi.useFakeTimers()
    const f = setup([source], true)
    f.open()
    vi.runAllTimers()
    f.attach()
    await Promise.resolve()
    expect(f.move).not.toHaveBeenCalled()
    expect(f.notices.at(-1)?.severity).toBe('warning')
  })
})
