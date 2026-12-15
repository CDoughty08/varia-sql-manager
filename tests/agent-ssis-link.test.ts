// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import SsisExecutionLink from '../src/renderer/src/agent/SsisExecutionLink'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose() })

const message = 'Package execution on IS Server failed. Execution ID: 41, Execution Status: 4.'
async function link(text = message, complete = true) {
  const f = workbenchFixture()
  f.api.push(readyBackend())
  f.connect(connectionInfo('local'))
  f.connect(connectionInfo('remote'))
  const open = vi.spyOn(f.ssisCandidates, 'open').mockReturnValue('candidate')
  const manual = vi.spyOn(f.operations, 'openMonitor')
  const stillSelected = vi.fn(() => true)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove(); f.dispose() })
  await act(async () => root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench,
    children: createElement(SsisExecutionLink, { sourceId: 'agent', message: text, complete, stillSelected }) })))
  const button = (label: string) => [...document.querySelectorAll('button')].find(item => item.textContent === label)
  const click = async (label: string) => { await act(async () => button(label)!.click()) }
  const choose = async () => {
    const select = document.querySelector('select')!
    expect(select.value).toBe('')
    select.value = [...select.options].find(option => option.textContent?.includes('remote.example'))!.value
    await act(async () => { select.dispatchEvent(new Event('change', { bubbles: true })) })
  }
  return { f, host, open, manual, stillSelected, button, click, choose }
}

describe('Investigate a job step in a connected SSIS catalog', () => {
  it('requires a server even for an unambiguous message and passes the explicit remote target', async () => {
    const { f, open, manual, button, click, choose } = await link()
    await click('SSIS execution 41')
    expect(button('Inspect candidate')!.disabled).toBe(true)
    expect(open).not.toHaveBeenCalled()
    await choose()
    await click('Inspect beside')
    expect(open).toHaveBeenCalledWith('agent', 'remote', 41, true, expect.any(Function))
    expect(f.api.executeSsis).not.toHaveBeenCalled()
    expect(manual).not.toHaveBeenCalled()
  })

  it.each([[message, false], [message + ' Execution ID: 42', true], ['Example output. Execution ID: 41', true],
    [message.replace('41', '1,234'), true], ['Execution ID: 41. Unrelated output. Package execution on IS Server failed.', true],
    [message.padEnd(4000, 'x'), true]] as const)('offers only manual lookup for incomplete or ambiguous output', async (text, complete) => {
    const { open, manual, click, choose, button } = await link(text, complete)
    await click('Look up in Operations')
    expect(button('Inspect beside')).toBeUndefined()
    await choose()
    await click('Open Operations')
    expect(open).not.toHaveBeenCalled()
    expect(manual).toHaveBeenCalledWith('remote')
  })

  it('closes the lookup and leaves the preview and its pending Stop question in place', async () => {
    const { f, click, choose } = await link('Execution ID: 41 or Execution ID: 42')
    const id = f.operations.openMonitor('remote')
    f.api.executionSsis.mockResolvedValue({ ok: true, value: { elapsedMs: 1, model: {
      overview: { id: 22, status: 2, folder: 'Sales', project: 'Reports', package: 'Weekly.dtsx',
        now: '2026-05-01T10:00:05Z', caller: 'etl', executedAs: 'etl', use32bit: false },
      counts: [], messages: [], truncated: false, tasks: [], tasksTruncated: false, parameters: [], runs: [], dataFlows: []
    } } })
    f.operations.preview(id, 22)
    f.operations.focusPreview(id, true)
    await vi.waitFor(() => expect(f.operations.stoppable(id)).toBe(true))
    await f.operations.requestStop(id)
    const question = f.operations.get(id)?.confirm
    expect(question?.id).toBe(22)
    const report = vi.spyOn(f.commands, 'reportError')
    await click('Look up in Operations')
    await choose()
    await click('Open Operations')
    expect(report).toHaveBeenCalledWith(expect.stringContaining('Stop confirmation'))
    expect(document.querySelector('[aria-label="Choose the SSIS catalog"]')).toBeNull()
    expect(f.operations.get(id)?.confirm).toBe(question)
    expect(f.operations.get(id)?.preview?.executionId).toBe(22)
    expect(f.api.executeSsis).not.toHaveBeenCalled()
  })

  it('reveals the list even when a compact monitor already has a preview', async () => {
    const { f, click, choose } = await link('Execution ID: 41 or Execution ID: 42')
    const id = f.operations.openMonitor('remote')
    f.operations.preview(id, 22)
    expect(f.operations.get(id)?.preview?.executionId).toBe(22)
    await click('Look up in Operations')
    await choose()
    await click('Open Operations')
    expect(f.operations.get(id)?.preview).toBeUndefined()
    expect(f.operations.place(id)?.kind).toBe('list')
  })

  it('opens the list for a manual lookup and preserves filters and the previous comparison in Back', async () => {
    const { f, click, choose } = await link('Execution ID: 41 or Execution ID: 42')
    const id = f.operations.openCompare('remote', 22, 23)
    const filters = { ...f.operations.get(id)!.filters, folder: 'Nightly' }
    f.operations.setFilters(id, filters)
    await click('Look up in Operations')
    await choose()
    await click('Open Operations')
    expect(f.operations.place(id)?.kind).toBe('list')
    expect(f.operations.get(id)?.filters).toEqual(filters)
    f.operations.step(id, -1)
    expect(f.operations.place(id)).toMatchObject({ kind: 'compare', leftExecutionId: 22, rightExecutionId: 23 })
  })

  it('refuses a changed step and invalidates the server choice on reconnect', async () => {
    const { f, open, button, click, choose, stillSelected } = await link()
    await click('SSIS execution 41')
    await choose()
    stillSelected.mockReturnValue(false)
    await click('Inspect candidate')
    expect(open).not.toHaveBeenCalled()
    await act(async () => { f.connections.remove('remote'); f.connect(connectionInfo('remote', 2)) })
    expect(button('Inspect candidate')!.disabled).toBe(true)
  })
})
