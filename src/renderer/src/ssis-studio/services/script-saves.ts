import { promptLimits } from '../../../../shared/actions/prompts'
import type { SsisDirtyDocument } from '../../services/files'
import { unwrap, type SsisServiceHost, type SsisStudioSnapshot } from './types'
import {
  activeWorkspacesFromSnapshot, packageIdsForSolution, projectIdsForSolution, sharedScriptsForSolution,
  solutionForPackage, solutionForProject, solutionKeyOf
} from './workspace-collection'

/** Run and Validate build the project, including scripts linked from another project in the solution. */
export function scriptInputs(snapshot: SsisStudioSnapshot, packageId: string, selectedProjectId?: string) {
  const workspaces = activeWorkspacesFromSnapshot(snapshot)
  const solution = selectedProjectId ? solutionForProject(workspaces, selectedProjectId) : solutionForPackage(workspaces, packageId)
  const solutionId = solution && solutionKeyOf(solution)
  const project = solution?.projects.find(project => selectedProjectId ? project.id === selectedProjectId : project.packages.some(pkg => pkg.id === packageId))
  const projectId = project?.id ?? selectedProjectId ?? snapshot.openPackages?.find(pkg => pkg.id === packageId)?.projectId ?? packageId
  const handles = new Set([projectId, packageId, ...(project?.packages.map(pkg => pkg.id) ?? [])])
  const peers = new Set(solution ? [...projectIdsForSolution(solution), ...packageIdsForSolution(solution)] : [])
  const shared = sharedScriptsForSolution(snapshot, solutionId)
  const files = (snapshot.dirtyDocuments ?? []).filter(doc => {
    if (!doc.id.startsWith('ssis-script:') || !doc.projectId) return false
    if (handles.has(doc.projectId)) return true
    if (!peers.has(doc.projectId) || !doc.scriptFile) return false
    const path = doc.scriptFile.path.toLowerCase()
    const entry = shared.find(script => path.startsWith(script.sourcePath.replace(/\\/g, '/').toLowerCase() + '/'))
    // The index can be unavailable, e.g. for a library referenced by more than one script.
    return entry?.usages.length ? entry.usages.some(usage => usage.projectId === projectId) : doc.scriptFile.shared
  })
  return { files, projectId, solutionId }
}

const changed = 'Script files changed while preparing the package. Review the changes and try again.'

/** The canvas may still have been saving the package after the user answered the script question. */
export function requireSavedScripts(snapshot: SsisStudioSnapshot, packageId: string): void {
  if (!snapshot.dirtyDocuments?.some(doc => doc.id.startsWith('ssis-script:'))) return
  if (scriptInputs(snapshot, packageId).files.length) throw new Error(changed)
}

/** Never authorize competing writes to the same script. Include only bounded display names in the native prompt. */
export function saveInputNames(host: SsisServiceHost, files: readonly SsisDirtyDocument[]): string[] {
  const paths = new Set<string>()
  for (const doc of files) {
    const path = doc.scriptFile?.path
    if (!path) continue
    const key = host.api.platform === 'win32' ? path.toLowerCase() : path
    if (paths.has(key)) throw new Error(`Two editors have unsaved changes to ${path}. Resolve the edits before continuing.`)
    paths.add(key)
  }
  return files.slice(0, promptLimits.tabs).map(doc =>
    (doc.scriptFile?.path || doc.name).slice(0, promptLimits.tabName).replace(/[\uD800-\uDBFF]$/, '') || 'SSIS document')
}

export async function confirmScriptSaves(
  host: SsisServiceHost, packageId: string, action: 'run' | 'validate', current: () => boolean
): Promise<boolean> {
  const { files, projectId, solutionId } = scriptInputs(host.getSnapshot(), packageId)
  if (!files.length) return true
  if (!host.api.confirmAction) throw new Error('Save the unsaved script files before continuing.')
  const names = saveInputNames(host, files)
  const answer = unwrap(await host.api.confirmAction({ prompt: 'ssisSaveScripts', facts: { action, count: files.length, names } }))
  if (answer !== 'save') return false
  const approved = new Set(files)
  for (const doc of files) {
    if (host.isDisposed() || !current()) return false
    const live = scriptInputs(host.getSnapshot(), packageId)
    if (live.projectId !== projectId || live.solutionId !== solutionId || live.files.length !== approved.size
      || live.files.some(file => !approved.has(file))) throw new Error(changed)
    const entry = host.dirtyMap.get(doc.id)
    if (!entry || entry.doc !== doc) throw new Error(changed)
    if (!await entry.onSave()) throw new Error(`Could not save ${doc.name}. Check the script editor and try again.`)
    if (host.dirtyMap.get(doc.id) === entry) {
      host.dirtyMap.delete(doc.id)
      host.syncDirtyList()
    }
    approved.delete(doc)
  }
  if (host.isDisposed() || !current()) return false
  const final = scriptInputs(host.getSnapshot(), packageId)
  if (final.projectId !== projectId || final.solutionId !== solutionId || final.files.length) throw new Error(changed)
  return true
}
