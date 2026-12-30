// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeShortcutsService } from '../src/renderer/src/core/ShortcutsService.fake'
import { ShortcutsProvider } from '../src/renderer/src/core/ShortcutsContext'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import * as optionsFormModule from '../src/renderer/src/settings/options-form'
import OptionsDialog from '../src/renderer/src/settings/OptionsDialog'
import { SettingsService } from '../src/renderer/src/settings/SettingsService'
import { defaultSettings, type SettingsValues } from '../src/shared/settings/catalog'
import type { SettingsPatch } from '../src/shared/settings/schema'
import { defaultThemePreference } from '../src/shared/theme/format'
import { resolveBuiltin } from '../src/shared/theme/resolve'

// A profile whose saved values differ from their defaults, set outside Options: the column profile from the grid's
// toolbar, the plan's pane widths by dragging, the theme mode from View › Theme. Opening Options shows none as Modified.
const saved: SettingsValues = {
  ...defaultSettings,
  'queryResults.grid.columnProfile': true,
  'queryResults.plan.outlineWidth': 300,
  'queryResults.plan.propertiesWidth': 468,
  'textEditor.sql.viewWhiteSpace': true
}
const gridPage = 'queryResults.sqlServer.grid'

describe('Options Modified filter', () => {
  let root: Root, host: HTMLElement
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => { act(() => root.unmount()); host.remove() })

  const mount = async () => {
    let values = saved, revision = 1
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
    settings.openDialog(gridPage)
    const themeState = { revision: 0, preference: { ...defaultThemePreference, mode: 'system' as const }, active: resolveBuiltin('dark'), fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0 }
    const theme = { subscribe: () => () => {}, getSnapshot: () => themeState, preview: vi.fn(), endPreview: vi.fn() }
    const workbench = { settings, platform: 'win32', keybindings: { capture: () => () => {} }, documents: { focusActive: vi.fn() }, theme } as unknown as Workbench
    await act(async () => root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ShortcutsProvider, { shortcuts: createFakeShortcutsService(), children: createElement(OptionsDialog, { page: gridPage }) }) })))
    return { updateSettings }
  }
  const modified = () => host.querySelector<HTMLButtonElement>('.options-modified-pill')!
  const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === name)!
  const outline = () => host.querySelector<HTMLInputElement>('input[role="switch"][data-setting="queryResults.plan.outline"]')!

  it('counts only edits not saved yet, not saved values that differ from their defaults', async () => {
    const { updateSettings } = await mount()
    await vi.waitFor(() => expect(host.querySelector('[data-setting="queryResults.plan.outlineWidth"]')).not.toBeNull())
    expect(modified().textContent).toBe('Modified 0')
    expect(host.querySelector('[data-modified]')).toBeNull()

    // An edit is Modified until it is saved; changing it back to the saved value clears it.
    await act(async () => outline().click())
    expect(modified().textContent).toBe('Modified 1')
    expect(host.querySelector(`[data-page="${gridPage}"]`)?.hasAttribute('data-modified')).toBe(true)
    await act(async () => outline().click())
    expect(modified().textContent).toBe('Modified 0')

    await act(async () => outline().click())
    await act(async () => modified().click())
    expect(host.textContent).toContain('Modified Settings')
    expect(host.querySelector('input[role="switch"][data-setting="queryResults.plan.outline"]')).not.toBeNull()
    expect(host.querySelector('[data-setting="queryResults.plan.outlineWidth"]')).toBeNull()

    // Apply saves it: nothing is Modified any more.
    await act(async () => button('Apply').click())
    await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledWith({ 'queryResults.plan.outline': false }))
    await vi.waitFor(() => expect(modified().textContent).toBe('Modified 0'))
    expect(host.textContent).toContain('No unsaved changes.')
  })

  it('reverts a row in the Modified view to its saved value, and keeps the row being edited in view', async () => {
    const { updateSettings } = await mount()
    const profile = () => host.querySelector<HTMLInputElement>('input[role="switch"][data-setting="queryResults.grid.columnProfile"]')
    await vi.waitFor(() => expect(profile()?.checked).toBe(true))

    // Saved True (the default is False); the edit to False matches the default, so the row has no reset to default,
    // but the Modified view offers Revert back to the saved True.
    await act(async () => profile()!.click())
    await act(async () => modified().click())
    expect(modified().textContent).toBe('Modified 1')
    expect(button('Reset Show the column profile panel')).toBeUndefined()
    await act(async () => button('Revert Show the column profile panel').click())
    expect(modified().textContent).toBe('Modified 0')
    expect(profile()).toBeNull()

    // Toggling an edited row back while it has focus keeps it in view until focus moves on or the filter is reopened.
    await act(async () => modified().click())
    await act(async () => profile()!.click())
    await act(async () => modified().click())
    await act(async () => profile()!.focus())
    await act(async () => profile()!.click())
    expect(modified().textContent).toBe('Modified 0')
    expect(profile()?.checked).toBe(true)
    expect(button('Revert Show the column profile panel')).toBeUndefined()
    await act(async () => modified().click())
    await act(async () => modified().click())
    expect(profile()).toBeNull()
    expect(updateSettings).not.toHaveBeenCalled()
  })

  it('shows Shortcuts and Color theme in Environment search results, and counts each staged shortcut in Modified N and tree badges', async () => {
    await mount()
    // Searching "Environment" must render both Environment › General's Color theme section and Environment › Shortcuts.
    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="Search Options"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, 'Environment')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(host.querySelector('[aria-label="Color Theme Mode"]')).not.toBeNull()
    expect(button('Open Shortcuts…')).toBeDefined()

    // Stage 2 shortcut changes (remove Ctrl+N and remove Ctrl+O) and verify Modified 2 matches tree badges and footer.
    await act(async () => { button('Open Shortcuts…').click() })
    await act(async () => { button('Remove Ctrl+N').click() })
    const openRow = host.querySelector<HTMLElement>('tr[data-row="file.open:0"]')!
    await act(async () => { openRow.click() })
    await act(async () => { button('Remove Ctrl+O').click() })
    expect(host.textContent).toContain('2 shortcuts pending')
    expect(modified().textContent).toBe('Modified 2')

    // Toggle Modified filter while search "Environment" is still active: tree badge for Shortcuts stays 2.
    expect(modified().hasAttribute('data-plain')).toBe(true)
    expect(modified().querySelector('[data-icon="check"]')).toBeNull()
    await act(async () => { modified().click() })
    expect(modified().querySelector('[data-icon="check"]')).not.toBeNull()
    expect(host.querySelector('[data-page="environment.shortcuts"]')?.getAttribute('data-count')).toBe('2')

    // Clear search while Modified stays active: tree badge for Shortcuts still matches Modified 2.
    await act(async () => { button('Clear Search').click() })
    expect(host.querySelector('[data-page="environment.shortcuts"]')?.getAttribute('data-count')).toBe('2')
    expect(modified().textContent).toBe('Modified 2')
  })

  it('updates the description bar on row hover without re-rendering OptionsDialog', async () => {
    await mount()
    await vi.waitFor(() => expect(host.querySelectorAll('.options-form-row').length).toBeGreaterThan(2))
    const rows = [...host.querySelectorAll<HTMLElement>('.options-form-row')]
    const pageFormSpy = vi.spyOn(optionsFormModule, 'pageForm')

    await act(async () => { rows[1].dispatchEvent(new PointerEvent('pointerover', { bubbles: true })) })
    const secondLabel = rows[1].querySelector('.options-label')?.textContent?.trim()
    expect(host.querySelector('.options-description strong')?.textContent).toBe(secondLabel)

    await act(async () => { rows[2].dispatchEvent(new PointerEvent('pointerover', { bubbles: true })) })
    const thirdLabel = rows[2].querySelector('.options-label')?.textContent?.trim()
    expect(host.querySelector('.options-description strong')?.textContent).toBe(thirdLabel)

    // Hovering rows updates only OptionsDescriptionBar, never re-rendering OptionsDialog root.
    expect(pageFormSpy).not.toHaveBeenCalled()
    pageFormSpy.mockRestore()
  })
})
