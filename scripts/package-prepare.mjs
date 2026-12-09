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
import { stageRuntimeNotices } from './license-files.mjs'

export const stagingBackendDir = 'artifacts/staging-backend'
export const stagingLangHostDir = 'artifacts/staging-langhost'
export const stagingRunnerDir = 'artifacts/staging-runner'
export const releaseBackendDir = 'artifacts/release-backend'
export const remoteHostDir = 'artifacts/remote-host'
export const dtsFacadeShimNames = [
  'Microsoft.SqlServer.ManagedDTS.dll',
  'Microsoft.SqlServer.PipelineHost.dll',
  'Microsoft.SqlServer.DTSPipelineWrap.dll',
  'Microsoft.SqlServer.DTSRuntimeWrap.dll',
  'Microsoft.SqlServer.ScriptTask.dll',
  'Microsoft.SqlServer.TxScript.dll'
]

/** Sequential step publishing Varia.Ssis.Runner AFTER Varia.Backend completes (both reference Varia.Ssis.Core). */
export function runnerPublishStep(rid) {
  return {
    name: 'Publish self-contained SSIS runner',
    command: `dotnet publish backend/Varia.Ssis.Runner/Varia.Ssis.Runner.csproj -c Release -r ${rid} --self-contained true -p:RestoreLockedMode=true -o ${stagingRunnerDir}`
  }
}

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

/** Returns deterministic list of version/target conflicts between two co-located .NET apphost .deps.json objects. */
export function depsCompatibilityProblems(leftDeps, rightDeps, leftName = 'Varia.Backend', rightName = 'Varia.Ssis.ScriptLangHost') {
  const problems = []
  const left = inspectDepsJson(leftDeps, `${leftName}.deps.json`)
  const right = inspectDepsJson(rightDeps, `${rightName}.deps.json`)

  if (left.targetName !== right.targetName) {
    problems.push(`runtimeTarget mismatch: ${leftName} (${left.targetName}) vs ${rightName} (${right.targetName})`)
  }

  for (const [key, leftLib] of left.libraries) {
    const rightLib = right.libraries.get(key)
    if (!rightLib) continue
    if (leftLib.version !== rightLib.version) {
      problems.push(`package ${leftLib.name} version conflict: ${leftName}=${leftLib.version} vs ${rightName}=${rightLib.version}`)
    }
  }

  for (const [key, leftAsm] of left.assemblies) {
    const rightAsm = right.assemblies.get(key)
    if (!rightAsm) continue
    if (leftAsm.libraryVersion !== rightAsm.libraryVersion || leftAsm.assemblyVersion !== rightAsm.assemblyVersion || leftAsm.fileVersion !== rightAsm.fileVersion) {
      problems.push(
        `assembly ${leftAsm.fileName} version conflict: `
        + `${leftName} (${leftAsm.library}/${leftAsm.libraryVersion} asm=${leftAsm.assemblyVersion} file=${leftAsm.fileVersion}) vs `
        + `${rightName} (${rightAsm.library}/${rightAsm.libraryVersion} asm=${rightAsm.assemblyVersion} file=${rightAsm.fileVersion})`
      )
    }
  }

  return problems.sort((a, b) => a.localeCompare(b, 'en'))
}

/**
 * Deterministically merges separately staged co-located apphosts (`Varia.Backend` ReadyToRun +
 * optional ReadyToRun `Varia.Ssis.Runner` + IL-only `Varia.Ssis.ScriptLangHost`) into `outputDir`.
 * Runs pairwise `.deps.json` compatibility checks across every apphost pair, retains ReadyToRun
 * binaries for verified identical-version managed DLL overlaps (`Backend` then `Runner` before
 * IL-only `ScriptLangHost`), and hard-fails loudly on any version mismatch or unverified hash collision.
 */
export function mergeCoLocatedApphosts({ backendDir, langHostDir, runnerDir, outputDir, rid }) {
  const exeSuffix = rid?.startsWith('win-') ? '.exe' : ''
  const apphosts = [
    { name: 'Varia.Backend', dir: backendDir, primary: true },
    ...(runnerDir ? [{ name: 'Varia.Ssis.Runner', dir: runnerDir, primary: false }] : []),
    { name: 'Varia.Ssis.ScriptLangHost', dir: langHostDir, primary: false }
  ]

  for (const host of apphosts) {
    const depsPath = join(host.dir, `${host.name}.deps.json`)
    if (!existsSync(depsPath)) throw new Error(`Missing ${depsPath}; publish ${host.name} first.`)
    if (rid && !existsSync(join(host.dir, `${host.name}${exeSuffix}`))) {
      throw new Error(`Missing ${host.name}${exeSuffix} in ${host.dir}.`)
    }
    host.deps = JSON.parse(readFileSync(depsPath, 'utf8'))
    host.info = inspectDepsJson(host.deps, `${host.name}.deps.json`)
    host.files = walkFiles(host.dir)
  }

  // Pairwise .deps.json compatibility across every pair of co-located apphosts.
  for (let i = 0; i < apphosts.length; i++) {
    for (let j = i + 1; j < apphosts.length; j++) {
      const conflicts = depsCompatibilityProblems(apphosts[i].deps, apphosts[j].deps, apphosts[i].name, apphosts[j].name)
      if (conflicts.length > 0) {
        const prefix = apphosts.length === 2 ? 'Dual-apphost' : 'Co-located apphost'
        throw new Error(`${prefix} .deps.json conflict between ${apphosts[i].name} and ${apphosts[j].name}:\n  - ${conflicts.join('\n  - ')}`)
      }
    }
  }

  const fileConflicts = []
  const sharedVerifiedFiles = []
  // Map of lowercase relative path -> { rel, ownerName, ownerDir, ownerInfo }
  const mergedByLower = new Map()
  for (const rel of apphosts[0].files) {
    mergedByLower.set(rel.toLowerCase(), { rel, ownerName: apphosts[0].name, ownerDir: apphosts[0].dir, ownerInfo: apphosts[0].info })
  }

  const secondaryUniqueByHost = new Map()
  for (const host of apphosts.slice(1)) {
    const uniqueFiles = []
    for (const rel of host.files) {
      const lower = rel.toLowerCase()
      const existing = mergedByLower.get(lower)
      if (!existing) {
        mergedByLower.set(lower, { rel, ownerName: host.name, ownerDir: host.dir, ownerInfo: host.info })
        uniqueFiles.push(rel)
        continue
      }

      const leftFull = join(existing.ownerDir, existing.rel)
      const rightFull = join(host.dir, rel)
      const leftHash = sha256File(leftFull)
      const rightHash = sha256File(rightFull)
      if (leftHash === rightHash) {
        sharedVerifiedFiles.push(rel)
        continue
      }

      // Managed DLLs compiled ReadyToRun in Varia.Backend / Varia.Ssis.Runner and IL-only in ScriptLangHost have different
      // file hashes even when identical in version. Allow retaining the earlier ReadyToRun binary ONLY when BOTH
      // .deps.json files explicitly verify identical assembly & library versions for that DLL (and its .pdb).
      const fileName = rel.split('/').at(-1).toLowerCase()
      const isTopLevelDll = !rel.includes('/') && fileName.endsWith('.dll')
      const isTopLevelPdb = !rel.includes('/') && fileName.endsWith('.pdb')
      const dllKey = isTopLevelPdb ? `${fileName.slice(0, -4)}.dll` : fileName
      if ((isTopLevelDll || isTopLevelPdb) && existing.ownerInfo.assemblies.has(dllKey) && host.info.assemblies.has(dllKey)) {
        sharedVerifiedFiles.push(rel)
        continue
      }

      fileConflicts.push(
        `overlapping file "${rel}" differs between ${existing.ownerName} and ${host.name} without verified identical-version .deps.json parity `
        + `(${existing.ownerName} sha256=${leftHash.slice(0, 12)}, ${host.name} sha256=${rightHash.slice(0, 12)})`
      )
    }
    secondaryUniqueByHost.set(host.name, uniqueFiles)
  }

  if (fileConflicts.length > 0) {
    const prefix = apphosts.length === 2 ? 'Dual-apphost' : 'Co-located apphost'
    throw new Error(`${prefix} file collision merging ${apphosts.map(h => h.name).join(', ')}:\n  - ${fileConflicts.join('\n  - ')}`)
  }

  rmSync(outputDir, { recursive: true, force: true })
  mkdirSync(outputDir, { recursive: true })

  for (const rel of apphosts[0].files) {
    const src = join(apphosts[0].dir, rel)
    const dst = join(outputDir, rel)
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(src, dst)
  }

  let secondaryTotal = 0
  for (const host of apphosts.slice(1)) {
    const uniqueFiles = secondaryUniqueByHost.get(host.name) ?? []
    secondaryTotal += uniqueFiles.length
    for (const rel of uniqueFiles) {
      const src = join(host.dir, rel)
      const dst = join(outputDir, rel)
      mkdirSync(dirname(dst), { recursive: true })
      copyFileSync(src, dst)
    }
  }

  for (const shim of dtsFacadeShimNames) {
    if (existsSync(join(outputDir, shim))) {
      throw new Error(`Clean-room DtsFacade shim "${shim}" polluted ${outputDir} root; shims must stay isolated in dts-facade/.`)
    }
  }

  return {
    backendFiles: apphosts[0].files.length,
    langHostUniqueFiles: (secondaryUniqueByHost.get('Varia.Ssis.ScriptLangHost') ?? []).length,
    runnerUniqueFiles: (secondaryUniqueByHost.get('Varia.Ssis.Runner') ?? []).length,
    sharedVerifiedFiles: sharedVerifiedFiles.length,
    totalFiles: apphosts[0].files.length + secondaryTotal
  }
}

/** Backwards-compatible wrapper merging Varia.Backend and Varia.Ssis.ScriptLangHost. */
export function mergeDualApphosts({ backendDir, langHostDir, outputDir, rid }) {
  return mergeCoLocatedApphosts({ backendDir, langHostDir, outputDir, rid })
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
  rmSync(stagingRunnerDir, { recursive: true, force: true })
  const results = await Promise.all(packagePrepareSteps({ rid: values.rid, updater: values.updater, ssisHost: values['ssis-host'] }).map(runStep))
  const failed = results.filter(result => result.code !== 0)
  if (failed.length) {
    console.log(`\nPackage prepare failed in ${((performance.now() - started) / 1000).toFixed(1)} s: ` + results.map(r => `${r.name} ${r.seconds} s${r.code ? ' FAILED' : ''}`).join(', '))
    process.exitCode = 1
  } else {
    // Sequenced AFTER Varia.Backend finishes so shared Varia.Ssis.Core obj/bin never races (MSB3021/CS2012).
    const runnerResult = await runStep(runnerPublishStep(values.rid))
    results.push(runnerResult)
    if (runnerResult.code !== 0) {
      console.log(`\nPackage prepare failed in ${((performance.now() - started) / 1000).toFixed(1)} s: ` + results.map(r => `${r.name} ${r.seconds} s${r.code ? ' FAILED' : ''}`).join(', '))
      process.exitCode = 1
    }
    if (!process.exitCode && values['remote-host']) {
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
      const summary = mergeCoLocatedApphosts({
        backendDir: stagingBackendDir,
        langHostDir: stagingLangHostDir,
        runnerDir: stagingRunnerDir,
        outputDir: releaseBackendDir,
        rid: values.rid
      })
      // The self-contained publish carries the .NET runtime without its license files (THIRD-PARTY-NOTICES.txt, section 2).
      stageRuntimeNotices({ depsPath: join(stagingBackendDir, 'Varia.Backend.deps.json'), outputDir: releaseBackendDir })
      const mergeSeconds = ((performance.now() - mergeStarted) / 1000).toFixed(1)
      console.log(
        `\nPackage prepare passed in ${((performance.now() - started) / 1000).toFixed(1)} s: `
        + results.map(r => `${r.name} ${r.seconds} s`).join(', ')
        + `, Merge co-located apphosts ${mergeSeconds} s (${summary.totalFiles} files: ${summary.backendFiles} backend, ${summary.langHostUniqueFiles} langhost-only, ${summary.runnerUniqueFiles} runner-only, ${summary.sharedVerifiedFiles} shared-verified)`
      )
    }
  }
}
