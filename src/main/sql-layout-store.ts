import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { boundedLayoutData, maxLayoutStateBytes, type GenericLayoutLoad } from '../shared/dock-layout-schema'
import { maxLayoutStateBytes as legacyLayoutBytes } from '../shared/legacy-sql-layouts'
import { parseSqlLayoutFile, upgradeSqlLayoutState, type SqlLayoutUpgradeReport } from '../shared/sql-layout-upgrade'
import { emptySqlLayoutState, parseSqlLayoutState, sqlLayoutFile, type SqlLayoutState, type SqlWorkspaceLayout } from '../shared/sql-layouts-v4'
import { copyForQuarantine, quarantine, readJsonFile, writeJsonAtomic } from './json-file'
import { LayoutStore } from './layout-store'
import { MarkerPreservationError, migrationMarker, readMigrationMarker, recordEditorOutput } from './profile-migration'
import { profilePathsRefused } from './sandbox-guard'
import { workbenchProfile } from './workbench-profile'

export const sqlLayoutName = 'workspace-layouts-v4.json'
const previousLayoutName = 'workspace-layouts.json'
const quarantineName = /^workspace-layouts-v4\.json\.invalid-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/i
const pendingBytes = 12_000
const diskBytes = maxLayoutStateBytes + pendingBytes
const tooLarge = 'Layout file exceeds its size limit.'
const blocked = 'Workspace layouts cannot be saved this session. Restart Varia to retry.'
const resetWarning = 'Saved layout preferences were invalid. The original file was preserved. The default workspace has been restored.'
const pendingSchema = z.object({
  id: z.uuid(),
  seed: z.number().gt(0).lt(1).optional(),
  report: z.object({
    reset: z.enum(['all', 'current']).optional(),
    dropped: z.array(z.string().trim().min(1).max(64)).max(20),
    outputMoved: z.boolean()
  }).strict().optional()
}).strict().refine(value => value.seed !== undefined || value.report !== undefined)

const acknowledgement = z.object({ id: z.uuid(), part: z.enum(['seed', 'report']) }).strict()
type Pending = z.infer<typeof pendingSchema>
type Disk = SqlLayoutState & { pending?: Pending }
export interface SqlLayoutLoad extends GenericLayoutLoad<SqlLayoutState> {
  pending?: { id: string; seed?: number; report?: SqlLayoutUpgradeReport }
  readOnly?: boolean
}

interface Options {
  smokeProfile?: string | null
  pathsRefused?: boolean
  write?: typeof writeJsonAtomic
  preserve?: typeof copyForQuarantine
  record?: typeof recordEditorOutput
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value, null, 2) + '\n')
const pendingOf = (value: unknown) => {
  // Bound even malformed arrays before Zod can produce an issue for every invalid entry.
  const dropped = (value as { report?: { dropped?: unknown } } | null)?.report?.dropped
  if (Array.isArray(dropped) && dropped.length > 20) return
  try {
    boundedLayoutData(value, pendingBytes)
    if (size({ pending: value }) > pendingBytes) return
    const result = pendingSchema.safeParse(value)
    return result.success ? result.data : undefined
  } catch { return }
}

function readState(value: unknown): { state: SqlLayoutState; pending?: Pending; repair?: boolean } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const { pending, ...rest } = value as Record<string, unknown>
  let state
  try { state = parseSqlLayoutState(rest) } catch { return }
  if (size(state) > maxLayoutStateBytes) return
  if (pending === undefined) return { state }
  const checked = pendingOf(pending)
  return checked ? { state, pending: checked } : { state, repair: true }
}

/** One writer for SQL preferences. The renderer never supplies the pending portion of the disk record. */
export class SqlLayoutStore {
  private readonly path: string
  private readonly refused: boolean
  private readonly files: LayoutStore<SqlWorkspaceLayout, SqlLayoutState>
  private queue: Promise<void> = Promise.resolve()
  private current?: SqlLayoutLoad
  private failed = false

  constructor(private directory: string, private migrated: Promise<unknown>, private options: Options = {}) {
    this.path = join(directory, sqlLayoutName)
    this.refused = options.pathsRefused ?? profilePathsRefused(options.smokeProfile ?? null)
    this.files = new LayoutStore(this.path, {
      emptyState: emptySqlLayoutState, parseState: parseSqlLayoutState, parseFile: parseSqlLayoutFile, formatFile: sqlLayoutFile
    })
  }

  private ordered<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.then(() => {}, () => {})
    return next
  }

  load(): Promise<SqlLayoutLoad> {
    return this.ordered(async () => {
      if (this.failed) throw new Error(blocked)
      if (!this.current) {
        try {
          if (this.refused) this.current = { state: emptySqlLayoutState(), readOnly: true }
          else {
            await this.migrated
            this.current = await this.initialize()
          }
        } catch {
          this.failed = true
          throw new Error('Could not load workspace layouts. ' + blocked)
        }
      }
      return structuredClone(this.current)
    })
  }

  private async initialize(): Promise<SqlLayoutLoad> {
    const read = await readJsonFile(this.path, diskBytes)
    const markerPath = join(workbenchProfile(this.directory), migrationMarker)
    const marker = await readMigrationMarker(markerPath)
    const preserve = this.options.preserve ?? copyForQuarantine
    let state = emptySqlLayoutState(), pending: Pending | undefined, warning: string | undefined
    let write = true
    if (read.kind !== 'missing') {
      const existing = read.kind === 'ok' ? readState(read.value) : undefined
      if (!existing) {
        await quarantine(this.path)
        warning = resetWarning
      } else {
        state = existing.state
        pending = existing.pending
        if (existing.repair) {
          await preserve(this.path)
          warning = 'Workspace layouts were preserved. Invalid upgrade details were backed up and ignored.'
        } else write = false
      }
    } else if (!(marker.kind === 'ok' && marker.value.done.includes('editorOutput'))) {
      const names = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      if (names.some(name => quarantineName.test(name))) warning = resetWarning
      else if (marker.kind === 'unreadable') throw new Error(blocked)
      else if (marker.kind === 'later' || marker.kind === 'corrupt') {
        warning = 'The profile migration record could not confirm an upgrade. Using the default workspace. You can import an exported layout.'
      } else {
        const legacy = await readJsonFile(join(this.directory, previousLayoutName), legacyLayoutBytes)
        if (legacy.kind !== 'missing') {
          const upgrade = upgradeSqlLayoutState(legacy.kind === 'ok' ? legacy.value : null)
          state = upgrade.state
          if (!upgrade.fits) return { state, warning: tooLarge + ' ' + blocked, readOnly: true }
          if (upgrade.seed !== undefined || upgrade.report) {
            pending = pendingSchema.parse({ id: randomUUID(), seed: upgrade.seed, report: upgrade.report })
          }
        }
      }
    }
    if (write) {
      try { await this.write(state, pending) }
      catch { return { state, warning: [warning, 'Could not write the upgraded layout.', blocked].filter(Boolean).join(' '), readOnly: true } }
    }
    try { await (this.options.record ?? recordEditorOutput)(markerPath, marker) }
    catch (error) {
      if (error instanceof MarkerPreservationError) throw error
      warning = [warning, 'Could not record the layout upgrade. Varia will retry on restart.'].filter(Boolean).join(' ')
    }
    return { state, pending, warning }
  }

  private async write(state: SqlLayoutState, pending?: Pending): Promise<void> {
    const disk: Disk = pending ? { ...state, pending } : state
    if (size(state) > maxLayoutStateBytes || pending && !pendingOf(pending)) throw new Error(tooLarge)
    await (this.options.write ?? writeJsonAtomic)(this.path, disk, diskBytes, tooLarge)
  }

  async save(value: unknown): Promise<void> {
    // Check at arrival. A save queued during initialization must never overwrite the restored workspace.
    const current = this.current
    if (!current || current.readOnly) throw new Error(blocked)
    const state = parseSqlLayoutState(value)
    await this.ordered(async () => {
      await this.write(state, current.pending)
      current.state = state
    })
  }

  async acknowledge(value: unknown): Promise<void> {
    const current = this.current
    if (!current || current.readOnly) throw new Error(blocked)
    const { id, part } = acknowledgement.parse(value)
    await this.ordered(async () => {
      if (!current.pending || id !== current.pending.id || current.pending[part] === undefined) return
      const remaining = { ...current.pending }
      delete remaining[part]
      const pending = remaining.seed !== undefined || remaining.report ? remaining : undefined
      await this.write(current.state, pending)
      current.pending = pending
    })
  }

  async import(path: string): Promise<SqlWorkspaceLayout> {
    if (this.refused) throw new Error(blocked)
    return this.files.import(path)
  }

  async export(path: string, layout: SqlWorkspaceLayout): Promise<void> {
    if (this.refused) throw new Error(blocked)
    await this.files.export(path, layout)
  }
}
