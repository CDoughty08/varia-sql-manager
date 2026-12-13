import { randomUUID } from 'node:crypto'
import {
  ssisExecutePresetsFileSchema,
  ssisPresetLimits,
  ssisSavePresetInputSchema,
  type SsisExecutePreset,
  type SsisExecutePresetsFile,
  type SsisListPresetsFilter,
  type SsisSavePresetInput
} from '../shared/ssis/presets'
import { quarantine, readJsonFile, writeJsonAtomic } from './json-file'
import { profilePathsRefused } from './sandbox-guard'

export interface SsisPresetsStoreOptions {
  readonly now?: () => Date
  readonly smokeProfile?: string | null
  readonly pathsRefused?: boolean
}

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

function samePackage(a: Pick<SsisExecutePreset, 'folder' | 'project' | 'package'>, b: Pick<SsisExecutePreset, 'folder' | 'project' | 'package'>): boolean {
  return sameText(a.folder, b.folder) && sameText(a.project, b.project) && sameText(a.package, b.package)
}

/**
 * `<userData>/ssis-execute-presets.json`: saved Execute Package parameter presets with atomic writes,
 * quarantine on corruption, strict Zod validation, bounded counts/size, and hard refusal of any plaintext
 * secret values or secret-bearing tokens.
 */
export class SsisPresetsStore {
  private queue: Promise<void> = Promise.resolve()
  private loading?: Promise<void>
  private presets: SsisExecutePreset[] = []
  private unreadable = false
  private readonly refused: boolean

  constructor(private readonly path: string, private readonly options: SsisPresetsStoreOptions = {}) {
    this.refused = options.pathsRefused ?? profilePathsRefused(options.smokeProfile ?? null)
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.then(() => {}, () => {})
    return next
  }

  load(): Promise<void> {
    this.loading ??= this.serial(async () => {
      if (this.refused) { this.unreadable = true; return }
      let read
      try { read = await readJsonFile(this.path, ssisPresetLimits.fileBytes) }
      catch { this.unreadable = true; return }
      if (read.kind === 'missing') return
      const parsed = read.kind === 'ok' ? ssisExecutePresetsFileSchema.safeParse(read.value) : undefined
      if (read.kind === 'ok' && parsed?.success) {
        this.presets = [...parsed.data.presets]
        return
      }
      await quarantine(this.path).catch(() => { this.unreadable = true })
    })
    return this.loading
  }

  async list(filter?: SsisListPresetsFilter): Promise<readonly SsisExecutePreset[]> {
    await this.load()
    const items = !filter
      ? this.presets
      : this.presets.filter(preset =>
          (filter.folder === undefined || sameText(preset.folder, filter.folder))
          && (filter.project === undefined || sameText(preset.project, filter.project))
          && (filter.package === undefined || sameText(preset.package, filter.package))
        )
    return [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name))
  }

  async save(rawInput: SsisSavePresetInput): Promise<SsisExecutePreset> {
    // Hard security boundary: main strictly validates and rejects any sensitive or secret-bearing value.
    const validated = ssisSavePresetInputSchema.parse(rawInput)
    await this.load()
    return this.serial(async () => {
      const existingById = validated.id ? this.presets.find(item => item.id === validated.id) : undefined
      const existingByName = this.presets.find(item => samePackage(item, validated) && sameText(item.name, validated.name))
      if (existingById && existingByName && existingByName.id !== existingById.id) {
        throw new Error(`A preset named "${validated.name}" already exists for this package.`)
      }
      const replacing = existingById ?? existingByName

      if (!replacing) {
        if (this.presets.length >= ssisPresetLimits.maxPresets) {
          throw new Error(`At most ${ssisPresetLimits.maxPresets} SSIS Execute Package presets can be saved. Delete one before adding another.`)
        }
        const forPackage = this.presets.filter(item => samePackage(item, validated)).length
        if (forPackage >= ssisPresetLimits.maxPresetsPerPackage) {
          throw new Error(`At most ${ssisPresetLimits.maxPresetsPerPackage} presets can be saved for one package. Delete one before adding another.`)
        }
      } else if (!samePackage(replacing, validated)) {
        const forTargetPackage = this.presets.filter(item => item.id !== replacing.id && samePackage(item, validated)).length
        if (forTargetPackage >= ssisPresetLimits.maxPresetsPerPackage) {
          throw new Error(`At most ${ssisPresetLimits.maxPresetsPerPackage} presets can be saved for one package. Delete one before adding another.`)
        }
      }

      const saved: SsisExecutePreset = {
        ...validated,
        id: replacing?.id ?? validated.id ?? randomUUID(),
        updatedAt: (this.options.now?.() ?? new Date()).toISOString()
      }
      const next = [saved, ...this.presets.filter(item => item.id !== saved.id)]
      if (!this.unreadable) {
        const file: SsisExecutePresetsFile = { version: 1, presets: next }
        await writeJsonAtomic(this.path, file, ssisPresetLimits.fileBytes, 'The SSIS Execute Package presets file is too large.')
      }
      this.presets = next
      return saved
    })
  }

  async delete(id: string): Promise<boolean> {
    await this.load()
    return this.serial(async () => {
      if (!this.presets.some(item => item.id === id)) return false
      const next = this.presets.filter(item => item.id !== id)
      if (!this.unreadable) {
        const file: SsisExecutePresetsFile = { version: 1, presets: next }
        await writeJsonAtomic(this.path, file, ssisPresetLimits.fileBytes, 'The SSIS Execute Package presets file is too large.')
      }
      this.presets = next
      return true
    })
  }
}
