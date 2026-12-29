// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StrictMode, act, createElement, useLayoutEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import BigQueryCostPrompt, { QueryCostPrompt, useTabCostPrompt } from '../src/renderer/src/BigQueryCostPrompt'
import { promptStatusOf } from '../src/renderer/src/query-prompt-focus'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { CostPromptService, multiCostPromptText, promptTurnLockFor, type MultiProjectCostPromptRequest } from '../src/renderer/src/services/bigquery-cost-prompt'
import { focusInPlace, focusQueryPrompt, promptHoldsTab, returnFocusTo } from '../src/renderer/src/core/focus'
import { guardModals, syncModalInert } from '../src/renderer/src/core/modal-guard'
import { focusedEditor } from '../src/renderer/src/editor/actions'
import { costPromptNoticeKey } from '../src/renderer/src/services/cost-prompt-notices'
import { trackOverflowWidgets } from '../src/renderer/src/editor/overflow-widgets'
import { focusOutput } from '../src/renderer/src/contributions/output-focus'
import Toasts, { focusToastOwner } from '../src/renderer/src/kit/Toasts'
import { NotificationService } from '../src/renderer/src/core/notifications'
import { workbenchFixture } from './fixtures/workbench'
import { stylesheetRules } from './fixtures/css-rules'
import { outputHeld } from '../src/renderer/src/contributions/output-target'
import { TestEditor } from './fixtures/documents'
import type { DocumentService } from '../src/renderer/src/services/documents'
import type { CostPromptAnswer, CostPromptRequest } from '../src/renderer/src/services/bigquery-cost'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const GiB = 2 ** 30
const cleanups: (() => void)[] = []

afterEach(() => {
  cleanups.splice(0).reverse().forEach(fn => fn())
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

const request = (tabId: string | undefined, connection: string, extra: Partial<CostPromptRequest> = {}): CostPromptRequest => ({
  prompt: { kind: 'threshold', bytes: 20 * GiB },
  connection,
  thresholdBytes: 10 * GiB,
  prices: true,
  ...tabId ? { tabId } : {},
  ...extra
})

/** A query's editor and output as QuerySplit draws them: `.query-split` (inert while a prompt shows, with a focusable
 *  editor stand-in) and the tab's QueryCostPrompt as the last child of `.query-split-host`. */
function QueryHarness({ tabId }: { readonly tabId: string }) {
  const host = useRef<HTMLDivElement>(null)
  const asking = !!useTabCostPrompt(tabId)
  return createElement('div', { className: 'query-split-host', ref: host, 'data-query-document': tabId },
    createElement('div', { className: 'query-split', inert: asking ? true : undefined },
      createElement('textarea', { 'aria-label': `Editor ${tabId}` }),
      createElement('div', { popover: 'manual', 'aria-label': `Output progress ${tabId}` }),
      createElement('div', { 'data-output-panel': 'results', 'data-output-owner': tabId, tabIndex: -1 },
        createElement('button', { 'data-output-tab': '', 'aria-selected': 'true' }, 'Results'))),
    createElement(QueryCostPrompt, { tabId, name: `Query ${tabId}`, host }))
}

/** A query as QuerySplit keeps it: its host always drawn, its prompt only while its tab is `visible`, `place` its editor
 *  group (whose editor is moved into `slot` by hand, as the editor area moves a group's one editor). */
function SplitHarness({ tabId, visible, place }: { readonly tabId: string; readonly visible: boolean; readonly place?: string }) {
  const host = useRef<HTMLDivElement>(null)
  const asking = !!useTabCostPrompt(tabId)
  useLayoutEffect(() => { if (visible && host.current) promptStatusOf(host.current.ownerDocument) }, [visible])
  return createElement('div', { className: 'query-split-host', ref: host, 'data-query-document': tabId },
    createElement('div', { className: 'query-split', inert: visible && asking ? true : undefined }, createElement('div', { className: 'slot' })),
    visible && createElement(QueryCostPrompt, { tabId, name: `Query ${tabId}`, host, place }))
}

/** `editors`: documents.editorOf finds the harness's editor stand-in, as the editor area finds a query's editor. */
function makeWorkbench({ editors = false }: { readonly editors?: boolean } = {}) {
  const costPrompts = new CostPromptService()
  const execute = vi.fn(async () => {})
  const editorOf = (tabId: string) => editors ? document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="Editor ${tabId}"]`) ?? undefined : undefined
  const notifications = { dismissByKey: vi.fn() }
  // A Peek card opened beside a name in an editor (Alt+F12), anchored to `anchor`.
  const peek = { anchor: undefined as Element | undefined, asking: false, close: vi.fn(), getSnapshot: () => ({ open: peek.anchor ? { anchor: { element: peek.anchor } } : undefined }) }
  // Options opens in a dialog window of its own, as in the app.
  const workbench = { costPrompts, commands: { execute }, documents: { editorOf }, notifications, peek, dialogWindows: true } as unknown as Workbench
  cleanups.push(() => costPrompts.dispose())
  return { costPrompts, workbench, notifications, peek, execute }
}

/** Mounts `children` in a new `.query-document` of `doc` (the main window's, or a popout's). */
function mountQuery(workbench: Workbench, tabId: string, doc: Document = document, { strict = false }: { readonly strict?: boolean } = {}) {
  const queryDocument = doc.body.appendChild(doc.createElement('div'))
  queryDocument.className = 'query-document'
  const container = queryDocument.appendChild(doc.createElement('div'))
  let root: ReturnType<typeof createRoot> | undefined
  // A new root each time, as when the query's editor is drawn again in another window.
  const mount = () => {
    root = createRoot(container)
    const tree = createElement(WorkbenchProvider, { workbench, children: createElement(QueryHarness, { tabId }) })
    // StrictMode, as the app renders: development replays each effect once (cleanup, then again).
    act(() => { root!.render(strict ? createElement(StrictMode, null, tree) : tree) })
  }
  const unmount = () => {
    const current = root
    root = undefined
    if (current) act(() => current.unmount())
  }
  mount()
  cleanups.push(() => { unmount(); queryDocument.remove() })
  return {
    host: () => queryDocument.querySelector<HTMLElement>('.query-split-host')!,
    editor: () => queryDocument.querySelector<HTMLTextAreaElement>('textarea')!,
    form: () => queryDocument.querySelector<HTMLFormElement>('form.bigquery-cost-prompt'),
    queryDocument,
    unmount,
    remount: mount
  }
}

/** The window's live region its query prompts speak into. */
const statusRegion = () => document.querySelector<HTMLElement>('[data-query-prompt-status][role="status"][aria-live="polite"][aria-atomic="false"]')!

const button = (form: HTMLFormElement, label: string) => [...form.querySelectorAll('button')].find(item => item.textContent?.trim() === label)!

/** Tracks whether a promise has settled, to show a prompt still waits for its answer. */
function track(promise: Promise<CostPromptAnswer>) {
  const state: { answer?: CostPromptAnswer } = {}
  void promise.then(answer => { state.answer = answer })
  return state
}

const settle = async () => { await act(async () => { await Promise.resolve() }) }

describe('QueryCostPrompt (a query tab\'s BigQuery cost prompt, over its own editor)', () => {
  it('draws a tab\'s prompt in place inside its host as a non-modal dialog (not an alert: it may open without focus, and is announced once by its query); nothing is portalled and the global prompt stays empty', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    // The global, tab-less prompt mounted alongside, as App does.
    const globalContainer = document.body.appendChild(document.createElement('div'))
    const globalRoot = createRoot(globalContainer)
    act(() => { globalRoot.render(createElement(WorkbenchProvider, { workbench, children: createElement(BigQueryCostPrompt) })) })
    cleanups.push(() => { act(() => globalRoot.unmount()); globalContainer.remove() })
    const bodyChildren = document.body.children.length

    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'prod-analytics')) })

    const form = view.form()!
    expect(form).not.toBeNull()
    expect(form.getAttribute('role')).toBe('dialog')
    expect(form.hasAttribute('aria-modal')).toBe(false)
    expect(form.parentElement!.classList.contains('document-prompt-layer')).toBe(true)
    expect(view.host().contains(form)).toBe(true)
    expect(view.host().lastElementChild).toBe(form.parentElement)
    expect(form.textContent).toContain('prod-analytics')
    // The query's editor and output wait behind it.
    expect(view.host().querySelector('.query-split')!.hasAttribute('inert')).toBe(true)
    // Nothing portalled to the body, and the global prompt draws nothing for a tab's prompt.
    expect(document.body.children.length).toBe(bodyChildren)
    expect(document.querySelectorAll('form.bigquery-cost-prompt')).toHaveLength(1)
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(document.querySelector('[aria-modal]')).toBeNull()
    expect(globalContainer.childElementCount).toBe(0)
    expect(costPrompts.getSnapshot().pending).toBeUndefined()
    expect(costPrompts.shownFor('t1')?.request).toMatchObject({ connection: 'prod-analytics', tabId: 't1' })

    await act(async () => { button(form, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
    expect(view.form()).toBeNull()
    expect(view.host().querySelector('.query-split')!.hasAttribute('inert')).toBe(false)
  })

  it('shows two tabs\' prompts side by side; answering one resolves only that one and leaves the other on screen', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const first = mountQuery(workbench, 't1')
    const second = mountQuery(workbench, 't2')

    let a1!: Promise<CostPromptAnswer>, a2!: Promise<CostPromptAnswer>
    await act(async () => {
      a1 = costPrompts.ask(request('t1', 'first-project'))
      a2 = costPrompts.ask(request('t2', 'second-project'))
    })
    const t1 = track(a1), t2 = track(a2)
    expect(first.form()!.textContent).toContain('first-project')
    expect(second.form()!.textContent).toContain('second-project')
    expect(document.querySelectorAll('form.bigquery-cost-prompt')).toHaveLength(2)
    expect(costPrompts.shown()).toHaveLength(2)

    await act(async () => { first.form()!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click() })
    await expect(a1).resolves.toEqual({ run: true, dontAskAgain: false })
    await settle()
    expect(t1.answer).toEqual({ run: true, dontAskAgain: false })
    expect(t2.answer).toBeUndefined()
    expect(first.form()).toBeNull()
    expect(second.form()!.textContent).toContain('second-project')
    expect(costPrompts.shownFor('t2')).toBeDefined()

    await act(async () => { button(second.form()!, 'Cancel').click() })
    await expect(a2).resolves.toEqual({ run: false })
  })

  it('draws a popout query\'s prompt in that window\'s document, not the main one', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const childDoc = document.implementation.createHTMLDocument('Popout')
    expect(childDoc).not.toBe(document)
    const view = mountQuery(workbench, 'pop', childDoc)

    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('pop', 'popout-project')) })

    const form = view.form()!
    expect(form).not.toBeNull()
    expect(form.ownerDocument).toBe(childDoc)
    expect(childDoc.querySelector('form.bigquery-cost-prompt')).toBe(form)
    expect(form.closest('.query-split-host')).toBe(view.host())
    expect(document.querySelector('form.bigquery-cost-prompt')).toBeNull()
    expect(document.querySelector('.document-prompt-layer')).toBeNull()
    // Focus was nowhere in the popout (its body), so the prompt takes it there, not in the main window.
    expect(childDoc.activeElement).toBe(button(form, 'Cancel'))
    expect(form.contains(document.activeElement)).toBe(false)

    // Answered from the popout's own document.
    await act(async () => { button(form, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
    expect(childDoc.querySelector('form.bigquery-cost-prompt')).toBeNull()
  })

  it('takes focus (Cancel) when focus is with its query, and never steals it from work elsewhere', async () => {
    expect(document.hasFocus()).toBe(true)
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const other = mountQuery(workbench, 't2')
    // An input outside both queries (the Object Explorer filter, say).
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())

    // Focus in t1's query document: its prompt takes it.
    view.editor().focus()
    expect(document.activeElement).toBe(view.editor())
    let a1!: Promise<CostPromptAnswer>
    await act(async () => { a1 = costPrompts.ask(request('t1', 'focused-project')) })
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))

    // Focus elsewhere: t2's prompt opens without taking it.
    elsewhere.focus()
    expect(document.activeElement).toBe(elsewhere)
    let a2!: Promise<CostPromptAnswer>
    await act(async () => { a2 = costPrompts.ask(request('t2', 'background-project')) })
    expect(other.form()).not.toBeNull()
    expect(document.activeElement).toBe(elsewhere)

    // Closing the background prompt does not take focus back from the user's work either.
    await act(async () => { button(other.form()!, 'Cancel').click() })
    await expect(a2).resolves.toEqual({ run: false })
    expect(document.activeElement).toBe(elsewhere)

    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(a1).resolves.toEqual({ run: false })
  })

  it('in a window the user is not in, moves focus that was with its query to Cancel for their return, without raising the window', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    // The user went to another application during the estimate.
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    const raise = vi.spyOn(window, 'focus')
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'unfocused-window')) })
    // The editor turns inert (a browser takes its focus away): focus waits on Cancel instead of nowhere.
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    expect(raise).not.toHaveBeenCalled()
    expect(statusRegion().textContent).toBe('Query t1: Run this query? Waiting for cost confirmation.')
    // Answered, focus goes back to the editor.
    vi.mocked(document.hasFocus).mockReturnValue(true)
    await act(async () => { view.form()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await expect(answer).resolves.toEqual({ run: false })
    await settle()
    expect(document.activeElement).toBe(view.editor())
  })

  it('closing unanswered in a window the user is not in, after taking focus there, gives it back to the editor there without raising the window', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    const raise = vi.spyOn(window, 'focus')
    let asks = true
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'mooted-away'), undefined, () => asks) })
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    // A choice made in another window (Tools › Options, another query's Don't ask again) makes it moot.
    asks = false
    await act(async () => { costPrompts.recheck() })
    await expect(answer).resolves.toMatchObject({ run: true, moot: true })
    await settle()
    expect(view.form()).toBeNull()
    expect(document.activeElement).toBe(view.editor())
    expect(raise).not.toHaveBeenCalled()
  })

  it('in a window the user is not in, takes no focus that was elsewhere there, or nowhere', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'other-work')) })
    expect(document.activeElement).toBe(elsewhere)
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
    elsewhere.blur()
    await act(async () => { answer = costPrompts.ask(request('t1', 'nowhere')) })
    expect(document.activeElement).toBe(document.body)
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it('keeps what it knows through React replaying its effects (StrictMode, as the app renders): it is announced, and gives focus back', async () => {
    const { costPrompts, workbench } = makeWorkbench({ editors: true })
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    // Asked while its tab is hidden, then drawn as the tab comes into view.
    let quiet!: Promise<CostPromptAnswer>
    await act(async () => { quiet = costPrompts.ask(request('t1', 'replayed-quiet')) })
    const view = mountQuery(workbench, 't1', document, { strict: true })
    await settle()
    expect(document.activeElement).toBe(elsewhere)
    expect(statusRegion().textContent).toBe('Query t1: Run this query? Waiting for cost confirmation.')
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(quiet).resolves.toEqual({ run: false })
    // Drawn while Ctrl+Tab focuses its query: it takes focus, and Escape gives it back to the editor.
    view.unmount()
    let focused!: Promise<CostPromptAnswer>
    await act(async () => { focused = costPrompts.ask(request('t1', 'replayed-focused')) })
    // Focus is nowhere as the tab comes into view, so Escape gives it to the query's editor.
    elsewhere.blur()
    costPrompts.requestFocus('t1')
    view.remount()
    await settle()
    const form = view.form()!
    expect(document.activeElement).toBe(button(form, 'Cancel'))
    await act(async () => { form.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await expect(focused).resolves.toEqual({ run: false })
    await settle()
    expect(document.activeElement).toBe(view.editor())
  })

  it('notes that focus is in the next prompt of its queue, which finds it already on Cancel, so the query keeps it when it moves', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    let first!: Promise<CostPromptAnswer>, second!: Promise<CostPromptAnswer>
    await act(async () => {
      first = costPrompts.ask(request('t1', 'first-in-queue'))
      second = costPrompts.ask(request('t1', 'second-in-queue'))
    })
    const cancel = button(view.form()!, 'Cancel')
    expect(document.activeElement).toBe(cancel)
    // Focused, it is not announced: focus on it says what it is.
    expect(statusRegion().textContent).toBe('')
    await act(async () => { view.form()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await expect(first).resolves.toEqual({ run: false })
    const next = costPrompts.shownFor('t1')!
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    expect(costPrompts.hadFocus(next.id)).toBe(true)
    // Focus stays on the same Cancel, which tells nothing new: the next prompt is announced.
    expect(statusRegion().textContent).toBe('Query t1: Run this query? Waiting for cost confirmation.')
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(second).resolves.toEqual({ run: false })
  })

  it('focuses a remembered element in place, or the prompt its query waits behind (switching back to the SQL workspace)', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    focusInPlace(view.editor())
    expect(document.activeElement).toBe(view.editor())
    elsewhere.focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'remembered-editor')) })
    expect(document.activeElement).toBe(elsewhere)
    focusInPlace(view.editor())
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it('cancels on Escape and gives focus back to the element that had it', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()

    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'escape-project')) })
    const form = view.form()!
    expect(document.activeElement).toBe(button(form, 'Cancel'))

    // Enter never runs its OK: not on Don't ask again (ticked, as before a run), nor on Cancel (a button presses itself).
    const optOut = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    await act(async () => { optOut.click() })
    expect(optOut.checked).toBe(true)
    let settled = false
    void answer.then(() => { settled = true })
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(async () => { optOut.dispatchEvent(enter) })
    await settle()
    expect(enter.defaultPrevented).toBe(true)
    expect(settled).toBe(false)
    expect(view.form()).not.toBeNull()
    await act(async () => { button(form, 'Cancel').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(view.form()).not.toBeNull()

    await act(async () => { form.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await expect(answer).resolves.toEqual({ run: false })
    await settle()
    expect(view.form()).toBeNull()
    expect(view.host().querySelector('.query-split')!.hasAttribute('inert')).toBe(false)
    expect(document.activeElement).toBe(view.editor())
  })

  it('keeps Don\'t ask again (box and scope) across a remount of the same open prompt, and sends it with Run', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')

    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'draft-project', { tabScope: true })) })
    const form = view.form()!
    const box = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    const scope = form.querySelector<HTMLSelectElement>('select')!
    expect(box.checked).toBe(false)
    expect(scope.disabled).toBe(true)
    await act(async () => { box.click() })
    expect(box.checked).toBe(true)
    await act(async () => {
      scope.value = 'connection'
      scope.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const id = costPrompts.shownFor('t1')!.id
    expect(costPrompts.draft(id)).toEqual({ checked: true, scope: 'connection' })

    // The query's editor is drawn again (moved to another window): the open prompt keeps its choice.
    view.unmount()
    expect(view.form()).toBeNull()
    expect(costPrompts.shownFor('t1')?.id).toBe(id)
    view.remount()
    const again = view.form()!
    expect(again).not.toBe(form)
    expect(again.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true)
    expect(again.querySelector<HTMLSelectElement>('select')!.value).toBe('connection')
    expect(again.querySelector<HTMLSelectElement>('select')!.disabled).toBe(false)

    await act(async () => { again.querySelector<HTMLButtonElement>('button[type="submit"]')!.click() })
    await expect(answer).resolves.toEqual({ run: true, dontAskAgain: true, scope: 'connection' })
    expect(costPrompts.draft(id)).toBeUndefined()
  })

  it('keeps a second prompt in the same tab waiting until the first is answered, then shows it in the same host', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')

    let a1!: Promise<CostPromptAnswer>, a2!: Promise<CostPromptAnswer>
    await act(async () => {
      a1 = costPrompts.ask(request('t1', 'first-run'))
      a2 = costPrompts.ask(request('t1', 'second-run'))
    })
    const t2 = track(a2)
    expect(view.host().querySelectorAll('form.bigquery-cost-prompt')).toHaveLength(1)
    expect(view.form()!.textContent).toContain('first-run')
    expect(view.form()!.textContent).not.toContain('second-run')
    expect(costPrompts.shown()).toHaveLength(1)

    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(a1).resolves.toEqual({ run: false })
    await settle()
    expect(t2.answer).toBeUndefined()
    expect(view.host().querySelectorAll('form.bigquery-cost-prompt')).toHaveLength(1)
    expect(view.form()!.textContent).toContain('second-run')
    expect(view.host().contains(view.form())).toBe(true)

    await act(async () => { view.form()!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click() })
    await expect(a2).resolves.toEqual({ run: true, dontAskAgain: false })
    expect(view.form()).toBeNull()
  })

  it('takes focus back when its query is drawn again in another window, if focus was in the prompt', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'moving-project')) })
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    // Moved to another window: the old editor goes, and focus is nowhere in the new one.
    view.unmount()
    view.remount()
    await settle()
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    // Focus left the prompt for other work before the move: drawn again, it leaves focus there.
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    view.unmount()
    view.remount()
    await settle()
    expect(document.activeElement).toBe(elsewhere)
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it('takes focus back in the window its query moves to, over other work there, only because focus was in the prompt', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'torn-off-project')) })
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    view.unmount()
    // The query lands in a query window whose focus is on something else (as a window it docks into might be).
    const childDoc = document.implementation.createHTMLDocument('Popout')
    vi.spyOn(childDoc, 'hasFocus').mockReturnValue(true)
    const other = childDoc.body.appendChild(childDoc.createElement('input'))
    other.focus()
    const moved = mountQuery(workbench, 't1', childDoc)
    ;(workbench.documents as { editorOf: (tabId: string) => HTMLElement | undefined }).editorOf = tabId => tabId === 't1' ? moved.editor() : undefined
    await settle()
    expect(childDoc.activeElement).toBe(button(moved.form()!, 'Cancel'))
    await act(async () => { button(moved.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
    await settle()
    // Answered, focus goes to its own editor there, not back to the other work it was taken from.
    expect(childDoc.activeElement).toBe(moved.editor())
  })

  it('takes focus as it is drawn when its query was focused before it was (Show, or Ctrl+Tab to its tab), though its window has not the keyboard yet', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    // The tab is not in view: nothing draws its prompt.
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'background-tab')) })
    // Its query window is coming forward, but has not the keyboard yet.
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    costPrompts.requestFocus('t1')
    const view = mountQuery(workbench, 't1')
    await settle()
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    // The request was for that drawing: drawn again later with focus elsewhere, it takes nothing.
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    view.unmount()
    view.remount()
    await settle()
    expect(document.activeElement).toBe(elsewhere)
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it('waits for a dialog closing over its query to lift the window\'s inert before it takes focus', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const guard = guardModals(document)
    cleanups.push(() => guard.dispose())
    // Go to Line, opened from the query's editor while its estimate is on the way.
    const dialog = document.body.appendChild(document.createElement('div'))
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    const field = dialog.appendChild(document.createElement('input'))
    syncModalInert(document)
    field.focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'behind-a-dialog')) })
    const cancel = button(view.form()!, 'Cancel')
    expect(cancel.closest('[inert]')).not.toBeNull()
    expect(document.activeElement).toBe(field)
    // The dialog gives focus back while it is still in the page, before the guard lifts the inert: focus there would be
    // refused (by happy-dom too) and lost, so the prompt waits for the inert to lift.
    const tries = vi.spyOn(cancel, 'focus')
    returnFocusTo(view.editor())
    expect(tries).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(cancel)
    dialog.remove()
    await vi.waitFor(() => expect(document.activeElement).toBe(cancel))
    await act(async () => { cancel.click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it('draws a Cross-Engine run\'s prompt for several projects over its own query, announced by its title, and answers it', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    const entry = (connectionId: string, label: string) => ({ connectionId, label, prompt: { kind: 'threshold', bytes: 20 * GiB }, thresholdBytes: 10 * GiB } as const)
    const multi: MultiProjectCostPromptRequest = { kind: 'multi', projects: [entry('c1', 'Sales'), entry('c2', 'Finance')], prices: true, totalBytes: 40 * GiB, tabScope: true, tabId: 't1' }
    for (const choice of ['Run', 'Cancel'] as const) {
      let answer!: Promise<CostPromptAnswer>
      await act(async () => { answer = costPrompts.askMulti(multi) })
      const form = view.form()!
      expect(form.classList.contains('bigquery-cost-prompt-multi')).toBe(true)
      expect(view.host().contains(form)).toBe(true)
      expect(form.hasAttribute('aria-modal')).toBe(false)
      expect(view.host().querySelector('.query-split')!.hasAttribute('inert')).toBe(true)
      expect([...form.querySelectorAll('.bigquery-cost-project-name strong')].map(name => name.textContent)).toEqual(['Sales', 'Finance'])
      expect(document.activeElement).toBe(elsewhere)
      expect(statusRegion().textContent).toBe(`Query t1: ${multiCostPromptText(multi).title} Waiting for cost confirmation.`)
      await act(async () => { button(form, choice).click() })
      await expect(answer).resolves.toMatchObject({ run: choice === 'Run' })
      expect(view.form()).toBeNull()
    }
  })

  it('shows a lone Cross-Engine estimate and its warning once, keeping the cap and pricing context', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const dataset = 'orders'.padEnd(1024, 'x')
    for (const prompt of [{ kind: 'threshold', bytes: 20 * GiB }, { kind: 'incomplete', reason: 'script', bytes: 20 * GiB }] as const) {
      await act(async () => {
        void costPrompts.askMulti({ kind: 'multi', tabId: 't1', prices: true, totalBytes: prompt.bytes,
          projects: [{ connectionId: 'c1', label: 'Sales', dataset, environment: 'Production', prompt, thresholdBytes: 10 * GiB, cap: 15 * GiB }] })
      })
      const form = view.form()!
      expect(form.textContent?.match(/20\.00 GiB/g)).toHaveLength(1)
      expect(form.textContent?.match(/\$/g)).toHaveLength(1)
      expect(form.textContent).toContain('on demand')
      const name = form.querySelector('.bigquery-cost-project-name')!
      expect(name.getAttribute('title')).toBe(`Sales (${dataset})`)
      expect(form.querySelector('.bigquery-cost-project-head > .environment-tag')?.textContent).toBe('PROD')
      const header = stylesheetRules().find(rule => rule.selector === '.bigquery-cost-project-head')
      expect(header?.declarations).toContainEqual({ property: 'flex-wrap', value: 'wrap' })
      const clamp = stylesheetRules().find(rule => rule.selector === '.bigquery-cost-project-row:only-child .bigquery-cost-project-name')
      expect(clamp?.declarations).toContainEqual({ property: '-webkit-line-clamp', value: '2' })
      expect(form.textContent).toContain('Exceeds maximum bytes billed (15.00 GiB)')
      expect(form.textContent).not.toContain('Run it?')
      if (prompt.kind === 'threshold') expect(form.textContent?.match(/10\.00 GiB/g)).toHaveLength(1)
      else {
        expect(form.textContent).toContain('may be low')
        expect(form.textContent?.match(/DECLARE/g)).toHaveLength(1)
      }
      await act(async () => { button(form, 'Cancel').click() })
    }
  })

  it('takes no modal turn, so another window\'s Run Mode or safety dialog is not held behind it', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const globalContainer = document.body.appendChild(document.createElement('div'))
    const globalRoot = createRoot(globalContainer)
    act(() => { globalRoot.render(createElement(WorkbenchProvider, { workbench, children: createElement(BigQueryCostPrompt) })) })
    cleanups.push(() => { act(() => globalRoot.unmount()); globalContainer.remove() })
    const lock = promptTurnLockFor(costPrompts)
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'tab-prompt')) })
    expect(view.form()).not.toBeNull()
    expect(lock.getSnapshot()).toBeUndefined()
    // Another dialog takes the turn at once while the query's prompt asks.
    expect(lock.claim('multi')).toBe(true)
    lock.release('multi')
    // A prompt that belongs to no tab does take it.
    let global!: Promise<CostPromptAnswer>
    await act(async () => { global = costPrompts.ask(request(undefined, 'no-tab')) })
    expect(lock.getSnapshot()).toBe('cost')
    await act(async () => { button(document.querySelector<HTMLFormElement>('form[aria-modal]')!, 'Cancel').click() })
    await expect(global).resolves.toEqual({ run: false })
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it("leaves focus on its group's tab strip, arrowed onto its tab, and is announced", async () => {
    const { costPrompts, workbench } = makeWorkbench()
    // The tab strip of its group, where arrowing activates the tab whose query waits: drawn as the tab comes into view.
    const view = mountQuery(workbench, 't1')
    view.unmount()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'arrowed-onto')) })
    const strip = view.queryDocument.appendChild(document.createElement('div'))
    strip.className = 'dv-tabs-and-actions-container'
    const tab = strip.appendChild(document.createElement('div'))
    tab.className = 'dv-tab'
    tab.tabIndex = 0
    tab.appendChild(document.createElement('div')).dataset.tabId = 't1'
    tab.focus()
    view.remount()
    await settle()
    expect(document.activeElement).toBe(tab)
    expect(statusRegion().textContent).toBe('Query t1: Run this query? Waiting for cost confirmation.')
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it('takes focus from its own tab for a run started there, gives it back, and leaves it on another tab', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const strip = view.queryDocument.appendChild(document.createElement('div'))
    strip.className = 'dv-tabs-and-actions-container'
    const tabOf = (id: string) => {
      const tab = strip.appendChild(document.createElement('div'))
      tab.className = 'dv-tab'
      tab.tabIndex = 0
      tab.appendChild(document.createElement('div')).dataset.tabId = id
      return tab
    }
    // A click on a tab leaves focus on it; Execute, pressed with the mouse, does not move it.
    const own = tabOf('t1'), other = tabOf('t2')
    const ask = async (name: string) => { let answer!: Promise<CostPromptAnswer>; await act(async () => { answer = costPrompts.ask(request('t1', name)) }); return { answer } }
    own.focus()
    const first = await ask('from-its-tab')
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(first.answer).resolves.toEqual({ run: false })
    expect(document.activeElement).toBe(own)
    other.focus()
    const second = await ask('from-another-tab')
    expect(document.activeElement).toBe(other)
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(second.answer).resolves.toEqual({ run: false })
    // Arrowed onto the tab of a query already running its checks: the prompt they end in leaves the strip its focus.
    view.unmount()
    let run = 'run-1'
    Object.assign(workbench, { queries: { getSnapshot: () => ({ t1: { running: { queryId: run } } }) } })
    view.remount()
    own.focus()
    const third = await ask('checks-running')
    expect(document.activeElement).toBe(own)
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(third.answer).resolves.toEqual({ run: false })
    run = 'run-2'
    const fourth = await ask('run-since')
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(fourth.answer).resolves.toEqual({ run: false })
  })

  it('keeps focus in the prompt on a press on its backdrop, the query behind it', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'backdrop-press')) })
    const layer = view.host().querySelector<HTMLElement>('.document-prompt-layer')!
    const press = (target: Element, type: 'pointerdown' | 'mousedown') => {
      const event = new (type === 'pointerdown' ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true })
      target.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect([press(layer, 'pointerdown'), press(layer, 'mousedown')]).toEqual([true, true])
    // Its own controls take focus as usual.
    expect([press(button(view.form()!, 'Cancel'), 'pointerdown'), press(button(view.form()!, 'Cancel'), 'mousedown')]).toEqual([false, false])
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it("opens Options at its setting from Cost settings…, in a popout too, once it has answered Cancel and given its query back focus", async () => {
    for (const where of ['main', 'popout'] as const) {
      const { costPrompts, workbench, execute } = makeWorkbench()
      const doc = where === 'main' ? document : document.implementation.createHTMLDocument('Popout')
      if (doc !== document) vi.spyOn(doc, 'hasFocus').mockReturnValue(true)
      const view = mountQuery(workbench, 't1', doc)
      view.editor().focus()
      let answer!: Promise<CostPromptAnswer>
      await act(async () => { answer = costPrompts.ask(request('t1', `settings-${where}`)) })
      expect(doc.activeElement, where).toBe(button(view.form()!, 'Cancel'))
      expect(view.host().querySelector('.query-split[inert]'), where).not.toBeNull()
      const seen: { focus: Element | null; waiting: boolean }[] = []
      execute.mockImplementation(async () => { seen.push({ focus: doc.activeElement, waiting: !!view.host().querySelector('.query-split[inert]') }) })
      await act(async () => { button(view.form()!, 'Cost settings…').click() })
      await expect(answer, where).resolves.toEqual({ run: false })
      expect(execute, where).toHaveBeenCalledExactlyOnceWith('preferences.options', { setting: 'queryExecution.bigQuery.costPrompt' }, 'api')
      // Answered before Options opens: the prompt is gone, its query no longer waits, and focus is back on its editor.
      expect(seen, where).toEqual([{ focus: view.editor(), waiting: false }])
      expect(view.form(), where).toBeNull()
      view.unmount()
    }
  })

  it("is named for its query, so prompts shown at once in several queries can be told apart", async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const one = mountQuery(workbench, 't1'), two = mountQuery(workbench, 't2')
    let first!: Promise<CostPromptAnswer>, second!: Promise<CostPromptAnswer>
    await act(async () => { first = costPrompts.ask(request('t1', 'named-one')); second = costPrompts.ask(request('t2', 'named-two')) })
    const name = (form: HTMLFormElement) => document.getElementById(form.getAttribute('aria-labelledby')!)!.textContent
    expect([name(one.form()!), name(two.form()!)]).toEqual(['Query t1: Run this query?', 'Query t2: Run this query?'])
    // Its name for assistive technology only: what it shows is the question.
    expect(one.form()!.querySelector('h2 > .visually-hidden')!.textContent).toBe('Query t1: ')
    await act(async () => { button(one.form()!, 'Cancel').click(); button(two.form()!, 'Cancel').click() })
    await expect(first).resolves.toEqual({ run: false })
    await expect(second).resolves.toEqual({ run: false })
  })

  it("says nothing into its window's live region while hidden where it is drawn (behind SSIS Studio): its out-of-sight toast tells it", async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    // The SQL workspace behind SSIS Studio: inert and hidden from assistive technology, the query still drawn.
    view.queryDocument.inert = true
    view.queryDocument.setAttribute('aria-hidden', 'true')
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'behind-ssis')) })
    await settle()
    expect(view.form()).not.toBeNull()
    expect(statusRegion().textContent).toBe('')
    expect(costPrompts.onScreen('t1')).toBe(false)
    await act(async () => { costPrompts.answer(costPrompts.shownFor('t1')!.id, { run: false }) })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it('takes focus as it opens without scrolling its layer to Cancel, so its title and cost show in a short query', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'short-query')) })
    const cancel = button(view.form()!, 'Cancel')
    expect(document.activeElement).toBe(cancel)
    expect(focus.mock.contexts.at(-1)).toBe(cancel)
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true })
    focus.mockRestore()
    await act(async () => { cancel.click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it('a press on its backdrop with focus elsewhere moves focus to the prompt', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'backdrop-from-elsewhere')) })
    expect(document.activeElement).toBe(elsewhere)
    const layer = view.host().querySelector<HTMLElement>('.document-prompt-layer')!
    // A query shorter than the prompt: its layer scrolls, with a scrollbar beside its 300 px.
    vi.spyOn(layer, 'clientWidth', 'get').mockReturnValue(300)
    vi.spyOn(layer, 'clientHeight', 'get').mockReturnValue(120)
    const press = (offsetX: number, offsetY: number) => {
      const event = new PointerEvent('pointerdown', { bubbles: true, cancelable: true })
      Object.defineProperties(event, { offsetX: { value: offsetX }, offsetY: { value: offsetY } })
      layer.dispatchEvent(event)
      return event
    }
    // On its scrollbar: it scrolls, and focus stays where it was.
    let pressed!: Event
    await act(async () => { pressed = press(305, 40) })
    expect(pressed.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(elsewhere)
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    await act(async () => { pressed = press(20, 40) })
    expect(pressed.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    // Without scrolling its layer to Cancel at its foot: its title and cost stay in view.
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true })
    elsewhere.focus()
    expect(focusQueryPrompt(view.host(), { raise: false })).toBe(true)
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true })
    focus.mockRestore()
    await act(async () => { view.form()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it('forgets having focus once focus drops to nothing within its window, but not when the window loses focus', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'focus-dropped')) })
    const id = costPrompts.shownFor('t1')!.id
    const cancel = button(view.form()!, 'Cancel')
    expect(costPrompts.hadFocus(id)).toBe(true)
    // The window loses focus (focus goes nowhere, the window no longer has it): remembered for the user's return.
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    await act(async () => { cancel.blur() })
    expect(costPrompts.hadFocus(id)).toBe(true)
    // Back, then a press on something that takes no focus (the status bar): forgotten.
    hasFocus.mockReturnValue(true)
    cancel.focus()
    await act(async () => { cancel.blur() })
    expect(document.activeElement).toBe(document.body)
    expect(costPrompts.hadFocus(id)).toBe(false)
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it.each(['dismiss', 'clear all'])('returns focus to the waiting query prompt on %s', async action => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    let answer!: Promise<CostPromptAnswer>
    // The user is in a toast when the prompt opens: it takes no focus.
    const notifications = new NotificationService()
    cleanups.push(() => notifications.dispose?.())
    const toastHost = document.body.appendChild(document.createElement('div'))
    const toastRoot = createRoot(toastHost)
    const fallback = vi.fn()
    const draw = () => act(() => { toastRoot.render(createElement(Toasts, { notifications, snapshot: notifications.getSnapshot(), focusFallback: fallback })) })
    cleanups.push(() => { act(() => toastRoot.unmount()); toastHost.remove() })
    notifications.notify({ key: 'other', severity: 'error', message: 'Another query failed.', autoHide: false })
    if (action === 'clear all') notifications.notify({ severity: 'error', message: 'A second failure.', autoHide: false })
    draw()
    view.editor().focus()
    const toast = toastHost.querySelector<HTMLElement>('.toast')!
    toast.focus()
    await act(async () => { answer = costPrompts.ask(request('t1', 'toast-return')) })
    expect(document.activeElement).toBe(toast)
    // Closing the toast gives focus back to where the user came from, the editor that now waits: the prompt takes it.
    await act(async () => {
      if (action === 'clear all') toastHost.querySelector<HTMLButtonElement>('.toast-clear-all')!.click()
      else toast.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    expect(fallback).not.toHaveBeenCalled()
    // With nothing to go back to, the active query's editor: its prompt.
    document.body.focus()
    focusToastOwner(document, { getContainerDomNode: () => view.editor(), focus: () => view.editor().focus() })
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it("takes focus that was in its editor's widgets or Peek card, set aside or closed as it shows, and gives it back to the editor", async () => {
    for (const where of ['hover', 'peek'] as const) {
      const { costPrompts, workbench, peek } = makeWorkbench({ editors: true })
      const view = mountQuery(workbench, 't1')
      // Drawn at the body by its editor: a focused hover (Ctrl+K Ctrl+I) or a Peek card (Alt+F12).
      const overlay = document.body.appendChild(document.createElement('div'))
      if (where === 'hover') cleanups.push(trackOverflowWidgets(view.editor(), overlay))
      else {
        overlay.setAttribute('data-peek-card', '')
        peek.anchor = view.editor()
      }
      cleanups.push(() => overlay.remove())
      const inside = overlay.appendChild(document.createElement('button'))
      inside.focus()
      let answer!: Promise<CostPromptAnswer>
      await act(async () => { answer = costPrompts.ask(request('t1', where)) })
      expect(document.activeElement, where).toBe(button(view.form()!, 'Cancel'))
      await act(async () => { view.form()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
      await expect(answer).resolves.toEqual({ run: false })
      await settle()
      expect(document.activeElement, where).toBe(view.editor())
      view.unmount()
    }
  })

  it('coming into view with its tab and taking no focus, says it waits into a status region already drawn', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    // Another query in view in the window (the one whose tab was shown): the window's region is drawn with it.
    const draw = (visible: boolean) => act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: [
      createElement(SplitHarness, { key: 't0', tabId: 't0', visible: !visible }), createElement(SplitHarness, { key: 't1', tabId: 't1', visible })] })) })
    cleanups.push(() => { act(() => root.unmount()); container.remove() })
    draw(false)
    const region = statusRegion()
    expect(region.textContent).toBe('')
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'into-view')) })
    // Its tab comes into view (the host was there all along).
    const said: Node[] = []
    const observer = new MutationObserver(records => { for (const record of records) if (record.target === region) said.push(...record.addedNodes) })
    observer.observe(document.body, { childList: true, subtree: true })
    draw(true)
    await settle()
    observer.disconnect()
    // The same region, there before: its words are a change to it.
    expect(statusRegion()).toBe(region)
    expect(region.textContent).toBe('Query t1: Run this query? Waiting for cost confirmation.')
    expect(said.some(node => node.textContent === region.textContent)).toBe(true)
    await act(async () => { button(container.querySelector('form')!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it("moved to another editor group while it asks, sets aside that group's editor's widgets and gives the old group's back", async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const draw = (place: string) => act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(SplitHarness, { tabId: 't1', visible: true, place }) })) })
    cleanups.push(() => { act(() => root.unmount()); container.remove() })
    // Each group's one editor, and the widgets it draws at the body.
    const editor = (name: string) => {
      const node = document.createElement('div')
      node.setAttribute('aria-label', name)
      const widgets = document.body.appendChild(document.createElement('div'))
      cleanups.push(trackOverflowWidgets(node, widgets), () => { widgets.remove(); node.remove() })
      return { node, widgets }
    }
    const g1 = editor('g1'), g2 = editor('g2')
    draw('g1')
    container.querySelector('.slot')!.append(g1.node)
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'moved-group')) })
    expect(g1.widgets.inert).toBe(true)
    // Moved to g2: drawn with g2's editor; g1's goes to the tab g1 shows now.
    document.body.append(g1.node)
    container.querySelector('.slot')!.append(g2.node)
    draw('g2')
    await settle()
    expect([g1.widgets.inert, g1.widgets.hasAttribute('data-prompt-aside')]).toEqual([false, false])
    expect([g2.widgets.inert, g2.widgets.hasAttribute('data-prompt-aside')]).toEqual([true, true])
    await act(async () => { button(container.querySelector('form')!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
    expect(g2.widgets.inert).toBe(false)
  })

  it("sets aside its editor's widgets drawn at the body (a hover) and closes a Peek card opened from its editor", async () => {
    const { costPrompts, workbench, peek } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const widgets = document.body.appendChild(document.createElement('div'))
    widgets.className = 'monaco-editor editor-overflow-widgets'
    cleanups.push(trackOverflowWidgets(view.editor(), widgets), () => widgets.remove())
    // Another editor's widgets are left alone.
    const elsewhere = document.body.appendChild(document.createElement('div'))
    const otherWidgets = document.body.appendChild(document.createElement('div'))
    cleanups.push(trackOverflowWidgets(elsewhere, otherWidgets), () => { elsewhere.remove(); otherWidgets.remove() })
    peek.anchor = view.editor()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'hover-open')) })
    expect(widgets.hasAttribute('data-prompt-aside')).toBe(true)
    expect(widgets.inert).toBe(true)
    expect(otherWidgets.hasAttribute('data-prompt-aside')).toBe(false)
    expect(peek.close).toHaveBeenCalledOnce()
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
    expect(widgets.hasAttribute('data-prompt-aside')).toBe(false)
    expect(widgets.inert).toBe(false)
    // A card opened from another editor stays.
    peek.anchor = elsewhere
    await act(async () => { answer = costPrompts.ask(request('t1', 'other-card')) })
    expect(peek.close).toHaveBeenCalledOnce()
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
    // One from its editor asking its own cost question (Load definition) is set aside, not closed, so that question stays.
    peek.anchor = view.editor()
    peek.asking = true
    const card = document.body.appendChild(document.createElement('div'))
    card.setAttribute('data-peek-card', '')
    cleanups.push(() => card.remove())
    await act(async () => { answer = costPrompts.ask(request('t1', 'card-asking')) })
    expect(peek.close).toHaveBeenCalledOnce()
    expect(card.hasAttribute('data-prompt-aside')).toBe(true)
    expect(card.inert).toBe(true)
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
    expect(card.hasAttribute('data-prompt-aside')).toBe(false)
    expect(card.inert).toBe(false)
  })

  it("sends a Query Output or pane command for a waiting query (Go to Result, Compare, Ctrl+R, F6) to its prompt, running nothing", async () => {
    const f = workbenchFixture()
    cleanups.push(f.dispose)
    const doc = f.documents.create('Waiting.sql', 'SELECT 1', 'master')
    f.documents.activate(doc.id)
    // Its query as QuerySplit draws it, waiting behind its prompt.
    const host = document.body.appendChild(document.createElement('div'))
    host.className = 'query-split-host'
    host.dataset.queryDocument = doc.id
    const split = host.appendChild(document.createElement('div'))
    split.className = 'query-split'
    split.inert = true
    const layer = host.appendChild(document.createElement('div'))
    layer.className = 'document-prompt-layer'
    const cancel = layer.appendChild(document.createElement('div')).appendChild(document.createElement('div'))
    cancel.className = 'dialog-footer'
    const cancelButton = cancel.appendChild(document.createElement('button'))
    cancelButton.type = 'button'
    cleanups.push(() => host.remove())
    const run = vi.spyOn(f.results, 'focusEntry')
    // Its Window menu pane commands too (Ctrl+R, F6, Toggle Output Position, Messages): they would close what its prompt set aside.
    const output = vi.spyOn(f.output, 'hide')
    for (const id of ['output.goToResult', 'output.nextResult', 'output.compare', 'view.toggleResultsPane', 'view.toggleOutputPosition', 'window.switchPane', 'window.messages'] as const) {
      document.body.focus()
      expect(outputHeld(f, id, { tabId: doc.id }), id).toBe(true)
      expect(await f.commands.execute(id, undefined, 'keybinding'), id).toBe(false)
      expect(document.activeElement, id).toBe(cancelButton)
    }
    expect(output).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    document.body.focus()
    expect(await f.commands.execute('output.showSpaces', { state: { activeWorkspace: 'ssis' } }, 'palette')).toBe(true)
    expect(document.activeElement).not.toBe(cancelButton)
    expect(f.settings.get('queryResults.grid.whitespace')).toBe('spaces')
    expect(f.output.get(doc.id).grid).toBeUndefined()
    // A new run (F5, the Query Bar's Execute, Execute Current Statement) while a result's sort or filter asks: it would ask
    // behind it with the same title. Another query's run is not held.
    const other = f.documents.create('Other.sql', 'SELECT 2', 'master')
    f.documents.activate(doc.id)
    for (const id of ['query.execute', 'query.executeStatementAtCaret', 'editor.inspectQueryHints', 'editor.activateQueryHint', 'editor.previewQueryCte'] as const) {
      document.body.focus()
      expect(outputHeld(f, id), id).toBe(true)
      expect(outputHeld(f, id, { tabId: doc.id }), id).toBe(true)
      expect(document.activeElement, id).toBe(cancelButton)
      expect(outputHeld(f, id, { tabId: other.id }), id).toBe(false)
    }
    // F5 runs the active query, wherever the focus is: in another query's output it is still this query's run that waits.
    const otherOutput = document.body.appendChild(document.createElement('div'))
    otherOutput.setAttribute('data-output-owner', other.id)
    const inOther = otherOutput.appendChild(document.createElement('button'))
    cleanups.push(() => otherOutput.remove())
    inOther.focus()
    expect(outputHeld(f, 'query.execute')).toBe(true)
    expect(document.activeElement).toBe(cancelButton)
    // Its Query Bar's actions (Show in editor, Expand SELECT *) are held the same way.
    document.body.focus()
    expect(promptHoldsTab({ shownFor: tabId => tabId === doc.id ? {} : undefined }, doc.id)).toBe(true)
    expect(document.activeElement).toBe(cancelButton)
    expect(promptHoldsTab({ shownFor: () => undefined }, doc.id)).toBe(false)
    // Not the output's: not held. Answered: not held.
    expect(outputHeld(f, 'edit.undo')).toBe(false)
    split.inert = false
    expect(outputHeld(f, 'output.goToResult')).toBe(false)
  })

  it("sends focus meant for its output (Output hidden in the Query Bar) to the prompt", async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'output-focus')) })
    const root = view.host().querySelector<HTMLElement>('[data-output-panel]')!
    const host = {
      documents: { getSnapshot: () => ({ activeId: 't1' }), get: () => ({ kind: 'sql' }) },
      queries: { executionVersion: () => 1 },
      results: { getSnapshot: () => ({}) },
      output: { get: () => ({ shown: true, view: 'results' }), root: () => root, onScreen: () => true }
    } as unknown as Parameters<typeof focusOutput>[0]
    focusOutput(host, 't1', 'tab')
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it('takes the notice that it waited out of sight down once it has focus', async () => {
    const { costPrompts, workbench, notifications } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'noticed-project')) })
    expect(notifications.dismissByKey).not.toHaveBeenCalled()
    // Focus it takes quietly in a window the user is not in leaves the notice: it is how they hear of the prompt.
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    focusQueryPrompt(view.host(), { raise: false })
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    expect(notifications.dismissByKey).not.toHaveBeenCalled()
    // The user comes to that window: found.
    hasFocus.mockReturnValue(true)
    window.dispatchEvent(new FocusEvent('focus'))
    expect(notifications.dismissByKey).toHaveBeenCalledWith(costPromptNoticeKey('t1'), { silent: true })
    hasFocus.mockRestore()
    // Focus put there in the window the user is in: found at once.
    notifications.dismissByKey.mockClear()
    document.body.focus()
    focusQueryPrompt(view.host())
    expect(notifications.dismissByKey).toHaveBeenCalledWith(costPromptNoticeKey('t1'), { silent: true })
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it("leaves a waiting editor's text, bookmarks and caret alone: Undo, Redo, Toggle Bookmark and moving between bookmarks go to the prompt", async () => {
    const fixture = workbenchFixture()
    cleanups.push(fixture.dispose)
    const { commands, documents, bookmarks } = fixture
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    class WaitingEditor extends TestEditor {
      trigger = vi.fn()
      focus = vi.fn()
      setPosition = vi.fn()
      revealLineInCenterIfOutsideViewport = vi.fn()
      getPosition() { return { lineNumber: 1, column: 1 } }
      getContainerDomNode(): HTMLElement { return view.editor() }
    }
    const editor = new WaitingEditor()
    const tab = documents.create('SQLQuery1.sql', 'SELECT 1\nFROM t', 'master')
    const binding = documents.bindEditor(editor.asEditor())
    cleanups.push(() => binding.dispose())
    Object.assign(documents.getModel(tab.id)!, {
      deltaDecorations: vi.fn(() => ['d1']), getDecorationRange: vi.fn(() => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }))
    })
    const elsewhere = document.body.appendChild(document.createElement('button'))
    cleanups.push(() => elsewhere.remove())
    const ask = async (connection: string) => {
      let answer!: Promise<CostPromptAnswer>
      elsewhere.focus()
      await act(async () => { answer = costPrompts.ask(request('t1', connection)) })
      // Wrapped: an async function returning the promise itself would wait for its answer.
      return { answer }
    }
    const run = async (id: 'edit.undo' | 'edit.redo' | 'edit.toggleBookmark' | 'edit.nextBookmarkInDocument' | 'edit.previousBookmark') => {
      elsewhere.focus()
      await commands.execute(id, undefined, 'menu')
      return document.activeElement
    }
    let { answer } = await ask('held-editor')
    let cancel = button(view.form()!, 'Cancel')
    for (const id of ['edit.undo', 'edit.redo', 'edit.toggleBookmark'] as const) expect(await run(id), id).toBe(cancel)
    expect(editor.trigger).not.toHaveBeenCalled()
    expect(bookmarks.getSnapshot().counts).toEqual({})
    await act(async () => { cancel.click() })
    await expect(answer).resolves.toEqual({ run: false })
    // Answered, the editor is the commands' again.
    await run('edit.undo')
    expect(editor.trigger).toHaveBeenCalledWith('menu', 'undo', null)
    await run('edit.toggleBookmark')
    expect(bookmarks.getSnapshot().counts).toEqual({ [tab.id]: 1 })
    // Asking again: moving between bookmarks leaves its caret where it is.
    ;({ answer } = await ask('held-again'))
    cancel = button(view.form()!, 'Cancel')
    editor.focus.mockClear()
    for (const id of ['edit.nextBookmarkInDocument', 'edit.previousBookmark'] as const) expect(await run(id), id).toBe(cancel)
    expect(editor.setPosition).not.toHaveBeenCalled()
    expect(editor.focus).not.toHaveBeenCalled()
    await act(async () => { cancel.click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it('announces a prompt that opens without focus, and takes focus when something focuses its query', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    const status = statusRegion()
    expect(status.textContent).toBe('')
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'quiet-project')) })
    expect(document.activeElement).toBe(elsewhere)
    expect(status.textContent).toBe('Query t1: Run this query? Waiting for cost confirmation.')
    // Ctrl+Tab or Go to Query focuses the query: its editor is inert, so the prompt takes focus (SqlEditorHost.focusText).
    expect(focusQueryPrompt(view.host())).toBe(true)
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
    expect(status.textContent).toBe('')
    expect(focusQueryPrompt(view.host())).toBe(false)
  })

  it('takes focus from a popover its output opened (a column filter), which carries the query as its owner', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const popover = document.body.appendChild(document.createElement('form'))
    popover.dataset.outputOwner = 't1'
    const search = popover.appendChild(document.createElement('input'))
    cleanups.push(() => popover.remove())
    search.focus()
    let answer!: Promise<CostPromptAnswer>
    // Another query's popover is left alone.
    const others = document.body.appendChild(document.createElement('form'))
    others.dataset.outputOwner = 't2'
    cleanups.push(() => others.remove())
    await act(async () => { answer = costPrompts.ask(request('t1', 'value-list')) })
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    // Set aside while its query asks, so it never draws over the prompt (hidden and inert, not closed).
    expect(popover.inert).toBe(true)
    expect(popover.hasAttribute('data-prompt-aside')).toBe(true)
    expect(others.inert).toBe(false)
    expect(others.hasAttribute('data-prompt-aside')).toBe(false)
    // A popover inside its output (Output progress) draws in the top layer, above the prompt: set aside too.
    const inside = view.host().querySelector<HTMLElement>('[popover]')!
    expect(inside.hasAttribute('data-prompt-aside')).toBe(true)
    await act(async () => { view.form()!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click() })
    await expect(answer).resolves.toEqual({ run: true, dontAskAgain: false })
    // Answered, the popover is back as it was, and focus goes back to its search.
    expect(popover.inert).toBe(false)
    expect(popover.hasAttribute('data-prompt-aside')).toBe(false)
    expect(inside.hasAttribute('data-prompt-aside')).toBe(false)
    expect(inside.inert).toBe(false)
    expect(document.activeElement).toBe(search)
  })

  it('gives focus back beside a control that is unavailable as the prompt closes: to its popover, its output\'s tab, or the editor', async () => {
    const { costPrompts, workbench } = makeWorkbench({ editors: true })
    const view = mountQuery(workbench, 't1')
    const output = view.host().querySelector<HTMLElement>('[data-output-panel]')!
    const popover = document.body.appendChild(document.createElement('div'))
    popover.dataset.outputOwner = 't1'
    popover.tabIndex = -1
    cleanups.push(() => popover.remove())
    const cases: [HTMLElement, () => Element][] = [
      [popover, () => popover],
      [output, () => output.querySelector('[data-output-tab]')!],
      [view.host().querySelector<HTMLElement>('.query-split')!, () => view.editor()]
    ]
    for (const [parent, expected] of cases) {
      const control = parent.appendChild(document.createElement('button'))
      control.focus()
      let answer!: Promise<CostPromptAnswer>
      await act(async () => { answer = costPrompts.ask(request('t1', 'unavailable')) })
      expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
      control.disabled = true
      await act(async () => { button(view.form()!, 'Cancel').click() })
      await expect(answer).resolves.toEqual({ run: false })
      expect(document.activeElement).toBe(expected())
      control.remove()
    }
  })

  it('lets Tab leave the prompt: it is not a modal', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'tab-project')) })
    const cancel = button(view.form()!, 'Cancel')
    expect(document.activeElement).toBe(cancel)
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => { cancel.dispatchEvent(tab) })
    // A trapping dialog would move focus to its first control itself and prevent the default.
    expect(tab.defaultPrevented).toBe(false)
    await act(async () => { cancel.click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it("gives focus back only for the prompt focus was in, when an opt-out closes another query's prompt in the same answer", async () => {
    for (const order of [['t1', 't2'], ['t2', 't1']] as const) {
      const { costPrompts, workbench } = makeWorkbench({ editors: true })
      // Both queries in one tree, as the editor area draws them, so both prompts close in the same commit.
      const container = document.body.appendChild(document.createElement('div'))
      const root = createRoot(container)
      const queries = order.map(tabId => createElement('div', { key: tabId, className: 'query-document' }, createElement(QueryHarness, { tabId })))
      act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: queries })) })
      const editor = (tabId: string) => container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="Editor ${tabId}"]`)!
      const form = (tabId: string) => container.querySelector(`[data-query-document="${tabId}"] form.bigquery-cost-prompt`) as HTMLFormElement
      // Both on one connection; Don't ask again for it in t2's prompt makes t1's moot.
      let asks = true
      const stillAsks = () => asks
      const onAnswer = (given: CostPromptAnswer) => { if (given.dontAskAgain) asks = false }
      let a1!: Promise<CostPromptAnswer>, a2!: Promise<CostPromptAnswer>
      await act(async () => { a1 = costPrompts.ask(request('t1', 'shared'), undefined, stillAsks, onAnswer) })
      editor('t2').focus()
      await act(async () => { a2 = costPrompts.ask(request('t2', 'shared'), undefined, stillAsks, onAnswer) })
      expect(form('t1')).not.toBeNull()
      expect(document.activeElement).toBe(button(form('t2'), 'Cancel'))
      await act(async () => { costPrompts.answer(costPrompts.shownFor('t2')!.id, { run: true, dontAskAgain: true, scope: 'connection' }) })
      await expect(a1).resolves.toEqual({ run: true, moot: true })
      await expect(a2).resolves.toEqual({ run: true, dontAskAgain: true, scope: 'connection' })
      // Focus goes back to t2's editor, where the user was, never into t1's.
      expect(document.activeElement).toBe(editor('t2'))
      act(() => root.unmount())
      container.remove()
      costPrompts.dispose()
    }
  })

  it('forgets that focus was in a prompt hidden with its tab once focus goes elsewhere in the window, so showing the tab again takes nothing', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'hidden-tab')) })
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    // Ctrl+Tab to another tab in the group: this query is drawn no more, and the user works in another group's editor.
    view.unmount()
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    // The other tab closes without moving focus: this query shows again and leaves focus where the user is.
    view.remount()
    await settle()
    expect(document.activeElement).toBe(elsewhere)
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
  })

  it('announces each prompt that opens without focus, a queued one too', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    mountQuery(workbench, 't1')
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    let first!: Promise<CostPromptAnswer>, second!: Promise<CostPromptAnswer>
    await act(async () => { first = costPrompts.ask(request('t1', 'one')); second = costPrompts.ask(request('t1', 'two')) })
    const status = statusRegion()
    const spoken = status.firstElementChild
    expect(status.textContent).toBe('Query t1: Run this query? Waiting for cost confirmation.')
    await act(async () => { costPrompts.answer(costPrompts.shownFor('t1')!.id, { run: false }) })
    await expect(first).resolves.toEqual({ run: false })
    // The same words for the next prompt are a new node, which screen readers speak again.
    expect(status.textContent).toBe('Query t1: Run this query? Waiting for cost confirmation.')
    expect(status.firstElementChild).not.toBe(spoken)
    expect(document.activeElement).toBe(elsewhere)
    await act(async () => { costPrompts.answer(costPrompts.shownFor('t1')!.id, { run: false }) })
    await expect(second).resolves.toEqual({ run: false })
    expect(status.textContent).toBe('')
  })

  it("sends focus meant for a query's waiting editor to its prompt: a dialog closing over it, or an editor command", async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'waiting-editor')) })
    expect(document.activeElement).toBe(elsewhere)
    // A dialog opened from the editor closes, giving focus back to the editor that now waits, inert, behind the prompt.
    returnFocusTo(view.editor())
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    // Format, Quick Find or Make Uppercase from the menu bar or the palette: the editor is left alone.
    elsewhere.focus()
    const focus = vi.fn()
    const documents = { boundEditor: { getModel: () => ({}), getContainerDomNode: () => view.editor(), focus } } as unknown as Pick<DocumentService, 'boundEditor'>
    expect(focusedEditor(documents)).toBeUndefined()
    expect(focus).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
    // Answered, the editor is the command's again.
    expect(focusedEditor(documents)).toBe(documents.boundEditor)
    expect(focus).toHaveBeenCalled()
  })

  it('says whether its prompt is seen where it is drawn: in view, in the window the user is in', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    expect(costPrompts.onScreen('t1')).toBe(false)
    const view = mountQuery(workbench, 't1')
    expect(costPrompts.onScreen('t1')).toBe(true)
    // The main window shows SSIS Studio: the SQL workspace is inert and hidden.
    const workspace = view.host().closest('.query-document') as HTMLElement
    workspace.inert = true
    expect(costPrompts.onScreen('t1')).toBe(false)
    workspace.inert = false
    // Another window has focus.
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    expect(costPrompts.onScreen('t1')).toBe(false)
    hasFocus.mockRestore()
    // Its tab is hidden: nothing draws it.
    view.unmount()
    expect(costPrompts.onScreen('t1')).toBe(false)
  })
})
