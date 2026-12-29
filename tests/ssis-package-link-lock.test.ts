import { describe, expect, it, vi } from 'vitest'
import { DocumentService } from '../src/renderer/src/services/documents'
import { FileService } from '../src/renderer/src/services/files'
import { SsisDirtyAndPanelsController } from '../src/renderer/src/ssis-studio/services/dirty-and-panels'
import type { SsisServiceHost } from '../src/renderer/src/ssis-studio/services/types'
import { PackageLinkLock, packageLinkedMessage } from '../src/renderer/src/ssis-studio/services/package-link-lock'

const held = () => { let end!: () => void, fail!: (error: Error) => void; const ended = new Promise<void>((resolve, reject) => { end = resolve; fail = reject }); return { end, fail, ended } }
const turn = () => new Promise(resolve => { setImmediate(resolve) })
function lock() {
  const said: string[] = [], order: string[] = []
  const links = new PackageLinkLock(notice => said.push(notice), async (packageId, link) => { order.push(`saving ${packageId}`); return link() })
  return { links, said, order }
}

describe('the lock on a package while a shared script is linked in it', () => {
  it('refuses edits of that package alone from the start of the link to its end, and says so', async () => {
    const { links, said } = lock(), link = held(), changes = vi.fn()
    links.subscribe(changes)
    expect(links.refuse('pkg')).toBe(false)
    const run = links.run('pkg', () => link.ended)
    expect(links.isLocked('pkg')).toBe(true)
    expect([...links.getSnapshot()]).toEqual(['pkg'])
    expect([links.refuse('pkg'), links.refuse('other')]).toEqual([true, false])
    expect(said).toEqual([packageLinkedMessage])
    link.end()
    await run
    expect(links.refuse('pkg')).toBe(false)
    expect(links.getSnapshot().size).toBe(0)
    expect(changes).toHaveBeenCalledTimes(2)
  })

  it.each(['The request took too long.', 'The shared script is gone.'])('is let go of when the link fails: %s', async message => {
    const { links } = lock(), link = held(), waits = vi.fn()
    const run = links.run('pkg', () => link.ended), wait = links.whenFree('pkg').then(waits)
    link.fail(new Error(message))
    await expect(run).rejects.toThrow(message)
    await wait
    expect(waits).toHaveBeenCalledWith(true)
    expect(links.isLocked('pkg')).toBe(false)
    await expect(links.run('pkg', async () => 'again')).resolves.toBe('again')
  })

  it('is let go of when the link fails before its first request', async () => {
    const { links } = lock()
    await expect(links.run('pkg', () => { throw new Error('No task.') })).rejects.toThrow('No task.')
    expect(links.isLocked('pkg')).toBe(false)
  })

  it('makes other work on the package wait, also work on any package, and lets that of the link itself go on', async () => {
    const { links, order } = lock(), link = held()
    const run = links.run('pkg', async () => { await links.track('pkg', async () => { order.push('own save') }); await link.ended; order.push('linked') })
    const after = [links.after('pkg', async () => { order.push('same') }), links.after(undefined, async () => { order.push('any') }), links.after('other', async () => { order.push('other') })]
    await turn()
    expect(order).toEqual(['saving pkg', 'own save', 'other'])
    link.end()
    await Promise.all([run, ...after])
    expect(order.slice(3)).toEqual(['linked', 'same', 'any'])
  })

  it('begins a link only after the work on the package that is under way, whether that fails or not', async () => {
    const { links, order } = lock(), save = held(), any = held(), other = held()
    const failed = links.track('pkg', () => save.ended).catch(() => { order.push('save failed') }), upgrade = links.after(undefined, () => any.ended)
    void links.after('other', () => other.ended)
    const run = links.run('pkg', async () => { order.push('linking') })
    await turn()
    expect(links.isLocked('pkg')).toBe(false)
    save.fail(new Error('No disk.'))
    await failed
    await turn()
    expect(order).toEqual(['save failed'])
    any.end()
    await Promise.all([upgrade, run])
    expect(order).toEqual(['save failed', 'saving pkg', 'linking'])
    other.end()
  })

  it('links one script after the other in a package', async () => {
    const { links, order } = lock(), first = held()
    const runs = [links.run('pkg', async () => { await first.ended; order.push('first') }), links.run('pkg', async () => { order.push('second') })]
    await turn()
    expect(order).toEqual(['saving pkg'])
    first.end()
    await Promise.all(runs)
    expect(order).toEqual(['saving pkg', 'first', 'saving pkg', 'second'])
    await links.whenFree()
    expect(await links.whenFree()).toBe(false)
  })

  it.each(['waited for the link', 'comes right after it'])('makes a change that was held back before what %s', async when => {
    const { links, order } = lock(), link = held(), run = links.run('pkg', () => link.ended)
    const next = () => [links.after('pkg', async () => { order.push('save') }), links.whenFree(id => id === 'pkg').then(() => { order.push('close') }), links.run('pkg', async () => { order.push('next link') })]
    const waiting = when === 'waited for the link' ? next() : []
    const change = links.whenEditable('pkg').then(() => { order.push('change') })
    link.end()
    await run
    order.push('rest of the editor')
    await Promise.all([change, ...waiting, ...when === 'waited for the link' ? [] : next()])
    expect(order.slice(0, 3)).toEqual(['saving pkg', 'rest of the editor', 'change'])
    expect(order.slice(3)).toEqual(expect.arrayContaining(['save', 'close', 'next link']))
  })

  it.each([false, true])('runs no work on the package during a later link, asked for before that work: %s', async linkFirst => {
    const { links, order } = lock(), first = held(), second = held(), runs = [links.run('pkg', () => first.ended)]
    const next = () => { runs.push(links.run('pkg', () => second.ended.then(() => { order.push('second') }))) }
    const work = (packageId: string | undefined) => links.after(packageId, async () => { order.push(links.isLocked('pkg') ? 'during a link' : 'free') })
    if (linkFirst) next()
    const waiting = [work('pkg'), work(undefined)]
    if (!linkFirst) next()
    first.end()
    await vi.waitFor(() => expect(links.isLocked('pkg') && order.filter(entry => entry === 'saving pkg').length === 2).toBe(true))
    await turn()
    expect(order).toEqual(linkFirst ? ['saving pkg', 'saving pkg'] : ['saving pkg', 'free', 'free', 'saving pkg'])
    second.end()
    await Promise.all([...runs, ...waiting])
    expect(order.filter(entry => entry === 'free')).toHaveLength(2)
    expect(order).not.toContain('during a link')
  })
})

describe('a close while a shared script is linked', () => {
  /** Two packages, each in a project of its own, with the studio's questions about unsaved changes. Every one is answered with Don't Save. */
  function studio() {
    const { links } = lock(), asked: string[] = [], dirtyMap: SsisServiceHost['dirtyMap'] = new Map()
    const confirmClose = async (name: string) => { asked.push(name); return { ok: true, value: 'discard' } }
    const dirty = new SsisDirtyAndPanelsController({
      packageLinks: links, dirtyMap, isDisposed: () => false, patch: () => {}, syncDirtyList: () => {}, getSnapshot: () => ({ dirtyDocuments: [...dirtyMap.values()].map(entry => entry.doc) }),
      projectById: (id: string) => ({ id, packages: [{ id: id === 'projectA' ? 'A' : 'B' }] }), api: { confirmClose }
    } as unknown as SsisServiceHost, () => {}, () => {})
    const change = (id: string) => { dirty.registerDirtyDocument({ id, name: id, revision: 1 }, async () => true) }
    return { links, asked, dirty, change, confirmClose }
  }

  it.each<[string, readonly string[], (dirty: SsisDirtyAndPanelsController) => Promise<boolean>]>([
    ['a package', ['A'], dirty => dirty.confirmPackageDirty('A')],
    ['the editors of a package', ['A'], dirty => dirty.confirmPackageEditorsDirty('A')],
    ['some documents', ['A'], dirty => dirty.confirmDirtyDocs([{ id: 'pkg:A', name: 'A', revision: 1 }])],
    ['a script', [], dirty => dirty.confirmDirtyDocs([{ id: 'ssis-script:1:Main.cs', name: 'Main.cs', revision: 1 }])],
    ['a project', ['A'], dirty => dirty.confirmDirty('projectA')],
    ['some projects', ['A'], dirty => dirty.confirmDirty(new Set(['projectA']))],
    ['a renamed package', ['A'], dirty => dirty.confirmDirty(undefined, { packageIds: new Set(['A']) })],
    ['the workspace', ['A', 'B'], dirty => dirty.confirmDirty()]
  ])('of %s waits for a link only in the packages it is about', async (_what, waitsFor, close) => {
    for (const packageId of ['A', 'B']) {
      const { links, dirty } = studio(), link = held(), closed = vi.fn()
      const run = links.run(packageId, () => link.ended), closing = close(dirty).then(closed)
      await turn()
      expect(closed, packageId).toHaveBeenCalledTimes(waitsFor.includes(packageId) ? 0 : 1)
      link.end()
      await Promise.all([run, closing])
      expect(closed, packageId).toHaveBeenCalledWith(true)
    }
  })

  it.each<[string, (dirty: SsisDirtyAndPanelsController) => Promise<unknown>]>([
    ['of a package', dirty => dirty.confirmPackageDirty('A')],
    ['of Varia', dirty => dirty.dirtyCloseGuard.whenLinked!()]
  ])('%s waits for every link asked for, before the close or while it waits', async (_what, close) => {
    const { links, dirty } = studio(), ends = [held(), held(), held()], closed = vi.fn()
    const runs = ends.slice(0, 2).map(end => links.run('A', () => end.ended)), closing = close(dirty).then(closed)
    runs.push(links.run('A', () => ends[2]!.ended))
    for (const [n, end] of ends.entries()) {
      await vi.waitFor(() => expect(links.isLocked('A')).toBe(true))
      expect(closed).not.toHaveBeenCalled()
      if (n === 1) end.fail(new Error('No link.'))
      else end.end()
      await runs[n]!.catch(() => {})
    }
    await closing
    expect(closed).toHaveBeenCalledWith(true)
  })

  it('ends the save of an editor only once no later link holds a value from Properties back', async () => {
    const { links, dirty } = studio(), ends = [held(), held()], saved = vi.fn()
    let runs: Promise<void>[] = []
    dirty.registerDirtyDocument({ id: 'ssis-editor:A:1', name: 'Script', revision: 1, packageId: 'A' } as never, async () => { runs = ends.map(end => links.run('A', () => end.ended)); return true })
    const saving = dirty.dirtyCloseGuard.saveDocument('ssis-editor:A:1').then(saved)
    await vi.waitFor(() => expect(links.isLocked('A')).toBe(true))
    ends[0]!.end()
    await runs[0]
    await vi.waitFor(() => expect(links.isLocked('A')).toBe(true))
    await turn()
    expect(saved).not.toHaveBeenCalled()
    ends[1]!.end()
    await Promise.all([...runs, saving])
    expect(saved).toHaveBeenCalledWith(true)
  })

  it.each(['before it', 'while it asks about transactions', 'while its last work runs'])('of Varia waits for a link begun %s, and does not lose what that leaves unsaved', async when => {
    for (const leaves of [false, true]) {
      const { links, asked, dirty, change, confirmClose } = studio(), link = held(), closeWindow = vi.fn()
      let run: Promise<void> | undefined
      const begin = async (now: string) => { if (now === when) run = links.run('A', async () => { await link.ended; if (leaves) change('pkg:A') }); await turn() }
      const documents = new DocumentService((() => ({})) as never, {} as never, { emit: vi.fn(), on: () => ({ dispose: () => {} }) } as never)
      const files = new FileService(documents, { isRunning: () => false, mayHaveTransaction: async () => false, confirmSessions: async () => { await begin('while it asks about transactions'); return new Map() } } as never, { confirmClose, closeWindow, closeWindowCancelled: vi.fn() } as never)
      await begin('before it')
      const closing = files.closeWindow(() => begin('while its last work runs'), undefined, dirty.dirtyCloseGuard)
      await vi.waitFor(() => expect(links.isLocked('A')).toBe(true))
      for (let n = 0; n < 5; n++) await turn()
      expect(closeWindow).not.toHaveBeenCalled()
      link.end()
      await Promise.all([run, closing])
      // Only a close that has not asked its questions yet can ask about it. A later one stops.
      expect(asked).toEqual(leaves && when === 'before it' ? ['pkg:A'] : [])
      expect(closeWindow).toHaveBeenCalledTimes(leaves && when !== 'before it' ? 0 : 1)
      files.dispose()
      documents.dispose()
    }
  })
})
