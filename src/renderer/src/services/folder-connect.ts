import { notificationLimits, type ToastInput } from '../core/notifications'

/** How one connection of a Connect Folder run ended. One the user canceled has no error and is not counted as connected. */
export interface FolderConnectOutcome {
  readonly name: string
  readonly connected: boolean
  readonly error?: string
}

/** The notice of one folder's Connect Folder: "Connecting…" and the outcome that replaces it. Two folders' runs keep their own. */
export const folderConnectKey = (folderId: string) => `explorer.folder.connect.${folderId}`

/** Why one did not connect that nobody canceled and that got no answer, as when the SQL backend restarts. */
export const folderConnectInterrupted = 'The connection was interrupted.'

/** What Connect Folder leaves to a sign-in, after the count. */
export const signInSuffix = (count: number) => count > 0 ? ` (${count} require interactive sign-in)` : ''

/**
 * One notice for a whole run: short when nothing failed, otherwise an error that stays, with every failed connection's name
 * and reason on a line of its own. Long reasons are cut so that all the names fit.
 */
export function folderConnectNotice(folder: string, outcomes: readonly FolderConnectOutcome[], signIns = 0): Pick<ToastInput, 'severity' | 'message' | 'whole' | 'report'> {
  const connected = outcomes.filter(outcome => outcome.connected).length, failed = outcomes.filter(outcome => outcome.error !== undefined)
  // What the run did, never "1 of 2": the folder's own count, beside its name in Object Explorer, has the connections that were open already.
  const left = outcomes.length - connected, count = (value: number) => `${value} connection${value === 1 ? '' : 's'}`
  const did = !connected ? `${count(left)} in ${folder} did not connect` : `Connected ${count(connected)} in ${folder}${left ? `, and ${left} did not connect` : ''}`
  const head = `${did}${signInSuffix(signIns)}.`
  if (!failed.length) return { severity: 'info', message: head }
  const room = Math.floor((notificationLimits.fullMessage - head.length) / failed.length) - 1
  const lines = failed.map(({ name, error }) => {
    const line = `${name}: ${error!.replace(/\s+/g, ' ').trim()}`
    return line.length > room ? line.slice(0, room - 1) + '…' : line
  })
  return { severity: 'error', message: [head, ...lines].join('\n'), whole: true, report: { context: 'Connect Folder' } }
}
