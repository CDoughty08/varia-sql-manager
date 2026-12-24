// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandService } from '../src/renderer/src/core/commands'
import { modalOpen } from '../src/renderer/src/core/modal'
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
import type { ThemePreference, ThemeSummary } from '../src/shared/theme/types'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { stylesheetRules } from './fixtures/css-rules'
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

  async function mountOptions(page: string, options: { shortcuts?: ReturnType<typeof createFakeShortcutsService>; commands?: CommandService; themes?: ThemeSummary[] } = {}) {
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
    let themeState = {
      revision: 0,
      preference: { ...defaultThemePreference, mode: 'dark' } as ThemePreference,
      active: resolveBuiltin('dark'),
      fallback: false, themes: options.themes ?? [], problems: [], problemsOmitted: 0, noticeId: 0
    }
    const themeListeners = new Set<() => void>()
    const theme = { subscribe: (listener: () => void) => { themeListeners.add(listener); return () => { themeListeners.delete(listener) } }, getSnapshot: () => themeState, preview: vi.fn(), endPreview: vi.fn(), receive: vi.fn() }
    /** The stored preference changing behind the dialog, as the main process's theme state does. */
    const storeTheme = (patch: Partial<ThemePreference>) => { themeState = { ...themeState, revision: themeState.revision + 1, preference: { ...themeState.preference, ...patch } }; for (const listener of [...themeListeners]) listener() }
    const shortcuts = options.shortcuts ?? createFakeShortcutsService()
    const workbench = {
      settings,
      platform: 'win32',
      dialogWindows: false,
      keybindings: { capture: () => () => {}, getRevision: () => 0, subscribe: () => () => {}, lookup: () => undefined },
      documents: { focusActive: vi.fn() },
      theme,
      ...options.commands ? { commands: options.commands } : {}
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
    return { settings, updateSettings, shortcuts, storeTheme }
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

  it('runs the theme buttons from Options, which is itself the open modal, and shows a failure in the dialog', async () => {
    // The real modal rule: Options is an aria-modal dialog, so a user-sourced command that is not allowInModal is refused.
    const commands = new CommandService({ modalOpen })
    const create = vi.fn(async () => {}), openFolder = vi.fn(async () => {})
    commands.register('preferences.createTheme', { run: create })
    const opening = commands.register('preferences.openThemesFolder', { run: openFolder })
    const themes: ThemeSummary[] = [{ id: 'varia-dark', name: 'Varia Dark', source: 'builtin', types: ['dark'], usable: true, errors: 0, warnings: 0 }]
    await mountOptions('environment.general', { commands, themes })
    expect(modalOpen()).toBe(true)
    const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === name)!

    await act(async () => { button('Create Custom Theme…').click() })
    expect(create).toHaveBeenCalledOnce()
    await act(async () => { button('Open Themes Folder').click() })
    expect(openFolder).toHaveBeenCalledOnce()
    expect(host.querySelector('.options-error')).toBeNull()

    vi.spyOn(console, 'error').mockImplementation(() => {})
    create.mockRejectedValueOnce(new Error('The custom theme could not be created because the themes folder is not writable (EACCES).'))
    await act(async () => { button('Create Custom Theme…').click() })
    expect(host.querySelector('.options-error')?.textContent).toBe('Could not run “Preferences: Create Custom Theme…”: The custom theme could not be created because the themes folder is not writable (EACCES).')
    // The dialog shows it, so the main window's copy is taken back.
    expect(commands.getSnapshot().error).toBe('')
    // The next try clears the old failure.
    await act(async () => { button('Create Custom Theme…').click() })
    expect(host.querySelector('.options-error')).toBeNull()

    // A command that does not run and reports nothing shows the dialog's own sentence, never some other command's failure
    // that is still in the main window, which stays there.
    commands.reportError('Could not run “File: Open…”: The file could not be read.')
    opening.dispose()
    commands.register('preferences.openThemesFolder', { run: openFolder, when: () => false })
    await act(async () => { button('Open Themes Folder').click() })
    expect(host.querySelector('.options-error')?.textContent).toBe('This action is not available right now.')
    expect(commands.getSnapshot().error).toBe('Could not run “File: Open…”: The file could not be read.')
    expect(openFolder).toHaveBeenCalledOnce()

    // A failure that arrives after Options has closed keeps its toast in the main window: nowhere else shows it.
    commands.clearError()
    const late = deferred<void>()
    create.mockImplementationOnce(async () => { await late.promise; throw new Error('The themes folder is not writable.') })
    await act(async () => { button('Create Custom Theme…').click() })
    act(() => root.unmount())
    root = createRoot(host)
    await act(async () => { late.resolve() })
    expect(commands.getSnapshot().error).toBe('Could not run “Preferences: Create Custom Theme…”: The themes folder is not writable.')
    commands.dispose()
  })

  it('previews what the theme draft selects after it follows a stored change', async () => {
    const summary = (id: string, type: 'dark' | 'light'): ThemeSummary => ({ id, name: id, source: 'builtin', types: [type], usable: true, errors: 0, warnings: 0 })
    const { storeTheme } = await mountOptions('environment.general', { themes: [summary('varia-dark', 'dark'), summary('varia-light', 'light'), summary('custom-light', 'light')] })
    const previewTheme = vi.fn(async (target: { id: string } | null) => ({ ok: true as const, value: target ? resolveBuiltin('light') : undefined }))
    const before = Object.getOwnPropertyDescriptor(window, 'varia')
    Object.defineProperty(window, 'varia', { configurable: true, value: { previewTheme } })
    try {
      const light = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(item => item.querySelector('strong')?.textContent === 'Light')!
      await act(async () => { light.click() })
      expect(previewTheme).toHaveBeenLastCalledWith({ id: 'varia-light', type: 'light' })
      // The light theme the draft selects changes in the store (the main window's View menu): the preview follows it.
      await act(async () => { storeTheme({ lightTheme: 'custom-light' }) })
      expect(previewTheme).toHaveBeenLastCalledWith({ id: 'custom-light', type: 'light' })
      // The store catches up with the draft: nothing is left to preview.
      await act(async () => { storeTheme({ mode: 'light' }) })
      expect(previewTheme).toHaveBeenLastCalledWith(null)
      const calls = previewTheme.mock.calls.length
      await act(async () => { storeTheme({ darkTheme: 'varia-dark' }) })
      expect(previewTheme).toHaveBeenCalledTimes(calls)
    } finally {
      if (before) Object.defineProperty(window, 'varia', before); else delete (window as { varia?: unknown }).varia
    }
  })

  it('keeps the theme Create Custom Theme selected when Apply follows an unapplied Mode change', async () => {
    const dark: ThemeSummary = { id: 'varia-dark', name: 'Varia Dark', source: 'builtin', types: ['dark'], usable: true, errors: 0, warnings: 0 }
    const light: ThemeSummary = { id: 'varia-light', name: 'Varia Light', source: 'builtin', types: ['light'], usable: true, errors: 0, warnings: 0 }
    const { storeTheme } = await mountOptions('environment.general', { themes: [dark, light] })
    const setThemePreference = vi.fn(async (patch: Partial<ThemePreference>) => ({ ok: true as const, value: { preference: { ...defaultThemePreference, darkTheme: 'custom-theme', ...patch } } }))
    const before = Object.getOwnPropertyDescriptor(window, 'varia')
    Object.defineProperty(window, 'varia', { configurable: true, value: { setThemePreference } })
    try {
      const card = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(item => item.querySelector('strong')?.textContent === name)!
      await act(async () => { card('Light').click() })
      expect(card('Light').getAttribute('aria-checked')).toBe('true')
      // Create Custom Theme, run from here or the main window, selects its starter in the store.
      await act(async () => { storeTheme({ darkTheme: 'custom-theme' }) })
      expect(card('Light').getAttribute('aria-checked')).toBe('true')
      const apply = [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === 'Apply')!
      await act(async () => { apply.click() })
      // Only the Mode the user changed is saved: the old dark theme is not written back over the new one.
      expect(setThemePreference).toHaveBeenCalledExactlyOnceWith({ mode: 'light' })
    } finally {
      if (before) Object.defineProperty(window, 'varia', before); else delete (window as { varia?: unknown }).varia
    }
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

  const treeItem = (id: string) => host.querySelector<HTMLElement>(`[role="treeitem"][data-page="${id}"]`)!
  const footerButton = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === name)

  it('opens a newly selected page, and each search, at its top, before a refused Apply scrolls to its field', async () => {
    await mountOptions('environment.autoRecover')
    const page = host.querySelector<HTMLElement>('.options-page')!
    page.scrollTop = 400
    await act(async () => { treeItem('environment.network').click() })
    expect(page.scrollTop).toBe(0)
    page.scrollTop = 400
    await act(async () => { setInputValue(host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!, 'time-out') })
    expect(page.scrollTop).toBe(0)

    await act(async () => { treeItem('queryExecution.sqlServer.general').click() })
    const timeout = () => host.querySelector<HTMLInputElement>('input[data-setting="queryExecution.executionTimeout"]')!
    await act(async () => { setInputValue(timeout(), '') })
    await act(async () => { treeItem('queryExecution.sqlServer').click() })
    let atFocus: number | undefined
    page.scrollTop = 400
    host.addEventListener('focusin', event => { if (event.target === timeout()) atFocus = page.scrollTop })
    await act(async () => { setInputValue(host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!, '') })
    await act(async () => { footerButton('Apply')!.click() })
    expect(document.activeElement).toBe(timeout())
    expect(atFocus).toBe(0)
  })

  it('checks a number when its field loses the focus, in the hint\'s place on a form and beside the label in a grid', async () => {
    await mountOptions('environment.autoRecover')
    const keep = host.querySelector<HTMLInputElement>('input[data-setting="environment.autoRecover.keepDays"]')!
    await act(async () => { keep.focus(); setInputValue(keep, '9999') })
    // Not while typing: the first digits of a valid number may be out of range.
    expect(keep.getAttribute('aria-invalid')).toBeNull()
    expect(host.querySelector('.options-description')?.textContent).toContain('Allowed: 1 to 90 days.')
    await act(async () => { keep.blur() })
    expect(keep.getAttribute('aria-invalid')).toBe('true')
    const message = document.getElementById(keep.getAttribute('aria-errormessage')!)!
    expect(message.textContent).toBe('Enter a whole number from 1 to 90.')
    expect(message.parentElement).toBe(keep.parentElement)
    expect(message.parentElement!.querySelector('.options-hint')).toBeNull()
    await act(async () => { setInputValue(keep, '30') })
    expect(keep.getAttribute('aria-invalid')).toBeNull()
    expect(keep.parentElement!.querySelector('.options-hint')?.textContent).toBe('days')

    await act(async () => { treeItem('objectExplorer').click() })
    const top = host.querySelector<HTMLInputElement>('input[data-setting="objectExplorer.selectTopRows"]')!
    await act(async () => { top.focus(); setInputValue(top, ''); top.blur() })
    const beside = document.getElementById(top.getAttribute('aria-errormessage')!)!
    expect(beside.textContent).toBe('Enter a whole number from 1 to 2,147,483,647.')
    expect(beside.parentElement!.className).toBe('options-row-name')
  })

  it('names what the footer reset covers on SQL Formatting, whose rules are saved profiles', async () => {
    await mountOptions('textEditor.sqlFormatting')
    expect(footerButton('Reset Engine Settings')).toBeDefined()
    expect(footerButton('Reset Page')).toBeUndefined()
    await act(async () => { treeItem('environment').click() })
    expect(footerButton('Reset Page')).toBeDefined()
  })

  it('wraps the Remote Execution Host cards and gives its path the whole row', () => {
    const rules = stylesheetRules()
    const has = (selector: string, property: string, value: string) => rules.some(rule => rule.selector === selector && rule.declarations.some(item => item.property === property && item.value === value))
    expect(has('.ssis-rhost-mode-card', 'white-space', 'normal')).toBe(true)
    expect(has('.ssis-rhost-mode-card', 'min-width', '0')).toBe(true)
    expect(has('.ssis-rhost-mode-head', 'flex-wrap', 'wrap')).toBe(true)
    expect(has('.ssis-rhost-opts .options-form-row:has(.ssis-rhost-path-input)', 'flex-direction', 'column')).toBe(true)
    expect(has('.ssis-rhost-path-input', 'min-width', '0')).toBe(true)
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
