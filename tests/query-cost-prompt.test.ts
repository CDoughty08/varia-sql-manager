// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import BigQueryCostPrompt, { QueryCostPrompt, useTabCostPrompt } from '../src/renderer/src/BigQueryCostPrompt'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { CostPromptService } from '../src/renderer/src/services/bigquery-cost-prompt'
import { focusQueryCostPrompt } from '../src/renderer/src/cost-prompt-focus'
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
      createElement('textarea', { 'aria-label': `Editor ${tabId}` })),
    createElement(QueryCostPrompt, { tabId, name: `Query ${tabId}`, host }))
}

function makeWorkbench() {
  const costPrompts = new CostPromptService()
  const execute = vi.fn(async () => {})
  const workbench = { costPrompts, commands: { execute }, documents: { editorOf: () => undefined } } as unknown as Workbench
  cleanups.push(() => costPrompts.dispose())
  return { costPrompts, workbench }
}

/** Mounts `children` in a new `.query-document` of `doc` (the main window's, or a popout's). */
function mountQuery(workbench: Workbench, tabId: string, doc: Document = document) {
  const queryDocument = doc.body.appendChild(doc.createElement('div'))
  queryDocument.className = 'query-document'
  const container = queryDocument.appendChild(doc.createElement('div'))
  let root: ReturnType<typeof createRoot> | undefined
  // A new root each time, as when the query's editor is drawn again in another window.
  const mount = () => {
    root = createRoot(container)
    act(() => { root!.render(createElement(WorkbenchProvider, { workbench, children: createElement(QueryHarness, { tabId }) })) })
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
    unmount,
    remount: mount
  }
}

const button = (form: HTMLFormElement, label: string) => [...form.querySelectorAll('button')].find(item => item.textContent?.trim() === label)!

/** Tracks whether a promise has settled, to show a prompt still waits for its answer. */
function track(promise: Promise<CostPromptAnswer>) {
  const state: { answer?: CostPromptAnswer } = {}
  void promise.then(answer => { state.answer = answer })
  return state
}

const settle = async () => { await act(async () => { await Promise.resolve() }) }

describe('QueryCostPrompt (a query tab\'s BigQuery cost prompt, over its own editor)', () => {
  it('draws a tab\'s prompt in place inside its host as a non-modal alert dialog; nothing is portalled and the global prompt stays empty', async () => {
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
    expect(form.getAttribute('role')).toBe('alertdialog')
    expect(form.hasAttribute('aria-modal')).toBe(false)
    expect(form.parentElement!.classList.contains('document-prompt-layer')).toBe(true)
    expect(view.host().contains(form)).toBe(true)
    expect(view.host().lastElementChild).toBe(form.parentElement)
    expect(form.textContent).toContain('prod-analytics')
    // The query's editor and output wait behind it.
    expect(view.host().querySelector('.query-split')!.hasAttribute('inert')).toBe(true)
    // Nothing portalled to the body, and the global prompt draws nothing for a tab's prompt.
    expect(document.body.children.length).toBe(bodyChildren)
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1)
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
    expect(childDoc.querySelector('[role="alertdialog"]')).toBe(form)
    expect(form.closest('.query-split-host')).toBe(view.host())
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(document.querySelector('.document-prompt-layer')).toBeNull()
    // Focus was nowhere in the popout (its body), so the prompt takes it there, not in the main window.
    expect(childDoc.activeElement).toBe(button(form, 'Cancel'))
    expect(form.contains(document.activeElement)).toBe(false)

    // Answered from the popout's own document.
    await act(async () => { button(form, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
    expect(childDoc.querySelector('[role="alertdialog"]')).toBeNull()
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

  it('takes no focus when its window does not have focus', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    view.editor().focus()
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'unfocused-window')) })
    expect(view.form()).not.toBeNull()
    expect(document.activeElement).toBe(view.editor())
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

    // Enter never runs an alert dialog's OK.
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

  it('announces a prompt that opens without focus, and takes focus when something focuses its query', async () => {
    const { costPrompts, workbench } = makeWorkbench()
    const view = mountQuery(workbench, 't1')
    const elsewhere = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => elsewhere.remove())
    elsewhere.focus()
    const status = view.host().querySelector('[role="status"]')!
    expect(status.textContent).toBe('')
    let answer!: Promise<CostPromptAnswer>
    await act(async () => { answer = costPrompts.ask(request('t1', 'quiet-project')) })
    expect(document.activeElement).toBe(elsewhere)
    expect(status.textContent).toBe('Query t1: Run this query? Waiting for cost confirmation.')
    // Ctrl+Tab or Go to Query focuses the query: its editor is inert, so the prompt takes focus (SqlEditorHost.focusText).
    expect(focusQueryCostPrompt(view.host())).toBe(true)
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    await act(async () => { button(view.form()!, 'Cancel').click() })
    await expect(answer).resolves.toEqual({ run: false })
    expect(status.textContent).toBe('')
    expect(focusQueryCostPrompt(view.host())).toBe(false)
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
    await act(async () => { answer = costPrompts.ask(request('t1', 'value-list')) })
    expect(document.activeElement).toBe(button(view.form()!, 'Cancel'))
    await act(async () => { view.form()!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click() })
    await expect(answer).resolves.toEqual({ run: true, dontAskAgain: false })
    // Answered, focus goes back to the popover's search.
    expect(document.activeElement).toBe(search)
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
})
