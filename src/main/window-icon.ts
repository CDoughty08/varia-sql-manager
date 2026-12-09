import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * High-resolution PNG window icon relative path inside packaged `resources/` (copied by electron-builder.yml)
 * and `build/`. Passing a 256x256 PNG instead of a .ico on Windows keeps Electron's WM_SETICON (both ICON_SMALL
 * and ICON_BIG) at 256x256@32bpp via CreateHICONFromSkBitmap instead of LoadImage's 16x16/32x32 downscale.
 */
export const windowIconRelative = join('icons', '256x256.png')

/**
 * The OS icon path for BrowserWindows (main, popouts and dialogs): 256x256 PNG on Windows and Linux (so running
 * taskbar, Alt-Tab, popout and dialog windows receive crisp 256x256 WM_SETICON bitmaps in both packaged and dev
 * runs), or undefined on macOS (whose Dock icon comes from the app bundle) or when the asset is absent.
 */
export function windowIconPath(options: {
  readonly platform: NodeJS.Platform
  readonly packaged: boolean
  readonly resourcesPath: string
  readonly mainDir: string
  readonly exists?: (path: string) => boolean
}): string | undefined {
  if (options.platform !== 'linux' && options.platform !== 'win32') return undefined
  const candidate = options.packaged
    ? join(options.resourcesPath, windowIconRelative)
    : join(options.mainDir, '../../build', windowIconRelative)
  return (options.exists ?? existsSync)(candidate) ? candidate : undefined
}
