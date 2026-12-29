// The step a job's Steps section shows selected: List's, the docked editor's and the graph's are one. It changes only through what the person does,
// each of which is a transition here; a run that starts, moves on, ends or is read again only finds the selected step's row in it (`settled`).
import { failedStep, type JobHistoryStep } from '../../../shared/agent/job-history.ts'
import { runPasses, runStepIndex, runStepNames, type FlowRunStep } from '../../../shared/agent/flow-run.ts'
import type { AgentStepDraft } from '../../../shared/agent/steps.ts'

export interface StepSelection {
  /** The selected step's key: once the steps are read there always is one, unless the job has none. */
  readonly step?: string
  /** The person chose it, so opening Run or another run keeps it; else it is a default. */
  readonly stepPicked?: true
  /** In Flow's Run, a pass of a step the job no longer has is chosen: the graph then shows none selected. */
  readonly goneStep?: true
  /** The row (its instance) chosen in Run's list: a pass of the selected step. */
  readonly runPass?: number
  /** Run or another run was just opened with nothing picked: its rows, once read, give the default (its failed step), once. */
  readonly runDefault?: true
}
type Change = { readonly [Key in keyof StepSelection]: StepSelection[Key] | undefined }

/** The person picks a step, or names one from elsewhere (a link, Add, Undo). */
export const pickStep = (key: string | undefined): Change => ({ step: key, stepPicked: key === undefined ? undefined : true, goneStep: undefined, runPass: undefined, runDefault: undefined })
/** The person picks a pass of a run; `key` is its step, if the job still has it. */
export const pickPass = (instance: number, key: string | undefined): Change => key === undefined
  ? { goneStep: true, runPass: instance, runDefault: undefined }
  : { ...pickStep(key), runPass: instance }
/** The person opens Run or another run. */
export const openRun = (selection: StepSelection): Change => selection.stepPicked && !selection.goneStep ? {} : { stepPicked: undefined, runDefault: true }
/** The person leaves Run or Flow: the selected step stays. */
export const leaveRun: Change = { goneStep: undefined, runDefault: undefined }
/** The job starts or ends by itself, which turns Live run on or off: a default not chosen by then never is, and all else stays. */
export const liveTurned: Pick<Change, 'runDefault'> = { runDefault: undefined }

const runSteps = (steps: readonly AgentStepDraft[]): FlowRunStep[] => steps.map(step => ({ ...step.from !== undefined ? { from: step.from } : {}, name: step.name }))
/** The step (its key) a row of a run is a pass of, if the job still has it. */
export const stepOfRow = (steps: readonly AgentStepDraft[], rows: readonly JobHistoryStep[], row: JobHistoryStep): string | undefined =>
  row.stepId > 0 ? steps[runStepIndex(runSteps(steps), row, runStepNames(rows))]?.key : undefined

/**
 * The selection with what it lacks filled in, after any change of the steps or of the run's rows (`rows`: Run's, once read; 'none': the job has no
 * run). A selected step that is gone gives way to the first; the chosen pass follows the step, never the other way round.
 */
export function settled(selection: StepSelection, steps: readonly AgentStepDraft[], rows: readonly JobHistoryStep[] | 'none' | undefined): Change {
  let { step, stepPicked, goneStep, runPass, runDefault } = selection
  if (rows === 'none') runDefault = undefined
  else if (rows && runDefault) {
    const failed = failedStep(rows), key = failed && stepOfRow(steps, rows, failed)
    if (failed) { runPass = failed.instance; if (key !== undefined) step = key }
    goneStep = failed && key === undefined ? true : undefined
    runDefault = undefined
  } else if (rows && goneStep) {
    // The step came back (a reload, Undo).
    const row = rows.find(item => item.instance === runPass), key = row && stepOfRow(steps, rows, row)
    if (key !== undefined) { step = key; stepPicked = true; goneStep = undefined }
  }
  if (!steps.some(item => item.key === step)) { step = steps[0]?.key; stepPicked = undefined }
  if (rows && rows !== 'none' && !goneStep) {
    const chosen = rows.find(row => row.instance === runPass)
    if (!chosen || stepOfRow(steps, rows, chosen) !== step) {
      const at = steps.findIndex(item => item.key === step)
      runPass = at < 0 ? undefined : runPasses(rows, runSteps(steps)).findLast(pass => pass.at === at)?.rows.at(-1)?.instance
    }
  }
  return { step, stepPicked, goneStep, runPass, runDefault }
}

/** The selected step's key among `steps` after a read or a rebase. A read numbers the keys afresh, so a key alone proves nothing: the step is looked
 *  up by the draft's name, then by the name it was saved under (that one only, once the changes were `discarded`: the draft may have given its name
 *  to another step), and of steps with one name the one that kept the key is it. Last, a step renamed by another session is found by its id, if its
 *  name is new to the job. */
export function stepAfterRead(selected: AgentStepDraft | undefined, saved: readonly { readonly id: number; readonly name: string }[] | undefined,
  steps: readonly { readonly key: string; readonly name: string; readonly from?: number }[], discarded = false): string | undefined {
  if (!selected) return undefined
  const was = selected.from === undefined ? undefined : saved?.find(step => step.id === selected.from)
  for (const name of [...discarded && was ? [] : [selected.name], ...was ? [was.name] : []]) {
    const named = steps.filter(step => fold(step.name) === fold(name)), found = named.find(step => step.key === selected.key) ?? named[0]
    if (found) return found.key
  }
  const renamed = was && steps.find(step => step.from === was.id)
  return renamed && !saved!.some(step => fold(step.name) === fold(renamed.name)) ? renamed.key : undefined
}
const fold = (name: string) => name.trim().toUpperCase()
