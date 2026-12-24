// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { guardModals } from '../src/renderer/src/core/modal-guard'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ObjectDialog from '../src/renderer/src/dialogs/ObjectDialog'
import type { ObjectDialogSnapshot, OpenObjectDialog } from '../src/renderer/src/dialogs/ObjectDialogService'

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
  const workbench = { dialogs, documents, explorer } as unknown as Workbench
  const root = createRoot(host)
  await act(async () => {
    root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ObjectDialog) }))
  })
  cleanups.push(() => { act(() => { root.unmount() }); tree.remove(); outsideButton.remove(); host.remove() })
  return { host, tree, outsideButton, dialogs, explorer }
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
