import { describe, expect, it, vi } from 'vitest'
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
    expect(await links.whenFree()).toBe(false)
  })
})
