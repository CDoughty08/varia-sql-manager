// What a package holds, for scripts/packaged-smoke.mjs (issue #163).
//
// app.asar: electron-vite bundles every package into out/ (Varia
// has no runtime dependencies), so the archive holds no node_modules, and main and preload load only Electron and
// Node's own modules: a package listed in `dependencies` again would be left external and shipped whole.
//
// The backend: the release publish is ReadyToRun (Varia.Backend.csproj), so Varia and its packages carry native code
// instead of being JIT-compiled on every launch and first use.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The archive's files by path ('/'-separated, no leading slash), each with a reader of its bytes. */
export function readAsar(path) {
  const fd = openSync(path, 'r')
  const read = (position, length) => { const bytes = Buffer.alloc(length); readSync(fd, bytes, 0, length, position); return bytes }
  try {
    // Two Chromium pickles: the header's size, then the header, a JSON string.
    const headerSize = read(4, 4).readUInt32LE(0)
    const header = read(8, headerSize)
    const json = JSON.parse(header.toString('utf8', 8, 8 + header.readUInt32LE(4)))
    const files = new Map()
    const walk = (node, prefix) => {
      for (const [name, entry] of Object.entries(node.files ?? {})) {
        const path = prefix ? `${prefix}/${name}` : name
        if (entry.files) walk(entry, path)
        else files.set(path, entry)
      }
    }
    walk(json, '')
    const contents = new Map()
    for (const [name, entry] of files) {
      const bytes = entry.unpacked || entry.link ? Buffer.alloc(0) : read(8 + headerSize + Number(entry.offset), entry.size)
      contents.set(name, bytes)
    }
    return contents
  } finally { closeSync(fd) }
}

/** The modules a bundled script loads by bare name: static imports, re-exports, dynamic imports and requires. */
export function bareImports(code) {
  const names = new Set()
  for (const pattern of [/^\s*(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"'./][^"']*)["']/gm, /^\s*import\s*["']([^"'./][^"']*)["']/gm, /\b(?:import|require)\(\s*["']([^"'./][^"']*)["']\s*\)/g])
    for (const match of code.matchAll(pattern)) names.add(match[1])
  return [...names]
}

// Node's own modules load whether or not they carry the node: prefix (`path` as well as `node:path`).
const builtIn = name => name === 'electron' || name.startsWith('node:') || isBuiltin(name)

/** out/main's and out/preload's scripts under `root` (the project), keyed as app.asar keys them ('out/main/index.js'). */
export function builtScripts(root) {
  const contents = new Map()
  for (const part of ['main', 'preload']) {
    const folder = join(root, 'out', part)
    if (!existsSync(folder)) continue
    for (const name of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
      const path = join(folder, name)
      if (/\.(c|m)?js$/.test(name) && statSync(path).isFile()) contents.set(`out/${part}/${name.split(sep).join('/')}`, readFileSync(path))
    }
  }
  return contents
}

/** Problems with the files an app.asar holds: any node_modules, and any main or preload module a script loads by a name other than Electron's or Node's own. */
export function asarProblems(contents) {
  const problems = []
  const modules = [...contents.keys()].filter(name => name.split('/').includes('node_modules'))
  if (modules.length) problems.push(`app.asar holds ${modules.length} node_modules files, such as ${modules[0]}`)
  for (const [name, bytes] of contents) {
    if (!/^out\/(main|preload)\/.*\.(c|m)?js$/.test(name)) continue
    for (const loaded of bareImports(bytes.toString('utf8')).filter(loaded => !builtIn(loaded))) problems.push(`${name} loads ${loaded}, which is not bundled`)
  }
  return problems
}

/**
 * Whether the managed PE file at `path` is ReadyToRun: its CLI header's ManagedNativeHeader points at a READYTORUN_HEADER,
 * whose signature is 'RTR'. An IL-only assembly has no such header.
 */
export function isReadyToRun(path) {
  const pe = readFileSync(path)
  try { return readyToRunHeader(pe) } catch (error) { if (error instanceof RangeError) return false; throw error }
}
function readyToRunHeader(pe) {
  if (pe.length < 0x40 || pe.readUInt16LE(0) !== 0x5a4d) return false
  const header = pe.readUInt32LE(0x3c)
  if (pe.readUInt32LE(header) !== 0x00004550) return false
  const sections = pe.readUInt16LE(header + 6), optional = header + 24, optionalSize = pe.readUInt16LE(header + 20)
  const directories = optional + (pe.readUInt16LE(optional) === 0x20b ? 112 : 96)
  const offsetOf = rva => {
    for (let i = 0, table = optional + optionalSize; i < sections; i++, table += 40) {
      const virtual = pe.readUInt32LE(table + 12), size = Math.max(pe.readUInt32LE(table + 8), pe.readUInt32LE(table + 16))
      if (rva >= virtual && rva < virtual + size) return rva - virtual + pe.readUInt32LE(table + 20)
    }
    return undefined
  }
  const cli = offsetOf(pe.readUInt32LE(directories + 14 * 8))
  if (cli === undefined) return false
  const native = pe.readUInt32LE(cli + 64) && offsetOf(pe.readUInt32LE(cli + 64))
  return native !== undefined && native !== 0 && pe.readUInt32LE(native) === 0x00525452
}

/** The backend assemblies a package must carry precompiled: Varia's own and the ones every connect and Script As loads. */
export const readyToRunAssemblies = ['Varia.Backend.dll', 'Microsoft.Data.SqlClient.dll', 'Microsoft.SqlServer.Smo.dll']

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** Required sizes for Linux hicolor PNGs, Windows ICO frames, and macOS ICNS PNG chunks. */
export const requiredLinuxIconSizes = [16, 32, 48, 64, 128, 256, 512]
export const requiredIcoSizes = [16, 24, 32, 48, 64, 128, 256]
export const requiredIcnsChunks = ['ic07', 'ic08', 'ic09', 'ic10', 'ic13', 'ic14']

function pngDimensions(bytes) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(pngSignature) || bytes.toString('ascii', 12, 16) !== 'IHDR') return null
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

function icoFrameSizes(bytes) {
  if (bytes.length < 6 || bytes.readUInt16LE(0) !== 0 || bytes.readUInt16LE(2) !== 1) return null
  const count = bytes.readUInt16LE(4)
  if (count === 0 || bytes.length < 6 + count * 16) return null
  const sizes = []
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16
    const width = bytes[entry] || 256, height = bytes[entry + 1] || 256
    const size = bytes.readUInt32LE(entry + 8), offset = bytes.readUInt32LE(entry + 12)
    if (width !== height || size < 40 || offset + size > bytes.length) return null
    const payload = bytes.subarray(offset, offset + size)
    const isPng = payload.subarray(0, 8).equals(pngSignature)
    const isDib = payload.readUInt32LE(0) === 40 && payload.readInt32LE(4) === width
    if (!isPng && !isDib) return null
    sizes.push(width)
  }
  return sizes
}

function icnsPngChunks(bytes) {
  if (bytes.length < 8 || bytes.toString('ascii', 0, 4) !== 'icns' || bytes.readUInt32BE(4) !== bytes.length) return null
  const chunks = new Set()
  let offset = 8
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString('ascii', offset, offset + 4)
    const size = bytes.readUInt32BE(offset + 4)
    if (size < 8 || offset + size > bytes.length) return null
    const payload = bytes.subarray(offset + 8, offset + size)
    if (pngDimensions(payload)) chunks.add(type)
    offset += size
  }
  return offset === bytes.length ? chunks : null
}

/** Problems with the OS application icons shipped under `build/`. */
export function appIconProblems(root) {
  const problems = []
  const icoPath = join(root, 'build', 'icon.ico')
  if (!existsSync(icoPath)) problems.push('missing build/icon.ico')
  else {
    const sizes = icoFrameSizes(readFileSync(icoPath))
    if (!sizes) problems.push('build/icon.ico is not a valid ICO file')
    else {
      const missing = requiredIcoSizes.filter(size => !sizes.includes(size))
      if (missing.length) problems.push(`build/icon.ico lacks sizes: ${missing.join(', ')}`)
    }
  }
  const icnsPath = join(root, 'build', 'icon.icns')
  if (!existsSync(icnsPath)) problems.push('missing build/icon.icns')
  else {
    const chunks = icnsPngChunks(readFileSync(icnsPath))
    if (!chunks) problems.push('build/icon.icns is not a valid ICNS file')
    else {
      const missing = requiredIcnsChunks.filter(chunk => !chunks.has(chunk))
      if (missing.length) problems.push(`build/icon.icns lacks PNG chunks: ${missing.join(', ')}`)
    }
  }
  const pngPath = join(root, 'build', 'icon.png')
  if (!existsSync(pngPath)) problems.push('missing build/icon.png')
  else {
    const dims = pngDimensions(readFileSync(pngPath))
    if (!dims || dims.width !== 512 || dims.height !== 512) problems.push('build/icon.png must be a 512x512 PNG')
  }
  for (const size of requiredLinuxIconSizes) {
    const rel = `build/icons/${size}x${size}.png`
    const filePath = join(root, 'build', 'icons', `${size}x${size}.png`)
    if (!existsSync(filePath)) { problems.push(`missing ${rel}`); continue }
    const dims = pngDimensions(readFileSync(filePath))
    if (!dims || dims.width !== size || dims.height !== size) problems.push(`${rel} must be a ${size}x${size} PNG`)
  }
  return problems
}

/** Problems with the packaged OS icon resources inside an unpacked app's `resources` (or macOS `Resources`) directory. */
export function packagedIconProblems(resourcesDir, platform = process.platform) {
  const problems = []
  if (platform === 'linux') {
    const linuxIcon = join(resourcesDir, 'icons', '256x256.png')
    if (!existsSync(linuxIcon)) problems.push('missing resources/icons/256x256.png')
    else {
      const dims = pngDimensions(readFileSync(linuxIcon))
      if (!dims || dims.width !== 256 || dims.height !== 256) problems.push('resources/icons/256x256.png is not a valid 256x256 PNG')
    }
  } else if (platform === 'darwin') {
    const macIcon = join(resourcesDir, 'icon.icns')
    if (!existsSync(macIcon)) problems.push('missing Resources/icon.icns')
    else {
      const chunks = icnsPngChunks(readFileSync(macIcon))
      if (!chunks || requiredIcnsChunks.some(chunk => !chunks.has(chunk))) problems.push('Resources/icon.icns is not a valid ICNS bundle icon')
    }
  } else if (platform === 'win32') {
    const winIcon = join(resourcesDir, 'icons', 'icon.ico')
    if (!existsSync(winIcon)) problems.push('missing resources/icons/icon.ico')
    else {
      const sizes = icoFrameSizes(readFileSync(winIcon))
      if (!sizes || requiredIcoSizes.some(size => !sizes.includes(size))) problems.push('resources/icons/icon.ico is not a valid Windows ICO icon')
    }
  }
  return problems
}

// node scripts/packaged-contents.mjs: the same check of main and preload on the build in out/ (npm run check and
// build:smoke run it after electron-vite build), so a pull request learns of an unbundled import before a release does.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const built = builtScripts(process.cwd())
  if (!built.has('out/main/index.js')) { console.error('out/main/index.js is missing: run electron-vite build first.'); process.exit(1) }
  const problems = asarProblems(built)
  if (problems.length) { console.error(`The build loads modules it does not bundle: ${problems.join('; ')}`); process.exit(1) }
  if (existsSync(join(process.cwd(), 'build'))) {
    const iconProblems = appIconProblems(process.cwd())
    if (iconProblems.length) { console.error(`Application icon assets have problems: ${iconProblems.join('; ')}`); process.exit(1) }
  }
  console.log(`out/main and out/preload load only Electron and Node's own modules (${built.size} scripts).`)
}
