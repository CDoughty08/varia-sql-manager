const { existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { resolveProjectFramework } = require('./backend-tfm.cjs')

// electron-builder only warns when an extraResources folder is missing, so `npm run package` without the self-contained
// dual-apphost publish (Varia.Backend + Varia.Ssis.ScriptLangHost) built an app that failed at launch with ENOENT.
// A publish left over for another target or .NET version, one that needs an installed .NET, or one whose two apphosts
// disagree on shared dependency versions fails on the user's machine. Refuse to build any of them.
const folder = ['artifacts', 'release-backend']

/** Clean-room TypeForwardedTo shims that MUST live strictly in `dts-facade/` and NEVER in publish root or `.deps.json`. */
const dtsFacadeShims = [
  'Microsoft.SqlServer.ManagedDTS.dll',
  'Microsoft.SqlServer.PipelineHost.dll',
  'Microsoft.SqlServer.DTSPipelineWrap.dll',
  'Microsoft.SqlServer.DTSRuntimeWrap.dll',
  'Microsoft.SqlServer.ScriptTask.dll',
  'Microsoft.SqlServer.TxScript.dll'
]

const read = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined } }

/** The backend project's .NET version (e.g. 11.0), resolved from Varia.Backend.csproj / backend/Directory.Build.props. */
function backendFramework(projectDir) {
  return resolveProjectFramework(join(projectDir, 'backend', 'Varia.Backend', 'Varia.Backend.csproj'), projectDir)
}

function parseLibraryKey(key) {
  const slash = key.indexOf('/')
  if (slash <= 0) return { name: key, version: '' }
  return { name: key.slice(0, slash), version: key.slice(slash + 1) }
}

function extractDepsInventory(deps) {
  const targetName = deps?.runtimeTarget?.name
  const target = typeof targetName === 'string' ? deps?.targets?.[targetName] : undefined
  const libraries = new Map()
  for (const [key, meta] of Object.entries(deps?.libraries ?? {})) {
    if (meta?.type === 'project') continue
    const { name, version } = parseLibraryKey(key)
    libraries.set(name.toLowerCase(), { name, version })
  }
  const assemblies = new Map()
  if (target && typeof target === 'object') {
    for (const [libKey, libEntry] of Object.entries(target)) {
      const { name: libName, version: libVersion } = parseLibraryKey(libKey)
      for (const [assetPath, info] of Object.entries(libEntry?.runtime ?? {})) {
        const fileName = assetPath.split('/').at(-1)
        if (!fileName || !fileName.toLowerCase().endsWith('.dll')) continue
        assemblies.set(fileName.toLowerCase(), {
          fileName,
          library: libName,
          libraryVersion: libVersion,
          assemblyVersion: info?.assemblyVersion ?? '',
          fileVersion: info?.fileVersion ?? ''
        })
      }
      for (const [assetPath, info] of Object.entries(libEntry?.runtimeTargets ?? {})) {
        if (info?.assetType !== 'runtime') continue
        const fileName = assetPath.split('/').at(-1)
        if (!fileName || !fileName.toLowerCase().endsWith('.dll')) continue
        assemblies.set(fileName.toLowerCase(), {
          fileName,
          library: libName,
          libraryVersion: libVersion,
          assemblyVersion: info?.assemblyVersion ?? '',
          fileVersion: info?.fileVersion ?? ''
        })
      }
    }
  }
  return { targetName, libraries, assemblies }
}

/** Returns version-parity conflicts between Varia.Backend.deps.json and Varia.Ssis.ScriptLangHost.deps.json. */
function depsVersionConflicts(backendDeps, langHostDeps) {
  const conflicts = []
  const left = extractDepsInventory(backendDeps)
  const right = extractDepsInventory(langHostDeps)
  if (left.targetName !== right.targetName) {
    conflicts.push(`runtimeTarget mismatch (${left.targetName} vs ${right.targetName})`)
  }
  for (const [key, leftLib] of left.libraries) {
    const rightLib = right.libraries.get(key)
    if (rightLib && leftLib.version !== rightLib.version) {
      conflicts.push(`${leftLib.name} (${leftLib.version} vs ${rightLib.version})`)
    }
  }
  for (const [key, leftAsm] of left.assemblies) {
    const rightAsm = right.assemblies.get(key)
    if (rightAsm && (leftAsm.libraryVersion !== rightAsm.libraryVersion || leftAsm.assemblyVersion !== rightAsm.assemblyVersion || leftAsm.fileVersion !== rightAsm.fileVersion)) {
      conflicts.push(`${leftAsm.fileName} (${leftAsm.libraryVersion}/${leftAsm.assemblyVersion}/${leftAsm.fileVersion} vs ${rightAsm.libraryVersion}/${rightAsm.assemblyVersion}/${rightAsm.fileVersion})`)
    }
  }
  return conflicts.sort((a, b) => a.localeCompare(b, 'en'))
}

function checkApphost({ name, label, rid, tfm, dir, where, fix }) {
  const executable = `${name}${rid.startsWith('win-') ? '.exe' : ''}`
  if (!existsSync(join(dir, executable))) return { error: `The ${label} is not published (${where}/${executable}). ${fix}` }
  const deps = read(join(dir, `${name}.deps.json`))
  const target = deps?.runtimeTarget?.name
  if (typeof target !== 'string') return { error: `The published ${label} in ${where} has no readable ${name}.deps.json. ${fix}` }
  const [framework, published = 'no runtime'] = target.split('/')
  if (published !== rid) return { error: `The published ${label} in ${where} is for ${published}, not ${rid}. ${fix}` }
  if (framework !== `.NETCoreApp,Version=v${tfm}`) return { error: `The published ${label} in ${where} is from a different build (${framework}, not .NET ${tfm}). ${fix}` }
  if (!Array.isArray(read(join(dir, `${name}.runtimeconfig.json`))?.runtimeOptions?.includedFrameworks)) {
    return { error: `The published ${label} in ${where} is not self-contained. ${fix}` }
  }
  return { deps, executable }
}

/** Why a package for `rid` (osx-arm64, win-x64, ...) cannot be built from `projectDir` yet, or null. */
function backendProblem(rid, projectDir) {
  const fix = `Publish it for ${rid} first (one target per package run): node scripts/package-prepare.mjs --rid ${rid}`
  const dir = join(projectDir, ...folder), where = folder.join('/')
  const tfm = backendFramework(projectDir)
  if (!tfm) return `Could not read the .NET version from backend/Varia.Backend/Varia.Backend.csproj's <TargetFramework>; update build/backend-check.cjs to match it.`

  const backend = checkApphost({ name: 'Varia.Backend', label: 'SQL backend', rid, tfm, dir, where, fix })
  if (backend.error) return backend.error

  const langHost = checkApphost({ name: 'Varia.Ssis.ScriptLangHost', label: 'C# script language host', rid, tfm, dir, where, fix })
  if (langHost.error) return langHost.error

  const runner = checkApphost({ name: 'Varia.Ssis.Runner', label: 'cross-platform SSIS runner', rid, tfm, dir, where, fix })
  if (runner.error) return runner.error

  const pairs = [
    ['Varia.Backend', backend.deps, 'Varia.Ssis.ScriptLangHost', langHost.deps],
    ['Varia.Backend', backend.deps, 'Varia.Ssis.Runner', runner.deps],
    ['Varia.Ssis.ScriptLangHost', langHost.deps, 'Varia.Ssis.Runner', runner.deps]
  ]
  for (const [leftName, leftDeps, rightName, rightDeps] of pairs) {
    const conflicts = depsVersionConflicts(leftDeps, rightDeps)
    if (conflicts.length > 0) {
      return `The published co-located apphosts (${leftName} vs ${rightName}) in ${where} have incompatible dependency versions (${conflicts.join(', ')}). ${fix}`
    }
  }

  // Clean-room ManagedDTS TypeForwardedTo shims must live strictly inside dts-facade/ and NEVER pollute publish root or .deps.json.
  for (const shim of dtsFacadeShims) {
    if (existsSync(join(dir, shim))) {
      return `Clean-room DtsFacade shim ${shim} must not appear in ${where}/ root (it belongs strictly in ${where}/dts-facade/). ${fix}`
    }
    if (!existsSync(join(dir, 'dts-facade', shim))) {
      return `Missing required DtsFacade TypeForwardedTo shim ${where}/dts-facade/${shim}. ${fix}`
    }
  }
  const shimLowerSet = new Set(dtsFacadeShims.map(s => s.toLowerCase()))
  for (const [hostName, hostDeps] of [['Varia.Backend', backend.deps], ['Varia.Ssis.ScriptLangHost', langHost.deps], ['Varia.Ssis.Runner', runner.deps]]) {
    const inv = extractDepsInventory(hostDeps)
    for (const dllKey of inv.assemblies.keys()) {
      if (shimLowerSet.has(dllKey)) {
        return `Clean-room DtsFacade shim ${dllKey} must not appear in ${hostName}.deps.json runtime targets. ${fix}`
      }
    }
  }

  // The saved index's SQLite: a RID publish copies the one native for its RID to the publish root, not runtimes/<rid>/native/.
  const native = sqliteNative(rid)
  if (!existsSync(join(dir, native))) return `The published SQL backend in ${where} has no ${native} (SQLite's native library for ${rid}). ${fix}`
  // Windows SqlClient loads native SNI from the publish root; Linux and macOS use managed SNI.
  const sni = sniNative(rid)
  if (sni && !existsSync(join(dir, sni))) return `The published SQL backend in ${where} has no ${sni} (SqlClient's native SNI library for ${rid}). ${fix}`
  // Apple silicon refuses to load native code without a signature; builds are unsigned (mac.identity: null), so both
  // SQLite's dylib and the apphost Mach-O executables must carry their own ad-hoc signatures. An identity, once configured, re-signs every Mach-O in the app.
  if (rid === 'osx-arm64' && !machOSigned(join(dir, native))) return `The published SQL backend's ${native} in ${where} carries no code signature, which Apple silicon refuses to load. ${fix}`
  if (rid === 'osx-arm64' && !machOSigned(join(dir, backend.executable))) return `The published SQL backend (${backend.executable}) in ${where} carries no code signature, which Apple silicon refuses to load. ${fix}`
  if (rid === 'osx-arm64' && !machOSigned(join(dir, langHost.executable))) return `The published C# script language host (${langHost.executable}) in ${where} carries no code signature, which Apple silicon refuses to load. ${fix}`
  if (rid === 'osx-arm64' && !machOSigned(join(dir, runner.executable))) return `The published cross-platform SSIS runner (${runner.executable}) in ${where} carries no code signature, which Apple silicon refuses to load. ${fix}`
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

module.exports = { backendFramework, backendProblem, depsVersionConflicts, dtsFacadeShims, sqliteNative, sniNative, machOSigned, glibcNeeded, glibcFloor }
