import { environmentSchema, environmentTag } from '../environments'

export const safetyCategories = [
  'readOnly',
  'dmlScoped',
  'dmlUnscoped',
  'destructiveDdl',
  'dynamicSql',
  'otherWrite',
  'unparsed'
] as const

export type SafetyCategory = typeof safetyCategories[number]

export const guardableSafetyCategories = [
  'dmlScoped',
  'dmlUnscoped',
  'destructiveDdl',
  'dynamicSql',
  'otherWrite',
  'unparsed'
] as const

export type GuardableSafetyCategory = typeof guardableSafetyCategories[number]

export type SafetyPolicy = Readonly<Record<GuardableSafetyCategory, boolean>>

export interface ClassifiedStatement {
  readonly category: SafetyCategory
  readonly kind: string
  readonly startLine: number
  readonly startColumn: number
  readonly endLine: number
  readonly endColumn: number
  readonly batchNumber: number
  readonly tempOnly: boolean
  readonly readOnlyAllowed: boolean
  readonly summary: string
  readonly targetName?: string
  readonly readOnlyReason?: string
}

export interface ClassifySafetyParams {
  readonly sql: string
  readonly dialect?: 'sqlserver' | 'bigquery'
  readonly connectionId?: string
  readonly startLine?: number
  readonly allowDeclareInReadOnly?: boolean
  readonly ctePreviewRows?: number
}

export interface ClassifySafetyResult {
  readonly dialect: 'sqlserver' | 'bigquery'
  readonly statements: readonly ClassifiedStatement[]
  readonly hasSyntaxErrors: boolean
  readonly readOnlySafe: boolean
  readonly verifiedCteRead?: true
}

/** A positioned action must agree with the independently classified executable slice.
 * A safety annotation such as DELETE (no WHERE) still identifies that same statement. */
export function matchesRunClassification(result: ClassifySafetyResult, dialect: ClassifySafetyResult['dialect'],
  kind: import('../query-hints/ipc').QueryRunAnchor['kind'], line: number): boolean {
  if (result.hasSyntaxErrors || result.dialect !== dialect || result.statements.length !== 1) return false
  const [statement] = result.statements
  if (statement.batchNumber !== 1 || statement.startLine !== line || statement.startColumn !== 1) return false
  const verb = statement.kind.replace(/^WITH \.\.\. /, '').replace(/ \([^()]+\)$/, '')
  // The GoogleSQL parser groups pipe queries with SELECT, while the classifier keeps the leading FROM.
  const pipeQuery = dialect === 'bigquery' && kind === 'select' && statement.kind === 'FROM'
  if (!pipeQuery && verb !== kind.toUpperCase()) return false
  return kind === 'select'
    ? result.readOnlySafe && statement.readOnlyAllowed && statement.category === 'readOnly'
    : !result.readOnlySafe && !statement.readOnlyAllowed &&
      (statement.category === 'dmlScoped' || statement.category === 'dmlUnscoped')
}

export const maxSafetyScriptCharacters = 1_000_000

const emptyPolicy: SafetyPolicy = {
  dmlScoped: false,
  dmlUnscoped: false,
  destructiveDdl: false,
  dynamicSql: false,
  otherWrite: false,
  unparsed: false
}

const destructiveOnlyPolicy: SafetyPolicy = {
  ...emptyPolicy,
  destructiveDdl: true
}

const destructiveAndUnparsedPolicy: SafetyPolicy = {
  ...emptyPolicy,
  destructiveDdl: true,
  unparsed: true
}

const productionPresetPolicy: SafetyPolicy = {
  dmlScoped: false,
  dmlUnscoped: true,
  destructiveDdl: true,
  dynamicSql: true,
  otherWrite: false,
  unparsed: true
}

const allWritesPolicy: SafetyPolicy = {
  dmlScoped: true,
  dmlUnscoped: true,
  destructiveDdl: true,
  dynamicSql: true,
  otherWrite: true,
  unparsed: true
}

export function normalizeEnvironmentKey(environment: string | undefined): string {
  const cleaned = environmentTag(environment)?.text
  if (!cleaned) return ''
  const lower = cleaned.toLowerCase()
  if (lower === 'prod' || lower === 'production') return 'production'
  if (lower === 'stage' || lower === 'staging') return 'staging'
  if (lower === 'test' || lower === 'testing') return 'test'
  if (lower === 'dev' || lower === 'development') return 'development'
  return lower
}

export function isProductionEnvironment(environment: string | undefined): boolean {
  return normalizeEnvironmentKey(environment) === 'production'
}

export function defaultEnvironmentSafetyPolicy(environment: string | undefined): SafetyPolicy {
  const key = normalizeEnvironmentKey(environment)
  if (key === 'production') return productionPresetPolicy
  if (key === 'staging') return destructiveOnlyPolicy
  return emptyPolicy
}

function policyForPreset(preset: string): SafetyPolicy {
  switch (preset) {
    case 'allWrites': return allWritesPolicy
    case 'productionLike':
    case 'preset': return productionPresetPolicy
    case 'destructiveOnly': return destructiveAndUnparsedPolicy
    case 'off':
    default:
      return emptyPolicy
  }
}

const categoriesByName = new Map(guardableSafetyCategories.map(category => [category.toLowerCase(), category]))

function customPolicy(tag: string, value: string): SafetyPolicy | string {
  switch (value.toLowerCase()) {
    case 'off':
    case 'none': return emptyPolicy
    case 'all':
    case 'allwrites': return allWritesPolicy
    case 'preset':
    case 'default': return defaultEnvironmentSafetyPolicy(tag)
    case 'productionlike': return productionPresetPolicy
    case 'destructiveonly': return destructiveAndUnparsedPolicy
  }
  const policy = { ...emptyPolicy }
  for (const part of value.split(',')) {
    const token = part.trim()
    if (!token) return `Enter a category for ${tag}.`
    const category = categoriesByName.get(token.toLowerCase())
    if (!category) return `Unknown category “${token.slice(0, 40)}” for ${tag}.`
    policy[category] = true
  }
  return policy
}

/** Use the same grammar for Options, saved preferences and execution. One bad token invalidates its whole tag. */
export function inspectCustomEnvironmentRules(raw: string | undefined) {
  const policies = new Map<string, SafetyPolicy>()
  const entries = new Map<string, string>()
  const invalid = new Set<string>()
  let problem: string | undefined
  for (const [index, part] of (raw ?? '').split(/[;\n]/).entries()) {
    const entry = part.trim()
    if (!entry) continue
    const eq = entry.indexOf('=')
    const tag = environmentSchema.safeParse(eq < 0 ? entry : entry.slice(0, eq))
    if (!tag.success) {
      problem ??= `Rule ${index + 1} needs a valid environment tag.`
      continue
    }
    const key = normalizeEnvironmentKey(tag.data)
    if (invalid.has(key)) continue
    const previous = entries.get(key)
    if (previous) {
      const firstTag = previous.slice(0, previous.indexOf('=')).trim()
      problem ??= `Rule ${index + 1} repeats ${firstTag}. Use one rule per environment tag.`
      invalid.add(key)
      policies.delete(key)
      entries.delete(key)
      continue
    }
    const policy = eq < 0 ? `Use ${tag.data}= followed by a preset or categories.` : customPolicy(tag.data, entry.slice(eq + 1).trim())
    if (typeof policy === 'string') {
      problem ??= `Rule ${index + 1}. ${policy}`
      invalid.add(key)
      continue
    }
    policies.set(key, policy)
    entries.set(key, entry)
  }
  return { policies, entries, problem }
}

export function parseCustomEnvironmentRules(raw: string | undefined): Map<string, SafetyPolicy> {
  return inspectCustomEnvironmentRules(raw).policies
}

export interface SafetyPolicySettings {
  readonly 'queryExecution.safety.enabled': boolean
  readonly 'queryExecution.safety.productionPrompt': string
  readonly 'queryExecution.safety.stagingPrompt': string
  readonly 'queryExecution.safety.nonProdPrompt': string
  readonly 'queryExecution.safety.customEnvironmentRules': string
  readonly 'queryExecution.safety.exemptTempObjects': boolean
  readonly 'queryExecution.safety.confirmDatabaseNameOnProd': boolean
  readonly 'queryExecution.safety.allowDeclareInReadOnly': boolean
}

export function resolveSafetyPolicy(environment: string | undefined, settings: SafetyPolicySettings): SafetyPolicy {
  if (!settings['queryExecution.safety.enabled']) return emptyPolicy
  const envKey = normalizeEnvironmentKey(environment)
  const custom = parseCustomEnvironmentRules(settings['queryExecution.safety.customEnvironmentRules'])
  const customRule = envKey ? custom.get(envKey) : undefined
  if (customRule) return customRule

  if (envKey === 'production') {
    return policyForPreset(settings['queryExecution.safety.productionPrompt'])
  }
  if (envKey === 'staging') {
    const preset = settings['queryExecution.safety.stagingPrompt']
    if (preset === 'preset') return destructiveOnlyPolicy
    return policyForPreset(preset)
  }
  return policyForPreset(settings['queryExecution.safety.nonProdPrompt'])
}

export function filterFlaggedStatements(
  statements: readonly ClassifiedStatement[],
  policy: SafetyPolicy,
  exemptTempObjects = true
): ClassifiedStatement[] {
  return statements.filter(stmt => {
    if (stmt.category === 'readOnly') return false
    if (exemptTempObjects && stmt.tempOnly && (stmt.category === 'dmlUnscoped' || stmt.category === 'destructiveDdl' || stmt.category === 'dmlScoped' || stmt.category === 'otherWrite')) {
      return false
    }
    return policy[stmt.category] === true
  })
}

export function requiresTypedConfirmationTarget(
  flagged: readonly ClassifiedStatement[],
  environment: string | undefined,
  confirmDatabaseNameOnProd: boolean
): boolean {
  if (!confirmDatabaseNameOnProd || !isProductionEnvironment(environment)) return false
  return flagged.some(stmt =>
    !stmt.tempOnly && (stmt.kind === 'DROP DATABASE' || stmt.kind.startsWith('TRUNCATE'))
  )
}

export function safetyCategoryLabel(category: SafetyCategory): string {
  switch (category) {
    case 'readOnly': return 'Read-Only'
    case 'dmlScoped': return 'Scoped DML'
    case 'dmlUnscoped': return 'Unscoped DML'
    case 'destructiveDdl': return 'Destructive DDL'
    case 'dynamicSql': return 'Dynamic SQL'
    case 'otherWrite': return 'Write / Session Change'
    case 'unparsed': return 'Unparsed / Unverified'
  }
}
