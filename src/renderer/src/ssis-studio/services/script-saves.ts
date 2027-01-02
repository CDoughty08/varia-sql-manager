import { promptLimits } from '../../../../shared/actions/prompts'
import type { SsisDirtyDocument } from '../../services/files'
import { unwrap, type SsisServiceHost, type SsisStudioSnapshot } from './types'
import {
  activeWorkspacesFromSnapshot, packageIdsForSolution, projectIdsForSolution, sharedScriptsForSolution,
  solutionForPackage, solutionForProject, solutionKeyOf
} from './workspace-collection'

/** Resolve the same source folders (including shared libraries) as Main's execution build. */
async function executionSources(host: SsisServiceHost, packageId: string) {
  const api = host.api.ssisStudio
  if (!api?.executionScriptSources) return undefined
  const paths = unwrap(await api.executionScriptSources({ packageId }))
  const key = (path: string) => (host.api.platform === 'win32' ? path.toLowerCase() : path).replace(/\\/g, '/')
  const roots = paths.map(path => key(path) + '/')
  return (path: string) => roots.some(root => key(path).startsWith(root))
}

/** Build and deployment use the whole project. Run and Validate can limit saves to the package's script sources. */
export function scriptInputs(
  snapshot: SsisStudioSnapshot, packageId: string, selectedProjectId?: string, matches?: (path: string) => boolean
) {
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
    if (matches && doc.scriptFile) {
      return (handles.has(doc.projectId) || peers.has(doc.projectId)) && matches(doc.scriptFile.path)
    }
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
export async function requireSavedScripts(host: SsisServiceHost, packageId: string): Promise<void> {
  const matches = await executionSources(host, packageId)
  if (scriptInputs(host.getSnapshot(), packageId, undefined, matches).files.length) throw new Error(changed)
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
  const matches = await executionSources(host, packageId)
  if (host.isDisposed() || !current()) return false
  const readInputs = () => scriptInputs(host.getSnapshot(), packageId, undefined, matches)
  const { files, projectId, solutionId } = readInputs()
  if (!files.length) return true
  if (!host.api.confirmAction) throw new Error('Save the unsaved script files before continuing.')
  const names = saveInputNames(host, files)
  const answer = unwrap(await host.api.confirmAction({ prompt: 'ssisSaveScripts', facts: { action, count: files.length, names } }))
  if (answer !== 'save') return false
  const approved = new Set(files)
  for (const doc of files) {
    if (host.isDisposed() || !current()) return false
    const live = readInputs()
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
  const final = readInputs()
  if (final.projectId !== projectId || final.solutionId !== solutionId || final.files.length) throw new Error(changed)
  return true
}
