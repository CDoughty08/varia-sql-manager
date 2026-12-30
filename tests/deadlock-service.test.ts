// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { openDialogOptions, openFileKindSchema } from '../src/main/sql-files'
import { NotificationService } from '../src/renderer/src/core/notifications'
import { windows } from '../src/renderer/src/core/windows'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import DeadlockDocument from '../src/renderer/src/deadlocks/DeadlockDocument'
import { DeadlockService } from '../src/renderer/src/deadlocks/DeadlockService'
import RecentDeadlocksDocument from '../src/renderer/src/deadlocks/RecentDeadlocksDocument'
import { SqlEditorHost } from '../src/renderer/src/editor-groups/SqlEditorHost'
import { deadlocksGetResultSchema, type DeadlocksGetResult, type DeadlocksListResult } from '../src/shared/deadlocks/schema'
import { deadlockLimits } from '../src/shared/deadlocks/schema'
import { liveErrorCodes } from '../src/shared/live/schema'
import { documentFixture } from './fixtures/documents'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

const sampleDeadlockXml = `<deadlock-list>
  <deadlock victim="p1">
    <victim-list><victimProcess id="p1" /></victim-list>
    <process-list>
      <process id="p1" spid="54" loginname="app_orders" clientapp="OrderService" currentdbname="SalesDb">
        <inputbuf>UPDATE dbo.Orders SET Status = 1;</inputbuf>
      </process>
      <process id="p2" spid="61" loginname="svc_batch" clientapp="BatchJob" currentdbname="SalesDb">
        <inputbuf>UPDATE dbo.Inventory SET Qty = 0;</inputbuf>
      </process>
    </process-list>
    <resource-list>
      <keylock dbid="7" objectname="SalesDb.dbo.Orders" indexname="PK_Orders" mode="X">
        <owner-list><owner id="p2" mode="X" /></owner-list>
        <waiter-list><waiter id="p1" mode="U" /></waiter-list>
      </keylock>
    </resource-list>
  </deadlock>
</deadlock-list>`

const sampleEntry = {
  id: 'rb:1111222233334444',
  timestampUtc: '2026-12-13T10:15:01.000Z',
  source: 'ring_buffer' as const,
  victimSpid: 54,
  victimLogin: 'app_orders',
  victimApp: 'OrderService',
  database: 'SalesDb',
  processCount: 2,
  resourceCount: 1,
  summary: 'SPID 54 (victim) vs SPID 61 · SalesDb.dbo.Orders (PK_Orders)'
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

describe('File Open dialog preferred kind for deadlocks', () => {
  it('puts Deadlock graphs (*.xdl) first under a deadlock title when preferredKind is xdl', () => {
    const xdl = openDialogOptions('xdl')
    expect(xdl.title).toBe('Open Deadlock Graph')
    expect(xdl.filters[0]).toEqual({ name: 'Deadlock graphs', extensions: ['xdl'] })
    expect(xdl.filters[1]).toEqual({ name: 'XML files', extensions: ['xml'] })
    expect(xdl.properties).toEqual(['openFile', 'multiSelections'])

    const sql = openDialogOptions()
    expect(sql.title).toBe('Open SQL query')
    expect(sql.filters[0]).toEqual({ name: 'SQL files', extensions: ['sql'] })
    expect(sql.filters.some(f => f.extensions.includes('xdl'))).toBe(true)

    expect(openFileKindSchema.safeParse(undefined).success).toBe(true)
    expect(openFileKindSchema.safeParse('sql').success).toBe(true)
    expect(openFileKindSchema.safeParse('xdl').success).toBe(true)
    expect(openFileKindSchema.safeParse('exe').success).toBe(false)
  })

  it('deadlocks.openFile command passes preferredKind=xdl to openSqlFiles and focuses only when a file opens', async () => {
    const fixture = workbenchFixture()
    const frames: (() => void)[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback))
    try {
      const focusSpy = vi.spyOn(fixture.documents, 'focusActive')
      const openSpy = vi.spyOn(fixture.api, 'openSqlFiles').mockResolvedValueOnce({ ok: true, value: { files: [], errors: [] } })
      await fixture.commands.execute('deadlocks.openFile', undefined, 'palette')
      expect(openSpy).toHaveBeenCalledWith('xdl')
      expect(focusSpy).not.toHaveBeenCalled()
      expect(frames).toEqual([])

      openSpy.mockResolvedValueOnce({
        ok: true,
        value: {
          files: [{ id: 'xdl-1', path: 'C:/graph.xdl', name: 'graph.xdl', kind: 'xdl', content: '<deadlock-list/>', encoding: 'utf8', readOnly: false, eol: 'lf', mixedEol: false }],
          errors: []
        }
      })
      await fixture.commands.execute('deadlocks.openFile', undefined, 'palette')
      expect(fixture.documents.active?.name).toBe('graph.xdl')
      expect(focusSpy).toHaveBeenCalledTimes(1)
      frames.shift()!()
      expect(focusSpy).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
      fixture.dispose()
    }
  })

  /** Draws `doc` as the editor area does, over its hidden text editor, and gives its focus to the real `SqlEditorHost`. */
  async function drawOpened(text: string) {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const fixture = workbenchFixture(), view = document.createElement('div'), page = document.createElement('div'), editorDom = document.createElement('div')
    view.className = 'document-view'
    editorDom.tabIndex = -1
    view.append(page, editorDom)
    document.body.append(view)
    const doc = fixture.documents.openText({ name: 'graph.xdl', text, kind: 'xdl' })
    let source = false
    editorDom.checkVisibility = () => source
    vi.spyOn(fixture.documents, 'editorOf').mockReturnValue({ getContainerDomNode: () => editorDom, focus: () => editorDom.focus(), layout: () => {} } as never)
    const sqlHost = new SqlEditorHost(fixture as unknown as Workbench, () => true), root = createRoot(page)
    sqlHost.attach()
    const render = () => root.render(createElement(WorkbenchProvider, {
      workbench: fixture as unknown as Workbench,
      children: createElement(DeadlockDocument, { documentId: doc.id, source, onSource: value => { source = value; render() } })
    }))
    await act(async () => { render() })
    return { fixture, doc, view, editorDom, dispose: async () => {
      await act(async () => { root.unmount() })
      sqlHost.dispose()
      view.remove()
      fixture.dispose()
    } }
  }

  it('an opened .xdl takes the focus on its selected node, or on View XML source when it holds no graph', async () => {
    const graph = await drawOpened(sampleDeadlockXml)
    try {
      graph.fixture.documents.focusActive()
      expect(document.activeElement).toBe(graph.view.querySelector('[role="option"][aria-selected="true"]'))
      expect(document.activeElement?.textContent).toContain('SPID 54')
    } finally { await graph.dispose() }
    const broken = await drawOpened('<deadlock-list')
    try {
      broken.fixture.documents.focusActive()
      expect(document.activeElement?.textContent).toBe('View XML source')
    } finally { await broken.dispose() }
  })

  it.each([
    ['View XML source of a file without a graph', '<nope/>', 'View XML source'],
    ['Open XML of an empty graph', '<deadlock-list><deadlock><process-list/><resource-list/></deadlock></deadlock-list>', 'Open XML'],
    ['Open XML of a graph', sampleDeadlockXml, 'Open XML']
  ])('%s puts the keyboard in the XML, and choosing XML source leaves it on the choice', async (_name, text, label) => {
    const opened = await drawOpened(text)
    const button = (name: string) => [...opened.view.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === name)!
    try {
      await act(async () => { button(label).focus() })
      await act(async () => { button(label).click() })
      expect(button(label)).toBeUndefined()
      expect(document.activeElement).toBe(opened.editorDom)
      // Choosing the view leaves the focus on the choice, also after the button was used.
      await act(async () => { button('Graph').click() })
      await act(async () => { button('XML source').focus() })
      await act(async () => { button('XML source').click() })
      expect(document.activeElement).toBe(button('XML source'))
    } finally { await opened.dispose() }
  })

  it('an .xdl still being read shows no error, and takes the focus once its graph is drawn unless the user did something since', async () => {
    vi.useFakeTimers()
    const long = sampleDeadlockXml.replace('SET Status = 1;', `SET Status = 1; -- ${'x'.repeat(20_000)}`)
    const elsewhere = document.createElement('button')
    document.body.append(elsewhere)
    try {
      for (const usedMeanwhile of [false, true]) {
        elsewhere.focus()
        const opened = await drawOpened(long)
        try {
          opened.fixture.documents.focusActive()
          expect(opened.fixture.documents.isFilling(opened.doc.id)).toBe(true)
          expect(document.activeElement).toBe(elsewhere)
          expect(opened.view.querySelector('.deadlock-parse-error')).toBeNull()
          expect(opened.view.querySelector('.deadlock-viewer')?.getAttribute('aria-busy')).toBe('true')
          if (usedMeanwhile) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
          await act(async () => { opened.fixture.frames.splice(0).forEach(frame => frame()); await vi.advanceTimersByTimeAsync(200) })
          const node = opened.view.querySelector('[role="option"][aria-selected="true"]')
          expect(node).not.toBeNull()
          expect(document.activeElement).toBe(usedMeanwhile ? elsewhere : node)
        } finally { await opened.dispose() }
      }
    } finally {
      elsewhere.remove()
      vi.useRealTimers()
    }
  })

  it('an .xdl too large for a graph takes the focus in its XML', async () => {
    vi.useFakeTimers()
    const opened = await drawOpened(sampleDeadlockXml.replace('SET Status = 1;', 'x'.repeat(deadlockLimits.xmlChars)))
    try {
      opened.fixture.documents.focusActive()
      await act(async () => {
        while (opened.fixture.frames.length) opened.fixture.frames.shift()!()
        await vi.advanceTimersByTimeAsync(200)
      })
      expect(document.activeElement).toBe(opened.editorDom)
    } finally {
      await opened.dispose()
      vi.useRealTimers()
    }
  })

  it('a .sqlplan showing its Statement SQL takes the focus there', () => {
    const fixture = workbenchFixture()
    const sqlHost = new SqlEditorHost(fixture as unknown as Workbench, () => true)
    try {
      const planDoc = fixture.documents.openText({ name: 'plan.sqlplan', text: '<ShowPlanXML/>', kind: 'sqlplan' })
      const planHost = document.createElement('div')
      planHost.className = 'document-view'
      planHost.innerHTML = `
        <div class="plan-canvas" hidden tabindex="0"></div>
        <section class="plan-sql-view"><button type="button" class="back-btn">Back to graph</button><pre tabindex="0" class="plan-sql-pre">SELECT 1</pre></section>
        <div class="editor-container" hidden><div class="editor-host"></div></div>`
      document.body.append(planHost)
      const planEditorDom = planHost.querySelector<HTMLElement>('.editor-host')!
      const planCanvas = planHost.querySelector<HTMLElement>('.plan-canvas')!
      const planSqlPre = planHost.querySelector<HTMLElement>('.plan-sql-pre')!
      planEditorDom.checkVisibility = () => false
      planCanvas.checkVisibility = () => false
      planSqlPre.checkVisibility = () => true
      vi.spyOn(fixture.documents, 'editorOf').mockImplementation(() => ({ getContainerDomNode: () => planEditorDom, focus: vi.fn() }) as never)
      try {
        expect(sqlHost.focusText(planDoc.id)).toBe(true)
        expect(document.activeElement).toBe(planSqlPre)
      } finally {
        planHost.remove()
      }
    } finally {
      sqlHost.dispose()
      fixture.dispose()
    }
  })
})

describe('DeadlockService and RecentDeadlocksDocument', () => {
  it('keeps the last good list and toasts the error on failed Refresh (BUSY and TIMEOUT), showing InlineError only when no list has loaded', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const fixture = workbenchFixture()
    const connId = '11111111-1111-4111-8111-111111111111'
    fixture.connect(connectionInfo(connId))

    let listCall = 0
    const listMock = vi.spyOn(fixture.api, 'deadlocksList').mockImplementation(async () => {
      listCall++
      if (listCall === 1) {
        return { ok: true, value: { state: 'ok', entries: [sampleEntry], sourceUsed: 'ring_buffer', elapsedMs: 12 } }
      }
      if (listCall === 2) {
        return { ok: false, error: 'The connection is busy (BUSY).' }
      }
      return {
        ok: true,
        value: {
          state: 'error',
          entries: [],
          elapsedMs: 15000,
          error: { code: 'TIMEOUT', message: 'Reading system_health deadlocks timed out after 15 s.', retryable: true }
        }
      }
    })
    // Backend returns XML only (no duplicated graph DTO); renderer parses XML on demand.
    vi.spyOn(fixture.api, 'deadlocksGet').mockResolvedValue({
      ok: true,
      value: {
        state: 'present',
        deadlockId: sampleEntry.id,
        timestampUtc: sampleEntry.timestampUtc,
        source: 'ring_buffer',
        xml: sampleDeadlockXml,
        xmlBytes: sampleDeadlockXml.length,
        elapsedMs: 2
      }
    })

    const tabId = fixture.deadlocks.open(connId)
    await flushMicrotasks()

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(RecentDeadlocksDocument, { documentId: tabId })
      }))
    })

    expect(fixture.deadlocks.get(tabId)?.listResult?.entries).toHaveLength(1)
    expect(container.querySelector('[role="listbox"][aria-label="Deadlock events"]')).not.toBeNull()
    expect(container.querySelector('.deadlock-inspector')?.textContent).toContain('OrderService')
    expect(container.querySelector('.deadlock-parse-error')).toBeNull()

    // The event and breadcrumb already identify this graph. Copy Summary still includes the full timestamp.
    expect(container.querySelector('.document-crumbs')?.textContent).toContain(connectionInfo(connId).server)
    expect(container.querySelector('.document-facts')).toBeNull()
    expect(container.querySelector('.deadlock-recent-item')?.textContent).toContain('2026-12-13 10:15:01 UTC')
    expect(container.querySelector('.deadlock-recent-time')?.getAttribute('title')).toBe(sampleEntry.timestampUtc)
    expect(container.querySelector('.deadlock-recent-item')?.textContent).toContain('ring_buffer')
    expect(container.querySelector('.deadlock-toolbar-summary')!.textContent).not.toMatch(/ring_buffer|2026-12-13/)
    vi.stubGlobal('varia', fixture.api)
    try {
      const copy = [...container.querySelectorAll('button')].find(button => button.textContent === 'Copy Summary')!
      await act(async () => { copy.click() })
      expect(fixture.api.writeClipboardText).toHaveBeenCalledWith(expect.stringContaining(`Timestamp (UTC): ${sampleEntry.timestampUtc}`))
    } finally { vi.unstubAllGlobals() }

    // Failed Refresh #1: envelope error (!response.ok, BUSY) -> keeps list + graph, emits error toast, no InlineError.
    await act(async () => {
      await fixture.deadlocks.refresh(tabId)
    })
    expect(fixture.deadlocks.get(tabId)?.listResult?.entries).toHaveLength(1)
    expect(fixture.deadlocks.get(tabId)?.error).toBeUndefined()
    expect(container.querySelector('[role="listbox"][aria-label="Deadlock events"]')).not.toBeNull()
    expect(container.querySelector('.deadlock-parse-error')).toBeNull()
    expect(fixture.notifications.getSnapshot().visible.some(t => t.severity === 'error' && t.message.includes('BUSY'))).toBe(true)

    // Failed Refresh #2: listResult with state='error' (TIMEOUT) -> still keeps last good list + toasts error, no InlineError.
    await act(async () => {
      await fixture.deadlocks.refresh(tabId)
    })
    expect(listMock).toHaveBeenCalledTimes(3)
    expect(fixture.deadlocks.get(tabId)?.listResult?.entries).toHaveLength(1)
    expect(fixture.deadlocks.get(tabId)?.listResult?.state).toBe('ok')
    expect(container.querySelector('[role="listbox"][aria-label="Deadlock events"]')).not.toBeNull()
    expect(container.querySelector('.deadlock-parse-error')).toBeNull()
    expect(fixture.notifications.getSnapshot().visible.some(t => t.severity === 'error' && t.message.includes('timed out'))).toBe(true)

    await act(async () => { root.unmount() })
    container.remove()
    fixture.dispose()
  })

  it('shows InlineError when the initial load fails before any list has loaded', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const fixture = workbenchFixture()
    const connId = '22222222-2222-4222-8222-222222222222'
    fixture.connect(connectionInfo(connId))
    vi.spyOn(fixture.api, 'deadlocksList').mockResolvedValue({ ok: false, error: 'The connection is busy (BUSY).' })

    const tabId = fixture.deadlocks.open(connId)
    await flushMicrotasks()

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(RecentDeadlocksDocument, { documentId: tabId })
      }))
    })

    expect(container.querySelector('.deadlock-parse-error')?.textContent).toContain('BUSY')
    await act(async () => { root.unmount() })
    container.remove()
    fixture.dispose()
  })

  it('clears in-flight detail.loading when Refresh cancels deadlocks.get and then fails with BUSY', async () => {
    const fixture = workbenchFixture()
    const connId = '44444444-4444-4444-8444-444444444444'
    fixture.connect(connectionInfo(connId))

    let listCall = 0
    vi.spyOn(fixture.api, 'deadlocksList').mockImplementation(async () => {
      listCall++
      if (listCall === 1) {
        return { ok: true, value: { state: 'ok', entries: [sampleEntry], sourceUsed: 'ring_buffer', elapsedMs: 5 } }
      }
      return { ok: false, error: 'The connection is busy (BUSY).' }
    })
    let resolveGet: ((value: { ok: true; value: DeadlocksGetResult }) => void) | undefined
    vi.spyOn(fixture.api, 'deadlocksGet').mockImplementation(() => new Promise(resolve => { resolveGet = resolve }))

    const tabId = fixture.deadlocks.open(connId)
    await flushMicrotasks()
    expect(fixture.deadlocks.get(tabId)?.detail?.loading).toBe(true)

    // Refresh cancels the in-flight deadlocks.get and then fails with BUSY.
    await fixture.deadlocks.refresh(tabId)
    const after = fixture.deadlocks.get(tabId)
    expect(after?.loading).toBe(false)
    expect(after?.listResult?.entries).toHaveLength(1)
    expect(after?.detail?.loading).toBe(false)
    expect(after?.detail?.error).toContain('BUSY')
    expect(fixture.notifications.getSnapshot().visible.some(t => t.severity === 'error' && t.message.includes('BUSY'))).toBe(true)

    resolveGet?.({ ok: true, value: { state: 'notFound', deadlockId: sampleEntry.id, elapsedMs: 1 } })
    fixture.dispose()
  })

  it('uses accurate empty-state wording naming ring buffer + current rollover file and passes preferredKind=xdl from every Open .xdl button', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const fixture = workbenchFixture()
    const connId = '33333333-3333-4333-8333-333333333333'
    fixture.connect(connectionInfo(connId))
    const openSpy = vi.spyOn(fixture.api, 'openSqlFiles').mockResolvedValue({ ok: true, value: { files: [], errors: [] } })
    const execute = vi.spyOn(fixture.commands, 'execute')

    const states: DeadlocksListResult[] = [
      { state: 'empty', entries: [], sourceUsed: 'both', elapsedMs: 5 },
      { state: 'unsupported', entries: [], note: 'Azure SQL Database note.', elapsedMs: 1 },
      { state: 'unavailable', entries: [], note: 'system_health not active.', elapsedMs: 1 }
    ]
    let idx = 0
    vi.spyOn(fixture.api, 'deadlocksList').mockImplementation(async () => ({ ok: true, value: states[idx++] }))

    const tabId = fixture.deadlocks.open(connId)
    await flushMicrotasks()

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(RecentDeadlocksDocument, { documentId: tabId })
      }))
    })

    // Empty state accurately states what was searched (ring buffer + current rollover .xel) and mentions older system_health*.xel files.
    expect(container.textContent).toContain('ring buffer')
    expect(container.textContent).toContain('current system_health rollover .xel file')
    expect(container.textContent).toContain('system_health*.xel')

    // Click header Open .xdl… and empty-state Open .xdl file…
    const emptyButtons = [...container.querySelectorAll<HTMLButtonElement>('button')].filter(b => b.textContent?.includes('Open .xdl'))
    expect(emptyButtons.length).toBe(2)
    for (const btn of emptyButtons) {
      await act(async () => { btn.click() })
    }

    // Unsupported state Open .xdl file…
    await act(async () => { await fixture.deadlocks.refresh(tabId) })
    const unsupBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Open .xdl file…')!
    await act(async () => { unsupBtn.click() })

    // Unavailable state Open .xdl file…
    await act(async () => { await fixture.deadlocks.refresh(tabId) })
    const unavailBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Open .xdl file…')!
    await act(async () => { unavailBtn.click() })

    expect(openSpy).toHaveBeenCalledTimes(4)
    for (const call of openSpy.mock.calls) {
      expect(call).toEqual(['xdl'])
    }
    // Through the command, which puts the keyboard in the opened graph.
    expect(execute.mock.calls).toEqual(Array(4).fill(['deadlocks.openFile', undefined, 'toolbar']))

    await act(async () => { root.unmount() })
    container.remove()
    fixture.dispose()
  })

  it('caches only XML counted by UTF-16 memory against the 8 MiB per-tab budget', async () => {
    const notifications = new NotificationService()
    const bigXml = (tag: string) => `<deadlock><victim-list><victimProcess id="p"/></victim-list><process-list><process id="p" spid="1"><inputbuf>${tag}${'x'.repeat(2_500_000)}</inputbuf></process></process-list><resource-list/></deadlock>`
    const xmlA = bigXml('A') // ~5 MiB UTF-16
    const xmlB = bigXml('B') // ~5 MiB UTF-16 => A+B = ~10 MiB UTF-16 > 8 MiB budget => evicts A
    const fakeConnections = { getSnapshot: () => [{ id: 'c1', server: 'SQL1' }] } as never
    const fakeDocs = { registerProvider: () => ({ dispose: () => {} }), openCustom: () => ({ id: 't1' }), activate: () => {} } as never
    const deadlocksGet = vi.fn(async (req: { deadlockId: string }) => ({
      ok: true as const,
      value: {
        state: 'present' as const,
        deadlockId: req.deadlockId,
        xml: req.deadlockId === 'rb:a' ? xmlA : xmlB,
        xmlBytes: (req.deadlockId === 'rb:a' ? xmlA : xmlB).length,
        elapsedMs: 1
      } satisfies DeadlocksGetResult
    }))
    const fakeApi = {
      deadlocksList: vi.fn(async () => ({
        ok: true as const,
        value: { state: 'ok' as const, entries: [{ ...sampleEntry, id: 'rb:a' }, { ...sampleEntry, id: 'rb:b' }], elapsedMs: 1 }
      })),
      deadlocksGet,
      cancelActivity: vi.fn(async () => ({ ok: true as const, value: { cancelled: 0 } }))
    }

    const service = new DeadlockService(fakeDocs, fakeConnections, fakeApi as never, notifications, () => undefined)
    const tabId = service.open('c1')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(deadlocksGet).toHaveBeenCalledTimes(1) // rb:a fetched

    await service.select(tabId, 'rb:b')
    expect(deadlocksGet).toHaveBeenCalledTimes(2) // rb:b fetched; ~10 MiB UTF-16 > 8 MiB evicts rb:a

    await service.select(tabId, 'rb:a')
    expect(deadlocksGet).toHaveBeenCalledTimes(3) // rb:a had been evicted so it re-fetches

    service.dispose()
    notifications.dispose()
  })

  it('takes the focus given to its tab', () => {
    const { documents } = documentFixture(), focus = vi.fn(), listeners = { getSnapshot: () => [], subscribe: () => () => {} }
    const service = new DeadlockService(documents, listeners as never, {} as never, undefined, () => undefined, focus)
    const tab = documents.openCustom('deadlocks', 'Deadlocks', 'c1', '')
    documents.activate(tab.id)
    focus.mockClear()
    documents.focusActive()
    expect(focus).toHaveBeenCalledExactlyOnceWith(tab.id)
    service.dispose()
    documents.dispose()
  })

  it('follows its server to a new connection, and never to another server', async () => {
    const fixture = workbenchFixture()
    const targetId = '00000000-0000-4000-8000-000000000001', first = '00000000-0000-4000-8000-000000000010', second = '00000000-0000-4000-8000-000000000011'
    const options = { server: 'srv', database: '', authentication: 'windows' as const, trustServerCertificate: true }, auth = { principal: { provider: 'sqlserver' as const, authentication: 'windows' as const, id: 'CONTOSO\\dba' } }
    const accept = (id: string, generation: number) => fixture.connections.accept({ ...connectionInfo(id), generation, targetId, authentication: auth }, options, targetId, auth, fixture.connections.beginConnect(options, generation, targetId)!)
    try {
      accept(first, 1)
      const tab = fixture.deadlocks.open(first)
      expect(fixture.documents.get(tab)?.name).toMatch(/^Recent Deadlocks - /)
      await vi.waitFor(() => expect(fixture.deadlocks.get(tab)?.loading).toBe(false))
      expect(fixture.documents.canFollowTarget(tab, targetId)).toBe(true)
      expect(fixture.documents.canFollowTarget(tab, '00000000-0000-4000-8000-000000000002')).toBe(false)
      // A connection of another server does not take the page over.
      fixture.connect(connectionInfo('00000000-0000-4000-8000-000000000012'))
      fixture.documents.update(tab, { connectionId: '00000000-0000-4000-8000-000000000012' })
      expect(fixture.deadlocks.get(tab)?.connectionId).toBe(first)

      fixture.connections.markLostBefore(2)
      accept(second, 2)
      fixture.documents.update(tab, { connectionId: second })
      expect(fixture.deadlocks.get(tab)?.connectionId).toBe(second)
      await vi.waitFor(() => expect(fixture.api.deadlocksList).toHaveBeenLastCalledWith(expect.objectContaining({ connectionId: second })))
      expect(fixture.deadlocks.open(second)).toBe(tab)
      // Its server turned out to be one that is open already: the page is that target's now.
      const other = '00000000-0000-4000-8000-000000000002', open = '00000000-0000-4000-8000-000000000003'
      expect([fixture.documents.coalesceTarget(tab, other, open), fixture.documents.coalesceTarget(tab, targetId, open)]).toEqual([false, true])
      expect([fixture.documents.canFollowTarget(tab, targetId), fixture.documents.canFollowTarget(tab, open)]).toEqual([false, true])
      fixture.documents.close(tab)
      expect(fixture.documents.canFollowTarget(tab, open)).toBe(false)
    } finally {
      fixture.dispose()
    }
  })

  it('DeadlockDocument renders a selector for multi-deadlock <deadlock-list> files and switches graphs', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const fixture = workbenchFixture()
    const multiXml = `<deadlock-list>
      <deadlock><victim-list><victimProcess id="p1"/></victim-list><process-list><process id="p1" spid="51" clientapp="FirstApp"/></process-list><resource-list/></deadlock>
      <deadlock><victim-list><victimProcess id="p2"/></victim-list><process-list><process id="p2" spid="77" clientapp="SecondApp"/></process-list><resource-list/></deadlock>
    </deadlock-list>`
    const doc = fixture.documents.openText({ name: 'multi.xdl', text: multiXml, kind: 'xdl' })

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(DeadlockDocument, { documentId: doc.id, source: false, onSource: () => {} })
      }))
    })

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Select deadlock graph"]')
    expect(select).not.toBeNull()
    expect(select!.options).toHaveLength(2)
    expect(container.textContent).toContain('FirstApp')

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
      setter.call(select, '1')
      select!.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(container.textContent).toContain('SecondApp')

    // Switching to XML source and back to Graph preserves the selected deadlock index (2 of 2).
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(DeadlockDocument, { documentId: doc.id, source: true, onSource: () => {} })
      }))
    })
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(DeadlockDocument, { documentId: doc.id, source: false, onSource: () => {} })
      }))
    })
    const selectAfter = container.querySelector<HTMLSelectElement>('select[aria-label="Select deadlock graph"]')
    expect(selectAfter?.value).toBe('1')
    expect(container.textContent).toContain('SecondApp')

    await act(async () => { root.unmount() })
    container.remove()
    fixture.dispose()
  })

  it('uses info tone when a filled ring_buffer is cleanly supplemented by .xel (even with >limit pagination) and warning tone only when coverage is lost', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const fixture = workbenchFixture()
    const connId = '55555555-5555-4555-8555-555555555555'
    fixture.connect(connectionInfo(connId))

    const responses: DeadlocksListResult[] = [
      // 1. Busy server: ring_buffer truncated="1" cleanly supplemented from .xel with >limit pagination (truncated: true, coverageLost: false) -> info tone ("Ring Buffer Supplemented")
      {
        state: 'ok',
        entries: [
          sampleEntry,
          { ...sampleEntry, id: 'rb:1111222233334445', processCount: 1, summary: 'SPID 54 (victim) · SalesDb.dbo.Orders' },
          { ...sampleEntry, id: 'rb:1111222233334446', processCount: 1, resourceCount: 0, summary: 'SPID 54 (victim)' },
          { ...sampleEntry, id: 'rb:1111222233334447', summary: 'SPID 54, SPID 61 (victim) · SalesDb.dbo.Orders' }
        ],
        sourceUsed: 'both',
        ringBufferTruncated: true,
        truncated: true,
        coverageLost: false,
        note: 'The system_health ring_buffer hit SQL Server\'s output cap (truncated="1"), omitting its newest events; results were supplemented from the latest .xel rollover file.',
        elapsedMs: 12
      },
      // 2. ring_buffer truncated="1" with .xel unavailable/timed out (ring_buffer only, coverageLost: true) -> warning tone ("Ring Buffer Truncated")
      {
        state: 'ok',
        entries: [sampleEntry],
        sourceUsed: 'ring_buffer',
        ringBufferTruncated: true,
        truncated: true,
        coverageLost: true,
        note: 'The system_health ring_buffer hit SQL Server\'s output cap (truncated="1"), so the newest ring_buffer events were left out. The system_health event_file target could not be read within the time budget; showing ring_buffer results.',
        elapsedMs: 13000
      },
      // 3. Healthy non-truncated ring_buffer only with informational note (coverageLost: false) -> info tone ("Note"), never a false warning
      {
        state: 'ok',
        entries: [sampleEntry],
        sourceUsed: 'ring_buffer',
        ringBufferTruncated: false,
        truncated: false,
        coverageLost: false,
        note: 'Informational collection note.',
        elapsedMs: 8
      },
      // 4. Non-truncated ring_buffer (or supplemented), but read/cache budget cap hit (coverageLost: true) -> warning tone ("Partial Results")
      {
        state: 'ok',
        entries: [sampleEntry],
        sourceUsed: 'both',
        ringBufferTruncated: false,
        truncated: true,
        coverageLost: true,
        note: 'Stopped reading additional deadlock events after reaching the 16 Mi-character per-refresh read budget.',
        elapsedMs: 25
      }
    ]
    let idx = 0
    vi.spyOn(fixture.api, 'deadlocksList').mockImplementation(async () => ({ ok: true, value: responses[idx++] }))
    vi.spyOn(fixture.api, 'deadlocksGet').mockResolvedValue({
      ok: true,
      value: {
        state: 'present',
        deadlockId: sampleEntry.id,
        timestampUtc: sampleEntry.timestampUtc,
        source: 'ring_buffer',
        xml: sampleDeadlockXml,
        xmlBytes: sampleDeadlockXml.length,
        elapsedMs: 1
      }
    })

    const tabId = fixture.deadlocks.open(connId)
    await flushMicrotasks()

    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench: fixture as unknown as Workbench,
        children: createElement(RecentDeadlocksDocument, { documentId: tabId })
      }))
    })

    const chip = () => container.querySelector<HTMLButtonElement>('button[aria-label="Deadlock collection note"]')!
    expect(chip().dataset.tone).toBe('info')
    expect(chip().textContent).toContain('Ring Buffer Supplemented')
    expect(container.querySelector('.document-title')?.textContent).toBe('Recent Deadlocks')
    const heading = container.querySelector('.deadlock-recent-list-head span')!
    expect(heading.textContent).toBe('Events (4+)')
    expect(heading.getAttribute('title')).toBe('Read from the ring buffer and the latest .xel file')
    // The list names the victim with the badge the viewer uses.
    const victim = container.querySelector('.deadlock-recent-item .status-pill[data-tone="critical"]')!
    expect(victim.textContent).toBe('Victim SPID 54')
    const items = [...container.querySelectorAll('.deadlock-recent-item')]
    expect(items.map(item => item.querySelector('.deadlock-recent-summary')?.textContent)).toEqual([
      'With SPID 61 · SalesDb.dbo.Orders (PK_Orders)', 'SalesDb.dbo.Orders', undefined, 'SPID 54, SPID 61 (victim) · SalesDb.dbo.Orders'
    ])
    expect(items[2]!.getAttribute('title')).toBe('SPID 54 (victim)')
    expect(victim.querySelector('.codicon-error')).not.toBeNull()

    await act(async () => { await fixture.deadlocks.refresh(tabId) })
    expect(chip().dataset.tone).toBe('warning')
    expect(chip().textContent).toContain('Ring Buffer Truncated')

    await act(async () => { await fixture.deadlocks.refresh(tabId) })
    expect(chip().dataset.tone).toBe('info')
    expect(chip().textContent).toContain('Note')

    await act(async () => { await fixture.deadlocks.refresh(tabId) })
    expect(chip().dataset.tone).toBe('warning')
    expect(chip().textContent).toContain('Partial Results')

    await act(async () => { root.unmount() })
    container.remove()
    fixture.dispose()
  })
})

describe('DeadlockReader error codes align with liveErrorCodes', () => {
  it('only emits error codes declared in liveErrorCodes and deadlocksGetResultSchema accepts them', () => {
    const source = readFileSync('backend/Varia.Backend/Activity/DeadlockReader.cs', 'utf8')
    const emittedCodes = [...source.matchAll(/ActivityErrors\.Create\(\s*"([A-Z0-9_]+)"/g)].map(m => m[1])
    expect(emittedCodes.length).toBeGreaterThan(0)
    for (const code of emittedCodes) {
      expect(liveErrorCodes, `DeadlockReader.cs emitted unknown ActivityError code ${code}`).toContain(code)
      const parsed = deadlocksGetResultSchema.safeParse({
        state: 'error',
        deadlockId: 'xel:1:abcd',
        elapsedMs: 1,
        error: { code, message: 'Sample error', retryable: true }
      })
      expect(parsed.success, `deadlocksGetResultSchema rejected ${code}`).toBe(true)
    }
    // Regression guard: QUERY_FAILED is NOT in liveErrorCodes and must remain rejected by schema.
    expect(deadlocksGetResultSchema.safeParse({
      state: 'error',
      deadlockId: 'xel:1:abcd',
      elapsedMs: 1,
      error: { code: 'QUERY_FAILED', message: 'Bad code', retryable: true }
    }).success).toBe(false)
  })
})

describe('deadlocks.recent command contribution targeting', () => {
  it('is greyed with the reason until a SQL Server is connected, as Query Store is, instead of failing in a toast', async () => {
    const fixture = workbenchFixture()
    fixture.api.push(readyBackend(1))
    const errors = vi.spyOn(fixture.commands, 'reportError'), notices = vi.spyOn(fixture.notifications, 'notify')
    const offered = () => (['deadlocks.recent', 'queryStore.open'] as const).map(id => fixture.commands.isEnabled(id))
    expect(offered()).toEqual([false, false])
    expect(fixture.commands.unavailableReason('deadlocks.recent')).toBe('Connect to a SQL Server first.')
    for (const id of ['deadlocks.recent', 'queryStore.open'] as const) expect(await fixture.commands.execute(id, undefined, 'palette')).toBe(false)
    // A BigQuery connection has neither.
    fixture.connections.add({ ...connectionInfo('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 1), providerId: 'bigquery' }, { provider: 'bigquery', project: 'bq-project', authentication: 'gcloud' })
    expect(offered()).toEqual([false, false])
    expect(errors).not.toHaveBeenCalled()
    expect(notices).not.toHaveBeenCalled()
    fixture.connect(connectionInfo('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1))
    expect(offered()).toEqual([true, true])
    fixture.dispose()
  })
  it('puts the focus in the tab it opens', async () => {
    const fixture = workbenchFixture()
    fixture.api.push(readyBackend(1))
    fixture.connect(connectionInfo('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1))
    vi.spyOn(fixture.api, 'deadlocksList').mockResolvedValue({ ok: true, value: { state: 'empty', entries: [], elapsedMs: 1 } })
    const focused: (string | undefined)[] = []
    vi.spyOn(fixture.documents, 'focusActive').mockImplementation(() => { focused.push(fixture.documents.active?.kind) })
    await fixture.commands.execute('deadlocks.recent', undefined, 'palette')
    expect(focused).toEqual(['deadlocks'])
    fixture.dispose()
  })
  it.each([false, true])('moves the focus to its events as they arrive, unless the user has pressed something (%s)', async pressed => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const fixture = workbenchFixture()
    fixture.api.push(readyBackend(1))
    fixture.connect(connectionInfo('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1))
    let land = () => {}
    vi.spyOn(fixture.api, 'deadlocksList').mockImplementation(() => new Promise(resolve => { land = () => resolve({ ok: true, value: { state: 'empty', entries: [], elapsedMs: 1 } }) }))
    const documentId = fixture.deadlocks.open('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    const host = document.createElement('div')
    const root = createRoot(host)
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(RecentDeadlocksDocument, { documentId }) })) })
    const focus = vi.spyOn(fixture.documents, 'focusAfterRead')
    const input = pressed ? vi.spyOn(windows, 'inputRevision', 'get').mockReturnValue(windows.inputRevision + 1) : undefined
    await act(async () => { land(); await flushMicrotasks() })
    expect(fixture.deadlocks.get(documentId)?.listResult?.state).toBe('empty')
    expect(focus).toHaveBeenCalledTimes(pressed ? 0 : 1)
    input?.mockRestore()
    await act(async () => { root.unmount() })
    fixture.dispose()
  })
  it('never falls back to another live server when an explicit connectionId is lost or closed', async () => {
    const fixture = workbenchFixture()
    fixture.api.push(readyBackend(1))
    const connA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const connB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const connC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    // Connect only B (A is closed/missing)
    fixture.connect({ ...connectionInfo(connB, 1), server: 'SERVER-B' })

    const openSpy = vi.spyOn(fixture.deadlocks, 'open')
    const errorSpy = vi.spyOn(fixture.commands, 'reportError')
    const pickerSpy = vi.spyOn(fixture.quickInput, 'show')

    await fixture.commands.execute('deadlocks.recent', { connectionId: connA }, 'toolbar')
    expect(openSpy).not.toHaveBeenCalled()
    expect(pickerSpy).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/Reconnect to .* to view its recent deadlocks/i))

    // Also when multiple servers (B and C) are live and A is explicitly requested: still error, never open picker or B/C.
    fixture.connect({ ...connectionInfo(connC, 1), server: 'SERVER-C' })
    errorSpy.mockClear()
    await fixture.commands.execute('deadlocks.recent', { connectionId: connA }, 'toolbar')
    expect(openSpy).not.toHaveBeenCalled()
    expect(pickerSpy).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/Reconnect to .* to view its recent deadlocks/i))

    // When A is present in connections but marked lost, reports A's server name and still does not open B.
    const connB2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    fixture.connect({ ...connectionInfo(connA, 1), server: 'SERVER-A' })
    fixture.api.push(readyBackend(2))
    fixture.connect({ ...connectionInfo(connB2, 2), server: 'SERVER-B' })
    errorSpy.mockClear()
    await fixture.commands.execute('deadlocks.recent', { connectionId: connA }, 'toolbar')
    expect(openSpy).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith('Reconnect to SERVER-A to view its recent deadlocks.')

    // Explicit live connectionId B2 still opens B2 directly.
    vi.spyOn(fixture.api, 'deadlocksList').mockResolvedValue({ ok: true, value: { state: 'empty', entries: [], elapsedMs: 1 } })
    await fixture.commands.execute('deadlocks.recent', { connectionId: connB2 }, 'toolbar')
    expect(openSpy).toHaveBeenCalledWith(connB2)

    // Both live and lost BigQuery connections report the SQL Server-only error (never "Reconnect to …").
    const bqLive = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const bqLost = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    fixture.connections.add(
      { ...connectionInfo(bqLost, 2), server: 'BQ-PROJECT-LOST', providerId: 'bigquery' },
      { provider: 'bigquery', project: 'bq-project-lost', authentication: 'gcloud' }
    )
    fixture.api.push(readyBackend(3))
    fixture.connections.add(
      { ...connectionInfo(bqLive, 3), server: 'BQ-PROJECT-LIVE', providerId: 'bigquery' },
      { provider: 'bigquery', project: 'bq-project-live', authentication: 'gcloud' }
    )

    openSpy.mockClear()
    errorSpy.mockClear()
    await fixture.commands.execute('deadlocks.recent', { connectionId: bqLive }, 'toolbar')
    expect(openSpy).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith('Recent deadlocks are only available on SQL Server connections.')

    errorSpy.mockClear()
    await fixture.commands.execute('deadlocks.recent', { connectionId: bqLost }, 'toolbar')
    expect(openSpy).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith('Recent deadlocks are only available on SQL Server connections.')

    fixture.dispose()
  })
})
