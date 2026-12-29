import { SnapshotStore } from '../../core/store'

export const packageLinkedMessage = 'That was not done, because a shared script was still being linked in this package.'
export const typedValueWaitsMessage = 'The value stays in its field and is applied once the shared script is linked in this package.'

/** Lets what the end of a link set off run first. */
const nextTask = (): Promise<void> => new Promise(resolve => { setTimeout(resolve) })

/**
 * The packages in which a shared script is being linked. That saves the package, writes the link into the file and gives it back to the
 * canvas, so from its first save to its last step nothing else may change the package: an edit is refused, and a save, a reload or a
 * close waits. What the link itself does must not wait here, or it would wait for its own end.
 */
export class PackageLinkLock extends SnapshotStore<ReadonlySet<string>> {
  private readonly links = new Map<string, Promise<void>>()
  /** The packages whose link has just ended, until the rest of its editor's changes and then what `whenEditable` held back are made. */
  private readonly ending = new Map<string, Promise<void>>()
  /** Every link that was asked for and has not ended, also one that still waits for its turn, by package. */
  private readonly asked = new Map<Promise<unknown>, string>()
  /** The work on package files that has not ended, by package; one without a package may write any. */
  private readonly work = new Map<Promise<unknown>, string | undefined>()

  constructor(
    private readonly say: (notice: string) => void,
    /** Runs the link as one save of the package. */
    private readonly saving: <T>(packageId: string, link: () => Promise<T>) => Promise<T>
  ) { super(new Set()) }

  isLocked(packageId: string): boolean { return this.links.has(packageId) }

  /**
   * Locks the package for a link once nothing else works on its file, so that no answer about the file before the link arrives after it.
   * Every request of a link ends, if only by its deadline, and the lock with it.
   */
  async run<T>(packageId: string, link: () => Promise<T>): Promise<T> {
    const run = this.inTurn(packageId, link)
    this.asked.set(run, packageId)
    try { return await run }
    finally { this.asked.delete(run) }
  }

  private async inTurn<T>(packageId: string, link: () => Promise<T>): Promise<T> {
    for (;;) {
      if (this.runs(packageId)) await this.whenFree(packageId)
      const work = [...this.work].filter(([, target]) => target === undefined || target === packageId).map(([run]) => run)
      if (work.length > 0) await Promise.allSettled(work)
      else if (!this.runs(packageId)) break
    }
    let free = (): void => {}
    this.links.set(packageId, new Promise(resolve => { free = resolve }))
    this.publish(new Set(this.links.keys()))
    try {
      return await this.saving(packageId, link)
    } finally {
      this.links.delete(packageId)
      this.ending.set(packageId, nextTask().then(nextTask).then(() => { this.ending.delete(packageId) }))
      this.publish(new Set(this.links.keys()))
      free()
    }
  }

  /** Whether an edit cannot be made now, which the user is then told. */
  refuse(packageId: string, notice = packageLinkedMessage): boolean {
    if (!this.links.has(packageId)) return false
    this.say(notice)
    return true
  }

  /**
   * Waits for the end of the links in the package, in the packages that `of` picks, or in any package. Tells whether there was one.
   * The next link may have begun when the caller goes on, so what must not run during one asks `runs` again.
   */
  async whenFree(of: string | ((packageId: string) => boolean) = () => true): Promise<boolean> {
    let waited = false
    for (;;) {
      const link = typeof of === 'string' ? this.links.get(of) ?? this.ending.get(of) : [...this.links, ...this.ending].find(([packageId]) => of(packageId))?.[1]
      if (!link) return waited
      waited = true
      await link
    }
  }

  /** For a close, which would cut a link off: waits as `whenFree` does, and also for the links that still wait for their turn. */
  async whenNoneLeft(of: string | ((packageId: string) => boolean) = () => true): Promise<boolean> {
    let waited = false
    for (;;) {
      const link = [...this.asked].find(([, packageId]) => typeof of === 'string' ? packageId === of : of(packageId))?.[0]
      if (link) await link.catch(() => {})
      else if (!await this.whenFree(of)) return waited
      waited = true
    }
  }

  /** Waits until a change that was refused can be made. It is made before a save or a close that waits as well goes on. */
  async whenEditable(packageId: string): Promise<void> {
    await this.links.get(packageId)
    await nextTask()
  }

  /** Runs work on the package file that a link has to wait for. The saves of a link are such work too. */
  async track<T>(packageId: string | undefined, work: () => Promise<T>): Promise<T> {
    const run = work()
    this.work.set(run, packageId)
    try { return await run }
    finally { this.work.delete(run) }
  }

  /** Runs work on the package file, or on any, once no link is under way there. No link begins before it ends, so it must not wait for one. */
  async after<T>(packageId: string | undefined, work: () => Promise<T>): Promise<T> {
    while (this.runs(packageId)) await this.whenFree(packageId)
    return this.track(packageId, work)
  }

  /** Whether a link runs, or has only just ended, in the package or in any. */
  runs(packageId: string | undefined): boolean {
    return packageId === undefined ? this.links.size + this.ending.size > 0 : this.links.has(packageId) || this.ending.has(packageId)
  }

  dispose(): void { this.clearListeners() }
}
