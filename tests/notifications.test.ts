import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { autoHides, NotificationService, notificationLimits } from '../src/renderer/src/core/notifications'
import Toasts, { ToastAnnouncements } from '../src/renderer/src/kit/Toasts'
import { scriptLimits } from '../src/shared/scripting/catalog'
import { stylesheetRules } from './fixtures/css-rules'
import { connectFix } from '../src/renderer/src/connect-fix'
import { FailureDetails } from '../src/renderer/src/ConnectDialog'
import { advancedDefaults } from '../src/shared/connections'
import { computeContextKeys } from '../src/renderer/src/core/contextkeys'
import { ResultError } from '../src/renderer/src/results/ResultClient'
import { deferred } from './fixtures/documents'
import { descriptor, summaryOf } from './fixtures/results'
import { manualTimers, workbenchFixture } from './fixtures/workbench'

const service = () => {
  const timers = manualTimers()
  return { timers, notifications: new NotificationService({ timers: timers.timers }) }
}
const messages = (notifications: NotificationService) => notifications.getSnapshot().visible.map(toast => toast.message)

describe('notification service', () => {
  it('shows three toasts and queues the rest, dropping the oldest waiting one past twenty', () => {
    const { notifications } = service()
    for (let index = 1; index <= 3 + notificationLimits.queued + 2; index++) notifications.notify({ severity: 'error', message: `Toast ${index}.` })
    expect(messages(notifications)).toEqual(['Toast 1.', 'Toast 2.', 'Toast 3.'])
    expect(notifications.getSnapshot().queued).toBe(notificationLimits.queued)
    // Dismissing one on screen brings the oldest survivor forward: toasts 4 and 5 were dropped to make room.
    notifications.dismiss(notifications.getSnapshot().visible[0].id)
    expect(messages(notifications)).toEqual(['Toast 2.', 'Toast 3.', 'Toast 6.'])
    notifications.clear()
    expect(notifications.getSnapshot()).toMatchObject({ visible: [], queued: 0 })
  })
  it('lets information leave after 8 s, held while pointed at or focused, and keeps errors and toasts with actions', () => {
    const { notifications, timers } = service()
    const info = notifications.notify({ severity: 'info', message: 'Saved 5 rows to out.csv.' })
    notifications.notify({ severity: 'error', message: 'The export failed.' })
    notifications.notify({ severity: 'info', message: 'Saved 6 rows to b.csv.', actions: [{ label: 'Show results', run: () => {} }] })
    timers.advance(notificationLimits.autoHideMs - 1)
    notifications.hold(info, true)
    timers.advance(60_000)
    expect(messages(notifications)).toEqual(['Saved 5 rows to out.csv.', 'The export failed.', 'Saved 6 rows to b.csv.'])
    // Let go: the full time again, never the rest of the old one.
    notifications.hold(info, false)
    timers.advance(notificationLimits.autoHideMs - 1)
    expect(messages(notifications)).toHaveLength(3)
    timers.advance(1)
    expect(messages(notifications)).toEqual(['The export failed.', 'Saved 6 rows to b.csv.'])
    expect([autoHides({ severity: 'warning', message: '' }), autoHides({ severity: 'error', message: '' }), autoHides({ severity: 'info', message: '', actions: [{ label: 'x', run: () => {} }] })]).toEqual([true, false, false])
  })
  it('starts a queued toast\'s time only once it shows', () => {
    const { notifications, timers } = service()
    for (let index = 1; index <= 3; index++) notifications.notify({ severity: 'error', message: `Error ${index}.` })
    notifications.notify({ severity: 'info', message: 'Waiting.' })
    timers.advance(notificationLimits.autoHideMs * 2)
    notifications.dismiss(notifications.getSnapshot().visible[0].id)
    expect(messages(notifications)).toContain('Waiting.')
    timers.advance(notificationLimits.autoHideMs - 1)
    expect(messages(notifications)).toContain('Waiting.')
    timers.advance(1)
    expect(messages(notifications)).not.toContain('Waiting.')
  })
  it('replaces a toast with the same key, bounds the sentence and the actions, and announces errors at once', () => {
    const { notifications } = service()
    notifications.notify({ severity: 'info', message: 'Saved 1 row to a.csv.', key: 'save:t1' })
    notifications.notify({ severity: 'info', message: 'Saved 2 rows to a.csv.', key: 'save:t1' })
    expect(messages(notifications)).toEqual(['Saved 2 rows to a.csv.'])
    expect(notifications.getSnapshot().announcement).toMatchObject({ text: 'Saved 2 rows to a.csv.', assertive: false })
    const action = { label: 'A', run: () => {} }
    notifications.notify({ severity: 'error', message: 'x'.repeat(2000), actions: [action, action, action] })
    const long = notifications.getSnapshot().visible[1]
    expect([long.message.length, long.message.endsWith('…'), long.actions?.length]).toEqual([notificationLimits.message, true, notificationLimits.actions])
    expect(notifications.getSnapshot().announcement).toMatchObject({ toastId: long.id, assertive: true })
  })
  it('keeps a replaced toast\'s id, place and hold, and starts its time over', () => {
    const { notifications, timers } = service()
    const first = notifications.notify({ severity: 'info', message: 'Saved 1 row to a.csv.', key: 'save:t1' })
    const other = notifications.notify({ severity: 'info', message: 'Other.' })
    notifications.hold(first, true)
    // The same toast (so its element, focus and pointer stay), still held while the pointer or focus is on it.
    expect(notifications.notify({ severity: 'info', message: 'Saved 2 rows to a.csv.', key: 'save:t1' })).toBe(first)
    expect(notifications.getSnapshot().visible.map(toast => toast.id)).toEqual([first, other])
    timers.advance(notificationLimits.autoHideMs * 2)
    expect(messages(notifications)).toEqual(['Saved 2 rows to a.csv.'])
    notifications.hold(first, false)
    timers.advance(notificationLimits.autoHideMs - 1)
    notifications.notify({ severity: 'info', message: 'Saved 3 rows to a.csv.', key: 'save:t1' })
    timers.advance(notificationLimits.autoHideMs - 1)
    expect(messages(notifications)).toEqual(['Saved 3 rows to a.csv.'])
    timers.advance(1)
    expect(messages(notifications)).toEqual([])
  })
  it('announces a sentence that repeats the last one again, and stops announcing a toast once it goes', () => {
    const { notifications } = service()
    // The polite region's child: a node keyed by the announcement, or nothing.
    const region = () => {
      const tree = ToastAnnouncements({ announcement: notifications.getSnapshot().announcement })
      const [status] = (tree.props as { children: { props: { children: { key: string | null } | null } }[] }).children
      return status.props.children
    }
    const first = notifications.notify({ severity: 'info', message: 'Saved 5 rows to a.csv.', key: 'save:t1' })
    const before = region()
    notifications.notify({ severity: 'info', message: 'Saved 5 rows to a.csv.', key: 'save:t1' })
    // The same toast and sentence, but a new node in the region, which screen readers read as new.
    expect(notifications.getSnapshot().announcement).toMatchObject({ toastId: first, text: 'Saved 5 rows to a.csv.' })
    expect([typeof before?.key, region()?.key !== before?.key]).toEqual(['string', true])
    const other = notifications.notify({ severity: 'info', message: 'Other.' })
    notifications.dismiss(first)
    expect(notifications.getSnapshot().announcement?.toastId).toBe(other)
    notifications.dismiss(other)
    expect([notifications.getSnapshot().announcement, region()]).toEqual([undefined, null])
    notifications.notify({ severity: 'error', message: 'Failed.' })
    notifications.clear()
    expect(notifications.getSnapshot().announcement).toBeUndefined()
  })
  it('dismisses a toast before running its action, and survives an action that throws', () => {
    const { notifications } = service()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const id = notifications.notify({ severity: 'info', message: 'Saved.', actions: [{ label: 'Show results', run: () => { throw new Error('gone') } }] })
    notifications.run(id, notifications.getSnapshot().visible[0].actions![0])
    expect(messages(notifications)).toEqual([])
    expect(error).toHaveBeenCalledTimes(1)
    error.mockRestore()
    notifications.dispose()
    expect(notifications.notify({ severity: 'info', message: 'After.' })).toBe(0)
  })
  it('supports success severity, explicit autoHide, high-priority preemption with timer/hold cleanup, dismissByKey, and re-entrancy-safe onDismiss', () => {
    const { notifications, timers } = service()
    expect(autoHides({ severity: 'success', message: 'Saved.' })).toBe(true)
    expect(autoHides({ severity: 'warning', message: 'Pinned.', autoHide: false })).toBe(false)
    expect(autoHides({ severity: 'error', message: 'Auto.', autoHide: true })).toBe(true)

    const id1 = notifications.notify({ severity: 'info', message: 'Info 1.' })
    const id2 = notifications.notify({ severity: 'info', message: 'Info 2.' })
    const id3 = notifications.notify({ severity: 'info', message: 'Info 3.' })
    notifications.hold(id3, true)

    // High-priority toast preempts into visible slice and forgets demoted toast's timer & hold.
    const highId = notifications.notify({ severity: 'error', priority: 'high', autoHide: false, message: 'Critical.', key: 'global:file' })
    expect(notifications.getSnapshot().visible.map(t => t.id)).toEqual([highId, id1, id2])
    expect(notifications.getSnapshot().queued).toBe(1)

    // Advancing past autoHideMs dismisses info1 & info2, promoting info3 with a fresh full timer (hold was forgotten on demotion!).
    timers.advance(notificationLimits.autoHideMs)
    expect(notifications.getSnapshot().visible.map(t => t.id)).toEqual([highId, id3])
    timers.advance(notificationLimits.autoHideMs - 1)
    expect(notifications.getSnapshot().visible.map(t => t.id)).toEqual([highId, id3])
    timers.advance(1)
    expect(notifications.getSnapshot().visible.map(t => t.id)).toEqual([highId])

    // Replacing a keyed toast never fires onDismiss; dismissByKey({ silent: true }) skips onDismiss; normal dismiss fires it once even if re-entrant.
    let dismissed = 0
    notifications.notify({
      severity: 'warning',
      message: 'First',
      key: 'k:reentrant',
      autoHide: false,
      onDismiss: () => {
        dismissed++
        notifications.dismissByKey('k:reentrant', { silent: true })
      }
    })
    notifications.notify({
      severity: 'warning',
      message: 'Updated',
      key: 'k:reentrant',
      autoHide: false,
      onDismiss: () => {
        dismissed++
        notifications.dismissByKey('k:reentrant', { silent: true })
      }
    })
    expect(dismissed).toBe(0)
    notifications.dismissByKey('k:reentrant')
    expect(dismissed).toBe(1)

    let silentCalls = 0
    notifications.notify({ severity: 'success', message: 'Done.', key: 'k:silent', onDismiss: () => { silentCalls++ } })
    notifications.dismissByKey('k:silent', { silent: true })
    expect(silentCalls).toBe(0)
    // Unrelated announcement from earlier toast or cleared toast is handled cleanly.
    notifications.clear()
    expect(notifications.getSnapshot().visible).toEqual([])
  })
  it('tucks and untucks notifications cleanly, clearing timers/holds on tuck and auto-untucking on error/high/empty', () => {
    const { notifications, timers } = service()
    const infoId = notifications.notify({ severity: 'info', message: 'Background task finished.' })
    notifications.hold(infoId, true)
    notifications.setTucked(true)
    expect(notifications.getSnapshot().tucked).toBe(true)
    expect(notifications.getSnapshot().visible).toHaveLength(1)

    // While tucked, auto-hide timers are paused.
    timers.advance(notificationLimits.autoHideMs * 3)
    expect(notifications.getSnapshot().visible).toHaveLength(1)

    // Untucking restarts the full timer (previous hold was cleared on tuck).
    notifications.setTucked(false)
    expect(notifications.getSnapshot().tucked).toBe(false)
    timers.advance(notificationLimits.autoHideMs - 1)
    expect(notifications.getSnapshot().visible).toHaveLength(1)
    timers.advance(1)
    expect(notifications.getSnapshot().visible).toHaveLength(0)

    // Tucking again and receiving an error or high-priority toast automatically untucks.
    notifications.notify({ severity: 'info', message: 'Info.' })
    notifications.setTucked(true)
    expect(notifications.getSnapshot().tucked).toBe(true)
    notifications.notify({ severity: 'error', message: 'Boom.' })
    expect(notifications.getSnapshot().tucked).toBe(false)

    // Emptying the stack while tucked auto-resets tucked to false.
    notifications.setTucked(true)
    notifications.clear()
    expect(notifications.getSnapshot().tucked).toBe(false)
  })
  it('counts a repeated unkeyed notice up on one toast, keeping its id and place', () => {
    const { notifications } = service()
    const fail = () => notifications.notify({ severity: 'error', message: 'SQL formatting is unavailable.' })
    const first = fail()
    const other = notifications.notify({ severity: 'info', message: 'Other.' })
    notifications.hold(first, true)
    expect(fail()).toBe(first)
    expect(fail()).toBe(first)
    expect(notifications.getSnapshot().visible.map(toast => [toast.id, toast.count])).toEqual([[first, 3], [other, undefined]])
    // Each repeat is read again.
    expect(notifications.getSnapshot().announcement).toMatchObject({ toastId: first, text: 'SQL formatting is unavailable.', assertive: true })
  })
  it('never merges toasts with actions, whose callbacks may act on different things', () => {
    const { notifications } = service()
    const moved: string[] = []
    // run-tab-placement offers Move beside with the same sentence and label for each run it opens.
    const offer = (run: string) => notifications.notify({ severity: 'info', message: 'Show the run beside the source?', actions: [{ label: 'Move beside', run: () => moved.push(run) }] })
    const a = offer('run A')
    const b = offer('run B')
    expect(b).not.toBe(a)
    const shown = notifications.getSnapshot().visible
    expect(shown.map(toast => [toast.id, toast.count])).toEqual([[a, undefined], [b, undefined]])
    for (const toast of shown) notifications.run(toast.id, toast.actions![0])
    expect(moved).toEqual(['run A', 'run B'])
    expect(notifications.getSnapshot().visible).toEqual([])
    // Neither does a plain repeat fold into one with actions, or the other way round.
    notifications.notify({ severity: 'warning', message: 'Skipped.', actions: [{ label: 'Open Formatter Studio', run: () => {} }] })
    notifications.notify({ severity: 'warning', message: 'Skipped.' })
    notifications.notify({ severity: 'warning', message: 'Skipped.', actions: [{ label: 'Open Formatter Studio', run: () => {} }] })
    expect(notifications.getSnapshot().visible.map(toast => toast.count)).toEqual([undefined, undefined, undefined])
  })
  it('restarts a repeated auto-hiding notice\'s time, and starts a dismissed notice at one again', () => {
    const { notifications, timers } = service()
    // A repeat of an information toast that leaves by itself gets its full time again.
    const info = notifications.notify({ severity: 'info', message: 'Already formatted.' })
    timers.advance(notificationLimits.autoHideMs - 1)
    expect(notifications.notify({ severity: 'info', message: 'Already formatted.' })).toBe(info)
    timers.advance(notificationLimits.autoHideMs - 1)
    expect(messages(notifications)).toContain('Already formatted.')
    timers.advance(1)
    expect(messages(notifications)).not.toContain('Already formatted.')
    // Dismissing the counted toast removes it whole; the next one starts at one again.
    notifications.notify({ severity: 'warning', message: 'Repeat.' })
    const repeat = notifications.notify({ severity: 'warning', message: 'Repeat.' })
    notifications.dismiss(repeat)
    expect(notifications.notify({ severity: 'warning', message: 'Repeat.' })).not.toBe(repeat)
    expect(notifications.getSnapshot().visible.find(toast => toast.message === 'Repeat.')?.count).toBeUndefined()
  })
  it('keeps different notices, keyed ones and ones with their own lifecycle apart', () => {
    const { notifications } = service()
    const notice = { severity: 'warning', message: 'Could not format.' } as const
    notifications.notify(notice)
    notifications.notify({ ...notice, severity: 'error' })
    notifications.notify({ ...notice, message: 'Could not format the statement.' })
    notifications.notify({ ...notice, actions: [{ label: 'Open Formatter Studio', run: () => {} }] })
    notifications.notify({ ...notice, key: 'format:t1' })
    notifications.notify({ ...notice, whole: true })
    notifications.notify({ ...notice, onDismiss: () => {} })
    notifications.notify({ ...notice, priority: 'high' })
    notifications.notify({ ...notice, autoHide: false })
    // Another source's notice with the same sentence stays apart, so neither source's dismiss by id takes the other's.
    const grouped = notifications.notify({ ...notice, group: 'sql-formatting.failure' })
    notifications.notify({ severity: 'error', message: 'Failed.', report: { code: 'SQL_ERROR', details: { number: 1 } } })
    notifications.notify({ severity: 'error', message: 'Failed.', report: { code: 'SQL_ERROR', details: { number: 2 } } })
    const snapshot = notifications.getSnapshot()
    expect(snapshot.visible.length + snapshot.queued).toBe(12)
    expect(snapshot.visible.every(toast => toast.count === undefined)).toBe(true)
    // The same report counts up, and a queued repeat stays queued; so does a repeat in the same group.
    notifications.notify({ severity: 'error', message: 'Failed.', report: { code: 'SQL_ERROR', details: { number: 2 } } })
    expect(notifications.notify({ ...notice, group: 'sql-formatting.failure' })).toBe(grouped)
    expect(notifications.getSnapshot().queued).toBe(9)
    notifications.clear()
    expect(notifications.getSnapshot()).toMatchObject({ visible: [], queued: 0, tucked: false })
  })
  it('clears every toast, shown and waiting, calls each onDismiss once, and ends any hold or timer', () => {
    const { notifications, timers } = service()
    const dismissed: string[] = []
    const held = notifications.notify({ severity: 'info', message: 'Held.' })
    notifications.notify({ severity: 'error', message: 'Shown.', onDismiss: () => dismissed.push('shown') })
    for (let index = 0; index < 4; index++) notifications.notify({ severity: 'warning', message: `Waiting ${index}.`, onDismiss: () => dismissed.push(`waiting ${index}`) })
    notifications.notify({ severity: 'warning', message: 'Waiting 0.' })
    notifications.hold(held, true)
    // On screen: the held toast (its timer stopped), the error (no timer) and the first waiting warning, counting down.
    expect(messages(notifications)).toEqual(['Held.', 'Shown.', 'Waiting 0.'])
    expect(timers.pending.size).toBe(1)
    const holds = (notifications as unknown as { held: ReadonlySet<number> }).held
    expect([...holds]).toEqual([held])
    notifications.clear()
    expect(dismissed).toEqual(['shown', 'waiting 0', 'waiting 1', 'waiting 2', 'waiting 3'])
    expect(notifications.getSnapshot()).toMatchObject({ visible: [], queued: 0 })
    // No timer is left running and no hold is kept for a toast that is gone.
    expect(timers.pending.size).toBe(0)
    expect(holds.size).toBe(0)
    notifications.dismiss(held)
    expect(dismissed).toHaveLength(5)
  })
  it('invokes onDismiss when a queued toast is evicted past the queue cap', () => {
    const { notifications } = service()
    const evicted: string[] = []
    for (let i = 1; i <= notificationLimits.visible; i++) {
      notifications.notify({ severity: 'error', message: `Visible ${i}.` })
    }
    notifications.notify({ severity: 'info', message: 'Oldest queued.', onDismiss: () => evicted.push('oldest') })
    for (let i = 2; i <= notificationLimits.queued + 1; i++) {
      notifications.notify({ severity: 'info', message: `Queued ${i}.` })
    }
    expect(evicted).toEqual(['oldest'])
    expect(notifications.getSnapshot().queued).toBe(notificationLimits.queued)
  })
})

describe('toast stack', () => {
  const noop = { dismiss: () => {}, run: () => {}, hold: () => {}, clear: () => {} }
  it('draws each toast with its glyph, a word for its severity, its actions and a close button, and live regions', () => {
    const { notifications } = service()
    notifications.notify({ severity: 'info', message: 'Saved 400 rows to w1.csv.', actions: [{ label: 'Show results', run: () => {} }] })
    notifications.notify({ severity: 'error', message: 'The package failed.', report: { code: 'SQL_ERROR', details: { number: 50000 } } })
    // Each toast is described by its sentence, which Focus Notifications then reads along with the severity.
    const ids = (html: string) => [...html.matchAll(/ (?:id|aria-describedby)="([^"]+)"/g)].map(match => match[1])
    const described = renderToStaticMarkup(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications: noop }))
    const [first, firstMessage, second, secondMessage] = ids(described)
    expect([first === firstMessage, second === secondMessage, first !== second]).toEqual([true, true, true])
    const markup = described.replaceAll(first, 'm1').replaceAll(second, 'm2')
    expect(markup).toContain('<section class="toast-stack" aria-label="Notifications">')
    expect(markup).toContain('<div class="toast" data-severity="info" role="group" aria-label="Information" aria-describedby="m1" tabindex="-1"><span class="codicon codicon-info toast-icon" data-icon="info" aria-hidden="true"></span>'
      + '<div class="toast-body"><p id="m1" class="toast-message">Saved 400 rows to w1.csv.</p><div class="toast-actions"><button type="button">Show results</button></div></div>'
      + '<button type="button" class="icon-button toast-close" aria-label="Dismiss notification" title="Dismiss (Escape)"><span class="codicon codicon-close" data-icon="close" aria-hidden="true"></span></button></div>')
    // An error with a report offers Copy details, whose outcome is a status of its own.
    expect(markup).toContain('aria-label="Error" aria-describedby="m2" tabindex="-1"><span class="codicon codicon-error toast-icon" data-icon="error" aria-hidden="true"></span><div class="toast-body"><p id="m2" class="toast-message">The package failed.</p>'
      + '<div class="toast-actions"><button type="button">Copy details</button><span class="toast-status" role="status"></span></div>')
    expect(markup).toContain('<div class="visually-hidden" role="status"></div><div class="visually-hidden" role="alert"><span>The package failed.</span></div>')
  })
  it('counts the stack in a header with Clear all only once there is more than one toast, and shows a repeat\'s count', () => {
    const { notifications } = service()
    notifications.notify({ severity: 'warning', message: 'Formatting skipped 2 regions.' })
    const single = renderToStaticMarkup(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications: noop }))
    expect(single).not.toContain('toast-stack-header')
    expect(single).not.toContain('toast-count')
    notifications.notify({ severity: 'warning', message: 'Formatting skipped 2 regions.' })
    notifications.notify({ severity: 'warning', message: 'Formatting skipped 2 regions.' })
    const repeated = renderToStaticMarkup(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications: noop }))
    // Still one toast: no header, but its count, which its description reads after the sentence.
    expect(repeated).not.toContain('toast-stack-header')
    const [messageId, countId] = /aria-describedby="([^" ]+) ([^"]+)"/.exec(repeated)!.slice(1)
    expect(repeated).toContain(`<p id="${messageId}" class="toast-message">Formatting skipped 2 regions.</p>`)
    expect(repeated).toContain(`<span id="${countId}" class="toast-count" title="Shown 3 times"><span aria-hidden="true">3</span><span class="visually-hidden">Shown 3 times</span></span>`)
    for (let index = 0; index < 4; index++) notifications.notify({ severity: 'info', message: `I${index}.` })
    const stacked = renderToStaticMarkup(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications: noop }))
    expect(stacked).toContain('<section class="toast-stack" aria-label="Notifications"><div class="toast-stack-header"><span class="toast-stack-count">5 notifications</span>'
      + '<button type="button" class="toast-clear-all" aria-label="Clear all notifications" title="Clear All Notifications"><span class="codicon codicon-clear-all" data-icon="clear-all" aria-hidden="true"></span>Clear all</button></div>')
    expect(stacked).toContain('<p class="toast-more">2 more notifications</p>')
    // The count is read inside the Notifications region, not announced: the live regions already read each new toast,
    // and an auto-hide the user did not cause should not speak.
    expect(stacked.slice(stacked.indexOf('toast-stack-header'))).not.toContain('aria-live')
    // The header is no toast: the stack's groups are still only the toasts.
    expect([...stacked.matchAll(/role="group"/g)]).toHaveLength(notificationLimits.visible)
    notifications.setTucked(true)
    expect(renderToStaticMarkup(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications: noop }))).not.toContain('toast-stack-header')
  })
  it('keeps the end of a sentence too long to show in its tooltip and for Copy details', () => {
    const { notifications } = service()
    const long = (end: string) => `${'The step failed. '.repeat(50)}${end}`
    const message = long('Completed before the failure: Rename. The rest was rolled back.')
    notifications.notify({ severity: 'error', message, report: { code: 'SQL_ERROR' } })
    const [toast] = notifications.getSnapshot().visible
    expect(toast!.message).toHaveLength(notificationLimits.message)
    expect(toast!.full).toBe(message)
    // Two that differ only past the cut are two; what is kept has a bound too.
    notifications.notify({ severity: 'error', message: long('Nothing was changed.'), report: { code: 'SQL_ERROR' } })
    expect(notifications.getSnapshot().visible).toHaveLength(2)
    notifications.notify({ severity: 'error', message: 'x'.repeat(100_000) })
    expect(notifications.getSnapshot().visible.at(-1)!.full).toHaveLength(notificationLimits.fullMessage)
    expect(renderToStaticMarkup(createElement(Toasts, { snapshot: { visible: [toast!], queued: 0, tucked: false }, notifications: noop }))).toContain(`title="${message}"`)
  })
  it('shows a toast that must be read whole on its card, as long as a script\'s eight warnings', () => {
    const { notifications } = service()
    const message = `Scripted dbo.Orders with 8 warnings:\n${Array.from({ length: scriptLimits.warnings }, (_, index) => `${index}`.padEnd(scriptLimits.warningChars, 'w')).join('\n')}`
    notifications.notify({ severity: 'warning', message, whole: true, autoHide: false })
    const html = renderToStaticMarkup(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications: noop }))
    expect(html).toContain(`data-whole="">${message}</p>`)
    expect(html).not.toContain('title="Scripted')
    // What screen readers hear unasked keeps the short bound.
    expect(notifications.getSnapshot().announcement!.text).toHaveLength(notificationLimits.message)
    const css = stylesheetRules().find(rule => rule.selector === '.toast-message[data-whole]')!.declarations
    expect(css).toEqual(expect.arrayContaining([{ property: 'overflow-y', value: 'auto' }, { property: 'white-space', value: 'pre-line' }]))
  })
  it('counts a repeated error up with its Copy details button, and keeps errors with different details apart', () => {
    const { notifications } = service()
    const fail = (number: number) => notifications.notify({ severity: 'error', message: 'Invalid object name.', report: { code: 'SQL_ERROR', details: { number } } })
    const first = fail(208)
    expect(fail(208)).toBe(first)
    const markup = renderToStaticMarkup(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications: noop }))
    // Copy details is no action: the counted error keeps it and shows its count.
    expect(markup).toContain('<button type="button">Copy details</button>')
    expect(markup).toContain('<span aria-hidden="true">2</span>')
    // The same sentence with another error number is another notice.
    expect(fail(207)).not.toBe(first)
    expect(notifications.getSnapshot().visible.map(toast => toast.count)).toEqual([2, undefined])
  })
  it('counts the toasts waiting, and keeps the live regions, empty, when nothing shows', () => {
    const { notifications } = service()
    for (let index = 0; index < 5; index++) notifications.notify({ severity: 'warning', message: `W${index}.` })
    const markup = renderToStaticMarkup(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications: noop }))
    expect(markup).toContain('<p class="toast-more">2 more notifications</p>')
    expect(markup).toContain('<div class="visually-hidden" role="status"><span>W4.</span></div>')
    notifications.clear()
    expect(renderToStaticMarkup(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications: noop })))
      .toBe('<div class="toast-layer"><div class="visually-hidden" role="status"></div><div class="visually-hidden" role="alert"></div></div>')
  })
  it('renders success severity, data-toast-key, data-minimap-inset, and hides the stack while keeping live regions when tucked', () => {
    const { notifications } = service()
    notifications.notify({ severity: 'success', message: 'Metadata refreshed.', key: 'ssis:df-refresh:pkg-1' })
    const expanded = renderToStaticMarkup(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications: noop, minimapVisible: true }))
    expect(expanded).toContain('data-minimap-inset="true"')
    expect(expanded).toContain('data-severity="success"')
    expect(expanded).toContain('data-toast-key="ssis:df-refresh:pkg-1"')
    expect(expanded).toContain('aria-label="Success"')
    expect(expanded).toContain('codicon-pass')

    notifications.setTucked(true)
    const tucked = renderToStaticMarkup(createElement(Toasts, { snapshot: notifications.getSnapshot(), notifications: noop, minimapVisible: true }))
    expect(tucked).not.toContain('class="toast-stack"')
    expect(tucked).toContain('<div class="visually-hidden" role="status"><span>Metadata refreshed.</span></div>')
  })
})

describe('notifications in the workbench', () => {
  const fixtures: ReturnType<typeof workbenchFixture>[] = []
  afterEach(() => { fixtures.splice(0).forEach(fixture => fixture.dispose()) })
  function saveFixture() {
    const clock = manualTimers()
    const fixture = workbenchFixture({ timers: clock.timers, settings: { 'ssisStudio.enabled': true } })
    fixtures.push(fixture)
    const { documents, results, output, api } = fixture
    documents.newQuery()
    const tabId = documents.getSnapshot().activeId
    const unmount = output.mount(tabId, new EventTarget() as Document)
    results.begin(tabId, 'q1')
    results.finish(tabId, 'q1', { summary: summaryOf([descriptor(1)]) })
    output.show(tabId)
    const entry = results.getSnapshot()[tabId].sets[0].key
    const save = (key = entry, cancel = false) => {
      api.saveResults.mockResolvedValueOnce(cancel ? { ok: false, code: 'CANCELLED', error: 'Canceled.' } : {
        ok: true, value: { rows: 5, bytes: 50, truncatedCells: 0, partial: false, capped: 0, fileName: 'a.csv', format: 'csv' }
      })
      return results.saveAs(tabId, key, 'Query')
    }
    return { ...fixture, tabId, entry, save, clock, unmount }
  }
  const saved = 'Saved 5 rows to a.csv.', cancelled = 'Saving was canceled. The file was not written.'
  it('announces a visible save in its toolbar only and clears the notice, including for a cancelled save', async () => {
    const { results, notifications, tabId, entry, save, clock } = saveFixture()
    for (const cancel of [false, true]) {
      await save(entry, cancel)
      expect(notifications.getSnapshot().visible).toEqual([])
      expect(results.getSnapshot()[tabId].jobNotice).toBe(cancel ? cancelled : saved)
      clock.advance(300)
      expect(results.getSnapshot()[tabId].announcement).toBe(cancel ? cancelled : saved)
      clock.advance(8000)
      expect(results.getSnapshot()[tabId].jobNotice).toBe('')
    }
  })
  it('says a failed sort whole in an error that stays, not in the notice beside how the run went', async () => {
    const { results, resultClient, notifications, documents, tabId, entry, clock } = saveFixture()
    const reason = 'Resources exceeded during query execution. '.repeat(30).trim(), text = 'Could not sort the results: ' + reason
    const failOnce = async () => {
      vi.mocked(resultClient.handle(1)!.sort).mockRejectedValueOnce(new ResultError('BACKEND_ERROR', reason))
      results.sortBy(tabId, entry, 0, 'ascending')
      await vi.waitFor(() => expect(results.sortOf(tabId, entry)).toBeUndefined())
    }
    await failOnce()
    expect(results.getSnapshot()[tabId].jobNotice).toBe('')
    expect(notifications.getSnapshot().visible).toMatchObject([{ severity: 'error', full: text, whole: true, report: { code: 'BACKEND_ERROR' } }])
    clock.advance(60_000)
    expect(notifications.getSnapshot().visible).toHaveLength(1)
    // The same grid's next failure takes its place, and says which query while that query is not the one on screen.
    const name = documents.get(tabId)!.name
    documents.newQuery()
    await failOnce()
    expect(notifications.getSnapshot().visible).toMatchObject([{ full: `${name}: ${text}` }])
  })
  it('keeps a save notice in an inactive query whose Results are visible in another group', async () => {
    const { tabId, documents, editorGroups, save, output, notifications, results } = saveFixture()
    documents.newQuery()
    const other = documents.getSnapshot().activeId
    editorGroups.update({ activeGroup: 'right', groups: [
      { id: 'left', active: tabId, documents: [tabId] }, { id: 'right', active: other, documents: [other] }
    ] })
    await save()
    expect(output.onScreen(tabId, 'results')).toBe(true)
    expect(notifications.getSnapshot().visible).toEqual([])
    expect(results.getSnapshot()[tabId].jobNotice).toBe(saved)
    expect(documents.active?.id).toBe(other)
  })
  it('cancels a pending save announcement when the query runs again inside the debounce', async () => {
    const { results, tabId, save, clock } = saveFixture()
    await save()
    results.begin(tabId, 'q2')
    clock.advance(300)
    expect(results.getSnapshot()[tabId]).toMatchObject({ jobNotice: '', announcement: '', announced: 0 })
  })
  it('reveals the originating results from a background save only on request, even from SSIS Studio', async () => {
    const { documents, results, notifications, commands, host, workspace, output, tabId, save } = saveFixture()
    expect(commands.isEnabled('notifications.clearAll')).toBe(false)
    const writing = save()
    results.setView(tabId, 'messages')
    documents.newQuery()
    const second = documents.getSnapshot().activeId
    workspace.switchTo('ssis')
    await writing
    const [toast] = notifications.getSnapshot().visible
    expect(toast).toMatchObject({ severity: 'info', message: saved, actions: [{ label: 'Show results' }] })
    expect(documents.getSnapshot().activeId).toBe(second)
    expect(workspace.active).toBe('ssis')
    expect(host.reveal).not.toHaveBeenCalled()
    expect(commands.isEnabled('notifications.clearAll') && commands.isEnabled('notifications.focus')).toBe(true)
    notifications.run(toast.id, toast.actions![0])
    expect(output.onScreen(tabId, 'results')).toBe(true)
    expect(documents.getSnapshot().activeId).toBe(tabId)
    expect(workspace.active).toBe('sql')
    expect(results.getSnapshot()[tabId].view).toBe('results')
    expect(notifications.getSnapshot().visible).toEqual([])
  })
  it.each(['hidden', 'messages', 'minimized'])('toasts once for an active query with Results out of view (%s)', async state => {
    const { results, notifications, output, tabId, save, clock, unmount } = saveFixture()
    if (state === 'minimized') unmount()
    if (state === 'messages') output.show(tabId, 'messages')
    if (state === 'hidden') output.hide(tabId)
    await save()
    expect(notifications.getSnapshot().visible).toMatchObject([{ message: saved, actions: [{ label: 'Show results' }] }])
    clock.advance(300)
    expect(results.getSnapshot()[tabId].jobNotice).toBe('')
    expect(results.getSnapshot()[tabId].announcement).not.toContain(saved)
  })
  it.each([false, true])('reports a late save once after a rerun without touching the new run (cancelled %s)', async cancel => {
    const { results, entry, tabId, notifications, save, clock } = saveFixture()
    const writing = save(entry, cancel)
    results.begin(tabId, 'q2')
    results.finish(tabId, 'q2', { summary: summaryOf([descriptor(2)]) })
    results.notify(tabId, 'Current run.')
    await writing
    clock.advance(300)
    expect(results.getSnapshot()[tabId]).toMatchObject({ jobs: [], jobNotice: 'Current run.', announcement: 'Current run.' })
    expect(notifications.getSnapshot().visible).toMatchObject([{ message: cancel ? cancelled : saved, actions: [] }])
    expect(notifications.getSnapshot().announcement).toMatchObject({ id: 1, text: cancel ? cancelled : saved })
  })
  it('keeps a save off a rebuilt Pivot with the same entry key', async () => {
    const { tabId, results, notifications, save } = saveFixture()
    const key = results.addSet(tabId, descriptor(2, { kind: 'pivot' }), 'Pivot', ['1:1'])!
    const writing = save(key)
    expect(results.addSet(tabId, descriptor(3, { kind: 'pivot' }), 'Pivot', ['1:1'])).toBe(key)
    await writing
    expect(results.getSnapshot()[tabId].jobNotice).toBe('')
    expect(notifications.getSnapshot().visible).toMatchObject([{ message: saved, actions: [] }])
  })
  it.each(['rerun', 'close result', 'close results', 'backend loss'])('explains an expired Show results action after %s without changing the active query', async operation => {
    const { documents, results, resultClient, notifications, host, tabId, entry, save } = saveFixture()
    documents.newQuery()
    const second = documents.getSnapshot().activeId
    await save()
    const [toast] = notifications.getSnapshot().visible
    if (operation === 'rerun') results.begin(tabId, 'q2')
    if (operation === 'close result') results.removeEntry(tabId, entry)
    if (operation === 'close results') results.closeResults(tabId)
    if (operation === 'backend loss') resultClient.lose()
    notifications.run(toast.id, toast.actions![0])
    expect(messages(notifications)).toEqual(['The original result is no longer available.'])
    expect(documents.getSnapshot().activeId).toBe(second)
    expect(host.reveal).not.toHaveBeenCalled()
  })
  it('abandons a reveal when selecting the output starts another query', async () => {
    const { documents, results, events, notifications, host, tabId, save } = saveFixture()
    documents.newQuery()
    await save()
    const [toast] = notifications.getSnapshot().visible
    const listener = events.subscribe(event => { if (event.type === 'query.outputSelected') results.begin(tabId, 'q2') })
    notifications.run(toast.id, toast.actions![0])
    listener.dispose()
    expect(results.getSnapshot()[tabId]).toMatchObject({ queryId: 'q2', view: 'results', manualView: false })
    expect(host.reveal).not.toHaveBeenCalled()
  })
  it('takes Show results off an existing toast once its query closes, without replaying the notice', async () => {
    const { documents, notifications, tabId, save } = saveFixture()
    documents.newQuery()
    const second = documents.getSnapshot().activeId
    await save()
    const [toast] = notifications.getSnapshot().visible
    expect(toast.actions?.map(action => action.label)).toEqual(['Show results'])
    const announced = notifications.getSnapshot().announcement
    await documents.close(tabId)
    expect(notifications.getSnapshot().visible).toMatchObject([{ id: toast.id, message: saved, actions: [] }])
    expect(notifications.getSnapshot().announcement).toBe(announced)
    expect(autoHides(notifications.getSnapshot().visible[0])).toBe(true)
    expect(documents.getSnapshot().activeId).toBe(second)
  })
  it('reports a save for a closed query, with nothing to show, and Clear All empties the stack', async () => {
    const { documents, notifications, commands, tabId, entry, api, results } = saveFixture()
    expect(commands.isEnabled('notifications.clearAll')).toBe(false)
    const dialog = deferred<Awaited<ReturnType<typeof api.saveResults>>>()
    api.saveResults.mockReturnValueOnce(dialog.promise)
    const writing = results.saveAs(tabId, entry, 'Query')
    await documents.close(tabId)
    dialog.resolve({ ok: true, value: { rows: 5, bytes: 50, truncatedCells: 0, partial: false, capped: 0, fileName: 'a.csv', format: 'csv' } })
    await writing
    expect(commands.isEnabled('notifications.clearAll')).toBe(true)
    expect(notifications.getSnapshot().visible).toMatchObject([{ message: saved, actions: [] }])
    expect(await commands.execute('notifications.clearAll', undefined, 'palette')).toBe(true)
    expect(notifications.getSnapshot().visible).toEqual([])
  })
  it('sets hasNotifications only while a toast is there', () => {
    const fixture = workbenchFixture()
    fixtures.push(fixture)
    const keys = computeContextKeys({ platform: 'win32', documents: fixture.documents.getSnapshot(), queries: {}, connections: [], quickInputVisible: false, wordWrap: false, backendStatus: 'ready', notifications: true })
    expect(keys.hasNotifications).toBe(true)
    expect(fixture.context.getState().hasNotifications).toBe(false)
  })
})

describe('Connect fixes', () => {
  it('show Error details only with SQL Server\'s facts, never an empty expander for a BACKEND_ERROR', () => {
    expect(renderToStaticMarkup(createElement(FailureDetails, { details: { exception: 'System.DllNotFoundException (0x80131524)' } }))).toBe('')
    expect(renderToStaticMarkup(createElement(FailureDetails, { details: { number: 18456, server: '' } })).replace(/<summary.*?<\/summary>/, summary => summary.replace(/<[^>]+>/g, '')))
      .toBe('<details class="connect-error-details">Error details<dl><div><dt>Error number</dt><dd>18456</dd></div></dl></details>')
  })
  const certificate = { number: -2146893019, class: 20, reason: 'certificate' as const }
  it('offer to trust an untrusted certificate, explain Strict and a pinned certificate or name, and offer nothing else', () => {
    expect(connectFix({ encrypt: 'mandatory', trustServerCertificate: false }, certificate)).toBe('trust')
    expect(connectFix({ trustServerCertificate: false }, certificate)).toBe('trust')
    expect(connectFix({ encrypt: 'strict', trustServerCertificate: true }, certificate)).toBe('strict')
    // Already trusted (a certificate Varia cannot read, say): nothing more to offer.
    expect(connectFix({ encrypt: 'optional', trustServerCertificate: true }, certificate)).toBeUndefined()
    expect(connectFix({ encrypt: 'mandatory', trustServerCertificate: false }, { number: 18456, class: 14 })).toBeUndefined()
    // A pinned certificate or host name is a check the person set up: trusting would skip it, so the dialog only explains.
    expect(connectFix({ encrypt: 'mandatory', trustServerCertificate: false, hostNameInCertificate: 'sql01.contoso.com' }, certificate)).toBe('pinned')
    expect(connectFix({ encrypt: 'optional', trustServerCertificate: false, advanced: { ...advancedDefaults, serverCertificate: '/etc/ssl/sql01.cer' } }, certificate)).toBe('pinned')
    expect(connectFix({ encrypt: 'mandatory', trustServerCertificate: false, hostNameInCertificate: ' ', advanced: advancedDefaults }, certificate)).toBe('trust')
    expect(connectFix({ encrypt: 'strict', trustServerCertificate: false, hostNameInCertificate: 'sql01.contoso.com' }, certificate)).toBe('strict')
    expect(connectFix({ encrypt: 'mandatory', trustServerCertificate: false }, undefined)).toBeUndefined()
  })
})

describe('notification docs', () => {
  const read = (path: string) => readFileSync(join(__dirname, '..', path), 'utf8')
  it('name every condition for counting a repeat up that sameNotice checks', () => {
    // sameNotice compares group, severity, sentence, report, priority and autoHide, and refuses actions but not Copy details.
    const architecture = read('docs/architecture.md').replace(/\s+/g, ' ')
    const rule = /count an unkeyed repeat \(([^)]*\))/.exec(architecture)?.[1] ?? ''
    for (const term of ['`group`', 'severity', 'sentence', 'details', '`priority`', '`autoHide`', 'no actions', 'Copy details is not one', '`onDismiss`', '`onMount`']) expect(rule).toContain(term)
  })
  it('say a formatter failure goes only after a run over the whole script, not any run', () => {
    // releaseFailure runs after a whole-document run that completes; a Format Selection that completes leaves the failure.
    const services = read('docs/language-services.md').replace(/\s+/g, ' ')
    expect(services).toContain('that editor\'s next whole-document run that the formatter completes removes it')
    // A refused or failed run never takes the skipped-statement warning away (notifyFormat/notifyFailure leave it).
    expect(services).toContain('A run that is refused (a read-only editor) or fails (the formatter unavailable, a backend error, an aborted run) learned nothing about skipped statements and left the text as it was, so it leaves the editor\'s warnings and their Go to statement as they are.')
    // Anywhere in the changelog, release records included, so the check outlives the release that moves the entry.
    const changelog = read('CHANGELOG.md').replace(/\\/g, '')
    const failureLines = changelog.split('\n').filter(line => /formatter error/i.test(line))
    expect(failureLines.length).toBeGreaterThan(0)
    for (const line of failureLines) expect(line).not.toMatch(/completed a run(?! over the whole script)/)
    expect(changelog).toContain('A format refused on a read-only editor, or one that fails, leaves the warning as it is.')
  })
})
