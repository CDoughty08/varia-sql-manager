import type { SsisSecretSlotKind } from '../../../shared/ssis-studio/contracts.ts'
import type {
  SsisPackageVariablesSnapshot,
  SsisProjectParamSaveItem,
  SsisProjectParamView,
  SsisVariableSaveItem
} from '../../../shared/ssis-studio/expressions.ts'
import { canonicalPathHash } from '../../ssis-workspace-registry'
import type {
  OpenSolutionRecord,
  SsisRequestBackendFn,
  SsisStudioSessionDeps,
  StagedSecretSlot
} from './types'

/**
 * Manages write-only staged secret slots in Main-process memory across all open SSIS solutions:
 * - Scoped per solution and per project so closing Solution A never scrubs Solution B's staged secrets.
 * - Zeroes every `Buffer` in place before eviction, reconciliation, unload, close, or reset.
 * - Replays unlocked project passwords and staged secrets across ALL open solutions after a `Varia.Backend` restart.
 */
export class SsisSecretStagingManager {
  private readonly stagedSecrets = new Map<string, StagedSecretSlot>()

  remember(
    solutionId: string,
    projectId: string,
    projectKey: string,
    slotKind: SsisSecretSlotKind,
    ownerId: string,
    secretName: string,
    value: string
  ): void {
    const key = `${projectId}\0${slotKind}\0${ownerId}\0${secretName}`
    const existing = this.stagedSecrets.get(key)
    if (existing) {
      existing.buffer.fill(0)
      this.stagedSecrets.delete(key)
    }
    if (value.length > 0) {
      this.stagedSecrets.set(key, {
        solutionId,
        projectId,
        projectKey,
        slotKind,
        ownerId,
        secretName,
        buffer: Buffer.from(value, 'utf8')
      })
    }
  }

  clear(projectId: string, slotKind: SsisSecretSlotKind, ownerId: string, secretName?: string): void {
    for (const [key, slot] of [...this.stagedSecrets.entries()]) {
      if (
        slot.projectId === projectId
        && slot.slotKind === slotKind
        && slot.ownerId === ownerId
        && (secretName === undefined || slot.secretName === secretName)
      ) {
        slot.buffer.fill(0)
        this.stagedSecrets.delete(key)
      }
    }
  }

  rekey(projectId: string, slotKind: SsisSecretSlotKind, oldOwnerId: string, newOwnerId: string): void {
    if (oldOwnerId === newOwnerId) return
    for (const [key, slot] of [...this.stagedSecrets.entries()]) {
      if (slot.projectId === projectId && slot.slotKind === slotKind && slot.ownerId === oldOwnerId) {
        const nextKey = `${projectId}\0${slotKind}\0${newOwnerId}\0${slot.secretName}`
        const existingNext = this.stagedSecrets.get(nextKey)
        if (existingNext) {
          existingNext.buffer.fill(0)
          this.stagedSecrets.delete(nextKey)
        }
        this.stagedSecrets.delete(key)
        this.stagedSecrets.set(nextKey, {
          ...slot,
          ownerId: newOwnerId
        })
      }
    }
  }

  scrubForProject(projectId: string): void {
    for (const [key, slot] of [...this.stagedSecrets.entries()]) {
      if (slot.projectId === projectId) {
        slot.buffer.fill(0)
        this.stagedSecrets.delete(key)
      }
    }
  }

  scrubForSolution(solutionId: string): void {
    for (const [key, slot] of [...this.stagedSecrets.entries()]) {
      if (slot.solutionId === solutionId) {
        slot.buffer.fill(0)
        this.stagedSecrets.delete(key)
      }
    }
  }

  scrubAll(): void {
    for (const slot of this.stagedSecrets.values()) {
      slot.buffer.fill(0)
    }
    this.stagedSecrets.clear()
  }

  reconcileProjectParamSecretsAfterSave(
    projectId: string,
    requested: readonly SsisProjectParamSaveItem[],
    saved: readonly SsisProjectParamView[]
  ): void {
    const lower = (name: string | undefined) => name?.trim().toLowerCase() ?? ''
    const slots = [...this.stagedSecrets.entries()].filter(([, slot]) => slot.projectId === projectId && slot.slotKind === 'projectParam')
    const slotOf = (name: string) => slots.find(([, slot]) => lower(slot.secretName) === name)
    const formerNames = new Set(requested.map(item => lower(item.previousName)).filter(name => name !== ''))
    const savedSensitiveNames = saved.length > 0 || requested.length === 0 ? new Set(saved.filter(param => param.sensitive).map(param => lower(param.name))) : undefined

    const kept = new Map<string, StagedSecretSlot>()
    for (const item of requested) {
      const name = lower(item.name), former = lower(item.previousName)
      if (!item.sensitive || item.clearSecret || savedSensitiveNames?.has(name) === false) continue
      const renamed = former !== '' && former !== name
      const underName = slotOf(name)
      // The slot of the new name is another parameter's when that one was renamed too, or deleted: its value was then there before the last save.
      const anothers = (renamed && underName?.[1].saved) || (former !== name && formerNames.has(name))
      const entry = (anothers ? undefined : underName) ?? (renamed ? slotOf(former) : undefined)
      if (entry) kept.set(entry[0], { ...entry[1], secretName: item.name.trim(), saved: true })
    }

    for (const [key, slot] of slots) {
      this.stagedSecrets.delete(key)
      if (!kept.has(key)) slot.buffer.fill(0)
    }
    for (const slot of kept.values()) this.stagedSecrets.set(`${projectId}\0${slot.slotKind}\0${slot.ownerId}\0${slot.secretName}`, slot)
  }

  reconcilePackageVariableSecretsAfterSave(
    ownerProjectId: string,
    requested: readonly SsisVariableSaveItem[],
    saved: SsisPackageVariablesSnapshot
  ): void {
    const packageScopeIds = new Set<string>()
    for (const scope of saved.scopes) packageScopeIds.add(scope.id.toLowerCase())
    for (const item of requested) packageScopeIds.add(item.scopeId.toLowerCase())

    const clearedOrNonSensitivePairs = new Set<string>()
    const keptSensitivePairs = new Set<string>()
    for (const item of requested) {
      const pair = `${item.scopeId.toLowerCase()}\0${item.name.trim().toLowerCase()}`
      if (!item.sensitive || item.clearSecret) {
        clearedOrNonSensitivePairs.add(pair)
      } else {
        keptSensitivePairs.add(pair)
      }
    }
    if (saved.variables.length > 0 || requested.length === 0) {
      const savedSensitivePairs = new Set(
        saved.variables
          .filter(v => v.sensitive)
          .map(v => `${v.scopeId.toLowerCase()}\0${v.name.trim().toLowerCase()}`)
      )
      for (const pair of [...keptSensitivePairs]) {
        if (!savedSensitivePairs.has(pair)) {
          keptSensitivePairs.delete(pair)
        }
      }
    }

    for (const [key, slot] of [...this.stagedSecrets.entries()]) {
      if (slot.projectId === ownerProjectId && slot.slotKind === 'variable') {
        const scopeLower = slot.ownerId.toLowerCase()
        const pair = `${scopeLower}\0${slot.secretName.trim().toLowerCase()}`
        if (clearedOrNonSensitivePairs.has(pair) || (packageScopeIds.has(scopeLower) && !keptSensitivePairs.has(pair))) {
          slot.buffer.fill(0)
          this.stagedSecrets.delete(key)
        }
      }
    }
  }

  /**
   * Re-injects active unlocked session passwords and staged write-only secret slots strictly via
   * `SensitiveMethods` across ALL currently open solutions after a `Varia.Backend` restart.
   */
  async rehydrateAllSolutions(
    sessions: ReadonlyMap<string, OpenSolutionRecord>,
    deps: Pick<SsisStudioSessionDeps, 'vault' | 'registry' | 'getConnectionSecretEntries'>,
    requestBackend: SsisRequestBackendFn
  ): Promise<void> {
    const snapshotSolutions = [...sessions.values()]
    const isStillOpen = (sol: OpenSolutionRecord): boolean => {
      const live = sessions.get(sol.solutionId)
      return live !== undefined && live.solutionSessionId === sol.solutionSessionId
    }

    const passwordEntries = [...deps.vault.sessionPasswordEntries()]
    const slotSnapshot = [...this.stagedSecrets.entries()]
    const connectionSecrets = deps.getConnectionSecretEntries ? [...deps.getConnectionSecretEntries()] : []

    for (const solution of snapshotSolutions) {
      if (!isStillOpen(solution)) continue
      const sessionId = solution.solutionSessionId

      for (const [projectId, password] of passwordEntries) {
        if (!isStillOpen(solution)) break
        if (deps.vault.getSessionPassword(projectId) !== password) continue
        const rec = solution.projects.get(projectId)
        if (!rec || rec.summary.state !== 'loaded') continue
        await requestBackend('ssisStudio.unlockProject', {
          solutionSessionId: sessionId,
          rootPath: rec.handle.canonicalRoot,
          projectPath: rec.handle.canonicalPath,
          projectKey: rec.projectKey,
          password
        }, undefined, { bypassRehydrateWait: true }).catch(() => {})
      }

      const replayedConnectionOwners = new Set<string>()
      for (const [key, slot] of slotSnapshot) {
        if (!isStillOpen(solution)) break
        if (slot.solutionId !== solution.solutionId) continue
        if (this.stagedSecrets.get(key) !== slot || slot.buffer.byteLength === 0) continue
        const isStandaloneActive = solution.kind === 'standalone'
          && (slot.projectId === solution.standalonePackage?.id || slot.projectId === solution.solutionId)
        const projectRec = solution.projects.get(slot.projectId)
        if (!isStandaloneActive && (!projectRec || projectRec.summary.state !== 'loaded')) continue
        await requestBackend('ssisStudio.setSecret', {
          solutionSessionId: sessionId,
          projectKey: slot.projectKey,
          slotKind: slot.slotKind,
          ownerId: slot.ownerId,
          secretName: slot.secretName,
          value: slot.buffer.toString('utf8')
        }, undefined, { bypassRehydrateWait: true }).catch(() => {})
        if (slot.slotKind === 'connectionPassword') {
          replayedConnectionOwners.add(`${slot.projectId}\0${slot.ownerId}`)
        }
      }

      for (const [projectId, ownerId, value] of connectionSecrets) {
        if (!isStillOpen(solution)) break
        if (!value || replayedConnectionOwners.has(`${projectId}\0${ownerId}`)) continue
        let projectKey: string | undefined
        if (
          solution.kind === 'standalone'
          && (projectId === solution.standalonePackage?.id || projectId === solution.solutionId)
        ) {
          projectKey = `standalone:${canonicalPathHash(solution.canonicalPath, deps.registry.platform)}`
        } else {
          const rec = solution.projects.get(projectId)
          if (rec && rec.summary.state === 'loaded') {
            projectKey = rec.projectKey
          }
        }
        if (!projectKey) continue
        await requestBackend('ssisStudio.setSecret', {
          solutionSessionId: sessionId,
          projectKey,
          slotKind: 'connectionPassword',
          ownerId,
          secretName: 'Password',
          value
        }, undefined, { bypassRehydrateWait: true }).catch(() => {})
      }
    }
  }
}
