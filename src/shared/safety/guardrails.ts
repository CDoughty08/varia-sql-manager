import { environmentTag } from '../environments'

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

/**
 * Parses `customEnvironmentRules` entries like `QA=destructiveDdl,dmlUnscoped; Production=allWrites; Sandbox=off`.
 */
export function parseCustomEnvironmentRules(raw: string | undefined): Map<string, SafetyPolicy> {
  const map = new Map<string, SafetyPolicy>()
  if (!raw?.trim()) return map
  for (const part of raw.split(/[;\n]+/)) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const envKey = normalizeEnvironmentKey(trimmed.slice(0, eq))
    if (!envKey) continue
    const rhs = trimmed.slice(eq + 1).trim()
    const lowerRhs = rhs.toLowerCase()
    if (lowerRhs === 'off' || lowerRhs === 'none') {
      map.set(envKey, emptyPolicy)
      continue
    }
    if (lowerRhs === 'all' || lowerRhs === 'allwrites') {
      map.set(envKey, allWritesPolicy)
      continue
    }
    if (lowerRhs === 'preset' || lowerRhs === 'default') {
      map.set(envKey, envKey === 'staging' ? destructiveOnlyPolicy : envKey === 'production' ? productionPresetPolicy : emptyPolicy)
      continue
    }
    const next: Record<GuardableSafetyCategory, boolean> = { ...emptyPolicy }
    for (const token of rhs.split(',')) {
      const cat = token.trim() as GuardableSafetyCategory
      if ((guardableSafetyCategories as readonly string[]).includes(cat)) {
        next[cat] = true
      }
    }
    map.set(envKey, next)
  }
  return map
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
