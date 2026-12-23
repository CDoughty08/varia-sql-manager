import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { ActionError } from '../src/shared/actions/schema'
import { DocumentFeedback, documentToastKey, errorInDocument } from '../src/renderer/src/agent/document-feedback'
import { NotificationService } from '../src/renderer/src/core/notifications'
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

  it('leaves what the person has to check until the document moves on', () => {
    const { feedback, toasts } = setup()
    feedback.say('a', 'Check your value.', 'warning', true)
    expect(toasts()).toMatchObject([{ severity: 'warning', autoHide: false }])
    feedback.clear('a')
    expect(toasts()).toEqual([])
  })

  it('draws an error in the document only where nothing can move: no content yet, or kept changes waiting for their server', () => {
    expect(errorInDocument({ error: refused })).toBe(refused)
    expect(errorInDocument({ error: refused, model: {}, restored: true })).toBe(refused)
    expect(errorInDocument({ error: refused, model: {} })).toBeUndefined()
  })

  it('puts no progress, outcome or error line above a document\'s content', () => {
    for (const name of ['JobDocument', 'SchedulesDocument', 'AlertDocument', 'OperatorDocument', 'OperatorsDocument', 'ProxyDocument', 'CredentialDocument', 'AgentOverview']) {
      const source = readFileSync(`src/renderer/src/agent/${name}.tsx`, 'utf8')
      expect(source, name).not.toMatch(/state\.notice|className="document-status" role="status"/)
      expect(source, name).not.toMatch(/\{state\.error && <InlineError/)
    }
  })
})
