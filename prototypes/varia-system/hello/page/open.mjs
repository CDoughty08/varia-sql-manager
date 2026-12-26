// Opens page.html in the Electron of the repository, in its sandbox as in the app.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import electron from 'electron'

// A terminal inside an Electron app may pass this on, and then Electron starts as plain Node.
const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env
const { status, error } = spawnSync(electron, [fileURLToPath(new URL('main.mjs', import.meta.url))], { env, stdio: 'inherit', timeout: 60_000 })
if (error) console.error(error.message)
process.exitCode = status ?? 1
