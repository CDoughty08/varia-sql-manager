// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeShortcutsService } from '../src/renderer/src/core/ShortcutsService.fake'
import { ShortcutsProvider } from '../src/renderer/src/core/ShortcutsContext'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import OptionsDialog from '../src/renderer/src/settings/OptionsDialog'
import { SettingsService } from '../src/renderer/src/settings/SettingsService'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import type { SettingsPatch } from '../src/shared/settings/schema'
import { defaultThemePreference } from '../src/shared/theme/format'
import { resolveBuiltin } from '../src/shared/theme/resolve'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function fakeChild() {
  const doc = document.implementation.createHTMLDocument('')
  const listeners = new Map<string, ((event?: Event) => void)[]>()
  const child = {
    document: doc,
    closed: false,
    innerWidth: 960,
    innerHeight: 700,
    screenX: 100,
    screenY: 100,
    addEventListener: (event: string, listener: (event?: Event) => void) => {
      listeners.set(event, [...listeners.get(event) ?? [], listener])
    },
    removeEventListener: (event: string, listener: (event?: Event) => void) => {
      listeners.set(event, (listeners.get(event) ?? []).filter(item => item !== listener))
    },
    close: vi.fn(() => { child.closed = true }),
    focus: vi.fn()
  }
  return { child, emit: (event: string, value?: Event) => { for (const listener of listeners.get(event) ?? []) listener(value) } }
}

describe('Options OS-window close guard (fe-kit-menus-settings-1)', () => {
  let root: Root
  let host: HTMLElement

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  async function mountInWindow(page = 'environment.general') {
    let values = { ...defaultSettings }
    let revision = 1
    const updateSettings = vi.fn(async (patch: SettingsPatch) => {
      values = { ...values, ...patch } as SettingsValues
      return { ok: true, value: { revision: ++revision, values } }
    })
    const settings = new SettingsService({
      getSettings: async () => ({ ok: true, value: { revision, values } }),
      updateSettings,
      onSettingsChanged: () => () => {}
    } as never)
    await settings.load()
    settings.openDialog(page)

    const fake = fakeChild()
    const attached = { dispose: vi.fn() }
    vi.spyOn(window, 'open').mockImplementation(() => fake.child as unknown as Window)
    const mainFocus = vi.spyOn(window, 'focus').mockImplementation(() => {})

    const themeState = {
      revision: 0,
      preference: { ...defaultThemePreference, mode: 'dark' as const },
      active: resolveBuiltin('dark'),
      fallback: false,
      themes: [],
      problems: [],
      problemsOmitted: 0,
      noticeId: 0
    }
    const theme = { subscribe: () => () => {}, getSnapshot: () => themeState, preview: vi.fn(), endPreview: vi.fn() }
    const shortcuts = createFakeShortcutsService()
    const workbench = {
      settings,
      platform: 'darwin',
      dialogWindows: true,
      attachWindow: vi.fn(() => attached),
      keybindings: { capture: () => () => {} },
      documents: { focusActive: vi.fn() },
      theme
    } as unknown as Workbench

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(ShortcutsProvider, {
          shortcuts,
          children: createElement(OptionsDialog, { page })
        })
      }))
    })
    return { settings, fake, attached, mainFocus, theme, shortcuts }
  }

  it('closes cleanly when the OS window closes with no unsaved edits', async () => {
    const { settings, fake } = await mountInWindow('environment.general')
    expect(fake.child.document.querySelector('[data-options-dialog]')).not.toBeNull()

    await act(async () => { fake.emit('pagehide') })
    expect(settings.dialog.getSnapshot().open).toBe(false)
  })

  it('blurs the focused field in its original document before rescuing the Options form', async () => {
    const { fake } = await mountInWindow('environment.general')
    const child = fake.child.document
    const field = child.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => { field.focus() })
    expect(child.activeElement).toBe(field)
    const blur = vi.spyOn(field, 'blur')
    const adopt = vi.spyOn(document, 'adoptNode')

    await act(async () => { fake.emit('pagehide') })
    expect(blur).toHaveBeenCalledBefore(adopt)
  })

  it('falls back to the main window with focused Discard confirmation when OS window closes with unsaved setting edits', async () => {
    const { settings, fake, mainFocus, attached } = await mountInWindow('environment.general')
    const childDoc = fake.child.document
    const switchInput = childDoc.querySelector<HTMLInputElement>('input[role="switch"][data-setting="environment.reduceMotionWithSystem"]')
    expect(switchInput).not.toBeNull()

    await act(async () => { switchInput!.click() })
    expect(childDoc.body.textContent).toContain('1 setting pending')

    // Simulate Alt+F4 / macOS traffic light closing the OS dialog window.
    await act(async () => { fake.emit('pagehide') })

    // Options stays open, moves over the main window, detaches the dead child window, and focuses the confirmation bar.
    expect(settings.dialog.getSnapshot().open).toBe(true)
    expect(attached.dispose).toHaveBeenCalledTimes(1)
    expect(mainFocus).toHaveBeenCalled()
    const fallbackForm = host.querySelector('.modal-backdrop [data-options-dialog]')
    expect(fallbackForm).not.toBeNull()
    expect(fallbackForm?.textContent).toContain('You have 1 unsaved change. Discard changes?')
    const keepButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Keep Editing')
    const discardButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Discard Changes')
    expect(keepButton).toBeDefined()
    expect(discardButton).toBeDefined()
    expect(document.activeElement).toBe(keepButton)

    // Keep Editing preserves the unsaved edit in the main-window fallback.
    await act(async () => { keepButton!.click() })
    expect(settings.dialog.getSnapshot().open).toBe(true)
    expect(host.textContent).toContain('1 setting pending')

    // Cancel again and choose Discard Changes to close.
    const cancelButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Cancel')
    await act(async () => { cancelButton!.click() })
    const discardAgain = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Discard Changes')
    await act(async () => { discardAgain!.click() })
    expect(settings.dialog.getSnapshot().open).toBe(false)
  })

  it('guards unsaved theme edits when the OS window closes via the 1s poll without pagehide', async () => {
    vi.useFakeTimers()
    try {
      const { settings, fake, theme } = await mountInWindow('environment.general')
      const lightCard = [...fake.child.document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent?.includes('Light'))
      expect(lightCard).toBeDefined()

      await act(async () => { lightCard!.click() })
      expect(fake.child.document.body.textContent).toContain('1 theme preference pending')

      // Simulate OS tearing down the window without emitting pagehide.
      fake.child.closed = true
      await act(async () => { vi.advanceTimersByTime(1000) })

      expect(settings.dialog.getSnapshot().open).toBe(true)
      expect(theme.endPreview).not.toHaveBeenCalled()
      expect(host.querySelector('.modal-backdrop [data-options-dialog]')?.textContent).toContain('You have 1 unsaved change. Discard changes?')
      const keepButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Keep Editing')
      expect(document.activeElement).toBe(keepButton)

      const discardButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Discard Changes')
      await act(async () => { discardButton!.click() })
      expect(settings.dialog.getSnapshot().open).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
