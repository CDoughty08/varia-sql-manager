// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { GestureService } from '../src/renderer/src/core/gestures'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { DocumentTab } from '../src/renderer/src/editor-groups/SqlDocumentTab'
import TabRenameBox from '../src/renderer/src/TabRenameBox'
import { TabRenameService } from '../src/renderer/src/services/tab-rename'
import { documentFixture } from './fixtures/documents'
import { workbenchFixture } from './fixtures/workbench'

const cleanups: (() => void)[] = []
let frames: FrameRequestCallback[]
beforeEach(() => {
  frames = []
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length })
})
afterEach(async () => {
  await act(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })
  vi.unstubAllGlobals()
})

async function fixture(options: { focusBeforeStart?: 'none' | 'tab' | 'editor'; explicitReturn?: 'tab' } = {}) {
  const { documents } = documentFixture()
  const query = documents.create('Welcome', '', 'master'), service = new TabRenameService(documents)
  const host = document.createElement('div'), other = document.createElement('div'), editor = document.createElement('textarea')
  other.className = 'dv-tab'; other.tabIndex = 0; other.dataset.tabPanelId = 'orders'
  other.textContent = 'orders.sql'
  editor.setAttribute('aria-label', 'Query editor')
  document.body.append(host, other, editor)
  const root: Root = createRoot(host)
  function Host() {
    const renaming = useSyncExternalStore(service.subscribe, service.getSnapshot)
    return createElement('div', { className: 'dv-tab', tabIndex: 0, 'data-tab-panel-id': query.id },
      renaming.id ? createElement(TabRenameBox, { tabId: query.id, name: query.name, service }) : query.name)
  }
  await act(() => { root.render(createElement(Host)) })
  const tab = host.querySelector<HTMLElement>('.dv-tab')!
  if (options.focusBeforeStart === 'tab') tab.focus()
  else if (options.focusBeforeStart === 'editor') editor.focus()
  await act(() => { service.start(query.id, options.explicitReturn === 'tab' ? tab : undefined) })
  cleanups.push(() => { root.unmount(); host.remove(); other.remove(); editor.remove(); documents.dispose() })
  const input = host.querySelector<HTMLInputElement>('input')!
  expect(document.activeElement).toBe(input)
  const press = async (key: 'Enter' | 'Escape') => {
    input.value = 'Renamed'
    await act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
    expect(host.querySelector('input')).toBeNull()
  }
  const draw = async () => { await act(() => { frames.splice(0).forEach(callback => callback(0)) }) }
  return { documents, query, service, host, tab, other, editor, press, draw }
}

describe('inline tab rename focus', () => {
  it.each(['Enter', 'Escape'] as const)('returns focus to its tab after %s when no newer target took focus', async key => {
    const { documents, query, host, press, draw } = await fixture()
    await press(key)
    await draw()
    expect(document.activeElement).toBe(host.querySelector('.dv-tab'))
    expect(documents.get(query.id)?.name).toBe(key === 'Enter' ? 'Renamed' : 'Welcome')
  })
  it.each(['Enter', 'Escape'] as const)('returns focus to the editor after %s when started from the editor (palette)', async key => {
    const { documents, query, editor, press, draw } = await fixture({ focusBeforeStart: 'editor' })
    await press(key)
    await draw()
    expect(document.activeElement).toBe(editor)
    expect(documents.get(query.id)?.name).toBe(key === 'Enter' ? 'Renamed' : 'Welcome')
  })
  it.each(['Enter', 'Escape'] as const)('returns focus to the tab after %s when started from F2 on the focused tab', async key => {
    const { tab, press, draw } = await fixture({ focusBeforeStart: 'tab' })
    await press(key)
    await draw()
    expect(document.activeElement).toBe(tab)
  })
  it.each(['Enter', 'Escape'] as const)('returns focus to the tab after %s when started from double-click even if editor had focus', async key => {
    const { tab, press, draw } = await fixture({ focusBeforeStart: 'editor', explicitReturn: 'tab' })
    await press(key)
    await draw()
    expect(document.activeElement).toBe(tab)
  })
  it.each(['Enter', 'Escape'] as const)('does not steal focus from another tab reached before the %s refocus frame', async key => {
    const { other, press, draw } = await fixture({ focusBeforeStart: 'editor' })
    await press(key)
    other.focus()
    await draw()
    expect(document.activeElement).toBe(other)
  })
  it.each(['input', 'button'] as const)('does not steal focus from a newly focused %s after another tab is reached', async tag => {
    const { other, press, draw } = await fixture()
    await press('Enter')
    other.focus()
    const next = document.createElement(tag)
    if (tag === 'button') next.setAttribute('role', 'menuitem')
    other.append(next)
    next.focus()
    await draw()
    expect(document.activeElement).toBe(next)
  })
})

describe('query tab pin button focus', () => {
  it('keeps focus in the editor when clicking the pin button, and keeps focus on the tab when the tab had focus', async () => {
    const wf = workbenchFixture()
    const tab = wf.documents.create('SQLQuery1.sql', 'SELECT 1', 'master')
    const host = document.createElement('div')
    host.className = 'editor-groups-root'
    const groupsEl = document.createElement('div')
    groupsEl.className = 'editor-groups'
    const dvTab = document.createElement('div')
    dvTab.className = 'dv-tab'
    dvTab.tabIndex = 0
    const editor = document.createElement('textarea')
    groupsEl.append(dvTab)
    host.append(groupsEl, editor)
    document.body.append(host)
    const headerProps = {
      api: { id: tab.id, isVisible: true, onDidVisibilityChange: () => ({ dispose: () => {} }) },
      containerApi: { onDidLayoutChange: () => ({ dispose: () => {} }) }
    } as unknown as IDockviewPanelHeaderProps
    const theme = { getSnapshot: () => 0, subscribe: () => () => {}, accent: () => undefined }
    const tabRename = new TabRenameService(wf.documents)
    const workbench = { ...wf, theme, tabRename, gestures: new GestureService('win32') } as unknown as Workbench
    const root = createRoot(dvTab)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(DocumentTab, headerProps) }))
    })
    cleanups.push(() => { root.unmount(); host.remove(); wf.dispose() })

    const pinButton = dvTab.querySelector<HTMLButtonElement>('.tab-pin')!
    expect(pinButton).not.toBeNull()

    // Clicking Pin while the caret is in the editor prevents mousedown focus steal and leaves the editor focused.
    editor.focus()
    expect(document.activeElement).toBe(editor)
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      pinButton.dispatchEvent(down)
      pinButton.click()
    })
    expect(down.defaultPrevented).toBe(true)
    await act(async () => { frames.splice(0).forEach(cb => cb(0)) })
    expect(wf.documents.get(tab.id)?.pinned).toBe(true)
    expect(document.activeElement).toBe(editor)

    // Clicking Pin while the tab itself holds focus does not prevent mousedown focus and returns focus to the tab after unpinning.
    dvTab.focus()
    const tabDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => {
      pinButton.dispatchEvent(tabDown)
      pinButton.click()
    })
    expect(tabDown.defaultPrevented).toBe(false)
    await act(async () => { frames.splice(0).forEach(cb => cb(0)) })
    expect(wf.documents.get(tab.id)?.pinned).toBe(false)
    expect(document.activeElement).toBe(dvTab)
  })
})
