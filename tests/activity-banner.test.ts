// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import ActivityMonitor from '../src/renderer/src/activity/ActivityMonitor'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { LiveSnapshot } from '../src/renderer/src/live/LiveService'
import { connectionInfo, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('offers Reconnect for a disconnected server, and keeps the keyboard on the page', async () => {
  const fixture = workbenchFixture(), host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  try {
    fixture.connect(connectionInfo('c1'))
    const documentId = fixture.activity.open('c1')
    const { handle } = fixture.liveViews.last, ended = { ...handle.getSnapshot(), status: 'ended', ended: { ended: 'disconnected' } } as LiveSnapshot
    vi.spyOn(handle, 'getSnapshot').mockReturnValue(ended)
    const workbench = { ...fixture, theme: { getSnapshot: () => ({ active: { colors: {} } }), subscribe: () => () => {}, accent: () => undefined } } as unknown as Workbench
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ActivityMonitor, { documentId }) })) })
    const banner = host.querySelector('.activity-banner')!
    expect(banner.textContent).toContain('Reconnect to it to continue monitoring.')
    const execute = vi.spyOn(fixture.commands, 'execute').mockResolvedValue(undefined as never)
    await act(async () => { [...banner.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Reconnect…')!.click() })
    expect(execute).toHaveBeenCalledExactlyOnceWith('connection.reconnect', { keepFocus: true }, 'toolbar')
  } finally {
    act(() => root.unmount()); host.remove(); fixture.dispose()
  }
})
