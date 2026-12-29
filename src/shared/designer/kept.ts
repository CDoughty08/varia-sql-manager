import { z } from 'zod'
import { designerLimits } from './catalog.ts'
import type { TableDesignerModel } from './schema.ts'

/**
 * Hot exit and AutoRecover for Table Designer drafts (docs/table-designer.md, docs/hot-exit.md): a dirty new-table
 * designer keeps its draft as bounded JSON (server, database, schema, table name, columns, primary key, UI toggles and
 * cached database model), never secrets, in the same session and AutoRecover records as a query's text.
 */
export const keptDesignerLimits = {
  /** One designer's state as JSON text: generous headroom above designerLimits.designChars (400,000). */
  stateChars: 1_048_576,
  /** Per-field draft bounds sit above SQL Server's save limits so WIP edits with inline validation errors still persist; designProblems gates Save. */
  serverChars: 512,
  databaseChars: 256,
  schemaChars: 512,
  nameChars: 512,
  typeTextChars: 512,
  identityChars: 128,
  filegroupChars: 256
} as const

export interface KeptDesignerRow {
  readonly name: string
  readonly typeText: string
  readonly allowNulls: boolean
  readonly identity?: { readonly seed: string; readonly increment: string }
}

export interface KeptDesignerState {
  readonly version: 1
  readonly kind: 'tableDesigner'
  readonly server: string
  readonly database: string
  readonly schema: string
  readonly folderSchema?: string
  readonly name: string
  readonly nameChosen: boolean
  readonly rows: readonly KeptDesignerRow[]
  /** Zero-based indices into `rows`, in primary-key order. */
  readonly primaryKey: readonly number[]
  readonly propertiesVisible?: boolean
  readonly identityExpanded?: boolean
  readonly order?: 'categorized' | 'alphabetical'
  readonly model?: TableDesignerModel
}

const rowSchema = z.object({
  name: z.string().max(keptDesignerLimits.nameChars),
  typeText: z.string().max(keptDesignerLimits.typeTextChars),
  allowNulls: z.boolean(),
  identity: z.object({
    seed: z.string().max(keptDesignerLimits.identityChars),
    increment: z.string().max(keptDesignerLimits.identityChars)
  }).strict().optional()
}).strict()

const modelSchema = z.object({
  database: z.string().max(keptDesignerLimits.databaseChars),
  band: z.number().int().min(0).max(1000),
  schemas: z.array(z.string().max(keptDesignerLimits.schemaChars)).max(designerLimits.schemas),
  schemasTruncated: z.boolean(),
  defaultSchema: z.string().max(keptDesignerLimits.schemaChars),
  defaultFilegroup: z.string().max(keptDesignerLimits.filegroupChars),
  canCreate: z.boolean().optional()
}).strict()

const keptDesignerStateSchema = z.object({
  version: z.literal(1),
  kind: z.literal('tableDesigner'),
  server: z.string().min(1).max(keptDesignerLimits.serverChars),
  database: z.string().min(1).max(keptDesignerLimits.databaseChars),
  schema: z.string().max(keptDesignerLimits.schemaChars),
  folderSchema: z.string().max(keptDesignerLimits.schemaChars).optional(),
  name: z.string().max(keptDesignerLimits.nameChars),
  nameChosen: z.boolean(),
  rows: z.array(rowSchema).max(designerLimits.columns),
  primaryKey: z.array(z.number().int().min(0).max(designerLimits.columns - 1)).max(designerLimits.columns),
  propertiesVisible: z.boolean().optional(),
  identityExpanded: z.boolean().optional(),
  order: z.enum(['categorized', 'alphabetical']).optional(),
  model: modelSchema.optional()
}).strict().refine(
  value => new Set(value.primaryKey).size === value.primaryKey.length && value.primaryKey.every(index => index < value.rows.length),
  'Primary key indices must be unique and refer to existing rows.'
)

/** Encodes a designer draft for session/AutoRecover storage, or undefined if it exceeds `stateChars`. */
export function encodeKeptDesignerState(state: KeptDesignerState): string | undefined {
  const parsed = keptDesignerStateSchema.safeParse(state)
  if (!parsed.success) return undefined
  const text = JSON.stringify(parsed.data)
  return text.length <= keptDesignerLimits.stateChars ? text : undefined
}

/** Decodes and strictly validates a kept designer draft; undefined if corrupt, oversized or incompatible. */
export function decodeKeptDesignerState(text: string): KeptDesignerState | undefined {
  if (text.length > keptDesignerLimits.stateChars) return undefined
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined }
  const parsed = keptDesignerStateSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/** User-facing messages shown by restored Table Designer tabs and session/AutoRecover errors. */
export const keptDesignerText = {
  restored: (server: string) => `Your unsaved table design was kept from the last session. Connect to ${server} to save it.`,
  restoredAttach: (server: string, count: number) => count === 1
    ? `Your unsaved table design was kept from the last session. ${server} is connected, but its login or settings were not matched automatically. Use this connection to save it, or connect another account.`
    : `Your unsaved table design was kept from the last session. Choose a live connection to ${server} to save it, or connect another account.`,
  notReread: 'Connected to the server, but database metadata could not be read again yet. Reconnect or try again before saving.',
  reconnected: (label: string) => `Connected to the server. Your unsaved design of ${label} is ready to save.`,
  notReopened: (name: string) => `${name} could not be reopened: this window cannot open table designers.`,
  unreadable: (name: string) => `${name} could not be reopened: what was kept of it is not a table design this version can read.`
} as const
