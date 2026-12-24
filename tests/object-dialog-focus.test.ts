// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ObjectDialog from '../src/renderer/src/dialogs/ObjectDialog'
import { initialNewLoginDraft } from '../src/renderer/src/dialogs/new-login'
import type { ObjectDialogSnapshot, OpenObjectDialog } from '../src/renderer/src/dialogs/ObjectDialogService'
import type { NewLoginModel } from '../src/shared/actions/logins'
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

async function mountDialog() {
  const host = document.createElement('div')
  const tree = document.createElement('div')
  tree.setAttribute('data-explorer-tree', '')
  tree.tabIndex = 0
  const outsideButton = document.createElement('button')
  outsideButton.textContent = 'Start Agent'
  document.body.append(tree, outsideButton, host)

  const dialogs = new FakeDialogService({})
  const documents = new SnapshotStore({ documents: [], activeId: '', busy: false })
  const explorer = { menuNode: vi.fn((id: number) => (id === 12 ? { id } : undefined)), select: vi.fn() }
  const backend = new SnapshotStore({ state: { status: 'ready' } })
  const commands = Object.assign(new SnapshotStore({ error: '' }), { isEnabled: vi.fn(() => true), execute: vi.fn(async () => true), onDidChangeHandlers: () => ({ dispose: () => {} }) })
  const workbench = { backend, commands, context: Object.assign(new SnapshotStore({}), { subscribeKeys: () => () => {} }), dialogs, documents, explorer } as unknown as Workbench
  const root = createRoot(host)
  await act(async () => {
    root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ObjectDialog) }))
  })
  cleanups.push(() => { act(() => { root.unmount() }); tree.remove(); outsideButton.remove(); host.remove() })
  return { host, tree, outsideButton, commands, dialogs, explorer }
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
  it('shows its messages under the page, so none moves the fields', async () => {
    const { host, dialogs } = await mountDialog()
    await act(async () => { dialogs.openDialog({ ...loginDialog, error: { code: 'CONNECTION_LOST', message: 'Lost.', retryable: true } }) })
    const page = host.querySelector('.object-dialog-page')!, message = host.querySelector('[role="alert"]')!
    expect(page.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
  it('offers Reconnect, focused, while it waits for its server, and only Close where it cannot go on', async () => {
    const { host, commands, dialogs } = await mountDialog()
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
    dialogs.canResume = false
    await act(async () => { dialogs.openDialog({ ...sampleDialog, id: 9, phase: 'disconnected' }) })
    expect(buttons()).toEqual(['OK', 'Close'])
    expect(document.activeElement?.textContent).toBe('Close')
  })
})
