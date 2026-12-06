// Prepares all independent packaging inputs concurrently for package.yml:
// electron-vite build, staged self-contained ReadyToRun Varia.Backend + IL-only Varia.Ssis.ScriptLangHost
// (deterministically merged with conflict detection into artifacts/release-backend),
// and (on Windows) NativeAOT update helper + .NET Framework 4.8 SSIS host.
// Each lane holds its output until completion so CI logs stay grouped.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const stagingBackendDir = 'artifacts/staging-backend'
export const stagingLangHostDir = 'artifacts/staging-langhost'
export const releaseBackendDir = 'artifacts/release-backend'
export const remoteHostDir = 'artifacts/remote-host'

export function packagePrepareSteps({ rid, updater = false, ssisHost = false }) {
  const steps = [
    { name: 'Build application', command: 'npx electron-vite build' },
    { name: 'Publish self-contained backend', command: `dotnet publish backend/Varia.Backend/Varia.Backend.csproj -c Release -r ${rid} --self-contained true -p:RestoreLockedMode=true -o ${stagingBackendDir}` },
    { name: 'Publish self-contained script language host', command: `dotnet publish backend/Varia.Ssis.ScriptLangHost/Varia.Ssis.ScriptLangHost.csproj -c Release -r ${rid} --self-contained true -p:RestoreLockedMode=true -o ${stagingLangHostDir}` },
    { name: 'Build bundled Tier B SSIS SDK', command: 'node scripts/build-ssis-sdk.mjs --configuration Release --locked-mode --output artifacts/ssis-sdk' }
  ]
  if (updater) {
    steps.push({ name: 'Publish update helper', command: `dotnet publish backend/Varia.Updater/Varia.Updater.csproj -c Release -r ${rid} -o artifacts/updater` })
  }
  if (ssisHost) {
    steps.push({ name: 'Build Windows SSIS host', command: 'node scripts/build-ssis-host.mjs --configuration Release --locked-mode --output artifacts/ssis-host' })
  }
  return steps
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function walkFiles(root, prefix = '') {
  const results = []
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(root, entry.name)
    if (entry.isDirectory()) results.push(...walkFiles(full, rel))
    else if (entry.isFile()) results.push(rel)
  }
  return results
}

function parseLibraryKey(key) {
  const slash = key.indexOf('/')
  if (slash <= 0) return { name: key, version: '' }
  return { name: key.slice(0, slash), version: key.slice(slash + 1) }
}

/** Extracts package/library versions and managed assembly versions from a .NET .deps.json object. */
export function inspectDepsJson(deps, label) {
  const targetName = deps?.runtimeTarget?.name
  if (typeof targetName !== 'string' || !targetName) throw new Error(`${label} has no readable runtimeTarget.name.`)
  const target = deps?.targets?.[targetName]
  if (!target || typeof target !== 'object') throw new Error(`${label} is missing targets["${targetName}"].`)

  const libraries = new Map()
  for (const [key, meta] of Object.entries(deps.libraries ?? {})) {
    if (meta?.type === 'project') continue
    const { name, version } = parseLibraryKey(key)
    libraries.set(name.toLowerCase(), { name, version, type: meta?.type ?? 'package' })
  }

  const assemblies = new Map()
  for (const [libKey, libEntry] of Object.entries(target)) {
    const isProject = deps.libraries?.[libKey]?.type === 'project'
    const { name: libName, version: libVersion } = parseLibraryKey(libKey)
    for (const [assetPath, info] of Object.entries(libEntry?.runtime ?? {})) {
      const fileName = assetPath.split('/').at(-1)
      if (!fileName || !fileName.toLowerCase().endsWith('.dll')) continue
      assemblies.set(fileName.toLowerCase(), {
        fileName,
        library: libName,
        libraryVersion: libVersion,
        isProject,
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
        isProject,
        assemblyVersion: info?.assemblyVersion ?? '',
        fileVersion: info?.fileVersion ?? ''
      })
    }
  }
  return { targetName, libraries, assemblies }
}

/** Returns deterministic list of version/target conflicts between Varia.Backend.deps.json and Varia.Ssis.ScriptLangHost.deps.json. */
export function depsCompatibilityProblems(backendDeps, langHostDeps) {
  const problems = []
  const left = inspectDepsJson(backendDeps, 'Varia.Backend.deps.json')
  const right = inspectDepsJson(langHostDeps, 'Varia.Ssis.ScriptLangHost.deps.json')

  if (left.targetName !== right.targetName) {
    problems.push(`runtimeTarget mismatch: Varia.Backend (${left.targetName}) vs Varia.Ssis.ScriptLangHost (${right.targetName})`)
  }

  for (const [key, leftLib] of left.libraries) {
    const rightLib = right.libraries.get(key)
    if (!rightLib) continue
    if (leftLib.version !== rightLib.version) {
      problems.push(`package ${leftLib.name} version conflict: Varia.Backend=${leftLib.version} vs Varia.Ssis.ScriptLangHost=${rightLib.version}`)
    }
  }

  for (const [key, leftAsm] of left.assemblies) {
    const rightAsm = right.assemblies.get(key)
    if (!rightAsm) continue
    if (leftAsm.libraryVersion !== rightAsm.libraryVersion || leftAsm.assemblyVersion !== rightAsm.assemblyVersion || leftAsm.fileVersion !== rightAsm.fileVersion) {
      problems.push(
        `assembly ${leftAsm.fileName} version conflict: `
        + `Varia.Backend (${leftAsm.library}/${leftAsm.libraryVersion} asm=${leftAsm.assemblyVersion} file=${leftAsm.fileVersion}) vs `
        + `Varia.Ssis.ScriptLangHost (${rightAsm.library}/${rightAsm.libraryVersion} asm=${rightAsm.assemblyVersion} file=${rightAsm.fileVersion})`
      )
    }
  }

  return problems.sort((a, b) => a.localeCompare(b, 'en'))
}

/**
 * Deterministically merges separately staged Varia.Backend (ReadyToRun) and Varia.Ssis.ScriptLangHost (IL-only)
 * outputs into outputDir. Retains Varia.Backend's ReadyToRun binaries for verified identical-version managed DLL
 * overlaps and hard-fails loudly on any version mismatch or unverified binary hash collision.
 */
export function mergeDualApphosts({ backendDir, langHostDir, outputDir, rid }) {
  const exeSuffix = rid?.startsWith('win-') ? '.exe' : ''
  const backendDepsPath = join(backendDir, 'Varia.Backend.deps.json')
  const langHostDepsPath = join(langHostDir, 'Varia.Ssis.ScriptLangHost.deps.json')
  if (!existsSync(backendDepsPath)) throw new Error(`Missing ${backendDepsPath}; publish Varia.Backend first.`)
  if (!existsSync(langHostDepsPath)) throw new Error(`Missing ${langHostDepsPath}; publish Varia.Ssis.ScriptLangHost first.`)
  if (rid && !existsSync(join(backendDir, `Varia.Backend${exeSuffix}`))) {
    throw new Error(`Missing Varia.Backend${exeSuffix} in ${backendDir}.`)
  }
  if (rid && !existsSync(join(langHostDir, `Varia.Ssis.ScriptLangHost${exeSuffix}`))) {
    throw new Error(`Missing Varia.Ssis.ScriptLangHost${exeSuffix} in ${langHostDir}.`)
  }

  const backendDeps = JSON.parse(readFileSync(backendDepsPath, 'utf8'))
  const langHostDeps = JSON.parse(readFileSync(langHostDepsPath, 'utf8'))
  const conflicts = depsCompatibilityProblems(backendDeps, langHostDeps)
  if (conflicts.length > 0) {
    throw new Error(`Dual-apphost .deps.json conflict between Varia.Backend and Varia.Ssis.ScriptLangHost:\n  - ${conflicts.join('\n  - ')}`)
  }

  const backendInfo = inspectDepsJson(backendDeps, 'Varia.Backend.deps.json')
  const langHostInfo = inspectDepsJson(langHostDeps, 'Varia.Ssis.ScriptLangHost.deps.json')

  const backendFiles = walkFiles(backendDir)
  const langHostFiles = walkFiles(langHostDir)
  const backendSet = new Set(backendFiles.map(file => file.toLowerCase()))
  const backendActualByLower = new Map(backendFiles.map(file => [file.toLowerCase(), file]))

  const fileConflicts = []
  const sharedVerifiedFiles = []
  const langHostUniqueFiles = []

  for (const rel of langHostFiles) {
    const lower = rel.toLowerCase()
    if (!backendSet.has(lower)) {
      langHostUniqueFiles.push(rel)
      continue
    }

    const backendRel = backendActualByLower.get(lower)
    const leftFull = join(backendDir, backendRel)
    const rightFull = join(langHostDir, rel)
    const leftHash = sha256File(leftFull)
    const rightHash = sha256File(rightFull)
    if (leftHash === rightHash) {
      sharedVerifiedFiles.push(rel)
      continue
    }

    // Managed DLLs compiled ReadyToRun in Varia.Backend and IL-only in ScriptLangHost have different file hashes
    // even when identical in version. Allow retaining Varia.Backend's R2R binary ONLY when BOTH .deps.json files
    // explicitly verify identical assembly & library versions for that DLL (and its companion .pdb).
    const fileName = rel.split('/').at(-1).toLowerCase()
    const isTopLevelDll = !rel.includes('/') && fileName.endsWith('.dll')
    const isTopLevelPdb = !rel.includes('/') && fileName.endsWith('.pdb')
    const dllKey = isTopLevelPdb ? `${fileName.slice(0, -4)}.dll` : fileName
    if ((isTopLevelDll || isTopLevelPdb) && backendInfo.assemblies.has(dllKey) && langHostInfo.assemblies.has(dllKey)) {
      sharedVerifiedFiles.push(rel)
      continue
    }

    fileConflicts.push(
      `overlapping file "${rel}" differs between staging dirs without verified identical-version .deps.json parity `
      + `(backend sha256=${leftHash.slice(0, 12)}, langhost sha256=${rightHash.slice(0, 12)})`
    )
  }

  if (fileConflicts.length > 0) {
    throw new Error(`Dual-apphost file collision merging Varia.Backend and Varia.Ssis.ScriptLangHost:\n  - ${fileConflicts.join('\n  - ')}`)
  }

  rmSync(outputDir, { recursive: true, force: true })
  mkdirSync(outputDir, { recursive: true })

  for (const rel of backendFiles) {
    const src = join(backendDir, rel)
    const dst = join(outputDir, rel)
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(src, dst)
  }

  for (const rel of langHostUniqueFiles) {
    const src = join(langHostDir, rel)
    const dst = join(outputDir, rel)
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(src, dst)
  }

  return {
    backendFiles: backendFiles.length,
    langHostUniqueFiles: langHostUniqueFiles.length,
    sharedVerifiedFiles: sharedVerifiedFiles.length,
    totalFiles: backendFiles.length + langHostUniqueFiles.length
  }
}

function runStep({ name, command }) {
  return new Promise(resolve => {
    const started = performance.now(), chunks = []
    const child = spawn(command, { shell: true, env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? '1' } })
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.stderr.on('data', chunk => chunks.push(chunk))
    child.on('close', code => {
      const seconds = ((performance.now() - started) / 1000).toFixed(1)
      process.stdout.write(`\n::group::${name} (${seconds} s${code ? `, exit ${code}` : ''})\n${Buffer.concat(chunks).toString()}\n::endgroup::\n`)
      resolve({ name, code: code ?? 1, seconds })
    })
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      rid: { type: 'string' },
      updater: { type: 'boolean', default: false },
      'ssis-host': { type: 'boolean', default: false },
      'remote-host': { type: 'boolean', default: false }
    }
  })
  if (!values.rid) {
    console.error('Usage: node scripts/package-prepare.mjs --rid <rid> [--updater] [--ssis-host] [--remote-host]')
    process.exit(2)
  }
  const started = performance.now()
  rmSync(stagingBackendDir, { recursive: true, force: true })
  rmSync(stagingLangHostDir, { recursive: true, force: true })
  const results = await Promise.all(packagePrepareSteps({ rid: values.rid, updater: values.updater, ssisHost: values['ssis-host'] }).map(runStep))
  const failed = results.filter(result => result.code !== 0)
  if (failed.length) {
    console.log(`\nPackage prepare failed in ${((performance.now() - started) / 1000).toFixed(1)} s: ` + results.map(r => `${r.name} ${r.seconds} s${r.code ? ' FAILED' : ''}`).join(', '))
    process.exitCode = 1
  } else {
    if (values['remote-host']) {
      // Sequenced after --ssis-host so artifacts/ssis-host/Varia.SsisHost.exe is copied into artifacts/remote-host/ssis-host/.
      const remoteResult = await runStep({
        name: 'Build standalone Windows SSIS remote host',
        command: `node scripts/build-ssis-remote-host.mjs --configuration Release --rid ${values.rid} --locked-mode --output ${remoteHostDir}`
      })
      results.push(remoteResult)
      if (remoteResult.code !== 0) {
        console.log(`\nPackage prepare failed in ${((performance.now() - started) / 1000).toFixed(1)} s: ` + results.map(r => `${r.name} ${r.seconds} s${r.code ? ' FAILED' : ''}`).join(', '))
        process.exitCode = 1
      }
    }
    if (!process.exitCode) {
      const mergeStarted = performance.now()
      const summary = mergeDualApphosts({
        backendDir: stagingBackendDir,
        langHostDir: stagingLangHostDir,
        outputDir: releaseBackendDir,
        rid: values.rid
      })
      const mergeSeconds = ((performance.now() - mergeStarted) / 1000).toFixed(1)
      console.log(
        `\nPackage prepare passed in ${((performance.now() - started) / 1000).toFixed(1)} s: `
        + results.map(r => `${r.name} ${r.seconds} s`).join(', ')
        + `, Merge dual apphosts ${mergeSeconds} s (${summary.totalFiles} files: ${summary.backendFiles} backend, ${summary.langHostUniqueFiles} langhost-only, ${summary.sharedVerifiedFiles} shared-verified)`
      )
    }
  }
}
