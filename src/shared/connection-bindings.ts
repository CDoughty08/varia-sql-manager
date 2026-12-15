import { z } from 'zod'
import { backendConnectionHandleSchema, connectionAuthenticationSchema, connectionTargetOptionsSchema } from './connection-targets'

export { backendConnectionBindingChangeSchema, type BackendConnectionBindingChange } from './connection-binding-receipts.ts'

/** Main's revision is distinct from backend mutation ordering, so an unknown outcome can safely clear an obsolete ref.
 *  SQL Server's changes come from object actions; BigQuery's from a connect that named another default dataset. */
export const connectionBindingsChangedSchema = z.object({
  generation: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  warning: z.string().max(512).optional(),
  changes: z.array(z.object({
    targetId: z.uuid(), handle: backendConnectionHandleSchema, revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    // SQL Server's backend epoch is independent of the ordering of main's events.
    bindingRevision: z.int().positive().optional(),
    options: connectionTargetOptionsSchema, authentication: connectionAuthenticationSchema
  }).strict()).min(1).max(200)
}).strict().refine(value => value.changes.every(change => change.handle.generation === value.generation), 'Binding updates belong to one backend generation.')
export type ConnectionBindingsChanged = z.infer<typeof connectionBindingsChangedSchema>
