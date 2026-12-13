// Saved Execute Package parameter presets (SSISDB): strict schemas, bounds, and zero-plaintext-secret scrubbing.
// Pure, erasable TypeScript shared between main (ssis-presets-store.ts) and renderer (SsisExecutePackageService.ts).
import { z } from 'zod'
import { boundedRecord } from '../zod-bounds.ts'
import { loggingLevels, ssisLimits } from './catalog.ts'
import { parameterOverrideKey } from './execute-script.ts'
import { wellFormed, type SsisPackageExecuteModel } from './schema.ts'

export const ssisPresetLimits = {
  maxPresets: 200,
  maxPresetsPerPackage: 50,
  fileBytes: 1024 * 1024,
  presetNameChars: 120,
  serverChars: 260,
  overrideKeyChars: 160,
  maxOverrides: ssisLimits.executeParameters,
  maxPropertyOverrides: ssisLimits.executePropertyOverrides
} as const

/**
 * Detects raw secret tokens (case-insensitive) in connection strings, URLs, JSON payloads, headers, or parameter values
 * so credentials are NEVER persisted to `ssis-execute-presets.json` in plaintext.
 */
const SECRET_KEY_VALUE_REGEX =
  /(?:^|[;&,\s"'?({\[])(?:password|pwd|passwd|passphrase|account[\s_]*key|shared[\s_]*access[\s_]*signature|sas(?:[\s_]*token)?|secret|client[\s_]*secret|access[\s_]*token|refresh[\s_]*token|api[\s_]*key|private[\s_]*key|auth[\s_]*key|sig)\s*=\s*(?:"[^"\r\n]+"|'[^'\r\n]+'|[^;&\s"'\])}]+)/i

const SECRET_COLON_VALUE_REGEX =
  /(?:^|[{\[,\s"'`])(?:password|pwd|passwd|passphrase|account[\s_]*key|shared[\s_]*access[\s_]*signature|sas[\s_]*token|secret|client[\s_]*secret|access[\s_]*token|refresh[\s_]*token|api[\s_]*key|private[\s_]*key|auth[\s_]*key)(?:["'`])?\s*:\s*(?:"[^"\r\n]+"|'[^'\r\n]+'|[^,}\]\s"']+)/i

const SECRET_URL_USERINFO_REGEX = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@]+:[^/\s@]+@/i

const SECRET_AUTH_HEADER_REGEX = /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/i

/** Detects parameter, variable, or CM.* property names (camelCase, PascalCase, snake_case) that intrinsically carry secrets. */
const SENSITIVE_NAME_REGEX =
  /(?:password|pwd|passwd|passphrase|account_?key|shared_?access_?signature|client_?secret|access_?token|refresh_?token|api_?key|private_?key|auth_?key|auth_?token|secret)$/i

export function containsSecretToken(value: string): boolean {
  if (!value) return false
  return SECRET_KEY_VALUE_REGEX.test(value)
    || SECRET_COLON_VALUE_REGEX.test(value)
    || SECRET_URL_USERINFO_REGEX.test(value)
    || SECRET_AUTH_HEADER_REGEX.test(value)
}

function isSensitiveIdentifier(identifier: string): boolean {
  const cleaned = identifier.trim().replace(/^.*::/, '')
  if (!cleaned) return false
  return SENSITIVE_NAME_REGEX.test(cleaned)
}

export function isSensitiveOverrideName(nameOrKey: string): boolean {
  const withoutScope = /^(?:20|30):/.test(nameOrKey) ? nameOrKey.slice(3) : nameOrKey
  return withoutScope.split('.').some(segment => isSensitiveIdentifier(segment))
}

export function isSensitivePropertyPath(path: string): boolean {
  const trimmed = path.trim()
  for (const match of trimmed.matchAll(/\[([^\]]+)\]/g)) {
    if (isSensitiveIdentifier(match[1]!)) return true
  }
  const lastSegment = trimmed.split('.').at(-1) ?? trimmed
  return isSensitiveIdentifier(lastSegment)
}

const bounded = (max: number) =>
  z.string()
    .refine(value => value.length <= max, `At most ${max} UTF-16 code units.`)
    .refine(value => !value.includes('\0'), 'Text cannot contain a NUL character.')
    .refine(wellFormed, 'Text holds a broken surrogate pair.')

const presetNameSchema = z.string()
  .trim()
  .min(1, 'Enter a preset name.')
  .refine(value => value.length <= ssisPresetLimits.presetNameChars, `Preset name must be at most ${ssisPresetLimits.presetNameChars} characters.`)
  .refine(value => !/[\x00-\x1f\x7f]/.test(value), 'Preset name cannot contain control characters.')
  .refine(wellFormed, 'Preset name holds a broken surrogate pair.')

const catalogNameSchema = z.string()
  .min(1)
  .refine(value => value.length <= ssisLimits.name, `At most ${ssisLimits.name} UTF-16 code units.`)
  .refine(value => !value.includes('\0'), 'Name cannot contain a NUL character.')
  .refine(wellFormed, 'Name holds a broken surrogate pair.')

const packageNameSchema = z.string()
  .min(1)
  .refine(value => value.length <= ssisLimits.packageName, `At most ${ssisLimits.packageName} UTF-16 code units.`)
  .refine(value => !value.includes('\0'), 'Package name cannot contain a NUL character.')
  .refine(wellFormed, 'Package name holds a broken surrogate pair.')

const overrideKeySchema = z.string()
  .min(3)
  .max(ssisPresetLimits.overrideKeyChars)
  .regex(/^(?:20|30):.+$/, 'Override key must start with 20: or 30:.')
  .refine(value => value === value.toLowerCase(), 'Override key must be lowercase.')
  .refine(value => !value.includes('\0') && wellFormed(value), 'Invalid override key.')

const loggingLevelCodes = loggingLevels.map(level => level.code)

export interface SsisPresetPropertyOverride {
  readonly path: string
  readonly value?: string
  readonly sensitive: boolean
  readonly requiresSecret?: boolean
}

export const ssisPresetPropertyOverrideSchema = z.object({
  path: bounded(ssisLimits.propertyPath).refine(value => value.trim().length > 0, 'Property path cannot be empty.'),
  value: bounded(ssisLimits.value).optional(),
  sensitive: z.boolean(),
  requiresSecret: z.boolean().optional()
}).strict().superRefine((row, ctx) => {
  if (row.sensitive && row.value !== undefined && row.value.length > 0) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'Sensitive property override values cannot be persisted.' })
  }
  if (row.value !== undefined && containsSecretToken(row.value)) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'Property override value contains a secret token and cannot be persisted.' })
  }
  if (isSensitivePropertyPath(row.path) && row.value !== undefined && row.value.length > 0) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'Sensitive property path values cannot be persisted.' })
  }
}) satisfies z.ZodType<SsisPresetPropertyOverride>

const safeOverridesRecordSchema = boundedRecord(z.record(overrideKeySchema, bounded(ssisLimits.value)), ssisPresetLimits.maxOverrides, `At most ${ssisPresetLimits.maxOverrides} parameter overrides may be saved in a preset.`)
  .superRefine((record, ctx) => {
    const entries = Object.entries(record)
    if (entries.length > ssisPresetLimits.maxOverrides) {
      ctx.addIssue({ code: 'custom', message: `At most ${ssisPresetLimits.maxOverrides} parameter overrides may be saved in a preset.` })
      return
    }
    for (const [key, value] of entries) {
      if (isSensitiveOverrideName(key) && value.length > 0) {
        ctx.addIssue({ code: 'custom', path: [key], message: `Sensitive parameter override "${key}" cannot be persisted in plaintext.` })
      } else if (containsSecretToken(value)) {
        ctx.addIssue({ code: 'custom', path: [key], message: `Override "${key}" contains a secret token and cannot be persisted.` })
      }
    }
  })

const overrideKeyListSchema = z.array(overrideKeySchema)
  .max(ssisPresetLimits.maxOverrides)
  .refine(items => new Set(items).size === items.length, 'Duplicate override key.')

export interface SsisExecutePreset {
  readonly id: string
  readonly name: string
  readonly server?: string
  readonly folder: string
  readonly project: string
  readonly package: string
  readonly updatedAt: string
  readonly useEnvironment: boolean
  readonly environmentFolder?: string
  readonly environment?: string
  readonly use32bit: boolean
  readonly runInScaleOut: boolean
  readonly useAnyWorker: boolean
  readonly retryCount: number
  readonly loggingLevel: number
  readonly customizedLoggingLevel?: string
  readonly dumpOnError: boolean
  readonly dumpOnEvent: boolean
  readonly dumpEventCode?: string
  readonly openLiveMonitor: boolean
  readonly overrides: Readonly<Record<string, string>>
  readonly sensitiveOverrides: readonly string[]
  readonly strippedSecretOverrides: readonly string[]
  readonly propertyOverrides: readonly SsisPresetPropertyOverride[]
}

export const ssisExecutePresetSchema = z.object({
  id: z.uuid(),
  name: presetNameSchema,
  server: bounded(ssisPresetLimits.serverChars).optional(),
  folder: catalogNameSchema,
  project: catalogNameSchema,
  package: packageNameSchema,
  updatedAt: z.iso.datetime().max(40),
  useEnvironment: z.boolean(),
  environmentFolder: catalogNameSchema.optional(),
  environment: catalogNameSchema.optional(),
  use32bit: z.boolean(),
  runInScaleOut: z.boolean(),
  useAnyWorker: z.boolean(),
  retryCount: z.number().int().min(0).max(100),
  loggingLevel: z.number().int().refine(code => loggingLevelCodes.includes(code), 'Unknown logging level.'),
  customizedLoggingLevel: catalogNameSchema.optional(),
  dumpOnError: z.boolean(),
  dumpOnEvent: z.boolean(),
  dumpEventCode: bounded(256).optional(),
  openLiveMonitor: z.boolean(),
  overrides: safeOverridesRecordSchema,
  sensitiveOverrides: overrideKeyListSchema,
  strippedSecretOverrides: overrideKeyListSchema,
  propertyOverrides: z.array(ssisPresetPropertyOverrideSchema).max(ssisPresetLimits.maxPropertyOverrides)
}).strict().superRefine((preset, ctx) => {
  for (const key of preset.sensitiveOverrides) {
    if (Object.hasOwn(preset.overrides, key)) {
      ctx.addIssue({ code: 'custom', path: ['overrides', key], message: `Sensitive parameter "${key}" cannot also store a plaintext value.` })
    }
  }
  for (const key of preset.strippedSecretOverrides) {
    if (Object.hasOwn(preset.overrides, key)) {
      ctx.addIssue({ code: 'custom', path: ['overrides', key], message: `Stripped secret parameter "${key}" cannot also store a plaintext value.` })
    }
  }
}) satisfies z.ZodType<SsisExecutePreset>

export interface SsisSavePresetInput {
  readonly id?: string
  readonly name: string
  readonly server?: string
  readonly folder: string
  readonly project: string
  readonly package: string
  readonly useEnvironment: boolean
  readonly environmentFolder?: string
  readonly environment?: string
  readonly use32bit: boolean
  readonly runInScaleOut: boolean
  readonly useAnyWorker: boolean
  readonly retryCount: number
  readonly loggingLevel: number
  readonly customizedLoggingLevel?: string
  readonly dumpOnError: boolean
  readonly dumpOnEvent: boolean
  readonly dumpEventCode?: string
  readonly openLiveMonitor: boolean
  readonly overrides: Readonly<Record<string, string>>
  readonly sensitiveOverrides: readonly string[]
  readonly strippedSecretOverrides: readonly string[]
  readonly propertyOverrides: readonly SsisPresetPropertyOverride[]
}

export const ssisSavePresetInputSchema = z.object({
  id: z.uuid().optional(),
  name: presetNameSchema,
  server: bounded(ssisPresetLimits.serverChars).optional(),
  folder: catalogNameSchema,
  project: catalogNameSchema,
  package: packageNameSchema,
  useEnvironment: z.boolean(),
  environmentFolder: catalogNameSchema.optional(),
  environment: catalogNameSchema.optional(),
  use32bit: z.boolean(),
  runInScaleOut: z.boolean(),
  useAnyWorker: z.boolean(),
  retryCount: z.number().int().min(0).max(100),
  loggingLevel: z.number().int().refine(code => loggingLevelCodes.includes(code), 'Unknown logging level.'),
  customizedLoggingLevel: catalogNameSchema.optional(),
  dumpOnError: z.boolean(),
  dumpOnEvent: z.boolean(),
  dumpEventCode: bounded(256).optional(),
  openLiveMonitor: z.boolean(),
  overrides: safeOverridesRecordSchema,
  sensitiveOverrides: overrideKeyListSchema,
  strippedSecretOverrides: overrideKeyListSchema,
  propertyOverrides: z.array(ssisPresetPropertyOverrideSchema).max(ssisPresetLimits.maxPropertyOverrides)
}).strict().superRefine((preset, ctx) => {
  for (const key of preset.sensitiveOverrides) {
    if (Object.hasOwn(preset.overrides, key)) {
      ctx.addIssue({ code: 'custom', path: ['overrides', key], message: `Sensitive parameter "${key}" cannot also store a plaintext value.` })
    }
  }
  for (const key of preset.strippedSecretOverrides) {
    if (Object.hasOwn(preset.overrides, key)) {
      ctx.addIssue({ code: 'custom', path: ['overrides', key], message: `Stripped secret parameter "${key}" cannot also store a plaintext value.` })
    }
  }
}) satisfies z.ZodType<SsisSavePresetInput>

export interface SsisListPresetsFilter {
  readonly folder?: string
  readonly project?: string
  readonly package?: string
}

export const ssisListPresetsFilterSchema = z.object({
  folder: catalogNameSchema.optional(),
  project: catalogNameSchema.optional(),
  package: packageNameSchema.optional()
}).strict().optional()

export const ssisDeletePresetSchema = z.object({ id: z.uuid() }).strict()

export interface SsisExecutePresetsFile {
  readonly version: 1
  readonly presets: readonly SsisExecutePreset[]
}

export const ssisExecutePresetsFileSchema = z.object({
  version: z.literal(1),
  presets: z.array(ssisExecutePresetSchema).max(ssisPresetLimits.maxPresets)
}).strict() satisfies z.ZodType<SsisExecutePresetsFile>

export interface PreparedPresetSave {
  readonly input: SsisSavePresetInput
  readonly omittedSensitiveCount: number
  readonly scrubbedSecretCount: number
}

/**
 * Prepares an Execute Package draft for safe preset persistence:
 * 1. Never persists values of sensitive parameters (records metadata keys in `sensitiveOverrides` only).
 * 2. Scrubs raw secret tokens (`Password=`, `Pwd=`, `AccountKey=`, `SharedAccessSignature=`, `Secret=`, `AccessToken=`, etc.)
 *    across BOTH `draft.overrides` (including `CM.*` connection manager entries) AND `draft.propertyOverrides`.
 */
export function preparePresetForSave(params: {
  readonly id?: string
  readonly name: string
  readonly server?: string
  readonly folder: string
  readonly project: string
  readonly package: string
  readonly model: Pick<SsisPackageExecuteModel, 'folder' | 'projectParameters' | 'packageParameters' | 'references'>
  readonly draft: {
    readonly useEnvironment: boolean
    readonly referenceId: number | null
    readonly use32bit: boolean
    readonly runInScaleOut: boolean
    readonly useAnyWorker: boolean
    readonly retryCount: number
    readonly loggingLevel: number
    readonly customizedLoggingLevel: string
    readonly dumpOnError: boolean
    readonly dumpOnEvent: boolean
    readonly dumpEventCode: string
    readonly openLiveMonitor: boolean
    readonly overrides: Readonly<Record<string, string>>
    readonly propertyOverrides: readonly { readonly path: string; readonly value: string; readonly sensitive: boolean }[]
  }
  readonly existingPendingSecrets?: readonly string[]
}): PreparedPresetSave {
  const { model, draft } = params
  const sensitiveKeys = new Set<string>()
  for (const p of model.projectParameters) {
    if (p.sensitive) sensitiveKeys.add(parameterOverrideKey(20, p.name))
  }
  for (const p of model.packageParameters) {
    if (p.sensitive) sensitiveKeys.add(parameterOverrideKey(30, p.name))
  }

  const safeOverrides: Record<string, string> = {}
  const sensitiveOverrides: string[] = []
  const strippedSecretOverrides: string[] = []
  const sensitiveSet = new Set<string>()
  const strippedSet = new Set<string>()
  let omittedSensitiveCount = 0
  let scrubbedSecretCount = 0

  for (const [rawKey, value] of Object.entries(draft.overrides)) {
    const key = rawKey.toLowerCase()
    if (sensitiveKeys.has(key)) {
      if (!sensitiveSet.has(key)) {
        sensitiveSet.add(key)
        sensitiveOverrides.push(key)
      }
      omittedSensitiveCount++
      continue
    }
    if (isSensitiveOverrideName(key) || containsSecretToken(value)) {
      if (!strippedSet.has(key)) {
        strippedSet.add(key)
        strippedSecretOverrides.push(key)
      }
      scrubbedSecretCount++
      continue
    }
    safeOverrides[key] = value
  }

  // Preserve any still-unfilled secret markers carried over from a previously loaded preset.
  for (const rawPendingKey of params.existingPendingSecrets ?? []) {
    const pendingKey = rawPendingKey.toLowerCase()
    if (Object.hasOwn(safeOverrides, pendingKey) || sensitiveSet.has(pendingKey) || strippedSet.has(pendingKey)) continue
    if (sensitiveKeys.has(pendingKey)) {
      sensitiveSet.add(pendingKey)
      sensitiveOverrides.push(pendingKey)
    } else {
      strippedSet.add(pendingKey)
      strippedSecretOverrides.push(pendingKey)
    }
  }

  const propertyOverrides: SsisPresetPropertyOverride[] = []
  for (const row of draft.propertyOverrides) {
    const trimmedPath = row.path.trim()
    if (!trimmedPath) continue
    if (row.sensitive) {
      omittedSensitiveCount++
      propertyOverrides.push({ path: trimmedPath, sensitive: true, requiresSecret: true })
      continue
    }
    if (isSensitivePropertyPath(trimmedPath) || containsSecretToken(row.value)) {
      scrubbedSecretCount++
      propertyOverrides.push({ path: trimmedPath, sensitive: true, requiresSecret: true })
      continue
    }
    propertyOverrides.push({ path: trimmedPath, value: row.value, sensitive: false })
  }

  const ref = draft.useEnvironment && draft.referenceId !== null
    ? model.references.find(item => item.id === draft.referenceId)
    : undefined
  const customLevel = draft.loggingLevel === 100 && draft.customizedLoggingLevel.trim().length > 0
    ? draft.customizedLoggingLevel.trim()
    : undefined
  const dumpCode = draft.dumpOnEvent && draft.dumpEventCode.trim().length > 0
    ? draft.dumpEventCode.trim()
    : undefined

  return {
    input: {
      ...params.id ? { id: params.id } : {},
      name: params.name.trim(),
      ...params.server ? { server: params.server.slice(0, ssisPresetLimits.serverChars) } : {},
      folder: params.folder,
      project: params.project,
      package: params.package,
      useEnvironment: draft.useEnvironment && !!ref,
      ...ref ? { environmentFolder: ref.folder ?? model.folder, environment: ref.environment } : {},
      use32bit: draft.use32bit,
      runInScaleOut: draft.runInScaleOut,
      useAnyWorker: draft.useAnyWorker,
      retryCount: draft.retryCount,
      loggingLevel: draft.loggingLevel,
      ...customLevel ? { customizedLoggingLevel: customLevel } : {},
      dumpOnError: draft.dumpOnError,
      dumpOnEvent: draft.dumpOnEvent,
      ...dumpCode ? { dumpEventCode: dumpCode } : {},
      openLiveMonitor: draft.openLiveMonitor,
      overrides: safeOverrides,
      sensitiveOverrides,
      strippedSecretOverrides,
      propertyOverrides
    },
    omittedSensitiveCount,
    scrubbedSecretCount
  }
}
