// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import ProcessesPane from '../src/renderer/src/activity/panes/ProcessesPane'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

describe('ProcessesPane Clear filters', () => {
  it('prevents mousedown blur-commit and clears an uncommitted filter draft without sending a stray filter update', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.connect(connectionInfo('c1'))
    const id = fixture.activity.open('c1')
    const state = fixture.activity.get(id)!
    const view = fixture.liveViews.last
    const handle = view.handle
    const snapshot = handle.getSnapshot()

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(ProcessesPane, { state, handle, snapshot, facts: { facets: {}, status: {} }, labelledBy: 'processes-heading' })
      }))
    })
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })

    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!
    const clearBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Clear filters"]')!
    expect(clearBtn.disabled).toBe(true)

    await act(async () => {
      input.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'uncommitted-login')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(clearBtn.disabled).toBe(false)
    expect(fixture.activity.get(id)?.processes.text).toBe('')

    const setArgsSpy = vi.spyOn(handle, 'setArgs')
    const mousedown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      clearBtn.dispatchEvent(mousedown)
      clearBtn.click()
    })
    expect(mousedown.defaultPrevented).toBe(true)
    expect(input.value).toBe('')
    expect(fixture.activity.get(id)?.processes.text).toBe('')
    expect(setArgsSpy).not.toHaveBeenCalled()
    expect(clearBtn.disabled).toBe(true)
  })
})
