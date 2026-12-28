// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import RestoreDatabase from '../src/renderer/src/restore/RestoreDatabase'
import ServerFilePicker from '../src/renderer/src/server-files/ServerFilePicker'
import * as serverFileMod from '../src/renderer/src/server-files/ServerFilePickerService'
import { ServerFilePickerService, slowListingMs, type ServerFilePick } from '../src/renderer/src/server-files/ServerFilePickerService'
import type { BackupSetRow, RestoreModel, RestoreServerFacts } from '../src/shared/actions/restore'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import { deferred } from './fixtures/documents'
import { connectionInfo, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const settled = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)) }
const uuid = (n: number) => `0000000${n}-0000-4000-8000-000000000000`
const conn = '00000000-0000-4000-8000-0000000000c1'
const history: BackupSetRow[] = [{
  id: uuid(1), name: 'full', type: 'full', server: 'SQLHOST', database: 'Sales', position: 1,
  firstLsn: '43200001', lastLsn: '45600001', checkpointLsn: '43200001', databaseBackupLsn: '0',
  start: '2026-10-29T21:05:40', finish: '2026-10-29T21:05:40', sizeBytes: 2 * 1024 * 1024,
  userName: 'CONTOSO\\dba', copyOnly: false, damaged: false, devices: ['B:\\Backup\\Sales_full.bak'], backupSetGuid: uuid(1)
}]
const server: RestoreServerFacts = {
  separator: '\\', dataPath: 'D:\\DATA\\', logPath: 'L:\\LOG\\', backupPath: 'B:\\Backup\\',
  canRestore: true, destinationsTruncated: false, filesTruncated: false,
  destinations: [
    { name: 'Sales', id: 7, created: '2026-01-01T00:00:00.000', state: 'ONLINE', recoveryModel: 'FULL', sessions: 0 },
    { name: 'RestoringDb', id: 8, created: '2026-01-01T00:00:00.000', state: 'RESTORING', recoveryModel: 'FULL', sessions: 0 }
  ],
  files: [{ database: 'Sales', path: 'D:\\DATA\\Sales.mdf', logical: 'Sales' }, { database: 'Sales', path: 'L:\\LOG\\Sales_log.ldf', logical: 'Sales_log' }]
}
const backupFiles = [
  { logical: 'Sales', physical: 'D:\\DATA\\Sales.mdf', type: 'data' as const, filegroup: 'PRIMARY', sizeBytes: 8_388_608, fileId: 1 },
  { logical: 'Sales_log', physical: 'L:\\LOG\\Sales_log.ldf', type: 'log' as const, sizeBytes: 8_388_608, fileId: 2 }
]

describe('Restore output pickers (H3) & ServerFilePicker UI (M6, P13a)', () => {
  let host: HTMLElement
  let root: Root

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function setupRestore(mode: 'database' | 'files', database = 'Sales') {
    const fixture = workbenchFixture()
    fixture.connect(connectionInfo(conn))
    fixture.api.describeObject.mockImplementation(async params => {
      const source = params.restore
      const model: RestoreModel = !source ? {}
        : source.kind === 'history'
          ? (source.database ? { server, historyDatabases: ['Sales', 'RestoringDb'], sets: history, setsTruncated: false } : { server, historyDatabases: ['Sales', 'RestoringDb'], historyTruncated: false })
          : { files: backupFiles, filesTruncated: false }
      return { ok: true, value: { elapsedMs: 1, restore: model } as ActionDescribeResult }
    })
    const pick = vi.fn<(_request: ServerFilePick) => Promise<string | undefined>>(async () => undefined)
    const id = fixture.restore.open(conn, database, undefined, mode)
    const wb = {
      restore: fixture.restore,
      documents: fixture.documents,
      connections: fixture.connections,
      commands: fixture.commands,
      context: fixture.context,
      keybindings: fixture.keybindings,
      settings: fixture.settings,
      actionProgress: { subscribe: () => () => {}, getSnapshot: () => ({ byRequest: {} }) },
      serverFiles: { pick },
      platform: 'win32'
    } as unknown as Workbench
    return { fixture, id, pick, wb }
  }

  it('passes mustExist: false for Standby and Tail-Log output pickers while keeping mustExist default for source devices (H3)', async () => {
    const { fixture, id, pick, wb } = setupRestore('database', 'Sales')
    await settled()
    fixture.restore.updateDraft(id, { recovery: 'standby' })
    const frame = fixture.restore.get(id)!.frame
    fixture.restore.setFrame(id, { ...frame, section: 'options' })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(RestoreDatabase, { documentId: id }) }))
    })

    const standbyBrowse = host.querySelector<HTMLButtonElement>('button[aria-label="Browse for standby file"]')
    const tailLogBrowse = host.querySelector<HTMLButtonElement>('button[aria-label="Browse for backup file"]')
    expect(standbyBrowse).not.toBeNull()
    expect(tailLogBrowse).not.toBeNull()
    await act(async () => { standbyBrowse!.click() })
    expect(pick).toHaveBeenLastCalledWith(expect.objectContaining({ purpose: 'backup', mustExist: false }))
    await act(async () => { tailLogBrowse!.click() })
    expect(pick).toHaveBeenLastCalledWith(expect.objectContaining({ purpose: 'backup', mustExist: false }))

    // Select backup devices picker keeps mustExist unset (defaults to true in ServerFilePickerService).
    await act(async () => { fixture.restore.openDialog(id, 'devices') })
    const addButton = [...document.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.trim() === 'Add')
    expect(addButton).toBeDefined()
    await act(async () => { addButton!.click() })
    const deviceCall = pick.mock.calls.at(-1)?.[0] as { purpose: string; mustExist?: boolean } | undefined
    expect(deviceCall).toEqual({ connectionId: conn, purpose: 'backup' })
    expect(deviceCall?.mustExist).toBeUndefined()

    act(() => root.unmount())
    fixture.dispose()
  })

  it('passes mustExist: false for Rollback undo file and Log backup file in Restore Files and Filegroups (H3)', async () => {
    const { fixture, id, pick, wb } = setupRestore('files', 'RestoringDb')
    await settled()
    fixture.restore.updateDraft(id, { recovery: 'standby' })
    fixture.restore.setFrame(id, { ...fixture.restore.get(id)!.frame, section: 'options' })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(RestoreDatabase, { documentId: id }) }))
    })

    const undoBrowse = host.querySelector<HTMLButtonElement>('button[aria-label="Browse for rollback undo file"]')
    expect(undoBrowse).not.toBeNull()
    await act(async () => { undoBrowse!.click() })
    expect(pick).toHaveBeenLastCalledWith(expect.objectContaining({ purpose: 'backup', mustExist: false }))

    // Switch destination to online Sales with recovery so Log backup file is enabled.
    await act(async () => {
      fixture.restore.updateDraft(id, { destination: 'Sales', recovery: 'recovery' })
    })
    const logBrowse = host.querySelector<HTMLButtonElement>('button[aria-label="Browse for log backup file"]')
    expect(logBrowse).not.toBeNull()
    expect(logBrowse!.disabled).toBe(false)
    await act(async () => { logBrowse!.click() })
    expect(pick).toHaveBeenLastCalledWith(expect.objectContaining({ purpose: 'backup', mustExist: false }))

    act(() => root.unmount())
    fixture.dispose()
  })

  it('virtualizes 2,000 rows, avoids rebuilding pickerRows while typing File name, and renders non-destructive slow refresh feedback (M6, P13a)', async () => {
    const fixture = workbenchFixture()
    fixture.connect(connectionInfo('c1'))
    const entries = Array.from({ length: 2000 }, (_, i) => ({
      name: `Backup_${String(i).padStart(4, '0')}.bak`,
      directory: false,
      sizeBytes: 1024 * (i + 1),
      modified: '2026-10-12T14:03:05'
    }))
    let holdAllFiles: ReturnType<typeof deferred<import('../src/shared/contracts').ApiResult<ActionDescribeResult>>> | undefined
    fixture.api.describeObject.mockImplementation(async params => {
      if (params.files?.path === undefined) {
        return { ok: true, value: { elapsedMs: 1, serverFiles: { separator: '\\', roots: [{ path: 'D:\\Backups\\', kind: 'folder', defaults: ['backup'] }], entries: [], truncated: false } } }
      }
      if (params.files?.allFiles) {
        holdAllFiles = deferred()
        return holdAllFiles.promise
      }
      return { ok: true, value: { elapsedMs: 1, serverFiles: { separator: '\\', path: 'D:\\Backups\\', roots: [], entries, truncated: false } } }
    })
    const serverFiles = new ServerFilePickerService({ api: fixture.api, connections: fixture.connections })
    const wb = { serverFiles, platform: 'win32' } as unknown as Workbench

    void serverFiles.pick({ connectionId: 'c1', purpose: 'backup' })
    await settled()
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(ServerFilePicker) }))
    })

    // Virtualized tree mounts far fewer than 2,000 DOM rows.
    const renderedCount = document.querySelectorAll('[role="treeitem"]').length
    expect(renderedCount).toBeGreaterThan(5)
    expect(renderedCount).toBeLessThan(60)

    // Typing in File name does not rebuild pickerRows.
    const rowsSpy = vi.spyOn(serverFileMod, 'pickerRows')
    for (const value of ['a', 'ab', 'abc', 'abcd']) {
      await act(async () => { serverFiles.setFileName(value) })
    }
    expect(rowsSpy).not.toHaveBeenCalled()
    rowsSpy.mockRestore()

    // Slow in-place Files of type switch exposes aria-busy, spinner, and Refreshing… status while keeping rows mounted.
    vi.useFakeTimers()
    await act(async () => { serverFiles.setAllFiles(true) })
    const tree = document.querySelector('[role="tree"]')!
    expect(tree.getAttribute('aria-busy')).toBeNull()
    await act(async () => { vi.advanceTimersByTime(slowListingMs) })
    expect(tree.getAttribute('aria-busy')).toBe('true')
    const rootItem = [...document.querySelectorAll('[role="treeitem"]')].find(el => el.getAttribute('data-path') === 'D:\\Backups\\')!
    expect(rootItem).toBeDefined()
    expect(rootItem.getAttribute('aria-busy')).toBe('true')
    expect(document.querySelector('[role="status"]')?.textContent).toContain('Refreshing…')
    expect(document.querySelectorAll('[role="treeitem"]').length).toBe(renderedCount)

    await act(async () => {
      holdAllFiles?.resolve({ ok: true, value: { elapsedMs: 1, serverFiles: { separator: '\\', path: 'D:\\Backups\\', roots: [], entries, truncated: false } } })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(tree.getAttribute('aria-busy')).toBeNull()

    act(() => { serverFiles.dispose() })
    fixture.dispose()
  })

  it('clamps virtualized scroll range and paddingTop when rows shrink after scrolling down a large folder (P13a)', async () => {
    const fixture = workbenchFixture()
    fixture.connect(connectionInfo('c1'))
    const manyEntries = Array.from({ length: 2000 }, (_, i) => ({
      name: `Backup_${String(i).padStart(4, '0')}.bak`,
      directory: false,
      sizeBytes: 1024,
      modified: '2026-10-12T14:03:05'
    }))
    const fewEntries = [
      { name: 'OnlyOne.bak', directory: false, sizeBytes: 1024, modified: '2026-10-12T14:03:05' }
    ]
    fixture.api.describeObject.mockImplementation(async params => {
      if (params.files?.path === undefined) {
        return { ok: true, value: { elapsedMs: 1, serverFiles: { separator: '\\', roots: [{ path: 'D:\\Backups\\', kind: 'folder', defaults: ['backup'] }], entries: [], truncated: false } } }
      }
      return {
        ok: true,
        value: { elapsedMs: 1, serverFiles: { separator: '\\', path: 'D:\\Backups\\', roots: [], entries: params.files.allFiles ? fewEntries : manyEntries, truncated: false } }
      }
    })
    const serverFiles = new ServerFilePickerService({ api: fixture.api, connections: fixture.connections })
    const wb = { serverFiles, platform: 'win32' } as unknown as Workbench

    void serverFiles.pick({ connectionId: 'c1', purpose: 'backup' })
    await settled()
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: wb, children: createElement(ServerFilePicker) }))
    })

    // Scroll far down (row ~1500) so view.top >> shrunk list height.
    const tree = document.querySelector<HTMLElement>('[role="tree"]')!
    await act(async () => {
      tree.scrollTop = 33000
      tree.dispatchEvent(new Event('scroll', { bubbles: false }))
    })
    const rowsWrapper = tree.querySelector<HTMLElement>('[role="none"]')!
    expect(parseInt(rowsWrapper.style.paddingTop, 10)).toBeGreaterThan(20000)

    // Shrink the list via Files of type (from 2,001 rows down to 2 rows) and verify rows remain visible with clamped paddingTop.
    await act(async () => {
      serverFiles.setAllFiles(true)
      await settled()
    })
    const itemsAfterShrink = document.querySelectorAll('[role="treeitem"]')
    expect(itemsAfterShrink.length).toBe(2)
    expect(parseInt(rowsWrapper.style.paddingTop, 10)).toBe(0)
    expect(tree.scrollTop).toBe(0)

    // Also verify collapsing a scrolled folder clamps cleanly with no blank tree.
    await act(async () => {
      serverFiles.setAllFiles(false)
      await settled()
    })
    await act(async () => {
      tree.scrollTop = 33000
      tree.dispatchEvent(new Event('scroll', { bubbles: false }))
    })
    await act(async () => { serverFiles.toggle('D:\\Backups\\') })
    expect(document.querySelectorAll('[role="treeitem"]').length).toBe(1)
    expect(parseInt(rowsWrapper.style.paddingTop, 10)).toBe(0)

    act(() => { serverFiles.dispose() })
    fixture.dispose()
  })
})
