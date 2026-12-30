// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiResult, ResultDescriptor, ResultsVisibilityParams } from '../src/shared/contracts'
import { limits } from '../src/shared/ipc/wire/protocol'
import { contextRecord } from '../src/shared/commands/context-keys'
import { findConflicts } from '../src/shared/commands/conflicts'
import { resolveKeybinding } from '../src/shared/commands/keybindings'
import type { LiveEnd, LiveEvent, LiveSubscribeParams, LiveUpdateResult } from '../src/shared/live/schema'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import { SnapshotStore } from '../src/renderer/src/core/store'
import { KeybindingService, type KeyDownEvent } from '../src/renderer/src/core/keybindings'
import { isSurfaceWorkspaceHidden, registerPixiSurface, resetPixiWorkspaceState, setWorkspaceHidden, syncPixiSurface } from '../src/renderer/src/core/pixi-lifecycle'
import { WindowRegistry } from '../src/renderer/src/core/windows'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { documentOwner, LiveService, type LiveOwner, type LiveSpec, type PageVisibility } from '../src/renderer/src/live/LiveService'
import { explorerLiveHealth } from '../src/renderer/src/explorer/explorer-live'
import type { LivePatch, LiveStream, ResultHandle } from '../src/renderer/src/results/ResultClient'
import { ResultVisibilityService } from '../src/renderer/src/results/ResultVisibilityService'
import type { ResultKey } from '../src/renderer/src/results/worker-protocol'
import { PaneService } from '../src/renderer/src/services/panes'
import { WorkspaceService } from '../src/renderer/src/services/workspace'
import TitleBar from '../src/renderer/src/TitleBar'
import StartPage from '../src/renderer/src/ssis-studio/StartPage'
import WorkspaceSwitcher from '../src/renderer/src/ssis-studio/WorkspaceSwitcher'
import { workbenchFixture } from './fixtures/workbench'

class FakeSettings extends SnapshotStore<{ readonly values: SettingsValues }> {
  constructor(overrides: Partial<SettingsValues> = {}) {
    super({ values: { ...defaultSettings, ...overrides } })
  }
  set(overrides: Partial<SettingsValues>): void {
    this.publish({ values: { ...this.getSnapshot().values, ...overrides } })
  }
}

interface FakeStream {
  params: LiveSubscribeParams
  onEvent: (event: LiveEvent, bytes: number) => void
  updates: LivePatch[]
  registered: boolean
  ended: boolean
  stream: LiveStream
}

function fakeLiveClient() {
  const streams: FakeStream[] = []
  return {
    streams,
    client: {
      live(params: LiveSubscribeParams, onEvent: (event: LiveEvent, bytes: number) => void): LiveStream {
        let settle!: (result: ApiResult<LiveEnd>) => void
        const done = new Promise<ApiResult<LiveEnd>>(resolve => { settle = resolve })
        const entry: FakeStream = {
          params: structuredClone(params),
          onEvent,
          updates: [],
          registered: false,
          ended: false,
          stream: {
            subscriptionId: params.subscriptionId,
            done,
            update: patch => {
              entry.updates.push(structuredClone(patch))
              const probes = params.probes.map(p => {
                const patched = patch.probes?.find(item => item.probe === p.probe)
                const intervalMs = patched?.intervalMs ?? p.intervalMs
                return { probe: p.probe, intervalMs, effectiveIntervalMs: intervalMs, paused: !!patch.paused }
              })
              return Promise.resolve({ ok: true as const, value: { applied: true, probes } } satisfies ApiResult<LiveUpdateResult>)
            },
            cancel: () => {
              if (!entry.ended) { entry.ended = true; settle({ ok: true, value: { ended: 'cancelled', ticks: 0, elapsedMs: 0 } }) }
            },
            ack: () => {}
          }
        }
        streams.push(entry)
        return entry.stream
      },
      open(descriptor: ResultDescriptor): ResultHandle {
        return { key: { generation: descriptor.generation, resultId: descriptor.resultId }, getSnapshot: () => ({ state: 'complete' }) } as unknown as ResultHandle
      },
      release(_keys: readonly ResultKey[]): Promise<void> { return Promise.resolve() }
    }
  }
}

function openFakeStream(entry: FakeStream): void {
  entry.registered = true
  entry.onEvent({
    type: 'live.opened',
    source: entry.params.source,
    seq: 0,
    probes: entry.params.probes.map(probe => ({ probe: probe.probe, state: 'ok', intervalMs: probe.intervalMs, minIntervalMs: 1000, maxIntervalMs: 300_000 }))
  }, 64)
}

function keyEvent(overrides: Partial<KeyDownEvent> = {}): KeyDownEvent & { prevented: boolean; stopped: boolean } {
  const event = {
    key: 'a', code: 'KeyA', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
    defaultPrevented: false, repeat: false, prevented: false, stopped: false,
    preventDefault() { this.prevented = true; this.defaultPrevented = true },
    stopPropagation() { this.stopped = true },
    ...overrides
  }
  return event
}

const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  resetPixiWorkspaceState()
})

afterEach(() => {
  resetPixiWorkspaceState()
})

describe('WorkspaceService & settings gating', () => {
  it('defaults to sql, toggles between sql and ssis, and falls back to sql when ssisStudio.enabled turns false', () => {
    const settings = new FakeSettings({ 'ssisStudio.enabled': true })
    const workspace = new WorkspaceService({ settings })
    const hiddenEvents: boolean[] = []
    workspace.sqlHidden.subscribe(() => hiddenEvents.push(workspace.sqlHidden.hidden()))

    expect(workspace.active).toBe('sql')
    expect(workspace.sqlHidden.hidden()).toBe(false)

    expect(workspace.switchTo('ssis')).toBe(true)
    expect(workspace.active).toBe('ssis')
    expect(workspace.sqlHidden.hidden()).toBe(true)
    expect(hiddenEvents).toEqual([true])

    // Disabling ssisStudio.enabled forces an immediate return to SQL Workbench.
    settings.set({ 'ssisStudio.enabled': false })
    expect(workspace.active).toBe('sql')
    expect(workspace.ssisEnabled).toBe(false)
    expect(workspace.sqlHidden.hidden()).toBe(false)
    expect(hiddenEvents).toEqual([true, false])
    expect(workspace.switchTo('ssis')).toBe(false)
    expect(workspace.toggle()).toBe('sql')
    workspace.dispose()
  })

  it('wires workspace commands and context keys in the workbench', async () => {
    const fixture = workbenchFixture()
    try {
      expect(fixture.context.getState().activeWorkspace).toBe('sql')
      expect(fixture.context.getState().ssisStudioEnabled).toBe(true)
      expect(fixture.commands.isToggled('workspace.switchSql')).toBe(true)
      expect(fixture.commands.isToggled('workspace.switchSsis')).toBe(false)

      await fixture.commands.execute('workspace.switchSsis', undefined, 'api')
      expect(fixture.workspace.active).toBe('ssis')
      expect(fixture.context.getState().activeWorkspace).toBe('ssis')
      expect(fixture.commands.isToggled('workspace.switchSsis')).toBe(true)

      await fixture.commands.execute('workspace.toggle', undefined, 'api')
      expect(fixture.workspace.active).toBe('sql')
      expect(fixture.context.getState().activeWorkspace).toBe('sql')
    } finally {
      fixture.dispose()
    }
  })
})

describe('KeybindingService workspace scoping', () => {
  it('blocks SQL-only shortcuts while activeWorkspace is ssis, allows global/workspace shortcuts, and honors popout override', () => {
    const executed: string[] = []
    let activeWorkspace: 'sql' | 'ssis' = 'sql'
    let windowOverride: 'sql' | 'ssis' | undefined

    const keybindings = new KeybindingService({
      platform: 'win32',
      commands: { execute: id => { executed.push(id); return Promise.resolve(true) } },
      context: { get: () => contextRecord('win32', { activeWorkspace, ssisStudioEnabled: true }) },
      workspace: () => windowOverride ?? activeWorkspace,
      modalOpen: () => false,
      editorHasTextFocus: () => false
    })

    // F8 (window.explorer) is SQL-only: fires in SQL Workbench.
    const f8Sql = keyEvent({ key: 'F8', code: 'F8' })
    keybindings.handleKeyDown(f8Sql)
    expect(f8Sql.prevented).toBe(true)
    expect(executed).toEqual(['window.explorer'])

    // Switch to SSIS Studio: F8 and Ctrl+R (SQL-only) must NOT fire or steal the key.
    activeWorkspace = 'ssis'
    const f8Ssis = keyEvent({ key: 'F8', code: 'F8' })
    keybindings.handleKeyDown(f8Ssis)
    expect(f8Ssis.prevented).toBe(false)
    expect(executed).toEqual(['window.explorer'])

    const ctrlRSsis = keyEvent({ key: 'r', code: 'KeyR', ctrlKey: true })
    keybindings.handleKeyDown(ctrlRSsis)
    expect(ctrlRSsis.prevented).toBe(false)
    expect(executed).toEqual(['window.explorer'])

    // Global commands (F1 command palette, Ctrl+Shift+W workspace toggle) STILL fire in SSIS Studio.
    const toggleEv = keyEvent({ key: 'W', code: 'KeyW', ctrlKey: true, shiftKey: true })
    keybindings.handleKeyDown(toggleEv)
    expect(toggleEv.prevented).toBe(true)
    expect(executed).toEqual(['window.explorer', 'workspace.toggle'])

    const f1Ev = keyEvent({ key: 'F1', code: 'F1' })
    keybindings.handleKeyDown(f1Ev)
    expect(f1Ev.prevented).toBe(true)
    expect(executed).toEqual(['window.explorer', 'workspace.toggle', 'workbench.showCommands'])

    // Popout SQL window focused while main window is on SSIS Studio: override scopes keys back to SQL.
    windowOverride = 'sql'
    const f8Popout = keyEvent({ key: 'F8', code: 'F8' })
    keybindings.handleKeyDown(f8Popout)
    expect(f8Popout.prevented).toBe(true)
    expect(executed).toEqual(['window.explorer', 'workspace.toggle', 'workbench.showCommands', 'window.explorer'])
    keybindings.dispose()
  })

  it('allows an SSIS-scoped rule to share a chord with a SQL-only rule without conflict', () => {
    const sqlRule = resolveKeybinding('window.explorer', { key: 'f8' }, 'win32')!
    const ssisRule = resolveKeybinding('workspace.toggle', { key: 'f8', when: "activeWorkspace == 'ssis'" }, 'win32')!
    expect(findConflicts([sqlRule, ssisRule], 'win32')).toEqual([])
  })
})

describe('LiveService hidden workspace throttling', () => {
  it('keeps the Explorer footer steady until SQL resumes, but reports the same interval when the server slows down', async () => {
    const settings = new FakeSettings(), workspace = new WorkspaceService({ settings })
    const fake = fakeLiveClient()
    const live = new LiveService({ client: fake.client, settings, workspaceHidden: workspace.sqlHidden, page: { hidden: () => false, subscribe: () => () => {} } })
    const probe = 'explorer.agent', connectionId = 'c1', ownerKey = 'explorer:status'
    const view = live.open({ connectionId, source: 'explorer', probes: [{ probe, intervalMs: 10_000 }] }, { key: ownerKey, visible: () => true, subscribe: () => () => {} })
    const health = () => explorerLiveHealth([{ ownerKey, connectionId, snapshot: view.getSnapshot() }])
    try {
      const stream = fake.streams[0]
      openFakeStream(stream)
      workspace.switchTo('ssis')
      await settle()
      expect(health()).toBeUndefined()
      workspace.switchTo('sql')
      // Before live.update answers, lateness still follows the background cadence.
      expect(view.getSnapshot().probes[probe].effectiveIntervalMs).toBe(limits.live.hiddenIntervalMs)
      expect(health()).toBeUndefined()
      await settle()
      expect(view.getSnapshot().probes[probe].effectiveIntervalMs).toBe(10_000)
      expect(health()).toBeUndefined()
      stream.onEvent({ type: 'live.tick', seq: 1, sampledAt: Date.now(), samples: [{ probe, costMs: 1, effectiveIntervalMs: limits.live.hiddenIntervalMs }] }, 64)
      await settle()
      expect(health()).toEqual({ state: 'slowed', intervalMs: 10_000, effectiveMs: limits.live.hiddenIntervalMs })
    } finally {
      live.dispose()
      workspace.dispose()
    }
  })

  it('immediately throttles docked SQL live views to hiddenIntervalMs (30 s) when switching to SSIS Studio and keeps popped-out live windows active', async () => {
    const settings = new FakeSettings({ 'liveData.pauseWhenHidden': false })
    const workspace = new WorkspaceService({ settings })
    const page: PageVisibility = { hidden: () => false, subscribe: () => () => {} }
    const fake = fakeLiveClient()
    const live = new LiveService({ client: fake.client, settings, page, workspaceHidden: workspace.sqlHidden })

    const dockedOwner: LiveOwner = { key: 'docked:monitor', visible: () => true, popout: () => false, subscribe: () => () => {} }
    const popoutOwner: LiveOwner = { key: 'popout:monitor', visible: () => true, popout: () => true, subscribe: () => () => {} }
    const spec: LiveSpec = { connectionId: 'c1', source: 'activity', probes: [{ probe: 'activity.overview', intervalMs: 2000 }] }

    const docked = live.open(spec, dockedOwner)
    const popped = live.open(spec, popoutOwner)
    openFakeStream(fake.streams[0])
    openFakeStream(fake.streams[1])
    await settle()

    // Switch to SSIS Studio: docked SQL live view immediately throttles to hiddenIntervalMs (30_000 ms); popout stays untouched.
    workspace.switchTo('ssis')
    await settle()
    expect(fake.streams[0].updates).toHaveLength(1)
    expect(fake.streams[0].updates[0].probes).toEqual([{ probe: 'activity.overview', intervalMs: limits.live.hiddenIntervalMs }])
    expect(fake.streams[1].updates).toHaveLength(0)

    // Switch back to SQL Workbench: docked SQL live view immediately restores its original 2000 ms interval.
    workspace.switchTo('sql')
    await settle()
    expect(fake.streams[0].updates).toHaveLength(2)
    expect(fake.streams[0].updates[1].probes).toEqual([{ probe: 'activity.overview', intervalMs: 2000 }])
    expect(fake.streams[1].updates).toHaveLength(0)

    docked.dispose()
    popped.dispose()
    live.dispose()
    workspace.dispose()
  })

  it('keeps a selected docked tab throttled beyond the hidden timeout, but pauses a covered group and a minimized window', async () => {
    vi.useFakeTimers()
    const settings = new FakeSettings({ 'ssisStudio.enabled': true })
    const workspace = new WorkspaceService({ settings }), panes = new PaneService()
    const fake = fakeLiveClient()
    const live = new LiveService({ client: fake.client, settings, workspaceHidden: workspace.sqlHidden,
      page: { hidden: () => false, subscribe: () => () => {} } })
    try {
      const documents = { getSnapshot: () => ({ activeId: 't1' }), get: () => ({ connectionId: 'c1' }), subscribe: () => () => {} } as unknown as Parameters<typeof documentOwner>[1]
      const hidden = panes.getSnapshot()
      panes.set({ ...hidden, editor: true })
      const owner = documentOwner('t1', documents, panes)
      const handle = live.open({ connectionId: 'c1', source: 'activity', probes: [{ probe: 'activity.overview', intervalMs: 2000 }] }, owner)
      const stream = fake.streams[0]
      openFakeStream(stream)
      await settle()
      workspace.switchTo('ssis')
      panes.set(hidden, undefined, true)
      await vi.advanceTimersByTimeAsync(301_000)
      expect(stream.ended).toBe(false)
      expect(stream.updates).toEqual([{ probes: [{ probe: 'activity.overview', intervalMs: limits.live.hiddenIntervalMs }] }])
      // Dock selection can change while both snapshots remain fully occluded.
      panes.set(hidden)
      await vi.advanceTimersByTimeAsync(2100)
      expect(stream.updates.at(-1)?.paused).toBe(true)
      panes.set(hidden, undefined, true)
      await settle()
      expect(stream.updates.at(-1)?.paused).toBe(false)
      workspace.switchTo('sql')
      panes.set({ ...hidden, editor: true })
      await settle()
      expect(stream.updates.at(-1)?.probes).toEqual([{ probe: 'activity.overview', intervalMs: 2000 }])
      live.setPageHidden(true)
      await vi.advanceTimersByTimeAsync(2100)
      expect(stream.updates.at(-1)?.paused).toBe(true)
      handle.dispose()
    } finally {
      live.dispose(); panes.dispose(); workspace.dispose()
      vi.useRealTimers()
    }
  })

  it('keeps documentOwner visible and marked popout when its tab is active in a popped-out editor group', () => {
    const panes = new PaneService()
    panes.set({ explorer: false, editor: false })
    const documents = {
      getSnapshot: () => ({ documents: [{ id: 't1', connectionId: 'c1' }], activeId: 't1', busy: false }),
      get: (id: string) => id === 't1' ? { id: 't1', connectionId: 'c1' } : undefined,
      subscribe: () => () => {}
    } as unknown as Parameters<typeof documentOwner>[1]
    let hidden = false
    const groups = {
      getSnapshot: () => ({ activeGroup: 'g2', groups: [{ id: 'g2', active: 't1', documents: ['t1'], windowId: 'win-2', hidden }] }),
      subscribe: () => () => {}
    } as unknown as Parameters<typeof documentOwner>[3]

    const owner = documentOwner('t1', documents, panes, groups)
    expect(owner.popout?.()).toBe(true)
    expect(owner.visible()).toBe(true)
    hidden = true
    expect(owner.popout?.()).toBe(true)
    expect(owner.visible()).toBe(false)
    panes.dispose()
  })
})

describe('Dual Dockview root preservation & PixiJS ticker pause', () => {
  it('uses visibility: hidden + pointer-events: none + inert (never display: none) and guards DockWorkspace against hidden or 0x0 flushes', () => {
    const styles = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(styles).toMatch(/\.workspace-layer\[data-active="false"\]\s*\{[^}]*visibility:\s*hidden;[^}]*pointer-events:\s*none;[^}]*opacity:\s*0;[^}]*z-index:\s*-1;[^}]*clip-path:\s*inset\(100%\);/)
    expect(styles).toMatch(/\.workspace-layer\[data-active="false"\]\s*\*\s*\{\s*visibility:\s*hidden\s*!important;\s*\}/)
    expect(styles).not.toMatch(/\.workspace-layer[^{]*\{[^}]*display:\s*none/)

    const appSource = readFileSync('src/renderer/src/App.tsx', 'utf8')
    expect(appSource).toContain('data-workspace="sql"')
    expect(appSource).toContain('data-workspace="ssis"')
    expect(appSource).toContain('inert={activeWorkspace !== \'sql\'}')
    expect(appSource).toContain('inert={activeWorkspace !== \'ssis\'}')

    const dockSource = readFileSync('src/renderer/src/DockWorkspace.tsx', 'utf8')
    expect(dockSource).toContain('hidden={hidden}')
    const dockShellSource = readFileSync('src/renderer/src/dock/DockShell.tsx', 'utf8')
    expect(dockShellSource).toContain('if (hiddenRef.current) return')
    // Passive zero-size layouts stay out of storage. A panel return must still be saved before quit.
    expect(dockShellSource).toContain('if (!panelsChanged.current && (api.width <= 0 || api.height <= 0)) return')
    expect(dockShellSource).toContain('withDockRoom(api, snapshot)')

    const ssisShellSource = readFileSync('src/renderer/src/ssis-studio/Shell.tsx', 'utf8')
    expect(ssisShellSource).toContain('hidden={!active}')
    expect(ssisShellSource).toContain('if (activeRef.current) onLayoutRef.current?.()')
    expect(ssisShellSource).toContain('<WorkbenchEditorArea')

    const pixiBaseSrc = readFileSync('src/renderer/src/core/pixi-canvas.ts', 'utf8')
    expect(pixiBaseSrc).toContain('this.workspaceSurface.sync()')
    expect(pixiBaseSrc).toContain('if (!this._workspaceHidden) this.resize()')
    for (const canvasPath of ['src/renderer/src/plans/PlanCanvas.ts', 'src/renderer/src/agent/FlowCanvas.ts', 'src/renderer/src/ssis-studio/canvas/SsisCanvasEngine.ts']) {
      const source = readFileSync(canvasPath, 'utf8')
      expect(source).toContain('PixiCanvasHost')
    }
  })

  it('pauses PixiJS surfaces inside a hidden workspace layer, leaves popouts active, and resyncs on popout adoption and re-docking', () => {
    const sqlLayer = document.createElement('div')
    sqlLayer.setAttribute('data-workspace', 'sql')
    const sqlCanvasRoot = document.createElement('div')
    sqlLayer.append(sqlCanvasRoot)
    const popoutContainer = document.createElement('div')
    const popoutCanvasRoot = document.createElement('div')
    popoutContainer.append(popoutCanvasRoot)
    document.body.append(sqlLayer, popoutContainer)

    const sqlHooks = { pause: vi.fn(), resume: vi.fn() }
    const popoutHooks = { pause: vi.fn(), resume: vi.fn() }
    const subSql = registerPixiSurface(sqlCanvasRoot, sqlHooks)
    const subPopout = registerPixiSurface(popoutCanvasRoot, popoutHooks)

    expect(isSurfaceWorkspaceHidden(sqlCanvasRoot)).toBe(false)
    setWorkspaceHidden('sql', true)
    expect(isSurfaceWorkspaceHidden(sqlCanvasRoot)).toBe(true)
    expect(sqlHooks.pause).toHaveBeenCalledTimes(1)
    expect(popoutHooks.pause).not.toHaveBeenCalled()

    // Popout adoption while SQL workspace is hidden: moving the canvas root out of [data-workspace="sql"] and calling sync() resumes it.
    popoutContainer.append(sqlCanvasRoot)
    subSql.sync()
    expect(isSurfaceWorkspaceHidden(sqlCanvasRoot)).toBe(false)
    expect(sqlHooks.resume).toHaveBeenCalledTimes(1)

    // Re-docking back into the still-hidden SQL workspace and syncing pauses it cleanly again.
    sqlLayer.append(sqlCanvasRoot)
    syncPixiSurface(sqlCanvasRoot)
    expect(isSurfaceWorkspaceHidden(sqlCanvasRoot)).toBe(true)
    expect(sqlHooks.pause).toHaveBeenCalledTimes(2)

    setWorkspaceHidden('sql', false)
    expect(isSurfaceWorkspaceHidden(sqlCanvasRoot)).toBe(false)
    expect(sqlHooks.resume).toHaveBeenCalledTimes(2)
    expect(popoutHooks.resume).not.toHaveBeenCalled()

    subSql.dispose()
    subPopout.dispose()
    sqlLayer.remove()
    popoutContainer.remove()
  })

  it('renders the Calm Pro empty StartPage with all four entry buttons, empty Recent state, and Toolchain Readiness cards', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const onOpenSolution = vi.fn()
    const onNewProject = vi.fn()
    const onImportSsisdb = vi.fn()
    const onOpenStandalone = vi.fn()

    act(() => {
      root.render(createElement(StartPage, {
        platform: 'win32',
        liveConnectionCount: 2,
        onOpenSolution,
        onNewProject,
        onImportSsisdb,
        onOpenStandalone
      }))
    })

    const text = host.textContent ?? ''
    expect(text).toContain('SSIS Studio')
    expect(text).toContain('Open Solution / Project')
    expect(text).toContain('New SSIS Project')
    expect(text).toContain('Import from SSISDB / .ispac')
    expect(text).toContain('Open Standalone .dtsx')
    expect(text).toContain('No recent solutions or projects yet')
    expect(text).toContain('Local toolchain & runtime readiness')
    expect(text).toContain('.NET 11 SDK (MSBuild)')
    expect(text).toContain('Varia.SsisHost (net48 x64)')
    // Nothing has looked for the SDK or the runtime yet, so neither card claims to be ready.
    expect(text.match(/Not checked/g)).toHaveLength(2)
    expect(host.querySelector('.ssis-env-dot.state-ready')).toBeNull()
    expect(text).toContain('2 live connections ready')

    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('.ssis-start-card'))
    expect(buttons).toHaveLength(4)
    for (const button of buttons) expect(button.querySelector('.ssis-start-card-icon.tone-accent')).not.toBeNull()
    expect(host.querySelector('.ssis-pill.ok')?.textContent).toContain('No Visual Studio or VSTA required')
    act(() => { buttons[0].click(); buttons[1].click(); buttons[2].click(); buttons[3].click() })
    expect(onOpenSolution).toHaveBeenCalledTimes(1)
    expect(onNewProject).toHaveBeenCalledTimes(1)
    expect(onImportSsisdb).toHaveBeenCalledTimes(1)
    expect(onOpenStandalone).toHaveBeenCalledTimes(1)

    act(() => { root.unmount() })
    host.remove()
  })

  it('notifies ResultVisibilityService on workspace switch so hidden SQL grids leave visible results while popouts stay visible', async () => {
    const settings = new FakeSettings({ 'ssisStudio.enabled': true })
    const workspace = new WorkspaceService({ settings })
    const sent: number[][] = []
    const frames: (() => void)[] = []
    const makeWin = () => ({
      closed: false,
      document: { visibilityState: 'visible' as DocumentVisibilityState, addEventListener: () => {}, removeEventListener: () => {} },
      addEventListener: () => {},
      removeEventListener: () => {},
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }
    })
    const mainWin = makeWin() as unknown as Window
    const popoutWin = makeWin() as unknown as Window
    const windows = new WindowRegistry(mainWin)
    const visibility = new ResultVisibilityService({
      send: async (params: ResultsVisibilityParams) => { sent.push([...params.visible]); return { ok: true as const, value: { visible: params.visible.length, applied: true } } },
      generation: () => 1,
      windows,
      mainWindow: mainWin,
      source: '00000000-0000-4000-8000-000000000002',
      frame: cb => { frames.push(cb) },
      onGeneration: () => ({ dispose: () => {} }),
      onBackendState: () => () => {},
      onLayout: listener => workspace.subscribe(listener),
      mainPage: { hidden: () => false, subscribe: () => () => {} }
    })

    let dockedVisible = true
    const dockedEl = {
      isConnected: true, clientWidth: 400, clientHeight: 200,
      ownerDocument: { defaultView: mainWin },
      checkVisibility: (opts?: { visibilityProperty?: boolean }) => opts?.visibilityProperty ? dockedVisible : true
    } as unknown as Element
    const popoutEl = {
      isConnected: true, clientWidth: 400, clientHeight: 200,
      ownerDocument: { defaultView: popoutWin },
      checkVisibility: () => true
    } as unknown as Element

    const stopDocked = visibility.track({ generation: 1, resultId: 10 }, dockedEl)
    const stopPopout = visibility.track({ generation: 1, resultId: 20 }, popoutEl)
    await settle()
    expect(sent.at(-1)).toEqual([10, 20])

    // Switch to SSIS Studio: SQL layer becomes visibility: hidden -> docked grid drops out, popout stays visible.
    dockedVisible = false
    workspace.switchTo('ssis')
    for (const cb of frames.splice(0)) cb()
    await settle()
    expect(sent.at(-1)).toEqual([20])

    // Switch back to SQL Workbench: docked grid immediately returns to visible set.
    dockedVisible = true
    workspace.switchTo('sql')
    for (const cb of frames.splice(0)) cb()
    await settle()
    expect(sent.at(-1)).toEqual([10, 20])

    stopDocked.dispose()
    stopPopout.dispose()
    visibility.dispose()
    workspace.dispose()
  })

  it('marks SSIS Studio in the switcher while packages run, in the place of its icon', () => {
    const fixture = workbenchFixture({ platform: 'win32' })
    const listeners = new Set<() => void>()
    let executionsByPackage: Record<string, { status: string }> = {}
    const ssisStudio = { getSnapshot: () => ({ executionsByPackage }), subscribe: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb) } } }
    const workbench = { ...fixture, ssisStudio } as unknown as Workbench
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(WorkspaceSwitcher) })) })
      const marks = () => [...host.querySelectorAll('#workspace-tab-ssis > [data-icon]')].map(icon => [icon.getAttribute('data-icon'), icon.getAttribute('aria-label')])
      const tip = () => host.querySelector<HTMLElement>('#workspace-tab-ssis')!.title
      const run = (next: typeof executionsByPackage) => act(() => { executionsByPackage = next; for (const cb of listeners) cb() })
      expect(marks()).toEqual([['ssis-package', null]])
      run({ a: { status: 'running' }, b: { status: 'succeeded' } })
      expect(marks()).toEqual([['loading', '1 package running']])
      expect(tip()).toContain('Switch to SSIS Studio (1 package running)')
      run({ a: { status: 'running' }, b: { status: 'paused' } })
      expect(marks()).toEqual([['loading', '2 packages running']])
      run({ a: { status: 'cancelled' }, b: { status: 'failed' } })
      expect(marks()).toEqual([['ssis-package', null]])
      expect(tip()).toContain('Switch to SSIS Studio (author,')
    } finally {
      act(() => { root.unmount() })
      host.remove()
      fixture.dispose()
    }
  })

  it('says on the SSIS Studio tab how a package ended behind SQL Workbench, until SSIS Studio is shown', () => {
    const fixture = workbenchFixture()
    const studio = new SnapshotStore<{ readonly executionsByPackage: Readonly<Record<string, { readonly status: string }>> }>({ executionsByPackage: {} })
    const run = (states: Readonly<Record<string, string>>) => act(() => { (studio as unknown as { publish(next: unknown): void }).publish({ executionsByPackage: Object.fromEntries(Object.entries(states).map(([id, status]) => [id, { status }])) }) })
    const popped = new Set<string>(), open = new Set(['A', 'B', 'C', 'D'])
    const workbench = {
      ...fixture, ssisStudio: studio,
      ssisDocuments: { ...fixture.ssisDocuments, getSnapshot: () => ({ documents: [...open].map(id => ({ id: `pkg:${id}`, kind: 'package', packageId: id, name: `${id}.dtsx` })) }) },
      ssisEditorGroups: { windowOf: (id: string) => popped.has(id) ? 'window-2' : undefined }
    } as unknown as Workbench
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const tab = () => host.querySelector<HTMLElement>('#workspace-tab-ssis')!
    const state = () => [tab().querySelector('.status-dot')?.getAttribute('data-run'), tab().querySelector('.visually-hidden')?.textContent, /\((.*?)\)/.exec(tab().title)?.[1]]
    const none = [undefined, undefined, 'author, script, build, and deploy SSIS solutions']
    try {
      act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(WorkspaceSwitcher) })) })
      run({ A: 'running', B: 'running' })
      run({ A: 'failed', B: 'running' })
      expect(state()).toEqual([undefined, undefined, '1 package running; A.dtsx failed'])
      run({ A: 'failed', B: 'succeeded' })
      expect(state()).toEqual(['finished', '(packages finished)', 'B.dtsx succeeded, A.dtsx failed'])
      act(() => { fixture.workspace.switchTo('ssis') })
      expect(state()).toEqual(none)
      // What ended in sight is not news later.
      run({ A: 'running', B: 'succeeded' })
      run({ A: 'cancelled', B: 'succeeded' })
      act(() => { fixture.workspace.switchTo('sql') })
      expect(state()).toEqual(none)
      open.delete('A')
      run({ A: 'running' })
      run({ A: 'failed' })
      expect(state()).toEqual(none)
      open.add('A')
      popped.add('pkg:A')
      run({ A: 'running' })
      run({ A: 'failed' })
      expect(state()).toEqual(none)
      popped.clear()
      run({ A: 'running' })
      run({ A: 'cancelled' })
      expect(state()).toEqual(['finished', '(package finished)', 'A.dtsx canceled'])
      // The solution closed: SSIS Studio has nothing of it to show.
      run({})
      expect(state()).toEqual(none)
      run({ A: 'running', B: 'running', C: 'running', D: 'running' })
      run({ A: 'succeeded', B: 'succeeded', C: 'succeeded', D: 'failed' })
      expect(state()[2]).toBe('D.dtsx failed, C.dtsx succeeded, B.dtsx succeeded, 1 more finished')
    } finally {
      act(() => { root.unmount() })
      host.remove()
      fixture.dispose()
    }
  })

  it('keeps the menus, the switcher and the live connection count in their places in both workspaces', () => {
    const fixture = workbenchFixture(), workbench = fixture as unknown as Workbench
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const menus = () => [...host.querySelectorAll<HTMLButtonElement>('.title-bar-menus button')].map(button => [button.textContent, button.disabled])
    try {
      act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(TitleBar, { title: 'Varia', switcher: createElement(WorkspaceSwitcher) }) })) })
      const names = menus().map(([name]) => name)
      expect(menus().some(([, disabled]) => disabled)).toBe(false)
      act(() => { fixture.workspace.switchTo('ssis') })
      expect(menus()).toEqual(names.map(name => [name, name === 'Query']))
      const count = host.querySelector('.workspace-switch-count')
      expect([count?.textContent, count?.hasAttribute('data-empty'), count?.hasAttribute('aria-label')]).toEqual(['', true, false])
    } finally {
      act(() => { root.unmount() })
      host.remove()
      fixture.dispose()
    }
  })

  it('says on the SQL Workbench tab that a query runs, or has finished, behind SSIS Studio until it is shown', () => {
    vi.useFakeTimers()
    type Run = { readonly running?: { readonly startedAt: number; readonly requestedAt?: number; readonly gated?: true } }
    const fixture = workbenchFixture(), queries = new SnapshotStore<Readonly<Record<string, Run>>>({})
    const publish = (value: Readonly<Record<string, Run>>) => act(() => { (queries as unknown as { publish(next: typeof value): void }).publish(value) })
    const popped = new Set<string>(), open = new Set(['a', 'b'])
    const workbench = { ...fixture, queries, documents: { ...fixture.documents, get: (id: string) => open.has(id) ? { id } : undefined }, editorGroups: { windowOf: (id: string) => popped.has(id) ? 'window-2' : undefined } } as unknown as Workbench
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const state = () => [host.querySelector('.status-dot')?.getAttribute('data-run'), host.querySelector('#workspace-tab-sql .visually-hidden')?.textContent]
    const sent = () => ({ startedAt: Date.now() }), pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
    const running = ['running', '(query running)'], finished = ['finished', '(query finished)'], none = [null, undefined]
    try {
      act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(WorkspaceSwitcher) })) })
      publish({ a: { running: sent() }, b: { running: sent() } })
      expect(state()).toEqual(none)
      act(() => { fixture.workspace.switchTo('ssis') })
      expect(state()).toEqual(none)
      pass(300)
      expect(state()).toEqual(running)
      publish({ a: {}, b: { running: sent() } })
      expect(state()).toEqual(running)
      publish({ a: {}, b: {} })
      expect(state()).toEqual(finished)
      // Seen once SQL Workbench shows, also when the user goes back; a run that ended in sight is not news.
      act(() => { fixture.workspace.switchTo('sql') })
      expect(state()).toEqual(none)
      publish({ a: { running: sent() } })
      publish({ a: {} })
      act(() => { fixture.workspace.switchTo('ssis') })
      expect(state()).toEqual(none)
      popped.add('a')
      publish({ a: { running: sent() } })
      pass(300)
      expect(state()).toEqual(running)
      publish({ a: {} })
      expect(state()).toEqual(none)
      // Closed with its window before its run settled: it is in no window any more, and SQL Workbench has nothing of it to show.
      publish({ a: { running: sent() } })
      pass(300)
      expect(state()).toEqual(running)
      popped.delete('a')
      open.delete('a')
      publish({})
      expect(state()).toEqual(none)
      // Waiting at its own prompt, nothing has been sent: it neither runs nor, once declined or blocked, has finished.
      publish({ b: { running: { ...sent(), gated: true } } })
      expect(state()).toEqual(none)
      publish({ b: {} })
      expect(state()).toEqual(none)
      publish({ b: { running: { ...sent(), gated: true } } })
      pass(5_000)
      // Its answer sends it, and the time runs from there: over at once, it only finished.
      publish({ b: { running: { startedAt: Date.now(), requestedAt: Date.now() - 5_000 } } })
      pass(299)
      expect(state()).toEqual(none)
      publish({ b: {} })
      expect(state()).toEqual(finished)
      publish({ b: { running: sent() } })
      pass(299)
      expect(state()).toEqual(finished)
      pass(1)
      expect(state()).toEqual(running)
      publish({ b: {} })
      expect(state()).toEqual(finished)
    } finally {
      act(() => { root.unmount() })
      host.remove()
      fixture.dispose()
      vi.useRealTimers()
    }
  })

  it.each(['win32', 'linux'] as const)('leaves just the switcher border after the menu on %s', platform => {
    const fixture = workbenchFixture({ platform })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      act(() => root.render(createElement(WorkbenchProvider, {
        workbench: { ...fixture, platform } as unknown as Workbench,
        children: createElement(TitleBar, { title: 'Query', switcher: createElement(WorkspaceSwitcher) })
      })))
      expect(host.querySelector('.title-bar-menus + .workspace-switcher')).not.toBeNull()
      expect(host.querySelector('.title-bar-switcher-sep')).toBeNull()
    } finally {
      act(() => root.unmount())
      host.remove()
      fixture.dispose()
    }
  })

  it('renders WorkspaceSwitcher inside macOS TitleBar with caption truncation hook and supports keyboard tab switching', () => {
    const fixture = workbenchFixture({ platform: 'darwin' })
    const workbench = { ...fixture, platform: 'darwin' as const } as unknown as Workbench
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      act(() => {
        root.render(createElement(
          WorkbenchProvider,
          {
            workbench,
            children: createElement(TitleBar, {
              title: 'Very Long Server And Database Connection Caption That Must Truncate Cleanly At 1024x768',
              switcher: createElement(WorkspaceSwitcher)
            })
          }
        ))
      })

      const header = host.querySelector('.title-bar')
      expect(header?.getAttribute('data-platform')).toBe('darwin')
      expect(host.querySelector('.title-bar-left')?.getAttribute('data-has-switcher')).toBe('true')
      expect(host.querySelector('.title-bar-caption')?.textContent).toContain('Very Long Server')
      expect(host.querySelector('.title-bar-caption + .title-bar-switcher-sep + .workspace-switcher')).not.toBeNull()

      const tablist = host.querySelector<HTMLDivElement>('.workspace-switcher[role="tablist"]')
      const sqlTab = host.querySelector<HTMLButtonElement>('#workspace-tab-sql')
      const ssisTab = host.querySelector<HTMLButtonElement>('#workspace-tab-ssis')
      expect(tablist).not.toBeNull()
      expect(sqlTab?.getAttribute('aria-selected')).toBe('true')
      expect(ssisTab?.getAttribute('aria-selected')).toBe('false')

      // ArrowRight switches from SQL Workbench to SSIS Studio.
      act(() => {
        tablist!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      })
      expect(fixture.workspace.active).toBe('ssis')
      expect(ssisTab?.getAttribute('aria-selected')).toBe('true')
      // What App asks where the focus goes after a switch: the tab keeps it.
      ssisTab!.blur()
      expect(fixture.workspace.takeReturnFocus()?.()).toBe(true)
      expect(document.activeElement).toBe(ssisTab)

      // End on the open workspace's tab switches nothing, so no later switch has a focus to take; nor has a tab that is gone one.
      act(() => { tablist!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })) })
      expect(fixture.workspace.takeReturnFocus()).toBeUndefined()
      act(() => { fixture.workspace.switchTo('sql') })
      act(() => { tablist!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })) })
      const focusTab = fixture.workspace.takeReturnFocus()!
      ssisTab!.blur()
      const gone = vi.spyOn(ssisTab!, 'focus').mockImplementation(() => {})
      expect(focusTab()).toBe(false)
      gone.mockRestore()

      // Home returns to SQL Workbench.
      act(() => {
        tablist!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
      })
      expect(fixture.workspace.active).toBe('sql')
      expect(sqlTab?.getAttribute('aria-selected')).toBe('true')
    } finally {
      act(() => { root.unmount() })
      host.remove()
      fixture.dispose()
    }
  })
})
