// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { NotificationService } from '../src/renderer/src/core/notifications'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { useSsisErrorToast } from '../src/renderer/src/ssis-studio/use-ssis-error-toast'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('shows an SSIS failure once: in the dialog that caused it, or else as a toast', async () => {
  class Store extends SnapshotStore<{ error: string; packageNameModal: object | null; solutionAppearanceModal: null }> {
    put(next: Partial<{ error: string; packageNameModal: object | null }>) { this.publish({ ...this.getSnapshot(), ...next }) }
    clearError() { this.put({ error: '' }) }
  }
  const store = new Store({ error: '', packageNameModal: {}, solutionAppearanceModal: null })
  const notifications = new NotificationService()
  const Probe = () => { useSsisErrorToast(store as unknown as SsisStudioService, notifications); return null }
  const root = createRoot(document.createElement('div'))
  await act(async () => { root.render(createElement(Probe)) })
  const shown = () => notifications.getSnapshot().visible.map(toast => toast.message)

  await act(async () => { store.put({ error: 'A package named "Load" already exists.' }) })
  expect(shown()).toEqual([])
  await act(async () => { store.put({ packageNameModal: null, error: 'Could not delete the package.' }) })
  expect(shown()).toEqual(['Could not delete the package.'])
  await act(async () => { notifications.dismissByKey('ssis:shell-error') })
  expect(store.getSnapshot().error).toBe('')
  expect(shown()).toEqual([])
  await act(async () => { root.unmount() })
  notifications.dispose()
})

it('is mounted by the SSIS Studio shell, for the service and the notifications of its workbench', () => {
  expect(readFileSync('src/renderer/src/ssis-studio/Shell.tsx', 'utf8')).toMatch(/^  useSsisErrorToast\(ssisStudio, notifications\)$/m)
})
