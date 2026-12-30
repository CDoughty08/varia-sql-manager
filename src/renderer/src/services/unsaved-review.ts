import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

/** An unsaved document a command is about to close. */
export interface UnsavedDocument {
  readonly id: string
  readonly name: string
  /** Its file's path, or what stands for one: the kind of a designer or form, or that it has no file yet. */
  readonly place: string
}

/** The question a command that closes several documents asks once about the unsaved ones (UnsavedDocumentsDialog draws it). */
export class UnsavedReviewService extends SnapshotStore<readonly UnsavedDocument[] | undefined> implements Disposable {
  private settle: ((save: ReadonlySet<string> | undefined) => void) | undefined
  private disposed = false
  constructor() { super(undefined) }
  /** Resolves with the ids to save (the rest close without saving), or undefined for Cancel. */
  ask = (documents: readonly UnsavedDocument[]): Promise<ReadonlySet<string> | undefined> => {
    this.answer(undefined)
    if (this.disposed) return Promise.resolve(undefined)
    return new Promise(resolve => { this.settle = resolve; this.publish(documents) })
  }
  answer(save: ReadonlySet<string> | undefined): void {
    const settle = this.settle
    if (!settle) return
    this.settle = undefined
    this.publish(undefined)
    settle(save)
  }
  dispose(): void { this.disposed = true; this.answer(undefined); this.clearListeners() }
}
