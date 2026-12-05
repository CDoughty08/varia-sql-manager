const { existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')

// electron-builder only warns when an extraResources folder is missing, so `npm run package` without the self-contained
// backend publish built an app that failed at launch with "Could not start the SQL backend" (spawn ENOENT). A publish
// left over for another target or .NET version, or one that needs an installed .NET, fails the same way on the user's
// machine. Refuse to build any of them. One target per run: every target publishes to the same folder.
const folder = ['artifacts', 'release-backend']

const read = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined } }

/** The backend project's .NET version (11.0), or undefined when its csproj is missing or not one plain TargetFramework. */
function backendFramework(projectDir) {
  try { return /<TargetFramework>net(\d+\.\d+)<\/TargetFramework>/.exec(readFileSync(join(projectDir, 'backend', 'Varia.Backend', 'Varia.Backend.csproj'), 'utf8'))?.[1] } catch { return undefined }
}

/** Why a package for `rid` (osx-arm64, win-x64, ...) cannot be built from `projectDir` yet, or null. */
function backendProblem(rid, projectDir) {
  const fix = `Publish it for ${rid} first (one target per package run): node scripts/package-prepare.mjs --rid ${rid}`
  const dir = join(projectDir, ...folder), where = folder.join('/')
  const executable = `Varia.Backend${rid.startsWith('win-') ? '.exe' : ''}`
  if (!existsSync(join(dir, executable))) return `The SQL backend is not published (${where}/${executable}). ${fix}`
  const target = read(join(dir, 'Varia.Backend.deps.json'))?.runtimeTarget?.name
  if (typeof target !== 'string') return `The published SQL backend in ${where} has no readable Varia.Backend.deps.json. ${fix}`
  const [framework, published = 'no runtime'] = target.split('/')
  if (published !== rid) return `The published SQL backend in ${where} is for ${published}, not ${rid}. ${fix}`
  const tfm = backendFramework(projectDir)
  if (!tfm) return `Could not read the .NET version from backend/Varia.Backend/Varia.Backend.csproj's <TargetFramework>; update build/backend-check.cjs to match it.`
  if (framework !== `.NETCoreApp,Version=v${tfm}`) return `The published SQL backend in ${where} is from a different build (${framework}, not .NET ${tfm}). ${fix}`
  if (!Array.isArray(read(join(dir, 'Varia.Backend.runtimeconfig.json'))?.runtimeOptions?.includedFrameworks))
    return `The published SQL backend in ${where} is not self-contained. ${fix}`
  // The saved index's SQLite: a RID publish copies the one native for its RID to the publish root, not runtimes/<rid>/native/.
  const native = sqliteNative(rid)
  if (!existsSync(join(dir, native))) return `The published SQL backend in ${where} has no ${native} (SQLite's native library for ${rid}). ${fix}`
  // Windows SqlClient loads native SNI from the publish root; Linux and macOS use managed SNI.
  const sni = sniNative(rid)
  if (sni && !existsSync(join(dir, sni))) return `The published SQL backend in ${where} has no ${sni} (SqlClient's native SNI library for ${rid}). ${fix}`
  // Apple silicon refuses to load native code without a signature; builds are unsigned (mac.identity: null), so the dylib
  // must carry its own ad-hoc one, as SQLitePCLRaw's does. An identity, once configured, re-signs every Mach-O in the app.
  if (rid === 'osx-arm64' && !machOSigned(join(dir, native))) return `The published SQL backend's ${native} in ${where} carries no code signature, which Apple silicon refuses to load. ${fix}`
  // Linux's floor for the saved index is glibc glibcFloor (the bundled build needs it; older systems run store-less).
  // A package update that raises it again must be a decision, not a surprise.
  if (rid.startsWith('linux-')) {
    const needs = glibcNeeded(join(dir, native))
    if (needs && compareVersions(needs, glibcFloor) > 0) return `The published SQL backend's ${native} in ${where} needs glibc ${needs}, above the documented floor of ${glibcFloor}. Pick a SQLite native built for glibc ${glibcFloor} or older, or raise the floor in build/backend-check.cjs and docs/search-index.md.`
  }
  return null
}

/** The newest glibc the Linux SQLite native may need (SQLitePCLRaw 3.0.5's e_sqlite3 needs exactly this). */
const glibcFloor = '2.34'

/** The newest GLIBC_x.y version an ELF shared library names (its version needs live in .dynstr), or undefined. */
function glibcNeeded(path) {
  let text
  try { text = readFileSync(path).toString('latin1') } catch { return undefined }
  const versions = [...text.matchAll(/GLIBC_(\d+\.\d+(?:\.\d+)?)/g)].map(match => match[1])
  return versions.sort(compareVersions).at(-1)
}

function compareVersions(a, b) {
  const left = a.split('.').map(Number), right = b.split('.').map(Number)
  for (let at = 0; at < Math.max(left.length, right.length); at++) if ((left[at] ?? 0) !== (right[at] ?? 0)) return (left[at] ?? 0) - (right[at] ?? 0)
  return 0
}

/** The file name of SQLite's native library (e_sqlite3, SQLitePCLRaw's bundle) for a RID. */
function sqliteNative(rid) {
  return rid.startsWith('win-') ? 'e_sqlite3.dll' : rid.startsWith('osx-') ? 'libe_sqlite3.dylib' : 'libe_sqlite3.so'
}

/** The file name of SqlClient's native SNI library for a Windows RID (Linux and macOS use managed SNI). */
function sniNative(rid) {
  return rid.startsWith('win-') ? 'Microsoft.Data.SqlClient.SNI.dll' : undefined
}

/** True when a thin 64-bit Mach-O file has an LC_CODE_SIGNATURE load command (an ad-hoc signature is one). */
function machOSigned(path) {
  let bytes
  try { bytes = readFileSync(path) } catch { return false }
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf) return false
  const count = bytes.readUInt32LE(16)
  for (let at = 32, seen = 0; seen < count && at + 8 <= bytes.length; seen++) {
    const command = bytes.readUInt32LE(at), size = bytes.readUInt32LE(at + 4)
    if (command === 0x1d) return true
    if (size < 8) return false
    at += size
  }
  return false
}

module.exports = { backendFramework, backendProblem, sqliteNative, sniNative, machOSigned, glibcNeeded, glibcFloor }
