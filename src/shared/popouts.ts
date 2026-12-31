/**
 * Popped-out panels (Window › Move into New Window): panels shown in their own OS windows. The page opens each window
 * itself as a same-origin `about:blank` child named `varia-popout-<uuid>` (`window.open`), and main allows only that
 * (`src/main/popout-windows.ts`). docs/popout-windows.md describes the design.
 */
export const popoutWindowName = /^varia-popout-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** The largest page zoom Chromium allows (500 %). */
export const maxPageZoom = 5
/**
 * The least CSS-pixel length a window with a minimum of `minimum` screen DIPs has at page zoom `zoom`: zoomed in, fewer CSS
 * pixels fill it. Zoomed out it stays `minimum`, and main raises the window to its minimum. The page and main each compute
 * it, so the small addend keeps a rounding difference between their zoom factors from giving two answers.
 */
export const minimumCssLength = (minimum: number, zoom: number): number => zoom > 1 ? Math.floor(minimum / zoom + 1e-6) : minimum
export const popoutLimits = {
  /** Popout windows open at once; there are fewer panels that can pop out than this. */
  maxWindows: 16,
  minWidth: 240,
  minHeight: 160,
  maxSize: 16_000,
  /** How much of a restored window's top edge must be on a display, to grab it there; otherwise its panels dock back. */
  grabWidth: 120,
  grabHeight: 40
} as const

/**
 * OS query popout windows (Move Editor into New Window): independent top-level same-origin `about:blank` children
 * hosting a full Dockview editor area. Named `varia-editor-<uuid>` so main tracks their 16-window limit separately from
 * workspace panel popouts (`varia-popout-<uuid>`).
 */
export const editorPopoutWindowName = /^varia-editor-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const editorPopoutLimits = {
  maxWindows: 16,
  minWidth: 420,
  minHeight: 280,
  maxSize: 16_000,
  grabWidth: 120,
  grabHeight: 40
} as const
/** Matches either a workspace panel popout or an OS query editor popout window name. */
export const anyPopoutWindowName = (name: string): boolean => popoutWindowName.test(name) || editorPopoutWindowName.test(name)

/**
 * Dialog windows: a dialog shown in an OS window of its own (Tools › Options, Help › About) rather than over the main
 * window. The page opens each as a same-origin `about:blank` child named `varia-dialog-<kind>-<uuid>`, as it opens popouts,
 * and main opens it frameless (macOS: its traffic lights) for the page's themed title bar and keeps it above the main
 * window (`src/main/popout-windows.ts`).
 */
export const dialogWindowKinds = {
  options: { title: 'Options', width: 960, height: 700, minWidth: 800, minHeight: 560, resizable: true, maximizable: false },
  about: { title: 'About Varia SQL Manager', width: 520, height: 600, minWidth: 420, minHeight: 320, resizable: false, maximizable: false },
  connect: { title: 'Connect', width: 900, height: 730, minWidth: 640, minHeight: 480, resizable: true, maximizable: false },
  ssisEditor: { title: 'SSIS Editor', width: 1060, height: 760, minWidth: 720, minHeight: 520, resizable: true, maximizable: true },
  ssisExpression: { title: 'SSIS Expression Editor', width: 960, height: 700, minWidth: 680, minHeight: 500, resizable: true, maximizable: true },
  ssisConnection: { title: 'Connection Manager', width: 760, height: 680, minWidth: 580, minHeight: 480, resizable: true, maximizable: true },
  ssisNewProject: { title: 'New SSIS Project', width: 640, height: 590, minWidth: 520, minHeight: 440, resizable: true, maximizable: false },
  ssisVault: { title: 'Saved SSIS Project Passwords', width: 640, height: 480, minWidth: 480, minHeight: 380, resizable: true, maximizable: false },
  ssisUnlock: { title: 'Unlock Encrypted SSIS Project', width: 520, height: 340, minWidth: 440, minHeight: 300, resizable: false, maximizable: false },
  ssisDeploy: { title: 'Deploy SSIS Project', width: 820, height: 640, minWidth: 620, minHeight: 460, resizable: true, maximizable: true },
  ssisImport: { title: 'Import SSIS Project', width: 820, height: 640, minWidth: 620, minHeight: 460, resizable: true, maximizable: true },
  ssisRemoteHosts: { title: 'SSIS Remote Execution Hosts', width: 920, height: 680, minWidth: 680, minHeight: 500, resizable: true, maximizable: true },
  ssisRemoteExtEditor: { title: 'SSIS Custom Extension Editor', width: 1060, height: 740, minWidth: 740, minHeight: 520, resizable: true, maximizable: true },
  ssisRemoteWinForms: { title: 'Remote Windows SSIS Editor', width: 1040, height: 740, minWidth: 680, minHeight: 500, resizable: true, maximizable: true },
  ssisPlugins: { title: 'SSIS Cross-Platform Plugins', width: 960, height: 680, minWidth: 680, minHeight: 500, resizable: true, maximizable: true }
} as const satisfies Record<string, { readonly title: string; readonly width: number; readonly height: number; readonly minWidth: number; readonly minHeight: number; readonly resizable: boolean; readonly maximizable: boolean }>
export type DialogWindowKind = keyof typeof dialogWindowKinds
export const dialogWindowName = /^varia-dialog-(options|about|connect|ssisEditor|ssisExpression|ssisConnection|ssisNewProject|ssisVault|ssisUnlock|ssisDeploy|ssisImport|ssisRemoteHosts|ssisRemoteExtEditor|ssisRemoteWinForms|ssisPlugins)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** The kind a dialog window's name says, or undefined when it is not one. */
export const dialogWindowKind = (name: string): DialogWindowKind | undefined => dialogWindowName.test(name) ? name.split('-')[2] as DialogWindowKind : undefined
interface DialogArea { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
export const dialogOverlap = (a: DialogArea, b: DialogArea): number =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))

/** Keep a dialog on its work area in screen DIPs. Main may be the only process that knows the display. */
export function dialogCoordinate(at: number, size: number, start: number, extent: number): number {
  return Math.max(start, Math.min(at, start + extent - size))
}

export const dialogLimits = {
  /** Dialog windows of one kind open at once: two, so one can open while the last is still closing. */
  perKind: 2,
  /** Dialog windows open at once, of every kind. */
  maxWindows: Object.keys(dialogWindowKinds).length * 2,
  maxSize: 16_000
} as const
