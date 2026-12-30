import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ActionError } from '../src/shared/actions/schema'
import { DocumentFeedback, documentLossKey, documentToastKey, errorInDocument } from '../src/renderer/src/agent/document-feedback'
import DocumentState, { keptNotice, unreadNotice } from '../src/renderer/src/agent/DocumentState'
import { DocumentHeader } from '../src/renderer/src/kit/DocumentFrame'
import StatusPill from '../src/renderer/src/kit/StatusPill'
import { NotificationService } from '../src/renderer/src/core/notifications'
import { keptAgentText } from '../src/shared/agent/kept'
import { stylesheetRules } from './fixtures/css-rules'
import { manualTimers } from './fixtures/workbench'

const refused: ActionError = { code: 'SQL_ERROR', message: 'Refused.', retryable: true }
function setup() {
  const notifications = new NotificationService({ timers: manualTimers().timers })
  const feedback = new DocumentFeedback(notifications)
  return { feedback, toasts: () => notifications.getSnapshot().visible }
}

describe('what an Agent document says about its last action', () => {
  it('shows one toast per document, the newest in place of the one before', () => {
    const { feedback, toasts } = setup()
    feedback.say('a', 'Enabled Quarter end.')
    feedback.say('a', 'Disabled Quarter end.')
    feedback.say('b', 'Nightly: The job was saved.')
    expect(toasts().map(toast => toast.message)).toEqual(['Disabled Quarter end.', 'Nightly: The job was saved.'])
    // An outcome leaves by itself, so the next action does not take it away.
    feedback.clear('a')
    expect(toasts()).toHaveLength(2)
  })

  it('keeps an error until the document has none, naming the object, the field and what was being done', () => {
    const { feedback, toasts } = setup()
    const words = () => ({ name: 'ExportRunner', field: 'Name', context: 'Proxy ExportRunner on server-a' })
    feedback.follow('a', refused, words)
    feedback.follow('a', refused, words)
    expect(toasts()).toMatchObject([{ key: documentToastKey('a'), severity: 'error', message: 'ExportRunner: Not saved: Name. Refused.', report: { code: 'SQL_ERROR', context: 'Proxy ExportRunner on server-a' } }])
    feedback.follow('a', undefined, words)
    expect(toasts()).toEqual([])
    // The outcome that follows an error is not taken away with it.
    feedback.follow('a', refused, words)
    feedback.say('a', 'Saved.')
    feedback.follow('a', undefined, words)
    expect(toasts().map(toast => toast.message)).toEqual(['Saved.'])
  })

  it('says an error once: an outcome that takes its place is not replaced by the error the document still has', () => {
    const { feedback, toasts } = setup()
    feedback.follow('a', refused, () => ({}))
    feedback.say('a', 'Stop requested.', 'info')
    feedback.follow('a', refused, () => ({}))
    expect(toasts().map(toast => toast.message)).toEqual(['Stop requested.'])
    // The next failure is another error, said as any.
    feedback.follow('a', { ...refused }, () => ({}))
    expect(toasts().map(toast => toast.message)).toEqual(['Refused.'])
  })

  it('holds an error back while its refusal is looked into, and says the last one then', () => {
    const { feedback, toasts } = setup()
    feedback.hold('a')
    feedback.follow('a', refused, () => ({}))
    feedback.follow('a', undefined, () => ({}))
    feedback.follow('a', { ...refused, message: 'Changed since; your edits are kept.' }, () => ({}))
    expect(toasts()).toEqual([])
    feedback.release('a')
    expect(toasts().map(toast => toast.message)).toEqual(['Changed since; your edits are kept.'])
    // A document that closed or was reloaded meanwhile has nothing left to say.
    feedback.hold('b')
    feedback.follow('b', refused, () => ({}))
    feedback.clear('b')
    feedback.release('b')
    expect(toasts()).toHaveLength(1)
  })

  it('says dropped changes beside the outcome, where later outcomes and errors leave them until the document moves on', () => {
    const { feedback, toasts } = setup()
    feedback.sayLost('a', 'One draft was dropped.')
    feedback.say('a', 'Saved.')
    feedback.follow('a', refused, () => ({}))
    feedback.follow('a', undefined, () => ({}))
    expect(toasts()).toMatchObject([{ key: documentLossKey('a'), severity: 'warning', message: 'One draft was dropped.', autoHide: false }])
    feedback.clear('a')
    expect(toasts()).toEqual([])
  })

  it('leaves what the person has to check until the document moves on', () => {
    const { feedback, toasts } = setup()
    feedback.say('a', 'Check your value.', 'warning', true)
    expect(toasts()).toMatchObject([{ severity: 'warning', autoHide: false }])
    feedback.clear('a')
    expect(toasts()).toEqual([])
  })

  it('keeps an action that failed until one works, whatever else the document said meanwhile', () => {
    const { feedback, toasts } = setup()
    feedback.fail('a', 'Not found.')
    expect(toasts()).toMatchObject([{ severity: 'error', message: 'Not found.', autoHide: false }])
    feedback.worked('a')
    expect(toasts()).toEqual([])
    // What took its place is not the failure's to take away.
    feedback.fail('a', 'Not found.')
    feedback.say('a', 'Saved.')
    feedback.worked('a')
    expect(toasts().map(toast => toast.message)).toEqual(['Saved.'])
    feedback.fail('a', 'Not found.')
    feedback.follow('a', refused, () => ({}))
    feedback.worked('a')
    expect(toasts().map(toast => toast.message)).toEqual(['Refused.'])
    feedback.follow('a', undefined, () => ({}))
    feedback.fail('a', 'Not found.')
    feedback.clear('a')
    expect(toasts()).toEqual([])
  })

  it('draws an error in the document only while it has no content', () => {
    expect(errorInDocument({ error: refused })).toBe(refused)
    expect(errorInDocument({ error: refused, model: {} })).toBeUndefined()
  })

  it('says in the header what a document reopened with last session\'s changes waits for', () => {
    const state = { restored: true as const, server: 'server-a' }
    expect(keptNotice(state, 'proxy', false)).toBe(keptAgentText.restored('proxy', 'server-a'))
    expect(keptNotice(state, 'proxy', true)).toBe(keptAgentText.notReread('proxy'))
    expect(keptNotice({ server: 'server-a' }, 'proxy', true)).toBeUndefined()
    // An operator's notifications are several, as schedules are.
    expect(keptNotice(state, 'notifications', true)).toBe('Your unsaved changes are still on the notifications as they were last session. Connect again to read them now before saving.')
    expect(keptAgentText.conflicts('notifications')).toContain('as read now. They were also changed on the server')
    expect(keptAgentText.conflicts('alert')).toContain('as read now. It was also changed on the server')
    const html = renderToStaticMarkup(createElement(DocumentState, { kept: 'Connect to server-a.' }, createElement('i', null, 'Enabled')))
    expect(html).toContain('Kept from last session')
    expect(html).toContain('title="Connect to server-a."')
    expect(html).not.toContain('<i>')
  })

  it('says in the header that a save is not read back, but not while a read may still do it', () => {
    expect(unreadNotice({ unread: true, phase: 'ready' })).toBe(true)
    expect(unreadNotice({ unread: true, phase: 'loading' })).toBe(false)
    expect(unreadNotice({ unread: true, phase: 'ready', busy: 'saving' })).toBe(false)
    expect(unreadNotice({ phase: 'ready' })).toBe(false)
    const html = (unreadLabel?: string) => renderToStaticMarkup(createElement(DocumentState, { unread: true, ...unreadLabel ? { unreadLabel } : {} }, createElement('i', null, 'Enabled')))
    expect(html()).toContain('>Reload to edit</span>')
    expect(html('Refresh to see changes')).toContain('>Refresh to see changes</span>')
    expect(html()).not.toContain('<i>')
    // Every document with one of these headers passes it on.
    for (const name of ['JobDocument', 'SchedulesDocument', 'AlertDocument', 'OperatorDocument', 'OperatorsDocument', 'ProxyDocument', 'CredentialDocument']) expect(readFileSync(`src/renderer/src/agent/${name}.tsx`, 'utf8'), name).toContain('unread={unreadNotice(state)}')
  })

  it('gives a state pill in a document header its words as its tooltip, since a narrow header may cut them', () => {
    const header = (pill: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(DocumentHeader, { id: 'a', title: 'Nightly', state: createElement(DocumentState, {}, pill) }))
    for (const [tone, label] of [['neutral', 'Disabled'], ['neutral', 'Not saved yet'], ['success', 'Never fired'], ['critical', 'Deleted']] as const) {
      expect(header(createElement(StatusPill, { tone, label }))).toContain(`data-tone="${tone}" title="${label}"`)
    }
    expect(header(createElement(StatusPill, { tone: 'warning', label: 'Stale', title: 'Read 5 minutes ago' }))).toContain('title="Read 5 minutes ago"')
    expect(renderToStaticMarkup(createElement(StatusPill, { tone: 'neutral', label: 'Disabled' }))).not.toContain('title=')
  })

  it('shows progress beside the state, in a place the header always has', () => {
    const at = (progress?: string) => renderToStaticMarkup(createElement(DocumentState, { ...progress ? { progress } : {} }, createElement('i', null, 'Enabled')))
    expect(at()).toBe('<i>Enabled</i><span class="document-progress"></span><span class="visually-hidden" role="status"></span>')
    const busy = at('Saving the proxy…')
    expect(busy).toMatch(/^<i>Enabled<\/i><span class="document-progress"><span class="status-pill"/)
    expect(busy).toContain('role="status">Saving the proxy…</span>')
    // Its size is the room the header has left over, never what it says: an idle header gives no word up for it.
    const rules = stylesheetRules(), slots = rules.filter(rule => rule.selector === '.document-progress')
    expect(slots).toHaveLength(1)
    expect(slots[0]!.at).toEqual([])
    const valueOf = (property: string) => slots[0]!.declarations.find(item => item.property === property)?.value
    expect(valueOf('flex')).toBe('1 1 0')
    expect(valueOf('min-width')).toBe('0')
    expect(valueOf('container')).toBe('document-progress / inline-size')
    // Without room for the pill its spinner still shows, over the gap: out of flow, so it takes nothing either.
    const bare = rules.filter(rule => rule.at.join().startsWith('@container document-progress'))
    // At any other width the words are whole or have no width at all, whichever document's they are: never cut to a few letters.
    const words = rules.find(rule => rule.selector === '.document-progress > .status-pill > .status-pill-label')!
    expect(words.at).toEqual([])
    expect(words.declarations).toContainEqual({ property: 'flex', value: 'none' })
    expect(words.declarations.find(item => item.property === 'width')?.value).toMatch(/^calc-size\(max-content, clamp\(0px, \(100cqi - .* - size\) \* 9999, size\)\)$/)
    expect(rules.find(rule => rule.selector === '.document-progress > .status-pill')?.declarations).toContainEqual({ property: 'flex', value: 'none' })
    expect(bare.find(rule => rule.selector.endsWith('> .status-pill'))?.declarations).toContainEqual({ property: 'position', value: 'absolute' })
    expect(bare.find(rule => rule.selector.endsWith('.status-pill-label'))?.declarations).toEqual([{ property: 'display', value: 'none' }])
    expect(rules.filter(rule => rule.selector.includes('.document-crumbs ~ .document-progress')).flatMap(rule => rule.declarations))
      .toContainEqual({ property: 'margin-inline-end', value: 'calc(-1 * var(--document-path-gap, 0px))' })
    const shrink = (selector: string) => {
      const declared = stylesheetRules().filter(rule => rule.selector.split(',').some(part => part.trim() === selector)).flatMap(rule => rule.declarations)
      return Number(declared.find(item => item.property === 'flex-shrink')?.value ?? declared.find(item => item.property === 'flex')!.value.split(' ')[1])
    }
    const order = ['.document-crumbs', '.document-subtitle', '.document-heading > .status-pill', '.document-title'].map(shrink)
    // So far apart that the next one loses less than a layout unit (1/64 px, which already ends its text in an ellipsis) of some
    // hundred pixels, until the one before it has none left.
    for (let at = 1; at < order.length; at++) expect(order[at - 1]! / order[at]!).toBeGreaterThanOrEqual(1e5)
  })

  it('gives a chip in the header the height of a state pill, so a header without buttons keeps its height', () => {
    const height = (selector: string) => stylesheetRules().filter(rule => rule.selector === selector).flatMap(rule => rule.declarations).find(item => item.property === 'height')?.value
    expect(height('.document-heading > .state-chip-trigger.document-kept-chip')).toBe(height('.status-pill'))
  })

  it('puts no progress, outcome or error line above a document\'s content', () => {
    for (const name of ['LogFileViewer', 'JobDocument', 'SchedulesDocument', 'AlertDocument', 'OperatorDocument', 'OperatorsDocument', 'ProxyDocument', 'CredentialDocument', 'AgentOverview']) {
      const source = readFileSync(`src/renderer/src/agent/${name}.tsx`, 'utf8')
      expect(source, name).not.toMatch(/state\.notice|className="document-status" role="status"/)
      expect(source, name).not.toMatch(/\{state\.error && <InlineError/)
    }
  })
})
