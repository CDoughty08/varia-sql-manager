// Project Properties' References section, as pure functions of the project's model: what each reference supplies, which
// bound parameters no reference supplies, the Add reference tree (SSMS's Browse Environments: the project's own folder, then
// every folder of the catalog) and what a choice or a removal would change. SsisReferences.tsx renders them.
import type { SsisBinding, SsisProjectModel } from '../../../shared/ssis/schema.ts'

export type SsisReference = SsisProjectModel['references'][number]
/** What Add reference adds: picked under "Local folder" it is relative ('R'), under a folder of the catalog absolute ('A'). */
export interface ReferenceChoice { readonly type: 'R' | 'A'; readonly folder: string; readonly environment: string }

/** The folder a reference's environment is in now: a relative one's is the project's own. */
export const referenceFolderOf = (reference: Pick<SsisReference, 'type' | 'folder'>, projectFolder: string): string => reference.type === 'R' ? projectFolder : reference.folder ?? ''
/** As SSMS and the page name it: ".\Prod" for a relative reference, "Shared\Prod" for an absolute one. */
export const referenceName = (reference: { readonly type: 'R' | 'A'; readonly folder?: string; readonly environment: string }): string =>
  `${reference.type === 'R' ? '.' : reference.folder ?? ''}\\${reference.environment}`
/** A binding as the page names it: the parameter, after its package's name for a package parameter. */
export const bindingName = (binding: SsisBinding): string => binding.object === undefined ? binding.parameter : `${binding.object} › ${binding.parameter}`

const key = (folder: string, environment: string) => `${folder}\u0000${environment}`
/** The variable names each environment holds, among those the project's parameters are bound to. */
function holders(model: Pick<SsisProjectModel, 'bindingVariables'>): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  for (const row of model.bindingVariables) {
    const names = map.get(key(row.folder, row.environment)) ?? new Set<string>()
    names.add(row.variable)
    map.set(key(row.folder, row.environment), names)
  }
  return map
}

/** The bindings an environment would supply: those whose variable it holds. */
export function suppliedBy(model: Pick<SsisProjectModel, 'bindings' | 'bindingVariables'>, folder: string, environment: string): readonly SsisBinding[] {
  const names = holders(model).get(key(folder, environment))
  return names ? model.bindings.filter(binding => names.has(binding.variable)) : []
}
/** The bindings a reference supplies, in its environment as it resolves now. */
export const suppliedByReference = (model: Pick<SsisProjectModel, 'folder' | 'bindings' | 'bindingVariables'>, reference: SsisReference): readonly SsisBinding[] =>
  suppliedBy(model, referenceFolderOf(reference, model.folder), reference.environment)

/** The bindings no reference among `references` supplies (SSISDB keeps them bound; a run without a reference that has the variable fails). */
export function unsupplied(model: Pick<SsisProjectModel, 'folder' | 'bindings' | 'bindingVariables'>, references: readonly SsisReference[]): readonly SsisBinding[] {
  const map = holders(model)
  const names = new Set(references.flatMap(reference => [...map.get(key(referenceFolderOf(reference, model.folder), reference.environment)) ?? []]))
  return model.bindings.filter(binding => !names.has(binding.variable))
}
/** What removing a reference leaves unsupplied that the references supply now. */
export function lostByRemoving(model: Pick<SsisProjectModel, 'folder' | 'bindings' | 'bindingVariables' | 'references'>, referenceId: number): readonly SsisBinding[] {
  const before = new Set(unsupplied(model, model.references))
  return unsupplied(model, model.references.filter(reference => reference.id !== referenceId)).filter(binding => !before.has(binding))
}

/** Whether the project holds this reference already (the catalog refuses a second one: same type, same environment, and for an
 *  absolute one the same folder). */
export const alreadyReferenced = (model: Pick<SsisProjectModel, 'references'>, choice: ReferenceChoice): boolean =>
  model.references.some(reference => reference.type === choice.type && reference.environment === choice.environment && (choice.type === 'R' || reference.folder === choice.folder))

export interface ReferenceTreeItem { readonly choice: ReferenceChoice; readonly variables: number; readonly taken: boolean }
export interface ReferenceTreeGroup { readonly id: string; readonly label: string; readonly level: 1 | 2; readonly items: readonly ReferenceTreeItem[] }
/**
 * The Add reference tree, as SSMS's Browse Environments lists it: "Local folder (<project's folder>)" with that folder's
 * environments (relative references), then "SSISDB" with each folder and its environments (absolute ones), filtered by a
 * case-insensitive match on "folder\environment". Groups with no match are left out.
 */
export function referenceTree(model: Pick<SsisProjectModel, 'folder' | 'environments' | 'references'>, filter: string, catalog = 'SSISDB'): readonly ReferenceTreeGroup[] {
  const text = filter.trim().toLocaleLowerCase()
  const matches = (folder: string, name: string) => !text || `${folder}\\${name}`.toLocaleLowerCase().includes(text)
  const item = (type: 'R' | 'A', environment: SsisProjectModel['environments'][number]): ReferenceTreeItem => {
    const choice: ReferenceChoice = { type, folder: environment.folder, environment: environment.name }
    return { choice, variables: environment.variables, taken: alreadyReferenced(model, choice) }
  }
  const local = model.environments.filter(environment => environment.folder === model.folder && matches(environment.folder, environment.name)).map(environment => item('R', environment))
  const folders = [...new Set(model.environments.map(environment => environment.folder))]
  const named = folders.map(folder => ({ folder, items: model.environments.filter(environment => environment.folder === folder && matches(folder, environment.name)).map(environment => item('A', environment)) }))
    .filter(group => group.items.length > 0)
  return [
    ...local.length ? [{ id: 'local', label: `Local folder (${model.folder})`, level: 1 as const, items: local }] : [],
    ...named.length ? [{ id: 'catalog', label: catalog, level: 1 as const, items: [] }, ...named.map(group => ({ id: `folder:${group.folder}`, label: group.folder, level: 2 as const, items: group.items }))] : []
  ]
}
/** Whether two choices are the same reference. */
export const sameChoice = (a: ReferenceChoice | undefined, b: ReferenceChoice | undefined): boolean => !!a && !!b && a.type === b.type && a.folder === b.folder && a.environment === b.environment
