// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FlowPass } from '../src/shared/agent/flow-run'
import type { JobHistoryStep, RunningStep } from '../src/shared/agent/job-history'
import { passesTable } from '../src/renderer/src/agent/FlowRunPanel'
import { runningStepsTable, runStepsTable, stepToneLabel } from '../src/renderer/src/agent/JobHistory'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { LocalGrid } from '../src/renderer/src/grid/LocalGrid'
import { workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const row = (instance: number, stepId: number, name: string, outcome: string, tone: string, message = ''): JobHistoryStep =>
  ({ instance, stepId, name, outcome, started: '', seconds: 4, duration: '00:00:04', retries: outcome === 'Retry' ? 0 : 1, message, tone })

describe('Agent run step grids', () => {
  it('draws a run\'s steps with row tones for a failure and a retry, and the SSIS execution column only when a step names one', () => {
    const steps = [row(1, 1, 'Check integrity', 'Retry', 'warning'), row(2, 1, 'Check integrity', 'Succeeded', 'success'), row(3, 2, 'Load', 'Failed', 'error')]
    const plain = runStepsTable(steps)
    expect(plain.columns.map(column => column.name)).toEqual(['Step', 'Outcome', 'Duration', 'Retries'])
    expect(plain.rows[0]).toEqual(['1 · Check integrity', 'Retry', '00:00:04', '0'])
    expect(plain.tones).toEqual(['warning', null, 'error'])
    const ssis = runStepsTable([...steps.slice(0, 2), row(3, 2, 'Load', 'Failed', 'error', 'Package execution on IS Server failed. Execution ID: 48213, Execution Status:4.')])
    expect(ssis.columns.at(-1)).toEqual({ name: 'SSIS execution', kind: 'number' })
    expect(ssis.rows.map(cells => cells.at(-1))).toEqual(['', '', '48213'])
  })

  it('draws the running job\'s steps: the current step running, waiting steps muted, a success plain', () => {
    const steps: RunningStep[] = [
      { id: 1, name: 'Check integrity', state: 'succeeded', label: 'Succeeded', seconds: 12, usual: 12 },
      { id: 2, name: 'Rebuild indexes', state: 'executing', label: 'Executing', usual: 30 },
      { id: 3, name: 'Update statistics', state: 'waiting', label: 'Waiting', usual: 6 }
    ]
    const table = runningStepsTable(steps)
    expect(table.rows).toEqual([['1 · Check integrity', 'Succeeded', '00:00:12', '00:00:12'], ['2 · Rebuild indexes', 'Executing', '', '00:00:30'], ['3 · Update statistics', 'Waiting', '', '00:00:06']])
    expect(table.tones).toEqual([null, 'running', 'muted'])
    expect(stepToneLabel('error')).toBe('failed')
    expect(stepToneLabel('muted')).toBeUndefined()
  })

  it('draws a run\'s passes in order, numbered as the graph numbers each step', () => {
    const pass = (at: number, stepId: number, name: string, outcome: string, tone: FlowPass['tone'], retries = 0): FlowPass => ({ at, stepId, name, outcome, tone, seconds: 15, retries, rows: [] })
    const table = passesTable([pass(0, 1, 'Check integrity', 'Succeeded', 'ok', 1), pass(1, 2, 'Rebuild indexes', 'Failed', 'bad'), pass(-1, 9, 'Gone', 'Succeeded', 'muted')])
    expect(table.columns.map(column => column.name)).toEqual(['Step', 'Outcome', 'Duration'])
    expect(table.rows).toEqual([['1 · Check integrity', 'Succeeded, 1 retry', '00:00:15'], ['2 · Rebuild indexes', 'Failed', '00:00:15'], ['9 · Gone', 'Succeeded', '00:00:15']])
    expect(table.tones).toEqual([null, 'error', 'muted'])
  })

  it('opens a LocalGrid with the given table row selected and says so to its owner', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
    const active = vi.fn()
    const table = runStepsTable([row(1, 1, 'Check integrity', 'Succeeded', 'success'), row(2, 2, 'Rebuild indexes', 'Succeeded', 'success'), row(3, 3, 'Update statistics', 'Failed', 'error')])
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(LocalGrid, { table, label: 'Steps of the selected run', preset: 'page', fit: true, activeRow: 2, onActiveRow: active }) }))
    })
    expect(active).toHaveBeenCalledWith(2)
    expect(active).not.toHaveBeenCalledWith(0)
  })
})
