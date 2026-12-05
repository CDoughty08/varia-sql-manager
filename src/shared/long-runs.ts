// Long runs: actions that change a server for seconds or hours (Create Catalog, a restore, New Database) and that a window
// close, a reload, a Disconnect or Restart SQL Backend would stop part way. While one runs, the renderer's LongRunService
// refuses the close, Disconnect of its server and Restart with a message naming it, and main's reload prompt names it.
// Long runs never hold the document task (`documentBusy`): a window close would then wait for them silently. Main's drain
// of a stopping backend stays the last resort. Erasable TypeScript, so Node's type stripping can load it too.
import { z } from 'zod'
import { displayText } from './explorer/refs.ts'

// One kind per line, so later runs append cleanly.
export const longRunKinds = [
  'createCatalog',
  'newDatabase',
  'attach',
  'restore',
  'verify',
  'newLogin',
  'loginProperties',
  'backup',
  'shrink',
  'startAgent',
  'stopAgent',
  'restartAgent',
  'ssis.deploy',
  'ssis.envSync',
  'ssis.localRun'
] as const
export type LongRunKind = typeof longRunKinds[number]
export const longRunScopes = ['server', 'local'] as const
export type LongRunScope = typeof longRunScopes[number]
/** Whether a long run runs in the SQL backend (`server`, blocking Restart SQL Backend) or locally (`local`, e.g. Varia.SsisHost). */
export const longRunScopeOf = (kind: LongRunKind): LongRunScope => kind === 'ssis.localRun' ? 'local' : 'server'
/** How a message names the run, at the start of a sentence. */
export const longRunSubjects: { readonly [K in LongRunKind]: string } = {
  createCatalog: 'Create Catalog', newDatabase: 'New Database', attach: 'An attach', restore: 'A restore', verify: 'A backup verification', newLogin: 'New Login', loginProperties: 'Login Properties',
  backup: 'A backup', shrink: 'A shrink', startAgent: 'A start of SQL Server Agent', stopAgent: 'A stop of SQL Server Agent', restartAgent: 'A restart of SQL Server Agent',
  'ssis.deploy': 'An SSIS deployment', 'ssis.envSync': 'An SSIS environment sync', 'ssis.localRun': 'A local SSIS execution'
}
/** The renderer tells main about at most this many runs (more are counted, not named), with server names this long. */
export const longRunLimits = { runs: 16, server: 256 } as const
/** A run: its kind, target server/project label, and whether it executes in the SQL backend (`server`) or locally (`local`). */
export interface LongRun { readonly kind: LongRunKind; readonly server: string; readonly scope: LongRunScope }
/** What the renderer sends main (`varia:long-runs`) whenever its runs change: server-scoped runs prioritized in the slice, `total` counting every run, and `serverTotal` counting every SQL backend run. */
export interface LongRunState { readonly runs: readonly LongRun[]; readonly total: number; readonly serverTotal: number }
const longRunSchema = z.object({
  kind: z.enum(longRunKinds),
  server: z.string().min(1).max(longRunLimits.server),
  scope: z.enum(longRunScopes)
}).strict().refine(run => run.scope === longRunScopeOf(run.kind), 'run scope must match kind')
export const longRunStateSchema = z.object({
  runs: z.array(longRunSchema).max(longRunLimits.runs),
  total: z.number().int().min(0).max(1_000_000),
  serverTotal: z.number().int().min(0).max(1_000_000)
}).strict()
  .refine(state => state.total >= state.runs.length, 'total counts every run')
  .refine(state => state.serverTotal <= state.total, 'serverTotal cannot exceed total')
  .refine(state => state.serverTotal >= state.runs.filter(run => run.scope === 'server').length, 'serverTotal counts every server run')
  .refine(state => state.total - state.serverTotal >= state.runs.filter(run => run.scope === 'local').length, 'local count covers every local run')

const subject = (run: Pick<LongRun, 'kind' | 'server'>) => `${longRunSubjects[run.kind]} is running on ${displayText(run.server)}`
const stops = (state: LongRunState, doing: string) => {
  const first = state.runs[0]
  if (!first) return undefined
  return state.total === 1 ? `${subject(first)}: ${doing} stops it part way.` : `${subject(first)}, with ${state.total - 1} more ${state.total === 2 ? 'run' : 'runs'}: ${doing} stops them part way.`
}
const stopsServer = (state: LongRunState, doing: string) => {
  if (state.serverTotal <= 0) return undefined
  const first = state.runs.find(run => run.scope === 'server')
  if (!first) {
    return state.serverTotal === 1
      ? `1 server operation is running: ${doing} stops it part way.`
      : `${state.serverTotal} server operations are running: ${doing} stops them part way.`
  }
  return state.serverTotal === 1
    ? `${subject(first)}: ${doing} stops it part way.`
    : `${subject(first)}, with ${state.serverTotal - 1} more ${state.serverTotal === 2 ? 'run' : 'runs'}: ${doing} stops them part way.`
}
/** The refusals and the reload and restart prompts' line. Server names are shown through displayText. */
export const longRunMessages = {
  /** Closing the window. */
  close: (run: Pick<LongRun, 'kind' | 'server'>) => `${subject(run)}, and closing the window would stop it part way. Stop it, or wait for it to finish, then close the window.`,
  /** Disconnect of its server, and Restart SQL Backend. */
  stop: (run: Pick<LongRun, 'kind' | 'server'>) => `${subject(run)}. Stop it first.`,
  /** The first line of main's reload prompt's detail (covers both server and local runs). */
  reload: (state: LongRunState) => stops(state, 'reloading'),
  /** The first line of main's Restart SQL Backend prompt's detail (filters strictly to server-scoped runs). */
  restart: (state: LongRunState) => stopsServer(state, 'restarting the backend')
} as const
