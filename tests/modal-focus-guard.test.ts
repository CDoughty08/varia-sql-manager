// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { guardModals, syncModalInert } from '../src/renderer/src/core/modal-guard'
import { returnFocusTo } from '../src/renderer/src/core/focus'
import { trapFocus } from '../src/renderer/src/trap-focus'

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(clean => clean())
  vi.restoreAllMocks()
})

function buildAppShell() {
  const app = document.createElement('div')
  app.className = 'app'

  const titleBar = document.createElement('header')
  titleBar.className = 'title-bar'
  const titleButton = document.createElement('button')
  titleButton.textContent = 'Menu'
  titleBar.append(titleButton)

  const workbench = document.createElement('div')
  workbench.className = 'workbench'
  const editorButton = document.createElement('button')
  editorButton.textContent = 'Editor'
  workbench.append(editorButton)

  const alreadyInert = document.createElement('div')
  alreadyInert.inert = true
  alreadyInert.setAttribute('inert', '')

  const statusBar = document.createElement('footer')
  statusBar.className = 'status-bar'
  const statusButton = document.createElement('button')
  statusButton.textContent = 'Status'
  statusBar.append(statusButton)

  const menuLayer = document.createElement('div')
  menuLayer.className = 'menu-layer'
  const menuItem = document.createElement('button')
  menuItem.textContent = 'Copy'
  menuLayer.append(menuItem)

  app.append(titleBar, workbench, alreadyInert, statusBar, menuLayer)
  document.body.append(app)
  cleanups.push(() => app.remove())
  return { app, titleBar, titleButton, workbench, editorButton, alreadyInert, statusBar, statusButton, menuLayer, menuItem }
}

function makeModal(label: string) {
  const backdrop = document.createElement('div')
  backdrop.className = 'modal-backdrop'
  const dialog = document.createElement('div')
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', label)
  dialog.tabIndex = -1
  const text = document.createElement('p')
  text.textContent = 'Dialog text'
  const first = document.createElement('button')
  first.textContent = 'First'
  const last = document.createElement('button')
  last.textContent = 'Last'
  // happy-dom returns empty client rects unless mocked; trapFocus checks getClientRects().length.
  const rect = [{ x: 0, y: 0, width: 80, height: 24 }] as unknown as DOMRectList
  first.getClientRects = () => rect
  last.getClientRects = () => rect
  dialog.append(text, first, last)
  backdrop.append(dialog)
  return { backdrop, dialog, text, first, last }
}

describe('modal focus guard (fe-kit-menus-settings-2)', () => {
  it('marks background workbench surfaces inert while a modal is open, keeps .menu-layer active, and restores inert cleanly on close', async () => {
    const shell = buildAppShell()
    const guard = guardModals(document)
    cleanups.push(() => guard.dispose())

    expect(shell.titleBar.hasAttribute('inert')).toBe(false)
    expect(shell.workbench.hasAttribute('inert')).toBe(false)
    expect(shell.statusBar.hasAttribute('inert')).toBe(false)

    const modal = makeModal('Filter Settings')
    shell.app.append(modal.backdrop)
    await vi.waitFor(() => expect(shell.workbench.hasAttribute('inert')).toBe(true))

    expect(shell.titleBar.hasAttribute('inert')).toBe(true)
    expect(shell.statusBar.hasAttribute('inert')).toBe(true)
    expect(shell.menuLayer.hasAttribute('inert')).toBe(false)
    expect(modal.backdrop.hasAttribute('inert')).toBe(false)

    // Stacked SubDialog portaled to document.body makes the lower modal inert too while leaving .menu-layer interactive.
    const sub = makeModal('SubDialog')
    document.body.append(sub.backdrop)
    cleanups.push(() => sub.backdrop.remove())
    await vi.waitFor(() => expect(modal.backdrop.hasAttribute('inert')).toBe(true))
    expect(shell.menuLayer.hasAttribute('inert')).toBe(false)
    expect(sub.backdrop.hasAttribute('inert')).toBe(false)

    // Closing SubDialog un-inerts the lower modal while keeping background workbench inert.
    sub.backdrop.remove()
    await vi.waitFor(() => expect(modal.backdrop.hasAttribute('inert')).toBe(false))
    expect(shell.workbench.hasAttribute('inert')).toBe(true)

    // Closing the last modal un-inerts the workbench without clearing elements that were already inert.
    modal.backdrop.remove()
    await vi.waitFor(() => expect(shell.workbench.hasAttribute('inert')).toBe(false))
    expect(shell.titleBar.hasAttribute('inert')).toBe(false)
    expect(shell.statusBar.hasAttribute('inert')).toBe(false)
    expect(shell.alreadyInert.hasAttribute('inert')).toBe(true)
  })

  it('prevents backdrop pointerdown from dropping focus to body, allows menu-layer and time-picker, and traps Shift+Tab and Escape', () => {
    const shell = buildAppShell()
    const guard = guardModals(document)
    cleanups.push(() => guard.dispose())

    const modal = makeModal('Recovery')
    let escaped = false
    modal.dialog.addEventListener('keydown', event => {
      trapFocus(event as unknown as Parameters<typeof trapFocus>[0])
      if (event.key === 'Escape') { event.preventDefault(); escaped = true }
    })
    shell.app.append(modal.backdrop)
    syncModalInert(document)

    modal.first.focus()
    expect(document.activeElement).toBe(modal.first)

    // Clicking .modal-backdrop prevents default so focus stays inside the dialog (does not drop to body).
    const backdropPress = new Event('pointerdown', { bubbles: true, cancelable: true })
    modal.backdrop.dispatchEvent(backdropPress)
    expect(backdropPress.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(modal.first)

    // Clicking inside .menu-layer or a .time-picker inside the same backdrop is NOT prevented.
    const menuPress = new Event('pointerdown', { bubbles: true, cancelable: true })
    shell.menuItem.dispatchEvent(menuPress)
    expect(menuPress.defaultPrevented).toBe(false)

    const timePicker = document.createElement('div')
    timePicker.className = 'time-picker'
    const pickerButton = document.createElement('button')
    timePicker.append(pickerButton)
    modal.backdrop.append(timePicker)
    const pickerPress = new Event('pointerdown', { bubbles: true, cancelable: true })
    pickerButton.dispatchEvent(pickerPress)
    expect(pickerPress.defaultPrevented).toBe(false)

    // If focus is on body when backdrop is pressed, focus returns to the modal itself so Escape and Shift+Tab work.
    modal.first.blur()
    const recoverPress = new Event('pointerdown', { bubbles: true, cancelable: true })
    modal.backdrop.dispatchEvent(recoverPress)
    expect(recoverPress.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(modal.dialog)

    // Shift+Tab from the dialog container itself wraps to the last button, never escaping to the workbench.
    const shiftTab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    modal.dialog.dispatchEvent(shiftTab)
    expect(shiftTab.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(modal.last)

    // Escape still reaches the dialog handler.
    modal.dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(escaped).toBe(true)
  })

  it('redirects stray focusin back to the topmost modal and restores opener focus cleanly once the modal closes', async () => {
    const shell = buildAppShell()
    const guard = guardModals(document)
    cleanups.push(() => guard.dispose())

    const modal = makeModal('Environment')
    shell.app.append(modal.backdrop)
    syncModalInert(document)

    // Stray focusin outside the modal is pulled back to the modal.
    shell.statusButton.dispatchEvent(new Event('focusin', { bubbles: true }))
    expect(document.activeElement).toBe(modal.dialog)

    // Calling returnFocusTo before the closing modal has left the DOM defers until it unmounts and un-inerts .workbench.
    returnFocusTo(shell.editorButton)
    expect(document.activeElement).not.toBe(shell.editorButton)

    modal.backdrop.remove()
    await vi.waitFor(() => expect(document.activeElement).toBe(shell.editorButton))
    expect(shell.workbench.hasAttribute('inert')).toBe(false)
  })

  it('ensures all 7 previously-missing in-window [aria-modal="true"] dialogs declare tabIndex={-1}', () => {
    const dialogFiles = [
      'src/renderer/src/RecoveryDialog.tsx',
      'src/renderer/src/explorer/DependenciesDialog.tsx',
      'src/renderer/src/ConnectionDetailsDialog.tsx',
      'src/renderer/src/explorer/FilterDialog.tsx',
      'src/renderer/src/editor/GoToLineDialog.tsx',
      'src/renderer/src/EnvironmentDialog.tsx',
      'src/renderer/src/DockWorkspace.tsx'
    ]
    for (const file of dialogFiles) {
      const source = readFileSync(join(file), 'utf8')
      expect(source, `${file} missing tabIndex={-1} on aria-modal="true"`).toMatch(/aria-modal="true"[^>]*tabIndex=\{-1\}/)
    }
  })
})
