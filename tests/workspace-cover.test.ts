// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { watchCovered } from '../src/renderer/src/core/windows'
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

  it('watches for it wherever a menu or popover drawn there closes on a press outside', () => {
    const root = 'src/renderer/src'
    const drawn = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.tsx')).filter(file => {
      const source = readFileSync(join(root, file), 'utf8')
      return source.includes('createPortal(') && source.includes("addEventListener('pointerdown'") && !source.includes('watchCovered(')
    }).map(file => file.replaceAll('\\', '/')).sort()
    // Tab stacks go with their editor area; the last two open from the status bar, which shows them for their workspace only, or for both.
    expect(drawn).toEqual(['editor-groups/TabShelves.tsx', 'languages/IntelliSensePopover.tsx', 'results/MemoryIndicator.tsx'])
  })
})
