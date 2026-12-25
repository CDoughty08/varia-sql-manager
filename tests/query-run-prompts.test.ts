// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import MultiExecuteDialog, { QueryRunModePrompt } from '../src/renderer/src/dialogs/MultiExecuteDialog'
import { QueryPrompts, useQueryPromptWaiting } from '../src/renderer/src/query-prompts'
import { focusQueryPrompt, promptOnScreen } from '../src/renderer/src/core/focus'
import { runModePromptNoticeKey, safetyPromptNoticeKey, showWaitingQuery, watchPromptNotices } from '../src/renderer/src/services/cost-prompt-notices'
import SafetyGuardDialog from '../src/renderer/src/safety/SafetyGuardDialog'
import { CostPromptService } from '../src/renderer/src/services/bigquery-cost-prompt'
import { MultiExecutePromptService, type BigQueryDryRunEstimator, type MultiExecuteChoice, type MultiExecuteDialogRequest, type MultiExecuteTargetItem } from '../src/renderer/src/services/multi-execute'
import { SafetyPromptService, type SafetyPromptRequest } from '../src/renderer/src/services/safety-prompts'
import { TabPromptQueue } from '../src/renderer/src/services/tab-prompts'
import { WorkspaceService } from '../src/renderer/src/services/workspace'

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
const bqTarget = (index: number): MultiExecuteTargetItem => ({
  targetKey: `bq-${index}`,
  connectionId: `00000000-0000-4000-9000-${String(index).padStart(12, '0')}`,
  provider: 'bigquery',
  label: `analytics-proj-${index}`,
  dataset: 'core'
})
const bigQueryRunModeRequest = (tabId: string): MultiExecuteDialogRequest => ({ tabId, provider: 'bigquery', sql: 'SELECT 1', targets: [bqTarget(1), bqTarget(2)], prices: true })

/** A query drawing only its Run Mode prompt, with its own dry-run estimator. */
function mountRunModeQuery(workbench: Workbench, tabId: string, estimateBigQuery: BigQueryDryRunEstimator, doc: Document = document) {
  const queryDocument = doc.body.appendChild(doc.createElement('div'))
  queryDocument.className = 'query-document'
  const container = queryDocument.appendChild(doc.createElement('div'))
  const root = createRoot(container)
  function Harness() {
    const host = useRef<HTMLDivElement>(null)
    return createElement('div', { className: 'query-split-host', ref: host },
      createElement('div', { className: 'query-split' }),
      createElement(QueryRunModePrompt, { tabId, name: `Query ${tabId}`, host, estimateBigQuery }))
  }
  act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(Harness) })) })
  const unmount = () => { act(() => root.unmount()); queryDocument.remove() }
  cleanups.push(unmount)
  return { unmount, form: () => queryDocument.querySelector<HTMLFormElement>('form.multi-execute-dialog')! }
}
const checkbox = (form: HTMLFormElement, label: string) => [...form.querySelectorAll('label')].find(item => item.textContent?.includes(label))!.querySelector<HTMLInputElement>('input')!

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

describe('Concurrent prompts in one query', () => {
  it.each(['safety', 'Run Mode'])('keeps a late cost estimate behind %s until the run prompt closes', async kind => {
    const { safetyPrompts, multiExecutePrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    await act(async () => {
      if (kind === 'safety') void safetyPrompts.ask(safetyRequest('t1'))
      else void multiExecutePrompts.ask(runModeRequest('t1'))
    })
    const first = (kind === 'safety' ? view.safety() : view.runMode())!
    const focused = document.activeElement
    expect(first.contains(focused)).toBe(true)

    // A sort on the previous result finishes estimating while this run waits for its answer.
    await act(async () => {
      void workbench.costPrompts.ask({ tabId: 't1', connection: 'billing', thresholdBytes: 1, prices: false, prompt: { kind: 'threshold', bytes: 2 } })
    })
    expect(view.host().querySelectorAll('.document-prompt-layer')).toHaveLength(1)
    expect(view.host().dataset.waiting).toBe(kind === 'safety' ? 'Waiting for safety confirmation' : 'Waiting for Run Mode choice')
    expect(document.activeElement).toBe(focused)

    await act(async () => { button(first, 'Cancel').click() })
    const cost = view.host().querySelector<HTMLFormElement>('form.bigquery-cost-prompt')!
    expect(view.host().querySelectorAll('.document-prompt-layer')).toHaveLength(1)
    expect(view.host().dataset.waiting).toBe('Waiting for cost confirmation')
    expect(document.activeElement).toBe(button(cost, 'Cancel'))
    await act(async () => { button(cost, 'Cancel').click() })
    expect(view.host().dataset.waiting).toBe('')
    expect(view.host().querySelector('.query-split')!.hasAttribute('inert')).toBe(false)
  })
})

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
  it('draws in place in its query\'s host as a non-modal dialog named for its query, marks the tab, and the main window shows no modal', async () => {
    const { safetyPrompts, workbench } = makeWorkbench()
    mountModals(workbench)
    const view = mountQuery(workbench, 't1')
    let answer!: Promise<boolean>
    await act(async () => { answer = safetyPrompts.ask(safetyRequest('t1')) })

    const form = view.safety()!
    expect(form.getAttribute('role')).toBe('dialog')
    expect(form.hasAttribute('aria-modal')).toBe(false)
    expect(form.querySelector('h2')!.textContent).toBe('Query t1: Confirm Production Execution')
    expect(form.querySelector('h2 .visually-hidden')!.textContent).toBe('Query t1: ')
    expect(form.textContent).toContain('DELETE without WHERE')
    expect(form.parentElement!.classList.contains('document-prompt-layer')).toBe(true)
    expect(form.parentElement!.parentElement).toBe(view.host())
    expect(view.host().querySelector('.query-split')!.hasAttribute('inert')).toBe(true)
    expect(view.host().dataset.waiting).toBe('Waiting for safety confirmation')
    expect(document.querySelectorAll('[role="alertdialog"], [role="dialog"]')).toHaveLength(1)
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
    expect(document.querySelector('[role="alertdialog"], [role="dialog"]')).toBeNull()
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
    // Its label names the word; shown in the empty field too, it would look typed already.
    expect([input.labels?.[0]?.textContent, input.placeholder]).toEqual(['Type OrdersDB to confirm running on Production:', ''])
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
    // Said into the window's one live region, already there, as the cost prompt's words are.
    expect(document.querySelector('[data-query-prompt-status] [data-query-prompt-tab="t1"]')!.textContent).toBe('Query t1: Confirm Production Execution. Waiting for safety confirmation.')
    // Coming back to the query (SqlEditorHost.focusText) lands on the prompt's Cancel.
    expect(focusQueryPrompt(view.host())).toBe(true)
    expect(document.activeElement).toBe(button(view.safety()!, 'Cancel'))
  })

  it('leaves focus where it is when a typed-name confirmation opens in a window the user is not in', async () => {
    const { safetyPrompts, workbench } = makeWorkbench()
    const childDoc = document.implementation.createHTMLDocument('Popout')
    vi.spyOn(childDoc, 'hasFocus').mockReturnValue(false)
    const view = mountQuery(workbench, 'pop', childDoc)
    await act(async () => { void safetyPrompts.ask(safetyRequest('pop', { requireTypedName: 'OrdersDB' })) })
    expect(view.safety()).not.toBeNull()
    expect(childDoc.activeElement === null || childDoc.activeElement === childDoc.body).toBe(true)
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

  it('takes focus on its chosen mode, as its modal does, when focus is with the query', async () => {
    const { multiExecutePrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    await act(async () => { void multiExecutePrompts.ask(runModeRequest('t1')) })
    const chosen = view.runMode()!.querySelector<HTMLInputElement>('input[type="radio"][value="fireAndForget"]')!
    expect(chosen.checked).toBe(true)
    expect(document.activeElement).toBe(chosen)
    // Coming back to the query lands there too.
    view.editor().focus()
    expect(focusQueryPrompt(view.host())).toBe(true)
    expect(document.activeElement).toBe(chosen)
  })

  it('keeps its choices and finished dry runs when drawn again, and never runs those dry runs twice', async () => {
    const { multiExecutePrompts, workbench } = makeWorkbench()
    const estimator = vi.fn<BigQueryDryRunEstimator>(async () => ({ ok: true, value: { bytesProcessed: 1024 } }))
    const first = mountRunModeQuery(workbench, 't1', estimator)
    let answer!: Promise<MultiExecuteChoice | undefined>
    await act(async () => { answer = multiExecutePrompts.ask(bigQueryRunModeRequest('t1')) })
    await settle(); await settle()
    expect(estimator).toHaveBeenCalledTimes(2)
    const sequential = () => checkbox(first.form(), 'Sequential rollout')
    expect(sequential().checked).toBe(false)
    await act(async () => { sequential().click() })
    expect(sequential().checked).toBe(true)

    // Drawn again, as when its tab is hidden and shown or the query moves to another window.
    first.unmount()
    const again = mountRunModeQuery(workbench, 't1', estimator, document.implementation.createHTMLDocument('Popout'))
    await settle()
    expect(checkbox(again.form(), 'Sequential rollout').checked).toBe(true)
    expect(estimator).toHaveBeenCalledTimes(2)
    const submit = again.form().querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(submit.disabled).toBe(false)
    await act(async () => { submit.click() })
    await expect(answer).resolves.toMatchObject({ mode: 'fireAndForget', sequential: true })
  })
})

describe('QueryRunModePrompt focus when a dry run disables the focused control', () => {
  it('takes no focus in a window the user is not in, even when Coordinated Transaction is unavailable from the start', async () => {
    const { multiExecutePrompts, workbench } = makeWorkbench()
    const childDoc = document.implementation.createHTMLDocument('Popout')
    vi.spyOn(childDoc, 'hasFocus').mockReturnValue(false)
    const view = mountQuery(workbench, 'pop', childDoc)
    await act(async () => { void multiExecutePrompts.ask({ ...runModeRequest('pop'), sql: "BACKUP DATABASE Sales TO DISK = 'NUL';" }) })
    expect(view.runMode()!.querySelector<HTMLInputElement>('input[value="transaction"]')!.disabled).toBe(true)
    expect(childDoc.activeElement === null || childDoc.activeElement === childDoc.body).toBe(true)
  })

  it('runs again, when drawn again, the dry runs that had not finished', async () => {
    const { multiExecutePrompts, workbench } = makeWorkbench()
    const pending = vi.fn<BigQueryDryRunEstimator>(() => new Promise(() => {}))
    const first = mountRunModeQuery(workbench, 't1', pending)
    await act(async () => { void multiExecutePrompts.ask(bigQueryRunModeRequest('t1')) })
    await settle()
    expect(pending).toHaveBeenCalledTimes(2)
    first.unmount()
    const done = vi.fn<BigQueryDryRunEstimator>(async () => ({ ok: true, value: { bytesProcessed: 1024 } }))
    const again = mountRunModeQuery(workbench, 't1', done)
    await settle(); await settle()
    expect(done).toHaveBeenCalledTimes(2)
    expect(again.form().querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false)
  })

  it('moves focus the control dropped to the page onto Fire and Forget, so Tab and Escape still work', async () => {
    const { multiExecutePrompts, workbench } = makeWorkbench()
    const results: ((value: Awaited<ReturnType<BigQueryDryRunEstimator>>) => void)[] = []
    const estimator = vi.fn<BigQueryDryRunEstimator>(() => new Promise(resolve => { results.push(resolve) }))
    const view = mountRunModeQuery(workbench, 't1', estimator)
    await act(async () => { void multiExecutePrompts.ask(bigQueryRunModeRequest('t1')) })
    await settle()
    const preflight = checkbox(view.form(), 'Pre-flight Dry Run')
    preflight.focus()
    // The emulator's dry run disables the focused checkbox; Chromium then drops focus to the page.
    preflight.blur()
    expect(document.activeElement).toBe(document.body)
    await act(async () => { results.forEach(resolve => resolve({ ok: true, value: { bytesProcessed: 0, faked: true } })) })
    await settle()
    expect(preflight.disabled).toBe(true)
    expect(document.activeElement).toBe(view.form().querySelector('input[type="radio"][value="fireAndForget"]'))
  })
})

describe('WorkspaceService.switchTo focus (a prompt notice Show from SSIS Studio)', () => {
  it('hands the focus asked for to the next drawn switch once, and a later switch drops it', () => {
    const workspace = new WorkspaceService()
    cleanups.push(() => workspace.dispose())
    const focus = vi.fn(() => true)
    workspace.switchTo('ssis')
    expect(workspace.switchTo('sql', { focus })).toBe(true)
    expect(workspace.takeReturnFocus()).toBe(focus)
    expect(workspace.takeReturnFocus()).toBeUndefined()
    workspace.switchTo('ssis')
    workspace.switchTo('sql', { focus })
    workspace.switchTo('ssis')
    expect(workspace.takeReturnFocus()).toBeUndefined()
    // Nothing is drawn for the workspace already open, so no later switch may take its focus.
    workspace.switchTo('ssis', { focus })
    expect(workspace.takeReturnFocus()).toBeUndefined()
  })
})

describe('A safety or Run Mode prompt that opens out of sight', () => {
  function watch(prompts: SafetyPromptService | MultiExecutePromptService, key: (tabId: string) => string, waitingFor: string) {
    const toasts = new Map<string, { key?: string; message: string; actions?: readonly { label: string; run: () => void }[] }>()
    const notifications = { notify: vi.fn((toast: { key?: string; message: string }) => { toasts.set(toast.key!, toast); return 1 }), dismissByKey: vi.fn((k: string) => { toasts.delete(k) }) }
    const show = vi.fn()
    const stop = watchPromptNotices({ prompts, notifications, key, waitingFor, name: tabId => `Query ${tabId}`, show })
    cleanups.push(stop)
    return { toasts, notifications, show }
  }

  it('tells the window the user is in, with Show, about a safety prompt whose query is not on screen, and not one that is', async () => {
    const { safetyPrompts, workbench } = makeWorkbench()
    const { toasts, show } = watch(safetyPrompts, safetyPromptNoticeKey, 'safety confirmation')
    // Drawn in the window the user is in: the prompt itself is there.
    mountQuery(workbench, 'shown')
    await act(async () => { void safetyPrompts.ask(safetyRequest('shown')) })
    expect(toasts.size).toBe(0)
    // Its tab not in view (no window draws it): a notice names the query, and Show goes to it.
    await act(async () => { void safetyPrompts.ask(safetyRequest('hidden')) })
    const notice = toasts.get(safetyPromptNoticeKey('hidden'))!
    expect(notice).toMatchObject({ severity: 'warning', autoHide: false, message: 'Query hidden is waiting for safety confirmation.' })
    notice.actions![0]!.run()
    expect(show).toHaveBeenCalledWith('hidden')
    // Answered from elsewhere (its run stopped): the notice goes with it.
    await act(async () => { safetyPrompts.cancel(safetyPrompts.shownFor('hidden')!.id) })
    expect(toasts.size).toBe(0)
  })

  it('keeps the notice of a prompt that took focus quietly in a minimized window, where focus was with its query', async () => {
    const { safetyPrompts, workbench } = makeWorkbench()
    const notifications = { notify: vi.fn(() => 1), dismissByKey: vi.fn() }
    const popout = document.implementation.createHTMLDocument('Popout')
    vi.spyOn(popout, 'hasFocus').mockReturnValue(false)
    const view = mountQuery({ ...workbench, notifications } as unknown as Workbench, 'pop', popout)
    view.editor().focus()
    const { toasts } = watch(safetyPrompts, safetyPromptNoticeKey, 'safety confirmation')
    await act(async () => { void safetyPrompts.ask(safetyRequest('pop')) })
    // Focus waits on its Cancel for the user's return, without counting as the user finding it.
    expect(popout.activeElement).toBe(button(view.safety()!, 'Cancel'))
    expect(notifications.dismissByKey).not.toHaveBeenCalled()
    expect(toasts.get(safetyPromptNoticeKey('pop'))?.message).toBe('Query pop is waiting for safety confirmation.')
  })

  it('tells a prompt in the main window minimized with query windows open, whose page still reports itself focused', async () => {
    const { safetyPrompts, workbench } = makeWorkbench()
    const notifications = { notify: vi.fn(() => 1), dismissByKey: vi.fn() }
    // LiveService's page: hidden while main is minimized, though its document stays visible and reports focus.
    let hidden = true
    const listeners = new Set<() => void>()
    const live = { page: { hidden: () => hidden, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } } }
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const view = mountQuery({ ...workbench, notifications, live } as unknown as Workbench, 't1')
    view.editor().focus()
    const { toasts } = watch(safetyPrompts, safetyPromptNoticeKey, 'safety confirmation')
    await act(async () => { void safetyPrompts.ask(safetyRequest('t1')) })
    expect(toasts.get(safetyPromptNoticeKey('t1'))?.message).toBe('Query t1 is waiting for safety confirmation.')
    // Focus waits on Cancel for the user's return, which does not take the notice down.
    expect(document.activeElement).toBe(button(view.safety()!, 'Cancel'))
    expect(notifications.dismissByKey).not.toHaveBeenCalled()
    // Main restored: its page shows again (after its window's focus, which found it still hidden), and the user has found it.
    window.dispatchEvent(new FocusEvent('focus'))
    expect(notifications.dismissByKey).not.toHaveBeenCalled()
    hidden = false
    act(() => { listeners.forEach(listener => listener()) })
    expect(notifications.dismissByKey).toHaveBeenCalledWith(safetyPromptNoticeKey('t1'), { silent: true })
  })

  it('tells a Run Mode prompt in a minimized query window, and takes the notice down once focus finds it on screen', async () => {
    const { multiExecutePrompts, workbench } = makeWorkbench()
    const notifications = { notify: vi.fn(() => 1), dismissByKey: vi.fn() }
    const popout = document.implementation.createHTMLDocument('Popout')
    Object.defineProperty(popout, 'visibilityState', { configurable: true, get: () => 'hidden' })
    vi.spyOn(popout, 'hasFocus').mockReturnValue(true)
    const view = mountQuery({ ...workbench, notifications } as unknown as Workbench, 'pop', popout)
    const { toasts } = watch(multiExecutePrompts, runModePromptNoticeKey, 'its Run Mode choice')
    await act(async () => { void multiExecutePrompts.ask(runModeRequest('pop')) })
    expect(toasts.get(runModePromptNoticeKey('pop'))?.message).toBe('Query pop is waiting for its Run Mode choice.')
    const chosen = () => view.runMode()!.querySelector<HTMLInputElement>('input[type="radio"]:checked')!
    // Focus there while the window is still minimized is not the user finding it; once the window shows, it is.
    act(() => { chosen().focus() })
    expect(notifications.dismissByKey).not.toHaveBeenCalled()
    Object.defineProperty(popout, 'visibilityState', { configurable: true, get: () => 'visible' })
    act(() => { chosen().blur(); chosen().focus() })
    expect(notifications.dismissByKey).toHaveBeenCalledWith(runModePromptNoticeKey('pop'), { silent: true })
  })

  it('has Show put focus on the prompt when it is drawn, even before its window comes forward, and spends the request', async () => {
    const { safetyPrompts, workbench } = makeWorkbench()
    await act(async () => { void safetyPrompts.ask(safetyRequest('t1')) })
    const id = safetyPrompts.shownFor('t1')!.id
    // Focusing the query (SqlEditorHost.focusText) before its tab is drawn asks its prompt for focus.
    safetyPrompts.requestFocus('t1')
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    const query = mountQuery(workbench, 't1')
    expect(document.activeElement).toBe(button(query.safety()!, 'Cancel'))
    expect(safetyPrompts.takeFocusRequest(id)).toBe(false)
  })

  it('Show brings back a minimized main window, and from SSIS Studio focuses the waiting prompt once the SQL workspace shows', async () => {
    const { safetyPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const workspace = new WorkspaceService()
    cleanups.push(() => workspace.dispose())
    workspace.switchTo('ssis')
    await act(async () => { void safetyPrompts.ask(safetyRequest('t1')) })
    const calls: string[] = []
    const deps = (windowId: string | undefined) => ({
      documents: { activate: (id: string) => { calls.push(`activate ${id}`) }, focusActive: () => { calls.push('focus') } },
      editorGroups: { windowOf: () => windowId },
      workspace,
      raiseMain: () => { calls.push('raise main') }
    })
    showWaitingQuery(deps(undefined), 't1')
    expect(calls.splice(0)).toEqual(['raise main', 'activate t1', 'focus'])
    expect(workspace.active).toBe('sql')
    // App runs the switch's focus first, once the SQL Workbench is drawn again: the prompt this notice named.
    expect(workspace.takeReturnFocus()?.()).toBe(true)
    expect(document.activeElement).toBe(button(view.safety()!, 'Cancel'))
    // A query in a window of its own: neither the main window nor its workspace changes.
    workspace.switchTo('ssis')
    showWaitingQuery(deps('popout-1'), 't1')
    expect(calls.splice(0)).toEqual(['activate t1', 'focus'])
    expect(workspace.active).toBe('ssis')
  })

  it('counts a query out of sight where it is drawn: a minimized or unfocused window, or a hidden workspace', () => {
    const host = document.body.appendChild(document.createElement('div'))
    cleanups.push(() => host.remove())
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    expect(promptOnScreen(host)).toBe(true)
    host.inert = true
    expect(promptOnScreen(host)).toBe(false)
    host.inert = false
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    expect(promptOnScreen(host)).toBe(false)
  })
})
