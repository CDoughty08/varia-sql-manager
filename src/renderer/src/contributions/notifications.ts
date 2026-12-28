import type { Disposable } from '../core/types'
import { mainDocument, windows } from '../core/windows'
import type { Workbench } from '../core/workbench'

const savedKey = (tabId: string) => `results.saved:${tabId}`
/** Only the same work on the same result replaces what its last failure said. */
const failedKey = (tabId: string, entry: string, work: string) => `results.failed:${tabId}:${entry}:${work}`

function focusLastToast(): void {
  const activeDoc = windows.activeDocument()
  const inActive = [...(activeDoc?.querySelectorAll<HTMLElement>('.toast-stack .toast') ?? [])].at(-1)
  if (inActive) { inActive.focus(); return }
  for (const target of windows.all()) {
    const doc = target === windows.main ? mainDocument() : target.document
    const found = [...(doc?.querySelectorAll<HTMLElement>('.toast-stack .toast') ?? [])].at(-1)
    if (found) { found.focus(); return }
  }
  if (typeof document !== 'undefined') {
    ;[...document.querySelectorAll<HTMLElement>('.toast-stack .toast')].at(-1)?.focus()
  }
}

/** Announce each save outcome once, in the originating Results view if visible, otherwise in a toast. A sort, filter or
 *  rebuild that failed is always a toast: it is an error, and its reason can be long. */
export function notificationsContribution({ commands, notifications, events, documents, output, results }: Pick<Workbench, 'commands' | 'notifications' | 'events' | 'documents' | 'output' | 'results'>): Disposable {
  const registrations = [
    commands.register('notifications.focus', {
      run: () => {
        if (notifications.getSnapshot().tucked) {
          notifications.setTucked(false)
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => focusLastToast())
          else queueMicrotask(() => focusLastToast())
        } else {
          focusLastToast()
        }
      }
    }),
    commands.register('notifications.clearAll', { run: () => notifications.clear() })
  ]
  const saved = events.subscribe(event => {
    if (event.type === 'documents.closed') notifications.dropActions(savedKey(event.tabId))
    if (event.type === 'results.failed') {
      const name = documents.get(event.tabId)?.name
      notifications.notify({
        severity: 'error', message: name && !output.onScreen(event.tabId, 'results') ? `${name}: ${event.text}` : event.text, whole: true, key: failedKey(event.tabId, event.entry, event.work),
        report: { ...event.code ? { code: event.code } : {}, ...name ? { context: name } : {} }
      })
      return
    }
    if (event.type !== 'results.saved') return
    const current = !!documents.get(event.tabId) && results.hasSaveSource(event)
    if (current && output.onScreen(event.tabId, 'results')) {
      results.notify(event.tabId, event.text)
      return
    }
    notifications.notify({
      severity: 'info', message: event.text, key: savedKey(event.tabId),
      actions: current && !event.cancelled ? [{ label: 'Show results', run: () => {
        void commands.execute('window.results', { tabId: event.tabId, savedResult: event, state: { activeWorkspace: 'sql' } }, 'toolbar')
      } }] : []
    })
  })
  return { dispose: () => { saved.dispose(); registrations.forEach(registration => registration.dispose()) } }
}
