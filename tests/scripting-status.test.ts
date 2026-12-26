// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ScriptingStatus from '../src/renderer/src/scripting/ScriptingStatus'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); document.body.replaceChildren() })

it('turns one spinner while anything runs, and none beside a notice or while a request is still quick', async () => {
  const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
  cleanups.push(() => act(() => root.unmount()))
  const show = async (scripting: object, stateJobs: readonly object[] = []) => {
    const store = (snapshot: object) => ({ getSnapshot: () => snapshot, subscribe: () => () => {} })
    const workbench = { scripting: store({ jobs: [], notice: undefined, ...scripting }), actions: store({ jobs: stateJobs }), documents: {} } as unknown as Workbench
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ScriptingStatus) })))
    const status = container.querySelector('[role="status"]')!
    return [status.textContent, status.querySelectorAll('[data-icon="loading"].codicon-modifier-spin').length, status.firstElementChild?.getAttribute('data-icon') ?? null]
  }
  const job = { id: 'a', label: 'dbo.Slow', visible: true }, rename = { id: 'r', verb: 'rename', label: 'dbo.Orders', newName: 'Orders2', stopping: false, visible: true }
  expect(await show({ jobs: [{ ...job, visible: false }] })).toEqual(['', 0, null])
  expect(await show({ jobs: [job] })).toEqual(['Scripting dbo.Slow…Cancel', 1, 'loading'])
  expect(await show({}, [rename])).toEqual(['Renaming dbo.Orders to Orders2…Stop', 1, 'loading'])
  expect(await show({ jobs: [job] }, [rename])).toEqual(['Renaming dbo.Orders to Orders2…StopScripting dbo.Slow…Cancel', 1, 'loading'])
  expect(await show({ notice: { id: 1, text: 'Scripting canceled.' } })).toEqual(['Scripting canceled.', 0, null])
})
