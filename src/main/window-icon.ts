import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** Linux window icon relative path inside packaged `resources/` (copied by electron-builder.yml) and `build/`. */
export const linuxWindowIconRelative = join('icons', '256x256.png')
/** Windows window icon relative path inside packaged `resources/` (copied by electron-builder.yml). */
export const windowsWindowIconRelative = join('icons', 'icon.ico')

/**
 * The OS icon path for BrowserWindows (main, popouts and dialogs): PNG on Linux, multi-size ICO on Windows (so
 * running taskbar, Alt-Tab, popout and dialog windows always receive WM_SETICON in both packaged and dev runs),
 * or undefined on macOS (whose Dock icon comes from the app bundle) or when the asset is absent.
 */
export function windowIconPath(options: {
  readonly platform: NodeJS.Platform
  readonly packaged: boolean
  readonly resourcesPath: string
  readonly mainDir: string
  readonly exists?: (path: string) => boolean
}): string | undefined {
  let candidate: string
  if (options.platform === 'linux') {
    candidate = options.packaged
      ? join(options.resourcesPath, linuxWindowIconRelative)
      : join(options.mainDir, '../../build', linuxWindowIconRelative)
  } else if (options.platform === 'win32') {
    candidate = options.packaged
      ? join(options.resourcesPath, windowsWindowIconRelative)
      : join(options.mainDir, '../../build', 'icon.ico')
  } else {
    return undefined
  }
  return (options.exists ?? existsSync)(candidate) ? candidate : undefined
}
