// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeShortcutsService } from '../src/renderer/src/core/ShortcutsService.fake'
import { ShortcutsProvider } from '../src/renderer/src/core/ShortcutsContext'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import OptionsDialog from '../src/renderer/src/settings/OptionsDialog'
import * as optionsFormMod from '../src/renderer/src/settings/options-form'
import PropertyGrid, { type GridGroup } from '../src/renderer/src/settings/PropertyGrid'
import { SettingsService } from '../src/renderer/src/settings/SettingsService'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import type { SettingsPatch } from '../src/shared/settings/schema'
import { defaultThemePreference } from '../src/shared/theme/format'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { deferred } from './fixtures/documents'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('OptionsDialog & PropertyGrid fixes (H25, M18, M24, P13b)', () => {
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
    vi.restoreAllMocks()
    localStorage.clear()
  })

  async function mountOptions(page: string, options: { shortcuts?: ReturnType<typeof createFakeShortcutsService> } = {}) {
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
    const themeState = {
      revision: 0,
      preference: { ...defaultThemePreference, mode: 'dark' as const },
      active: resolveBuiltin('dark'),
      fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0
    }
    const theme = { subscribe: () => () => {}, getSnapshot: () => themeState, preview: vi.fn(), endPreview: vi.fn() }
    const shortcuts = options.shortcuts ?? createFakeShortcutsService()
    const workbench = {
      settings,
      platform: 'win32',
      dialogWindows: false,
      keybindings: { capture: () => () => {}, getRevision: () => 0, subscribe: () => () => {}, lookup: () => undefined },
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
    return { settings, updateSettings, shortcuts }
  }

  function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  it('does not close Options when pressing Enter inside a PropertyGrid field, while still submitting on regular form pages (H25)', async () => {
    const { settings, updateSettings } = await mountOptions('objectExplorer.commands')
    const input = host.querySelector<HTMLInputElement>('[data-property-grid] input[type="number"]')!
    expect(input).not.toBeNull()
    await act(async () => {
      input.focus()
      setInputValue(input, '500')
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(settings.dialog.getSnapshot().open).toBe(true)
    expect(updateSettings).not.toHaveBeenCalled()

    // On a regular form page, Enter on an input still commits and closes Options.
    act(() => root.unmount())
    root = createRoot(host)
    const regular = await mountOptions('queryExecution.sqlServer.general')
    const timeoutInput = host.querySelector<HTMLInputElement>('input[data-setting="queryExecution.executionTimeout"]')!
    await act(async () => {
      timeoutInput.focus()
      setInputValue(timeoutInput, '15')
    })
    await act(async () => {
      timeoutInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(regular.updateSettings).toHaveBeenCalledWith({ 'queryExecution.executionTimeout': 15 })
    expect(regular.settings.dialog.getSnapshot().open).toBe(false)
  })

  it('preserves concurrent shortcut edits made while Apply IPC is in flight (H25)', async () => {
    const shortcuts = createFakeShortcutsService()
    const firstSave = deferred<{ ok: true; value: { revision: number } }>()
    const originalSave = shortcuts.save.bind(shortcuts)
    let calls = 0
    vi.spyOn(shortcuts, 'save').mockImplementation(async (file, expected) => {
      calls++
      if (calls === 1) {
        const res = await firstSave.promise
        // Simulate ShortcutsService updating its snapshot on successful save.
        await originalSave(file, expected)
        return res
      }
      return originalSave(file, expected)
    })

    await mountOptions('environment.shortcuts', { shortcuts })
    // Stage first shortcut change (switch mapping scheme from ssms -> vscode or remove a binding).
    const schemeSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Mapping scheme"]')!
    expect(schemeSelect).not.toBeNull()
    await act(async () => {
      schemeSelect.value = 'vscode'
      schemeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const applyButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.trim() === 'Apply')!
    expect(applyButton.disabled).toBe(false)

    // Click Apply: IPC is now in flight.
    await act(async () => { applyButton.click() })
    expect(calls).toBe(1)

    // While Apply's IPC is in flight, make a second concurrent shortcut edit (change scheme back to ssms or another edit).
    // Note: change to a gesture modifier or scheme so draft differs from the in-flight 'vscode' save!
    const mouseRadio = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(btn => btn.textContent?.trim() === 'Mouse')!
    await act(async () => { mouseRadio.click() })
    const gestureSelect = host.querySelector<HTMLSelectElement>('select[aria-label$=": modifier"]')!
    const altOption = [...gestureSelect.options].find(opt => opt.value !== gestureSelect.value)!
    await act(async () => {
      gestureSelect.value = altOption.value
      gestureSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })

    // Now resolve the first Apply save: concurrent gesture edit must NOT be clobbered!
    await act(async () => {
      firstSave.resolve({ ok: true, value: { revision: 1 } })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(gestureSelect.value).toBe(altOption.value)
    expect(applyButton.disabled).toBe(false)
    expect(host.textContent).toContain('1 shortcut pending')
  })

  it('reserves the Reset slot to prevent input width jump and keeps Reset/Revert buttons keyboard focusable in DOM order (M18, M24)', async () => {
    await mountOptions('environment.network')
    const proxyInput = host.querySelector<HTMLInputElement>('input[data-setting="environment.network.proxyServer"]')!
    const controls = proxyInput.closest('.options-row-controls')!
    // Unchanged default row reserves the reset slot with an inert placeholder span (not focusable).
    expect(controls.querySelector('.options-row-reset-slot')).not.toBeNull()
    expect(controls.querySelector('.options-row-reset')).toBeNull()

    // After typing 1 char, the placeholder swaps to a real Reset button (same slot, no tabIndex=-1, placed after input in DOM).
    await act(async () => { setInputValue(proxyInput, 'http://proxy:8080') })
    expect(controls.querySelector('.options-row-reset-slot')).toBeNull()
    const resetBtn = controls.querySelector<HTMLButtonElement>('button.options-row-reset')!
    expect(resetBtn).not.toBeNull()
    expect(resetBtn.getAttribute('tabindex')).toBeNull()
    expect(resetBtn.tabIndex).toBe(0)
    // DOM order: control precedes reset button so Tab order matches visual left-to-right order.
    expect(Boolean(proxyInput.compareDocumentPosition(resetBtn) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)

    // Modified Settings view: Revert button is also keyboard-focusable (no tabIndex=-1).
    const modifiedBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.startsWith('Modified ('))!
    await act(async () => { modifiedBtn.click() })
    const revertBtn = host.querySelector<HTMLButtonElement>('button[aria-label^="Revert "]')!
    expect(revertBtn).not.toBeNull()
    expect(revertBtn.getAttribute('tabindex')).toBeNull()
    expect(revertBtn.tabIndex).toBe(0)

    // PropertyGrid with onResetRow also reserves the slot and keeps Reset keyboard-focusable; without onResetRow renders no slot.
    const groups: GridGroup[] = [{
      label: 'General',
      rows: [
        { key: 'a', label: 'Alpha', description: 'A', control: 'text', value: 'default', changed: false, disabled: false },
        { key: 'b', label: 'Beta', description: 'B', control: 'text', value: 'custom', changed: true, disabled: false }
      ]
    }]
    await act(async () => {
      root.render(createElement(PropertyGrid, { label: 'Test', groups, idPrefix: 'p-', onFocusRow: () => {}, onChange: () => {}, onResetRow: () => {} }))
    })
    expect(host.querySelectorAll('.options-row-reset-slot')).toHaveLength(1)
    const pgReset = host.querySelector<HTMLButtonElement>('button.options-row-reset')!
    expect(pgReset).not.toBeNull()
    expect(pgReset.getAttribute('tabindex')).toBeNull()
    expect(pgReset.tabIndex).toBe(0)

    await act(async () => {
      root.render(createElement(PropertyGrid, { label: 'Test', groups, idPrefix: 'p-', onFocusRow: () => {}, onChange: () => {} }))
    })
    expect(host.querySelectorAll('.options-row-reset-slot')).toHaveLength(0)
    expect(host.querySelectorAll('button.options-row-reset')).toHaveLength(0)
  })

  it('memoizes pageForm and pendingSettingsCount so focus moves do not recompute the form (P13b)', async () => {
    await mountOptions('textEditor.monacoAdvanced')
    const rows = [...host.querySelectorAll<HTMLElement>('.options-form-row')]
    expect(rows.length).toBeGreaterThan(20)
    const pageFormSpy = vi.spyOn(optionsFormMod, 'pageForm')
    const pendingSpy = vi.spyOn(optionsFormMod, 'pendingSettingsCount')

    for (let i = 0; i < 10; i++) {
      await act(async () => { rows[i].dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    }
    expect(pageFormSpy).not.toHaveBeenCalled()
    expect(pendingSpy).not.toHaveBeenCalled()
  })
})
