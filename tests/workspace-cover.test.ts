// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { watchCovered } from '../src/renderer/src/core/windows'
import { JobToolbarMenu } from '../src/renderer/src/agent/JobToolbar'
import SearchPopover from '../src/renderer/src/search/SearchPopover'
import RunBar from '../src/renderer/src/ssis-studio/RunBar'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(clean => clean())
  document.body.replaceChildren()
})

const settle = () => new Promise(resolve => { setTimeout(resolve) })
function workspaceLayer(): HTMLElement {
  const layer = document.body.appendChild(document.createElement('div'))
  layer.className = 'workspace-layer'
  return layer
}

describe('what a workspace opens in the page\'s body', () => {
  it('is told when the other workspace covers it, once per switch, until disposed', async () => {
    const layer = workspaceLayer(), covered = vi.fn(), watch = watchCovered(layer.appendChild(document.createElement('button')), covered)
    layer.dataset.workspaceHidden = 'true'
    await settle()
    expect(covered).toHaveBeenCalledTimes(1)
    delete layer.dataset.workspaceHidden
    await settle()
    expect(covered).toHaveBeenCalledTimes(1)
    watch.dispose()
    layer.dataset.workspaceHidden = 'true'
    await settle()
    expect(covered).toHaveBeenCalledTimes(1)
    // In a popout window or the bars around the workspaces there is none to cover it.
    expect(() => { watchCovered(document.body, covered).dispose(); watchCovered(null, covered).dispose() }).not.toThrow()
  })

  it('closes SSIS Studio\'s execution target menu with it', async () => {
    const root = createRoot(workspaceLayer().appendChild(document.createElement('div'))), nothing = () => {}
    cleanups.push(() => { act(() => root.unmount()) })
    act(() => root.render(createElement(RunBar, {
      status: 'idle', selectedCount: 0, pauseAtStart: false, outputOpen: false, errorCount: 0, warningCount: 0,
      onRunPackage: nothing, onRunSelected: nothing, onTogglePauseAtStart: nothing, onStop: nothing, onToggleOutput: nothing, onSelectTarget: nothing,
      executionTargets: { selectedTargetId: 'auto', resolvedTargetId: 'auto', targets: [] }
    })))
    const button = document.querySelector<HTMLElement>('[data-testid="ssis-target-selector-btn"]')!
    button.getBoundingClientRect = () => ({ width: 120, height: 24, left: 0, bottom: 24 }) as DOMRect
    act(() => button.click())
    expect(document.querySelector('[role="menu"][aria-label="Execution targets"]')).not.toBeNull()
    await act(async () => { document.querySelector<HTMLElement>('.workspace-layer')!.dataset.workspaceHidden = 'true'; await settle() })
    expect(document.querySelector('[role="menu"][aria-label="Execution targets"]')).toBeNull()
  })

  it('closes a header\'s menu of verbs with it', async () => {
    const root = createRoot(workspaceLayer().appendChild(document.createElement('div')))
    cleanups.push(() => { act(() => root.unmount()) })
    act(() => root.render(createElement(JobToolbarMenu, { label: 'More', items: [{ id: 'one', label: 'One', onSelect: () => {} }] })))
    const button = document.querySelector<HTMLElement>('.workspace-layer button')!
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    await act(async () => { document.querySelector<HTMLElement>('.workspace-layer')!.dataset.workspaceHidden = 'true'; await settle() })
    expect(button.getAttribute('aria-expanded')).toBe('false')
  })

  it('closes a popover of its own, which would be open again on return', async () => {
    const root = createRoot(workspaceLayer().appendChild(document.createElement('div')))
    cleanups.push(() => { act(() => root.unmount()) })
    act(() => root.render(createElement('div', { className: 'object-search-query' }, createElement(SearchPopover, { label: 'Search options', title: 'Search options', icon: 'settings-gear', children: null }))))
    const popover = document.querySelector<HTMLElement>('[popover]')!, matches = popover.matches.bind(popover)
    const button = document.querySelector<HTMLElement>('.object-search-query > button')!
    button.getBoundingClientRect = popover.parentElement!.getBoundingClientRect = () => ({ width: 120, height: 24, left: 0, right: 120, top: 0, bottom: 24 }) as DOMRect
    let open = true
    popover.matches = ((selector: string) => selector === ':popover-open' ? open : matches(selector)) as typeof popover.matches
    popover.hidePopover = vi.fn(() => { open = false })
    await act(async () => { popover.dispatchEvent(new Event('toggle')); await settle() })
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(open).toBe(true)
    await act(async () => { document.querySelector<HTMLElement>('.workspace-layer')!.dataset.workspaceHidden = 'true'; await settle() })
    expect(open).toBe(false)
  })

  it('is watched for wherever something is drawn there that is no modal dialog, or in a popover of its own', () => {
    const root = 'src/renderer/src'
    const drawn = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.tsx')).filter(file => {
      const source = readFileSync(join(root, file), 'utf8')
      return /createPortal\(| popover=/.test(source) && !source.includes('watchCovered(') && !/ aria-modal=(?!"false")|<ModalPortal|className="modal-backdrop/.test(source)
    }).map(file => file.replaceAll('\\', '/')).sort()
    expect(drawn).toEqual([
      // Drawn inside the workspace, which covers them with it.
      ...['dock/DockShell.tsx', 'editor-groups/WorkbenchEditorArea.tsx', 'grid/ResultsTabs.tsx', 'live/LiveChart.tsx', 'results/MessagesView.tsx'],
      // Shared by both workspaces: toasts, menus and the quick input (a key closes them first), a server dragged by the pointer, the hosts of modal dialogs and dialog windows.
      ...['App.tsx', 'editor-groups/ServerDropLayer.tsx', 'kit/ModalPortal.tsx', 'menus/MenuLayer.tsx', 'popouts/DialogWindow.tsx', 'quickinput/QuickInput.tsx'],
      // The status bar's, which it shows for their workspace only, or for both.
      ...['languages/IntelliSensePopover.tsx', 'results/MemoryIndicator.tsx'],
      // Watches its layer both ways: a pinned one is hidden there and comes back with its workspace (state-chip-popover.test.ts).
      'kit/StateChipPopover.tsx',
      // `PlanViewer` watches for its card.
      'plans/PlanHoverCard.tsx'
    ].sort())
  })
})
