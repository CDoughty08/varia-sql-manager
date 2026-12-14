import { LayoutStore } from '../../src/main/layout-store'
import { emptyLayoutState, parseLayoutState, parseLayoutFile, layoutFile } from '../../src/shared/legacy-sql-layouts'

/** Stand-in for the older build when testing downgrades and the frozen layout formats. */
export const legacyLayoutStore = (path: string) => new LayoutStore(path, {
  emptyState: emptyLayoutState, parseState: parseLayoutState, parseFile: parseLayoutFile, formatFile: layoutFile
})
