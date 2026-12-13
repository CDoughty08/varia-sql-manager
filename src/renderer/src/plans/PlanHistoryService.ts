import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { DocumentService } from '../services/documents'
import { comparisonChoices, documentInput, snapshotInput, type ComparisonInput } from './comparison-inputs'
import type { RetainedPlansService } from './RetainedPlansService'

interface ComparisonRun {
  readonly id: string
  readonly owner: string
  readonly inputs: [ComparisonInput, ComparisonInput]
  readonly scopes: [string, string]
}
interface HistoryState {
  readonly documentId?: string
  readonly selected?: string
  readonly picks?: [string, string]
  readonly run?: ComparisonRun
}

/** The lifetime of the tab, separate from retained snapshots and from the mounted viewers and their workers. */
export class PlanHistoryService extends SnapshotStore<HistoryState> implements Disposable {
  private readonly registration: Disposable
  private readonly unsubscribe: () => void
  constructor(private readonly documents: DocumentService, private readonly retained: RetainedPlansService, focus: (id: string) => void) {
    super({})
    this.registration = documents.registerProvider({
      kind: 'planHistory', inSaveAll: false, saves: false, save: async () => false, canClose: () => undefined, revision: () => 0,
      follows: () => false, focus, closed: id => { if (this.getSnapshot().documentId === id) this.publish({}) }
    })
    this.unsubscribe = retained.subscribe(() => {
      const state = this.getSnapshot()
      if (!state.documentId) return
      const { entries } = retained.getSnapshot()
      const selected = entries.find(entry => entry.id === state.selected)?.id ?? entries[0]?.id
      if (selected !== state.selected) this.publish({ ...state, selected })
    })
  }

  open(): void {
    const { documentId } = this.getSnapshot()
    if (documentId && this.documents.get(documentId)) this.documents.activate(documentId)
    else {
      const tab = this.documents.openCustom('planHistory', 'Plan History', undefined, '')
      this.publish({ documentId: tab.id, selected: this.retained.getSnapshot().entries[0]?.id })
    }
    this.documents.focusActive()
  }

  select(selected: string): void {
    if (this.retained.getSnapshot().entries.some(entry => entry.id === selected)) this.publish({ ...this.getSnapshot(), selected })
  }

  private choices() {
    return comparisonChoices(this.retained.getSnapshot().entries, this.documents.getSnapshot().documents)
  }

  beginComparison(): void {
    const { documentId, selected } = this.getSnapshot()
    const choices = this.choices()
    const initial = selected ? 'snapshot:' + selected : choices[0]?.id ?? ''
    this.publish({ documentId, selected, picks: [initial, choices.find(choice => choice.id !== initial)?.id ?? initial] })
  }

  endComparison(): void {
    const { documentId, selected } = this.getSnapshot()
    this.publish({ documentId, selected })
  }

  pick(side: number, value: string): boolean {
    const { documentId, selected, picks } = this.getSnapshot()
    // A stale selection event must not replace a frozen pair after its source has gone away.
    if (!picks || picks[side] === value || !this.choices().some(choice => choice.id === value)) return false
    this.publish({ documentId, selected, picks: side === 0 ? [value, picks[1]] : [picks[0], value] })
    return true
  }

  swap(): void {
    const state = this.getSnapshot(), { picks, run } = state
    if (picks) this.publish({ ...state, picks: [picks[1], picks[0]], run: run && {
      id: 'comparison:' + crypto.randomUUID(), owner: run.owner, inputs: [run.inputs[1], run.inputs[0]], scopes: [run.scopes[1], run.scopes[0]]
    } })
  }

  compare(): void {
    const state = this.getSnapshot(), { picks } = state
    if (!picks) return
    const id = 'comparison:' + crypto.randomUUID()
    const left = this.capture(picks[0]), same = picks[0] === picks[1]
    const right = same ? left : this.capture(picks[1])
    this.publish({ ...state, run: {
      id, owner: id, inputs: [left, right], scopes: [id + ':input:0', id + (same ? ':input:0' : ':input:1')]
    } })
  }

  private capture(id: string): ComparisonInput {
    if (id.startsWith('snapshot:')) {
      const entry = this.retained.getSnapshot().entries.find(entry => 'snapshot:' + entry.id === id)
      if (entry) return snapshotInput(entry)
    } else if (id.startsWith('document:')) {
      const document = this.documents.get(id.slice('document:'.length)), model = document && this.documents.getModel(document.id)
      if (document?.kind === 'sqlplan' && model && !this.documents.isFilling(document.id)) return documentInput(document, model)
    }
    throw new Error('The selected input is unavailable or still loading. Select a retained snapshot or an open plan document.')
  }

  dispose(): void {
    this.unsubscribe()
    this.registration.dispose()
    this.clearListeners()
    this.publish({})
  }
}
