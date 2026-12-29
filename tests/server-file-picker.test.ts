// @vitest-environment happy-dom
// The server file picker's tree as it scrolls (src/renderer/src/server-files/ServerFilePicker.tsx).
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ActionDescribeRequest, ActionDescribeResult } from '../src/shared/actions/schema'
import type { ApiResult } from '../src/shared/contracts'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import ServerFilePicker from '../src/renderer/src/server-files/ServerFilePicker'
import { ServerFilePickerService, type ServerFilePickerSnapshot } from '../src/renderer/src/server-files/ServerFilePickerService'
import { ConnectionService } from '../src/renderer/src/services/connections'
import { stylesheetRules } from './fixtures/css-rules'
import { deferred } from './fixtures/documents'
import { connectionInfo, connectionOptions } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(clean => clean()); vi.restoreAllMocks() })

const folder = (index: number) => `D:\\Backups\\F${String(index).padStart(2, '0')}\\`
/** The picker open on D:\Backups with 40 folders, each holding five files; ten rows show. */
async function mountPicker() {
  const answer = ({ files }: ActionDescribeRequest): ApiResult<ActionDescribeResult> => ({ ok: true, value: { elapsedMs: 1, serverFiles: files!.path === undefined
    ? { separator: '\\', roots: [{ path: 'D:\\Backups\\', kind: 'folder', defaults: ['backup'] }], entries: [], truncated: false }
    : { separator: '\\', path: files!.path, roots: [], truncated: false, entries: files!.path === 'D:\\Backups\\'
      ? Array.from({ length: 40 }, (_, index) => ({ name: folder(index).slice(11, -1), directory: true }))
      : Array.from({ length: 5 }, (_, index) => ({ name: `${index}.bak`, directory: false })) } } })
  const describeObject = vi.fn(async (params: ActionDescribeRequest) => answer(params))
  const connections = new ConnectionService()
  connections.add(connectionInfo('server-a'), connectionOptions)
  const serverFiles = new ServerFilePickerService({ api: { describeObject, cancelObjectActions: async ids => ({ ok: true, value: { cancelled: ids.length } }) }, connections })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(11 * 22)
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove(); serverFiles.dispose() })
  const settle = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve() })
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: { serverFiles } as unknown as Workbench, children: createElement(ServerFilePicker) })) })
  await act(async () => { void serverFiles.pick({ connectionId: 'server-a', purpose: 'backup' }) })
  await settle()
  /** Lists a folder only once released. */
  const hold = (index: number) => {
    const wait = deferred<ApiResult<ActionDescribeResult>>()
    describeObject.mockImplementation(async params => params.files?.path === folder(index) ? wait.promise : answer(params))
    return async () => { wait.resolve(answer({ files: { purpose: 'backup', path: folder(index) } } as ActionDescribeRequest)); await settle() }
  }
  const go = async (index: number) => { await act(async () => { serverFiles.setFileName(folder(index)); void serverFiles.ok() }); await settle() }
  return { serverFiles, describeObject, hold, go, settle, tree: () => document.querySelector<HTMLElement>('[role="tree"]')! }
}

it('brings a typed folder to the top once: rows that come later leave the user\'s own scrolling alone', async () => {
  const { serverFiles, go, tree } = await mountPicker()
  await go(10)
  expect(serverFiles.current).toMatchObject({ selected: folder(10), reveal: { path: folder(10) } })
  // Row 11 (the root and ten folders come before it) leads the view, below the row above it.
  expect(tree().scrollTop).toBe(10 * 22)
  await act(async () => { tree().scrollTop = 5 * 22; tree().dispatchEvent(new Event('scroll', { bubbles: true })) })
  const open = serverFiles.current!, key = folder(30).toLowerCase(), listed = open.listings.get(folder(10).toLowerCase())!
  await act(async () => { (serverFiles as unknown as { publish(value: ServerFilePickerSnapshot): void }).publish({ open: { ...open, expanded: new Set([...open.expanded, key]), listings: new Map([...open.listings, [key, listed]]) } }) })
  expect(serverFiles.current!.reveal).toBe(open.reveal)
  expect(tree().scrollTop).toBe(5 * 22)
})

it('gives up bringing a typed folder into view once the user opens or closes a folder while it lists', async () => {
  const { serverFiles, hold, go, tree } = await mountPicker()
  const release = hold(10)
  await go(10)
  expect(serverFiles.current?.reveal).toEqual({ path: folder(10) })
  await act(async () => { serverFiles.toggle(folder(12)) })
  expect(serverFiles.current?.reveal).toBeUndefined()
  await act(async () => { tree().scrollTop = 5 * 22; tree().dispatchEvent(new Event('scroll', { bubbles: true })) })
  await release()
  expect(tree().scrollTop).toBe(5 * 22)
})

it('shows errors in place of the info banner without inserting a bar above the list, so double-clicking a file still works (UI-229)', async () => {
  const { serverFiles, describeObject, settle } = await mountPicker()
  const banners = () => document.querySelectorAll('.server-files-banner')
  expect(banners()).toHaveLength(1)
  expect(banners()[0].classList.contains('is-error')).toBe(false)
  expect(document.querySelector('.server-file-picker .object-dialog-message')).toBeNull()

  // Typing a non-existent folder path triggers open.error without inserting a second banner above the tree.
  describeObject.mockResolvedValueOnce({ ok: true, value: { elapsedMs: 1, error: { code: 'PATH_NOT_FOUND', message: 'The folder C:\\Nope\\ was not found.', retryable: true } } })
  await act(async () => { serverFiles.setFileName('C:\\Nope\\file.bak'); void serverFiles.ok() })
  await settle()
  expect(serverFiles.current?.error?.message).toContain('C:\\Nope\\')
  expect(banners()).toHaveLength(1)
  expect(banners()[0].classList.contains('is-error')).toBe(true)
  expect(banners()[0].getAttribute('role')).toBe('alert')
  expect(document.querySelector('.server-file-picker .object-dialog-message')).toBeNull()

  // Clicking a row clears the error and swaps back to the single info banner in the exact same slot.
  await act(async () => { serverFiles.select(folder(0)) })
  expect(serverFiles.current?.error).toBeUndefined()
  expect(banners()).toHaveLength(1)
  expect(banners()[0].classList.contains('is-error')).toBe(false)

  // Only the text span (not the leading Icon span) gets ellipsis clipping.
  const rules = stylesheetRules()
  expect(rules.some(r => r.selector === '.server-files-banner > span:not([data-icon])' && r.declarations.some(d => d.property === 'text-overflow' && d.value === 'ellipsis'))).toBe(true)
  expect(rules.some(r => r.selector === '.server-files-banner > span')).toBe(false)
})
