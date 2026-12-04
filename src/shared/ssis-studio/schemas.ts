import { z } from 'zod'
import {
  ssisDeploymentModels,
  ssisProtectionLevels,
  ssisSecretSlotKinds,
  ssisStudioLimits,
  ssisTargetVersions
} from './contracts.ts'

const opaqueId = z.uuid()
const projectNameRegex = /^[^\\/:*?"<>|\u0000-\u001f]+$/

const safeProjectName = z.string()
  .trim()
  .min(1)
  .max(128)
  .refine(name => projectNameRegex.test(name), 'Name contains invalid characters.')
  .refine(name => !name.endsWith('.') && !name.endsWith(' ') && name !== '.' && name !== '..', 'Name cannot end with a dot or space.')
  .refine(name => !/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(name), 'Name uses a reserved Windows device name.')
  .refine(name => name.toLowerCase() !== '.git', 'Name cannot be .git.')

export const ssisProjectIdSchema = z.object({ projectId: opaqueId, requestId: opaqueId.optional() }).strict()
export const ssisOptionalProjectIdSchema = z.object({ projectId: opaqueId.optional() }).strict()
export const ssisRecentIdSchema = z.object({ id: opaqueId, requestId: opaqueId.optional() }).strict()
export const ssisPinRecentSchema = z.object({ id: opaqueId, pinned: z.boolean() }).strict()
export const ssisVaultEntryIdSchema = z.object({ entryId: opaqueId }).strict()

export const ssisUnlockProjectSchema = z.object({
  projectId: opaqueId,
  password: z.string().min(1).max(ssisStudioLimits.maxPasswordChars),
  rememberInVault: z.boolean(),
  tryOtherLocked: z.boolean(),
  requestId: opaqueId.optional()
}).strict()

export const ssisCreateProjectSchema = z.object({
  mode: z.enum(['newSolution', 'addToSolution']),
  solutionName: safeProjectName.optional(),
  projectName: safeProjectName,
  locationId: opaqueId.optional(),
  deploymentModel: z.enum(ssisDeploymentModels),
  targetServerVersion: z.enum(ssisTargetVersions),
  protectionLevel: z.enum(ssisProtectionLevels),
  password: z.string().min(1).max(ssisStudioLimits.maxPasswordChars).optional(),
  rememberPassword: z.boolean().optional(),
  cleanGitMode: z.boolean(),
  requestId: opaqueId.optional()
}).strict()
  .refine(
    input => input.mode === 'addToSolution' || input.locationId !== undefined,
    'Choose a destination folder for the new solution.'
  )
  .refine(
    input => (input.protectionLevel !== 'EncryptSensitiveWithPassword' && input.protectionLevel !== 'EncryptAllWithPassword')
      || (input.password !== undefined && input.password.length > 0),
    'A password is required for password-protected projects.'
  )

export const ssisSetSecretSchema = z.object({
  projectId: opaqueId,
  slotKind: z.enum(ssisSecretSlotKinds),
  ownerId: z.string().min(1).max(ssisStudioLimits.maxSecretSlotKeyChars),
  secretName: z.string().min(1).max(ssisStudioLimits.maxSecretSlotKeyChars),
  value: z.string().max(ssisStudioLimits.maxSecretValueChars),
  requestId: opaqueId.optional()
}).strict()

export const ssisCancelSchema = z.object({
  requestIds: z.array(opaqueId).min(1).max(ssisStudioLimits.maxCancelIds)
    .refine(ids => new Set(ids).size === ids.length, 'Duplicate request id.')
}).strict()
