// Builds the library of OpenSSL for a Mac with Apple silicon, from the official source, and hands it to the later phases.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'

const version = '3.5.10'
const sha256 = '809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03'
const source = `https://github.com/openssl/openssl/releases/download/openssl-${version}/openssl-${version}.tar.gz`

if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error(`This builds only on a Mac with Apple silicon, not on ${process.platform} ${process.arch}.`)
const work = mkdtempSync(join(tmpdir(), 'varia-openssl-'))
// The oldest macOS that .NET 11 supports. Without it the file would need the macOS of this machine.
const env = { ...process.env, MACOSX_DEPLOYMENT_TARGET: '15.0' }
// What a program says about an error is part of the message when it fails. OpenSSL's build also writes much there that is none.
const run = (program, args, options = {}) => execFileSync(program, args, { cwd: work, env, stdio: 'pipe', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })

async function download() {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(source)
      if (!response.ok) throw new Error(`status ${response.status}`)
      return Buffer.from(await response.arrayBuffer())
    } catch (error) {
      if (attempt === 3) throw new Error(`${source} could not be read: ${error.message}`, { cause: error })
    }
  }
}

try {
  const archive = await download()
  const found = createHash('sha256').update(archive).digest('hex')
  if (found !== sha256) throw new Error(`The source has the SHA-256 ${found} and not ${sha256}.`)
  console.log(`Source: openssl-${version}.tar.gz, SHA-256 ${found}`)
  writeFileSync(join(work, 'source.tar.gz'), archive)
  run('tar', ['-xzf', 'source.tar.gz'])
  const folder = join(work, `openssl-${version}`)
  console.log(`License: ${readFileSync(join(folder, 'LICENSE.txt'), 'utf8').split('\n').slice(0, 3).map(line => line.trim()).filter(Boolean).join(', ')}`)

  // no-autoload-config and a folder that does not exist: this copy never reads a settings file of the machine. The program
  // also asks for this folder, to know the copy again. no-dso: it never loads another library.
  const options = ['darwin64-arm64-cc', 'shared', 'no-apps', 'no-docs', 'no-tests', 'no-legacy', 'no-dso', 'no-autoload-config', '--prefix=/var/empty/varia', '--openssldir=/var/empty/varia']
  console.log(`Options: ${options.join(' ')}`)
  const started = Date.now()
  run('./Configure', options, { cwd: folder })
  for (const target of ['build_generated', 'libcrypto.3.dylib']) run('make', ['-j', String(availableParallelism()), target], { cwd: folder })
  console.log(`Built in ${Math.round((Date.now() - started) / 1000)} seconds`)

  const library = join(process.env.VARIA_PROOF_OUT, 'libcrypto.3.dylib')
  copyFileSync(join(folder, 'libcrypto.3.dylib'), library)
  const megabytes = path => `${(statSync(path).size / 1e6).toFixed(2)} MB`
  const stripped = join(work, 'stripped.dylib')
  run('strip', ['-x', '-o', stripped, library])
  run('gzip', ['-9', '-k', stripped])
  console.log(`Size: ${megabytes(library)}, without local names ${megabytes(stripped)}, that one packed ${megabytes(`${stripped}.gz`)}`)
  console.log(run('file', [library]).trim())
  console.log(run('vtool', ['-show-build', library]).trim())
  console.log(run('otool', ['-L', library]).trim())
  // codesign writes this to the error output.
  console.log(`The signature that the build made by itself:\n${run('/bin/sh', ['-c', 'codesign --display --verbose=2 "$0" 2>&1', library]).trim()}`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
