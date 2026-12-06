import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** Linux window icon relative path inside packaged `resources/` (copied by electron-builder.yml) and `build/`. */
export const linuxWindowIconRelative = join('icons', '256x256.png')

/**
 * The PNG icon path for Linux BrowserWindows (main, popouts and dialogs), or undefined on Windows/macOS (whose OS icons
 * come from the executable/app bundle) or when the asset is absent.
 */
export function windowIconPath(options: {
  readonly platform: NodeJS.Platform
  readonly packaged: boolean
  readonly resourcesPath: string
  readonly mainDir: string
  readonly exists?: (path: string) => boolean
}): string | undefined {
  if (options.platform !== 'linux') return undefined
  const candidate = options.packaged
    ? join(options.resourcesPath, linuxWindowIconRelative)
    : join(options.mainDir, '../../build', linuxWindowIconRelative)
  return (options.exists ?? existsSync)(candidate) ? candidate : undefined
}
