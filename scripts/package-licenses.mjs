// Writes backend/package-licenses.json: every NuGet package resolved across all shipped backend lock files
// (backend/*/packages.lock.json, excluding *.Tests) with the license its .nuspec declares, read from the local NuGet cache
// after restoring both Varia.SqlManager.slnx and Varia.SsisHost.slnx (docs/bigquery.md, Packages).
// On non-Windows machines, run `dotnet restore Varia.SsisHost.slnx` first so Windows sidecar packages are in the NuGet cache.
// tests/backend-licenses.test.ts keeps the inventory in step with all lock files and every license on the allowed list.
// Usage: node scripts/package-licenses.mjs
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const inventoryPath = 'backend/package-licenses.json'

/** All shipped backend packages.lock.json paths (excluding *.Tests), sorted deterministically. */
export function backendLockFiles(backendDir = 'backend') {
  return readdirSync(backendDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.endsWith('.Tests'))
    .map(entry => `${backendDir}/${entry.name}/packages.lock.json`)
    .filter(file => existsSync(file))
    .sort((a, b) => a.localeCompare(b, 'en'))
}

/** Every package resolved across one lock file or an array of lock files, once per id and version, in a stable order. */
export function lockedPackages(lockOrLocks) {
  const locks = Array.isArray(lockOrLocks) ? lockOrLocks : [lockOrLocks]
  const packages = new Map()
  for (const lock of locks) {
    for (const target of Object.values(lock.dependencies ?? {})) {
      for (const [id, entry] of Object.entries(target)) {
        if (entry.type !== 'Project') packages.set(`${id}/${entry.resolved}`, { id, version: entry.resolved })
      }
    }
  }
  return [...packages.values()].sort((a, b) => a.id.localeCompare(b.id, 'en') || a.version.localeCompare(b.version, 'en'))
}

/** A package's license as its .nuspec declares it: an SPDX expression, `file:<path>` in the package, or the license URL. */
function license(cache, id, version) {
  const nuspec = join(cache, id.toLowerCase(), version.toLowerCase(), `${id.toLowerCase()}.nuspec`)
  if (!existsSync(nuspec)) {
    throw new Error(`${id} ${version} is not in the NuGet cache; run dotnet restore Varia.SqlManager.slnx and dotnet restore Varia.SsisHost.slnx first.`)
  }
  const text = readFileSync(nuspec, 'utf8')
  const expression = /<license\s+type="expression"\s*>([^<]+)<\/license>/.exec(text)?.[1]?.trim()
  if (expression) return expression
  const file = /<license\s+type="file"\s*>([^<]+)<\/license>/.exec(text)?.[1]?.trim()
  if (file) return `file:${file}`
  const url = /<licenseUrl>([^<]+)<\/licenseUrl>/.exec(text)?.[1]?.trim()
  if (url) return url
  throw new Error(`${id} ${version} declares no license.`)
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const cache = process.env.NUGET_PACKAGES || join(homedir(), '.nuget', 'packages')
  const locks = backendLockFiles().map(file => JSON.parse(readFileSync(file, 'utf8')))
  const inventory = lockedPackages(locks).map(({ id, version }) => ({ id, version, license: license(cache, id, version) }))
  writeFileSync(inventoryPath, JSON.stringify(inventory, null, 2) + '\n')
  console.log(`${inventory.length} packages across ${locks.length} lock files: ${[...new Set(inventory.map(item => item.license))].join(', ')}`)
}
