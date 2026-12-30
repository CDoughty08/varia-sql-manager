import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const renderer = join('src', 'renderer')
const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(directory, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(directory, entry.name)] : [])
/** The renderer modules allowed their own keydown or keyup listener, and why. */
const allowed: Readonly<Record<string, string>> = {
  'src/core/keybindings.ts': 'the workbench dispatcher, which routes keys to the menus first',
  'src/docking-guides.ts': 'cancels an active panel drag on Escape; it dispatches no command'
}

/** The renderer modules allowed their own contextmenu listener, and why. */
const allowedContextMenu: Readonly<Record<string, string>> = {
  'src/menus/MenuService.ts': 'the workbench context-menu service',
  'src/core/pixi-host-utils.ts': 'clears active Pixi drag-pin state on right-click without opening or preventing any menu'
}

describe('keyboard lint', () => {
  it('keeps workbench key handling in the dispatcher', () => {
    const listeners = files(renderer).filter(file => /addEventListener\(\s*['"`]key(down|up)['"`]/.test(readFileSync(file, 'utf8'))).map(file => relative(renderer, file).replaceAll('\\', '/'))
    expect(listeners.sort()).toEqual(Object.keys(allowed).sort())
    // Main handles no keys: F10, Alt, and every shortcut reach the renderer's dispatcher.
    expect(readFileSync(join('src', 'main', 'index.ts'), 'utf8')).not.toMatch(/before-input-event/)
    for (const file of [join('src', 'main', 'index.ts'), join('src', 'preload', 'index.ts')]) expect(readFileSync(file, 'utf8'), file).not.toMatch(/varia:menu-(popup|focus)/)
  })
  it('opens context menus only through the menu service, and leaves the page no clipboard read but the gated Paste role', () => {
    // Right-clicks, Ctrl+clicks, and the context-menu key all arrive as one window contextmenu event.
    const listeners = files(renderer).filter(file => /addEventListener\(\s*['"`]contextmenu['"`]/.test(readFileSync(file, 'utf8'))).map(file => relative(renderer, file).replaceAll('\\', '/'))
    expect(listeners.sort()).toEqual(Object.keys(allowedContextMenu).sort())
    // Monaco's own menu and Dockview's tab menu are replaced; the clipboard is written through main and read only by Paste.
    expect(readFileSync(join(renderer, 'src', 'DockWorkspace.tsx'), 'utf8')).not.toMatch(/getTabContextMenuItems/)
    expect(readFileSync(join('src', 'main', 'index.ts'), 'utf8')).not.toMatch(/clipboard-read/)
    for (const file of files(join('src'))) expect(readFileSync(file, 'utf8'), file).not.toMatch(/navigator\.clipboard\.\w+\(/)
  })
  it('keeps the legacy shortcut paths deleted', () => {
    for (const file of files(join('src'))) {
      const source = readFileSync(file, 'utf8')
      for (const legacy of ['bindFileShortcuts', 'bindQueryActions', 'fileShortcut', 'menuShortcut', 'shared/shortcuts']) expect(source.includes(legacy), `${file} uses ${legacy}`).toBe(false)
    }
  })
  it('keeps the menu layer above everything else and enforces clean overlay z-index hierarchy', () => {
    // Menus open over the docking guides, the quick input, and dialogs (text fields in dialogs have menus).
    const css = readFileSync(join(renderer, 'src', 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const layers = [...css.matchAll(/([^{}]+)\{[^{}]*?z-index:\s*(\d+)/g)].map(([, selector, value]) => [selector.trim(), Number(value)] as const)
    const zOf = (selector: string) => layers.find(([name]) => name === selector)?.[1]
    expect(layers.filter(([, value]) => value >= 30000)).toEqual([['.menu-layer', 30000]])
    expect(layers.length).toBeGreaterThan(3)
    // M17: Monaco overflow widgets stay below interactive popovers, toasts (which intentionally sit above pinned status
    // popovers like Memory per updates-smoke.mjs), docking guides, quick input, modals, and menus.
    const overflow = zOf('.editor-overflow-widgets.monaco-editor')!
    const toasts = zOf('.toast-layer')!
    const guides = zOf('.docking-guides')!
    const quickInput = zOf('.quick-input')!
    const modal = zOf('.modal-backdrop')!
    const menu = zOf('.menu-layer')!
    // Session shares the state-chip layer. A separate z-index would move it out of step with Parameters.
    expect(layers.filter(([selector]) => selector.includes('.bigquery-session-popover'))).toEqual([])
    for (const popover of ['.memory-details', '.intellisense-popover', '.multi-target-popover', '.column-filter', '.peek-card', '.ssis-selection-overflow', '.state-chip-popover']) {
      const z = zOf(popover)!
      expect(overflow, popover).toBeLessThan(z)
      expect(z, popover).toBeLessThan(toasts)
    }
    expect(toasts).toBeLessThan(guides)
    expect(guides).toBeLessThan(quickInput)
    expect(quickInput).toBeLessThan(modal)
    expect(modal).toBeLessThan(menu)
    // M28: GPU-composited progress bar transition (no layout-thrashing width transition) and no full-viewport backdrop-filter readback.
    expect(css).toMatch(/\.step-list-fill\s*\{[^}]*transition:\s*transform\b/)
    expect(css).not.toMatch(/\.step-list-fill\s*\{[^}]*transition:\s*width\b/)
    expect(css).not.toMatch(/backdrop-filter:\s*blur\(/)
    // H30: BigQuery account row reserves vertical space during the 250 ms idle debounce so the form never jumps.
    expect(css).toMatch(/\.bq-account\s*\{[^}]*min-height:/)
  })
})
