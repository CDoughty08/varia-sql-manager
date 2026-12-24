// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import QuerySplit from '../src/renderer/src/results/QuerySplit'
import { workbenchFixture } from './fixtures/workbench'

vi.mock('../src/renderer/src/results/OutputPane', () => ({ default: () => createElement('section', { 'data-output-panel': 'results' }), OutputAnnouncer: () => null }))
vi.mock('../src/renderer/src/query-prompts', () => ({ QueryPrompts: () => null, useQueryPromptWaiting: () => undefined }))

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

it('draws the output of a tab shown again after the tab itself, in a task of its own, and takes it away with the tab', async () => {
  const f = workbenchFixture(), host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  cleanups.push(() => { flushSync(() => root.unmount()); host.remove(); f.dispose() })
  const tabId = f.documents.create('query.sql', 'SELECT 1', 'master').id
  f.output.show(tabId)
  // flushSync renders what a key press's task does; whatever React leaves for later tasks is not there when it returns.
  const render = (visible: boolean) => flushSync(() => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench,
    children: createElement(QuerySplit, { tabId, visible, cross: false, activate: () => {}, children: createElement('div', { className: 'editor-container' }) }) })))
  const slot = () => host.querySelector('.query-output-slot'), pane = () => host.querySelector('[data-output-panel]')
  render(false)
  expect(slot()).not.toBeNull()
  expect(pane()).toBeNull()
  render(true)
  // The slot keeps the output's size, so the editor does not resize when the pane arrives.
  expect(slot()).not.toBeNull()
  expect(pane()).toBeNull()
  await vi.waitFor(() => expect(pane()).not.toBeNull())
  render(false)
  expect(pane()).toBeNull()
})
