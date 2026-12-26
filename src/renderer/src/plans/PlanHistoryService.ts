import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'
import type { DocumentService } from '../services/documents'
import { comparisonChoices, documentInput, snapshotInput, type ComparisonInput } from './comparison-inputs'
import { PlanReservation } from './mounted-plans'
import type { PlanCamera } from './geometry'
import type { PlanPreparationCache, SavedPlanView } from './preparation'
import type { RetainedPlansService } from './RetainedPlansService'

interface Controls {
  readonly linked: boolean
  readonly details: boolean
  readonly pairing: boolean
  readonly statements: boolean
  readonly provenance: [boolean, boolean]
}

type Pair = [string | undefined, string | undefined]

/** Only small viewer state and IDs survive unmount. Panning updates the camera refs without publishing a render. */
export class ComparisonNavigation {
  readonly sides = [{ current: undefined as SavedPlanView | undefined }, { current: undefined as SavedPlanView | undefined }]
  readonly cameras = { current: [undefined, undefined] as [PlanCamera | undefined, PlanCamera | undefined] }
  readonly lastSide = { current: 0 }
  selected: [string, string] = ['', '']
  statement?: Pair
  operator?: Pair
  page = 0
}

interface ComparisonRun {
  readonly seat: PlanReservation
  readonly navigation: ComparisonNavigation
  readonly id: string
  readonly owner: string
  readonly inputs: [ComparisonInput, ComparisonInput]
  readonly scopes: [string, string]
}
interface HistoryState {
  readonly documentId?: string
  readonly selected?: string
  readonly picks?: [string, string]
  readonly controls?: Controls
  readonly failure?: string
  readonly run?: ComparisonRun
}

/** The lifetime of the tab, separate from retained snapshots and from the mounted viewers and their workers. */
export class PlanHistoryService extends SnapshotStore<HistoryState> implements Disposable {
  private readonly registration: Disposable
  private readonly unsubscribe: () => void
  constructor(private readonly documents: DocumentService, private readonly retained: RetainedPlansService, private readonly preparation: PlanPreparationCache, focus: (id: string) => void) {
    super({})
    this.registration = documents.registerProvider({
      kind: 'planHistory', inSaveAll: false, saves: false, save: async () => false, canClose: () => undefined, revision: () => 0,
      follows: () => false, focus, closed: id => { if (this.getSnapshot().documentId === id) this.replace({}) }
    })
    this.unsubscribe = retained.subscribe(() => {
      const state = this.getSnapshot()
      if (!state.documentId) return
      const { entries } = retained.getSnapshot()
      const selected = entries.find(entry => entry.id === state.selected)?.id ?? entries[0]?.id
      if (selected !== state.selected) this.publish({ ...state, selected })
    })
  }

  /** Leave the comparison and its inputs alone. Only open the exact retained snapshot. */
  openSnapshot(id: string, current: () => boolean): boolean {
    const valid = () => current() && !this.getSnapshot().picks && this.retained.getSnapshot().entries.some(entry => entry.id === id)
    if (!valid()) return false
    this.open(id)
    return valid() && this.getSnapshot().selected === id
  }

  open(snapshotId?: string): void {
    const { documentId } = this.getSnapshot()
    if (documentId && this.documents.get(documentId)) {
      if (snapshotId) this.select(snapshotId)
      this.documents.activate(documentId)
    } else {
      const tab = this.documents.openCustom('planHistory', 'Plan History', undefined, '')
      this.replace({ documentId: tab.id, selected: snapshotId ?? this.retained.getSnapshot().entries[0]?.id })
    }
    this.documents.focusActive()
  }

  select(selected: string): void {
    if (this.retained.getSnapshot().entries.some(entry => entry.id === selected)) this.publish({ ...this.getSnapshot(), selected })
  }

  private choices() {
    return comparisonChoices(this.retained.getSnapshot().entries, this.documents.getSnapshot().documents)
  }

  private replace(next: HistoryState): void {
    const previous = this.getSnapshot().run
    if (previous && previous.owner !== next.run?.owner) {
      previous.seat.release()
      for (const scope of new Set(previous.scopes)) this.preparation.close(scope)
    }
    this.publish(next)
  }

  configure(patch: Partial<Controls>): void {
    const state = this.getSnapshot()
    if (state.controls) this.publish({ ...state, controls: { ...state.controls, ...patch } })
  }

  fail(runId: string, failure: string): void {
    const state = this.getSnapshot()
    if (state.run?.id !== runId) return
    for (const scope of new Set(state.run.scopes)) this.preparation.close(scope)
    this.publish({ ...state, failure })
  }

  beginComparison(): void {
    const { documentId, selected } = this.getSnapshot()
    const choices = this.choices()
    const initial = selected ? 'snapshot:' + selected : choices[0]?.id ?? ''
    const controls: Controls = { linked: true, details: false, pairing: false, statements: false, provenance: [false, false] }
    this.replace({ documentId, selected, controls, picks: [initial, choices.find(choice => choice.id !== initial)?.id ?? initial] })
  }

  endComparison(): void {
    const { documentId, selected } = this.getSnapshot()
    this.replace({ documentId, selected })
  }

  pick(side: number, value: string): boolean {
    const { documentId, selected, picks, controls } = this.getSnapshot()
    // A stale selection event must not replace a frozen pair after its source has gone away.
    if (!picks || picks[side] === value || !this.choices().some(choice => choice.id === value)) return false
    this.replace({ documentId, selected, controls, picks: side === 0 ? [value, picks[1]] : [picks[0], value] })
    return true
  }

  swap(): void {
    const state = this.getSnapshot(), { picks, run } = state
    if (picks) this.publish({ ...state, picks: [picks[1], picks[0]], run: run && {
      id: 'comparison:' + crypto.randomUUID(), owner: run.owner, seat: run.seat, navigation: new ComparisonNavigation(), inputs: [run.inputs[1], run.inputs[0]], scopes: [run.scopes[1], run.scopes[0]]
    } })
  }

  compare(): void {
    const state = this.getSnapshot(), { picks } = state
    if (!picks) return
    const id = 'comparison:' + crypto.randomUUID()
    const left = this.capture(picks[0]), same = picks[0] === picks[1]
    const right = same ? left : this.capture(picks[1])
    this.replace({ ...state, failure: undefined, run: {
      id, owner: id, seat: new PlanReservation(this.preparation.mounted), navigation: new ComparisonNavigation(), inputs: [left, right], scopes: [id + ':input:0', id + (same ? ':input:0' : ':input:1')]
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
    this.replace({})
  }
}
