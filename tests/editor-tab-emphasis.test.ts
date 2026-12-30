// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultSettings, settingDef, settingDefs, settingKeys } from '../src/shared/settings/catalog'
import type { EnumSettingDef } from '../src/shared/settings/types'
import { valueSchema } from '../src/shared/settings/schema'
import { connectionAccent, connectionPresets } from '../src/shared/theme/connection-colors'
import { alpha, composite, contrast, hexColor } from '../src/shared/theme/color'
import { parseThemeSource } from '../src/shared/theme/format'
import { resolveBuiltin, resolveTheme } from '../src/shared/theme/resolve'
import {
  activeTabEmphasisValues,
  activeTabTitleContrast,
  calmTabAccentSwatches,
  defaultInactiveTabOpacity,
  defaultTabCustomColor,
  tabEmphasisInputFromSettings,
  tabEmphasisPresentation,
  tabStyleSpecs,
  tabWashMixContrast,
  worstCaseProdRedHex
} from '../src/shared/theme/tab-emphasis'
import type { ResolvedTheme } from '../src/shared/theme/types'
import { ShortcutsProvider } from '../src/renderer/src/core/ShortcutsContext'
import { createFakeShortcutsService } from '../src/renderer/src/core/ShortcutsService.fake'
import { SnapshotStore } from '../src/renderer/src/core/store'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { DocumentTab } from '../src/renderer/src/editor-groups/SqlDocumentTab'
import { PaneWindowContext } from '../src/renderer/src/editor-groups/WorkbenchEditorArea'
import EditorTabOptionsPreview from '../src/renderer/src/settings/EditorTabOptionsPreview'
import OptionsDialog from '../src/renderer/src/settings/OptionsDialog'
import { draftFrom } from '../src/renderer/src/settings/options-form'
import { stylesheetRules } from './fixtures/css-rules'
import { workbenchFixture } from './fixtures/workbench'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function loadAllThemes(): ResolvedTheme[] {
  const themes: ResolvedTheme[] = [resolveBuiltin('dark'), resolveBuiltin('light')]
  const examplesDir = join(process.cwd(), 'docs', 'themes', 'examples')
  for (const entry of readdirSync(examplesDir).filter(name => name.endsWith('.json'))) {
    const raw = readFileSync(join(examplesDir, entry))
    const parsed = parseThemeSource(raw, entry).theme!
    for (const type of parsed.type === 'dual' ? (['dark', 'light'] as const) : [parsed.type]) {
      themes.push(resolveTheme([parsed], type).theme)
    }
  }
  return themes
}

function testWorkbench(fx: ReturnType<typeof workbenchFixture>): Workbench {
  const tabRename = new SnapshotStore({ id: '' })
  const themeStore = new SnapshotStore(fx.theme.state)
  return {
    ...fx,
    tabRename,
    theme: {
      ...fx.theme,
      getSnapshot: () => themeStore.getSnapshot(),
      subscribe: themeStore.subscribe,
      accent: (color: string | undefined) => connectionAccent(color, themeStore.getSnapshot().active)
    }
  } as unknown as Workbench
}

function makeDockviewHeaderProps(id: string): IDockviewPanelHeaderProps {
  return {
    api: {
      id,
      onDidActiveChange: () => ({ dispose: () => {} }),
      onDidVisibilityChange: () => ({ dispose: () => {} }),
      onDidLocationChange: () => ({ dispose: () => {} }),
      setActive: () => {}
    },
    containerApi: {
      getPanel: () => undefined,
      activePanel: undefined,
      onDidLayoutChange: () => ({ dispose: () => {} })
    },
    params: {}
  } as unknown as IDockviewPanelHeaderProps
}

describe('editor tab dialect icons & active emphasis (QOL-05b)', () => {
  const roots: Root[] = []
  const containers: HTMLElement[] = []

  beforeEach(() => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      cb(performance.now())
      return 1
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
  })

  afterEach(() => {
    for (const root of roots) {
      act(() => { root.unmount() })
    }
    roots.length = 0
    for (const el of containers) el.remove()
    containers.length = 0
    vi.restoreAllMocks()
  })

  function mount(node: React.ReactElement): HTMLElement {
    const host = document.createElement('div')
    document.body.append(host)
    containers.push(host)
    const root = createRoot(host)
    roots.push(root)
    act(() => { root.render(node) })
    return host
  }

  describe('WCAG contrast across wash opacities (0%..30%)', () => {
    const themes = loadAllThemes()

    it('keeps active tab title contrast >= 4.5:1 up to 30% activeWashOpacity in built-in and example themes (including worst-case PROD red #e05252)', () => {
      const presetColors = connectionPresets.map(preset => preset.stored)
      const customColors = calmTabAccentSwatches.map(swatch => swatch.hex)

      for (const theme of themes) {
        const accents = [
          worstCaseProdRedHex,
          theme.colors['tab.activeBorderTop'],
          ...presetColors,
          ...customColors
        ]
        for (const tintHex of accents) {
          for (const washPct of [0, 13, 30]) {
            const minRatio = activeTabTitleContrast(theme, tintHex, washPct)
            expect(
              minRatio,
              `${theme.id} (${theme.type}) tint=${tintHex} wash=${washPct}% active tab title contrast`
            ).toBeGreaterThanOrEqual(4.5)
          }
        }
      }
    })

    it('keeps active tab title/secondary foreground (tab.activeForeground) >= 4.5:1 across all swatches & presets up to 30% wash, unfocused split foreground >= 4.5:1 at 0% wash, and dialect icons >= 3.0:1', () => {
      const presetColors = connectionPresets.map(preset => preset.stored)
      const customColors = calmTabAccentSwatches.map(swatch => swatch.hex)

      for (const theme of themes) {
        const editorBg = theme.colors['editor.background']
        const surfaces = [theme.colors['documentTabs.activeBackground'], theme.colors['documentTabs.elevatedBackground']]
        const unfocusedFg = theme.colors['tab.unfocusedActiveForeground']
        const iconTokens = [
          theme.colors['documentTabs.tsqlIconForeground'],
          theme.colors['documentTabs.bigqueryIconForeground'],
          theme.colors['documentTabs.crossEngineIconForeground']
        ]
        const accents = [
          worstCaseProdRedHex,
          theme.colors['tab.activeBorderTop'],
          ...presetColors,
          ...customColors
        ]

        for (const surface of surfaces) {
          // Unfocused split tabs (muted / minimal) keep opacity: 1 and wash: 0 over opaque surfaces.
          const unfocusedRatio = tabWashMixContrast(unfocusedFg, surface, worstCaseProdRedHex, 0, editorBg)
          expect(
            unfocusedRatio,
            `${theme.id} unfocused split active foreground contrast on surface=${surface}`
          ).toBeGreaterThanOrEqual(4.5)

          for (const tintHex of accents) {
            for (const washPct of [0, 13, 30]) {
              for (const iconFg of iconTokens) {
                const iconRatio = tabWashMixContrast(iconFg, surface, tintHex, washPct, editorBg)
                expect(
                  iconRatio,
                  `${theme.id} dialect icon ${iconFg} tint=${tintHex} wash=${washPct}% contrast`
                ).toBeGreaterThanOrEqual(3.0)
              }
            }
          }
        }
      }
    })

    it('keeps the name, session and environment of an inactive tab >= 4.5:1 in the built-in themes, at the default, in every style, and hovered', () => {
      const opacities = new Set([defaultSettings['textEditor.editorTab.inactiveTabOpacity'], ...Object.values(tabStyleSpecs).map(spec => spec.inactiveOp)])
      const styles = readFileSync('src/renderer/src/styles.css', 'utf8')
      expect(Number(/--tab-inactive-opacity: ([\d.]+);/.exec(styles)?.[1])).toBe(defaultInactiveTabOpacity / 100)
      // A hovered tab's fill, name color and least opacity, as styles.css sets them.
      const hovered = /\.query-tab:not\(\.active\):hover \{ background: var\(--varia-([\w-]+)\); color: var\(--varia-([\w-]+)\); opacity: max\(([\d.]+), var\(--tab-inactive-opacity\)\)/.exec(styles)
      expect(hovered).not.toBeNull()
      const [hoverFill, hoverText] = hovered!.slice(1).map(token => token.replace('-', '.')) as [string, string], hoverOpacity = Number(hovered![3]) * 100
      // On a pinned or hovered tab, whose fill is not the strip's, the session number takes the name's color.
      expect(styles).toMatch(/\.query-tab:not\(\.active\):is\(\[data-pinned\], :hover\) \.tab-sid, \.query-tab:not\(\.active\):is\(\[data-pinned\], :hover\) \.tab-multi-summary \{ color: inherit; \}/)
      for (const theme of [resolveBuiltin('dark'), resolveBuiltin('light')]) {
        const color = (token: string) => hexColor((theme.colors as Record<string, string>)[token])
        const strip = color('documentTabs.background')
        for (const opacity of opacities) {
          // The whole tab fades over the strip: its text, and the fill below that text.
          const ratio = (opacity: number, text: string, ...fills: string[]) => {
            const fill = fills.reduce((below, token) => composite(color(token), below), strip)
            const faded = (layer: typeof fill) => composite(alpha(layer, opacity), strip)
            return contrast(faded(composite(color(text), fill)), faded(fill))
          }
          const pairs: [string, ...string[]][] = [
            ['documentTabs.inactiveForeground'],
            ['list.inactiveSelectionForeground', 'list.inactiveSelectionBackground'],
            ...['critical', 'info', 'neutral'].map((tone): [string, string] => [`statusPill.${tone}Foreground`, `statusPill.${tone}Background`])
          ]
          for (const [text, ...fills] of pairs) expect(ratio(opacity, text, ...fills), `${theme.id} ${text} at ${opacity}%`).toBeGreaterThanOrEqual(4.5)
          expect(ratio(Math.max(hoverOpacity, opacity), hoverText, hoverFill), `${theme.id} hovered at ${opacity}%`).toBeGreaterThanOrEqual(4.5)
        }
      }
    })

    it('verifies contrast helper math matches pure sRGB 30% blend', () => {
      const dark = resolveBuiltin('dark')
      const base = hexColor(dark.colors['documentTabs.elevatedBackground'])
      const tint = hexColor(worstCaseProdRedHex)
      const direct = contrast(hexColor(dark.colors['tab.activeForeground']), {
        r: Math.round(base.r * 0.7 + tint.r * 0.3),
        g: Math.round(base.g * 0.7 + tint.g * 0.3),
        b: Math.round(base.b * 0.7 + tint.b * 0.3),
        a: 255
      })
      const viaHelper = tabWashMixContrast(
        dark.colors['tab.activeForeground'],
        dark.colors['documentTabs.elevatedBackground'],
        worstCaseProdRedHex,
        30,
        dark.colors['editor.background']
      )
      expect(Math.abs(viaHelper - direct)).toBeLessThan(0.05)
    })
  })

  describe('settings catalog & presentation helper', () => {
    const editorTabKeys = [
      'textEditor.editorTab.activeTabEmphasis',
      'textEditor.editorTab.indicatorColorMode',
      'textEditor.editorTab.indicatorCustomColor',
      'textEditor.editorTab.indicatorThicknessPx',
      'textEditor.editorTab.activeWashOpacity',
      'textEditor.editorTab.activeFrameOpacity',
      'textEditor.editorTab.inactiveTabOpacity',
      'textEditor.editorTab.inactiveConnectionStripeOpacity',
      'textEditor.editorTab.unfocusedSplitEmphasis',
      'textEditor.editorTab.showDialectIcons',
      'textEditor.editorTab.dialectIconColoring'
    ] as const

    it('registers all 11 editorTab settings on textEditor.editorTabAndStatusBar with exact defaults, bounds, and zero SSMS mentions', () => {
      const pageKeys = settingDefs.filter(def => def.page === 'textEditor.editorTabAndStatusBar').map(def => def.key)
      for (const key of editorTabKeys) {
        expect(settingKeys).toContain(key)
        expect(pageKeys).toContain(key)
        const def = settingDef(key)
        expect(def.enabledBy).toBeUndefined()
        expect(def.label).not.toMatch(/\bSSMS\b/)
        expect(def.description).not.toMatch(/\bSSMS\b/)
      }

      expect(defaultSettings['textEditor.editorTab.activeTabEmphasis']).toBe('abCombined')
      expect(defaultSettings['textEditor.editorTab.indicatorColorMode']).toBe('themeAccent')
      expect(defaultSettings['textEditor.editorTab.indicatorCustomColor']).toBe(defaultTabCustomColor)
      expect(defaultSettings['textEditor.editorTab.indicatorThicknessPx']).toBe('2')
      expect(defaultSettings['textEditor.editorTab.activeWashOpacity']).toBe(13)
      expect(defaultSettings['textEditor.editorTab.activeFrameOpacity']).toBe(36)
      expect(defaultSettings['textEditor.editorTab.inactiveTabOpacity']).toBe(90)
      expect(defaultSettings['textEditor.editorTab.inactiveConnectionStripeOpacity']).toBe(32)
      expect(defaultSettings['textEditor.editorTab.unfocusedSplitEmphasis']).toBe('muted')
      expect(defaultSettings['textEditor.editorTab.showDialectIcons']).toBe(true)
      expect(defaultSettings['textEditor.editorTab.dialectIconColoring']).toBe('dialectTinted')

      const emphasisDef = settingDef('textEditor.editorTab.activeTabEmphasis')
      expect(emphasisDef.type).toBe('enum')
      if (emphasisDef.type === 'enum') {
        expect(emphasisDef.values.map(v => v.value)).toEqual([...activeTabEmphasisValues])
      }

      const hexSchema = valueSchema(settingDef('textEditor.editorTab.indicatorCustomColor'))
      expect(hexSchema.safeParse('#8f9cff').success).toBe(true)
      expect(hexSchema.safeParse('#8f9').success).toBe(false)
      expect(hexSchema.safeParse('varia').success).toBe(false)

      const washSchema = valueSchema(settingDef('textEditor.editorTab.activeWashOpacity'))
      expect(washSchema.safeParse(0).success).toBe(true)
      expect(washSchema.safeParse(30).success).toBe(true)
      expect(washSchema.safeParse(31).success).toBe(false)

      const inactiveSchema = valueSchema(settingDef('textEditor.editorTab.inactiveTabOpacity'))
      expect(inactiveSchema.safeParse(45).success).toBe(true)
      expect(inactiveSchema.safeParse(44).success).toBe(false)
      expect(inactiveSchema.safeParse(100).success).toBe(true)
    })

    it('uses a 2 px default and renders every supported indicator thickness unchanged', () => {
      expect(tabStyleSpecs.abCombined.barH).toBe('2')
      expect(readFileSync('src/renderer/src/styles.css', 'utf8')).toMatch(/\.editor-groups\s*\{[^}]*--tab-bar-h:\s*2px;/)
      for (const indicatorThicknessPx of [undefined, 'unsupported']) {
        expect(tabEmphasisPresentation({ indicatorThicknessPx }).cssVariables['--tab-bar-h']).toBe('2px')
      }
      for (const thickness of ['1.5', '2', '2.5', '3', '3.5', '4']) {
        const input = tabEmphasisInputFromSettings({ 'textEditor.editorTab.indicatorThicknessPx': thickness })
        expect(tabEmphasisPresentation(input).cssVariables['--tab-bar-h']).toBe(`${thickness}px`)
      }
    })

    it('produces normalized data attributes and --tab-* CSS variables from settings', () => {
      const pres = tabEmphasisPresentation(tabEmphasisInputFromSettings({
        ...defaultSettings,
        'textEditor.editorTab.activeTabEmphasis': 'floatingPill',
        'textEditor.editorTab.indicatorColorMode': 'custom',
        'textEditor.editorTab.indicatorCustomColor': '#8F9CFF',
        'textEditor.editorTab.indicatorThicknessPx': '3.5',
        'textEditor.editorTab.activeWashOpacity': 99,
        'textEditor.editorTab.activeFrameOpacity': -4,
        'textEditor.editorTab.inactiveTabOpacity': 12,
        'textEditor.editorTab.inactiveConnectionStripeOpacity': 200,
        'textEditor.editorTab.unfocusedSplitEmphasis': 'matchActive',
        'textEditor.editorTab.showDialectIcons': false,
        'textEditor.editorTab.dialectIconColoring': 'monochrome'
      }))

      expect(pres.attributes).toEqual({
        'data-tab-style': 'floatingPill',
        'data-focus-mode': 'custom',
        'data-unfocused-mode': 'matchActive',
        'data-dialect-icons': 'false',
        'data-icon-tint': 'monochrome'
      })
      expect(pres.cssVariables).toEqual({
        '--tab-focus-color': '#8f9cff',
        '--tab-bar-h': '3.5px',
        '--tab-wash-opacity': '0.30',
        '--tab-frame-opacity': '0.00',
        '--tab-inactive-opacity': '0.45',
        '--tab-stripe-opacity': '1.00'
      })
    })
  })

  describe('UI wiring: SqlDocumentTab, EditorTabOptionsPreview, and OptionsDialog', () => {
    it('renders query-tsql, query-bigquery, and query-cross-engine icons + data-dialect attributes on DocumentTab', () => {
      const fx = workbenchFixture({ platform: 'win32' })
      const qTsql = fx.documents.newQuery('SELECT 1', 'orders.sql', null, 'master')
      const qBq = fx.documents.restore('events.bq.sql', 'SELECT 1', 'sql', 'lf', undefined, 'bigquery')
      const qCross = fx.documents.openMultiQuery({
        mode: 'cross',
        name: 'reconcile.sql',
        targets: [
          { targetId: 't1', provider: 'sqlserver', database: 'master', lastServer: 'SQL01', enabled: true },
          { targetId: 't2', provider: 'bigquery', database: '', lastServer: 'analytics-prod', enabled: true }
        ]
      })

      const workbench = testWorkbench(fx)
      const host = mount(
        createElement(WorkbenchProvider, { workbench, children:
          createElement(PaneWindowContext.Provider, { value: { windowId: 'main' } },
            createElement('div', null,
              createElement(DocumentTab, makeDockviewHeaderProps(qTsql.id)),
              createElement(DocumentTab, makeDockviewHeaderProps(qBq.id)),
              createElement(DocumentTab, makeDockviewHeaderProps(qCross.id))
            )
          )
        })
      )

      const tsqlTab = host.querySelector(`.query-tab[data-tab-id="${qTsql.id}"]`)
      const bqTab = host.querySelector(`.query-tab[data-tab-id="${qBq.id}"]`)
      const crossTab = host.querySelector(`.query-tab[data-tab-id="${qCross.id}"]`)

      expect(tsqlTab?.getAttribute('data-dialect')).toBe('tsql')
      expect(tsqlTab?.querySelector('.tab-icon[data-icon="query-tsql"]')).not.toBeNull()

      expect(bqTab?.getAttribute('data-dialect')).toBe('bigquery')
      expect(bqTab?.querySelector('.tab-icon[data-icon="query-bigquery"]')).not.toBeNull()

      expect(crossTab?.getAttribute('data-dialect')).toBe('cross')
      expect(crossTab?.querySelector('.tab-icon[data-icon="query-cross-engine"]')).not.toBeNull()
    })

    it('centers a four-pixel track on the thumb travel and leaves the native slider in forced colors', () => {
      const rules = stylesheetRules().filter(rule => rule.selector.startsWith('.tab-studio-range'))
      const normal = '@media (forced-colors: none)'
      const track = rules.find(rule => rule.selector === '.tab-studio-range' && rule.at.includes(normal))
      const thumb = rules.find(rule => rule.selector === '.tab-studio-range::-webkit-slider-thumb' && rule.at.includes(normal))
      expect(track?.declarations).toContainEqual({ property: 'appearance', value: 'none' })
      const background = track?.declarations.find(item => item.property === 'background')?.value
      expect(background).toContain('var(--tab-range-fill)')
      expect(background).toContain('center / calc(100% - 14px) 4px no-repeat')
      expect(thumb?.declarations).toEqual(expect.arrayContaining([
        { property: 'appearance', value: 'none' }, { property: 'width', value: '14px' }, { property: 'height', value: '14px' }
      ]))
      const forced = rules.filter(rule => !rule.at.includes(normal))
      expect(forced.map(rule => rule.selector)).toEqual(['.tab-studio-range'])
      expect(forced.flatMap(rule => rule.declarations).filter(item => /appearance|background/.test(item.property))).toEqual([])
    })

    it('fills each opacity track between the thumb endpoints, including the 45% minimum for inactive tabs', () => {
      const draft = draftFrom(defaultSettings)
      const onChange = vi.fn()
      const preview = (inactive: string) => createElement(EditorTabOptionsPreview, {
        draft: { ...draft, 'textEditor.editorTab.inactiveTabOpacity': inactive, 'textEditor.editorTab.activeFrameOpacity': '37', 'textEditor.editorTab.inactiveConnectionStripeOpacity': '37' }, onChange, onReset: vi.fn(), onFocusKey: vi.fn(), onHoverKey: vi.fn()
      })
      const host = mount(preview('45'))
      const range = host.querySelector<HTMLInputElement>('[data-setting="textEditor.editorTab.inactiveTabOpacity"]')!
      const fill = (input: HTMLInputElement) => input.style.getPropertyValue('--tab-range-fill')
      expect(fill(range)).toBe('0%')
      for (const key of ['activeFrameOpacity', 'inactiveConnectionStripeOpacity']) {
        const odd = host.querySelector<HTMLInputElement>(`[data-setting="textEditor.editorTab.${key}"]`)!
        expect(odd.step).toBe('1')
        expect(odd.value).toBe('37')
      }
      for (const input of host.querySelectorAll<HTMLInputElement>('input[type="range"]')) {
        expect(parseFloat(fill(input))).toBeCloseTo(100 * (Number(input.value) - Number(input.min)) / (Number(input.max) - Number(input.min)))
      }
      act(() => { roots[0].render(preview('100')) })
      expect(fill(range)).toBe('100%')
    })

    it('renders 7 style cards, contextual controls per style, and custom swatches in EditorTabOptionsPreview', () => {
      const onChange = vi.fn()
      const onReset = vi.fn()
      const onFocusKey = vi.fn()
      const onHoverKey = vi.fn()

      const draft = draftFrom(defaultSettings)
      const host = mount(
        createElement(EditorTabOptionsPreview, {
          draft,
          onChange,
          onReset,
          onFocusKey,
          onHoverKey
        })
      )

      const cards = host.querySelectorAll('.tab-style-card')
      expect(cards.length).toBe(activeTabEmphasisValues.length)
      expect(host.querySelector('.tab-style-card[data-value="abCombined"]')?.classList.contains('is-active')).toBe(true)

      // The sample of three servers has three marks, one without a color (tests/control-styles.test.ts: no rule hides one of them).
      expect([...host.querySelectorAll('.tab-swatch-stack')].map(stack => stack.children.length)).toEqual([3])
      const css = readFileSync('src/renderer/src/styles.css', 'utf8')
      // One plain name per style, on its card, in the preview and in the heading of its controls; no codes or raw values.
      const names = (settingDef('textEditor.editorTab.activeTabEmphasis') as EnumSettingDef).values.map(choice => choice.label)
      expect([...host.querySelectorAll('.tab-style-card-title')].map(title => title.textContent)).toEqual(names)
      expect(host.querySelector('.tab-studio-preview-title')?.textContent).toBe('Live Preview — Bottom Bar + Accent Wash · Default')
      expect(host.textContent).toContain('Customize Bottom Bar + Accent Wash')
      expect(host.textContent).not.toMatch(/themeAccent|wash: |\([A-E0]\)/)
      // The focus badges are in the heading, so they take no room from the tabs, which share the strip's width.
      const badges = () => [...host.querySelectorAll('.tab-studio-split-hdr .status-pill')].map(pill => pill.textContent)
      expect(badges()).toEqual(['Focused', 'Unfocused'])
      expect(host.querySelector('.tab-studio-split-grid')!.textContent).not.toMatch(/focused/i)
      act(() => { host.querySelectorAll<HTMLElement>('.tab-studio-split-group')[1].click() })
      expect(badges()).toEqual(['Unfocused', 'Focused'])
      expect(css).toMatch(/\.tab-studio-tabs-row \.dv-tab \{ flex: 1 1 0; min-width: 88px;/)
      expect(css).toMatch(/\.tab-studio-pinned \{ position: sticky; top: 0;/)
      // Its rows are the form's rows, so their controls start in the form's column; a short choice is not stretched.
      for (const key of ['indicatorThicknessPx', 'showDialectIcons', 'dialectIconColoring', 'unfocusedSplitEmphasis']) {
        expect(host.querySelector(`[data-setting="textEditor.editorTab.${key}"]`)?.closest('.options-form-row > .options-row-controls'), key).not.toBeNull()
      }
      expect(css).toContain('.tab-studio-ctrl-row > .segmented { align-self: flex-start; }')

      // abCombined exposes indicatorColorMode, whereas baseline does not
      expect(host.querySelector('[data-setting="textEditor.editorTab.indicatorColorMode"]')).not.toBeNull()

      // Switch to custom color mode, click a calm accent swatch, and verify validation feedback for invalid hex
      const customDraft = {
        ...draft,
        'textEditor.editorTab.indicatorColorMode': 'custom'
      }
      const root = roots[0]
      act(() => {
        root.render(createElement(EditorTabOptionsPreview, {
          draft: customDraft,
          onChange,
          onReset,
          onFocusKey,
          onHoverKey
        }))
      })
      const swatches = host.querySelectorAll('.tab-studio-swatch')
      expect(swatches.length).toBe(calmTabAccentSwatches.length)
      act(() => {
        ;(swatches[0] as HTMLButtonElement).click()
      })
      expect(onChange).toHaveBeenCalledWith('textEditor.editorTab.indicatorCustomColor', calmTabAccentSwatches[0].hex)
      act(() => {
        root.render(createElement(EditorTabOptionsPreview, {
          draft: { ...customDraft, 'textEditor.editorTab.indicatorCustomColor': calmTabAccentSwatches[1].hex },
          onChange,
          onReset,
          onFocusKey,
          onHoverKey
        }))
      })
      expect([...host.querySelectorAll('.tab-studio-swatch')].map(swatch => swatch.getAttribute('aria-pressed'))).toEqual(calmTabAccentSwatches.map((_, index) => String(index === 1)))

      const invalidHexDraft = {
        ...customDraft,
        'textEditor.editorTab.indicatorCustomColor': '#12z'
      }
      act(() => {
        root.render(createElement(EditorTabOptionsPreview, {
          draft: invalidHexDraft,
          errors: new Map([['textEditor.editorTab.indicatorCustomColor', 'Invalid hex color.']]),
          onChange,
          onReset,
          onFocusKey,
          onHoverKey
        }))
      })
      const hexInput = host.querySelector('[data-setting="textEditor.editorTab.indicatorCustomColor"]')
      expect(hexInput?.getAttribute('aria-invalid')).toBe('true')
      expect(host.querySelector('.options-field-error')?.textContent).toBe('Invalid hex color.')

      // Toggling dialect icons updates legend attributes cleanly
      const hiddenIconsDraft = {
        ...draft,
        'textEditor.editorTab.showDialectIcons': 'false',
        'textEditor.editorTab.dialectIconColoring': 'monochrome'
      }
      act(() => {
        root.render(createElement(EditorTabOptionsPreview, {
          draft: hiddenIconsDraft,
          onChange,
          onReset,
          onFocusKey,
          onHoverKey
        }))
      })
      const legend = host.querySelector('.tab-studio-legend')
      expect(legend?.getAttribute('data-dialect-icons')).toBe('false')
      expect(legend?.getAttribute('data-icon-tint')).toBe('monochrome')

      // Baseline omits wash / color / bar thickness contextual controls
      const baselineDraft = {
        ...draft,
        'textEditor.editorTab.activeTabEmphasis': 'baseline'
      }
      act(() => {
        root.render(createElement(EditorTabOptionsPreview, {
          draft: baselineDraft,
          onChange,
          onReset,
          onFocusKey,
          onHoverKey
        }))
      })
      expect(host.querySelector('[data-setting="textEditor.editorTab.indicatorColorMode"]')).toBeNull()
      expect(host.querySelector('[data-setting="textEditor.editorTab.activeWashOpacity"]')).toBeNull()
      expect(tabStyleSpecs.baseline.controls).toEqual(['inactiveOp', 'stripePct'])
    })

    it('renders EditorTabOptionsPreview AND keeps the Status Bar rows below it, each setting once, on textEditor.editorTabAndStatusBar in OptionsDialog', () => {
      const fx = workbenchFixture({ platform: 'win32' })
      const workbench = testWorkbench(fx)
      const shortcuts = createFakeShortcutsService()
      const host = mount(
        createElement(WorkbenchProvider, { workbench, children:
          createElement(ShortcutsProvider, { shortcuts, children:
            createElement(OptionsDialog, { page: 'textEditor.editorTabAndStatusBar' })
          })
        })
      )

      expect(host.querySelector('.tab-studio')).not.toBeNull()
      expect(host.querySelectorAll('.tab-style-card').length).toBe(7)
      expect(host.textContent).toContain('Include database name')
      expect(host.querySelector('[data-setting="textEditor.statusBar.showDatabase"]')).not.toBeNull()
      expect(host.querySelectorAll('input[data-setting="textEditor.editorTab.showDialectIcons"]')).toHaveLength(1)
    })
  })
})
