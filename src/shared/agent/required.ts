// When a new object says that a required field is still empty: once the field was left empty or Save was tried, not as the document opens.
// Save stays unavailable meanwhile, and says why (stillMissing). An object on the server shows every problem at once.

/** What the user has done in a new object's document: the required fields left empty, and whether Save was tried. */
export interface RequiredSeen { readonly left?: readonly string[]; readonly saveTried?: true }
/** A problem as the documents list them; `required` names the empty field of a new object that it is about. */
interface Problem { readonly severity: 'error' | 'warning'; readonly message: string; readonly required?: string }

/** The problems to show: all but those of required fields the user has not come to yet. */
export function shownProblems<P extends Problem>(problems: readonly P[], seen?: RequiredSeen): readonly P[] {
  if (seen?.saveTried || problems.every(problem => problem.required === undefined)) return problems
  return problems.filter(problem => problem.required === undefined || !!seen?.left?.includes(problem.required))
}
/** The Script drawer can open before a required field has been visited, when there is no error mark to point to yet. */
export function scriptProblem(problems: readonly Problem[], seen?: RequiredSeen): string | undefined {
  const errors = problems.filter(problem => problem.severity === 'error')
  // The notifications matrix reports a limit for the whole alert, with no individual field to mark.
  const shown = shownProblems(errors, seen)[0]
  return shown && 'field' in shown ? 'Fix the marked fields first.' : errors[0]?.message
}
/** The shown problems that mark a tab: a new object nobody has touched has no warning on its tabs yet, though the page says it as a note. */
export function markedProblems<P extends Problem>(shown: readonly P[], untouched: boolean): readonly P[] {
  return untouched ? shown.filter(problem => problem.severity === 'error') : shown
}
/** The focus left these fields: the ones still empty are said from now on, and so is one in `filled`, a value that is fine now and that a change to
 *  another field can turn wrong. The same object when nothing changes. */
export function leaveFields(seen: RequiredSeen | undefined, problems: readonly Problem[], fields: readonly string[], filled: readonly string[] = []): RequiredSeen | undefined {
  const left = fields.filter(field => !seen?.left?.includes(field) && (filled.includes(field) || problems.some(problem => problem.required === field)))
  return left.length ? { ...seen, left: [...seen?.left ?? [], ...left] } : seen
}
/** These fields were emptied and start over: they are said once left again. */
export function forgetFields(seen: RequiredSeen | undefined, fields: readonly string[]): RequiredSeen | undefined {
  return seen?.left?.some(field => fields.includes(field)) ? { ...seen, left: seen.left.filter(field => !fields.includes(field)) } : seen
}
/** What stops Save among the problems that are not shown yet, which a page has to say wherever it lists the shown ones. */
export function notShownYet<P extends Problem>(problems: readonly P[], seen?: RequiredSeen): string | undefined {
  const shown = shownProblems(problems, seen)
  return stillMissing(problems.filter(problem => !shown.includes(problem)))
}
/** What stops Save, in the problems' own words, for its tooltip. */
export function stillMissing(problems: readonly Problem[]): string | undefined {
  const errors = [...new Set(problems.filter(problem => problem.severity === 'error').map(problem => problem.message))]
  return errors.length ? errors.slice(0, 3).join('\n') : undefined
}
