// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommandId } from '../src/shared/commands/catalog'
import type { OpenedFiles, ReloadPins } from '../src/shared/contracts'
import { ShellErrorBoundary } from '../src/renderer/src/ShellFailure'
import { CommandService } from '../src/renderer/src/core/commands'
import { bindMainChannel, passiveMainChannelCommands, shellFaultAllowedCommands, windowCloseContribution, type LayoutCloseHost } from '../src/renderer/src/contributions/shell'
import { DisconnectPromptService } from '../src/renderer/src/disconnect/DisconnectPromptService'
import { CostPromptService } from '../src/renderer/src/services/bigquery-cost-prompt'
import { MultiExecutePromptService } from '../src/renderer/src/services/multi-execute'
import { TableDesignerService } from '../src/renderer/src/designer/TableDesignerService'
import { connectionInfo, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function BrokenChild({ shouldThrow }: { readonly shouldThrow: boolean }) {
  if (shouldThrow) throw new Error('Simulated shell fault')
  return createElement('div', null, 'Healthy workbench')
}

describe('shell render-fault lifecycle (fe-shell-lifecycle-1)', () => {
  let root: Root
  let host: HTMLElement
  const originalVaria = window.varia

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    Object.defineProperty(window, 'varia', { value: originalVaria, configurable: true, writable: true })
    vi.restoreAllMocks()
  })

  it('flushes via onFault, shows hot-exit-aware copy, and sends reloadPins on Reload', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const onFault = vi.fn()
    const runRole = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const pins: ReloadPins = { session: { documents: [], activeIndex: -1 }, recoveryIds: [] }
    const reloadPins = vi.fn(() => pins)
    Object.defineProperty(window, 'varia', {
      value: { platform: 'win32', testMode: false, runRole, writeClipboardText: vi.fn(async () => ({ ok: true, value: undefined })) },
      configurable: true,
      writable: true
    })

    // With hot exit enabled: copy reflects that open queries are kept across Reload.
    await act(async () => {
      root.render(createElement(ShellErrorBoundary, { onFault, hotExit: () => true, reloadPins, children: createElement(BrokenChild, { shouldThrow: true }) }))
    })
    expect(onFault).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Reload starts the workbench again and keeps your open queries.')
    expect(host.querySelector('[role="alert"]')?.textContent).not.toContain('unsaved queries are lost')

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button.primary')?.click()
    })
    expect(reloadPins).toHaveBeenCalledTimes(1)
    expect(runRole).toHaveBeenCalledWith('reload', pins)

    // With hot exit disabled: conservative copy stays intact.
    const hostOff = document.createElement('div')
    document.body.append(hostOff)
    const rootOff = createRoot(hostOff)
    try {
      await act(async () => {
        rootOff.render(createElement(ShellErrorBoundary, { onFault: () => { throw new Error('fault hook error') }, hotExit: () => false, children: createElement(BrokenChild, { shouldThrow: true }) }))
      })
      expect(hostOff.querySelector('[role="alert"]')?.textContent).toContain('Reload starts the workbench again; unsaved queries are lost.')
    } finally {
      act(() => rootOff.unmount())
      hostOff.remove()
      consoleError.mockRestore()
    }
  })

  it('keeps window.close and hot exit working when layoutHost is detached (App unmounted after a render fault)', async () => {
    const value = workbenchFixture()
    const commands = new CommandService({ state: () => value.context.getState() })
    let attachedHost: LayoutCloseHost | null = null
    const closeRegistration = windowCloseContribution({ ...value, commands }, () => attachedHost)
    try {
      value.api.hotExit = true
      value.documents.create('Unsaved.sql', 'SELECT 42', 'master', undefined, true)
      const prepareSpy = vi.spyOn(value.editorGroups, 'prepareClose')
      const cancelledSpy = vi.spyOn(value.editorGroups, 'closeCancelled')

      // Even with no mounted React layout host, window.close keeps the dirty tab via hot exit and closes cleanly.
      await commands.execute('window.close', undefined, 'menu')
      expect(prepareSpy).toHaveBeenCalledTimes(1)
      expect(cancelledSpy).not.toHaveBeenCalled()
      expect(value.api.keepSession).toHaveBeenCalledTimes(1)
      expect(value.api.closeWindow).toHaveBeenCalledTimes(1)
      expect(value.files.exiting).toBe(true)
    } finally {
      closeRegistration.dispose()
      commands.dispose()
      value.dispose()
    }
  })

  it('cancels close cleanly with null layoutHost when hot exit is off and user cancels', async () => {
    const value = workbenchFixture()
    const commands = new CommandService({ state: () => value.context.getState() })
    const closeRegistration = windowCloseContribution({ ...value, commands }, () => null)
    try {
      value.api.hotExit = false
      value.api.confirmClose.mockResolvedValue({ ok: true, value: 'cancel' })
      value.documents.create('Unsaved.sql', 'SELECT 1', 'master', undefined, true)
      const cancelledSpy = vi.spyOn(value.editorGroups, 'closeCancelled')

      await commands.execute('window.close', undefined, 'menu')
      expect(value.api.confirmClose).toHaveBeenCalledTimes(1)
      expect(value.api.closeWindow).not.toHaveBeenCalled()
      expect(value.api.closeWindowCancelled).toHaveBeenCalledTimes(1)
      expect(cancelledSpy).toHaveBeenCalledTimes(1)
    } finally {
      closeRegistration.dispose()
      commands.dispose()
      value.dispose()
    }
  })

  it('cancels pending React-only prompts (TableDesigner Choose Name and DisconnectPrompt) so close never hangs after a shell fault', async () => {
    const prompts = new DisconnectPromptService()
    const pendingDisconnect = prompts.request({ servers: [{ targetId: 't1', name: 'srv', tabs: [{ id: '1', name: 'q.sql', dirty: true, running: false }] }] })
    prompts.cancelAll()
    await expect(pendingDisconnect).resolves.toBe('cancel')
    expect(prompts.getSnapshot()).toBeUndefined()
    prompts.dispose()

    const value = workbenchFixture()
    value.designers.dispose()
    let shellMounted = true
    const designer = new TableDesignerService({
      api: value.api,
      documents: value.documents,
      files: value.files,
      connections: value.connections,
      explorer: value.explorer,
      notices: value.notifications,
      canPrompt: () => shellMounted
    })
    try {
      value.api.describeObject.mockResolvedValueOnce({
        ok: true,
        value: {
          tableDesigner: {
            database: 'AppData',
            band: 16,
            schemas: ['dbo'],
            schemasTruncated: false,
            defaultSchema: 'dbo',
            defaultFilegroup: 'PRIMARY'
          },
          elapsedMs: 1
        }
      })
      const info = connectionInfo('srv')
      value.connect(info)
      const docId = designer.open({
        id: 10,
        connectionId: info.id,
        kind: 'folder',
        label: 'Tables',
        lost: false,
        ref: { type: 'folder', owner: { kind: 'database', name: 'AppData' }, folder: 'tables' }
      })
      await vi.waitFor(() => expect(designer.get(docId)?.phase).toBe('ready'))
      designer.setCell(docId, 0, 'name', 'Id')
      // Simulate Choose Name prompt already open when a shell render fault hits.
      const firstSave = designer.save(docId)
      await vi.waitFor(() => expect(designer.get(docId)?.prompt?.kind).toBe('chooseName'))
      shellMounted = false
      designer.cancelPrompts()
      await expect(firstSave).resolves.toBe(false)
      expect(designer.get(docId)?.prompt).toBeUndefined()
      // A subsequent save attempt during window.close (when user clicks Save in confirmClose) resolves false immediately without hanging.
      await expect(designer.save(docId)).resolves.toBe(false)
    } finally {
      designer.dispose()
      value.dispose()
    }
  })

  it('gates main commands to recovery/exit allowlist and releases opened files after a shell fault, and cancels cost/multi-execute prompts', async () => {
    let commandListener: ((id: CommandId) => void) | undefined
    let filesListener: ((opened: OpenedFiles) => void) | undefined
    const execute = vi.fn(async (_id: CommandId, _args?: unknown, _source?: unknown) => true)
    const adopt = vi.fn(async () => true)
    const release = vi.fn(async () => {})
    const focusActive = vi.fn(), frames: (() => void)[] = []
    let faulted = false, workspace: 'sql' | 'ssis' = 'sql'
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback))

    const binding = bindMainChannel(
      {
        onFilesOpened: listener => { filesListener = listener; return () => { filesListener = undefined } },
        onCommand: listener => { commandListener = listener; return () => { commandListener = undefined } }
      },
      { commands: { execute, effectiveWorkspace: () => workspace }, files: { adopt, release }, documents: { focusActive } },
      () => faulted
    )
    try {
      const opened: OpenedFiles = { files: [{ id: 'f1', name: 'a.sql', path: 'C:/a.sql', content: 'SELECT 1', eol: 'lf', mixedEol: false, encoding: 'utf8', readOnly: false }], errors: [] }
      // Before fault: ordinary commands and file adoption run normally, and the opened file takes the focus, at once and once drawn.
      commandListener!('query.execute')
      filesListener!(opened)
      expect(execute).toHaveBeenCalledWith('query.execute', undefined, 'menu')
      expect(adopt).toHaveBeenCalledWith(opened)
      expect(release).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(focusActive).toHaveBeenCalledTimes(1))
      frames.shift()!()
      expect(focusActive).toHaveBeenCalledTimes(2)

      // Nothing opened, or SSIS Studio is shown, at once or by the time the file is drawn: focus stays.
      focusActive.mockClear()
      adopt.mockResolvedValueOnce(false)
      filesListener!(opened)
      await Promise.resolve()
      workspace = 'ssis'
      filesListener!(opened)
      await Promise.resolve()
      expect(focusActive).not.toHaveBeenCalled()
      expect(frames).toEqual([])
      workspace = 'sql'
      filesListener!(opened)
      await vi.waitFor(() => expect(focusActive).toHaveBeenCalledTimes(1))
      workspace = 'ssis'
      frames.shift()!()
      expect(focusActive).toHaveBeenCalledTimes(1)
      workspace = 'sql'

      execute.mockClear()
      adopt.mockClear()
      focusActive.mockClear()

      // After fault: only recovery/exit commands run; other menu commands are ignored and opened files are released.
      faulted = true
      commandListener!('query.execute')
      commandListener!('file.new')
      commandListener!('file.open')
      expect(execute).not.toHaveBeenCalled()

      for (const allowed of shellFaultAllowedCommands) commandListener!(allowed)
      expect(execute.mock.calls.map(call => call[0])).toEqual([...shellFaultAllowedCommands])

      filesListener!(opened)
      expect(adopt).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledWith(opened.files)
      expect(focusActive).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      binding.dispose()
    }

    // Pending CostPromptService and MultiExecutePromptService prompts cancel cleanly on dispose (idempotent).
    const costPrompts = new CostPromptService()
    const costAnswer = costPrompts.ask(
      { prompt: { kind: 'threshold', bytes: 20_000_000_000 }, connection: 'proj', thresholdBytes: 10_000_000_000, prices: true },
      new AbortController().signal,
      () => true
    )
    costPrompts.dispose()
    await expect(costAnswer).resolves.toEqual({ run: false })
    expect(() => costPrompts.dispose()).not.toThrow()

    const multiPrompts = new MultiExecutePromptService()
    const multiAnswer = multiPrompts.ask(
      { tabId: 't1', provider: 'sqlserver', sql: 'SELECT 1', targets: [], prices: false },
      new AbortController().signal
    )
    multiPrompts.dispose()
    await expect(multiAnswer).resolves.toBeUndefined()
    expect(() => multiPrompts.dispose()).not.toThrow()
  })

  it('registers window.close, onFilesOpened, and onCommand in workbench lifetime rather than App.tsx', () => {
    const app = readFileSync(join('src', 'renderer', 'src', 'App.tsx'), 'utf8')
    const workbench = readFileSync(join('src', 'renderer', 'src', 'core', 'workbench.ts'), 'utf8')
    const shell = readFileSync(join('src', 'renderer', 'src', 'contributions', 'shell.ts'), 'utf8')
    const start = readFileSync(join('src', 'renderer', 'src', 'start.tsx'), 'utf8')

    expect(app).not.toMatch(/window\.varia\.onCommand/)
    expect(app).not.toMatch(/window\.varia\.onFilesOpened/)
    expect(app).toMatch(/workbench\.attachLayoutHost\(/)

    expect(workbench).toMatch(/windowCloseContribution\(workbench,\s*\(\)\s*=>\s*layoutHost\)/)
    expect(workbench).toMatch(/bindMainChannel\(api,/)
    expect(workbench).toMatch(/costPrompts\.dispose\(\)/)
    expect(workbench).toMatch(/multiExecutePrompts\.dispose\(\)/)
    // onFilesOpened must subscribe before onCommand (main delivers launch/dropped files once commands subscribe).
    expect(shell.indexOf('api.onFilesOpened(')).toBeLessThan(shell.indexOf('api.onCommand('))

    expect(start).toMatch(/onFault=\{\(\)\s*=>\s*workbench\.onShellFault\(\)\}/)
    expect(start).toMatch(/hotExit=/)
    expect(start).toMatch(/reloadPins=\{workbench\.reloadPins\}/)
  })

  it('invokes onMenuCommand before execute for document commands and skips lifecycle, workspace-switch, developer, and faulted commands', () => {
    let commandHandler: ((id: CommandId) => void) | undefined
    const api = {
      onFilesOpened: () => () => {},
      onCommand: (handler: (id: CommandId) => void) => { commandHandler = handler; return () => { commandHandler = undefined } }
    }
    const order: string[] = []
    let faulted = false
    const binding = bindMainChannel(
      api,
      {
        commands: { execute: async (id: CommandId) => { order.push(`exec:${id}`); return true }, effectiveWorkspace: () => 'sql' },
        files: { adopt: async () => false, release: async () => {} },
        documents: { focusActive: () => {} },
        onMenuCommand: id => { order.push(`sync:${id}`) }
      },
      () => faulted
    )
    try {
      commandHandler!('query.execute')
      commandHandler!('file.save')
      expect(order).toEqual(['sync:query.execute', 'exec:query.execute', 'sync:file.save', 'exec:file.save'])

      order.length = 0
      for (const id of passiveMainChannelCommands) commandHandler!(id)
      expect(order.filter(entry => entry.startsWith('sync:'))).toEqual([])
      expect(order).toHaveLength(passiveMainChannelCommands.size)

      order.length = 0
      faulted = true
      commandHandler!('edit.copy')
      commandHandler!('window.close')
      expect(order).toEqual(['exec:edit.copy', 'exec:window.close'])
    } finally {
      binding.dispose()
    }
  })

  it('propagates reveal: false on DocumentService.activate for both changed-id and same-id calls', () => {
    const value = workbenchFixture()
    const events: { tabId: string; reveal?: boolean }[] = []
    const sub = value.events.subscribe(event => {
      if (event.type === 'documents.activated') events.push({ tabId: event.tabId, reveal: event.reveal })
    })
    try {
      const a = value.documents.create('a.sql', '', 'master')
      const b = value.documents.create('b.sql', '', 'master')
      events.length = 0
      value.documents.activate(a.id, { reveal: false })
      value.documents.activate(a.id, { reveal: false })
      value.documents.activate(b.id)
      value.documents.activate(b.id)
      expect(events).toEqual([
        { tabId: a.id, reveal: false },
        { tabId: a.id, reveal: false },
        { tabId: b.id, reveal: undefined },
        { tabId: b.id, reveal: undefined }
      ])
    } finally {
      sub.dispose()
      value.dispose()
    }
  })
})
