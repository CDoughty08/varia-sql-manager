import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiResult } from '../src/shared/contracts'
import { contrast, hexColor } from '../src/shared/theme/color'
import { connectionAccent, connectionAccentSurfaces, connectionPickerColor } from '../src/shared/theme/connection-colors'
import { defaultThemePreference } from '../src/shared/theme/format'
import { colorKeys, cssVariable } from '../src/shared/theme/registry'
import { resolveBuiltin } from '../src/shared/theme/resolve'
import type { ResolvedTheme, ThemeState, ThemeType } from '../src/shared/theme/types'
import { domThemeTarget, highContrastBase, ThemeService, type ThemeApi, type ThemeTarget } from '../src/renderer/src/services/theme'

vi.mock('../src/shared/theme/connection-colors', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/shared/theme/connection-colors')>()
  return { ...actual, connectionAccent: vi.fn(actual.connectionAccent) }
})

const state = (revision: number, type: ThemeType = 'dark', patch: Partial<ThemeState> = {}): ThemeState =>
  ({ revision, preference: defaultThemePreference, active: resolveBuiltin(type), fallback: false, themes: [], problems: [], problemsOmitted: 0, noticeId: 0, ...patch })
const ok = <T>(value: T): ApiResult<T> => ({ ok: true, value })
const noHandler = () => new Error("Error invoking remote method 'varia:theme-state': Error: No handler registered for 'varia:theme-state'")
function fakeApi(initial: () => Promise<ApiResult<ThemeState>> = async () => ok(state(1))) {
  let listener: ((value: ThemeState) => void) | undefined
  const api = {
    getThemeState: vi.fn(initial),
    reloadThemes: vi.fn<ThemeApi['reloadThemes']>(async () => ok(state(9, 'light'))),
    openThemesFolder: vi.fn<ThemeApi['openThemesFolder']>(async () => ok(undefined)),
    onThemeChanged: vi.fn((callback: (value: ThemeState) => void) => { listener = callback; return () => { listener = undefined } })
  } satisfies ThemeApi
  return { api, push: (value: unknown) => listener?.(value as ThemeState), subscribed: () => !!listener }
}
function fakeTarget(apply: (theme: ResolvedTheme) => string | void = () => {}) {
  const applied: ResolvedTheme[] = []
  const target = { apply: vi.fn((theme: ResolvedTheme) => { applied.push(theme); return apply(theme) }), dispose: vi.fn() } satisfies ThemeTarget
  return { target, applied }
}
let errors: ReturnType<typeof vi.spyOn>
beforeEach(() => { errors = vi.spyOn(console, 'error').mockImplementation(() => {}); vi.mocked(connectionAccent).mockClear() })
afterEach(() => { errors.mockRestore(); vi.useRealTimers() })

describe('ThemeService', () => {
  it('applies the state from main before it resolves', async () => {
    const { api } = fakeApi(), { target, applied } = fakeTarget()
    const service = await ThemeService.create(api, target)
    expect(applied.map(theme => theme.id)).toEqual(['varia-dark'])
    expect(service.getSnapshot().revision).toBe(1)
    expect(errors).not.toHaveBeenCalled()
  })
  it('ignores stale revisions, including ones pushed while the first request is pending', async () => {
    let answer!: (value: ApiResult<ThemeState>) => void
    const { api, push } = fakeApi(() => new Promise(resolve => { answer = resolve })), { target, applied } = fakeTarget()
    const created = ThemeService.create(api, target)
    await Promise.resolve()
    push(state(5, 'light'))
    answer(ok(state(4)))
    const service = await created
    expect(service.getSnapshot().revision).toBe(5)
    expect(service.getSnapshot().active.type).toBe('light')
    const published = vi.fn()
    service.subscribe(published)
    push(state(5, 'dark')); push(state(3, 'dark'))
    expect(service.getSnapshot().active.type).toBe('light')
    push(state(6, 'dark'))
    expect(service.getSnapshot().active.type).toBe('dark')
    expect(published).toHaveBeenCalledTimes(1)
    expect(applied.map(theme => theme.type)).toEqual(['dark', 'light', 'dark'])
  })
  it('rejects an invalid payload and keeps the previous theme', async () => {
    const { api, push } = fakeApi(), { target, applied } = fakeTarget()
    const service = await ThemeService.create(api, target)
    const light = resolveBuiltin('light')
    const invalid = [
      { ...state(2, 'light'), active: { ...light, colors: { ...light.colors, 'focusBorder': 'red;}body{display:none' } } },
      { ...state(3, 'light'), active: { ...light, colors: { ...light.colors, 'editor.background': undefined } } },
      { ...state(4, 'light'), active: { ...light, syntax: { ...light.syntax, string: { foreground: '#ff000080', fontStyle: '' } } } },
      { ...state(5, 'light'), problems: [{ file: 'x.json', path: '', message: { toString: () => 'object' } }] },
      { ...state(6, 'light'), revision: '7' },
      { ...state(7, 'light'), noticeId: undefined },
      { ...state(8, 'light'), modeChoiceId: '9' },
      null
    ]
    for (const payload of invalid) push(payload)
    expect(applied).toHaveLength(1)
    expect(service.getSnapshot().revision).toBe(1)
    expect(errors).toHaveBeenCalledTimes(invalid.length)
  })
  it('restores the previous theme when applying fails, and reports a partial apply', async () => {
    const { api, push } = fakeApi()
    const { target, applied } = fakeTarget(theme => { if (theme.type === 'light') throw new Error('CSSOM failure') })
    const service = await ThemeService.create(api, target)
    push(state(2, 'light'))
    expect(applied.map(theme => theme.type)).toEqual(['dark', 'light', 'dark'])
    expect(service.getSnapshot().revision).toBe(1)
    const partial = await ThemeService.create(fakeApi().api, fakeTarget(() => 'The SQL editor kept its colors.').target)
    expect(partial.getSnapshot().notice).toBe('The SQL editor kept its colors.')
  })
  it('falls back to a built-in by prefers-color-scheme when main does not answer in time, then applies the late answer', async () => {
    let answer!: (value: ApiResult<ThemeState>) => void
    const { api } = fakeApi(() => new Promise(resolve => { answer = resolve })), { target, applied } = fakeTarget()
    const service = await ThemeService.create(api, target, { timeout: 5, prefersDark: () => false })
    expect(service.getSnapshot()).toMatchObject({ revision: -1, fallback: false, active: { id: 'varia-light', type: 'light' } })
    expect(service.getSnapshot().notice).toMatch(/could not be loaded.*Varia Light/)
    answer(ok(state(0, 'dark')))
    await vi.waitFor(() => expect(service.getSnapshot().revision).toBe(0))
    expect(applied.map(theme => theme.type)).toEqual(['light', 'dark'])
  })
  it('falls back the same way when main reports an error', async () => {
    const service = await ThemeService.create(fakeApi(async () => ({ ok: false, error: 'boom' })).api, fakeTarget().target, { prefersDark: () => true })
    expect(service.getSnapshot()).toMatchObject({ revision: -1, active: { id: 'varia-dark' } })
    expect(service.getSnapshot().notice).toContain('Varia Dark')
    const garbage = await ThemeService.create(fakeApi(async () => ok({ revision: 1 } as unknown as ThemeState)).api, fakeTarget().target, { prefersDark: () => true })
    expect(garbage.getSnapshot().revision).toBe(-1)
  })
  it('shows the default theme without a notice when main has no theme handlers', async () => {
    const service = await ThemeService.create(fakeApi(async () => { throw noHandler() }).api, fakeTarget().target, { prefersDark: () => false })
    expect(service.getSnapshot()).toMatchObject({ revision: -1, fallback: false, active: { id: 'varia-dark' }, problems: [] })
    expect(service.getSnapshot().notice).toBeUndefined()
    expect(service.getSnapshot().themes.map(theme => theme.id)).toEqual(['varia-dark', 'varia-light'])
  })
  it('falls back to a built-in when the first theme cannot be applied', async () => {
    const { target, applied } = fakeTarget(theme => { if (theme.id === 'harbor') throw new Error('broken') })
    const harbor = { ...resolveBuiltin('dark'), id: 'harbor', name: 'Harbor' }
    const service = await ThemeService.create(fakeApi(async () => ok(state(3, 'dark', { active: harbor }))).api, target)
    expect(applied.map(theme => theme.id)).toEqual(['harbor', 'varia-dark'])
    expect(service.getSnapshot()).toMatchObject({ revision: -1, active: { id: 'varia-dark' } })
    expect(service.getSnapshot().notice).toContain('could not be applied')
  })
  it('turns presets into theme variables and custom colors into readable accents, cached per shown theme', async () => {
    const { api, push } = fakeApi()
    const service = await ThemeService.create(api, fakeTarget().target)
    expect(service.accent('#e66b73')).toBe('var(--varia-connection-red)')
    expect(service.accent('#E66B73')).toBe('var(--varia-connection-red)')
    expect(service.accent('#71a7df')).toBe('var(--varia-connection-blue)')
    expect(service.accent(undefined)).toBeUndefined()
    expect(service.accent('')).toBeUndefined()
    expect(service.accent('not a color')).toBeUndefined()
    const dark = service.accent('#202020')!
    expect(dark).toMatch(/^#[0-9a-f]{6}$/)
    for (const surface of connectionAccentSurfaces) expect(contrast(hexColor(dark), hexColor(resolveBuiltin('dark').colors[surface]))).toBeGreaterThanOrEqual(3)
    const calls = vi.mocked(connectionAccent).mock.calls.length
    expect(service.accent('#202020')).toBe(dark)
    expect(vi.mocked(connectionAccent).mock.calls.length).toBe(calls)
    push(state(2, 'light'))
    expect(service.accent('#202020')).toBe('#202020')
    expect(vi.mocked(connectionAccent).mock.calls.length).toBe(calls + 1)
  })
  it('shows presets in the color picker as the active theme paints them, without changing what is stored', () => {
    const dark = resolveBuiltin('dark'), light = resolveBuiltin('light')
    expect(connectionPickerColor('#e66b73', dark)).toBe(dark.colors['connection.red'])
    expect(connectionPickerColor('#e66b73', light)).toBe(light.colors['connection.red'])
    expect(connectionPickerColor(undefined, light)).toBe(light.colors['connection.default'])
    expect(connectionPickerColor('not a color', dark)).toBe(dark.colors['connection.default'])
    expect(connectionPickerColor('#202020', light)).toBe('#202020')
    expect(connectionPickerColor('#e66b7380', light)).toBe('#e66b73')
  })
  it('reloads through main and stops listening when disposed', async () => {
    const { api, subscribed } = fakeApi(), { target, applied } = fakeTarget()
    const service = await ThemeService.create(api, target)
    await service.reload()
    expect(service.getSnapshot()).toMatchObject({ revision: 9, active: { type: 'light' } })
    api.reloadThemes.mockResolvedValueOnce({ ok: false, error: 'Themes folder is unreadable.' })
    await expect(service.reload()).rejects.toThrow('Themes folder is unreadable.')
    api.openThemesFolder.mockResolvedValueOnce({ ok: false, error: 'No file manager.' })
    await expect(service.openFolder()).rejects.toThrow('No file manager.')
    service.dispose()
    expect(subscribed()).toBe(false)
    expect(target.dispose).toHaveBeenCalledOnce()
    service.receive(state(10, 'dark'))
    expect(applied).toHaveLength(2)
  })
})

describe('domThemeTarget', () => {
  function fakeDom(forced = false, visibleLines: number[] = [1], charsPerLine = 30) {
    const properties = new Map<string, string>(), system = { canvas: 'rgb(0, 0, 0)' }
    const root = { style: { setProperty: vi.fn((name: string, value: string) => { properties.set(name, value) }), colorScheme: '' }, dataset: {} as Record<string, string> }
    const fakeMedia = (matches: boolean) => {
      const listeners = new Set<() => void>()
      return { matches, listeners, addEventListener: (_: string, listener: () => void) => { listeners.add(listener) }, removeEventListener: (_: string, listener: () => void) => { listeners.delete(listener) }, change: () => { for (const listener of listeners) listener() } }
    }
    const media = fakeMedia(forced), scheme = fakeMedia(false)
    const forceTokenization = vi.fn(), model = { tokenization: { forceTokenization }, getLineMaxColumn: () => charsPerLine + 1,
      // Monaco uses one-based positions. Each preceding line ends in CRLF.
      getOffsetAt: ({ lineNumber, column }: { lineNumber: number; column: number }) => (lineNumber - 1) * (charsPerLine + 2) + column - 1 }
    const getVisibleRanges = () => visibleLines.map(endLineNumber => ({ endLineNumber }))
    const monaco = { editor: { defineTheme: vi.fn(), setTheme: vi.fn(), getEditors: () => [{ getModel: () => model, getVisibleRanges }, { getModel: () => null, getVisibleRanges }] } }
    const target = domThemeTarget(monaco, root as unknown as HTMLElement, { forcedColors: media as unknown as MediaQueryList, darkScheme: scheme as unknown as MediaQueryList, canvas: () => system.canvas })
    return { properties, root, media, scheme, system, monaco, target, forceTokenization }
  }
  it('sets one variable per registry key, never names from the payload', () => {
    const { properties, root, target, monaco } = fakeDom()
    const light = resolveBuiltin('light')
    target.apply({ ...light, colors: { ...light.colors, '--evil': 'url(x)', 'constructor': '#000000' } as ResolvedTheme['colors'] })
    expect([...properties.keys()]).toEqual(colorKeys.map(cssVariable))
    for (const key of colorKeys) expect(properties.get(cssVariable(key))).toBe(light.colors[key])
    expect(root.style.colorScheme).toBe('light')
    expect(root.dataset.themeType).toBe('light')
    expect(monaco.editor.defineTheme).toHaveBeenCalledWith('varia', expect.objectContaining({ base: 'vs', inherit: true }))
    expect(monaco.editor.setTheme).toHaveBeenCalledWith('varia')
  })
  it.each([
    { visible: [1], chars: 30, through: 1 },
    { visible: [3], chars: 30, through: 3 },
    { visible: [10, 500], chars: 30, through: 500 },
    { visible: [3, 501], chars: 30, through: 3 },
    { visible: [64, 100], chars: 1022, through: 64 },
    { visible: [2], chars: 32767, through: 2 },
    { visible: [2], chars: 32768, through: 1 },
    { visible: [501], chars: 30, through: 1 },
    { visible: [10], chars: 100000, through: 1 },
    { visible: [], chars: 30, through: 1 }
  ])('tokenizes a bounded visible prefix right after a switch ($visible, $chars characters per line)', ({ visible, chars, through }) => {
    const { monaco, target, forceTokenization } = fakeDom(false, visible, chars)
    target.apply(resolveBuiltin('light'))
    expect(forceTokenization.mock.calls).toEqual([[through]])
    expect(forceTokenization.mock.invocationCallOrder[0]).toBeGreaterThan(monaco.editor.setTheme.mock.invocationCallOrder[0]!)
  })
  it('gives Monaco the high-contrast palette of the system background in forced colors, whatever the theme, and the theme again afterwards', () => {
    const { media, scheme, system, monaco, target, properties } = fakeDom(true)
    const preview = () => ['kw', 'fn', 'str', 'num', 'cm', 'op', 'delimiter'].map(token => properties.get('--hc-sql-' + token)?.toUpperCase())
    const last = () => monaco.editor.defineTheme.mock.lastCall as unknown as [string, { base: string; rules: unknown[] }]
    system.canvas = 'rgb(255, 255, 255)'
    target.apply(resolveBuiltin('dark'))
    // Under the name every editor opens with, so none brings the theme's own colors back.
    expect(last()).toEqual(['varia', { base: 'hc-light', inherit: true, rules: [], colors: {} }])
    expect(preview()).toEqual(['#0000FF', '#C700C7', '#B5200D', '#098658', '#008000', '#778899', '#000000'])
    expect(monaco.editor.setTheme).toHaveBeenLastCalledWith('varia')
    // Another contrast theme flips the color scheme while forced colors stay on.
    system.canvas = 'rgb(32, 32, 32)'
    scheme.change()
    expect(last()[1].base).toBe('hc-black')
    expect(preview()).toEqual(['#569CD6', '#FF00FF', '#FF0000', '#FFFFFF', '#608B4E', '#778899', '#FFFF00'])
    media.matches = false
    media.change()
    expect(last()).toEqual(['varia', expect.objectContaining({ base: 'vs-dark' })])
    const calls = monaco.editor.defineTheme.mock.calls.length
    scheme.change()
    expect(monaco.editor.defineTheme).toHaveBeenCalledTimes(calls)
    target.dispose?.()
    expect(media.listeners.size + scheme.listeners.size).toBe(0)
  })
  it('reads how light a computed system background is', () => {
    expect(['rgb(255, 255, 255)', 'rgb(255, 250, 239)', 'rgb(45, 50, 54)', 'rgba(0, 0, 0, 0)', ''].map(highContrastBase)).toEqual(['hc-light', 'hc-light', 'hc-black', 'hc-black', 'hc-black'])
  })
  it('keeps the CSS and reports a notice when Monaco rejects the theme', () => {
    const { properties, monaco, target } = fakeDom()
    monaco.editor.defineTheme.mockImplementation(() => { throw new Error('bad theme') })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(target.apply(resolveBuiltin('dark'))).toMatch(/SQL editor/)
    expect(properties.size).toBe(colorKeys.length)
    expect(monaco.editor.setTheme).not.toHaveBeenCalled()
    errors.mockRestore()
  })
})
