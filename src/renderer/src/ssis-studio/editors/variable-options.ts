import { ssisVariableTypes, type SsisPackageVariablesSnapshot } from '../../../../shared/ssis-studio/expressions'
import type { EditableVariableRow } from '../variables/VariablesSessionStore'
import type { SsisScriptVariableOption } from './SsisEditorModal'

/** The variables and parameters of a package by qualified name; `unsaved` are the rows of its Variables pane while they have edits. */
export function packageVariableOptions(snapshot: SsisPackageVariablesSnapshot, unsaved?: readonly EditableVariableRow[]): readonly SsisScriptVariableOption[] {
  const variables = unsaved
    ? unsaved.map(row => ({ ...row, dataTypeName: ssisVariableTypes.find(type => type.code === row.dataType)?.name }))
    : snapshot.variables
  const fixed = (scope: string, items: readonly { readonly name: string; readonly dataTypeName: string }[]): SsisScriptVariableOption[] =>
    items.map(item => ({ name: `${scope}::${item.name}`, dataType: item.dataTypeName, readOnly: true }))
  const byName = new Map<string, SsisScriptVariableOption>()
  for (const option of [
    ...variables.filter(variable => variable.name.trim()).map((variable): SsisScriptVariableOption => {
      const namespace = variable.namespace || 'User'
      return { name: `${namespace}::${variable.name.trim()}`, dataType: variable.dataTypeName, readOnly: variable.readOnly || namespace.toLowerCase() === 'system' }
    }),
    ...fixed('System', snapshot.systemVariables),
    ...fixed('$Package', snapshot.packageParameters),
    ...fixed('$Project', snapshot.projectParameters)
  ]) {
    const key = option.name.toLowerCase()
    if (!byName.has(key)) byName.set(key, option)
  }
  return [...byName.values()]
}

/** Whether the package has the variable, which may be named without its namespace. */
export function isKnownVariable(name: string, options: readonly SsisScriptVariableOption[]): boolean {
  const key = name.trim().toLowerCase()
  return options.some(option => {
    const known = option.name.toLowerCase()
    return known === key || known.slice(known.indexOf('::') + 2) === key
  })
}
