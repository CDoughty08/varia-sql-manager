import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('attaches Monaco diff editors only through ownDiffEditor', () => {
  const offenders: string[] = []
  const drawn: string[] = []
  const creators: string[] = []
  for (const file of readdirSync('src', { recursive: true, encoding: 'utf8' })) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue
    const source = readFileSync(join('src', file), 'utf8')
    if (/\bsetModel\s*(?:\?\.)?\s*\(\s*\{\s*(?:original|modified)\b/.test(source)) {
      offenders.push(file + ' attaches raw diff models')
    }
    const created = source.match(/\bcreateDiffEditor\s*(?:\?\.)?\s*\(/g)?.length ?? 0
    if (!created) continue
    creators.push(file.replace(/\\/g, '/'))
    // Every diff has a switch that names its layout, so Monaco must not change it in a narrow pane; and Monaco's layout()
    // without a size measures the height it last wrote, so a diff sizes itself or is given its host's size.
    if ((source.match(/\buseInlineViewWhenSpaceIsLimited: false\b/g)?.length ?? 0) < created) drawn.push(file + ' goes inline by itself')
    // SSIS Studio's documents can move to a popout, where the observer automaticLayout makes never fires.
    const selfSizing = /\bautomaticLayout: true\b/.test(source) && !creators.at(-1)!.startsWith('renderer/src/ssis-studio/')
    if (!selfSizing && !/\.layout\?\.\(\{ width: host\.clientWidth, height: host\.clientHeight \}\)/.test(source)) drawn.push(file + ' keeps its first height')
    if ((source.match(/\bmarkWhenItFits\(/g)?.length ?? 0) < created) drawn.push(file + ' fills its overview when there is nothing to scroll')
    if (/\bupdateOptions\(\{[^}]*\brenderSideBySide\b/.test(source) && !file.endsWith('own-diff-editor.ts')) drawn.push(file + ' leaves the old text unwrapped after an inline view')
    const importsOwner = /\bimport\s*\{[^}]*\bownDiffEditor\b[^}]*\}\s*from\s*['"][^'"]*\/own-diff-editor['"]/.test(source)
    if (!importsOwner || (source.match(/\bownDiffEditor\s*\(/g)?.length ?? 0) < created) {
      offenders.push(file + ' creates a diff editor without ownDiffEditor')
    }
  }
  expect(creators).toContain('renderer/src/diff/ObjectDiffDocument.tsx')
  expect(offenders).toEqual([])
  expect(drawn).toEqual([])
})
