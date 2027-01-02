import type { SsisBuildIspacInput, SsisBuildIspacView, SsisDeployProjectInput, SsisDiffDeployInput } from '../../../../shared/ssis-studio/deploy'
import type { SsisDiffCompareInput } from '../../../../shared/ssis-studio/diff'
import type { SsisDirtyCloseGuard, SsisDirtyDocument } from '../../services/files'
import { isPackageDirtyDoc } from './changed-files'
import { saveInputNames, scriptInputs } from './script-saves'
import { unwrap, type SsisServiceHost } from './types'
import { solutionKeyOf } from './workspace-collection'

type Action = 'build' | 'compare' | 'deploy'
const changed = 'SSIS documents changed while preparing saved files. Review the changes and try again.'
const canceled = 'Canceled before reading the saved SSIS files.'

/** Build, deployment and workspace comparisons all consume files on disk. Ask in the owning
 * renderer, where the live editors, their revisions and their normal save handlers are available. */
export class SsisProjectSaves {
  private readonly preparing = new Set<string>()
  private readonly builds = new Map<string, { artifactId?: string }>()

  constructor(private readonly host: SsisServiceHost, private readonly guard: SsisDirtyCloseGuard) {}

  cancel(requestId: string): void { this.preparing.delete(requestId) }

  private packages(projectId: string): Set<string> {
    const ids = new Set(this.host.projectById(projectId)?.packages.map(pkg => pkg.id))
    for (const pkg of this.host.getSnapshot().openPackages) if ((pkg.projectId ?? pkg.id) === projectId) ids.add(pkg.id)
    return ids
  }

  private documents(projectId: string, packages: Set<string>): readonly SsisDirtyDocument[] {
    const snapshot = this.host.getSnapshot()
    if (!snapshot.dirtyDocuments.length) return []
    const scripts = new Set(scriptInputs(snapshot, projectId, projectId).files)
    return snapshot.dirtyDocuments.filter(doc => doc.projectId === projectId || scripts.has(doc)
      || (doc.packageId && packages.has(doc.packageId)) || [...packages].some(id => isPackageDirtyDoc(doc, id)))
  }

  /** Once an input changes, even a subsequent Save elsewhere cannot make an older archive current. */
  invalidateDirty(): void {
    for (const projectId of this.builds.keys()) {
      if (this.documents(projectId, this.packages(projectId)).length) this.builds.delete(projectId)
    }
  }

  clearBuilds(): void { this.builds.clear() }

  build(input: SsisBuildIspacInput, send: () => Promise<SsisBuildIspacView>) {
    return this.saved(input.projectId, 'build', input.requestId, async () => {
      if (input.mode === 'packageDeployment') return send()
      const token: { artifactId?: string } = {}
      this.builds.set(input.projectId, token)
      const result = await send()
      if (this.builds.get(input.projectId) !== token) throw new Error('The project changed during the build. Build it again before deploying.')
      token.artifactId = result.artifactId
      return result
    })
  }

  project<I extends SsisDeployProjectInput | SsisDiffDeployInput, T>(input: I, action: 'deploy' | 'compare', send: (input: I) => Promise<T>) {
    return this.saved(input.projectId, action, input.requestId, () => {
      if (!input.artifactId || this.builds.get(input.projectId)?.artifactId === input.artifactId) return send(input)
      // Without an artifact, main compares the saved project or builds a fresh archive for deployment.
      return send({ ...input, artifactId: undefined })
    })
  }

  git<T>(input: SsisDiffCompareInput, send: () => Promise<T>): Promise<T> {
    if (input.mode !== 'workingTree' && (input.mode !== 'localFile' || input.afterFileId)) return send()
    const pkg = input.packageId
    const owner = pkg ? this.host.solutionForPackage(pkg)?.projects.find(project => project.packages.some(p => p.id === pkg)) : undefined
    const projectId = owner?.id ?? (pkg && this.host.getSnapshot().openPackages.find(p => p.id === pkg)?.projectId) ?? input.projectId ?? pkg
    return projectId ? this.saved(projectId, 'compare', undefined, send, pkg) : send()
  }

  private async saved<T>(projectId: string, action: Action, requestId: string | undefined, send: () => Promise<T>, packageId?: string): Promise<T> {
    const solution = this.host.solutionForProject(projectId)
    const packages = this.packages(projectId)
    if (packageId) packages.add(packageId)
    const docs = () => this.documents(projectId, packages)
    const check = () => {
      if (this.host.isDisposed() || requestId && !this.preparing.has(requestId)) throw new Error(canceled)
      const current = this.host.solutionForProject(projectId)
      if (solution && (!current || solutionKeyOf(current) !== solutionKeyOf(solution))) throw new Error(changed)
    }
    if (requestId) this.preparing.add(requestId)
    const prepared = new Set<string>()
    let canceledId: string | undefined
    try {
      const attempted = new Set<string>()
      for (;;) {
        await this.host.packageLinks.whenNoneLeft(id => packages.has(id))
        check()
        for (const doc of docs()) {
          prepared.add(doc.id)
          this.guard.prepareClose?.(doc.id)
        }
        const pending = docs()
        if (!pending.length) {
          prepared.clear()
          return send()
        }
        if (pending.some(doc => attempted.has(doc.id))) throw new Error(changed)
        if (!this.host.api.confirmAction) throw new Error(`Save ${pending[0].name} before continuing.`)
        const names = saveInputNames(this.host, pending)
        const answer = unwrap(await this.host.api.confirmAction({ prompt: 'ssisSaveInputs', facts: { action, count: pending.length, names } }))
        check()
        if (answer !== 'save') {
          // The grouped prompt lists editors first. Raise one only on an explicit Cancel,
          // so a failed save keeps focus on the field that needs correction.
          canceledId = pending[0].id
          throw new Error(canceled)
        }
        const approved = new Set(pending)
        if (docs().length !== pending.length || docs().some(doc => !approved.has(doc))) throw new Error(changed)
        for (const doc of pending) {
          // Editors come first. Applying one can add a dirty package or replace its previous revision.
          // Ask about any such changes in the next pass before writing the package.
          if (this.host.dirtyMap.get(doc.id)?.doc !== doc) continue
          attempted.add(doc.id)
          if (!await this.guard.saveDocument(doc.id)) throw new Error(`Could not save ${doc.name}. Check the editor and try again.`)
          check()
        }
      }
    } finally {
      if (requestId) this.preparing.delete(requestId)
      // Preparing a question can blur the field being edited. Hand it back on cancellation or failure.
      if (prepared.size && !this.host.isDisposed()) this.guard.cancelClose?.(canceledId, [...prepared])
    }
  }
}
