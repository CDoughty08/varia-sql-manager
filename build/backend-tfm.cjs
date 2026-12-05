const { existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')

const repoRoot = join(__dirname, '..')

/** Derives a human-readable .NET display label from a modern TFM (e.g. 'net11.0' -> '.NET 11'). */
function formatDotNetDisplayName(tfm) {
  const match = /^net(\d+)\.0$/i.exec(String(tfm ?? '').trim())
  return match ? `.NET ${match[1]}` : String(tfm ?? '')
}

/** Reads simple MSBuild `<PropertyName>value</PropertyName>` declarations from a props file. */
function readMsBuildProperties(filePath) {
  let xml
  try { xml = readFileSync(filePath, 'utf8') } catch { return undefined }
  const stripped = xml.replace(/<!--[\s\S]*?-->/g, '')
  const props = new Map()
  for (const match of stripped.matchAll(/<([A-Za-z_][A-Za-z0-9_]*)>([^<]+)<\/\1>/g)) {
    props.set(match[1], match[2].trim())
  }
  return props
}

/** Resolves simple `$(PropName)` chains inside a parsed MSBuild property map. */
function resolvePropertyValue(raw, props, maxDepth = 4) {
  let current = raw?.trim()
  for (let depth = 0; depth < maxDepth && current; depth++) {
    const ref = /^\$\(([A-Za-z_][A-Za-z0-9_]*)\)$/.exec(current)
    if (!ref) return current
    current = props?.get(ref[1])
  }
  return current
}

/**
 * Parses `backend/Directory.Build.props` under `projectDir` (falling back to the repository root when
 * `fallbackToRepo` is true) and returns normalized modern .NET & Tier B Script SDK TFM metadata.
 */
function parseDirectoryBuildProps(projectDir = repoRoot, { fallbackToRepo = false } = {}) {
  const localPath = join(projectDir, 'backend', 'Directory.Build.props')
  const propsPath = existsSync(localPath) ? localPath : (fallbackToRepo ? join(repoRoot, 'backend', 'Directory.Build.props') : localPath)
  const props = readMsBuildProperties(propsPath)
  if (!props) return undefined

  const netTfm = resolvePropertyValue(props.get('VariaNetTargetFramework'), props)
  const scriptSdkTfm = resolvePropertyValue(props.get('VariaScriptSdkTargetFramework') ?? netTfm, props)
  const netMatch = /^net(\d+)\.(\d+)$/i.exec(netTfm ?? '')
  const sdkMatch = /^net(\d+)\.(\d+)$/i.exec(scriptSdkTfm ?? '')
  if (!netMatch || !sdkMatch) return undefined

  const normalizedNetTfm = `net${netMatch[1]}.${netMatch[2]}`
  const normalizedSdkTfm = `net${sdkMatch[1]}.${sdkMatch[2]}`
  return {
    netTfm: normalizedNetTfm,
    netVersion: `${netMatch[1]}.${netMatch[2]}`,
    netMajor: Number(netMatch[1]),
    netDisplayName: formatDotNetDisplayName(normalizedNetTfm),
    scriptSdkTfm: normalizedSdkTfm,
    scriptSdkVersion: `${sdkMatch[1]}.${sdkMatch[2]}`,
    scriptSdkMajor: Number(sdkMatch[1]),
    scriptSdkDisplayName: formatDotNetDisplayName(normalizedSdkTfm),
    scriptSdkLibEntry: `lib/${normalizedSdkTfm}/Varia.Ssis.ScriptSdk.dll`,
    scriptSdkXmlEntry: `lib/${normalizedSdkTfm}/Varia.Ssis.ScriptSdk.xml`
  }
}

/**
 * Resolves a single `<TargetFramework>` element from `csprojPath` to its `major.minor` version string (e.g. '11.0'),
 * supporting both literal `net11.0` and `$(VariaNetTargetFramework)` indirection through `backend/Directory.Build.props`.
 * Returns undefined when missing or when `<TargetFrameworks>` (plural) is used instead.
 */
function resolveProjectFramework(csprojPath, projectDir = repoRoot) {
  let xml
  try { xml = readFileSync(csprojPath, 'utf8') } catch { return undefined }
  const stripped = xml.replace(/<!--[\s\S]*?-->/g, '')
  const match = /<TargetFramework>([^<]+)<\/TargetFramework>/.exec(stripped)
  if (!match) return undefined
  const raw = match[1].trim()
  const literal = /^net(\d+\.\d+)$/i.exec(raw)
  if (literal) return literal[1]
  const props = readMsBuildProperties(join(projectDir, 'backend', 'Directory.Build.props'))
  const resolved = resolvePropertyValue(raw, props)
  return /^net(\d+\.\d+)$/i.exec(resolved ?? '')?.[1]
}

module.exports = {
  formatDotNetDisplayName,
  parseDirectoryBuildProps,
  resolveProjectFramework
}
