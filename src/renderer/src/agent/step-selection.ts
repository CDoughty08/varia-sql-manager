// The step a job's Steps section shows selected: List's, the docked editor's and the graph's are one. It changes only through what the person does,
// each of which is a transition here; a run that starts, moves on, ends or is read again only finds the selected step's row in it (`settled`).
import { failedStep, type JobHistoryStep } from '../../../shared/agent/job-history.ts'
import { runPasses, runStepIndex, runStepNames, type FlowRunStep } from '../../../shared/agent/flow-run.ts'
import type { AgentStepDraft } from '../../../shared/agent/steps.ts'

/** A step as a run recorded it, of which the job has none now. */
export interface GoneStep { readonly stepId: number; readonly name: string; readonly names: ReadonlySet<string> }
export interface StepSelection {
  /** The selected step's key: once the steps are read there always is one, unless the job has none. */
  readonly step?: string
  /** The person chose it, so opening Run or another run keeps it; else it is a default. */
  readonly stepPicked?: true
  /** A pass of a step the job no longer has is chosen: the graph shows none selected until the job has that step again or the person changes it. */
  readonly goneStep?: GoneStep
  /** The row (its instance) chosen in Run's list: a pass of the selected step. */
  readonly runPass?: number
  /** Run or another run was opened with nothing picked: its rows, once Run shows them, give the default (its failed step), once. */
  readonly runDefault?: true
}
type Change = { readonly [Key in keyof StepSelection]: StepSelection[Key] | undefined }

const runSteps = (steps: readonly AgentStepDraft[]): FlowRunStep[] => steps.map(step => ({ ...step.from !== undefined ? { from: step.from } : {}, name: step.name }))
/** The step (its key) a run recorded, if the job has it. */
const stepOf = (steps: readonly AgentStepDraft[], ran: GoneStep): string | undefined => ran.stepId > 0 ? steps[runStepIndex(runSteps(steps), ran, ran.names)]?.key : undefined
const recorded = (rows: readonly JobHistoryStep[], row: JobHistoryStep): GoneStep => ({ stepId: row.stepId, name: row.name, names: runStepNames(rows) })

/** The person picks a step, or names one from elsewhere (a link, Add, Undo). */
export const pickStep = (key: string | undefined): Change => ({ step: key, stepPicked: key === undefined ? undefined : true, goneStep: undefined, runPass: undefined, runDefault: undefined })
/** The person picks a pass of a run, and with it its step, if the job still has it. */
export function pickPass(steps: readonly AgentStepDraft[], rows: readonly JobHistoryStep[], row: JobHistoryStep): Partial<Change> {
  const ran = recorded(rows, row), key = stepOf(steps, ran)
  return key === undefined ? { goneStep: ran, runPass: row.instance, runDefault: undefined } : { ...pickStep(key), runPass: row.instance }
}
/** The person opens Run or another run. */
export const openRun = (selection: StepSelection): Partial<Change> => selection.stepPicked && !selection.goneStep ? {} : { stepPicked: undefined, runDefault: true }
/** The person leaves Run or Flow: the selected step stays. */
export const leaveRun: Partial<Change> = { goneStep: undefined, runDefault: undefined }

/**
 * The selection with what it lacks filled in, after any change of the steps or of what Flow shows: Run's rows, once read, 'none' where the job has
 * no run, 'live' for Live run, nothing under List or Steps. Only a default still asked for moves the selection here, and Live run ends the asking,
 * so that no run's end is what answers it. A selected step that is gone gives way to the first; the chosen pass follows the step.
 */
export function settled(selection: StepSelection, steps: readonly AgentStepDraft[], shown: readonly JobHistoryStep[] | 'none' | 'live' | undefined): Change {
  let { step, stepPicked, goneStep, runPass, runDefault } = selection
  const rows = typeof shown === 'string' ? undefined : shown
  const back = goneStep && stepOf(steps, goneStep)
  if (back !== undefined) { step = back; stepPicked = runDefault ? undefined : true; goneStep = undefined }
  if (shown && runDefault) {
    const failed = rows && failedStep(rows), ran = failed && recorded(rows, failed), key = ran && stepOf(steps, ran)
    if (rows) { goneStep = key === undefined ? ran : undefined; runPass = failed?.instance ?? runPass; step = key ?? step }
    runDefault = undefined
  }
  if (!steps.some(item => item.key === step)) { step = steps[0]?.key; stepPicked = undefined }
  if (rows && !goneStep) {
    const chosen = rows.find(row => row.instance === runPass)
    if (!chosen || stepOf(steps, recorded(rows, chosen)) !== step) {
      const at = steps.findIndex(item => item.key === step)
      runPass = at < 0 ? undefined : runPasses(rows, runSteps(steps)).findLast(pass => pass.at === at)?.rows.at(-1)?.instance
    }
  }
  return { step, stepPicked, goneStep, runPass, runDefault }
}

/** The selected step's key among `steps` after a read or a rebase. A read numbers the keys afresh, so a key alone proves nothing: the step is looked
 *  up by the draft's name, then by the name it was saved under (that one only, once the changes were `discarded`: the draft may have given its name
 *  to another step), as written before in another case, and of steps with one name the one that kept the key is it. Last, a step renamed by another session is found by its id, if its
 *  name is new to the job. */
export function stepAfterRead(selected: AgentStepDraft | undefined, saved: readonly { readonly id: number; readonly name: string }[] | undefined,
  steps: readonly { readonly key: string; readonly name: string; readonly from?: number }[], discarded = false): string | undefined {
  if (!selected) return undefined
  const was = selected.from === undefined ? undefined : saved?.find(step => step.id === selected.from)
  for (const name of [...discarded && was ? [] : [selected.name], ...was ? [was.name] : []]) {
    const exact = steps.filter(step => step.name === name), named = exact.length ? exact : steps.filter(step => fold(step.name) === fold(name))
    const found = named.find(step => step.key === selected.key) ?? named[0]
    if (found) return found.key
  }
  const renamed = was && steps.find(step => step.from === was.id)
  return renamed && !saved!.some(step => fold(step.name) === fold(renamed.name)) ? renamed.key : undefined
}
const fold = (name: string) => name.trim().toUpperCase()
