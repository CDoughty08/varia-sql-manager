import { z } from 'zod'
import { limits } from './ipc/wire/protocol'

/** Bounded SQL Server T-SQL syntax parse (`SET PARSEONLY ON`) on an isolated connection. Mirrored in ParseCapture. */
export const queryParseLimits = {
  maxScriptCharacters: 1_000_000,
  budgetMs: 30_000,
  deadlineMs: 35_000,
  // QueryMessages holds up to count + lateErrors entries plus 1 truncation note.
  maxMessages: limits.messages.count + limits.messages.lateErrors + 1,
  maxMessageCharacters: limits.messages.characters,
  maxTotalMessageCharacters: limits.messages.characters + limits.messages.lateErrors * limits.messages.errorCharacters + 256
} as const

export const tooLargeParseScript = 'The script is too large to parse (limit: 1,000,000 characters). Parse a smaller selection.'

export const queryParseRequestSchema = z.object({
  connectionId: z.uuid(),
  sessionId: z.uuid(),
  requestId: z.uuid(),
  database: z.string().min(1).max(128).refine(value => value.trim().length > 0),
  sql: z.string().min(1).max(queryParseLimits.maxScriptCharacters, tooLargeParseScript).refine(value => value.trim().length > 0),
  startLine: z.number().int().min(1).max(1_000_000).optional()
}).strict()

const parseMessageSchema = z.object({
  text: z.string().max(queryParseLimits.maxMessageCharacters),
  kind: z.enum(['info', 'server', 'print', 'error']),
  line: z.number().int().min(1).max(2 ** 31 - 1).optional()
}).strict()

export const queryParseResultSchema = z.object({
  status: z.enum(['completed', 'completedWithErrors', 'failed']),
  messages: z.array(parseMessageSchema).max(queryParseLimits.maxMessages),
  messagesTruncated: z.boolean(),
  completedBatches: z.number().int().min(0).max(1_000_000),
  totalBatches: z.number().int().min(0).max(1_000_000),
  elapsedMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  completedAt: z.string().min(1).max(64),
  database: z.string().min(1).max(128)
}).strict().refine(value => value.messages.reduce((sum, entry) => sum + entry.text.length, 0) <= queryParseLimits.maxTotalMessageCharacters)

export type QueryParseRequest = z.infer<typeof queryParseRequestSchema>
export type QueryParseResult = z.infer<typeof queryParseResultSchema>
