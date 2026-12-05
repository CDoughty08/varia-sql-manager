// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReloadPins } from '../src/shared/contracts'
import { ShellErrorBoundary } from '../src/renderer/src/ShellFailure'
import { CommandService } from '../src/renderer/src/core/commands'
import { windowCloseContribution, type LayoutCloseHost } from '../src/renderer/src/contributions/shell'
import { DisconnectPromptService } from '../src/renderer/src/disconnect/DisconnectPromptService'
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
    const pendingDisconnect = prompts.request({ targetId: 't1', name: 'srv', tabs: [{ id: '1', name: 'q.sql', dirty: true, running: false }] })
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

  it('registers window.close, onFilesOpened, and onCommand in workbench lifetime rather than App.tsx', () => {
    const app = readFileSync(join('src', 'renderer', 'src', 'App.tsx'), 'utf8')
    const workbench = readFileSync(join('src', 'renderer', 'src', 'core', 'workbench.ts'), 'utf8')
    const start = readFileSync(join('src', 'renderer', 'src', 'start.tsx'), 'utf8')

    expect(app).not.toMatch(/window\.varia\.onCommand/)
    expect(app).not.toMatch(/window\.varia\.onFilesOpened/)
    expect(app).toMatch(/workbench\.attachLayoutHost\(/)

    expect(workbench).toMatch(/windowCloseContribution\(workbench,\s*\(\)\s*=>\s*layoutHost\)/)
    expect(workbench).toMatch(/api\.onFilesOpened\(/)
    expect(workbench).toMatch(/api\.onCommand\(/)
    // onFilesOpened must subscribe before onCommand (main delivers launch/dropped files once commands subscribe).
    expect(workbench.indexOf('api.onFilesOpened(')).toBeLessThan(workbench.indexOf('api.onCommand('))

    expect(start).toMatch(/onFault=\{\(\)\s*=>\s*workbench\.onShellFault\(\)\}/)
    expect(start).toMatch(/hotExit=/)
    expect(start).toMatch(/reloadPins=\{workbench\.reloadPins\}/)
  })
})
