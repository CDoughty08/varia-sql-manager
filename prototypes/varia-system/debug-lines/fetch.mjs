// Brings DNCDbg into the ignored folder artifacts/ of this proof. Nothing of it is unpacked or started before its hash is
// the one in dncdbg.json. It is never installed.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const folder = join(dirname(fileURLToPath(import.meta.url)), 'artifacts')
const wanted = JSON.parse(readFileSync(new URL('dncdbg.json', import.meta.url), 'utf8'))

/** The bytes, if they have the hash that is written down. Otherwise nothing goes on. */
export function checked(bytes, file) {
  const found = createHash('sha256').update(bytes).digest('hex')
  if (found !== file.sha256) throw new Error(`${file.name} has the SHA-256 ${found} and not ${file.sha256}. It was not unpacked.`)
  return bytes
}

async function download(address) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(address)
      if (!response.ok) throw new Error(`status ${response.status}`)
      return Buffer.from(await response.arrayBuffer())
    } catch (error) {
      if (attempt === 3) throw new Error(`${address} could not be read: ${error.message}`, { cause: error })
    }
  }
}

/** Returns the path of the debugger for this system. */
export async function fetchDebugger() {
  const file = wanted.files[`${process.platform}-${process.arch}`]
  if (!file) throw new Error(`This proof names no file of DNCDbg for ${process.platform} ${process.arch}.`)
  mkdirSync(folder, { recursive: true })
  const archive = join(folder, file.name)
  if (!existsSync(archive)) writeFileSync(archive, checked(await download(wanted.source + file.name), file))
  // Also the one from an earlier run.
  checked(readFileSync(archive), file)
  const unpacked = join(folder, 'dncdbg')
  rmSync(unpacked, { recursive: true, force: true })
  mkdirSync(unpacked)
  // The tar of Windows and of a Mac reads .zip too. The one of Git for Windows does not.
  execFileSync(process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar', ['-xf', archive, '-C', unpacked], { stdio: 'pipe' })
  const program = process.platform === 'win32' ? 'dncdbg.exe' : 'dncdbg'
  const found = readdirSync(unpacked, { recursive: true, withFileTypes: true }).find(entry => entry.isFile() && entry.name === program)
  if (!found) throw new Error(`${file.name} has no ${program}.`)
  return join(found.parentPath, program)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const program = await fetchDebugger()
  console.log(readdirSync(dirname(program)).join(', '))
  console.log(execFileSync(program, ['--buildinfo'], { encoding: 'utf8' }).trim())
}
