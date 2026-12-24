// @vitest-environment happy-dom
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement, Profiler, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultSettings, settingDefs } from '../src/shared/settings/catalog'
import { parseStoredSettings } from '../src/shared/settings/schema'
import { SettingsStore } from '../src/main/settings-store'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { SnapshotStore } from '../src/renderer/src/core/store'
import QueryBar from '../src/renderer/src/QueryBar'
import StandardToolbar from '../src/renderer/src/ShellToolbar'
import { DocumentTab } from '../src/renderer/src/editor-groups/EditorArea'
import { EditorStatusService, type EditorSelection, type EditorStatusSnapshot } from '../src/renderer/src/services/editor-status'
import { documentUri } from '../src/renderer/src/services/documents'
import { ConnectionTargetService } from '../src/renderer/src/services/connection-targets'
import { TargetService } from '../src/renderer/src/services/targets'
import { connectionInfo, connectionOptions, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(clean => clean())
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

class MutableEditorStatus extends EditorStatusService {
  constructor() { super(cb => cb()) }
  emit(next: EditorStatusSnapshot) { this.publish(next) }
}

class MutableStore<T> extends SnapshotStore<T> {
  emit(next: T) { this.publish(next) }
}

function perfFixture() {
  const value = workbenchFixture({ platform: 'win32' })
  // Prevent async databaseList reloads from firing outside act() during connection add loops.
  vi.spyOn(value.databaseList, 'reload').mockResolvedValue(undefined)
  const registry = new ConnectionTargetService()
  const targets = new TargetService(value.documents, value.queries, value.connections, value.files, registry)
  let themeRev = 0
  let themeSnap = { revision: themeRev, active: { type: 'dark' as const } }
  const themeListeners = new Set<() => void>()
  const theme = {
    subscribe: (listener: () => void) => { themeListeners.add(listener); return () => themeListeners.delete(listener) },
    getSnapshot: () => themeSnap,
    accent: (color: string | undefined) => color ? `var(--varia-connection-${color})` : undefined,
    bump: () => { themeRev++; themeSnap = { revision: themeRev, active: { type: 'dark' as const } }; themeListeners.forEach(fn => fn()) }
  }
  const editorStatus = new MutableEditorStatus()
  const tabRename = new SnapshotStore({ id: '' })
  const menuTargets = { register: () => ({ dispose: () => {} }) }
  const gestures = { matches: () => false, modifiers: () => '', phrase: () => '' }
  const estimatesStore = new MutableStore(new Map<string, unknown>())
  const bigQueryCost = Object.assign(estimatesStore, {
    status: () => undefined,
    asksAboveThreshold: () => true,
    thresholdFor: () => 1
  })
  const editorSelections = new MutableStore<ReadonlyMap<string, EditorSelection>>(new Map())
  // As one editor's selection events reach both: its status each time, its lines for the query bar.
  editorStatus.subscribe(() => {
    const selection = editorStatus.getSnapshot()?.selection
    editorSelections.emit(new Map(selection ? [[selection.uri, selection]] : []))
  })
  const workbench = {
    ...value,
    targets,
    connectionTargets: registry,
    theme,
    editorStatus,
    editorSelections,
    tabRename,
    menuTargets,
    gestures,
    bigQueryCost
  } as unknown as Workbench

  const mount = async (element: ReactElement) => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: element }))
    })
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    return { host, root }
  }
  return { ...value, targets, theme, editorStatus, bigQueryCost, workbench, mount }
}

describe('P1/P12: ClassicToolbar removal and 60 Hz toolbar/tab re-render elimination', () => {
  it('removes environment.layout.classicToolbar from the settings catalog while loading legacy settings.json cleanly without quarantine', async () => {
    expect(settingDefs.some(def => def.key === 'environment.layout.classicToolbar')).toBe(false)
    expect('environment.layout.classicToolbar' in defaultSettings).toBe(false)

    const parsed = parseStoredSettings({ version: 1, values: { 'environment.layout.classicToolbar': true, 'environment.fonts.editorFontSize': 15 } })
    expect(parsed).toBeDefined()
    expect(parsed!.invalidKeys).toEqual([])
    expect(parsed!.overrides['environment.fonts.editorFontSize']).toBe(15)
    expect(parsed!.unknown['environment.layout.classicToolbar']).toBe(true)

    const dir = await mkdtemp(join(tmpdir(), 'varia-legacy-classic-toolbar-'))
    try {
      const settingsPath = join(dir, 'settings.json')
      await writeFile(settingsPath, JSON.stringify({ version: 1, values: { 'environment.layout.classicToolbar': true } }), 'utf8')
      const store = new SettingsStore(settingsPath, join(dir, 'scripting-options.json'))
      const loaded = await store.load({ showsWarning: true })
      expect(loaded.warning).toBeUndefined()
      expect(loaded.values['environment.fonts.editorFontSize']).toBe(defaultSettings['environment.fonts.editorFontSize'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('produces zero re-renders on 100 Monaco caret moves, unchanged selections, unrelated connections across 10 tabs, and BigQuery cost updates on SQL Server tabs', async () => {
    const fx = perfFixture()
    fx.connections.add({ ...connectionInfo('conn-a'), server: 'alpha.sql', database: 'master', color: 'blue' }, connectionOptions)
    fx.connections.add({ ...connectionInfo('conn-b'), server: 'beta.sql', database: 'master', color: 'green' }, connectionOptions)

    const tabs = Array.from({ length: 10 }, (_, idx) =>
      fx.documents.create(`Query${idx + 1}.sql`, 'SELECT 1\nSELECT 2\nSELECT 3', 'master', idx < 5 ? 'conn-a' : undefined)
    )
    const activeTab = tabs[0]
    fx.documents.activate(activeTab.id)

    let toolbarRenders = 0, toolbarMs = 0
    let queryBarRenders = 0, queryBarMs = 0
    let tabRenders = 0, tabMs = 0
    const perTabRenders = new Map<string, number>()

    const onToolbar = (_id: string, phase: string, actualDuration: number) => {
      if (phase === 'update') { toolbarRenders++; toolbarMs += actualDuration }
    }
    const onQueryBar = (_id: string, phase: string, actualDuration: number) => {
      if (phase === 'update') { queryBarRenders++; queryBarMs += actualDuration }
    }
    const onTab = (id: string, phase: string, actualDuration: number) => {
      if (phase === 'update') {
        tabRenders++; tabMs += actualDuration
        perTabRenders.set(id, (perTabRenders.get(id) ?? 0) + 1)
      }
    }

    const tabElements = tabs.map(tab => {
      const props = {
        api: { id: tab.id, isVisible: tab.id === activeTab.id, location: { type: 'grid' }, onDidVisibilityChange: () => ({ dispose: () => {} }) },
        containerApi: { onDidLayoutChange: () => ({ dispose: () => {} }) }
      } as unknown as IDockviewPanelHeaderProps
      return createElement(Profiler, { key: tab.id, id: tab.id, onRender: onTab }, createElement(DocumentTab, props))
    })

    const view = await fx.mount(createElement('div', null,
      createElement(Profiler, { id: 'StandardToolbar', onRender: onToolbar }, createElement(StandardToolbar)),
      createElement(Profiler, { id: 'QueryBar', onRender: onQueryBar }, createElement(QueryBar, { tabId: activeTab.id })),
      ...tabElements
    ))

    // SQL Server QueryBar must not mount BigQuery chips.
    expect(view.host.querySelector('.bigquery-cost-chip')).toBeNull()
    expect(view.host.querySelector('.bigquery-session-chip')).toBeNull()

    // 1. 100 Monaco caret moves / keystrokes with empty selection -> 0 renders across toolbar, QueryBar, and all 10 tabs.
    toolbarRenders = 0; toolbarMs = 0; queryBarRenders = 0; queryBarMs = 0; tabRenders = 0; tabMs = 0
    for (let i = 1; i <= 100; i++) {
      act(() => {
        fx.editorStatus.emit({ line: 1 + (i % 3), column: 1 + i, character: 1 + i, eol: 'lf', documentLength: 26 + i })
      })
    }
    expect(toolbarRenders).toBe(0)
    expect(queryBarRenders).toBe(0)
    expect(tabRenders).toBe(0)

    // 2. Selection transitions re-render QueryBar (3 transitions), never StandardToolbar, while 100 unchanged-range updates produce 0 renders.
    act(() => {
      fx.editorStatus.emit({ line: 2, column: 1, character: 1, eol: 'lf', documentLength: 100, selection: { uri: documentUri(activeTab.id), startLine: 1, endLine: 2, length: 15 } })
    })
    expect(queryBarRenders).toBe(1)
    expect(toolbarRenders).toBe(0)

    toolbarRenders = 0; queryBarRenders = 0; tabRenders = 0
    for (let i = 1; i <= 100; i++) {
      act(() => {
        fx.editorStatus.emit({ line: 2, column: 1 + (i % 8), character: 1 + (i % 8), eol: 'lf', documentLength: 100 + i, selection: { uri: documentUri(activeTab.id), startLine: 1, endLine: 2, length: 15 + i } })
      })
    }
    expect(toolbarRenders).toBe(0)
    expect(queryBarRenders).toBe(0)
    expect(tabRenders).toBe(0)

    act(() => {
      fx.editorStatus.emit({ line: 3, column: 1, character: 1, eol: 'lf', documentLength: 200, selection: { uri: documentUri(activeTab.id), startLine: 1, endLine: 3, length: 30 } })
    })
    act(() => {
      fx.editorStatus.emit({ line: 3, column: 1, character: 1, eol: 'lf', documentLength: 200 })
    })
    expect(queryBarRenders).toBe(2)
    expect(toolbarRenders).toBe(0)

    // 3. 100 unrelated connection updates -> 0 StandardToolbar renders and 0 DocumentTab renders across all 10 open tabs.
    toolbarRenders = 0; tabRenders = 0; perTabRenders.clear()
    for (let i = 1; i <= 100; i++) {
      act(() => {
        fx.connections.add({ ...connectionInfo(`conn-other-${i}`), server: `srv-${i}.sql`, database: 'master' }, connectionOptions)
      })
    }
    expect(toolbarRenders).toBe(0)
    expect(tabRenders).toBe(0)

    // 4. 50 BigQuery cost estimate updates while active tab is SQL Server -> 0 QueryBar & 0 StandardToolbar renders.
    toolbarRenders = 0; queryBarRenders = 0
    for (let i = 1; i <= 50; i++) {
      act(() => {
        fx.bigQueryCost.emit(new Map([['other-bq-tab', { phase: 'estimate', bytes: i * 1024 }]]))
      })
    }
    expect(toolbarRenders).toBe(0)
    expect(queryBarRenders).toBe(0)

    // 5. Dirty flag on an inactive tab after Save All is already enabled must not re-render StandardToolbar;
    //    dirty on active tab must re-render StandardToolbar once to show the Save dirty indicator.
    act(() => { fx.documents.markUnsaved(tabs[1].id) })
    toolbarRenders = 0
    act(() => { fx.documents.markUnsaved(tabs[2].id) })
    expect(toolbarRenders).toBe(0)
    act(() => { fx.documents.markUnsaved(activeTab.id) })
    expect(toolbarRenders).toBe(1)
    expect(view.host.querySelector('.header-toolbar .save-dirty-dot')).not.toBeNull()

    // 6. Theme updates with unchanged accents must not re-render tabs that have no connection color.
    tabRenders = 0; perTabRenders.clear()
    act(() => { fx.theme.bump() })
    expect(tabRenders).toBe(0)
  })

  it('snaps .tab-sid width when a tab transitions to Disconnected with rememberedServer (even without a prior SPID)', async () => {
    const fx = perfFixture()
    const conn = { ...connectionInfo('conn-lost'), server: 'prod.sql', database: 'master' }
    fx.connections.add(conn, connectionOptions)
    const tab = fx.documents.create('Query1.sql', 'SELECT 1', 'master', conn.id)

    const origRange = document.createRange.bind(document)
    vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = origRange()
      range.getBoundingClientRect = () => ({ width: 72, height: 14, top: 0, left: 0, right: 72, bottom: 14, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
      return range
    })
    const origClientRects = HTMLElement.prototype.getClientRects
    HTMLElement.prototype.getClientRects = function () { return [{ width: 72, height: 14 }] as unknown as DOMRectList }
    cleanups.push(() => { HTMLElement.prototype.getClientRects = origClientRects })

    const props = {
      api: { id: tab.id, isVisible: true, location: { type: 'grid' }, onDidVisibilityChange: () => ({ dispose: () => {} }) },
      containerApi: { onDidLayoutChange: () => ({ dispose: () => {} }) }
    } as unknown as IDockviewPanelHeaderProps

    const view = await fx.mount(createElement(DocumentTab, props))
    expect(view.host.querySelector('.tab-sid')).toBeNull()

    // Simulate backend loss: connection becomes lost with no prior SPID, rendering "Disconnected" in .tab-sid.
    act(() => {
      fx.connections.markLostBefore(conn.generation + 1)
    })
    const sid = view.host.querySelector<HTMLElement>('.tab-sid')
    expect(sid?.textContent).toBe('Disconnected')
    expect(sid?.style.width).toBe('72px')
  })
})
