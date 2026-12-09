// The licence files a published .NET output must carry (THIRD-PARTY-NOTICES.txt, section 2): a self-contained publish
// copies the .NET runtime but not the runtime pack's LICENSE.TXT and THIRD-PARTY-NOTICES.TXT, so packaging stages them
// from the NuGet cache into <output>/licenses, named after the pack. A standalone bundle also takes Varia's own files.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const runtimeNoticeFiles = ['LICENSE.TXT', 'THIRD-PARTY-NOTICES.TXT']
export const productLicenseFiles = [['LICENSE', 'LICENSE.txt'], ['THIRD-PARTY-NOTICES.txt', 'THIRD-PARTY-NOTICES.txt']]

/** The runtime packs a self-contained application's .deps.json names, as `{ id, version }`. */
export function runtimePacks(deps) {
  return Object.entries(deps?.libraries ?? {})
    .filter(([, meta]) => meta?.type === 'runtimepack')
    .map(([key]) => {
      const [name, version] = key.split('/')
      return { id: name.replace(/^runtimepack\./, ''), version }
    })
    .sort((a, b) => a.id.localeCompare(b.id, 'en'))
}

/**
 * Copies each runtime pack's licence and third-party notices into `<outputDir>/licenses` and returns the names written.
 * Throws when the application is not self-contained or a pack's files are missing: a release must not ship without them.
 */
export function stageRuntimeNotices({ depsPath, outputDir, cache = process.env.NUGET_PACKAGES || join(homedir(), '.nuget', 'packages') }) {
  const packs = runtimePacks(JSON.parse(readFileSync(depsPath, 'utf8')))
  if (!packs.length) throw new Error(`${depsPath} names no runtime pack; the .NET runtime's licence files cannot be staged.`)
  const target = join(outputDir, 'licenses')
  mkdirSync(target, { recursive: true })
  const written = []
  for (const { id, version } of packs) {
    for (const file of runtimeNoticeFiles) {
      const from = join(cache, id.toLowerCase(), version.toLowerCase(), file)
      if (!existsSync(from)) throw new Error(`Missing ${from}; the ${id} ${version} runtime pack must supply ${file}.`)
      const name = `${id}-${file.replace(/\.TXT$/, '.txt')}`
      copyFileSync(from, join(target, name))
      written.push(name)
    }
  }
  return written
}

/** Copies Varia's LICENSE and THIRD-PARTY-NOTICES.txt into a bundle distributed apart from the application. */
export function stageProductLicenses(outputDir, projectDir = '.') {
  for (const [from, to] of productLicenseFiles) copyFileSync(join(projectDir, from), join(outputDir, to))
}
