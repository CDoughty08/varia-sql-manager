// @vitest-environment happy-dom
// Add Recommended Alerts asked for from another document (Agent Overview, the Alerts folder): the button that asked is behind this document when
// the dialog closes, so the focus goes to the document rather than nowhere.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentOperatorsModel } from '../src/shared/actions/agent-operator'
import type { ActionDescribeResult } from '../src/shared/actions/schema'
import OperatorsDocument from '../src/renderer/src/agent/OperatorsDocument'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); vi.restoreAllMocks() })

const model = { login: 'sa', sysadmin: true, platform: 'windows', operators: [], alerts: [], notifications: [], jobs: [], mail: { checked: true, xps: true, profiles: 1, sysadmin: true, useDatabaseMail: true, agentProfile: 'Ops' } } as AgentOperatorsModel
const settle = () => act(async () => { for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve)) })

it('focuses the document when the dialog another document asked for closes', async () => {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connect(connectionInfo('c1'))
  fixture.api.describeObject.mockImplementation(async () => ({ ok: true, value: { agentOperators: model, elapsedMs: 1 } as ActionDescribeResult }))
  const id = fixture.operatorsDocuments.open('c1', { kind: 'agent' })
  fixture.operatorsDocuments.setAsk(id, 'recommended')
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children: createElement(OperatorsDocument, { documentId: id }) })) })
  await settle()
  const focus = vi.spyOn(fixture.operatorsDocuments, 'focus')
  const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent === 'Cancel')!
  await act(async () => { cancel.click() })
  await settle()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(fixture.operatorsDocuments.get(id)?.ask).toBeUndefined()
  expect(focus).toHaveBeenCalledWith(id)
})
