import { z } from 'zod'
import { ssisConnectionLimits, ssisConnectionScopes } from './connections.ts'
import { ssisStudioLimits } from './contracts.ts'
import { ssisFileSha256Schema } from './package-files.ts'

const opaqueId = z.uuid()
const safeNameRegex = /^[^\\/:*?"<>|\u0000-\u001f]+$/

const safeConnectionName = z.string()
  .trim()
  .refine(name => name.length >= 1 && name.length <= 128, 'Connection manager name must be 1 to 128 characters.')
  .refine(name => safeNameRegex.test(name), 'Connection manager name contains invalid characters.')
  .refine(name => !name.endsWith('.') && !name.endsWith(' ') && name !== '.' && name !== '..', 'Connection manager name cannot end with a dot or space.')
  .refine(name => !/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(name), 'Connection manager name uses a reserved Windows device name.')
  .refine(name => name.toLowerCase() !== '.git', 'Connection manager name cannot be .git.')

const propertyExpressionSchema = z.object({
  name: z.string().trim().min(1).max(ssisConnectionLimits.maxExpressionNameChars),
  expression: z.string().max(ssisConnectionLimits.maxExpressionChars)
}).strict()

export const ssisListConnectionsSchema = z.object({
  projectId: opaqueId,
  requestId: opaqueId.optional()
}).strict()

export const ssisSaveConnectionSchema = z.object({
  projectId: opaqueId,
  scope: z.enum(ssisConnectionScopes),
  packageId: opaqueId.optional(),
  originalId: z.string().min(1).max(512).optional(),
  name: safeConnectionName,
  creationName: z.string().trim().min(1).max(ssisConnectionLimits.maxCreationNameChars),
  description: z.string().max(ssisConnectionLimits.maxDescriptionChars).optional(),
  delayValidation: z.boolean(),
  retainSameConnection: z.boolean(),
  connectionString: z.string().max(ssisConnectionLimits.maxConnectionStringChars),
  httpServerUserName: z.string().max(512).optional(),
  clearPassword: z.boolean().optional(),
  secretSlotOwnerId: z.string().min(1).max(ssisStudioLimits.maxSecretSlotKeyChars).optional(),
  propertyExpressions: z.array(propertyExpressionSchema).max(ssisConnectionLimits.maxExpressionsPerConnection),
  baseSha256: ssisFileSha256Schema.optional(),
  requestId: opaqueId.optional()
}).strict()
  .refine(input => input.scope !== 'package' || input.packageId !== undefined, 'A target package is required for package-scoped connection managers.')

export const ssisDeleteConnectionSchema = z.object({
  projectId: opaqueId,
  scope: z.enum(ssisConnectionScopes),
  packageId: opaqueId.optional(),
  connectionManagerId: z.string().min(1).max(512),
  requestId: opaqueId.optional()
}).strict()
  .refine(input => input.scope !== 'package' || input.packageId !== undefined, 'Package id is required for package-scoped connection managers.')

export const ssisMoveConnectionScopeSchema = z.object({
  projectId: opaqueId,
  sourceScope: z.enum(ssisConnectionScopes),
  packageId: opaqueId.optional(),
  targetScope: z.enum(ssisConnectionScopes),
  targetPackageId: opaqueId.optional(),
  connectionManagerId: z.string().min(1).max(512),
  requestId: opaqueId.optional()
}).strict()
  .refine(input => input.sourceScope !== input.targetScope, 'Target scope must differ from source scope.')
  .refine(input => input.sourceScope !== 'package' || input.packageId !== undefined, 'Source package id is required.')
  .refine(input => input.targetScope !== 'package' || input.targetPackageId !== undefined, 'Target package id is required.')

const testDraftSchema = z.object({
  creationName: z.string().trim().min(1).max(ssisConnectionLimits.maxCreationNameChars),
  connectionString: z.string().max(ssisConnectionLimits.maxConnectionStringChars),
  secretSlotOwnerId: z.string().min(1).max(ssisStudioLimits.maxSecretSlotKeyChars).optional(),
  clearPassword: z.boolean().optional()
}).strict()

export const ssisTestConnectionSchema = z.object({
  projectId: opaqueId,
  scope: z.enum(ssisConnectionScopes),
  packageId: opaqueId.optional(),
  connectionManagerId: z.string().min(1).max(512).optional(),
  draft: testDraftSchema.optional(),
  connectionId: opaqueId.optional(),
  timeoutSeconds: z.number().int().min(ssisConnectionLimits.minTimeoutSeconds).max(ssisConnectionLimits.maxTimeoutSeconds).optional(),
  requestId: opaqueId.optional()
}).strict()
  .refine(
    input => input.connectionManagerId !== undefined || input.draft !== undefined || input.connectionId !== undefined,
    'Specify a connection manager, draft settings, or SQL connection id to test.'
  )

export const ssisOpenInSqlWorkbenchSchema = z.object({
  projectId: opaqueId,
  scope: z.enum(ssisConnectionScopes),
  packageId: opaqueId.optional(),
  connectionManagerId: z.string().min(1).max(512),
  initialSql: z.string().max(1_000_000).optional(),
  requestId: opaqueId.optional()
}).strict()
  .refine(input => input.scope !== 'package' || input.packageId !== undefined, 'Package id is required for package-scoped connection managers.')
