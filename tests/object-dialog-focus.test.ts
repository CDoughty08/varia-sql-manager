// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentServiceActions, dialogSpecs, unknownOutcomeMessage } from '../src/shared/actions/catalog'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { guardModals } from '../src/renderer/src/core/modal-guard'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ObjectDialog, { StepsPanel } from '../src/renderer/src/dialogs/ObjectDialog'
import { initialNewLoginDraft } from '../src/renderer/src/dialogs/new-login'
import { agentServiceSteps } from '../src/renderer/src/dialogs/planned-steps'
import { dialogMessages, type ObjectDialogSnapshot, type OpenObjectDialog } from '../src/renderer/src/dialogs/ObjectDialogService'
import type { NewLoginModel } from '../src/shared/actions/logins'
import { computed } from './fixtures/css-cascade'
import { deferred } from './fixtures/documents'
import { securablesModel } from './fixtures/securables'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(clean => clean()); vi.restoreAllMocks() })

class FakeDialogService extends SnapshotStore<ObjectDialogSnapshot> {
  close = vi.fn(() => { this.publish({}); return true })
  ok = vi.fn(async () => {})
  stop = vi.fn()
  setPage = vi.fn()
  script = vi.fn(async () => {})
  blockedReason = vi.fn(() => undefined)
  canResume = false
  passwordLost = false
  reconnectFailed = vi.fn(() => true)
  openDialog(dialog: OpenObjectDialog) { this.publish({ open: dialog }) }
  finishOk() { this.publish({}) }
}

const sampleDialog: OpenObjectDialog = {
  id: 1,
  dialog: 'deleteObject',
  title: 'Delete Object',
  connectionId: 'c1',
  server: 'srv-1',
  login: 'sa',
  nodeId: 12,
  target: { kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' },
  label: 'dbo.Orders',
  page: 'general',
  phase: 'ready',
  model: { name: 'dbo.Orders', type: 'Table', owner: 'dbo', warnings: [], dependentsTruncated: false } as never,
  draft: {} as never
}

async function mountDialog(transactionState?: () => Promise<{ transactions: number }>) {
  const host = document.createElement('div')
  const tree = document.createElement('div')
  tree.setAttribute('data-explorer-tree', '')
  tree.tabIndex = 0
  const outsideButton = document.createElement('button')
  outsideButton.textContent = 'Start Agent'
  document.body.append(tree, outsideButton, host)

  const dialogs = new FakeDialogService({})
  const tabs = transactionState ? [{ id: 'q1', name: 'Query.sql', connectionId: 'c1', database: 'AppData' }] : []
  const documents = new SnapshotStore({ documents: tabs, activeId: '', busy: false })
  const explorer = { menuNode: vi.fn((id: number) => (id === 12 ? { id } : undefined)), select: vi.fn() }
  const backend = new SnapshotStore({ state: { status: 'ready' } })
  const commands = Object.assign(new SnapshotStore({ error: '' }), { isEnabled: vi.fn(() => true), execute: vi.fn(async () => true), onDidChangeHandlers: () => ({ dispose: () => {} }) })
  const workbench = { backend, commands, context: Object.assign(new SnapshotStore({}), { subscribeKeys: () => () => {} }), dialogs, documents, explorer, queries: { transactionState } } as unknown as Workbench
  const root = createRoot(host)
  await act(async () => {
    root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ObjectDialog) }))
  })
  cleanups.push(() => { act(() => { root.unmount() }); tree.remove(); outsideButton.remove(); host.remove() })
  const setBackend = (status: string) => (backend as unknown as { publish(value: object): void }).publish({ state: { status } })
  return { host, tree, outsideButton, commands, dialogs, explorer, setBackend }
}

describe('ObjectDialog focus restoration and Explorer selection preservation', () => {
  it('restores focus to a non-tree opener without mutating Explorer selection on Cancel or OK close', async () => {
    const { host, outsideButton, dialogs, explorer } = await mountDialog()
    outsideButton.focus()
    expect(document.activeElement).toBe(outsideButton)

    await act(async () => { dialogs.openDialog(sampleDialog) })
    const cancel = [...host.querySelectorAll('button')].find(button => button.textContent === 'Cancel')
    expect(cancel).toBeDefined()
    await act(async () => { cancel!.click() })

    expect(explorer.select).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(outsideButton)

    // Same for a dialog closed by OK succeeding (unmounting leaves activeElement on body).
    await act(async () => { dialogs.openDialog({ ...sampleDialog, id: 2 }) })
    await act(async () => { dialogs.finishOk() })
    expect(explorer.select).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(outsideButton)
  })

  it('waits for an opener that is still behind the closing dialog instead of falling back to the tree', async () => {
    const { host, outsideButton, dialogs, explorer } = await mountDialog()
    const guard = guardModals(document)
    cleanups.push(() => guard.dispose())
    const settled = () => act(async () => { await new Promise(resolve => setTimeout(resolve)) })
    outsideButton.focus()
    await act(async () => { dialogs.openDialog(sampleDialog) })
    await settled()
    expect(outsideButton.closest('[inert]')).not.toBeNull()
    await act(async () => { [...host.querySelectorAll('button')].find(button => button.textContent === 'Cancel')!.click() })
    await settled()
    expect(outsideButton.closest('[inert]')).toBeNull()
    expect(document.activeElement).toBe(outsideButton)
    expect(explorer.select).not.toHaveBeenCalled()
  })

  it('selects open.nodeId and focuses the Explorer tree when opened from inside [data-explorer-tree]', async () => {
    const { host, tree, dialogs, explorer } = await mountDialog()
    tree.focus()
    expect(document.activeElement).toBe(tree)

    await act(async () => { dialogs.openDialog(sampleDialog) })
    const cancel = [...host.querySelectorAll('button')].find(button => button.textContent === 'Cancel')
    await act(async () => { cancel!.click() })

    expect(explorer.select).toHaveBeenCalledWith(12, { reveal: true })
    expect(document.activeElement).toBe(tree)
  })

  it('falls back to focusing [data-explorer-tree] without changing selection if a non-tree opener was removed', async () => {
    const { host, tree, outsideButton, dialogs, explorer } = await mountDialog()
    outsideButton.focus()
    await act(async () => { dialogs.openDialog(sampleDialog) })
    outsideButton.remove()

    const cancel = [...host.querySelectorAll('button')].find(button => button.textContent === 'Cancel')
    await act(async () => { cancel!.click() })

    expect(explorer.select).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(tree)
  })
})

const loginModel = {
  server: { level: 17, linux: false, windowsOnly: false, canCreate: true, engine: 'box' }, databases: [{ name: 'master', state: 0, accessible: true, readOnly: false }], databasesTruncated: false, languages: [],
  serverRoles: [], serverRolesTruncated: false, securables: securablesModel(), certificates: [], certificatesTruncated: false, asymmetricKeys: [], asymmetricKeysTruncated: false, credentials: [], credentialsTruncated: false
} as NewLoginModel
const loginDialog: OpenObjectDialog = {
  ...sampleDialog, id: 7, dialog: 'newLogin', title: 'Login - New', target: { kind: 'server' }, label: '', model: loginModel as never,
  draft: { ...initialNewLoginDraft(loginModel), auth: 'sql', name: 'app' } as never, secretState: { password: 'set', matches: false, wellFormed: true, tooLong: false }
}

describe('ObjectDialog problems and lost servers', () => {
  it('opens New Login ready for its name, unless the user moved on while it was reading', async () => {
    const { host, dialogs } = await mountDialog()
    const loading = { ...loginDialog, phase: 'loading' as const, model: undefined, draft: undefined }
    await act(async () => { dialogs.openDialog(loading) })
    expect(document.activeElement).toBe(host.querySelector('form'))
    await act(async () => { dialogs.openDialog(loginDialog) })
    expect(document.activeElement?.id).toBe('new-login-name')
    await act(async () => { dialogs.openDialog({ ...loading, id: 8 }) })
    const cancel = [...host.querySelectorAll('button')].find(button => button.textContent === 'Cancel')!
    cancel.focus()
    await act(async () => { dialogs.openDialog({ ...loginDialog, id: 8 }) })
    expect(document.activeElement).toBe(cancel)
  })
  it('lists pages only in a dialog with more than one, and otherwise puts Connection and Progress under the page', async () => {
    const { host, dialogs } = await mountDialog()
    await act(async () => { dialogs.openDialog(sampleDialog) })
    const parts = () => ({ list: !!host.querySelector('nav'), regions: [...host.querySelectorAll('.object-dialog-side > section')].map(box => document.getElementById(box.getAttribute('aria-labelledby')!)?.textContent) })
    const pageFirst = () => !!(host.querySelector('.object-dialog-page')!.compareDocumentPosition(host.querySelector('.object-dialog-side')!) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect([parts(), pageFirst()]).toEqual([{ list: false, regions: ['Connection', 'Progress'] }, true])
    expect(host.querySelector('.object-dialog-side [role="status"]')?.textContent).toBe('Ready')
    await act(async () => { dialogs.openDialog(loginDialog) })
    expect([parts(), pageFirst()]).toEqual([{ list: true, regions: ['Connection', 'Progress'] }, false])
  })
  it('keeps only Agent service confirmations small from loading through all their steps and errors', async () => {
    const { host, dialogs } = await mountDialog()
    const shown: string[] = []
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { shown.push(this.id) })
    const style = (selector: string) => {
      const path: string[][] = []
      for (let element = host.querySelector(selector); element && element !== host; element = element.parentElement) {
        path.unshift([element.localName, ...[...element.classList].map(name => '.' + name)])
      }
      return computed(path.pop()!, false, path)
    }
    const size = async (open: OpenObjectDialog) => {
      await act(async () => { dialogs.openDialog(open) })
      const frame = style('form')
      return [frame.get('width'), frame.get('height')]
    }
    const small = ['min(560px, calc(100vw - 48px))', 'min(320px, calc(100vh - 48px))']
    for (const dialog of agentServiceActions) {
      const model = { machine: 'DB01', service: 'SQLSERVERAGENT', state: 'running' } as const
      const open: OpenObjectDialog = { ...sampleDialog, dialog, target: { kind: 'agent' }, title: dialogSpecs[dialog].title, model }
      expect(await size({ ...open, phase: 'loading', model: undefined, draft: undefined })).toEqual(small)
      expect(await size(open)).toEqual(small)
      const planned = agentServiceSteps(dialog, model)
      expect(await size({ ...open, phase: 'executing', planned })).toEqual(small)
      expect(host.querySelectorAll('.object-dialog-steps li')).toHaveLength(dialog === 'restartAgent' ? 4 : 2)
      const steps = planned.map((step, i) => ({ ...step, status: i === planned.length - 1 ? 'failed' as const : 'done' as const }))
      expect(await size({ ...open, phase: 'failed', steps, error: { code: 'PERMISSION_DENIED', message: 'Access denied.', retryable: true } })).toEqual(small)
      expect(host.querySelector('[role="alert"]')?.textContent).toBe('Access denied.')
      expect(shown.splice(0)).toEqual(['object-dialog-message'])
      expect(style('.object-dialog-steps').get('max-height')).toBe('none')
      expect(style('.object-dialog-body').get('overflow')).toBe('auto')
      expect(style('.agent-service > p').get('overflow-wrap')).toBe('anywhere')
    }
    expect(await size({ ...sampleDialog, phase: 'failed', error: { code: 'IN_USE', message: 'In use.', retryable: true } })).toEqual(['min(820px, calc(100vw - 48px))', 'min(560px, calc(100vh - 48px))'])
    expect(shown).toEqual([])
    expect(await size(loginDialog)).toEqual(['min(960px, calc(100vw - 48px))', 'min(680px, calc(100vh - 48px))'])
  })
  it('draws Delete Object\'s OK as danger, and its Status as the chip of the other dialogs', async () => {
    const { host, dialogs } = await mountDialog()
    await act(async () => { dialogs.openDialog({ ...sampleDialog, phase: 'failed', error: { code: 'IN_USE', message: 'In use.', retryable: true } }) })
    expect(host.querySelector('button[type="submit"]')?.className).toBe('danger')
    expect(host.querySelector('.object-dialog-delete-object .status-pill')?.getAttribute('data-tone')).toBe('critical')
  })
  it('puts focus on the field a problem names, marked, from another page', async () => {
    const { host, dialogs } = await mountDialog()
    await act(async () => { dialogs.openDialog({ ...loginDialog, page: 'status' }) })
    expect(host.querySelector('[aria-invalid]')).toBeNull()
    const problem = { ...loginDialog, page: 'general' as const, problemField: 'new-login-confirm', error: { code: 'NOT_SUPPORTED' as const, message: 'Password and confirm password do not match.', retryable: false } }
    await act(async () => { dialogs.openDialog(problem) })
    expect(document.activeElement?.id).toBe('new-login-confirm')
    expect([...host.querySelectorAll('[aria-invalid="true"]')].map(field => field.id)).toEqual(['new-login-confirm'])
    expect(document.getElementById(document.activeElement!.getAttribute('aria-errormessage')!)?.textContent).toBe(problem.error.message)
    // The same problem again takes focus back to its field.
    host.querySelector<HTMLElement>('button[type="submit"]')!.focus()
    await act(async () => { dialogs.openDialog({ ...problem, error: { ...problem.error } }) })
    expect(document.activeElement?.id).toBe('new-login-confirm')
  })
  it('takes focus back when a problem without a field opens another page than the one that had it', async () => {
    const { host, dialogs } = await mountDialog()
    await act(async () => { dialogs.openDialog(loginDialog) })
    expect(document.activeElement?.id).toBe('new-login-name')
    await act(async () => { dialogs.openDialog({ ...loginDialog, page: 'userMapping', error: { code: 'NOT_SUPPORTED', message: 'Read AppData again.', retryable: false } }) })
    expect(document.getElementById('new-login-name')?.closest('[hidden]')).not.toBeNull()
    expect(document.activeElement).toBe(host.querySelector('form'))
  })
  it('marks the Mapped Credentials grid when a problem is about it', async () => {
    const { host, dialogs } = await mountDialog()
    await act(async () => { dialogs.openDialog({ ...loginDialog, problemField: 'new-login-credentials', error: { code: 'NOT_SUPPORTED', message: 'Not listed.', retryable: false } }) })
    const grid = host.querySelector('[role="grid"]')!
    expect(document.activeElement).toBe(grid)
    expect([grid.getAttribute('aria-invalid'), document.getElementById(grid.getAttribute('aria-errormessage')!)?.textContent]).toEqual(['true', 'Not listed.'])
  })
  it('keeps Delete Object in step with Progress and hides stale blockers and transaction counts', async () => {
    const { host, dialogs } = await mountDialog()
    const model = { name: 'AppData', type: 'Database', sessions: 1, withTransaction: 1, blockers: [{ sessionId: 61, program: 'Old client', openTransactions: 1 }], warnings: [] } as never
    const dialog = { ...sampleDialog, target: { kind: 'database', name: 'AppData' } as const, model }
    await act(async () => { dialogs.openDialog(dialog) })
    expect(host.textContent).toContain('Old client')
    expect(host.textContent).toContain('1 session is connected')
    expect(host.textContent).toContain('session has an open transaction')
    const unknown = { code: 'CONNECTION_LOST', message: unknownOutcomeMessage, retryable: true } as const
    const stopped = { ...unknown, code: 'CANCELLED', message: dialogMessages.stopped } as const
    const disconnected = { ...unknown, message: dialogMessages.disconnected }
    for (const [phase, error, unknownOutcome] of [
      ['failed', unknown, unknown], ['stopped', stopped, stopped], ['disconnected', disconnected, unknown], ['disconnected', disconnected, undefined]
    ] as const) {
      await act(async () => { dialogs.openDialog({ ...dialog, phase, error, unknownOutcome, sessionsStale: true }) })
      const status = unknownOutcome ? 'Unknown' : 'Disconnected'
      expect(host.querySelector('.object-dialog-progress')?.textContent).toBe(status)
      expect(host.querySelector('.status-pill')?.textContent).toBe(status)
      expect(host.querySelector('.object-dialog-cell-message')?.textContent).toBe('')
      expect(host.textContent).not.toMatch(/Old client|session is connected|session has an open transaction/)
    }
  })
  it('distinguishes a lost run from an idle disconnect and drops the old database session details', async () => {
    const { host, dialogs } = await mountDialog()
    const unknown = { code: 'CONNECTION_LOST', message: unknownOutcomeMessage, retryable: true } as const
    for (const dialog of ['takeOffline', 'bringOnline', 'detachDatabase'] as const) {
      for (const sessions of [0, 1]) {
        const model = { name: 'AppData', state: 0, sessions, withTransaction: sessions, sessionList: sessions ? [{ sessionId: 61, openTransactions: 1 }] : [], warnings: [] } as never
        const lost = { ...sampleDialog, dialog, model, sessionsStale: true as const, draft: { dropConnections: true, updateStatistics: false } as never }
        const stop = { ...unknown, code: 'CANCELLED', message: dialogMessages.stopped } as const
        const disconnected = { ...unknown, message: dialogMessages.disconnected }
        for (const [phase, error, unknownOutcome] of [
          ['failed', unknown, unknown], ['stopped', stop, stop], ['disconnected', disconnected, unknown], ['disconnected', disconnected, undefined]
        ] as const) {
          await act(async () => { dialogs.openDialog({ ...lost, phase, error, unknownOutcome }) })
          const status = unknownOutcome ? 'Unknown' : 'Disconnected'
          expect(host.querySelector('.object-dialog-progress')?.textContent).toBe(status)
          const pill = host.querySelector('.status-pill')!
          expect(pill.textContent).toBe(status)
          if (unknownOutcome) expect(pill.getAttribute('data-tone')).toBe('warning')
          expect(host.querySelector('.object-dialog-cell-message')?.textContent).toBe('')
          expect(host.textContent).not.toMatch(/Sessions in|active connection|rolls back the open transaction/)
          if (unknownOutcome) expect(host.textContent).toContain(unknownOutcome.message)
        }
        await act(async () => { dialogs.openDialog({ ...lost, phase: 'loading', unknownOutcome: unknown, draft: { dropConnections: false, updateStatistics: false } as never }) })
        expect(host.textContent).not.toMatch(/Sessions in|active connection|OK stays disabled/)
        if (dialog === 'detachDatabase') {
          const copyError = { ...unknown, code: 'SQL_ERROR', message: 'Clipboard unavailable.' } as const
          await act(async () => { dialogs.openDialog({ ...lost, phase: 'stopped', error: stop, unknownOutcome: stop, copyError }) })
          expect(host.querySelector('.object-dialog-progress')?.textContent).toBe('Unknown')
          expect(host.textContent).toContain(dialogMessages.stopped)
          expect(host.textContent).toContain(copyError.message)
          await act(async () => { dialogs.openDialog({ ...lost, phase: 'stopped', error: stop, unknownOutcome: stop, copyNotice: 'Copied 1 path.' }) })
          expect(host.textContent).not.toContain(copyError.message)
          expect(host.textContent).toContain(dialogMessages.stopped)
          expect(host.querySelector('.object-dialog-message.info[role="status"]')?.textContent).toBe('Copied 1 path.')
          const notice = 'Stop came after SQL Server had detached the database.'
          await act(async () => { dialogs.openDialog({ ...lost, phase: 'succeeded', notice, copyNotice: 'Copied 1 path.' }) })
          expect(host.textContent).toContain(notice)
          expect(host.textContent).toContain('Copied 1 path.')
        }
        // A retry clears the first warning while it runs, but does not refresh the session list.
        for (const phase of ['executing', 'failed'] as const) {
          await act(async () => { dialogs.openDialog({ ...lost, phase }) })
          expect(host.textContent).not.toMatch(/Sessions in|rolls back the open transaction/)
        }
        // Check Again can return a fresh count while the earlier outcome is still unknown.
        await act(async () => { dialogs.openDialog({ ...lost, phase: 'ready', unknownOutcome: unknown, sessionsStale: undefined }) })
        expect(host.querySelector('.object-dialog-progress')?.textContent).toBe('Ready')
        if (dialog !== 'bringOnline') expect(host.querySelector('.object-dialog-cell-message')?.textContent).toContain(sessions ? '1 active connection' : 'No active connections.')
        await act(async () => { dialogs.openDialog({ ...lost, phase: 'failed', unknownOutcome: unknown, error: { code: 'SQL_ERROR', message: 'Read failed.', retryable: true } }) })
        expect(host.querySelector('.object-dialog-progress')?.textContent).toBe('Error')
        expect(host.querySelector('.object-dialog-cell-message')?.textContent).toBe('Read failed.')
      }
    }
  })
  it('waits for a fresh read before naming query tabs with open transactions after Check Again', async () => {
    const transactionState = vi.fn(async () => ({ transactions: 1 }))
    const { host, dialogs } = await mountDialog(transactionState)
    for (const dialog of ['takeOffline', 'detachDatabase'] as const) {
      const model = { name: 'AppData', state: 0, sessions: 1, sessionList: [], warnings: [] }
      const open = { ...sampleDialog, dialog, target: { kind: 'database', name: 'AppData' } as const, model: model as never,
        draft: { dropConnections: true, updateStatistics: false } as never }
      await act(async () => { dialogs.openDialog(open) })
      expect(host.textContent).toContain('Query.sql')
      await act(async () => { dialogs.openDialog({ ...open, phase: 'loading', sessionsStale: true }) })
      const next = deferred<{ transactions: number }>()
      transactionState.mockReturnValueOnce(next.promise)
      await act(async () => { dialogs.openDialog({ ...open, model: { ...model } as never }) })
      expect(host.textContent).not.toContain('Query.sql')
      await act(async () => { next.resolve({ transactions: 1 }) })
      expect(host.textContent).toContain('Query.sql')
    }
  })
  it('shows a run the user stopped with the stop icon in the warning colour, never as an alarm', async () => {
    const { host, dialogs } = await mountDialog()
    const model = { name: 'AppData', state: 0, sessions: 0, sessionList: [], files: [], warnings: [] } as never
    for (const [index, dialog] of (['detachDatabase', 'takeOffline'] as const).entries()) {
      await act(async () => { dialogs.openDialog({ ...sampleDialog, id: 30 + index, dialog, phase: 'stopped', model, draft: { dropConnections: false } as never, error: { code: 'CANCELLED', message: 'The action was stopped.', retryable: true } }) })
      const message = host.querySelector('.object-dialog-message')!, pill = host.querySelector('.status-pill')!
      expect([message.className, message.getAttribute('role'), message.textContent, !!message.querySelector('.codicon-stop-circle')], dialog).toEqual(['object-dialog-message stopped', 'status', 'The action was stopped.', true])
      expect([pill.getAttribute('data-tone'), pill.textContent, !!pill.querySelector('.codicon-stop-circle')], dialog).toEqual(['warning', 'Stopped', true])
      expect(host.querySelector('[role="alert"]')).toBeNull()
    }
  })
  it('scrolls a long run\'s steps to the one that failed or was stopped', async () => {
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = this.matches('li') ? [...this.parentElement!.children].indexOf(this) : -1
      return { bottom: index < 0 ? 100 : (index + 1) * 20 } as DOMRect
    })
    const steps = (ended: 'failed' | 'cancelled' | 'done') => Array.from({ length: 20 }, (_, index) => ({ title: `Step ${index}`, status: index < 11 ? 'done' as const : index === 11 ? ended : 'skipped' as const }))
    const panel = () => host.querySelector('section')!
    for (const ended of ['failed', 'cancelled'] as const) {
      await act(async () => { root.render(createElement(StepsPanel, { steps: steps('done') })) })
      expect(panel().scrollTop).toBe(0)
      await act(async () => { root.render(createElement(StepsPanel, { steps: steps(ended) })) })
      expect(panel().scrollTop, ended).toBe(140)
    }
  })
  it('shows its messages under the page, so none moves the fields', async () => {
    const { host, dialogs } = await mountDialog()
    await act(async () => { dialogs.openDialog({ ...loginDialog, error: { code: 'CONNECTION_LOST', message: 'Lost.', retryable: true } }) })
    const page = host.querySelector('.object-dialog-page')!, message = host.querySelector('[role="alert"]')!
    expect(page.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
  it('offers Reconnect, focused, while it waits for its server, and only Close where it cannot go on', async () => {
    const { host, commands, dialogs, setBackend } = await mountDialog()
    const buttons = () => [...host.querySelectorAll('.dialog-footer button')].map(button => button.textContent)
    dialogs.canResume = true
    await act(async () => { dialogs.openDialog({ ...loginDialog, phase: 'disconnected' }) })
    expect(buttons()).toEqual(['Reconnect', 'Close'])
    expect(document.activeElement?.textContent).toBe('Reconnect')
    await act(async () => { (document.activeElement as HTMLElement).click() })
    expect(commands.execute).toHaveBeenCalledWith('connection.reconnect', { target: { kind: 'explorer', node: expect.objectContaining({ kind: 'server', connectionId: 'c1', lost: true }) } }, 'api')
    // Until a lost backend is back there is nothing to reconnect to: the button waits and says why.
    commands.execute.mockClear()
    commands.isEnabled.mockReturnValue(false)
    await act(async () => { dialogs.openDialog({ ...loginDialog, id: 8, phase: 'disconnected' }) })
    const waiting = document.activeElement as HTMLElement
    expect([waiting.textContent, waiting.getAttribute('aria-disabled')]).toEqual(['Reconnect', 'true'])
    await act(async () => { waiting.click() })
    expect(commands.execute).not.toHaveBeenCalled()
    // Its words say which: the backend is still down, the server connects already (begun elsewhere), or it is not listed any more.
    const words = () => [host.querySelector('.dialog-footer button')?.textContent, host.querySelector('#object-dialog-blocked')?.textContent]
    await act(async () => { setBackend('restarting') })
    expect(words()).toEqual(['Reconnect', dialogMessages.waitingForBackend])
    await act(async () => { setBackend('ready') })
    expect(words()).toEqual(['Reconnect', ''])
    await act(async () => { dialogs.openDialog({ ...loginDialog, id: 8, phase: 'disconnected', reconnection: 'connecting' }) })
    expect(words()).toEqual(['Reconnecting…', dialogMessages.reconnecting])
    expect([...host.querySelectorAll('[role="alert"]')]).toEqual([])
    await act(async () => { dialogs.openDialog({ ...loginDialog, id: 8, phase: 'disconnected', reconnection: 'gone', reconnectError: 'Login failed.' }) })
    expect(words()).toEqual(['Reconnect', dialogMessages.cannotReconnect])
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Login failed.')
    dialogs.canResume = false
    await act(async () => { dialogs.openDialog({ ...sampleDialog, id: 9, phase: 'disconnected' }) })
    expect(buttons()).toEqual(['OK', 'Close'])
    expect(document.activeElement?.textContent).toBe('Close')
  })
  it('shows that a cut-short run may have completed beside a newer message, and once when that is the message', async () => {
    const unknown = { code: 'CONNECTION_LOST', message: unknownOutcomeMessage, retryable: true } as const
    const { host, dialogs } = await mountDialog()
    const alerts = () => [...host.querySelectorAll('.object-dialog-message')].map(message => message.textContent)
    await act(async () => { dialogs.openDialog({ ...loginDialog, id: 30, phase: 'failed', unknownOutcome: unknown, error: { code: 'SQL_ERROR', message: 'The lists could not be read.', retryable: false } }) })
    expect(alerts()).toEqual([unknownOutcomeMessage, 'The lists could not be read.'])
    await act(async () => { dialogs.openDialog({ ...loginDialog, id: 30, unknownOutcome: unknown }) })
    expect(alerts()).toEqual([unknownOutcomeMessage])
    await act(async () => { dialogs.openDialog({ ...loginDialog, id: 30, phase: 'failed', unknownOutcome: unknown, error: unknown }) })
    expect(alerts()).toEqual([unknownOutcomeMessage])
  })
  it('shows a Stop as stopped and a problem as an error, whichever the dialog said last', async () => {
    const { host, dialogs } = await mountDialog()
    const looks = () => [...host.querySelectorAll('.object-dialog-message')].map(message => [message.textContent, message.classList.contains('stopped'), message.getAttribute('role'), message.querySelector('.codicon')?.className.match(/codicon-[a-z-]+/)?.[0]])
    const stop = { code: 'CANCELLED', message: dialogMessages.stopped, retryable: true } as const
    const stopped = [dialogMessages.stopped, true, 'status', 'codicon-stop-circle']
    await act(async () => { dialogs.openDialog({ ...loginDialog, id: 31, phase: 'stopped', unknownOutcome: stop, error: stop }) })
    expect(looks()).toEqual([stopped])
    await act(async () => { dialogs.openDialog({ ...loginDialog, id: 31, phase: 'stopped', unknownOutcome: stop, error: { code: 'NOT_SUPPORTED', message: 'Password and confirm password do not match.', retryable: true } }) })
    expect(looks()).toEqual([stopped, ['Password and confirm password do not match.', false, 'alert', 'codicon-error']])
    await act(async () => { dialogs.openDialog({ ...loginDialog, id: 31, phase: 'stopped', unknownOutcome: stop }) })
    expect(looks()).toEqual([stopped])
  })
  it('puts focus back once reconnected: on the password it asks for again, else on the field the user was in, else on the first', async () => {
    const { host, dialogs } = await mountDialog()
    const resume = async (id: number, page: OpenObjectDialog['page'] = 'general', before?: () => void) => {
      const dialog = { ...loginDialog, id, page }
      dialogs.canResume = false
      await act(async () => { dialogs.openDialog(dialog) })
      before?.()
      dialogs.canResume = true
      await act(async () => { dialogs.openDialog({ ...dialog, phase: 'disconnected' }) })
      expect(document.activeElement?.textContent).toBe('Reconnect')
      dialogs.canResume = false
      await act(async () => { dialogs.openDialog({ ...dialog, phase: 'loading' }) })
      // In the app the modal guard gives the dialog itself the focus that Reconnect's going left on nothing.
      if (id % 2) await act(async () => { host.querySelector<HTMLElement>('.object-dialog')!.focus() })
      await act(async () => { dialogs.openDialog(dialog) })
      return document.activeElement
    }
    const language = () => host.querySelector<HTMLElement>('#new-login-language')!
    expect((await resume(20))?.id).toBe('new-login-name')
    expect((await resume(21, 'general', () => language().focus()))?.id).toBe('new-login-language')
    dialogs.passwordLost = true
    for (const id of [22, 25]) expect((await resume(id, 'general', () => language().focus()))?.id).toBe('new-login-password')
    // From another page the user stays there: nothing on it is the password.
    expect((await resume(23, 'status', () => host.querySelector<HTMLElement>('.object-dialog-page:not([hidden]) input')!.focus()))?.getAttribute('type')).toBe('radio')
  })

  it('disables Take Offline\'s Drop All Active Connections checkbox after success and removes the shifting blue note (UI-142, UI-228)', async () => {
    const { host, dialogs } = await mountDialog()
    const baseTakeOffline: OpenObjectDialog = {
      id: 40,
      dialog: 'takeOffline',
      title: 'Take Database Offline - AppData',
      connectionId: 'c1',
      server: 'srv-1',
      login: 'sa',
      nodeId: 12,
      target: { kind: 'database', name: 'AppData' },
      label: 'AppData',
      page: 'general',
      phase: 'ready',
      model: { name: 'AppData', state: 0, readOnly: false, standby: false, sessions: 2, withTransaction: 0, sessionList: [], sessionsTruncated: false, warnings: [], files: [], filesTruncated: false, confirmOffline: false } as never,
      draft: { dropConnections: false } as never
    }
    await act(async () => { dialogs.openDialog(baseTakeOffline) })
    const box = () => host.querySelector<HTMLInputElement>('input[aria-label="Drop All Active Connections"]')!
    expect(box().disabled).toBe(false)
    expect(box().title).toContain('WITH ROLLBACK IMMEDIATE')
    // No conditional info note banner above Check Again (the footer's blockedReason already explains why OK is disabled).
    expect(host.querySelector('.object-dialog-note:not(.warning)')).toBeNull()

    await act(async () => { dialogs.openDialog({ ...baseTakeOffline, phase: 'succeeded', draft: { dropConnections: true } as never }) })
    expect(box().disabled).toBe(true)
    expect(box().checked).toBe(true)
  })

  it('opens General, marks aria-invalid, focuses and selects the password on PASSWORD_POLICY from another page (UI-143)', async () => {
    const { host, dialogs } = await mountDialog()
    await act(async () => { dialogs.openDialog({ ...loginDialog, id: 50 }) })
    const pwdInput = () => host.querySelector<HTMLInputElement>('#new-login-password')
    pwdInput()!.value = 'refused'
    pwdInput()!.setSelectionRange(7, 7)
    await act(async () => { dialogs.openDialog({ ...loginDialog, id: 50, page: 'securables', phase: 'executing' }) })
    await act(async () => {
      dialogs.openDialog({
        ...loginDialog,
        id: 50,
        page: 'general',
        phase: 'failed',
        problemField: 'new-login-password',
        error: { code: 'PASSWORD_POLICY', message: 'Password validation failed.', retryable: true }
      })
    })
    const input = pwdInput()!
    expect(input).not.toBeNull()
    expect(input.closest('.object-dialog-page')?.hasAttribute('hidden')).toBe(false)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(input)
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(['refused', 0, 7])
  })
})
