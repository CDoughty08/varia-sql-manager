import type { GenericLayoutLoad } from '../shared/dock-layout-schema'
import { emptyLayoutState, layoutFile, maxLayoutFileBytes, maxLayoutStateBytes, parseLayoutFile, parseLayoutState, type LayoutLoad, type LayoutState, type WorkspaceLayout } from '../shared/layouts'
import { quarantine, readJsonFile, writeJsonAtomic } from './json-file'
import { profilePathsRefused } from './sandbox-guard'

export interface LayoutStoreOptions<TLayout, TState> {
  readonly emptyState: () => TState
  readonly parseState: (value: unknown) => TState
  readonly parseFile: (value: unknown) => TLayout
  readonly formatFile: (layout: TLayout) => unknown
  readonly maxFileBytes?: number
  readonly maxStateBytes?: number
  readonly invalidStateWarning?: string
  readonly invalidFileError?: string
  /** Packaged smoke profile (`smokeDebuggingProfile`); when non-null, `profilePathsRefused` prevents disk reads/writes. */
  readonly smokeProfile?: string | null
  /** Explicit override for `profilePathsRefused(smokeProfile)`. */
  readonly pathsRefused?: boolean
}

const defaultSqlOptions: LayoutStoreOptions<WorkspaceLayout, LayoutState> = {
  emptyState: emptyLayoutState,
  parseState: parseLayoutState,
  parseFile: parseLayoutFile,
  formatFile: layoutFile,
  maxFileBytes: maxLayoutFileBytes,
  maxStateBytes: maxLayoutStateBytes,
  invalidStateWarning: 'Saved layout preferences were invalid. The original file was preserved; the default workspace has been restored.',
  invalidFileError: 'Invalid or unsupported Varia layout file.'
}

/** Only the app-owned preferences path and paths granted by native dialogs are used. */
export class LayoutStore<TLayout = WorkspaceLayout, TState = LayoutState> {
  private writes: Promise<void> = Promise.resolve()
  private readonly options: LayoutStoreOptions<TLayout, TState>
  private readonly maxFileBytes: number
  private readonly maxStateBytes: number
  private readonly invalidStateWarning: string
  private readonly invalidFileError: string
  private readonly refused: boolean

  constructor(private path: string, options?: LayoutStoreOptions<TLayout, TState>) {
    this.options = options ?? (defaultSqlOptions as unknown as LayoutStoreOptions<TLayout, TState>)
    this.maxFileBytes = this.options.maxFileBytes ?? maxLayoutFileBytes
    this.maxStateBytes = this.options.maxStateBytes ?? maxLayoutStateBytes
    this.invalidStateWarning = this.options.invalidStateWarning ?? 'Saved layout preferences were invalid. The original file was preserved; the default workspace has been restored.'
    this.invalidFileError = this.options.invalidFileError ?? 'Invalid or unsupported Varia layout file.'
    this.refused = this.options.pathsRefused ?? profilePathsRefused(this.options.smokeProfile ?? null)
  }

  load(): Promise<GenericLayoutLoad<TState>> {
    const next = this.writes.then(async (): Promise<GenericLayoutLoad<TState>> => {
      if (this.refused) return { state: this.options.emptyState() }
      const read = await readJsonFile(this.path, this.maxStateBytes)
      if (read.kind === 'missing') return { state: this.options.emptyState() }
      if (read.kind === 'ok') {
        try { return { state: this.options.parseState(read.value) } } catch { /* Quarantined below. */ }
      }
      await quarantine(this.path)
      return { state: this.options.emptyState(), warning: this.invalidStateWarning }
    })
    this.writes = next.then(() => {}, () => {})
    return next
  }

  save(value: unknown): Promise<void> {
    const state = this.options.parseState(value)
    if (this.refused) return this.writes
    const next = this.writes.then(() => writeJsonAtomic(this.path, state, this.maxStateBytes, 'Layout file exceeds its size limit.'))
    this.writes = next.catch(() => {})
    return next
  }

  async import(path: string): Promise<TLayout> {
    const read = await readJsonFile(path, this.maxFileBytes)
    if (read.kind === 'invalid' && read.tooLarge) throw new Error('Layout file exceeds its size limit.')
    if (read.kind !== 'ok') throw new Error(this.invalidFileError)
    return this.options.parseFile(read.value)
  }

  async export(path: string, layout: TLayout): Promise<void> {
    await writeJsonAtomic(path, this.options.formatFile(layout), this.maxFileBytes, 'Layout file exceeds its size limit.')
  }
}

export type { LayoutLoad, LayoutState }
