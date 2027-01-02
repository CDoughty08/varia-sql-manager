// @vitest-environment happy-dom
import { act, createElement, Fragment, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { useServiceSelector, WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import QueryBar from '../src/renderer/src/QueryBar'
import ConnectedOpenTransactionChip from '../src/renderer/src/OpenTransactionPopover'
import StandardToolbar from '../src/renderer/src/ShellToolbar'
import { keepFocusOnChrome } from '../src/renderer/src/core/keep-focus'
import { windows } from '../src/renderer/src/core/windows'
import QuerySplit from '../src/renderer/src/results/QuerySplit'
import QueryStatusBar from '../src/renderer/src/QueryStatusBar'
import { DocumentTab } from '../src/renderer/src/editor-groups/EditorArea'
import { useSqlTabMarks } from '../src/renderer/src/editor-groups/SqlDocumentTab'
import { EditorStatusService } from '../src/renderer/src/services/editor-status'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { TargetService } from '../src/renderer/src/services/targets'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { connectionTargetOptions } from '../src/shared/connection-targets'
import { CostPromptService } from '../src/renderer/src/services/bigquery-cost-prompt'
import { stylesheetRules } from './fixtures/css-rules'
import { deferred } from './fixtures/documents'
import { connectionInfo, connectionOptions, queryOutput, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(clean => clean())
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function fixture() {
  const value = workbenchFixture({ platform: 'win32' })
  const registry = new ConnectionTargetService()
  const targets = new TargetService(value.documents, value.queries, value.connections, value.files, registry)
  const theme = { subscribe: () => () => {}, getSnapshot: () => 0, accent: (color: string | undefined) => color ? `var(--varia-connection-${color})` : undefined }
  const editorStatus = new EditorStatusService(callback => callback())
  const tabRename = new SnapshotStore({ id: '' })
  const menuTargets = { register: () => ({ dispose: () => {} }) }
  const gestures = { matches: () => false }
  const emptyEstimates = new Map()
  const bigQueryCost = { getSnapshot: () => emptyEstimates, subscribe: () => () => {}, status: () => undefined, asksAboveThreshold: () => true }
  cleanups.push(value.dispose, () => editorStatus.dispose())
  value.api.push(readyBackend())
  const costPrompts = new CostPromptService()
  cleanups.push(() => costPrompts.dispose())
  const workbench = { ...value, targets, theme, editorStatus, tabRename, menuTargets, gestures, bigQueryCost, costPrompts } as unknown as Workbench
  const mount = async (element: ReactElement) => {
    // In a Dockview tab, which carries the tab's tooltip and description.
    const host = document.createElement('div')
    host.className = 'dv-tab'
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: element })) })
    return {
      host,
      rerender: async (next: ReactElement) => { await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: next })) }) }
    }
  }
  return { ...value, targets, registry, editorStatus, workbench, mount, costPrompts }
}

function tabProps(id: string): IDockviewPanelHeaderProps {
  return {
    api: {
      id,
      isVisible: true,
      location: { type: 'grid' },
      onDidVisibilityChange: () => ({ dispose: () => {} })
    },
    containerApi: {
      onDidLayoutChange: () => ({ dispose: () => {} })
    }
  } as unknown as IDockviewPanelHeaderProps
}

describe('split-group QueryBar activation & focus', () => {
  it('activates an inactive split group and returns focus to its editor on button click while targeting that tab', async () => {
    const { connections, documents, commands, mount } = fixture()
    connections.add({ ...connectionInfo('prod'), color: 'red', displayName: 'Production ERP' }, { ...connectionOptions, color: 'red', displayName: 'Production ERP', environment: 'Production' })
    connections.add({ ...connectionInfo('stg'), color: 'blue', displayName: 'Staging Analytics' }, { ...connectionOptions, server: 'stg.example', color: 'blue', displayName: 'Staging Analytics', environment: 'Staging' })
    const q1 = documents.create('q1.sql', 'SELECT 1', 'AppData', 'prod')
    const q2 = documents.create('q2.sql', 'SELECT 2', 'AnalyticsStg', 'stg')
    documents.activate(q1.id)

    const onActivate2 = vi.fn(() => documents.activate(q2.id))
    const focusSpy = vi.spyOn(documents, 'focusActive')
    const executeSpy = vi.spyOn(commands, 'execute')

    const { host } = await mount(createElement('div', null,
      createElement(QueryBar, { tabId: q1.id }),
      createElement(QueryBar, { tabId: q2.id, onActivate: onActivate2 })
    ))

    const bars = host.querySelectorAll<HTMLElement>('[data-query-bar]')
    expect(bars).toHaveLength(2)
    // Open the unified Plan ▾ menu in the inactive split group's QueryBar via pointer click and choose Include Actual Plan.
    const planTrigger2 = bars[1].querySelector<HTMLButtonElement>('button.plan-menu-trigger')!
    await act(async () => { planTrigger2.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    const menu = document.body.querySelector<HTMLElement>('[role="menu"][aria-label="Execution Plan Options"]')!
    expect(menu).not.toBeNull()
    const actualItem = menu.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"][aria-label="Include Actual Plan"]')!
    await act(async () => { actualItem.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })

    expect(onActivate2).toHaveBeenCalledTimes(1)
    expect(documents.active?.id).toBe(q2.id)
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(executeSpy).toHaveBeenCalledWith('query.includeActualPlan', expect.objectContaining({ tabId: q2.id }), 'toolbar')
    expect(documents.get(q2.id)?.includeActualPlan).toBe(true)
    expect(documents.get(q1.id)?.includeActualPlan).toBeFalsy()
    expect(bars[1].querySelector<HTMLButtonElement>('button.plan-menu-trigger')?.getAttribute('aria-label')).toBe('Actual Plan')
    expect(bars[0].querySelector<HTMLButtonElement>('button.plan-menu-trigger')?.getAttribute('aria-label')).toBe('Plan')
  })

  it('activates an inactive split group on keyboard focus without stealing focus away from the bar', async () => {
    const { connections, documents, mount } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const q1 = documents.create('q1.sql', 'SELECT 1', 'master', 'a')
    const q2 = documents.create('q2.sql', 'SELECT 2', 'master', 'a')
    documents.activate(q1.id)

    const onActivate2 = vi.fn(() => documents.activate(q2.id))
    const focusSpy = vi.spyOn(documents, 'focusActive')

    const { host } = await mount(createElement(QueryBar, { tabId: q2.id, onActivate: onActivate2 }))
    const executeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Execute"]')!
    await act(async () => { executeBtn.focus() })

    expect(onActivate2).toHaveBeenCalledTimes(1)
    expect(documents.active?.id).toBe(q2.id)
    expect(focusSpy).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(executeBtn)
  })
})

describe('unified Plan menu & morphing Execute/Cancel', () => {
  it('toggles Actual Plan, Live Plan and Estimated Plan via the unified Plan menu with full keyboard accessibility', async () => {
    const { connections, documents, commands, mount } = fixture()
    connections.add(connectionInfo('prod'), connectionOptions)
    const doc = documents.create('plan.sql', 'SELECT 1', 'master', 'prod')
    const executeSpy = vi.spyOn(commands, 'execute')

    const { host } = await mount(createElement(QueryBar, { tabId: doc.id }))
    const trigger = () => host.querySelector<HTMLButtonElement>('button.plan-menu-trigger')!
    const menu = () => document.body.querySelector<HTMLElement>('[role="menu"][aria-label="Execution Plan Options"]')

    expect(trigger().getAttribute('aria-label')).toBe('Plan')
    expect(trigger().getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    expect(trigger().hasAttribute('data-active')).toBe(false)
    expect(menu()).toBeNull()

    // Keyboard: ArrowDown opens the popover and focuses the first enabled menu item.
    await act(async () => { trigger().focus() })
    await act(async () => { trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    const openMenu = menu()!
    expect(openMenu).not.toBeNull()
    const items = [...openMenu.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"], [role="menuitem"]')]
    expect(items.map(item => item.getAttribute('aria-label'))).toEqual(['Include Actual Plan', 'Include Live Plan', 'Display Estimated Plan'])
    expect(openMenu.querySelector('[role="separator"]')).not.toBeNull()
    expect(document.activeElement).toBe(items[0])

    // ArrowDown, End, Home navigate within the menu; Escape closes it and returns focus to the trigger.
    await act(async () => { items[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(document.activeElement).toBe(items[1])
    await act(async () => { items[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
    expect(document.activeElement).toBe(items[2])
    await act(async () => { items[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })) })
    expect(document.activeElement).toBe(items[0])
    await act(async () => { items[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(menu()).toBeNull()
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger())

    // Toggle Actual Plan on -> trigger reads "Actual Plan" with data-active and execution-plan-actual icon.
    await act(async () => { trigger().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    await act(async () => { menu()!.querySelector<HTMLButtonElement>('[aria-label="Include Actual Plan"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    expect(menu()).toBeNull()
    expect(trigger().getAttribute('aria-label')).toBe('Actual Plan')
    expect(trigger().hasAttribute('data-active')).toBe(true)
    expect(trigger().querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('execution-plan-actual')

    // Toggle Live Plan on too -> trigger reads "Actual + Live" with execution-plan-live icon.
    await act(async () => { trigger().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    expect(menu()!.querySelector('[aria-label="Include Actual Plan"]')?.getAttribute('aria-checked')).toBe('true')
    await act(async () => { menu()!.querySelector<HTMLButtonElement>('[aria-label="Include Live Plan"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    expect(trigger().getAttribute('aria-label')).toBe('Actual + Live')
    expect(trigger().querySelector('[data-icon]')?.getAttribute('data-icon')).toBe('execution-plan-live')

    // Toggle Actual Plan off -> trigger reads "Live Plan".
    await act(async () => { trigger().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    await act(async () => { menu()!.querySelector<HTMLButtonElement>('[aria-label="Include Actual Plan"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    expect(trigger().getAttribute('aria-label')).toBe('Live Plan')

    // Trigger Display Estimated Plan from the menu -> executes query.estimatePlan for this tab.
    await act(async () => { trigger().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    await act(async () => { menu()!.querySelector<HTMLButtonElement>('[aria-label="Display Estimated Plan"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    expect(executeSpy).toHaveBeenCalledWith('query.estimatePlan', expect.objectContaining({ tabId: doc.id }), 'toolbar')

    // Outside pointerdown dismisses the open popover.
    await act(async () => { trigger().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    expect(menu()).not.toBeNull()
    await act(async () => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    expect(menu()).toBeNull()

    // So does the other workspace covering this one, by a key that presses nothing.
    host.classList.add('workspace-layer')
    await act(async () => { trigger().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    expect(menu()).not.toBeNull()
    await act(async () => { host.dataset.workspaceHidden = 'true'; await new Promise(resolve => { setTimeout(resolve) }) })
    expect(menu()).toBeNull()
  })

  it('gives focus to the query after a Plan choice by key and after unlocking the tab', async () => {
    const { connections, documents, queries, mount } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const q = documents.create('q.sql', 'SELECT 1', 'master', 'a')
    documents.update(q.id, { readOnlyLock: true })
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [q.id]: { readOnlyBlocked: { statements: [{ line: 1, message: 'DELETE is blocked', dialect: 'sqlserver' }] } } } as never)
    const focusSpy = vi.spyOn(documents, 'focusActive')
    const { host } = await mount(createElement(QueryBar, { tabId: q.id }))

    const trigger = host.querySelector<HTMLButtonElement>('button.plan-menu-trigger')!
    await act(async () => { trigger.focus(); trigger.click() })
    focusSpy.mockClear()
    // A click without a pointer is what Enter and Space send.
    await act(async () => { document.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"][aria-label="Include Actual Plan"]')!.click() })
    expect(documents.get(q.id)?.includeActualPlan).toBe(true)
    expect(focusSpy).toHaveBeenCalledOnce()

    await act(async () => { host.querySelector<HTMLButtonElement>('button.query-lock-button')!.click() })
    const unlock = [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent!.trim() === 'Unlock Tab for Writes')!
    const press = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
    unlock.dispatchEvent(press)
    expect(press.defaultPrevented).toBe(true)
    focusSpy.mockClear()
    await act(async () => { unlock.click() })
    expect(documents.get(q.id)?.readOnlyLock).toBeFalsy()
    expect(focusSpy).toHaveBeenCalledOnce()
  })

  it('moves by arrow keys in the order drawn, with the open transaction\'s chip after the buttons in a narrow bar', async () => {
    const { connections, documents, queries, mount } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const q = documents.create('q.sql', 'BEGIN TRAN', 'master', 'a')
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [q.id]: { transaction: { connectionId: 'a', tranCount: 1, tranState: 'open', xactState: 'committable', tranOpenedAt: Date.now() } } })
    const { host } = await mount(createElement(QueryBar, { tabId: q.id }))
    const chip = host.querySelector<HTMLButtonElement>('button.query-txn-chip')!, order = [...host.querySelectorAll<HTMLElement>('.query-bar button, .query-bar select')]
    const name = (element: Element | null) => element?.getAttribute('aria-label')?.replace(/ \(.*| ·.*/, '')
    const arrow = async (from: HTMLElement) => { await act(async () => { from.focus(); from.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })) }); return name(document.activeElement) }
    const place = (drawn: readonly HTMLElement[]) => { drawn.forEach((element, index) => { vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ left: index * 30 } as DOMRect) }) }
    place(order)
    expect([await arrow(order[0]!), await arrow(chip)]).toEqual(['Open transaction', 'Parse'])
    const lock = host.querySelector<HTMLButtonElement>('button.query-lock-button')!, buttons = order.filter(element => element !== chip)
    buttons.splice(buttons.indexOf(lock) + 1, 0, chip)
    place(buttons)
    expect([await arrow(order[0]!), await arrow(lock), await arrow(chip)]).toEqual(['Parse', 'Open transaction', 'Query Server'])
  })

  it('gives focus to the query once Roll Back from its open transaction\'s popover is done, in its own window', async () => {
    const { connections, documents, queries, mount } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const q = documents.create('q.sql', 'BEGIN TRAN', 'master', 'a')
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [q.id]: { transaction: { connectionId: 'a', tranCount: 1, tranState: 'open', xactState: 'committable', tranOpenedAt: Date.now() } } })
    vi.spyOn(queries, 'inspectTransaction').mockResolvedValue(undefined)
    let done!: () => void
    const action = vi.spyOn(queries, 'executeTransactionAction').mockImplementation(() => new Promise(resolve => { done = () => { resolve(undefined) } }))
    const { host } = await mount(createElement('div', null, createElement(QueryBar, { tabId: q.id }), createElement('textarea')))
    const query = host.querySelector('textarea')!, raise = vi.spyOn(window, 'focus')
    vi.spyOn(documents, 'editorOf').mockImplementation(id => id === q.id ? { getContainerDomNode: () => query, focus: () => { query.focus() } } as never : undefined)
    const rollBack = async () => {
      await act(async () => { host.querySelector<HTMLButtonElement>('button.query-txn-chip')!.click() })
      const button = [...document.querySelectorAll<HTMLButtonElement>('.query-txn-actions button')].find(item => item.textContent!.trim() === 'Roll Back')!
      await act(async () => { button.focus(); button.click() })
      expect(action).toHaveBeenLastCalledWith(q.id, 'rollback')
    }
    await rollBack()
    await act(async () => { done() })
    expect(document.activeElement).toBe(query)

    // The query waits behind its own prompt by then: the prompt has the focus, never the editor under it.
    await rollBack()
    const around = document.createElement('div'), split = document.createElement('div')
    split.className = 'query-split'
    split.inert = true
    around.innerHTML = '<div class="document-prompt-layer"><button data-prompt-focus></button></div>'
    query.replaceWith(around)
    split.append(query)
    around.prepend(split)
    const focusEditor = vi.spyOn(query, 'focus')
    await act(async () => { done() })
    expect(document.activeElement).toBe(around.querySelector('[data-prompt-focus]'))
    expect(focusEditor).not.toHaveBeenCalled()
    focusEditor.mockRestore()
    around.replaceWith(query)

    // The user is typing in another window by the time it is done: this one stays behind, and has the query as they return.
    query.blur()
    await rollBack()
    const active = vi.spyOn(windows, 'active').mockReturnValue({} as Window)
    // Another query is the active one there.
    vi.spyOn(documents, 'getSnapshot').mockReturnValue({ ...documents.getSnapshot(), activeId: 'elsewhere' })
    const focusActive = vi.spyOn(documents, 'focusActive')
    raise.mockClear()
    await act(async () => { done() })
    expect(document.activeElement).not.toBe(query)
    active.mockRestore()
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(document.activeElement).toBe(query)
    expect([raise.mock.calls.length, focusActive.mock.calls.length]).toEqual([0, 0])
  })

  it('changes only the color of the Read-Only button when it blocks a run', async () => {
    const { connections, documents, queries, mount } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const q = documents.create('q.sql', 'UPDATE t SET a = 1', 'master', 'a')
    documents.update(q.id, { readOnlyLock: true })
    const { host } = await mount(createElement(QueryBar, { tabId: q.id }))
    const button = () => host.querySelector<HTMLButtonElement>('button.query-lock-button')!
    const resting = button().className.split(' '), content = button().innerHTML
    const statement = { category: 'dmlUnscoped' as const, kind: 'UPDATE', startLine: 1, startColumn: 1, endLine: 1, endColumn: 9, batchNumber: 1, tempOnly: false, readOnlyAllowed: false, summary: 'UPDATE', readOnlyReason: 'UPDATE is blocked.' }
    await act(async () => { queries.setReadOnlyBlocked(q.id, [statement], statement.readOnlyReason, true) })
    expect(button().hasAttribute('data-blocked')).toBe(true)
    // A toolbar button before and after: a status chip has a smaller icon and less padding.
    expect(button().className.split(' ').filter(name => !resting.includes(name))).toEqual(['state-button-trigger'])
    expect(resting.filter(name => !button().classList.contains(name))).toEqual([])
    expect(button().innerHTML).toBe(content)
    const sizes = /^(?:padding|margin|border-width|border|width|min-width|height|font-size|font-weight|gap)/
    expect(stylesheetRules().filter(rule => /state-button-trigger|\[data-blocked\]/.test(rule.selector)).flatMap(rule => rule.declarations).filter(item => sizes.test(item.property) && item.property !== 'border-color')).toEqual([])
  })

  it('names the blocked statement at the caret, and its place among them, as Next moves on', async () => {
    const { connections, documents, queries, mount } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const q = documents.create('q.sql', 'SELECT 1;\nUPDATE t SET a = 1;\nDELETE t;', 'master', 'a')
    documents.update(q.id, { readOnlyLock: true })
    const statement = (kind: string, line: number) => ({
      category: 'dmlUnscoped' as const, kind, startLine: line, startColumn: 1, endLine: line, endColumn: 9, batchNumber: 1, tempOnly: false, readOnlyAllowed: false,
      summary: kind, readOnlyReason: `${kind} is not allowed in Read-Only mode.`
    })
    const revealed = vi.spyOn(documents, 'revealLine').mockReturnValue(true)
    await mount(createElement(QueryBar, { tabId: q.id }))
    const said = () => document.querySelector('.safety-readonly-popover-copy')!.textContent
    const next = () => act(async () => { [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Next blocked statement')!.click() })
    const statements = [statement('UPDATE', 2), statement('DELETE', 3)]
    await act(async () => { queries.setReadOnlyBlocked(q.id, statements, statements[0].readOnlyReason, true) })
    expect(said()).toContain('UPDATE is not allowed in Read-Only mode.Line 2, 1 of 2')
    // Refusing the run put the caret on the first, so Next goes to the second, then round.
    await next()
    expect(said()).toContain('DELETE is not allowed in Read-Only mode.Line 3, 2 of 2')
    await next()
    expect(said()).toContain('UPDATE is not allowed in Read-Only mode.Line 2, 1 of 2')
    expect(revealed.mock.calls.map(call => call[1])).toEqual([3, 2])
    await act(async () => { queries.setReadOnlyBlocked(q.id, statements.slice(1), statements[1].readOnlyReason, true) })
    expect(said()).toBe('Blocked in Read-Only modeDELETE is not allowed in Read-Only mode.')
    expect(readFileSync('src/renderer/src/styles.css', 'utf8')).toMatch(/\.safety-readonly-popover-copy small \{\s+font-size: var\(--varia-size-xs\);/)
  })

  it('keeps focus in the query through a press on a blank part of its bar, and moves it there from another group', async () => {
    const { connections, documents, mount } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const q1 = documents.create('q1.sql', 'SELECT 1', 'master', 'a'), q2 = documents.create('q2.sql', 'SELECT 2', 'master', 'a')
    documents.activate(q1.id)
    const onActivate = vi.fn(() => documents.activate(q2.id)), focusSpy = vi.spyOn(documents, 'focusActive')
    const { host } = await mount(createElement('div', null, createElement(QueryBar, { tabId: q1.id }), createElement(QueryBar, { tabId: q2.id, onActivate })))
    const bars = host.querySelectorAll<HTMLElement>('[data-query-bar]')
    const guard = keepFocusOnChrome(window)
    cleanups.push(() => guard.dispose())
    const press = async (element: Element) => {
      const event = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
      await act(async () => { element.dispatchEvent(event) })
      return event.defaultPrevented
    }
    expect(await press(bars[0].querySelector('.query-scope-text')!)).toBe(true)
    expect(focusSpy).not.toHaveBeenCalled()
    expect(await press(bars[1])).toBe(true)
    expect(onActivate).toHaveBeenCalledOnce()
    expect(documents.getSnapshot().activeId).toBe(q2.id)
    // A list opens on its press, which must reach it.
    expect(await press(bars[1].querySelector('select')!)).toBe(false)
    // A button of another group's bar makes that query active as it is pressed, so the keyboard goes there with it.
    for (const name of ['Execute', 'Read-Only Lock (Off)']) {
      documents.activate(q1.id)
      focusSpy.mockClear()
      expect(await press(bars[1].querySelector(`button[aria-label="${name}"]`)!), name).toBe(true)
      expect([documents.getSnapshot().activeId, focusSpy.mock.calls.length], name).toEqual([q2.id, 1])
    }
    focusSpy.mockClear()
    await press(bars[1].querySelector('button[aria-label="Execute"]')!)
    expect(focusSpy).not.toHaveBeenCalled()
  })

  it('moves the keyboard to another group\'s query as its output divider is pressed, and leaves it alone in the active one', async () => {
    const { documents, workbench, mount } = fixture()
    const q1 = documents.create('q1.sql', 'SELECT 1', 'master'), q2 = documents.create('q2.sql', 'SELECT 2', 'master')
    documents.activate(q1.id)
    const shown = { shown: true, visible: false, position: 'below', available: [] }
    Object.assign(workbench, { output: { subscribe: () => () => {}, getSnapshot: () => 0, get: () => shown, split: () => undefined, mount: () => () => {} } })
    const focusSpy = vi.spyOn(documents, 'focusActive')
    const { host } = await mount(createElement(QuerySplit, { tabId: q2.id, visible: false, cross: false, activate: () => documents.activate(q2.id), children: null }))
    const press = () => act(async () => { host.querySelector('.output-sash')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true })) })
    await press()
    expect([documents.getSnapshot().activeId, focusSpy.mock.calls.length]).toEqual([q2.id, 1])
    await press()
    expect(focusSpy).toHaveBeenCalledOnce()
  })

  it('shows a quiet Cancel, without a time, until the prompt before a run is answered', async () => {
    const { connections, documents, queries, costPrompts, mount } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const q = documents.create('q.sql', 'SELECT 1', 'master', 'a')
    const running = { queryId: 'run-1', connectionId: 'a', startedAt: 1 }
    const snapshot = vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [q.id]: { running: { ...running, gated: true } } })
    vi.spyOn(queries, 'isRunning').mockReturnValue(true)
    const answer = new AbortController()
    void costPrompts.ask({ prompt: { kind: 'threshold', bytes: 2 ** 34 }, connection: 'Warehouse', thresholdBytes: 2 ** 30, prices: true, tabId: q.id }, answer.signal)
    const { host, rerender } = await mount(createElement(QueryBar, { tabId: q.id }))
    const cancel = () => host.querySelector<HTMLButtonElement>('button[aria-label="Cancel"]')!
    expect(cancel().dataset.waiting).toBe('')
    expect(cancel().title).toContain('Waiting for cost confirmation')
    expect(cancel().querySelector('.query-run-face .query-elapsed')).toBeNull()
    // The same prompt beside a run that was sent leaves it running.
    snapshot.mockReturnValue({ [q.id]: { running } })
    await rerender(createElement(QueryBar, { tabId: q.id }))
    expect(cancel().dataset.waiting).toBeUndefined()
    expect(cancel().querySelector('.query-run-face .query-elapsed')).not.toBeNull()
    answer.abort()
  })

  it.each([1, 0, 'unchecked'] as const)('shows a quiet SQL Server mark and checks the session only on request (%s)', async count => {
    const { connections, documents, queries, commands, api, sessionStates, mount } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const q = documents.create('q.sql', 'BEGIN TRAN', 'master', 'a')
    api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, spid: 64, tranCount: 0, tranState: 'unknown', xactState: 'unknown' } })
    await queries.execute(q.id)
    sessionStates.set(q.id, count)
    const checked = deferred<void>(), editor = document.body.appendChild(document.createElement('textarea'))
    if (count === 0) {
      vi.spyOn(documents, 'editorOf').mockImplementation(id => id === q.id ? { getContainerDomNode: () => editor, focus: () => editor.focus() } as never : undefined)
      api.querySessionState.mockImplementationOnce(async () => {
        await checked.promise
        return { ok: true, value: { transactionCount: 0, checked: true } }
      })
    }
    const { host } = await mount(createElement(Fragment, null,
      createElement(ConnectedOpenTransactionChip, { tabId: q.id, placement: 'below' }),
      createElement(ConnectedOpenTransactionChip, { tabId: q.id, placement: 'above', variant: 'status' })))
    const marks = () => [...host.querySelectorAll<HTMLButtonElement>('.query-txn-chip')]
    expect(marks().map(button => [button.textContent, button.dataset.tone])).toEqual([['TXN (?)', 'info'], ['TXN (?)', 'info']])
    expect(api.querySessionState).not.toHaveBeenCalled()
    expect(commands.isEnabled('query.commitTransaction')).toBe(false)
    await act(async () => {
      const button = marks()[count === 1 ? 0 : 1]
      button.focus()
      button.click()
    })
    expect(api.querySessionState).toHaveBeenCalledExactlyOnceWith(q.id, { inspectXactState: true })
    if (count === 0) {
      expect(document.querySelector('.query-txn-popover')?.contains(document.activeElement)).toBe(true)
      await act(async () => { checked.resolve() })
      expect(document.activeElement).toBe(editor)
      expect(marks()).toHaveLength(0)
      expect(document.querySelector('.query-txn-popover')).toBeNull()
      return
    }
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.query-txn-actions button')]
    expect(buttons.some(button => button.textContent === 'Commit')).toBe(count === 1)
    expect(buttons.some(button => button.textContent === 'Roll Back')).toBe(count === 1)
    expect(marks().every(button => button.textContent?.includes(count === 1 ? 'TXN (1)' : 'TXN (?)'))).toBe(true)
    const execute = vi.spyOn(commands, 'execute')
    await act(async () => { buttons.find(button => button.textContent === 'Transaction Probe Settings…')!.click() })
    expect(execute).toHaveBeenCalledWith('preferences.options', { setting: 'queryExecution.sqlServer.openTransactionFallbackProbe' }, 'toolbar')
  })

  it('offers to end the BigQuery session after a refused rollback, honoring Cancel and the confirmed Fresh each run switch', async () => {
    const { connections, documents, queries, api, sessionStates, mount } = fixture()
    connections.add({ ...connectionInfo('bq'), providerId: 'bigquery' }, connectionOptions)
    const q = documents.create('q.sql', 'BEGIN TRANSACTION', 'sales', 'bq')
    documents.update(q.id, { bigQueryMode: 'session' })
    api.execute.mockResolvedValueOnce({ ok: true, value: { ...queryOutput, status: 'failed', tranCount: 0, tranState: 'unknown',
      xactState: 'unknown', bigQuerySession: { tempTables: [], tempTableCount: 0, transaction: 'unknown' } } })
    await queries.execute(q.id)
    sessionStates.set(q.id, 'unchecked')
    const refusal = 'Transaction control statement ROLLBACK requires an active transaction.'
    Object.assign(api, { transactionAction: vi.fn(async () => ({ ok: false, code: 'SQL_ERROR', error: refusal })) })
    const { host } = await mount(createElement(ConnectedOpenTransactionChip, { tabId: q.id, placement: 'above', variant: 'status' }))
    const open = () => act(async () => { host.querySelector<HTMLButtonElement>('.query-txn-chip')!.click() })
    const click = (label: string) => act(async () => { [...document.querySelectorAll<HTMLButtonElement>('.query-txn-actions button')].find(button => button.textContent === label)!.click() })
    await open()
    await click('Roll Back')
    expect(document.querySelector('.query-txn-error')?.textContent).toContain(refusal)
    expect(document.querySelector('.query-txn-note')?.textContent).toContain('Fresh each run')
    await click('End Session…')
    expect(api.confirmSessions).toHaveBeenCalledWith(expect.objectContaining({ action: 'freshMode' }))
    expect(api.closeQuerySession).not.toHaveBeenCalled()
    expect(documents.get(q.id)?.bigQueryMode).toBe('session')
    api.confirmSessions.mockResolvedValueOnce({ ok: true, value: 'rollback' })
    await open()
    await click('End Session…')
    expect(api.closeQuerySession).toHaveBeenCalledExactlyOnceWith(q.id, { transaction: 'rollback' })
    expect(documents.get(q.id)?.bigQueryMode).toBe('fresh')
    expect(host.querySelector('.query-txn-chip')).toBeNull()
  })

  it('shows a time that only goes up, from when the query is sent, however long its safety check and dry run take', async () => {
    vi.useFakeTimers()
    try {
      const { connections, documents, queries, api, workbench, mount } = fixture()
      Object.assign(workbench, { bigQueryCostHygiene: new SnapshotStore(new Map()) })
      connections.add({ ...connectionInfo('bq'), providerId: 'bigquery' }, connectionOptions)
      const q = documents.create('q.sql', 'SELECT 1', 'sales', 'bq')
      let checked!: (result: { allowed: true }) => void, estimated!: (run: boolean) => void
      queries.setSafetyGate(() => new Promise(resolve => { checked = resolve }))
      queries.setCostGate(() => new Promise(resolve => { estimated = resolve }))
      const execute = vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => {}))
      const { host } = await mount(createElement(QueryBar, { tabId: q.id }))
      const cancel = () => host.querySelector<HTMLButtonElement>('button[aria-label="Cancel"]')!
      const time = () => cancel().querySelector('.query-run-face .query-elapsed')?.textContent
      const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
      await act(async () => { void queries.execute(q.id) })
      for (const next of [() => checked({ allowed: true }), () => estimated(true)]) {
        await pass(2_500)
        expect([time(), cancel().dataset.waiting]).toEqual([undefined, ''])
        expect(cancel().title).toContain('Checking the query')
        expect(execute).not.toHaveBeenCalled()
        await act(async () => { next(); await vi.advanceTimersByTimeAsync(0) })
      }
      expect(execute).toHaveBeenCalledOnce()
      // The quiet Cancel of the checks stays until the query has run long enough to be seen running.
      await pass(299)
      expect([time(), cancel().dataset.waiting]).toEqual([undefined, ''])
      await pass(1)
      expect([time(), cancel().dataset.waiting]).toEqual(['0.3s', undefined])
      await pass(1_100)
      expect(time()).toBe('1.4s')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps keyboard focus across Execute ↔ Cancel morph, ticks elapsed time per tab, and rescues focus when disabled', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(10_000)
      const { api, connections, documents, queries, mount } = fixture()
      connections.add(connectionInfo('a'), connectionOptions)
      const q1 = documents.create('q1.sql', 'SELECT 1', 'master', 'a')
      const q2 = documents.create('q2.sql', 'SELECT 2', 'master', 'a')
      documents.activate(q1.id)

      let snapshot: Record<string, { running?: { queryId: string; connectionId: string; startedAt: number } }> = {}
      const listeners = new Set<() => void>()
      vi.spyOn(queries, 'getSnapshot').mockImplementation(() => snapshot as never)
      vi.spyOn(queries, 'isRunning').mockImplementation(id => !!snapshot[id]?.running)
      vi.spyOn(queries, 'subscribe').mockImplementation(listener => { listeners.add(listener); return () => listeners.delete(listener) })
      const publish = (next: typeof snapshot) => { snapshot = next; listeners.forEach(listener => listener()) }

      const { host } = await mount(createElement('div', null,
        createElement(QueryBar, { tabId: q1.id }),
        createElement(QueryBar, { tabId: q2.id })
      ))
      const bars = host.querySelectorAll<HTMLElement>('[data-query-bar]')
      const primary1 = bars[0].querySelector<HTMLButtonElement>('button.query-bar-action')!
      expect(primary1.getAttribute('aria-label')).toBe('Execute')
      expect(bars[0].querySelector('button[aria-label="Cancel"]')).toBeNull()

      // Focus Execute, then transition tab 1 into running -> same button morphs to Cancel and keeps focus.
      await act(async () => { primary1.focus() })
      expect(document.activeElement).toBe(primary1)
      await act(async () => { publish({ [q1.id]: { running: { queryId: 'run-1', connectionId: 'a', startedAt: 10_000 } } }) })
      expect(primary1.getAttribute('aria-label')).toBe('Cancel')
      expect(primary1.disabled).toBe(false)
      expect(document.activeElement).toBe(primary1)
      await act(async () => { vi.advanceTimersByTime(300) })
      expect(primary1.className).toContain('cancel')
      expect(primary1.querySelector('.query-elapsed')?.textContent).toBe('0.3s')
      expect(document.activeElement).toBe(primary1)
      // Tab 2 stays idle and un-morphed.
      expect(bars[1].querySelector<HTMLButtonElement>('button.query-bar-action')?.getAttribute('aria-label')).toBe('Execute')
      expect(bars[1].querySelector('.query-run-face .query-elapsed')).toBeNull()

      // 1.4 s into the run, tab 1's elapsed timer ticks cleanly.
      await act(async () => { vi.advanceTimersByTime(1100) })
      expect(primary1.querySelector('.query-elapsed')?.textContent).toBe('1.4s')

      // Transition back to idle -> morphs back to Execute, keeping focus seamlessly.
      await act(async () => { publish({}) })
      expect(primary1.getAttribute('aria-label')).toBe('Execute')
      expect(primary1.querySelector('.query-run-face .query-elapsed')).toBeNull()
      expect(document.activeElement).toBe(primary1)

      // Roving focus moves across Execute -> Parse -> Plan -> Client Statistics -> Query server -> Query database.
      await act(async () => { primary1.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
      expect(document.activeElement).toBe(bars[0].querySelector('button.parse-button'))
      await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
      expect(document.activeElement).toBe(bars[0].querySelector('button.plan-menu-trigger'))

      // When focused Execute turns disabled (e.g. backend restarting/lost), focus rescues to the nearest enabled control.
      await act(async () => { primary1.focus() })
      expect(document.activeElement).toBe(primary1)
      await act(async () => {
        // Lose the connection so Execute disables while Plan remains enabled.
        api.push({ status: 'restarting', generation: 1, retryInMs: 0, lost: { generation: 1, reason: 'crash', connections: 1, queries: 0 } })
      })
      expect(primary1.disabled).toBe(true)
      expect(document.activeElement).toBe(bars[0].querySelector('button.plan-menu-trigger'))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the running look', () => {
  type Running = { queryId: string; connectionId: string; startedAt: number; requestedAt?: number; canceling?: true; gated?: true }
  /** A query's bar, tab and status bar on a clock at 10,000 ms; `run` publishes what its run is, or that it ended. `slow` is
   *  how long the window takes to draw a run's first change. */
  async function shown(slow = 0) {
    vi.useFakeTimers()
    cleanups.push(() => { vi.useRealTimers() })
    vi.setSystemTime(10_000)
    const { connections, documents, queries, results, commands, mount, costPrompts } = fixture()
    connections.add(connectionInfo('a'), connectionOptions)
    const tab = documents.create('q.sql', 'SELECT 1', 'master', 'a')
    documents.activate(tab.id)
    let snapshot: Record<string, unknown> = {}
    const listeners = new Set<() => void>()
    vi.spyOn(queries, 'getSnapshot').mockImplementation(() => snapshot as never)
    vi.spyOn(queries, 'isRunning').mockImplementation(id => id === tab.id && !!(snapshot[id] as { running?: Running } | undefined)?.running)
    vi.spyOn(queries, 'subscribe').mockImplementation(listener => { listeners.add(listener); return () => listeners.delete(listener) })
    const run = (running?: Running) => act(async () => { snapshot = running ? { [tab.id]: { running } } : {}; listeners.forEach(listener => listener()) })
    const Slow = () => { if (useServiceSelector(queries, value => !!value[tab.id]?.running) && slow) vi.setSystemTime(10_000 + slow); return null }
    const all = () => createElement(Fragment, null, createElement(QueryBar, { tabId: tab.id }), createElement(DocumentTab, tabProps(tab.id)), createElement(QueryStatusBar, { tab: documents.get(tab.id)!, connection: connections.get('a') as never, variant: 'bar' }), createElement(Slow))
    const { host } = await mount(all())
    const button = host.querySelector<HTMLButtonElement>('button.query-run')!, status = host.querySelector<HTMLElement>('.query-status-bar')!
    const looks = () => ({ button: button.querySelector('.query-run-face .query-bar-label')!.textContent, cancel: button.classList.contains('cancel') ? 'waiting' in button.dataset ? 'quiet' : true : false, mark: host.querySelector('.tab-running')?.getAttribute('aria-label') ?? undefined,
      tone: status.dataset.tone, text: status.querySelector('.query-status-text')!.textContent })
    const pass = (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })
    return { host, button, run, looks, pass, commands, costPrompts, tab, results }
  }
  const idle = { button: 'Execute', cancel: false, mark: undefined, tone: 'ready', text: 'Connected.' }
  const executing = { button: 'Cancel', cancel: true, mark: 'Executing', tone: 'executing', text: 'Executing query…' }
  const start = { queryId: 'run-1', connectionId: 'a', startedAt: 10_000 }

  it('never shows for a query that is over at once, though Cancel works and the controls refuse input from the start', async () => {
    const { host, button, run, looks, pass, commands } = await shown()
    expect(looks()).toEqual(idle)
    await run(start)
    expect(looks()).toEqual(idle)
    expect(button.getAttribute('aria-label')).toBe('Cancel')
    expect(host.querySelector<HTMLButtonElement>('.parse-button')!.disabled).toBe(true)
    expect(host.querySelector<HTMLElement>('.query-bar')!.dataset.runStarting).toBe('')
    const execute = vi.spyOn(commands, 'execute').mockResolvedValue(undefined as never)
    await act(async () => { button.click() })
    expect(execute).toHaveBeenCalledWith('query.cancel', expect.anything(), 'toolbar')
    await pass(299)
    expect(looks()).toEqual(idle)
    await run()
    await pass(1000)
    expect(looks()).toEqual(idle)
    expect(host.querySelector<HTMLElement>('.query-bar')!.dataset.runStarting).toBeUndefined()
  })
  it('leaves what the status bar said of the run before until it shows, so a quick query changes it once', async () => {
    const { run, looks, pass, results, tab } = await shown()
    const begin = (id: string) => act(async () => { results.begin(tab.id, id) })
    const end = (id: string, status: 'completed' | 'completedWithErrors') => act(async () => { await results.finish(tab.id, id, { summary: { ...queryOutput, status } as never }) })
    await begin('run-1')
    await end('run-1', 'completed')
    const before = looks().text
    expect(before).toBe('Query executed successfully.')
    await run({ ...start, queryId: 'run-2' })
    await begin('run-2')
    await pass(299)
    expect(looks().text).toBe(before)
    await pass(1)
    expect(looks()).toEqual(executing)
    await end('run-2', 'completedWithErrors')
    await run()
    expect(looks().text).toBe('Query completed with errors.')
  })
  it('shows everywhere together once the query has run that long, for each run anew', async () => {
    const { run, looks, pass } = await shown()
    await run(start)
    await pass(300)
    expect(looks()).toEqual(executing)
    await run()
    expect(looks()).toEqual(idle)
    await run({ ...start, queryId: 'run-2', startedAt: 10_300 })
    expect(looks()).toEqual(idle)
    await pass(300)
    expect(looks()).toEqual(executing)
  })
  it('shows also when the window takes longer than that to draw the start of the run', async () => {
    const { run, looks } = await shown(400)
    await run(start)
    expect(looks()).toEqual(executing)
  })
  it('shows at once when Cancel is pressed, on a button that keeps the focus', async () => {
    const { button, commands, run, looks, tab } = await shown()
    await run(start)
    await act(async () => { button.focus() })
    await run({ ...start, canceling: true })
    expect(looks()).toMatchObject({ button: 'Canceling…', cancel: true, mark: 'Canceling', tone: 'executing' })
    // The command itself is unavailable then.
    expect(commands.isEnabled('query.cancel', { tabId: tab.id, state: { queryRunning: true } })).toBe(false)
    expect([button.disabled, button.getAttribute('aria-disabled'), document.activeElement === button]).toEqual([false, 'true', true])
  })
  const checking = { button: 'Cancel', cancel: 'quiet', mark: 'Checking the query', tone: 'ready', text: 'Checking the query…' }
  const asked = { button: 'Cancel', cancel: 'quiet', mark: 'Waiting for cost confirmation', tone: 'ready', text: 'Waiting for cost confirmation.' }
  // Answered long after the run was asked for, and before a run without a prompt would have shown anything.
  it.each([5000, 100])('goes from a prompt answered after %i ms straight to the outcome of a query that is over at once', async wait => {
    const { run, looks, pass, costPrompts, tab } = await shown()
    const prompt = () => act(async () => { void costPrompts.ask({ prompt: { kind: 'threshold', bytes: 2 ** 34 }, connection: 'c', thresholdBytes: 2 ** 33, prices: true, tabId: tab.id }) })
    const answer = () => act(async () => { costPrompts.answer(costPrompts.shownFor(tab.id)!.id, { run: true }) })
    await run({ ...start, gated: true })
    expect(looks()).toEqual(idle)
    await prompt()
    expect(looks()).toEqual(asked)
    await pass(wait)
    await answer()
    expect(looks()).toEqual(asked)
    await run({ ...start, requestedAt: 10_000, startedAt: 10_000 + wait })
    expect(looks()).toEqual(asked)
    await pass(299)
    expect(looks()).toEqual(asked)
    await run()
    expect(looks()).toEqual(idle)

    // A longer one is seen running from there; checks that go on after the answer are said to.
    const again = 10_000 + wait + 299
    await run({ ...start, startedAt: again, gated: true })
    await prompt()
    await answer()
    await pass(299)
    expect(looks()).toEqual(asked)
    await pass(1)
    expect(looks()).toEqual(checking)
    await run({ ...start, requestedAt: again, startedAt: again + 300 })
    await pass(299)
    expect(looks()).toEqual(checking)
    await pass(1)
    expect(looks()).toEqual(executing)
  })
  it('counts from when a checked query is sent, so one that is over at once flashes nothing after its checks', async () => {
    const { run, looks, pass } = await shown()
    await run({ ...start, gated: true })
    await pass(299)
    expect(looks()).toEqual(idle)
    // Sent before its checks were seen: nothing shows until it is seen running.
    await run({ ...start, requestedAt: 10_000, startedAt: 10_299 })
    await pass(299)
    expect(looks()).toEqual(idle)
    await pass(1)
    expect(looks()).toEqual(executing)
    await run()
    await run({ ...start, startedAt: 10_599, gated: true })
    await pass(300)
    expect(looks()).toEqual(checking)
    await run({ ...start, requestedAt: 10_599, startedAt: 10_899 })
    await pass(299)
    expect(looks()).toEqual(checking)
    await run()
    expect(looks()).toEqual(idle)
  })
  it('grays the controls the run turned off with it, not before, and holds nothing back after it', async () => {
    // The mark that delays the graying goes as the look shows: a delay left on for the whole run would hold a theme change back.
    const { host, run, pass } = await shown()
    const held = () => host.querySelector<HTMLElement>('.query-bar')!.dataset.runStarting
    await run(start)
    expect(held()).toBe('')
    await pass(300)
    expect(held()).toBeUndefined()
    const rules = stylesheetRules().filter(rule => !rule.at.length && rule.selector.includes('[data-run-starting]'))
    expect(rules).toHaveLength(1)
    for (const part of ['.query-bar[data-run-starting] .ui-button:disabled', '.query-bar[data-run-starting] .ui-field:disabled', '.cross-engine-chips[data-run-starting] button:disabled', '.results-toolbar[data-run-starting] .results-search[data-disabled]']) expect(rules[0].selector).toContain(part)
    expect(rules[0].declarations.find(({ property }) => property === 'transition')?.value).toContain('opacity var(--varia-motion-base) var(--varia-motion-ease) var(--varia-motion-delay)')
  })
})

describe('refined 2-line DocumentTab', () => {
  it('omits .tab-sid when idle without a session or remembered server, and keeps a fixed .tab-pin slot', async () => {
    const { connections, documents, queries, registry, mount } = fixture()
    connections.add({ ...connectionInfo('prod'), color: 'red', displayName: 'Production ERP' }, { ...connectionOptions, color: 'red', displayName: 'Production ERP', environment: 'Production' })

    // 1. Fresh disconnected SQL tab: no .tab-sid ("—") and no empty .tab-metadata row.
    const idle = documents.create('SQLQuery1.sql', '', 'master')
    const view = await mount(createElement(DocumentTab, tabProps(idle.id)))
    expect(view.host.querySelector('.tab-sid')).toBeNull()
    expect(view.host.querySelector('.tab-metadata')).toBeNull()
    expect(view.host.querySelector('.tab-pin')).not.toBeNull()

    // 2. Connected SQL tab with environment but no live SPID: renders environment tag, still omits .tab-sid.
    let connectedId = ''
    await act(async () => { connectedId = documents.create('SQLQuery2.sql', '', 'AppData', 'prod').id })
    await view.rerender(createElement(DocumentTab, tabProps(connectedId)))
    expect(view.host.querySelector('.environment-tag')).not.toBeNull()
    expect(view.host.querySelector('.tab-sid')).toBeNull()

    // 3. Live session SPID present: renders SID 54 without boxed dash placeholder.
    vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [connectedId]: { session: { connectionId: 'prod', spid: 54 } } })
    await view.rerender(createElement(DocumentTab, tabProps(connectedId)))
    expect(view.host.querySelector('.tab-sid')?.textContent).toBe('SID 54')

    // 4. Remembered disconnected query: renders the connection's name, as the query bar does, and the unplugged mark; the words stay in the description.
    const targetId = '00000000-0000-4000-8000-000000000002'
    let restoredId = ''
    await act(async () => {
      registry.add({ id: targetId, options: connectionTargetOptions(connectionOptions), details: { displayName: 'Reporting', environment: 'Staging', color: '#71a7df', autoReconnect: 'inherit' }, inExplorer: true, resumeWanted: true })
      restoredId = documents.create('Restored.sql', '', 'AppData').id
      documents.update(restoredId, { targetId, attachWanted: true })
    })
    await view.rerender(createElement(DocumentTab, tabProps(restoredId)))
    expect(view.host.querySelector('.tab-remembered-server')?.textContent).toBe('Reporting')
    expect(view.host.querySelector('.tab-sid')).toBeNull()
    expect(view.host.querySelector('.tab-disconnected')?.getAttribute('title')).toBe('Reporting (server.example) Disconnected')
    expect(view.host.querySelector('.tab-disconnected')?.textContent).toBe('')
    expect(view.host.getAttribute('aria-description')).toContain('Disconnected')
  })

  it('marks a page whose server is gone as it marks a query, on the line its name is on', async () => {
    const { connections, documents, mount } = fixture()
    for (const kind of ['tableDesigner', 'databaseProperties', 'tableProperties', 'newDatabase', 'restoreDatabase', 'activityMonitor'] as const) {
      const server = `server-${kind}`
      connections.add(connectionInfo(server), connectionOptions)
      const page = documents.openCustom(kind, kind, server, 'AppData')
      const view = await mount(createElement(DocumentTab, tabProps(page.id)))
      expect(view.host.querySelector('.tab-disconnected')).toBeNull()
      await act(async () => connections.disconnected(server))
      // Activity Monitor's page says it in its own way.
      expect(!!view.host.querySelector('.tab-title > .tab-disconnected')).toBe(kind !== 'activityMonitor')
      expect(view.host.querySelector('.tab-metadata')).toBeNull()
      expect(view.host.getAttribute('aria-description')).toContain('Disconnected')
    }
  })

  it('closes a query on a middle-click of its tab through File › Close', async () => {
    const { documents, mount, workbench } = fixture()
    const tab = documents.create('SQLQuery1.sql', '', 'AppData')
    vi.spyOn(workbench.gestures, 'matches').mockImplementation(id => id === 'documentTabs.close')
    const execute = vi.spyOn(workbench.commands, 'execute').mockResolvedValue(undefined as never)
    const view = await mount(createElement(DocumentTab, tabProps(tab.id)))
    await act(async () => { view.host.querySelector('.tab-name')!.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 })) })
    expect(execute).toHaveBeenCalledWith('file.close', { tabId: tab.id }, 'toolbar')
  })

  it('marks a tab waiting at its BigQuery cost prompt, in place of Executing, in its icon, description and tooltip, multi-server tabs too', async () => {
    const { connections, documents, queries, mount, costPrompts } = fixture()
    connections.add(connectionInfo('prod'), connectionOptions)
    const single = documents.create('Daily.sql', 'SELECT 1', 'master', 'prod')
    const multi = documents.openMultiQuery({ mode: 'same', sql: 'SELECT 1', targets: [{ targetId: 'target-1', connectionId: 'prod', database: 'master', enabled: true, provider: 'sqlserver' }] })
    const running = (id: string) => ({ [id]: { running: { queryId: 'run-1', connectionId: 'prod', startedAt: 1 } } })
    for (const tab of [single, multi]) {
      const snapshot = vi.spyOn(queries, 'getSnapshot').mockReturnValue(running(tab.id))
      const view = await mount(createElement(DocumentTab, tabProps(tab.id)))
      const marks = () => [...view.host.querySelectorAll('.tab-running [aria-label], .tab-running[aria-label]')].map(item => item.getAttribute('aria-label'))
      const said = () => [view.host.getAttribute('aria-description') ?? '', view.host.title]
      expect(said().every(text => text.includes('Executing')), tab.name).toBe(true)
      let answer!: Promise<unknown>
      await act(async () => { answer = costPrompts.ask({ prompt: { kind: 'threshold', bytes: 2 ** 34 }, connection: 'c', thresholdBytes: 2 ** 33, prices: true, tabId: tab.id }) })
      expect(view.host.querySelector('.tab-prompt-waiting'), tab.name).not.toBeNull()
      expect(view.host.querySelector('.tab-prompt-waiting')?.getAttribute('aria-label') ?? marks().join(), tab.name).toContain('Waiting for cost confirmation')
      for (const text of said()) {
        expect(text, tab.name).toContain('Waiting for cost confirmation')
        expect(text, tab.name).not.toContain('Executing')
      }
      // Answered while the query still runs: Executing again.
      await act(async () => { costPrompts.answer(costPrompts.shownFor(tab.id)!.id, { run: true }); await answer })
      expect(view.host.querySelector('.tab-prompt-waiting'), tab.name).toBeNull()
      expect(said().every(text => text.includes('Executing') && !text.includes('Waiting for cost confirmation')), tab.name).toBe(true)
      snapshot.mockRestore()
    }
  })

  it('says a run that is not sent yet is checked or waits, never that it executes, in its mark, description, tooltip, Close and the overflow list', async () => {
    vi.useFakeTimers()
    cleanups.push(() => { vi.useRealTimers() })
    const { connections, documents, queries, mount, costPrompts } = fixture()
    connections.add(connectionInfo('prod'), connectionOptions)
    const tab = documents.create('Daily.sql', 'SELECT 1', 'master', 'prod'), run = { queryId: 'run-1', connectionId: 'prod', startedAt: 1 }
    const snapshot = vi.spyOn(queries, 'getSnapshot').mockReturnValue({ [tab.id]: { running: { ...run, gated: true } } })
    let listed: ReturnType<typeof useSqlTabMarks> = {}
    const Listed = () => { listed = useSqlTabMarks(tab.id); return null }
    const both = () => createElement(Fragment, null, createElement(DocumentTab, tabProps(tab.id)), createElement(Listed))
    const view = await mount(both())
    /** What the tab says of its run, whether its mark is the prompt's, and Close's tooltip. */
    const said = () => {
      const mark = view.host.querySelector('.tab-running')!, label = mark.getAttribute('aria-label')!
      for (const text of [view.host.getAttribute('aria-description')!, view.host.title]) expect(text).toContain(label)
      expect([listed.run, listed.waiting]).toEqual([label, mark.classList.contains('tab-prompt-waiting')])
      return [label, mark.classList.contains('tab-prompt-waiting'), view.host.querySelector<HTMLElement>('.tab-close')!.title]
    }
    expect(said()).toEqual(['Checking the query', false, 'Close Daily.sql'])
    let answer!: Promise<unknown>
    await act(async () => { answer = costPrompts.ask({ prompt: { kind: 'threshold', bytes: 2 ** 34 }, connection: 'c', thresholdBytes: 2 ** 33, prices: true, tabId: tab.id }) })
    expect(said()).toEqual(['Waiting for cost confirmation', true, 'Close Daily.sql'])
    await act(async () => { costPrompts.answer(costPrompts.shownFor(tab.id)!.id, { run: true }); await answer })
    await act(async () => { vi.advanceTimersByTime(300) })
    expect(said()).toEqual(['Checking the query', false, 'Close Daily.sql'])
    snapshot.mockReturnValue({ [tab.id]: { running: run } })
    await view.rerender(both())
    expect(said()).toEqual(['Executing', false, 'Close Daily.sql (its query is executing)'])
  })

  it('hoists document tabs above per-query bars with no workspace-level QueryBar or spacer (non-query tab Y-stability)', () => {
    const appSource = readFileSync('src/renderer/src/App.tsx', 'utf8')
    const editorAreaSource = readFileSync('src/renderer/src/editor-groups/EditorArea.tsx', 'utf8')
    expect(appSource).not.toContain('<QueryBar')
    expect(appSource).not.toContain('query-bar-spacer')
    expect(editorAreaSource).toContain('<QueryBar tabId={api.id}')
  })
})

describe('QueryElapsed isolation and adaptive cadence', () => {
  it('updates at 100 ms under 60 s, switches to 1 s at 60 s, and does not re-render QueryBar on ticks', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(10_300)
      const { connections, documents, queries, mount } = fixture()
      connections.add(connectionInfo('prod'), connectionOptions)
      const doc = documents.create('q.sql', 'SELECT 1', 'master', 'prod')
      documents.activate(doc.id)
      const runningSnapshot = { [doc.id]: { running: { queryId: 'run-1', connectionId: 'prod', startedAt: 10_000 } } }
      const queriesSnapSpy = vi.spyOn(queries, 'getSnapshot').mockReturnValue(runningSnapshot)
      const isRunningSpy = vi.spyOn(queries, 'isRunning').mockReturnValue(true)

      const { host, rerender } = await mount(createElement(QueryBar, { tabId: doc.id }))
      expect(host.querySelector('.query-elapsed')?.textContent).toBe('0.3s')
      const bar = host.querySelector('.query-bar')!
      const settleQuerySpy = vi.spyOn(bar, 'querySelectorAll')
      queriesSnapSpy.mockClear()

      // Under 60 s: updates every 100 ms without re-rendering QueryBar or re-running its layout effect.
      await act(async () => { vi.advanceTimersByTime(100) })
      expect(host.querySelector('.query-elapsed')?.textContent).toBe('0.4s')
      await act(async () => { vi.advanceTimersByTime(400) })
      expect(host.querySelector('.query-elapsed')?.textContent).toBe('0.8s')
      expect(queriesSnapSpy).not.toHaveBeenCalled()
      expect(settleQuerySpy).not.toHaveBeenCalled()

      // At 60 s: formats as minutes and seconds and slows cadence to 1000 ms.
      await act(async () => { vi.advanceTimersByTime(59_200) })
      expect(host.querySelector('.query-elapsed')?.textContent).toBe('1m 00s')
      expect(queriesSnapSpy).not.toHaveBeenCalled()
      expect(settleQuerySpy).not.toHaveBeenCalled()

      const nowSpy = vi.spyOn(Date, 'now')
      await act(async () => { vi.advanceTimersByTime(900) })
      expect(nowSpy).not.toHaveBeenCalled()
      expect(host.querySelector('.query-elapsed')?.textContent).toBe('1m 00s')
      await act(async () => { vi.advanceTimersByTime(100) })
      expect(nowSpy).toHaveBeenCalledTimes(1)
      expect(host.querySelector('.query-elapsed')?.textContent).toBe('1m 01s')
      expect(queriesSnapSpy).not.toHaveBeenCalled()
      expect(settleQuerySpy).not.toHaveBeenCalled()

      // Stopping the query unmounts QueryElapsed and clears its pending timeout cleanly.
      nowSpy.mockClear()
      queriesSnapSpy.mockReturnValue({})
      isRunningSpy.mockReturnValue(false)
      await rerender(createElement(QueryBar, { tabId: doc.id }))
      expect(host.querySelector('.query-run-face .query-elapsed')).toBeNull()
      expect(vi.getTimerCount()).toBe(0)
      await act(async () => { vi.advanceTimersByTime(5_000) })
      expect(nowSpy).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Standard toolbar', () => {
  // With the focus left in Object Explorer, New Query would open on its server instead of the active query's; with it left
  // on a tab, Backspace after Save would close that query.
  it('takes the focus of a press on any of its buttons', async () => {
    const { documents, mount } = fixture()
    documents.create('q.sql', 'SELECT 1', 'master')
    const { host } = await mount(createElement(StandardToolbar))
    const buttons = [...host.querySelectorAll('button')]
    expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(expect.arrayContaining(['New Query', 'Open', 'Save']))
    for (const button of buttons) for (const type of ['pointerdown', 'mousedown']) {
      const press = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 })
      button.dispatchEvent(press)
      expect(press.defaultPrevented, `${button.getAttribute('aria-label')} ${type}`).toBe(false)
    }
  })
})
