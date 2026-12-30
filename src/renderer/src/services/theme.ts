import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import { hc_black, hc_light } from 'monaco-editor/editor/standalone/common/themes.js'
import type { VariaApi } from '../../../shared/contracts'
import { luminance } from '../../../shared/theme/color'
import { connectionAccent } from '../../../shared/theme/connection-colors'
import { defaultThemePreference } from '../../../shared/theme/format'
import { toMonacoTheme } from '../../../shared/theme/monaco'
import { builtinThemes } from '../../../shared/theme/palette'
import { colorKeys, cssVariable } from '../../../shared/theme/registry'
import { isResolvedTheme, resolveBuiltin } from '../../../shared/theme/resolve'
import type { ResolvedTheme, ThemeState, ThemeSummary, ThemeType } from '../../../shared/theme/types'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

export type ThemeApi = Pick<VariaApi, 'getThemeState' | 'reloadThemes' | 'openThemesFolder' | 'onThemeChanged'>
/** Where a validated theme is applied: the document and Monaco in the app, a fake in tests. */
export interface ThemeTarget {
  /** Returns a notice when part of the theme could not be applied; throws when nothing could be. */
  apply(theme: ResolvedTheme): string | void
  dispose?(): void
}
export interface ThemeServiceOptions {
  /** How long to wait for the main process before showing a built-in theme (milliseconds). */
  timeout?: number
  prefersDark?: () => boolean
}
type MonacoThemes = { editor: Pick<typeof Monaco.editor, 'defineTheme' | 'setTheme'> & {
  getEditors(): readonly { getModel(): unknown; getVisibleRanges(): readonly Pick<Monaco.Range, 'endLineNumber'>[] }[]
} }
/** Monaco's own per-line tokenizer, which its public types leave out. */
type TokenizedModel = Pick<Monaco.editor.ITextModel, 'getLineMaxColumn' | 'getOffsetAt'> & { readonly tokenization?: { forceTokenization?(line: number): void } }

const types: readonly ThemeType[] = ['dark', 'light']
const builtinSummaries: ThemeSummary[] = types.map(type => ({ ...builtinThemes[type], source: 'builtin', types: [type], usable: true, errors: 0, warnings: 0 }))
const systemPrefersDark = () => typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
const maxCachedAccents = 256

function isThemeState(value: unknown): value is ThemeState {
  if (typeof value !== 'object' || value === null) return false
  const state = value as Partial<Record<keyof ThemeState, unknown>>
  const text = (entry: unknown, key: string) => typeof (entry as Record<string, unknown>)[key] === 'string'
  return Number.isSafeInteger(state.revision) && Number.isSafeInteger(state.noticeId) && typeof state.fallback === 'boolean' && Number.isSafeInteger(state.problemsOmitted)
    && (state.modeChoiceId === undefined || Number.isSafeInteger(state.modeChoiceId))
    && (state.notice === undefined || typeof state.notice === 'string') && isResolvedTheme(state.active)
    && Array.isArray(state.problems) && state.problems.every(problem => typeof problem === 'object' && problem !== null && text(problem, 'file') && text(problem, 'path') && text(problem, 'message'))
}
function fallbackState(type: ThemeType, notice?: string): ThemeState {
  return { revision: -1, preference: defaultThemePreference, active: resolveBuiltin(type), fallback: false, themes: builtinSummaries, problems: [], problemsOmitted: 0, ...(notice ? { notice } : {}), noticeId: -1 }
}
const withNotice = (state: ThemeState, notice: string): ThemeState => ({ ...state, notice: state.notice ? state.notice + ' ' + notice : notice })

/**
 * The active theme in the renderer. Main resolves themes; this re-validates each state, applies it through the target,
 * and only then publishes it, so subscribers (Dockview, connection accents, the notice) never see an unapplied theme.
 * While the theme picker previews a theme, the snapshot is main's state with that theme as `active`.
 */
export class ThemeService extends SnapshotStore<ThemeState> implements Disposable {
  private accents = new Map<string, string | undefined>()
  /** Accents depend only on the shown theme, which a preview changes without a new revision. */
  private accentTheme: ResolvedTheme
  /** Main's state while a preview is shown. */
  private real?: ThemeState
  private disposed = false

  /** Resolves once a theme has been applied: main's state, or a built-in when main does not answer in time. */
  static async create(api: ThemeApi, target: ThemeTarget, options: ThemeServiceOptions = {}): Promise<ThemeService> {
    const early: unknown[] = []
    let service: ThemeService | undefined, unsubscribe = () => {}
    try { unsubscribe = api.onThemeChanged(state => { if (service) service.receive(state); else early.push(state) }) } catch (error) { onUnexpectedError(error) }
    const request = Promise.resolve().then(() => api.getThemeState())
    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      request.then(result => result.ok ? { state: result.value as unknown } : { error: new Error(result.error) }).catch((error: unknown) => ({ error })),
      new Promise<{ error: Error }>(resolve => { timer = setTimeout(() => resolve({ error: new Error('The main process did not send the theme in time.') }), options.timeout ?? 3000) })
    ])
    clearTimeout(timer)
    let initial: ThemeState
    if ('state' in outcome && isThemeState(outcome.state)) initial = outcome.state
    else {
      const error = 'error' in outcome ? outcome.error : new Error('The main process sent an invalid theme.')
      // prefers-color-scheme follows the themeSource main sets before creating the window.
      const system: ThemeType = (options.prefersDark ?? systemPrefersDark)() ? 'dark' : 'light'
      // A main process without theme handlers never sets themeSource, so the OS preference says nothing about the
      // app's mode; the default preference keeps today's look.
      if (error instanceof Error && error.message.includes('No handler registered')) initial = fallbackState(defaultThemePreference.mode === 'system' ? system : defaultThemePreference.mode)
      else {
        onUnexpectedError(error)
        initial = fallbackState(system, `Theme settings could not be loaded, so ${builtinThemes[system].name} is shown. Use Reload to try again.`)
      }
    }
    const created = new ThemeService(api, target, initial, unsubscribe)
    service = created
    for (const state of early) created.receive(state)
    // A reply that missed the timeout is still newer than the fallback (revision -1).
    if (!('state' in outcome)) void request.then(result => { if (result?.ok) created.receive(result.value) }).catch(() => {})
    return created
  }

  private constructor(private readonly api: ThemeApi, private readonly target: ThemeTarget, initial: ThemeState, private readonly unsubscribe: () => void) {
    super(initial)
    this.accentTheme = initial.active
    const applied = this.apply(initial.active)
    if (applied.ok) { if (applied.notice) this.publish(withNotice(initial, applied.notice)) }
    else if (initial.revision >= 0) {
      const fallback = fallbackState(initial.active.type, `The theme could not be applied, so ${builtinThemes[initial.active.type].name} is shown.`)
      if (this.apply(fallback.active).ok) this.publish(fallback)
    }
  }

  /** Main's state, without any preview. */
  get state(): ThemeState { return this.real ?? this.getSnapshot() }

  /** Applies a state from main if it is newer and valid; otherwise the current theme stays. During a preview it is only stored. */
  receive(state: unknown): void {
    if (this.disposed) return
    const revision = typeof state === 'object' && state !== null ? (state as { revision?: unknown }).revision : undefined
    if (typeof revision === 'number' && revision <= this.getSnapshot().revision) return
    if (!isThemeState(state)) { onUnexpectedError(new Error('Ignored an invalid theme state from the main process.')); return }
    if (this.real) {
      this.real = state
      this.publish({ ...state, active: this.getSnapshot().active })
      return
    }
    const applied = this.apply(state.active, this.getSnapshot().active)
    if (applied.ok) this.publish(applied.notice ? withNotice(state, applied.notice) : state)
  }

  /**
   * Shows a theme main resolved for the picker without choosing it. The revision stays, so the theme notice keeps its
   * dismissal, and main's later states are stored until `endPreview` applies them.
   */
  preview(theme: unknown): void {
    if (this.disposed) return
    if (!isResolvedTheme(theme)) { onUnexpectedError(new Error('Ignored an invalid preview theme from the main process.')); return }
    const real = this.state
    if (!this.apply(theme, this.getSnapshot().active).ok) return
    this.real = real
    this.publish({ ...real, active: theme })
  }

  /** Shows main's state again. */
  endPreview(): void {
    const real = this.real
    if (!real || this.disposed) return
    this.real = undefined
    const applied = this.apply(real.active, this.getSnapshot().active)
    // When main's theme cannot be applied the preview stays on screen, so the snapshot says so.
    if (!applied.ok) this.publish({ ...real, active: this.getSnapshot().active })
    // A state applied before the preview already carries its notice.
    else this.publish(applied.notice && !real.notice?.includes(applied.notice) ? withNotice(real, applied.notice) : real)
  }

  /** The CSS color for a stored connection color; presets follow the theme through their variable. */
  accent = (stored: string | undefined): string | undefined => {
    if (!stored) return undefined
    const { active } = this.getSnapshot()
    if (active !== this.accentTheme || this.accents.size >= maxCachedAccents) { this.accents.clear(); this.accentTheme = active }
    if (!this.accents.has(stored)) this.accents.set(stored, connectionAccent(stored, active))
    return this.accents.get(stored)
  }

  async reload(): Promise<ThemeState> {
    const result = await this.api.reloadThemes()
    if (!result.ok) throw new Error(result.error)
    this.receive(result.value)
    return this.state
  }
  async openFolder(): Promise<void> {
    const result = await this.api.openThemesFolder()
    if (!result.ok) throw new Error(result.error)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe()
    this.target.dispose?.()
    this.clearListeners()
  }

  private apply(theme: ResolvedTheme, previous?: ResolvedTheme): { ok: boolean; notice?: string } {
    try { return { ok: true, notice: this.target.apply(theme) || undefined } } catch (error) {
      onUnexpectedError(error)
      // A partial apply would mix two themes; put the previous one back.
      if (previous) try { this.target.apply(previous) } catch (restore) { onUnexpectedError(restore) }
      return { ok: false }
    }
  }
}

/** The background forced colors paint (`Canvas`), as computed CSS: `rgb(…)`. It need not match the theme's mode. */
function systemCanvas(): string {
  const probe = document.createElement('div')
  probe.style.cssText = 'display: none; forced-color-adjust: none; background-color: Canvas'
  document.body.append(probe)
  const color = getComputedStyle(probe).backgroundColor
  probe.remove()
  return color
}
/** Monaco's high-contrast palette for a computed background color, dark when it cannot be read. */
export function highContrastBase(canvas: string): 'hc-light' | 'hc-black' {
  const [r, g, b] = (canvas.match(/[\d.]+/g) ?? []).map(Number)
  return b !== undefined && luminance({ r, g, b, a: 255 }) > 0.18 ? 'hc-light' : 'hc-black'
}

export interface ThemeEnvironment {
  readonly forcedColors: MediaQueryList
  /** Chromium flips it with the forced palette, so a switch from a dark contrast theme to a light one is seen too. */
  readonly darkScheme: MediaQueryList
  readonly canvas: () => string
}
const browserEnvironment = (): ThemeEnvironment => ({ forcedColors: matchMedia('(forced-colors: active)'), darkScheme: matchMedia('(prefers-color-scheme: dark)'), canvas: systemCanvas })

/** Applies themes to the document root (CSSOM only) and to Monaco's `varia` theme. */
export function domThemeTarget(monaco: MonacoThemes, root: HTMLElement = document.documentElement, { forcedColors, darkScheme, canvas }: ThemeEnvironment = browserEnvironment()): ThemeTarget {
  let current: ResolvedTheme | undefined
  // Every editor asks for `varia` when it opens, so in forced colors that name holds the high-contrast palette: an editor
  // opened then would otherwise bring the theme's own colors back.
  const define = (theme: ResolvedTheme) => {
    if (!forcedColors.matches) return monaco.editor.defineTheme('varia', toMonacoTheme(theme))
    const base = highContrastBase(canvas())
    monaco.editor.defineTheme('varia', { base, inherit: true, rules: [], colors: {} })
    // Options previews in dialog windows inherit the same palette, including Monaco's SQL-specific string and function colors.
    const palette = base === 'hc-light' ? hc_light : hc_black
    const colors = new Map(palette.rules.map(rule => [rule.token, rule.foreground]))
    for (const [part, token] of Object.entries({ kw: 'keyword', fn: 'predefined', str: 'string', num: 'number', cm: 'comment', op: 'operator', delimiter: 'delimiter' })) {
      const color = colors.get(token + '.sql') ?? colors.get(token)
      root.style.setProperty('--hc-sql-' + part, color ? '#' + color : 'CanvasText')
    }
  }
  // Monaco can leave popout lines plain until idle. Forcing a line scans from the start of the model, so cap
  // both the line count and the text to scan when a long script is scrolled or folded.
  const show = () => {
    monaco.editor.setTheme('varia')
    for (const editor of monaco.editor.getEditors()) {
      const model = editor.getModel() as TokenizedModel | null
      if (!model?.tokenization?.forceTokenization) continue
      let through = 1
      for (const { endLineNumber: line } of editor.getVisibleRanges()) {
        if (line > 500 || model.getOffsetAt({ lineNumber: line, column: model.getLineMaxColumn(line) }) > 64 * 1024) break
        through = line
      }
      model.tokenization.forceTokenization(through)
    }
  }
  // Monaco itself switches to a built-in theme when forced colors begin or end, by its last theme's mode instead of the system's.
  const systemChanged = () => {
    if (!current) return
    try { define(current) } catch (error) { onUnexpectedError(error); return }
    show()
  }
  const schemeChanged = () => { if (forcedColors.matches) systemChanged() }
  forcedColors.addEventListener('change', systemChanged)
  darkScheme.addEventListener('change', schemeChanged)
  return {
    apply(theme) {
      // Variable names come from the registry, never from the payload.
      for (const key of colorKeys) root.style.setProperty(cssVariable(key), theme.colors[key])
      root.style.colorScheme = theme.type
      root.dataset.themeType = theme.type
      current = theme
      try { define(theme) } catch (error) {
        onUnexpectedError(error)
        return 'The SQL editor could not use this theme and keeps its previous colors.'
      }
      show()
    },
    dispose() {
      forcedColors.removeEventListener('change', systemChanged)
      darkScheme.removeEventListener('change', schemeChanged)
    }
  }
}
