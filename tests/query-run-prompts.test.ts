// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import MultiExecuteDialog from '../src/renderer/src/dialogs/MultiExecuteDialog'
import { QueryPrompts, useQueryPromptWaiting } from '../src/renderer/src/query-prompts'
import { focusQueryPrompt } from '../src/renderer/src/query-prompt-focus'
import SafetyGuardDialog from '../src/renderer/src/safety/SafetyGuardDialog'
import { CostPromptService } from '../src/renderer/src/services/bigquery-cost-prompt'
import { MultiExecutePromptService, type MultiExecuteChoice, type MultiExecuteDialogRequest, type MultiExecuteTargetItem } from '../src/renderer/src/services/multi-execute'
import { SafetyPromptService, type SafetyPromptRequest } from '../src/renderer/src/services/safety-prompts'
import { TabPromptQueue } from '../src/renderer/src/services/tab-prompts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []

afterEach(() => {
  cleanups.splice(0).reverse().forEach(fn => fn())
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

const safetyRequest = (tabId: string, extra: Partial<SafetyPromptRequest> = {}): SafetyPromptRequest => ({
  tabId,
  groups: [{
    label: `prod-sql-${tabId}`,
    environment: 'Production',
    database: 'OrdersDB',
    provider: 'sqlserver',
    statements: [{ category: 'dmlUnscoped', kind: 'DELETE', startLine: 1, startColumn: 1, endLine: 1, endColumn: 22, batchNumber: 1, tempOnly: false, readOnlyAllowed: false, summary: 'DELETE without WHERE' }]
  }],
  ...extra
})

const sqlTarget = (index: number): MultiExecuteTargetItem => ({
  targetKey: `sql-${index}`,
  connectionId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  provider: 'sqlserver',
  label: `sql-srv-0${index}`,
  database: 'Sales'
})
const runModeRequest = (tabId: string): MultiExecuteDialogRequest => ({ tabId, provider: 'sqlserver', sql: 'SELECT 1', targets: [sqlTarget(1), sqlTarget(2)], prices: true })

/** A query's editor and output as QuerySplit draws them: `.query-split` (inert while a prompt shows, with a focusable
 *  editor stand-in), its prompts as the last children of `.query-split-host`, and a probe for the tab's mark. */
function QueryHarness({ tabId }: { readonly tabId: string }) {
  const host = useRef<HTMLDivElement>(null)
  const waiting = useQueryPromptWaiting(tabId)
  return createElement('div', { className: 'query-split-host', ref: host, 'data-query-document': tabId, 'data-waiting': waiting ?? '' },
    createElement('div', { className: 'query-split', inert: waiting ? true : undefined },
      createElement('textarea', { 'aria-label': `Editor ${tabId}` })),
    createElement(QueryPrompts, { tabId, name: `Query ${tabId}`, host }))
}

function makeWorkbench(hostsTab?: (tabId: string) => boolean) {
  const options = hostsTab ? { hostsTab } : {}
  const safetyPrompts = new SafetyPromptService(options)
  const multiExecutePrompts = new MultiExecutePromptService(options)
  const costPrompts = new CostPromptService(options)
  const workbench = { safetyPrompts, multiExecutePrompts, costPrompts, commands: { execute: vi.fn(async () => {}) }, documents: { editorOf: () => undefined } } as unknown as Workbench
  cleanups.push(() => { safetyPrompts.dispose(); multiExecutePrompts.dispose(); costPrompts.dispose() })
  return { safetyPrompts, multiExecutePrompts, workbench }
}

/** Mounts a query in a new `.query-document` of `doc` (the main window's, or a popout's). */
function mountQuery(workbench: Workbench, tabId: string, doc: Document = document) {
  const queryDocument = doc.body.appendChild(doc.createElement('div'))
  queryDocument.className = 'query-document'
  const container = queryDocument.appendChild(doc.createElement('div'))
  const root = createRoot(container)
  act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(QueryHarness, { tabId }) })) })
  cleanups.push(() => { act(() => root.unmount()); queryDocument.remove() })
  return {
    host: () => queryDocument.querySelector<HTMLElement>('.query-split-host')!,
    editor: () => queryDocument.querySelector<HTMLTextAreaElement>('textarea')!,
    safety: () => queryDocument.querySelector<HTMLFormElement>('form.safety-guard-dialog'),
    runMode: () => queryDocument.querySelector<HTMLFormElement>('form.multi-execute-dialog')
  }
}

/** The main window's modal layer, as App draws it. */
function mountModals(workbench: Workbench) {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: [createElement(SafetyGuardDialog, { key: 's' }), createElement(MultiExecuteDialog, { key: 'm', service: workbench.multiExecutePrompts })] })) })
  cleanups.push(() => { act(() => root.unmount()); container.remove() })
}

const button = (form: HTMLFormElement, label: string) => [...form.querySelectorAll('button')].find(item => item.textContent?.trim() === label)!

function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; answer?: T } = { settled: false }
  void promise.then(answer => { state.settled = true; state.answer = answer })
  return state
}
const settle = async () => { await act(async () => { await Promise.resolve() }) }

describe('TabPromptQueue (per-tab safety and Run Mode prompt queues)', () => {
  it('shows each tab\'s prompt at once, side by side, and queues a second prompt in the same tab behind the first', async () => {
    const queue = new TabPromptQueue<{ tabId: string; label: string }, boolean>(false)
    cleanups.push(() => queue.dispose())
    const a1 = track(queue.ask({ tabId: 'a', label: 'a1' }))
    const b1 = track(queue.ask({ tabId: 'b', label: 'b1' }))
    const a2 = track(queue.ask({ tabId: 'a', label: 'a2' }))
    expect(queue.shownFor('a')?.request.label).toBe('a1')
    expect(queue.shownFor('b')?.request.label).toBe('b1')
    expect(queue.getSnapshot().pending).toBeUndefined()

    // Only a prompt on screen can be answered: never one still waiting behind it.
    const a2Id = queue.shownFor('a')!.id + 2
    expect(queue.answer(a2Id, true)).toBe(false)
    expect(queue.answer(queue.shownFor('b')!.id, true)).toBe(true)
    await settle()
    expect(b1).toEqual({ settled: true, answer: true })
    expect(a1.settled).toBe(false)
    expect(queue.shownFor('a')?.request.label).toBe('a1')

    expect(queue.cancel(queue.shownFor('a')!.id)).toBe(true)
    await settle()
    expect(a1).toEqual({ settled: true, answer: false })
    expect(queue.shownFor('a')?.request.label).toBe('a2')
    expect(a2.settled).toBe(false)
  })

  it('cancels a run\'s prompt through its signal, and drops a waiting prompt no longer valid when its turn comes', async () => {
    const queue = new TabPromptQueue<{ tabId: string }, boolean>(false)
    cleanups.push(() => queue.dispose())
    const abort = new AbortController()
    let valid = true
    const first = track(queue.ask({ tabId: 'a' }, abort.signal))
    const second = track(queue.ask({ tabId: 'a' }, undefined, () => valid))
    valid = false
    abort.abort()
    await settle()
    expect(first).toEqual({ settled: true, answer: false })
    expect(second).toEqual({ settled: true, answer: false })
    expect(queue.getSnapshot().tabs.size).toBe(0)
  })

  it('shows a prompt over the main window when its tab cannot show one, and moves a closed tab\'s prompts there', async () => {
    let open = new Set(['a', 'b'])
    const queue = new TabPromptQueue<{ tabId: string }, boolean>(false, { hostsTab: tabId => open.has(tabId) })
    cleanups.push(() => queue.dispose())
    void queue.ask({ tabId: 'gone' })
    expect(queue.getSnapshot().pending?.request.tabId).toBe('gone')
    void queue.ask({ tabId: 'a' })
    expect(queue.shownFor('a')).toBeDefined()

    open = new Set(['b'])
    queue.rehome()
    await settle()
    expect(queue.shownFor('a')).toBeUndefined()
    // The main window's queue shows one at a time: 'a' waits behind 'gone'.
    expect(queue.getSnapshot().pending?.request.tabId).toBe('gone')
    queue.cancel(queue.getSnapshot().pending!.id)
    expect(queue.getSnapshot().pending?.request.tabId).toBe('a')
  })

  it('keeps an open prompt\'s draft and focus memory until it is answered, and declines everything on dispose', async () => {
    const queue = new TabPromptQueue<{ tabId: string }, boolean>(false)
    const answer = track(queue.ask({ tabId: 'a' }))
    const id = queue.shownFor('a')!.id
    queue.setDraft(id, 'OrdersDB')
    queue.noteFocus(id, true)
    expect(queue.draft<string>(id)).toBe('OrdersDB')
    expect(queue.hadFocus(id)).toBe(true)
    queue.setDraft(id + 1, 'not shown')
    expect(queue.draft(id + 1)).toBeUndefined()
    queue.dispose()
    await settle()
    expect(answer).toEqual({ settled: true, answer: false })
    expect(queue.draft(id)).toBeUndefined()
    expect(queue.hadFocus(id)).toBe(false)
    expect(queue.getSnapshot().tabs.size).toBe(0)
    queue.dispose()
  })
})

describe('QuerySafetyPrompt (a query tab\'s safety confirmation, over its own editor)', () => {
  it('draws in place in its query\'s host as a non-modal alert dialog, marks the tab, and the main window shows no modal', async () => {
    const { safetyPrompts, workbench } = makeWorkbench()
    mountModals(workbench)
    const view = mountQuery(workbench, 't1')
    let answer!: Promise<boolean>
    await act(async () => { answer = safetyPrompts.ask(safetyRequest('t1')) })

    const form = view.safety()!
    expect(form.getAttribute('role')).toBe('alertdialog')
    expect(form.hasAttribute('aria-modal')).toBe(false)
    expect(form.querySelector('h2')!.textContent).toBe('Confirm Production Execution')
    expect(form.textContent).toContain('DELETE without WHERE')
    expect(form.parentElement!.classList.contains('document-prompt-layer')).toBe(true)
    expect(form.parentElement!.parentElement).toBe(view.host())
    expect(view.host().querySelector('.query-split')!.hasAttribute('inert')).toBe(true)
    expect(view.host().dataset.waiting).toBe('Waiting for safety confirmation')
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1)
    expect(document.querySelector('[aria-modal]')).toBeNull()
    expect(safetyPrompts.getSnapshot().pending).toBeUndefined()

    await act(async () => { button(form, 'Cancel').click() })
    await expect(answer).resolves.toBe(false)
    expect(view.safety()).toBeNull()
    expect(view.host().dataset.waiting).toBe('')
    expect(view.host().querySelector('.query-split')!.hasAttribute('inert')).toBe(false)
  })

  it('draws a popout query\'s confirmation in that window\'s document, on Cancel for Production, never in the main window', async () => {
    const { safetyPrompts, workbench } = makeWorkbench()
    mountModals(workbench)
    const childDoc = document.implementation.createHTMLDocument('Popout')
    const view = mountQuery(workbench, 'pop', childDoc)
    let answer!: Promise<boolean>
    await act(async () => { answer = safetyPrompts.ask(safetyRequest('pop')) })

    const form = view.safety()!
    expect(form.ownerDocument).toBe(childDoc)
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(document.querySelector('[aria-modal]')).toBeNull()
    // Production opens on Cancel, so a stray Enter never runs the statement.
    expect(childDoc.activeElement).toBe(button(form, 'Cancel'))

    await act(async () => { button(form, 'Run Anyway').click() })
    await expect(answer).resolves.toBe(true)
  })

  it('asks two queries side by side: a second run never waits unseen behind the first', async () => {
    const { safetyPrompts, workbench } = makeWorkbench()
    const childDoc = document.implementation.createHTMLDocument('Popout')
    const popped = mountQuery(workbench, 'pop', childDoc)
    const local = mountQuery(workbench, 'local')
    let first!: Promise<boolean>, second!: Promise<boolean>
    await act(async () => { first = safetyPrompts.ask(safetyRequest('pop')) })
    await act(async () => { second = safetyPrompts.ask(safetyRequest('local')) })
    const firstState = track(first)
    expect(popped.safety()!.textContent).toContain('prod-sql-pop')
    expect(local.safety()!.textContent).toContain('prod-sql-local')

    await act(async () => { button(local.safety()!, 'Cancel').click() })
    await expect(second).resolves.toBe(false)
    await settle()
    expect(firstState.settled).toBe(false)
    expect(popped.safety()).not.toBeNull()
    await act(async () => { button(popped.safety()!, 'Cancel').click() })
    await expect(first).resolves.toBe(false)
  })

  it('keeps the typed-name confirmation: Run Anyway waits for the name, which survives the query being drawn again', async () => {
    const { safetyPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    let answer!: Promise<boolean>
    await act(async () => { answer = safetyPrompts.ask(safetyRequest('t1', { requireTypedName: 'OrdersDB' })) })
    const runAnyway = () => button(view.safety()!, 'Run Anyway')
    expect(runAnyway().disabled).toBe(true)
    const input = view.safety()!.querySelector<HTMLInputElement>('input[type="text"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'OrdersDB')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(runAnyway().disabled).toBe(false)
    expect(safetyPrompts.draft<string>(safetyPrompts.shownFor('t1')!.id)).toBe('OrdersDB')

    // Drawn again (as in another window): the name is still there.
    const again = mountQuery(workbench, 't1', document.implementation.createHTMLDocument('Popout'))
    expect(again.safety()!.querySelector<HTMLInputElement>('input[type="text"]')!.value).toBe('OrdersDB')
    await act(async () => { button(again.safety()!, 'Run Anyway').click() })
    await expect(answer).resolves.toBe(true)
  })

  it('waits on screen without taking focus from work elsewhere, and takes it when the user comes back to the query', async () => {
    const { safetyPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    await act(async () => { void safetyPrompts.ask(safetyRequest('t1')) })
    expect(document.activeElement).toBe(elsewhere)
    expect(view.host().querySelector('[role="status"]')!.textContent).toBe('Query t1: Confirm Production Execution. Waiting for safety confirmation.')
    // Coming back to the query (SqlEditorHost.focusText) lands on the prompt's Cancel.
    expect(focusQueryPrompt(view.host())).toBe(true)
    expect(document.activeElement).toBe(button(view.safety()!, 'Cancel'))
  })

  it('shows over the main window, as before, only when its tab cannot show it', async () => {
    const { safetyPrompts, workbench } = makeWorkbench(() => false)
    mountModals(workbench)
    const view = mountQuery(workbench, 't1')
    let answer!: Promise<boolean>
    await act(async () => { answer = safetyPrompts.ask(safetyRequest('t1')) })
    expect(view.safety()).toBeNull()
    const modal = document.querySelector<HTMLFormElement>('form.safety-guard-dialog')!
    expect(modal.getAttribute('aria-modal')).toBe('true')
    await act(async () => { button(modal, 'Cancel').click() })
    await expect(answer).resolves.toBe(false)
  })
})

describe('QueryRunModePrompt (a query tab\'s Run Mode prompt, over its own editor)', () => {
  it('draws a popout query\'s Run Mode prompt in that window, not aria-modal, and marks the tab', async () => {
    const { multiExecutePrompts, workbench } = makeWorkbench()
    mountModals(workbench)
    const childDoc = document.implementation.createHTMLDocument('Popout')
    const view = mountQuery(workbench, 'pop', childDoc)
    const local = mountQuery(workbench, 'local')
    let answer!: Promise<MultiExecuteChoice | undefined>, second!: Promise<MultiExecuteChoice | undefined>
    await act(async () => { answer = multiExecutePrompts.ask(runModeRequest('pop')) })
    await act(async () => { second = multiExecutePrompts.ask(runModeRequest('local')) })

    const form = view.runMode()!
    expect(form.ownerDocument).toBe(childDoc)
    expect(form.getAttribute('role')).toBe('dialog')
    expect(form.hasAttribute('aria-modal')).toBe(false)
    expect(form.parentElement!.classList.contains('document-prompt-layer')).toBe(true)
    expect(view.host().dataset.waiting).toBe('Waiting for Run Mode choice')
    expect(view.host().querySelector('.query-split')!.hasAttribute('inert')).toBe(true)
    expect(multiExecutePrompts.getSnapshot().pending).toBeUndefined()
    expect(document.querySelector('[aria-modal]')).toBeNull()
    // The second query asks in its own window at once.
    expect(local.runMode()).not.toBeNull()

    await act(async () => { button(form, 'Cancel').click() })
    await expect(answer).resolves.toBeUndefined()
    expect(view.runMode()).toBeNull()
    expect(local.runMode()).not.toBeNull()
    await act(async () => { local.runMode()!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click() })
    await expect(second).resolves.toMatchObject({ mode: 'fireAndForget' })
  })
})
