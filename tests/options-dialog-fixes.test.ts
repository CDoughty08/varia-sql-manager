// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandService } from '../src/renderer/src/core/commands'
import { windowCloseContribution } from '../src/renderer/src/contributions/shell'
import { windowContribution } from '../src/renderer/src/contributions/window'
import { modalOpen } from '../src/renderer/src/core/modal'
import { createFakeShortcutsService } from '../src/renderer/src/core/ShortcutsService.fake'
import { ShortcutsProvider } from '../src/renderer/src/core/ShortcutsContext'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { GestureRef, SettingRef } from '../src/renderer/src/help/References'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { editorFontFamily } from '../src/renderer/src/fonts'
import OptionsDialog from '../src/renderer/src/settings/OptionsDialog'
import * as optionsFormMod from '../src/renderer/src/settings/options-form'
import SqlFormattingStudio from '../src/renderer/src/settings/SqlFormattingStudio'
import { SsisRemoteHostSection } from '../src/renderer/src/settings/SsisRemoteHostSection'
import { searchPages } from '../src/renderer/src/settings/search'
import { SettingsService } from '../src/renderer/src/settings/SettingsService'
import { defaultSettings, settingDef, type SettingsValues } from '../src/shared/settings/catalog'
import { SettingsConflictError, type SettingsPatch } from '../src/shared/settings/schema'
import { defaultThemePreference } from '../src/shared/theme/format'
import type { ResolvedTheme, ThemePreference, ThemeSummary } from '../src/shared/theme/types'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import { stylesheetRules } from './fixtures/css-rules'
import { deferred } from './fixtures/documents'
import { workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('OptionsDialog & PropertyGrid fixes (H25, M18, M24, P13b)', () => {
  it('keeps the Options actions and discard prompt reachable in a short or narrow window', () => {
    const rules = stylesheetRules()
    const declarations = (selector: string) => rules.filter(rule => rule.selector === selector).flatMap(rule => rule.declarations)
    const footer = declarations('.options-dialog > .dialog-footer')
    expect(footer).toContainEqual({ property: 'flex-wrap', value: 'wrap' })
    expect(footer).toContainEqual({ property: 'overflow', value: 'auto' })
    expect(declarations('.options-dialog > .dialog-footer > .options-staged')).toContainEqual({ property: 'white-space', value: 'normal' })
    expect(declarations('.options-dialog > .options-body')).toContainEqual({ property: 'overflow', value: 'auto' })
  })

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

  async function mountOptions(page: string, options: { shortcuts?: ReturnType<typeof createFakeShortcutsService>; commands?: CommandService; themes?: ThemeSummary[]; platform?: 'win32' | 'darwin' | 'linux'; activeTheme?: ResolvedTheme; initialValues?: Partial<SettingsValues>; updateSettings?: (patch: SettingsPatch, expected?: SettingsPatch) => Promise<{ ok: true; value: { revision: number; values: SettingsValues } } | { ok: false; error: string; code?: string; conflicts?: readonly string[] }> } = {}) {
    let values = { ...defaultSettings, ...options.initialValues }
    let revision = 1
    const updateSettings = vi.fn(async (patch: SettingsPatch, expected?: SettingsPatch) => {
      if (options.updateSettings) return options.updateSettings(patch, expected)
      values = { ...values, ...patch } as SettingsValues
      return { ok: true as const, value: { revision: ++revision, values } }
    })
    const settings = new SettingsService({
      getSettings: async () => ({ ok: true, value: { revision, values } }),
      updateSettings,
      onSettingsChanged: () => () => {}
    } as never)
    await settings.load()
    settings.openDialog(page)
    let themeState = {
      revision: 0, modeChoiceId: 0,
      preference: { ...defaultThemePreference, mode: 'dark' } as ThemePreference,
      active: options.activeTheme ?? resolveBuiltin('dark'),
      fallback: false, themes: options.themes ?? [], problems: [], problemsOmitted: 0, noticeId: 0
    }
    const themeListeners = new Set<() => void>()
    const theme = { subscribe: (listener: () => void) => { themeListeners.add(listener); return () => { themeListeners.delete(listener) } }, getSnapshot: () => themeState, preview: vi.fn(), endPreview: vi.fn(), receive: vi.fn() }
    /** The stored preference changing behind the dialog, as the main process's theme state does. */
    const storeTheme = (patch: Partial<ThemePreference>, modeChoiceId = themeState.modeChoiceId) => {
      themeState = { ...themeState, modeChoiceId, revision: themeState.revision + 1, preference: { ...themeState.preference, ...patch } }
      for (const listener of [...themeListeners]) listener()
    }
    const shortcuts = options.shortcuts ?? createFakeShortcutsService()
    const workbench = {
      settings,
      platform: options.platform ?? 'win32',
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
    return { settings, updateSettings, shortcuts, storeTheme, theme }
  }

  it('opens guide links on the named setting and the matching Mouse row', async () => {
    const fixture = workbenchFixture()
    const render = (children: ReturnType<typeof createElement>) => act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: fixture as unknown as Workbench, children }))
    })
    try {
      const key = 'textEditor.statusBar.location'
      await render(createElement(SettingRef, { id: key, ownLine: true }))
      await act(async () => { host.querySelector('button')!.click() })
      expect(fixture.settings.dialog.getSnapshot()).toEqual({ open: true, page: settingDef(key).page, setting: key })
      await render(createElement(SettingRef, { id: 'environment.network.proxy' }))
      await act(async () => { host.querySelector('button')!.click() })
      expect(fixture.settings.dialog.getSnapshot()).toMatchObject({ page: 'environment.network', setting: 'environment.network.proxy' })
      await render(createElement(GestureRef, { id: 'grid.addToSelection' }))
      await act(async () => { host.querySelector('button')!.click() })
      expect(fixture.settings.dialog.getSnapshot()).toEqual({ open: true, page: 'environment.shortcuts', gesture: 'grid.addToSelection' })
    } finally { fixture.dispose() }
  })

  it.each([true, false])('scrolls to and marks the requested setting with the status bar enabled=%s, then reveals a gesture', async enabled => {
    const { settings } = await mountOptions('environment.general', { initialValues: { 'textEditor.statusBar.queryWindow': enabled } })
    const scrolled: string[] = []
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function () {
      if (this.isConnected) scrolled.push(this.closest('tr[data-gesture]')?.getAttribute('data-gesture') ?? this.id)
    }
    try {
      const key = 'textEditor.statusBar.location'
      await act(async () => { settings.openDialog(undefined, key) })
      const target = host.querySelector<HTMLElement>(`[data-setting="${key}"]`)!
      expect(target).toBeTruthy()
      expect(target.id).toBe('setting-textEditor-statusBar-location')
      expect(scrolled).toContain(target.id)
      expect(target.closest('[data-focused="true"]')).not.toBeNull()
      if (enabled) expect(document.activeElement).toBe(target)
      await act(async () => { settings.openDialog(undefined, undefined, 'grid.addToSelection') })
      const gesture = host.querySelector('tr[data-gesture="grid.addToSelection"] select')
      expect(gesture).toBeTruthy()
      expect(document.activeElement).toBe(gesture)
      expect(scrolled).toContain('grid.addToSelection')
    } finally { Element.prototype.scrollIntoView = original }
  })

  it('focuses the selected emphasis card and the controls that reveal hidden query hints', async () => {
    const { settings } = await mountOptions('environment.general', { initialValues: {
      'textEditor.queryHints.appearance.hideEditing': false, 'textEditor.queryHints.appearance.align': 'off',
      'textEditor.queryHints.describedSchema': false
    } })
    await act(async () => { settings.openDialog(undefined, 'textEditor.editorTab.activeTabEmphasis') })
    expect(document.activeElement?.matches('.tab-style-gallery [role="radio"][aria-checked="true"]')).toBe(true)
    for (const [key, prerequisite] of [
      ['textEditor.queryHints.typingPause', 'appearance-hideEditing'],
      ['textEditor.queryHints.appearance.maxGap', 'appearance-align'],
      ['textEditor.queryHints.describeSchema.inline', 'describedSchema']
    ] as const) {
      await act(async () => { settings.openDialog(undefined, key) })
      expect(document.activeElement?.closest('#setting-textEditor-queryHints-' + prerequisite)).toBeTruthy()
    }
  })

  function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  it('saves and closes when Enter is pressed in a field, on every page (H25)', async () => {
    const { settings, updateSettings } = await mountOptions('objectExplorer.commands')
    const input = host.querySelector<HTMLInputElement>('input[data-setting="objectExplorer.selectTopRows"]')!
    expect(input).not.toBeNull()
    await act(async () => {
      input.focus()
      setInputValue(input, '500')
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(updateSettings).toHaveBeenCalledWith({ 'objectExplorer.selectTopRows': 500 })
    expect(settings.dialog.getSnapshot().open).toBe(false)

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
    const schemeSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Mapping Scheme"]')!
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

  it('never marks a clean theme draft as modified while the main window changes the mode', async () => {
    const { storeTheme } = await mountOptions('environment.general')
    const changes: MutationRecord[] = []
    const observer = new MutationObserver(records => changes.push(...records))
    observer.observe(treeItem('environment.general'), { attributes: true, attributeFilter: ['data-modified'] })
    try {
      await act(async () => { storeTheme({ mode: 'light' }) })
      expect(host.querySelector('.options-theme-card[aria-checked="true"] strong')?.textContent).toBe('Light')
      expect(footerButton('Apply')!.disabled).toBe(true)
      expect([...changes, ...observer.takeRecords()].length).toBe(0)
    } finally { observer.disconnect() }
  })

  it('clears the discard question and restores focus once a theme change elsewhere matches the draft', async () => {
    const { storeTheme } = await mountOptions('environment.general')
    const card = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('.options-theme-card')].find(item => item.querySelector('strong')?.textContent === name)!
    await act(async () => { card('Light').click() })
    await act(async () => { footerButton('Cancel')!.focus(); footerButton('Cancel')!.click() })
    expect(host.querySelector('.dialog-footer-message')?.textContent).toContain('1 unsaved change')
    await act(async () => { storeTheme({ mode: 'light' }) })
    expect(host.querySelector('.dialog-footer-message')).toBeNull()
    expect(document.activeElement).toBe(footerButton('Cancel'))
    await act(async () => { card('Dark').click() })
    expect(footerButton('Apply')!.disabled).toBe(false)
    expect(host.querySelector('.dialog-footer-message')).toBeNull()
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

  it('retires an in-flight preview on a repeated menu choice and lets the next edit survive theme refreshes', async () => {
    const { storeTheme, theme } = await mountOptions('environment.general')
    const card = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('.options-theme-card')].find(item => item.querySelector('strong')?.textContent === name)!
    const late = deferred<{ ok: true; value: ResolvedTheme }>()
    const previewTheme = vi.fn(async (target: { id: string } | null) => target ? late.promise : { ok: true, value: null })
    const before = Object.getOwnPropertyDescriptor(window, 'varia')
    Object.defineProperty(window, 'varia', { configurable: true, value: { previewTheme } })
    try {
      await act(async () => { card('Light').click() })
      expect(previewTheme).toHaveBeenLastCalledWith({ id: 'varia-light', type: 'light' })
      await act(async () => { storeTheme({ mode: 'dark' }, 1) })
      expect(card('Dark').getAttribute('aria-checked')).toBe('true')
      expect(footerButton('Apply')!.disabled).toBe(true)
      expect(previewTheme).toHaveBeenLastCalledWith(null)
      await act(async () => { late.resolve({ ok: true, value: resolveBuiltin('light') }) })
      expect(theme.preview).not.toHaveBeenCalled()

      await act(async () => { card('Light').click() })
      await act(async () => { storeTheme({}) })
      expect(card('Light').getAttribute('aria-checked')).toBe('true')
      expect(footerButton('Apply')!.disabled).toBe(false)
      await act(async () => { storeTheme({ mode: 'system' }, 2) })
      expect(card('Follow System').getAttribute('aria-checked')).toBe('true')
      expect(footerButton('Apply')!.disabled).toBe(true)
    } finally {
      if (before) Object.defineProperty(window, 'varia', before); else delete (window as { varia?: unknown }).varia
    }
  })

  it.each([
    { action: 'Apply', palettes: true, mode: 'dark' },
    { action: 'Apply', palettes: false, mode: 'dark' },
    { action: 'OK', palettes: true, mode: 'system' }
  ] as const)('honors a later $mode choice during $action while saving settings (pending palettes $palettes)', async ({ action, palettes, mode }) => {
    const resume = deferred<void>()
    const summary = (id: string, type: 'dark' | 'light'): ThemeSummary => ({ id, name: id, source: 'user', types: [type], usable: true, errors: 0, warnings: 0 })
    const { settings, theme, updateSettings, storeTheme } = await mountOptions('environment.general', {
      themes: [summary('varia-dark', 'dark'), summary('varia-light', 'light'), summary('night', 'dark'), summary('day', 'light')],
      updateSettings: async patch => {
        await resume.promise
        return { ok: true, value: { revision: 2, values: { ...defaultSettings, ...patch } as SettingsValues } }
      }
    })
    const setThemePreference = vi.fn(async (patch: Partial<ThemePreference>) => {
      storeTheme(patch)
      return { ok: true, value: theme.getSnapshot() }
    })
    const before = Object.getOwnPropertyDescriptor(window, 'varia')
    Object.defineProperty(window, 'varia', { configurable: true, value: { setThemePreference } })
    try {
      const palette = () => host.querySelector<HTMLSelectElement>('#options-color-theme')!
      if (palettes) await choose(palette(), 'night')
      const light = [...host.querySelectorAll<HTMLButtonElement>('.options-theme-card')].find(card => card.querySelector('strong')?.textContent === 'Light')!
      await act(async () => { light.click() })
      if (palettes) await choose(palette(), 'day')
      await act(async () => { setInputValue(host.querySelector<HTMLInputElement>('input[data-setting="environment.recentFiles.count"]')!, '12') })
      await act(async () => { footerButton(action)!.click() })
      expect(updateSettings).toHaveBeenCalledWith({ 'environment.recentFiles.count': 12 })
      expect(setThemePreference).not.toHaveBeenCalled()
      await act(async () => { storeTheme({ mode }, 1) })
      await act(async () => { resume.resolve() })
      if (palettes) expect(setThemePreference).toHaveBeenCalledExactlyOnceWith({ darkTheme: 'night', lightTheme: 'day' })
      else expect(setThemePreference).not.toHaveBeenCalled()
      expect(theme.getSnapshot().preference.mode).toBe(mode)
      expect(settings.getStoredSnapshot()['environment.recentFiles.count']).toBe(12)
      expect(settings.dialog.getSnapshot().open).toBe(action === 'Apply')
      if (action === 'Apply') expect(footerButton('Apply')!.disabled).toBe(true)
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
      expect(setThemePreference).toHaveBeenCalledExactlyOnceWith({ mode: 'light', expectedModeChoiceId: 0 })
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
    const modifiedBtn = host.querySelector<HTMLButtonElement>('.options-modified-pill')!
    await act(async () => { modifiedBtn.click() })
    const revertBtn = host.querySelector<HTMLButtonElement>('button[aria-label^="Revert "]')!
    expect(revertBtn).not.toBeNull()
    expect(revertBtn.getAttribute('tabindex')).toBeNull()
    expect(revertBtn.tabIndex).toBe(0)
  })

  const treeItem = (id: string) => host.querySelector<HTMLElement>(`[role="treeitem"][data-page="${id}"]`)!
  const footerButton = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === name)

  it('asks about an Options draft before Reload Window and captures the session only after Discard Changes', async () => {
    const { settings, updateSettings } = await mountOptions('queryExecution.sqlServer.general')
    const input = host.querySelector<HTMLInputElement>('input[data-setting="queryExecution.executionTimeout"]')!
    await act(async () => { setInputValue(input, '45') })
    const value = workbenchFixture()
    const commands = new CommandService({ state: () => value.context.getState(), modalOpen: () => false })
    const capture = vi.fn(() => undefined)
    const registration = windowContribution({ ...value, settings, commands }, value.api, capture)
    const reload = () => commands.execute('developer.reloadWindow', undefined, 'palette')
    try {
      let first!: Promise<boolean>, second!: Promise<boolean>
      await act(async () => { first = reload(); second = reload() })
      expect(capture).not.toHaveBeenCalled()
      expect(value.api.runRole).not.toHaveBeenCalled()
      expect(host.textContent).toContain('You have 1 unsaved change')
      await act(async () => { footerButton('Keep Editing')!.click() })
      await Promise.all([first, second])
      expect(value.api.runRole).not.toHaveBeenCalled()
      expect(input.value).toBe('45')
      expect(settings.pendingOptions).toBe(true)

      await act(async () => { first = reload() })
      await act(async () => { footerButton('Discard Changes')!.click() })
      await first
      expect(settings.dialog.getSnapshot().open).toBe(false)
      expect(updateSettings).not.toHaveBeenCalled()
      expect(capture).toHaveBeenCalledOnce()
      expect(value.api.runRole).toHaveBeenCalledExactlyOnceWith('reload')
    } finally {
      registration.dispose()
      commands.dispose()
      value.dispose()
    }
  })

  it('asks before closing the main window with an Options draft and resumes shutdown only after Discard Changes', async () => {
    const { settings, updateSettings } = await mountOptions('queryExecution.sqlServer.general')
    const input = host.querySelector<HTMLInputElement>('input[data-setting="queryExecution.executionTimeout"]')!
    await act(async () => { setInputValue(input, '15') })
    const value = workbenchFixture()
    const commands = new CommandService({ state: () => value.context.getState(), modalOpen: () => true })
    const closeRegistration = windowCloseContribution({ ...value, settings, commands }, () => null)
    const close = () => commands.execute('window.close', undefined, 'menu')
    try {
      let first!: Promise<boolean>, repeated!: Promise<boolean>
      await act(async () => { first = close(); repeated = close() })
      expect(value.api.closeWindow).not.toHaveBeenCalled()
      expect(footerButton('Keep Editing')).toBeDefined()
      await act(async () => { footerButton('Keep Editing')!.click() })
      await Promise.all([first, repeated])
      expect(value.api.closeWindowCancelled).toHaveBeenCalledTimes(1)
      expect(settings.dialog.getSnapshot().open).toBe(true)
      expect(input.value).toBe('15')
      expect(value.api.closeWindow).not.toHaveBeenCalled()

      // A normal Options close may already have put the same question on screen.
      await act(async () => { footerButton('Cancel')!.click() })
      let second!: Promise<boolean>
      await act(async () => { second = close() })
      expect(value.api.closeWindow).not.toHaveBeenCalled()
      await act(async () => { footerButton('Discard Changes')!.click() })
      await second
      expect(settings.dialog.getSnapshot().open).toBe(false)
      expect(updateSettings).not.toHaveBeenCalled()
      expect(value.api.closeWindow).toHaveBeenCalledTimes(1)
    } finally {
      closeRegistration.dispose()
      commands.dispose()
      value.dispose()
    }
  })

  it('cancels a pending main-window close on further edits, a save in progress or a dialog unmount', async () => {
    const saved = deferred<void>()
    const { settings } = await mountOptions('queryExecution.sqlServer.general', {
      updateSettings: async () => { await saved.promise; return { ok: false, error: 'Disk full.' } }
    })
    expect(settings.pendingOptions).toBe(false)
    const input = host.querySelector<HTMLInputElement>('input[data-setting="queryExecution.executionTimeout"]')!
    await act(async () => { setInputValue(input, '15') })
    let decision!: boolean | Promise<boolean>
    await act(async () => { decision = settings.confirmOptionsClose() })
    expect(footerButton('Keep Editing')).toBeDefined()
    await act(async () => { setInputValue(input, '25') })
    expect(await decision).toBe(false)
    expect(footerButton('Keep Editing')).toBeUndefined()
    expect(input.value).toBe('25')
    await act(async () => { footerButton('Apply')!.click() })
    expect(await settings.confirmOptionsClose()).toBe(false)
    await act(async () => { saved.resolve() })
    expect(host.textContent).toContain('Disk full.')
    await act(async () => { decision = settings.confirmOptionsClose() })
    expect(footerButton('Keep Editing')).toBeDefined()
    await act(async () => { root.render(null) })
    expect(await decision).toBe(false)
    expect(settings.pendingOptions).toBe(false)
  })

  it('keeps Options open on a malformed environment rule until the field is corrected', async () => {
    const { settings, updateSettings } = await mountOptions('queryExecution.safety')
    const key = 'queryExecution.safety.customEnvironmentRules'
    const input = host.querySelector<HTMLInputElement>(`input[data-setting="${key}"]`)!
    await act(async () => setInputValue(input, 'Production=productionLike; Staging'))
    await act(async () => footerButton('OK')!.click())
    expect(settings.dialog.getSnapshot().open).toBe(true)
    expect(updateSettings).not.toHaveBeenCalled()
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(input.getAttribute('aria-errormessage')!)?.textContent).toContain('Staging')
    const fixed = 'Production=productionLike; Staging=destructiveOnly'
    await act(async () => setInputValue(input, fixed))
    expect(input.hasAttribute('aria-invalid')).toBe(false)
    await act(async () => footerButton('OK')!.click())
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ [key]: fixed })
    expect(settings.dialog.getSnapshot().open).toBe(false)
  })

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

  it('checks a number when its field loses the focus, in the hint\'s place, and a text beside its label', async () => {
    await mountOptions('environment.autoRecover')
    const keep = host.querySelector<HTMLInputElement>('input[data-setting="environment.autoRecover.keepDays"]')!
    await act(async () => { keep.focus(); setInputValue(keep, '9999') })
    // Not while typing: the first digits of a valid number may be out of range.
    expect(keep.getAttribute('aria-invalid')).toBeNull()
    expect(host.querySelector('.options-description')?.textContent).toContain('Allowed: 1 to 90 days.')
    await act(async () => { keep.blur() })
    expect(keep.getAttribute('aria-invalid')).toBe('true')
    const message = document.getElementById(keep.getAttribute('aria-errormessage')!)!
    // The bounds alone fit beside the widest number in a small window; the panel has the sentence.
    expect(message.textContent).toBe('Use 1 to 90.')
    expect(message.title).toBe('Enter a whole number from 1 to 90.')
    expect(host.querySelector('.options-description .options-field-error')?.textContent).toBe(message.title)
    expect(message.parentElement).toBe(keep.parentElement)
    expect(message.parentElement!.querySelector('.options-hint')).toBeNull()
    await act(async () => { setInputValue(keep, '30') })
    expect(keep.getAttribute('aria-invalid')).toBeNull()
    expect(keep.parentElement!.querySelector('.options-hint')?.textContent).toBe('days')

    await act(async () => { treeItem('environment.network').click() })
    const mode = host.querySelector<HTMLSelectElement>('select[data-setting="environment.network.proxy"]')
    if (mode) await act(async () => { mode.value = 'manual'; mode.dispatchEvent(new Event('change', { bubbles: true })) })
    const proxy = host.querySelector<HTMLInputElement>('input[data-setting="environment.network.proxyServer"]')!
    await act(async () => { proxy.focus(); setInputValue(proxy, 'http://u@x'); proxy.blur() })
    const beside = document.getElementById(proxy.getAttribute('aria-errormessage')!)!
    expect(beside.parentElement!.className).toBe('options-row-title')

    // The tab style page draws this field itself; it is checked like the rows, with one wording for the field and the panel.
    await act(async () => { treeItem('textEditor').click() })
    await act(async () => { treeItem('textEditor.editorTabAndStatusBar').click() })
    await act(async () => { [...host.querySelectorAll<HTMLElement>('.options-page [role="radio"]')].find(item => item.textContent === 'Custom')!.click() })
    const color = host.querySelector<HTMLInputElement>('input[data-setting="textEditor.editorTab.indicatorCustomColor"]')!
    const panelProblem = () => host.querySelector('.options-description .options-field-error')?.textContent
    await act(async () => { color.focus(); setInputValue(color, 'abc') })
    expect(panelProblem()).toBeUndefined()
    await act(async () => { color.blur() })
    expect(color.getAttribute('aria-invalid')).toBe('true')
    expect(panelProblem()).toBe('Must be a #rrggbb hex color such as #5da9e9.')
    expect(document.getElementById(color.getAttribute('aria-errormessage')!)?.textContent).toBe(panelProblem())
    await act(async () => { setInputValue(color, '#aabbcc') })
    expect([color.getAttribute('aria-invalid'), panelProblem()]).toEqual([null, undefined])

    // So are the Query Hints colors, whose problem takes the contrast's place instead of a line of its own.
    await act(async () => { treeItem('textEditor.queryHints').click() })
    await act(async () => { treeItem('textEditor.queryHints.appearance').click() })
    const card = host.querySelector<HTMLElement>('[role="group"][aria-label="Dark preview"]')!
    const hint = card.querySelector<HTMLInputElement>('input[type="text"]')!, parts = card.childElementCount
    await act(async () => { hint.focus(); setInputValue(hint, '#12') })
    expect(panelProblem()).toBeUndefined()
    await act(async () => { hint.blur() })
    expect(panelProblem()).toBe('Must be empty or a six-digit hex color such as #336699.')
    const reason = document.getElementById(hint.getAttribute('aria-errormessage')!)!
    expect([reason.textContent, reason.title]).toEqual([panelProblem(), panelProblem()])
    expect(reason.closest('.options-hint-theme-head')).not.toBeNull()
    expect([card.childElementCount, card.querySelector('.options-hint-contrast')]).toEqual([parts, null])
    await act(async () => { setInputValue(hint, '#aabbcc') })
    expect([hint.getAttribute('aria-invalid'), panelProblem(), !!card.querySelector('.options-hint-contrast')]).toEqual([null, undefined, true])
  })

  it('marks both Query Hints pages that share alignment but counts the edited row just once', async () => {
    await mountOptions('textEditor.queryHints.general')
    const key = 'textEditor.queryHints.appearance.maxGap'
    const gap = host.querySelector<HTMLInputElement>(`input[data-setting="${key}"]`)!
    await act(async () => { setInputValue(gap, '23') })
    for (const page of ['general', 'appearance']) expect(treeItem('textEditor.queryHints.' + page).hasAttribute('data-modified'), page).toBe(true)
    const modified = host.querySelector<HTMLButtonElement>('.options-modified-pill')!
    expect(modified.textContent?.match(/\d+/g)).toEqual(['1'])
    await act(async () => { modified.click() })
    expect(host.querySelectorAll(`input[data-setting="${key}"]`)).toHaveLength(1)
    expect(host.querySelector('[data-page="textEditor.queryHints.general"]')).toBeNull()
  })

  it('keeps the mark of a wrong value when another page is reset or its hints change, until the value itself is reset', async () => {
    await mountOptions('environment.autoRecover')
    const keep = () => host.querySelector<HTMLInputElement>('input[data-setting="environment.autoRecover.keepDays"]')!
    await act(async () => { keep().focus(); setInputValue(keep(), '9999'); keep().blur() })
    await act(async () => { treeItem('environment.network').click() })
    await act(async () => { footerButton('Reset Page')!.click() })
    await act(async () => { treeItem('textEditor').click() })
    await act(async () => { treeItem('textEditor.queryHints').click() })
    await act(async () => { treeItem('textEditor.queryHints.inline').click() })
    await act(async () => { footerButton('Reset Hint')!.click() })
    await act(async () => { treeItem('environment.autoRecover').click() })
    expect([keep().value, keep().getAttribute('aria-invalid')]).toEqual(['9999', 'true'])
    await act(async () => { footerButton('Reset Page')!.click() })
    expect([keep().value, keep().getAttribute('aria-invalid')]).toEqual(['7', null])
    // The old mark does not come back while a new value is typed.
    await act(async () => { setInputValue(keep(), '9999') })
    expect(keep().getAttribute('aria-invalid')).toBeNull()
  })

  it('keeps Indent Size for spaces and explains why Keep tabs disables it (UI-657)', async () => {
    await mountOptions('textEditor.transactSql.tabs', { initialValues: { 'textEditor.sql.tabSize': 8, 'textEditor.sql.indentSize': 3 } })
    const indent = () => host.querySelector<HTMLInputElement>('[data-setting="textEditor.sql.indentSize"]')!
    const choose = (label: string) => act(async () => {
      Array.from(host.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(button => button.textContent === label)!.click()
    })
    expect(indent().disabled).toBe(true)
    expect(indent().getAttribute('aria-description')).toContain('Keep tabs')
    expect(indent().getAttribute('aria-description')).toContain('Tab Size')
    await choose('Insert spaces')
    expect(indent().disabled).toBe(false)
    expect(indent().value).toBe('3')
    await act(async () => { setInputValue(indent(), '5') })
    await choose('Keep tabs')
    expect(indent().disabled).toBe(true)
    await choose('Insert spaces')
    expect(indent().value).toBe('5')
  })

  it('draws the Object Explorer pages like the other forms: bare switches, and limits with their unit', async () => {
    await mountOptions('objectExplorer.commands')
    const memory = host.querySelector<HTMLInputElement>('input[data-setting="objectExplorer.search.memoryLimitMiB"]')!
    expect(memory.parentElement!.querySelector('.options-hint')?.textContent).toBe('MiB')
    expect(memory.classList).toContain('options-number')
    expect(host.querySelectorAll('.options-page [role="switch"]').length).toBeGreaterThan(3)
    expect(host.querySelectorAll('.switch-state')).toHaveLength(0)
  })

  it('keeps a tree title in one piece while a search highlights part of it, and the page as wide with a scrollbar as without', async () => {
    await mountOptions('environment.general')
    await act(async () => { setInputValue(host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!, 'color') })
    const row = treeItem('environment.fontsAndColors')
    expect(row.querySelector('mark')?.textContent).toBe('Color')
    // The row is a flex box with a gap: its icon and its title are its only items.
    expect([...row.childNodes].map(node => node.textContent)).toEqual(['', 'Fonts and Colors'])
    expect(stylesheetRules().some(rule => rule.selector === '.options-page' && rule.declarations.some(item => item.property === 'scrollbar-gutter' && item.value === 'stable'))).toBe(true)
  })

  it('describes the SQL formatting rule under the pointer in the bottom panel, and the page again once the pointer leaves', async () => {
    await mountOptions('textEditor.sqlFormatting')
    const panel = () => host.querySelector('.options-description')!.textContent
    expect(panel()).toMatch(/^SQL Formatting/)
    const rule = host.querySelector('[data-rule="maxLineWidth"]')!
    await act(async () => { rule.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })) })
    expect(panel()).toMatch(/^Max Line WidthLayout rule\. Allowed: 40 to 240 cols\./)
    await act(async () => { rule.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: host })) })
    expect(panel()).toMatch(/^SQL Formatting/)
    const policy = host.querySelector('[data-setting="textEditor.sqlFormatting.parseFailurePolicy"]')!.closest('.options-form-row')!
    await act(async () => { policy.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })) })
    expect(panel()).toMatch(/^Parse Failure Policy/)
    await act(async () => { policy.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: host })) })

    // The rule with the focus stays described once the pointer leaves it; a setting under the pointer comes first.
    await act(async () => { rule.querySelector('input')!.focus() })
    await act(async () => { rule.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })) })
    await act(async () => { rule.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: host })) })
    expect(panel()).toMatch(/^Max Line Width/)
    await act(async () => { policy.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })) })
    expect(panel()).toMatch(/^Parse Failure Policy/)
    await act(async () => { policy.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: host })) })
    expect(panel()).toMatch(/^Max Line Width/)
    await act(async () => { rule.querySelector('input')!.blur() })
    expect(panel()).toMatch(/^SQL Formatting/)
  })

  it('lets the formatting rules and their preview grow with the window', () => {
    const value = (selector: string, property: string) => stylesheetRules().filter(rule => rule.selector === selector).flatMap(rule => rule.declarations.filter(item => item.property === property).map(item => item.value))
    expect(value('.sql-fmt-workspace', '--sql-fmt-pane')[0]).toContain('100vh')
    expect(value('.sql-fmt-rules-pane', 'max-height')).toEqual(['var(--sql-fmt-pane)'])
    expect(value('.sql-fmt-workspace', 'grid-template-rows')[0]).toContain('var(--sql-fmt-pane)')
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

  it('follows a menu choice with keyboard focus only when a theme mode card has focus', async () => {
    const { storeTheme } = await mountOptions('environment.general')
    const [dark, light, system] = host.querySelectorAll<HTMLButtonElement>('.options-theme-card')
    const focusDark = vi.spyOn(dark, 'focus')
    const focusWindow = vi.spyOn(window, 'focus').mockImplementation(() => {})
    await act(async () => { light.focus(); light.click() })
    expect(document.activeElement).toBe(light)
    await act(async () => { storeTheme({ mode: 'dark' }, 1) })
    expect(document.activeElement).toBe(dark)
    expect(dark.tabIndex).toBe(0)
    expect(dark.getAttribute('aria-checked')).toBe('true')
    expect(focusDark).toHaveBeenCalledExactlyOnceWith({ preventScroll: true })

    const count = host.querySelector<HTMLInputElement>('input[data-setting="environment.recentFiles.count"]')!
    await act(async () => { count.focus() })
    await act(async () => { storeTheme({ mode: 'system' }, 2) })
    expect(system.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(count)
    expect(focusWindow).not.toHaveBeenCalled()
  })

  it('moves through the color theme cards with the arrow keys, from one tab stop', async () => {
    await mountOptions('environment.general')
    const cards = () => [...host.querySelectorAll<HTMLButtonElement>(`[role="radiogroup"][aria-label="Color Theme Mode"] [role="radio"]`)]
    const key = (key: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
    const at = () => [cards().findIndex(card => card.getAttribute('aria-checked') === 'true'), cards().findIndex(card => card.tabIndex === 0), cards().indexOf(document.activeElement as HTMLButtonElement)]
    expect(cards().filter(card => card.tabIndex === 0)).toHaveLength(1)
    await act(async () => { cards()[0].focus() })
    await key('ArrowRight')
    expect(at()).toEqual([1, 1, 1])
    await key('ArrowUp')
    await key('ArrowUp')
    const last = cards().length - 1
    expect(at()).toEqual([last, last, last])
    await key('Home')
    expect(at()).toEqual([0, 0, 0])
    expect(cards().filter(card => card.tabIndex === 0)).toHaveLength(1)
  })

  it('moves past the tab style cards without choosing one, so customized values stay until Enter, Space or a click', async () => {
    await mountOptions('textEditor.editorTabAndStatusBar')
    const cards = () => [...host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Active Tab Emphasis Style"] [role="radio"]')]
    const wash = () => host.querySelector<HTMLInputElement>('input[data-setting="textEditor.editorTab.activeWashOpacity"]')!
    const key = (key: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
    const chosen = () => cards().findIndex(card => card.getAttribute('aria-checked') === 'true')
    const stops = () => cards().flatMap((card, index) => card.tabIndex === 0 ? [index] : [])
    const first = chosen(), next = (first + 1) % cards().length
    await act(async () => { setInputValue(wash(), '16') })
    await act(async () => { cards()[first].focus() })
    await key('ArrowDown')
    expect([document.activeElement, chosen(), stops(), wash().value]).toEqual([cards()[next], first, [next], '16'])
    await key('ArrowUp')
    await key('End')
    expect([document.activeElement, chosen(), wash().value]).toEqual([cards().at(-1), first, '16'])
    // Leaving the group returns the tab stop to the chosen card.
    await act(async () => { wash().focus() })
    expect(stops()).toEqual([first])
    await act(async () => { cards()[first].focus() })
    await key('ArrowDown')
    await act(async () => { cards()[next].click() })
    expect([chosen(), stops()]).toEqual([next, [next]])
  })

  it('gives the focus to what is next when an action of the Remote Execution Host takes its button away or disables it', async () => {
    const client = (letter: string) => ({ label: letter, thumbprintSha256: letter.repeat(64), expiresAtUtc: '2027-01-01T00:00:00Z' })
    let pairedClients = [client('a'), client('b')]
    const policy = { bindAddress: '127.0.0.1', port: 47921, mode: 'userSession', allowLanBind: false, allowRemoteWinForms: false, allowExecuteProcess: false, maxConcurrentRuns: 2, maxRunDurationSeconds: 1800, allowedRoots: ['C:/X', 'C:/Y'] }
    const status = () => ({ ok: true, value: { supported: true, enabled: false, installed: true, running: false, pairingArmed: false, policy, pairedClients, revokedCount: 0 } })
    const save = deferred<ReturnType<typeof status>>()
    vi.stubGlobal('varia', { ssisStudio: {
      getLocalRemoteHostStatus: async () => status(),
      updateLocalRemoteHostPolicy: () => save.promise,
      armLocalRemoteHostPairing: async () => ({ ok: true, value: { pairingUri: 'varia-pair://x', expiresAtUtc: '2027-01-01T00:00:00Z' } }),
      revokeLocalRemoteHostClient: async (thumbprint: string) => { pairedClients = pairedClients.filter(item => item.thumbprintSha256 !== thumbprint); return status() }
    } })
    try {
      await act(async () => { root.render(createElement(SsisRemoteHostSection, { platform: 'win32' })) })
      const input = () => host.querySelector<HTMLInputElement>('#ssis-rhost-root-input')!
      const named = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent) === name)!
      // Chromium drops the focus from a control that is disabled, and the dialog takes it; happy-dom keeps it there.
      host.tabIndex = -1
      const settle = () => { if (document.activeElement!.matches(':disabled')) host.focus() }
      const press = async (button: HTMLElement) => { await act(async () => { button.focus() }); await act(async () => { button.click(); await Promise.resolve(); settle() }); return document.activeElement }
      await act(async () => { setInputValue(input(), 'C:/Z') })
      expect(await press(named('Add Folder'))).toBe(input())
      expect(await press(named('Remove Allowed Folder C:/X'))).toBe(named('Remove Allowed Folder C:/Y'))
      expect(await press(named('Remove Allowed Folder C:/Z'))).toBe(named('Remove Allowed Folder C:/Y'))
      expect(await press(named('Remove Allowed Folder C:/Y'))).toBe(input())

      expect(await press(named('Save Policy'))).toBe(host)
      await act(async () => { save.resolve(status()) })
      expect(document.activeElement).toBe(named('Save Policy'))
      expect(await press(named('Refresh Status'))).toBe(named('Refresh Status'))
      expect(await press(named('Generate Pairing Code'))).toBe(named('Copy Pairing URI'))

      const revoke = (letter: string) => host.querySelector<HTMLButtonElement>(`[data-testid="ssis-rhost-revoke-${letter.repeat(64)}"]`)!
      expect(await press(revoke('a'))).toBe(named('Cancel'))
      expect(await press(named('Cancel'))).toBe(revoke('a'))
      await press(revoke('a'))
      expect(await press(named('Confirm Revoke'))).toBe(revoke('b'))
      await press(revoke('b'))
      expect(await press(named('Confirm Revoke'))).toBe(named('Copy Pairing URI'))
    } finally { vi.unstubAllGlobals() }
  })

  it('chooses the run mode of the Remote Execution Host with the arrow keys, and asks for the account only a service has', async () => {
    // Without its IPC the section shows the fallback policy, which runs in the user's session.
    await act(async () => { root.render(createElement(SsisRemoteHostSection, { platform: 'win32' })) })
    const cards = () => [...host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Host Run Mode"] [role="radio"]')]
    const checked = () => cards().map(card => card.getAttribute('aria-checked'))
    expect(checked()).toEqual(['true', 'false'])
    expect(host.querySelector('#ssis-rhost-account')).toBeNull()
    cards()[0].focus()
    await act(async () => { cards()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })) })
    expect(checked()).toEqual(['false', 'true'])
    expect(document.activeElement).toBe(cards()[1])
    expect(cards()[1].textContent).toContain('Windows Service')
    expect(host.querySelector('#ssis-rhost-account')).not.toBeNull()
  })

  it('keeps the focus near Apply, Revert, Reset and the links between results and a page', async () => {
    await mountOptions('environment.autoRecover')
    const field = (name: string) => host.querySelector<HTMLInputElement>(`input[data-setting="environment.autoRecover.${name}"]`)!
    const press = async (button: HTMLElement) => { await act(async () => { button.focus() }); await act(async () => { button.click() }); return document.activeElement }
    await act(async () => { setInputValue(field('keepDays'), '9') })
    expect(await press(footerButton('Apply')!)).toBe(footerButton('OK'))
    expect(footerButton('Apply')!.disabled).toBe(true)
    // Its Reset button goes once the row has its default.
    expect(await press(host.querySelector<HTMLElement>('[aria-label="Reset Keep AutoRecover Information For"]')!)).toBe(field('keepDays'))

    await act(async () => { treeItem('environment.general').click() })
    const recent = host.querySelector<HTMLInputElement>('.options-page input[type="number"]')!
    await act(async () => { setInputValue(recent, '12') })
    const pill = host.querySelector<HTMLElement>('.options-modified-pill')!
    await act(async () => { pill.click() })
    const crumb = () => host.querySelector<HTMLElement>('.options-search-crumb')!
    const modifiedBack = await press(crumb()) as HTMLElement
    expect(modifiedBack.textContent).toBe('Back to All Modified Settings')
    expect(await press(modifiedBack)).toBe(crumb())
    const reverts = () => [...host.querySelectorAll<HTMLElement>('button[aria-label^="Revert "]')]
    expect(reverts()).toHaveLength(2)
    const second = reverts()[1]
    expect(await press(reverts()[0])).toBe(second)
    expect(reverts()).toEqual([second])
    expect(await press(second)).toBe(pill)
    await act(async () => { pill.click() })

    await act(async () => { setInputValue(host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!, 'time-out') })
    const back = await press(crumb()) as HTMLElement
    expect(back.textContent).toBe('Back to All Search Results')
    expect(await press(back)).toBe(crumb())
  })

  const searchFor = (text: string) => act(async () => { setInputValue(host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!, text) })

  it('finds every heading and field of the sections a page adds to its settings, and opens the page from the result', async () => {
    for (const page of ['environment.network', 'environment.queryHistory', 'textEditor.queryHints.general', 'integrationServices.remoteHost', 'environment.general', 'environment.shortcuts', 'environment.fontsAndColors',
      'textEditor.editorTabAndStatusBar', 'textEditor.monacoAdvanced', 'textEditor.queryHints.inline', 'textEditor.queryHints.trace', 'textEditor.queryHints.appearance']) {
      await mountOptions(page)
      // The settings' own rows are found by their labels, each on one page.
      const shown = ['.options-category', '.options-label', '.options-hint-pickers label', '.options-hint-selector > label', '.options-hint-selector > button', '.options-hint-reset', '.options-theme-card strong', '.tab-studio-preview-card strong', '.tab-studio-sec-actions button', '.tab-style-card-title',
        '.options-monaco-preview-toggle', '.shortcuts-toolbar > button', '.shortcuts-toolbar .chip > span:first-of-type', '.shortcuts-toolbar > label', '.shortcuts-scheme :is(button, label)'].flatMap(name => [...host.querySelectorAll('.options-page ' + name)])
        .filter(item => !item.closest('.options-form-row')?.querySelector('[data-setting]'))
        .map(item => (item.firstChild?.nodeType === 3 ? item.firstChild.textContent! : item.textContent!).replace(/ \($|:$/, '').trim())
      expect(shown.length, page).toBeGreaterThan(0)
      for (const text of shown) expect(searchPages(text, 'win32')!.pages, `${page}: ${text}`).toContain(page)
      act(() => root.unmount())
      root = createRoot(host)
    }
    await mountOptions('environment.autoRecover')
    const results = () => host.querySelector<HTMLElement>('.options-page')!
    for (const text of ['remote execution host', 'keyword case', 'clear history', 'proxy password', 'pairing']) {
      await searchFor(text)
      const page = host.querySelector<HTMLElement>('.options-search-crumb')!.dataset.page!
      expect(results().textContent, text).not.toContain('No settings match.')
      const open = [...results().querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent!.startsWith('Open '))!
      await act(async () => { open.click() })
      expect(treeItem(page).getAttribute('aria-selected'), text).toBe('true')
    }
    // Nothing on such a page is a pending edit, so the Modified view of a search leaves it out.
    await searchFor('pairing')
    await act(async () => { host.querySelector<HTMLElement>('.options-modified-pill')!.click() })
    expect(results().textContent).toContain('No settings match.')
  })

  it('opens and closes a category from its arrow without leaving the page, except in a filtered tree', async () => {
    await mountOptions('environment.autoRecover')
    const arrow = () => treeItem('environment').querySelector<HTMLElement>('.options-twisty')!
    const state = () => [treeItem('environment').getAttribute('aria-expanded'), host.querySelector('.options-title')!.textContent]
    expect(state()).toEqual(['true', 'AutoRecover'])
    await act(async () => { arrow().click() })
    expect(state()).toEqual(['false', 'AutoRecover'])
    expect(treeItem('environment.autoRecover')).toBeNull()
    await act(async () => { arrow().click() })
    expect(state()).toEqual(['true', 'AutoRecover'])
    await searchFor('AutoRecover')
    await act(async () => { arrow().click() })
    expect(state()).toEqual(['true', 'Search Results'])
    await searchFor('')
    expect(treeItem('environment').getAttribute('aria-expanded')).toBe('true')
    // The name still shows the category's first page.
    await act(async () => { treeItem('environment').click() })
    expect(state()).toEqual(['true', 'General'])
  })

  it('gives the focus to the link above a result when the only one is greyed once reset', async () => {
    await mountOptions('objectExplorer.scripting')
    const control = <T extends HTMLElement>(name: string) => host.querySelector<T>(`[data-setting="objectExplorer.scripting.${name}"]`)!
    const match = control<HTMLInputElement>('matchSourceSettings')
    if (match.checked) await act(async () => { match.click() })
    const version = control<HTMLSelectElement>('targetServerVersion')
    await act(async () => { version.value = '130'; version.dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => { match.click() })
    await act(async () => { setInputValue(host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!, 'Script for Server Version') })
    expect([...host.querySelectorAll('.options-page [data-setting]')]).toEqual([control('targetServerVersion')])
    const reset = host.querySelector<HTMLElement>('[aria-label="Reset Script for Server Version"]')!
    await act(async () => { reset.focus() })
    await act(async () => { reset.click() })
    expect(document.activeElement).toBe(host.querySelector('.options-search-crumb'))
  })

  it('gives the focus to the nearest row when the row it resets is greyed', async () => {
    await mountOptions('objectExplorer.scripting')
    const control = <T extends HTMLElement>(name: string) => host.querySelector<T>(`[data-setting="objectExplorer.scripting.${name}"]`)!
    const match = control<HTMLInputElement>('matchSourceSettings')
    if (match.checked) await act(async () => { match.click() })
    const version = control<HTMLSelectElement>('targetServerVersion')
    await act(async () => { version.value = '130'; version.dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => { match.click() })
    expect(version.disabled).toBe(true)
    const reset = host.querySelector<HTMLElement>('[aria-label="Reset Script for Server Version"]')!
    await act(async () => { reset.focus() })
    await act(async () => { reset.click() })
    expect(version.value).toBe('160')
    const now = document.activeElement as HTMLInputElement
    expect(now.closest('.options-form-row')).not.toBeNull()
    expect(now.disabled).toBe(false)
  })

  it('says once beside the title what applies to every row, and on the rows where they differ', async () => {
    await mountOptions('queryExecution.safety')
    expect([...host.querySelectorAll('.options-page .options-badge')].map(badge => [badge.textContent, badge.parentElement!.className])).toEqual([['Next execution', 'options-heading-row']])
    const production = host.querySelector<HTMLSelectElement>('select[data-setting="queryExecution.safety.productionPrompt"]')!
    // The lists are 210 px wide.
    for (const list of host.querySelectorAll<HTMLSelectElement>('.options-row-controls select')) for (const option of list.options) expect(option.text.length, option.text).toBeLessThan(34)
    expect(production.selectedOptions[0].text).toBe('Recommended')
    expect(production.getAttribute('aria-description')).toContain('unscoped DML, destructive DDL, dynamic SQL and statements that could not be parsed')
    // Search shows rows of several pages, so each says it.
    await act(async () => { setInputValue(host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!, 'Production Connections') })
    expect(host.querySelector('.options-row-title .options-badge')?.textContent).toBe('Next execution')
  })

  it('takes the applied message away with another page, a search, the Modified filter and an edit', async () => {
    await mountOptions('environment.autoRecover')
    const keep = () => host.querySelector<HTMLInputElement>('input[data-setting="environment.autoRecover.keepDays"]')!
    const search = (text: string) => setInputValue(host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!, text)
    const outcome = () => host.querySelector('.options-outcome')!.textContent
    const leave: (() => void)[] = [
      () => treeItem('environment.network').click(),
      () => search('time-out'),
      () => host.querySelector<HTMLElement>('.options-modified-pill')!.click(),
      () => setInputValue(keep(), '3')
    ]
    for (const [index, act_] of leave.entries()) {
      await act(async () => { search('') })
      if (host.querySelector('.options-modified-pill[aria-pressed="true"]')) await act(async () => { host.querySelector<HTMLElement>('.options-modified-pill')!.click() })
      await act(async () => { treeItem('environment.autoRecover').click() })
      await act(async () => { setInputValue(keep(), String(20 + index)) })
      await act(async () => { footerButton('Apply')!.click() })
      expect(outcome(), String(index)).toBe('Changes applied')
      await act(async () => { act_() })
      expect(outcome(), String(index)).toBe('')
    }
  })

  it('marks changes with one color, and keeps text on the page edge, on its line and clear of the line numbers', () => {
    const rules = stylesheetRules()
    const values = (selector: string, property: string) => rules.filter(rule => rule.selector.split(/,\s*/).includes(selector)).flatMap(rule => rule.declarations.filter(item => item.property === property).map(item => item.value))
    const accent = 'var(--varia-button-background)'
    for (const dot of ['.options-row-dot', '.shortcuts-dot', '.mouse-dot[data-on]', '.options-pages [role="treeitem"][data-modified]::before']) {
      expect(values(dot, 'background').filter(value => value !== 'CanvasText'), dot).toEqual([accent])
    }
    expect(values('.options-sql-preview-code .sql-ln', 'width')).toEqual(['3ch'])
    expect(values('.options-form .options-note', 'margin-inline')).toEqual(['0'])
    // The Shortcuts page starts where the page titles do.
    expect(values('.shortcuts-page', 'padding')).toEqual(['4px var(--varia-space-4) 10px'])
    for (const heading of ['.options-heading', '.options-heading-row']) expect(values(heading, 'padding')).toEqual(['14px var(--varia-space-4) 8px'])
    // The badge is beside the title: the path, which may be longer, has a row of its own.
    expect([values('.options-heading-row > .options-heading', 'display'), values('.options-heading-row', 'grid-template-columns'), values('.options-heading-row .options-crumb', 'grid-column')]).toEqual([['contents'], ['minmax(0, max-content) 1fr'], ['1 / -1']])
    expect(values('.mouse-view tbody > [data-gesture] > :where(td)', 'vertical-align')).toEqual(['baseline'])
    // A lock before the source must not set its line.
    expect(values('.mouse-source', 'align-items')).toEqual(['baseline'])
    // The global button hover is stronger than a plain class.
    expect(rules.some(rule => /\.options-theme-card\[aria-checked="true"\].*:hover:not\(:disabled\)/.test(rule.selector) && ['.tab-style-card.is-active', '.ssis-rhost-mode-card.is-selected'].every(card => rule.selector.includes(card))
      && rule.declarations.some(item => item.property === 'background' && item.value === 'var(--varia-chip-activeBackground)'))).toBe(true)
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

  it('opens the first matching page when clicking a category during a search (UI-126)', async () => {
    await mountOptions('environment.general')
    const search = host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!
    await act(async () => { setInputValue(search, 'word wrap') })
    await act(async () => { treeItem('textEditor').click() })
    expect(treeItem('textEditor.transactSql.general').getAttribute('aria-selected')).toBe('true')
    expect(host.querySelector('.options-title')?.textContent).toBe('General')
    expect(host.querySelector('.options-crumb')?.textContent).toContain('Transact-SQL')
  })

  it('keeps the description beside the navigation and below the scrolling page when visiting Shortcuts', async () => {
    await mountOptions('environment.fontsAndColors')
    const panel = () => host.querySelector('.options-body > .varia-split-main > .options-page + .options-description')
    expect(panel()).not.toBeNull()
    await act(async () => { treeItem('environment.shortcuts').click() })
    expect(host.querySelector('.options-description')).toBeNull()
    await act(async () => { treeItem('environment.general').click() })
    expect(panel()).not.toBeNull()
  })

  it.each(['environment.general', 'textEditor.queryHints.appearance'])('opens %s with a neutral prompt until a setting is pointed at', async page => {
    await mountOptions(page)
    const prompt = () => host.querySelector('.options-description p')?.textContent
    expect(prompt()).toMatch(/^Point at a setting/)
    const row = host.querySelector<HTMLElement>('.options-form-row')!
    await act(async () => { row.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })) })
    expect(host.querySelector('.options-description strong')?.textContent).toBe(row.querySelector('.options-label')?.textContent)
    await act(async () => { row.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: host })) })
    expect(prompt()).toMatch(/^Point at a setting/)
  })

  it('describes the theme cards and palette after a regular row by pointer and keyboard', async () => {
    const themes: ThemeSummary[] = [{ id: 'varia-dark', name: 'Varia Dark', source: 'builtin', types: ['dark'], usable: true, errors: 0, warnings: 0 }]
    await mountOptions('environment.general', { themes })
    const title = () => host.querySelector('.options-description strong')?.textContent
    const text = () => host.querySelector('.options-description p')?.textContent
    const field = host.querySelector<HTMLElement>('.options-form-row [data-setting]')!
    const row = field.closest('.options-form-row')!
    const card = host.querySelector<HTMLElement>('.options-theme-card[aria-checked="true"]')!
    const palette = host.querySelector<HTMLSelectElement>('#options-color-theme')!
    expect(palette.selectedOptions[0].textContent).toBe('Varia Dark')
    expect(text()).toMatch(/^Point at a setting/)
    const point = (target: Element) => act(async () => { target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })) })
    for (const control of [card, palette]) {
      await point(row)
      expect(title()).toBe(row.querySelector('.options-label')!.textContent)
      await point(control)
      expect(title()).toBe('Color theme')
      expect(text()).toContain('Apply or OK')
      await act(async () => { field.focus() })
      expect(title()).toBe(row.querySelector('.options-label')!.textContent)
      await act(async () => { control.focus() })
      expect(title()).toBe('Color theme')
    }
    await act(async () => { setInputValue(host.querySelector<HTMLInputElement>('[data-options-search]')!, 'word wrap') })
    expect(title()).not.toBe('Color theme')
  })

  it('returns to the palette or theme card after dismissing a failed theme save', async () => {
    const dark: ThemeSummary = { id: 'varia-dark', name: 'Varia Dark', source: 'builtin', types: ['dark'], usable: true, errors: 0, warnings: 0 }
    await mountOptions('environment.general', { themes: [dark, { ...dark, id: 'night', name: 'Night', source: 'user' }] })
    const setThemePreference = vi.fn(async () => ({ ok: false, error: 'The theme could not be saved.' }))
    const before = Object.getOwnPropertyDescriptor(window, 'varia')
    Object.defineProperty(window, 'varia', { configurable: true, value: { setThemePreference } })
    try {
      const palette = host.querySelector<HTMLSelectElement>('#options-color-theme')!
      await act(async () => { palette.focus() })
      await choose(palette, 'night')
      const card = host.querySelector<HTMLButtonElement>('.options-theme-card[aria-checked="true"]')!
      for (const control of [palette, card]) {
        await act(async () => { control.focus() })
        await act(async () => { footerButton('Apply')!.focus(); footerButton('Apply')!.click() })
        expect(setThemePreference).toHaveBeenLastCalledWith({ darkTheme: 'night' })
        expect(host.querySelector('[role="alert"]')?.textContent).toContain('The theme could not be saved.')
        const dismiss = host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss error"]')!
        await act(async () => { dismiss.focus(); dismiss.click() })
        expect(document.activeElement).toBe(control)
      }
    } finally {
      if (before) Object.defineProperty(window, 'varia', before); else delete (window as { varia?: unknown }).varia
    }
  })

  it('keeps the description panel mounted during searches and empty Modified views with a hint (UI-225)', async () => {
    await mountOptions('environment.general')
    const search = host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!
    await act(async () => { setInputValue(search, 'word wrap') })
    expect(host.querySelector('.options-description')).not.toBeNull()
    await act(async () => { setInputValue(search, 'word wrapx') })
    const noMatchDesc = host.querySelector('.options-description')
    expect(noMatchDesc).not.toBeNull()
    expect(noMatchDesc!.querySelector('p')?.textContent?.trim().length).toBeGreaterThan(0)
    await act(async () => { setInputValue(search, 'shortcut') })
    const shortcutDesc = host.querySelector('.options-description')
    expect(shortcutDesc).not.toBeNull()
    expect(shortcutDesc!.querySelector('p')?.textContent?.trim().length).toBeGreaterThan(0)
    await act(async () => { setInputValue(search, '') })
    await act(async () => { host.querySelector<HTMLButtonElement>('.options-modified-pill')!.click() })
    const emptyModDesc = host.querySelector('.options-description')
    expect(emptyModDesc).not.toBeNull()
    expect(emptyModDesc!.querySelector('p')?.textContent?.trim().length).toBeGreaterThan(0)
    // Shortcuts page itself still hides the description panel to keep room for its table.
    await act(async () => { host.querySelector<HTMLButtonElement>('.options-modified-pill')!.click() })
    await act(async () => { treeItem('environment.shortcuts').click() })
    expect(host.querySelector('.options-description')).toBeNull()
  })

  it('keeps the hovered setting description across row gaps and clears it on focus or page leave (UI-246)', async () => {
    await mountOptions('environment.liveData')
    const rows = [...host.querySelectorAll<HTMLElement>('.options-form-row')]
    const formEl = host.querySelector<HTMLElement>('.options-form')!
    expect(rows.length).toBeGreaterThan(2)
    const descTitle = () => host.querySelector('.options-description strong')?.textContent
    const labelOf = (row: HTMLElement) => row.querySelector('.options-label')!.textContent
    await act(async () => { rows[1].dispatchEvent(new MouseEvent('pointerover', { bubbles: true })) })
    expect(descTitle()).toBe(labelOf(rows[1]))
    // Leaving row 1 into a gap between rows or groups keeps row 1's description instead of flashing back to row 0.
    await act(async () => { rows[1].dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: formEl })) })
    expect(descTitle()).toBe(labelOf(rows[1]))
    // Keyboard focus on another row immediately takes over.
    const thirdControl = rows[2].querySelector<HTMLElement>('input, select, button')!
    await act(async () => { thirdControl.focus() })
    expect(descTitle()).toBe(labelOf(rows[2]))
    // Hovering row 1 again, then leaving .options-form returns to the focused row.
    await act(async () => { rows[1].dispatchEvent(new MouseEvent('pointerover', { bubbles: true })) })
    expect(descTitle()).toBe(labelOf(rows[1]))
    await act(async () => { formEl.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })) })
    expect(descTitle()).toBe(labelOf(rows[2]))
  })

  it('shows conflicts and errors inside the reserved description slot or as a floating overlay on Shortcuts, scrolling clashing gestures into view (UI-224)', async () => {
    const conflictErr = new SettingsConflictError(['textEditor.queryHints.typingPause'])
    await mountOptions('textEditor.queryHints.general', {
      updateSettings: async () => { throw conflictErr }
    })
    const pause = host.querySelector<HTMLInputElement>('input[data-setting="textEditor.queryHints.typingPause"]')!
    await act(async () => { setInputValue(pause, '400') })
    await act(async () => { footerButton('Apply')!.click() })
    // Conflict sits inside .options-description (the reserved 88 px slot), never as an extra sibling pushing .options-body.
    expect(host.querySelector('.options-description .options-hint-conflict')).not.toBeNull()
    expect(host.querySelectorAll('.options-dialog > .options-error, .options-dialog > .options-hint-conflict')).toHaveLength(0)

    // On Shortcuts > Mouse, a gesture clash renders in .options-overlay-alert (position: absolute) and scrolls the first clashing row into view.
    act(() => root.unmount())
    root = createRoot(host)
    await mountOptions('environment.shortcuts')
    const mouseRadio = [...host.querySelectorAll<HTMLElement>('[role="radio"]')].find(el => el.textContent === 'Mouse')!
    await act(async () => { mouseRadio.click() })
    const insertSelect = host.querySelector<HTMLSelectElement>('tr[data-gesture="explorer.dropServerName"] select')!
    const addServersSelect = host.querySelector<HTMLSelectElement>('tr[data-gesture="explorer.dropServersAdd"] select')!
    const scrolled: Element[] = []
    const origScroll = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function () { scrolled.push(this) }
    try {
      await act(async () => {
        insertSelect.value = 'alt'
        insertSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await act(async () => {
        addServersSelect.value = 'alt'
        addServersSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await act(async () => { footerButton('Apply')!.click() })
      const overlay = host.querySelector<HTMLElement>('.shortcuts-page .options-overlay-alert')
      expect(overlay).not.toBeNull()
      expect(overlay!.getAttribute('data-tone')).toBe('error')
      expect(overlay!.querySelector('.options-error')?.textContent).toContain('Shortcuts were not saved:')
      expect(host.querySelector('.shortcuts-page')?.getAttribute('data-has-alert')).toBe('true')
      expect(host.querySelectorAll('.options-dialog > .options-error')).toHaveLength(0)
      expect(scrolled.at(-1)?.closest('[data-gesture]')?.getAttribute('data-gesture')).toBe('explorer.dropServerName')
      // Dismissing the overlay clears the alert and returns focus to the clashing gesture control.
      const dismiss = overlay!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss error"]')!
      expect(dismiss).not.toBeNull()
      await act(async () => { dismiss.click() })
      expect(host.querySelector('.options-overlay-alert')).toBeNull()
      expect(host.querySelector('.shortcuts-page')?.getAttribute('data-has-alert')).toBeNull()
      expect(document.activeElement).toBe(insertSelect)
    } finally {
      Element.prototype.scrollIntoView = origScroll
    }
    const rules = stylesheetRules()
    expect(rules.some(r => r.selector === '.options-description-status .options-error' && r.declarations.some(d => d.property === 'color' && d.value === 'var(--varia-inputValidation-errorForeground)') && r.declarations.some(d => d.property === 'font-size' && d.value === 'var(--varia-size-sm)'))).toBe(true)
    expect(rules.some(r => r.selector === '.connect-error' && r.declarations.some(d => d.property === 'background' && d.value === 'var(--varia-inputValidation-errorBackground)'))).toBe(true)
    expect(rules.some(r => r.selector === '.options-overlay-alert' && r.declarations.some(d => d.property === 'position' && d.value === 'absolute') && r.declarations.some(d => d.property === 'left' && d.value === 'var(--varia-space-4)'))).toBe(true)
    expect(rules.some(r => r.selector === '.options-overlay-alert[data-tone="error"]' && r.declarations.some(d => d.property === 'background' && d.value === 'var(--varia-banner-errorBackground)') && r.declarations.some(d => d.property === 'color' && d.value === 'var(--varia-banner-errorForeground)'))).toBe(true)
    expect(rules.some(r => r.selector === '.shortcuts-page[data-has-alert] .shortcuts-mouse-wrap, .shortcuts-page[data-has-alert] .shortcuts-table' && r.declarations.some(d => d.property === 'padding-bottom'))).toBe(true)
  })

  const gestureSelect = (id: string) => host.querySelector<HTMLSelectElement>(`tr[data-gesture="${id}"] select`)!
  const choose = (select: HTMLSelectElement, value: string) => act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })) })
  const cursor = () => host.querySelector<HTMLSelectElement>('select[data-setting="textEditor.multiCursorModifier"]')!
  const cursorError = () => cursor().closest('.options-form-row')?.querySelector<HTMLElement>('.options-field-error')?.title
  const mouseError = (id: string) => host.querySelector('tr[data-gesture="' + id + '"] .mouse-problem[data-severity="error"]')?.textContent
  const mouseView = () => act(async () => { [...host.querySelectorAll<HTMLElement>('[role="radio"]')].find(el => el.textContent === 'Mouse')!.click() })

  it('blocks a cursor-only change that takes Open Definition’s default click (UI-655)', async () => {
    const { updateSettings } = await mountOptions('textEditor.general')
    await choose(cursor(), 'ctrlCmd')
    const message = cursorError()
    expect(message).toContain('Ctrl+Click')
    expect(message).toContain('Open Definition in Peek Tab')
    expect(cursor().getAttribute('aria-invalid')).toBe('true')
    await act(async () => { footerButton('Apply')!.click() })
    expect(updateSettings).not.toHaveBeenCalled()
    await act(async () => { treeItem('environment').click() })
    await act(async () => { treeItem('environment.shortcuts').click() })
    await mouseView()
    expect(mouseError('editor.goToDefinition')).toContain(message)
    expect(mouseError('textEditor.multiCursorModifier')).toContain(message)
  })

  it('flags an Open Definition edit on both pages until the cursor moves to a different click (UI-655)', async () => {
    const { shortcuts, updateSettings } = await mountOptions('environment.shortcuts')
    const save = vi.spyOn(shortcuts, 'save')
    await mouseView()
    await choose(gestureSelect('editor.goToDefinition'), 'alt')
    expect(mouseError('editor.goToDefinition')).toContain('Alt+Click')
    await act(async () => { footerButton('Apply')!.click() })
    expect(save).not.toHaveBeenCalled()
    const message = mouseError('textEditor.multiCursorModifier')
    await act(async () => { host.querySelector<HTMLButtonElement>('tr[data-gesture="textEditor.multiCursorModifier"] .mouse-link')!.click() })
    expect(cursorError()).toContain('Alt+Click')
    expect(message).toContain(cursorError())
    await choose(cursor(), 'ctrlCmd')
    expect(cursorError()).toBeUndefined()
    await act(async () => { footerButton('Apply')!.click() })
    expect(updateSettings).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
  })
  const checkedView = () => host.querySelector('.shortcuts-page [role="radio"][aria-checked="true"]')?.textContent
  /** Two mouse gestures on one modifier, which Apply refuses. */
  async function clashGestures() {
    await mountOptions('environment.shortcuts')
    await act(async () => { [...host.querySelectorAll<HTMLElement>('[role="radio"]')].find(el => el.textContent === 'Mouse')!.click() })
    await choose(gestureSelect('explorer.dropServerName'), 'alt')
    await choose(gestureSelect('explorer.dropServersAdd'), 'alt')
    await act(async () => { footerButton('Apply')!.click() })
    expect(host.querySelector('.options-overlay-alert')).not.toBeNull()
  }

  it('shows a clashing gesture once: a later visit to Shortcuts leaves the focus and the view alone (UI-224)', async () => {
    await clashGestures()
    expect((document.activeElement as HTMLElement).closest('[data-gesture]')).not.toBeNull()
    await act(async () => { treeItem('environment.fontsAndColors').click() })
    await act(async () => { treeItem('environment.fontsAndColors').focus() })
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })) })
    expect(document.activeElement).toBe(treeItem('environment.shortcuts'))
    expect(checkedView()).toBe('All')
    // The same clash is shown again when Apply is refused again.
    await act(async () => { footerButton('Apply')!.click() })
    expect(checkedView()).toBe('Mouse')
    expect((document.activeElement as HTMLElement).closest('[data-gesture]')).not.toBeNull()
  })

  it('leaves an error with the view it is about, and lets the panel\'s error be dismissed (UI-224)', async () => {
    const leave: (() => void)[] = [
      () => treeItem('environment.network').click(),
      () => setInputValue(host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!, 'word wrap'),
      () => host.querySelector<HTMLElement>('.options-modified-pill')!.click()
    ]
    for (const [index, go] of leave.entries()) {
      if (index) { act(() => root.unmount()); root = createRoot(host) }
      await clashGestures()
      await act(async () => { go() })
      expect([host.querySelector('.options-error'), host.querySelector('.options-description-head') === null], String(index)).toEqual([null, false])
    }

    act(() => root.unmount())
    root = createRoot(host)
    await mountOptions('environment.autoRecover', { updateSettings: async () => { throw new Error('The settings file could not be written.') } })
    const keep = host.querySelector<HTMLInputElement>('input[data-setting="environment.autoRecover.keepDays"]')!
    await act(async () => { keep.focus() })
    await act(async () => { setInputValue(keep, '3') })
    await act(async () => { footerButton('Apply')!.click() })
    expect(host.querySelector('.options-description [role="alert"]')?.textContent).toContain('could not be written')
    await act(async () => { host.querySelector<HTMLButtonElement>('.options-description button[aria-label="Dismiss error"]')!.click() })
    expect(host.querySelector('.options-description-head')).not.toBeNull()
    expect(document.activeElement).toBe(keep)
  })

  it('describes the SQL formatting rule reached from a setting, by pointer and by keyboard (UI-246)', async () => {
    await mountOptions('textEditor.sqlFormatting')
    const title = () => host.querySelector('.options-description strong')?.textContent
    const setting = [...host.querySelectorAll<HTMLElement>('.options-form-row')].find(row => row.querySelector('[data-setting^="textEditor."]'))!
    const rules = [...host.querySelectorAll<HTMLElement>('[data-rule]')]
    const over = (element: Element) => act(async () => { element.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })); element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
    await over(setting)
    const settingTitle = title()
    expect(settingTitle).toBe(setting.querySelector('.options-label')!.textContent)
    await over(rules[0])
    expect(title()).not.toBe(settingTitle)
    const ruleTitle = title()
    await over(setting)
    expect(title()).toBe(settingTitle)
    await act(async () => { rules[1].querySelector<HTMLElement>('select, input, button:not(:disabled)')!.focus() })
    expect([settingTitle, undefined]).not.toContain(title())
    expect(ruleTitle).toBeTruthy()
  })

  it('keeps the description of an Editor Tab row across gaps until the focus moves (UI-246)', async () => {
    await mountOptions('textEditor.editorTabAndStatusBar')
    const title = () => host.querySelector('.options-description strong')?.textContent
    const row = (key: string) => host.querySelector<HTMLElement>(`[data-studio-row="${key}"]`)!
    const wash = row('textEditor.editorTab.activeWashOpacity'), icons = row('textEditor.editorTab.showDialectIcons')
    await act(async () => { wash.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })) })
    const described = title()
    expect(described).toBe(settingDef('textEditor.editorTab.activeWashOpacity').label)
    await act(async () => { wash.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: host.querySelector('.options-form') })) })
    expect(title()).toBe(described)
    await act(async () => { icons.querySelector<HTMLElement>('button, input')!.focus() })
    expect(title()).toBe(settingDef('textEditor.editorTab.showDialectIcons').label)
  })

  it('lets an invalid value be corrected in a field its page grays (UI-141)', async () => {
    const cases = [
      { page: 'textEditor.monacoAdvanced', key: 'textEditor.monaco.wordWrapColumn', by: 'textEditor.monaco.wordWrapMode', on: 'wordWrapColumn', off: 'on', bad: '10', typed: ['1', '100', '101'] },
      { page: 'environment.network', key: 'environment.network.proxyServer', by: 'environment.network.proxy', on: 'manual', off: 'automatic', bad: 'http://u@x', typed: ['http://u@', 'p', 'proxy'] }
    ] as const
    for (const [index, item] of cases.entries()) {
      if (index) { act(() => root.unmount()); root = createRoot(host) }
      const { updateSettings } = await mountOptions(item.page)
      const by = host.querySelector<HTMLSelectElement>(`select[data-setting="${item.by}"]`)!
      const field = () => host.querySelector<HTMLInputElement>(`input[data-setting="${item.key}"]`)!
      expect(field().disabled, item.key).toBe(true)
      await choose(by, item.on)
      await act(async () => { field().focus() })
      await act(async () => { setInputValue(field(), item.bad) })
      await act(async () => { by.focus() })
      await choose(by, item.off)
      // Apply is refused and puts the focus in the field, as for any other wrong value.
      await act(async () => { footerButton('Apply')!.click() })
      expect([field().disabled, document.activeElement === field()], item.key).toEqual([false, true])
      // It stays open while typing passes through valid values, and grays once the field is left.
      for (const text of item.typed) {
        await act(async () => { setInputValue(field(), text) })
        expect([field().disabled, document.activeElement === field()], text).toEqual([false, true])
      }
      await act(async () => { footerButton('OK')!.focus() })
      expect(field().disabled, item.key).toBe(true)
      await act(async () => { footerButton('Apply')!.click() })
      expect(updateSettings).toHaveBeenCalledTimes(1)
      expect(host.querySelector('.options-outcome')!.textContent).toBe('Changes applied')
    }
  })

  it('says what fits the results when none of them is a setting row (UI-225)', async () => {
    const themes = [{ id: 'varia-dark', name: 'Varia Dark', usable: true, types: ['dark'], source: 'builtin' }] as unknown as ThemeSummary[]
    await mountOptions('environment.general', { themes })
    const search = host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!
    const text = () => host.querySelector('.options-description p')?.textContent
    await act(async () => { host.querySelector<HTMLElement>('.options-theme-card[aria-checked="false"]')!.click() })
    await act(async () => { host.querySelector<HTMLButtonElement>('.options-modified-pill')!.click() })
    expect(host.querySelectorAll('.options-search-results [data-setting]')).toHaveLength(0)
    expect(text()).toBe('Apply or OK saves the changes above.')
    await act(async () => { host.querySelector<HTMLButtonElement>('.options-modified-pill')!.click() })
    await act(async () => { setInputValue(search, 'mapping scheme') })
    expect(text()).toContain('page link above')
  })

  it('keeps a wrong custom tab color within reach when the mode no longer uses it', async () => {
    const { updateSettings } = await mountOptions('textEditor.editorTabAndStatusBar')
    const field = () => host.querySelector<HTMLInputElement>('input[data-setting="textEditor.editorTab.indicatorCustomColor"]')
    const mode = (name: string) => act(async () => { [...host.querySelectorAll<HTMLElement>('[role="radio"]')].find(item => item.textContent === name)!.click() })
    const apply = () => act(async () => { footerButton('Apply')!.click() })
    expect(field()).toBeNull()
    await mode('Custom')
    await act(async () => { setInputValue(field()!, '#12') })
    await mode('Theme Accent')
    await apply()
    expect(updateSettings).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(field())
    // The character that makes it valid does not take the field away; leaving it does.
    await act(async () => { setInputValue(field()!, '#123456') })
    expect(document.activeElement).toBe(field())
    await act(async () => { footerButton('OK')!.focus() })
    expect(field()).toBeNull()
    await apply()
    expect(updateSettings).toHaveBeenCalledTimes(1)
  })

  it('says off Windows where to go instead of how to set up a host (UI-294)', async () => {
    for (const [index, platform] of (['darwin', 'linux', 'win32'] as const).entries()) {
      if (index) { act(() => root.unmount()); root = createRoot(host) }
      await mountOptions('integrationServices.remoteHost', { platform })
      const panel = host.querySelector('.options-description p')!.textContent!
      expect(panel.includes('Save Policy'), platform).toBe(platform === 'win32')
      expect(panel.includes('Tools › SSIS Remote Execution Hosts'), platform).toBe(platform !== 'win32')
      expect(host.querySelector('.options-note')!.textContent, platform).not.toContain('this Windows computer')
    }
  })

  it('blames the Modified filter, not the search, when it hides what matches (UI-225)', async () => {
    await mountOptions('environment.general')
    const text = () => host.querySelector('.options-description p')?.textContent
    await act(async () => { setInputValue(host.querySelector<HTMLInputElement>('[data-options-search] input, input[data-options-search]')!, 'word wrap') })
    await act(async () => { host.querySelector<HTMLButtonElement>('.options-modified-pill')!.click() })
    expect(text()).toContain('Turn off Modified')
    await act(async () => { host.querySelector<HTMLButtonElement>('.options-modified-pill')!.click() })
    expect(text()).not.toContain('Turn off Modified')
  })

  it('scrolls the Mouse view in one place (UI-224)', () => {
    const wrap = stylesheetRules().filter(rule => rule.selector === '.shortcuts-mouse-wrap').flatMap(rule => rule.declarations)
    // A scroller that is not positioned does not contain its rows' absolutely positioned hidden texts.
    expect(wrap).toEqual(expect.arrayContaining([expect.objectContaining({ property: 'position', value: 'relative' }), expect.objectContaining({ property: 'overflow-y', value: 'auto' })]))
  })

  it.each(['environment.fontsAndColors', 'textEditor.monacoAdvanced'])('renders operator text and the draft ligature setting in %s (UI-650)', async page => {
    const theme = resolveBuiltin('dark')
    const operator = { foreground: '#abcdef', fontStyle: 'italic bold' }
    await mountOptions(page, { activeTheme: { ...theme, syntax: { ...theme.syntax, operator } } })
    const surface = () => host.querySelector<HTMLElement>('.options-sql-preview-code, .monaco-preview-surface')!
    const check = (setting: 'on' | 'off') => {
      expect(surface().style.fontFeatureSettings).toBe('"liga" ' + setting + ', "calt" ' + setting)
      const operators = Array.from(surface().querySelectorAll('.sql-op'), element => element.textContent)
      expect(operators).toContain('AND')
      expect(operators).toContain('>=')
      if (page === 'textEditor.monacoAdvanced') expect(operators).toContain('<>')
      expect(surface().querySelector('.sql-op.sql-kw')).toBeNull()
      const style = host.querySelector<HTMLElement>('.options-sql-preview')!.style
      expect(style.getPropertyValue('--sql-op')).toBe(operator.foreground)
      expect(style.getPropertyValue('--sql-op-weight')).toBe('700')
      expect(style.getPropertyValue('--sql-op-style')).toBe('italic')
    }
    check('off')
    if (page === 'environment.fontsAndColors') {
      await act(async () => { treeItem('textEditor').click() })
      await act(async () => { treeItem('textEditor.monacoAdvanced').click() })
    }
    await act(async () => { host.querySelector<HTMLElement>('[data-setting="textEditor.monaco.fontLigatures"]')!.click() })
    if (page === 'environment.fontsAndColors') await act(async () => { treeItem(page).click() })
    check('on')
  })

  it('resets custom operator typography with the other forced-color preview tokens (UI-650)', () => {
    const forced = stylesheetRules().filter(rule => rule.at.includes('@media (forced-colors: active)'))
    const reset = forced.find(rule => rule.selector.includes('.sql-kw') && rule.selector.includes('.sql-op'))
    expect(reset?.declarations).toEqual(expect.arrayContaining([
      { property: 'font-style', value: 'normal' }, { property: 'font-weight', value: '400' }
    ]))
  })

  it('uses editorFontFamily, platform lineHeight, and theme syntax fontStyle in the live SQL previews (UI-293)', async () => {
    const baseTheme = resolveBuiltin('dark')
    const customTheme: ResolvedTheme = {
      ...baseTheme,
      syntax: { ...baseTheme.syntax, keyword: { foreground: '#93a4ff', fontStyle: 'bold' }, comment: { foreground: '#868e9b', fontStyle: 'italic' } }
    }
    await mountOptions('environment.fontsAndColors', {
      platform: 'win32',
      activeTheme: customTheme,
      initialValues: { 'environment.fonts.editorFontSize': 20, 'textEditor.monaco.lineHeight': 0 }
    })
    const preview = host.querySelector<HTMLElement>('.options-sql-preview')!
    const pre = host.querySelector<HTMLElement>('.options-sql-preview-code')!
    expect(pre.style.fontFamily.replaceAll('"', "'")).toBe(editorFontFamily)
    expect(pre.style.fontSize).toBe('20px')
    expect(pre.style.lineHeight).toBe('27px')
    expect(preview.style.getPropertyValue('--sql-cm-style')).toBe('italic')
    expect(preview.style.getPropertyValue('--sql-kw-weight')).toBe('700')

    // On macOS, automatic lineHeight ratio is 1.5 (30 px at 20 px font), and explicit lineHeight overrides auto.
    act(() => root.unmount())
    root = createRoot(host)
    await mountOptions('environment.fontsAndColors', {
      platform: 'darwin',
      initialValues: { 'environment.fonts.editorFontSize': 20, 'textEditor.monaco.lineHeight': 0 }
    })
    expect(host.querySelector<HTMLElement>('.options-sql-preview-code')!.style.lineHeight).toBe('30px')
    expect(host.querySelector<HTMLElement>('.options-sql-preview')!.style.getPropertyValue('--sql-kw-weight')).toBe('400')

    act(() => root.unmount())
    root = createRoot(host)
    await mountOptions('environment.fontsAndColors', {
      platform: 'win32',
      initialValues: { 'environment.fonts.editorFontSize': 20, 'textEditor.monaco.lineHeight': 32 }
    })
    expect(host.querySelector<HTMLElement>('.options-sql-preview-code')!.style.lineHeight).toBe('32px')

    // CSS lets <code> inherit font-family and drops hardcoded 600 weight on keywords in both previews.
    const rules = stylesheetRules()
    expect(rules.some(r => r.selector === '.options-sql-preview-code code' && r.declarations.some(d => d.property === 'font-family' && d.value === 'inherit'))).toBe(true)
    for (const sel of ['.options-sql-preview-code .sql-kw', '.monaco-preview .sql-kw']) {
      const decls = rules.filter(r => r.selector === sel).flatMap(r => r.declarations)
      expect(decls.some(d => d.property === 'font-weight' && d.value === '600'), sel).toBe(false)
    }
  })

  it('draws Remote Execution Host network fields and toggles as standard Options rows in plain words (UI-294)', async () => {
    await mountOptions('integrationServices.remoteHost')
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(host.querySelector('.ssis-rhost-policy-grid')).toBeNull()
    expect(host.querySelector('.ssis-rhost-toggles')).toBeNull()
    const durationInput = host.querySelector<HTMLInputElement>('#ssis-rhost-duration')!
    expect(durationInput.classList.contains('options-number')).toBe(true)
    expect(durationInput.closest('.options-form-row')?.querySelector('.options-hint')?.textContent).toBe('seconds')
    const text = host.querySelector('.ssis-rhost-opts')!.textContent!
    for (const jargon of ['1-hop', 'gMSA', 'HKCU logon task', 'AllowedRoots', 'Add Root', 'Binary Not Configured', 'TLS']) {
      expect(text, jargon).not.toContain(jargon)
    }
    // The page says what it is for once: the panel below has something else to say.
    const note = host.querySelector('.options-note')!.textContent!
    expect(note).not.toMatch(/TLS|Varia\.Ssis/)
    expect(host.querySelector('.options-description p')!.textContent).not.toBe(note)
  })

  it('selects the old name when Rename opens on SQL Formatting, shows the 64-char counter, and uses fixed-width selects with tooltips (UI-226)', async () => {
    const longName = 'Custom Formatting Profile With A Very Long Descriptive Name 0123'
    const customProfile = { id: 'custom-1', name: longName, baseVersion: 1 as const, extends: 'varia-calm', overrides: {}, enabledClasses: { layout: true, casing: true, normalize: true, rewrite: true } }
    const origVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia?: unknown }).varia = {
      formattingProfiles: {
        listState: async () => ({
          ok: true,
          value: {
            customProfiles: [customProfile],
            defaults: { global: 'custom-1', dialect: { tsql: 'custom-1', bigquery: null }, connections: {} }
          }
        }),
        listTrustedFolders: async () => ({ ok: true, value: [] })
      }
    }
    try {
      const settings = new SettingsService({
        getSettings: async () => ({ ok: true, value: { revision: 1, values: { ...defaultSettings } } }),
        updateSettings: async () => ({ ok: true, value: { revision: 2, values: { ...defaultSettings } } }),
        onSettingsChanged: () => () => {}
      } as never)
      await settings.load()
      const docSnap = { documents: [], activeId: '' }
      const connSnap: never[] = []
      const workbench = {
        settings,
        platform: 'win32',
        documents: { getSnapshot: () => docSnap, subscribe: () => () => {} },
        connections: { getSnapshot: () => connSnap, subscribe: () => () => {} },
        sqlFormatting: { format: vi.fn(async () => ({ ok: true, value: { sql: 'SELECT 1' } })) }
      } as unknown as Workbench
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench,
          children: createElement(SqlFormattingStudio, { draft: optionsFormMod.draftFrom(defaultSettings) })
        }))
        await Promise.resolve()
        await Promise.resolve()
      })
      const profileSelect = host.querySelector<HTMLSelectElement>('#sql-fmt-profile-select')!
      await act(async () => {
        profileSelect.value = 'custom-1'
        profileSelect.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(profileSelect.title).toBe(longName)
      expect(host.querySelector<HTMLSelectElement>('#sql-fmt-extends-select')!.title).toBe('Varia Calm Pro')
      expect(host.querySelector<HTMLSelectElement>('[aria-label="Global Default Formatting Profile"]')!.title).toBe(longName)
      expect(host.querySelector<HTMLSelectElement>('[aria-label="T-SQL Default Formatting Profile"]')!.title).toBe(longName)

      const renameButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Rename'))!
      await act(async () => { renameButton.click() })
      const renameInput = document.querySelector<HTMLInputElement>('input[aria-label="Rename Profile"]')!
      expect(renameInput).not.toBeNull()
      expect(renameInput.selectionStart).toBe(0)
      expect(renameInput.selectionEnd).toBe(longName.length)
      expect(document.querySelector('.sql-fmt-char-count')?.textContent).toBe(`${longName.length}/64`)
      // The count belongs to the field, and only a full name is announced.
      expect(document.getElementById(renameInput.getAttribute('aria-describedby')!)?.textContent).toBe(`${longName.length}/64`)
      const announced = () => document.querySelector('.sql-fmt-inline-form [role="status"]')?.textContent
      expect(document.querySelector('.sql-fmt-char-count')?.closest('[aria-live], [role="status"]')).toBeNull()
      expect(announced()).toContain('at most 64 characters')
      await act(async () => { setInputValue(renameInput, 'Short') })
      expect([document.querySelector('.sql-fmt-char-count')?.textContent, announced()]).toEqual(['5/64', ''])
    } finally {
      ;(window as unknown as { varia?: unknown }).varia = origVaria
    }
    const rules = stylesheetRules()
    expect(rules.some(r => r.selector === '.sql-fmt-profile-select' && r.declarations.some(d => d.property === 'width'))).toBe(true)
    expect(rules.some(r => r.selector === '.sql-fmt-extends-select' && r.declarations.some(d => d.property === 'width'))).toBe(true)
    expect(rules.some(r => r.selector === '.sql-fmt-scope-item > .sql-fmt-tiny-select' && r.declarations.some(d => d.property === 'width'))).toBe(true)
  })
})
