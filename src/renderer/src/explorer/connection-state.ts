import type { BackendStatus } from '../../../shared/contracts'
import type { ConnectionFailureReason, ConnectionLifecycle } from '../../../shared/connection-targets'

const failures: Readonly<Record<ConnectionFailureReason, { label?: string; sentence: string; action?: string }>> = {
  'credentials-required': { label: 'Credentials required', sentence: 'Choose Reconnect to enter credentials for this connection.', action: 'Enter credentials' },
  'sign-in-required': { label: 'Sign-in required', sentence: 'Choose Reconnect to sign in. Automatic reconnect never opens a browser.', action: 'Sign in' },
  'secret-storage-unavailable': { label: 'Password storage unavailable', sentence: 'The saved password could not be unlocked. Choose Reconnect to enter credentials.', action: 'Enter credentials' },
  network: { label: 'Network unavailable', sentence: 'The server could not be reached. Check the server and network, then choose Reconnect.' },
  certificate: { label: 'Certificate rejected', sentence: 'The server certificate could not be verified. Choose Reconnect to review the connection settings.' },
  'database-unavailable': { label: 'Database unavailable', sentence: 'The requested database could not be opened. Choose Reconnect to review the connection settings.' },
  'identity-changed': { label: 'Account changed', sentence: 'The authenticated account did not match this connection. Choose Reconnect to review the account.' },
  cancelled: { sentence: 'This connection attempt was canceled. Choose Reconnect to try again.' },
  'backend-lost': { label: 'Backend stopped', sentence: 'The SQL backend stopped. Choose Reconnect to open a new session.' },
  unknown: { label: 'Connection failed', sentence: 'This connection could not be opened. Choose Reconnect to review its settings and try again.' }
}

/**
 * What to do about a lost connection before Reconnect can work, or undefined once the backend is ready. Only a backend that
 * will not come back by itself is for the user to restart: doing it earlier interrupts the restart under way.
 */
export function backendAdvice(status: BackendStatus, subject: 'It' | 'The SQL backend' = 'The SQL backend'): string | undefined {
  switch (status) {
    case 'ready': return undefined
    case 'starting': return `${subject} is starting. Reconnect once it is ready.`
    case 'restarting': return `${subject} is restarting. Reconnect once it is ready.`
    case 'unresponsive': return `${subject} is not responding. Reconnect once it is ready.`
    default: return 'Restart the SQL backend, then reconnect.'
  }
}

/** Text for the canonical target lifecycle. The tree holds no separate connection state. */
export function serverConnectionStatus(
  node: { readonly lost: boolean; readonly connectionLifecycle?: ConnectionLifecycle },
  options?: { readonly backend?: BackendStatus }
): { label: string; sentence: string; action: string; busy: boolean } | undefined {
  const state = node.connectionLifecycle
  if (state?.state === 'connecting') return { label: 'Connecting…', sentence: 'A connection attempt is in progress.', action: 'Reconnect', busy: true }
  if (state?.state === 'disconnecting') return { label: 'Disconnecting…', sentence: 'This connection is being disconnected.', action: 'Reconnect', busy: true }
  if (!node.lost) return undefined
  const reason = state?.state === 'lost' || state?.state === 'disconnected' ? state.reason : undefined
  const failure = reason ? failures[reason] : undefined
  const stopped = reason === 'backend-lost', advice = backendAdvice(options?.backend ?? 'ready', stopped ? 'It' : undefined)
  const sentence = advice
    ? stopped ? `The SQL backend stopped. ${advice}` : advice
    : failure?.sentence ?? 'This server is disconnected. Reconnect to browse fresh metadata, or remove it from Object Explorer.'
  return { label: `Disconnected${failure?.label ? ' · ' + failure.label : ''}`, sentence, action: failure?.action ?? 'Reconnect', busy: false }
}
