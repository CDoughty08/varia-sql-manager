import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error The script is plain JavaScript without declarations.
import { backendLockFiles, lockedPackages } from '../scripts/package-licenses.mjs'

const { parseDirectoryBuildProps } = createRequire(import.meta.url)('../build/backend-tfm.cjs') as {
  parseDirectoryBuildProps: () => { scriptSdkTfm: string }
}

interface Entry { id: string; version: string; license: string }
const inventory = JSON.parse(readFileSync('backend/package-licenses.json', 'utf8')) as Entry[]
const lockFiles = backendLockFiles() as string[]
const locks = lockFiles.map(file => JSON.parse(readFileSync(file, 'utf8')) as unknown)

/** Licenses any backend package may carry; anything else needs a named, reviewed exception below. */
const allowed = new Set(['MIT', 'Apache-2.0', 'BSD-3-Clause'])
/** Reviewed exceptions: SqlClient's native SNI ships under Microsoft's own license file; SourceGear's SQLite package (the
 * native e_sqlite3 the saved index uses) ships a license file saying SQLite is public domain; K4os's LZ4 and xxHash (which
 * Apache.Arrow.Compression brings) are MIT but name it only by URL; Microsoft's build-only .NET Framework reference
 * assemblies (used by Varia.SsisHost) are MIT and name the Microsoft/dotnet LICENSE URL. */
const lz4 = 'https://github.com/MiloszKrajewski/K4os.Compression.LZ4/blob/master/LICENSE?raw=true'
const msDotnetMit = 'https://github.com/Microsoft/dotnet/blob/master/LICENSE'
const exceptions = new Map([
  ['Microsoft.Data.SqlClient.SNI.runtime', 'file:LICENSE.txt'],
  ['Microsoft.NETFramework.ReferenceAssemblies', msDotnetMit],
  ['Microsoft.NETFramework.ReferenceAssemblies.net472', msDotnetMit],
  ['Microsoft.NETFramework.ReferenceAssemblies.net48', msDotnetMit],
  ['SQLite', 'file:LICENSE.txt'],
  ['K4os.Compression.LZ4', lz4],
  ['K4os.Compression.LZ4.Streams', lz4],
  ['K4os.Hash.xxHash', 'https://raw.githubusercontent.com/MiloszKrajewski/K4os.Hash.xxHash/master/LICENSE']
])

describe('backend package licenses', () => {
  it('aggregates all shipped backend lock files including Varia.Backend, Varia.Ssis.ScriptLangHost, Varia.Ssis.Runner, Varia.SsisHost, Varia.Ssis.ScriptSdk and Varia.Ssis.ScriptProxyShim', () => {
    expect(lockFiles).toContain('backend/Varia.Backend/packages.lock.json')
    expect(lockFiles).toContain('backend/Varia.Ssis.ScriptLangHost/packages.lock.json')
    expect(lockFiles).toContain('backend/Varia.Ssis.Runner/packages.lock.json')
    expect(lockFiles).toContain('backend/Varia.SsisRemoteHost/packages.lock.json')
    expect(lockFiles).toContain('backend/Varia.SsisHost/packages.lock.json')
    expect(lockFiles).toContain('backend/Varia.Ssis.ScriptSdk/packages.lock.json')
    expect(lockFiles).toContain('backend/Varia.Ssis.ScriptProxyShim/packages.lock.json')
    expect(lockFiles.some(file => file.includes('.Tests/'))).toBe(false)
    const expectedSdkTfm = parseDirectoryBuildProps().scriptSdkTfm
    const sdkLock = JSON.parse(readFileSync('backend/Varia.Ssis.ScriptSdk/packages.lock.json', 'utf8')) as { dependencies: Record<string, Record<string, unknown>> }
    expect(Object.keys(sdkLock.dependencies).sort()).toEqual([
      expectedSdkTfm,
      `${expectedSdkTfm}/linux-x64`,
      `${expectedSdkTfm}/osx-arm64`,
      `${expectedSdkTfm}/win-x64`
    ])
    for (const [graph, deps] of Object.entries(sdkLock.dependencies)) {
      expect(Object.keys(deps ?? {}), graph).toEqual([])
    }
    const roslyn = inventory.filter(entry => entry.id.startsWith('Microsoft.CodeAnalysis.'))
    expect(roslyn.length).toBeGreaterThanOrEqual(4)
    expect(roslyn.every(entry => entry.license === 'MIT')).toBe(true)
  })
  it('lists every package resolved across all backend lock files at its locked version (node scripts/package-licenses.mjs regenerates it)', () => {
    expect(inventory.map(({ id, version }) => ({ id, version }))).toEqual(lockedPackages(locks))
  })
  it('allows only permissive licenses, and names each exception', () => {
    expect(inventory.filter(entry => !allowed.has(entry.license) && exceptions.get(entry.id) !== entry.license)).toEqual([])
    for (const id of exceptions.keys()) expect(inventory.some(entry => entry.id === id), id).toBe(true)
  })
  it('keeps the saved index on Microsoft.Data.Sqlite and SQLitePCLRaw, with SQLite itself public domain', () => {
    const sqlite = inventory.filter(entry => /sqlite/i.test(entry.id))
    expect(sqlite.map(entry => entry.id).sort()).toEqual(['Microsoft.Data.Sqlite.Core', 'SQLite', 'SQLitePCLRaw.bundle_e_sqlite3', 'SQLitePCLRaw.config.e_sqlite3', 'SQLitePCLRaw.core', 'SQLitePCLRaw.provider.e_sqlite3'])
    expect(sqlite.filter(entry => entry.id !== 'SQLite').every(entry => entry.license === 'MIT' || entry.license === 'Apache-2.0')).toBe(true)
    // The SQLite package's own license file, read from the NuGet cache when a restore has put it there.
    const version = inventory.find(entry => entry.id === 'SQLite')!.version
    const file = join(process.env.NUGET_PACKAGES || join(homedir(), '.nuget', 'packages'), 'sqlite', version, 'LICENSE.txt')
    if (existsSync(file)) expect(readFileSync(file, 'utf8')).toMatch(/SQLite is Public Domain/)
  })
  it('keeps BigQuery on Google\'s Apache-2.0 client libraries', () => {
    const google = inventory.filter(entry => entry.id.startsWith('Google.'))
    expect(google.map(entry => entry.id)).toEqual(expect.arrayContaining(['Google.Cloud.BigQuery.V2', 'Google.Apis.Auth', 'Google.Apis.Bigquery.v2']))
    expect(google.every(entry => entry.license === 'Apache-2.0' || entry.license === 'BSD-3-Clause')).toBe(true)
  })
})
