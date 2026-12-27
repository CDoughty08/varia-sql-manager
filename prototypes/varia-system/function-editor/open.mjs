// Builds the page with the vite of the repository and opens it in its Electron: node open.mjs draw|look
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import electron from 'electron'
import { build } from 'vite'

const here = fileURLToPath(new URL('.', import.meta.url)), work = mkdtempSync(join(tmpdir(), 'varia-proof-function-')), mode = process.argv[2] ?? 'look'
try {
  await build({ configFile: false, root: here, base: './', logLevel: 'warn', build: { outDir: join(work, 'page'), emptyOutDir: true, target: 'esnext', chunkSizeWarningLimit: 4000 } })
  // A terminal inside an Electron app may pass this on, and then Electron starts as plain Node.
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
  process.exitCode = await new Promise((done, failed) => {
    const child = spawn(electron, [join(here, 'main.mjs'), mode, join(work, 'page')], { env, stdio: 'inherit' })
    // Somebody who looks at it may take any time.
    const late = mode === 'look' ? undefined : setTimeout(() => { console.error('Electron did not end within 5 minutes.'); child.kill() }, 300_000)
    child.once('error', failed)
    child.once('close', code => { clearTimeout(late); done(code ?? 1) })
  })
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
