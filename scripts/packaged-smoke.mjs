import { chromium, expect } from '@playwright/test'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { getCurrentFuseWire } from '@electron/fuses'
import { exited, removeProfile } from './fixtures/owned-app.mjs'
import { closeMs, within } from './fixtures/smoke.mjs'
import { backendReady } from './fixtures/ui.mjs'
import { xvfbArgs } from './fixtures/xvfb.mjs'
import { asarProblems, isReadyToRun, packagedIconProblems, readAsar, readyToRunAssemblies } from './packaged-contents.mjs'

const { fuseMismatches, fuseTarget } = createRequire(import.meta.url)('../build/fuses.cjs')
const { parseDirectoryBuildProps } = createRequire(import.meta.url)('../build/backend-tfm.cjs')
const executablePath = process.env.VARIA_PACKAGED_EXECUTABLE
if (!executablePath) throw new Error('VARIA_PACKAGED_EXECUTABLE must name the packaged application executable.')
const executable = resolve(executablePath)
let currentPhase
const phase = name => { currentPhase = name; console.log(`Packaged smoke: ${name}.`) }

// An AppImage's executable and resources sit compressed in its squashfs: appimage-check.mjs inspect reads its fuses after
// extracting it, and the same build's linux-unpacked run checks the archive and backend below. Here it is only launched.
const appImage = executable.endsWith('.AppImage')
phase('validating packaged contents')
if (!appImage) {
  // The packaged executable carries build/fuses.cjs's fuses: no file: privileges, no Node mode, NODE_OPTIONS or --inspect.
  const wrong = fuseMismatches(await getCurrentFuseWire(fuseTarget(executable)))
  if (wrong.length) throw new Error(`Packaged fuses not applied: ${wrong.join(', ')}`)

  // Every package is bundled into out/: no node_modules in the archive, and main and preload load only Electron and node: modules.
  const resources = process.platform === 'darwin' ? resolve(dirname(executable), '../Resources') : resolve(dirname(executable), 'resources')
  const asar = resolve(resources, 'app.asar')
  const contents = readAsar(asar)
  if (!contents.has('out/main/index.js')) throw new Error(`${asar} does not hold out/main/index.js.`)
  const problems = asarProblems(contents)
  if (problems.length) throw new Error(`Packaged app.asar: ${problems.join('; ')}`)
  const iconProblems = packagedIconProblems(resources, process.platform)
  if (iconProblems.length) throw new Error(`Packaged icon resources: ${iconProblems.join('; ')}`)
  // The backend is published ReadyToRun, while the lazy C# script language host stays IL-only beside it.
  const interpreted = readyToRunAssemblies.filter(name => !isReadyToRun(resolve(resources, 'backend', name)))
  if (interpreted.length) throw new Error(`Packaged backend assemblies are not ReadyToRun: ${interpreted.join(', ')}`)
  const langHostExe = process.platform === 'win32' ? 'Varia.Ssis.ScriptLangHost.exe' : 'Varia.Ssis.ScriptLangHost'
  if (!existsSync(resolve(resources, 'backend', langHostExe))) {
    throw new Error(`Packaged application is missing resources/backend/${langHostExe}.`)
  }
  const langHostDll = resolve(resources, 'backend', 'Varia.Ssis.ScriptLangHost.dll')
  if (!existsSync(langHostDll)) throw new Error('Packaged application is missing resources/backend/Varia.Ssis.ScriptLangHost.dll.')
  if (isReadyToRun(langHostDll)) throw new Error('Packaged Varia.Ssis.ScriptLangHost.dll must remain IL-only (PublishReadyToRun=false).')
  const runnerExe = process.platform === 'win32' ? 'Varia.Ssis.Runner.exe' : 'Varia.Ssis.Runner'
  if (!existsSync(resolve(resources, 'backend', runnerExe))) {
    throw new Error(`Packaged application is missing resources/backend/${runnerExe}.`)
  }
  const runnerDll = resolve(resources, 'backend', 'Varia.Ssis.Runner.dll')
  if (!existsSync(runnerDll)) throw new Error('Packaged application is missing resources/backend/Varia.Ssis.Runner.dll.')
  if (isReadyToRun(runnerDll)) throw new Error('Packaged Varia.Ssis.Runner.dll must remain IL-only (PublishReadyToRun=false).')
  const sdkNupkgPath = resolve(resources, 'ssis-sdk', 'Varia.Ssis.ScriptSdk.nupkg')
  if (!existsSync(sdkNupkgPath)) {
    throw new Error('Packaged application is missing resources/ssis-sdk/Varia.Ssis.ScriptSdk.nupkg.')
  }
  const sdkTfms = parseDirectoryBuildProps()
  if (!sdkTfms) throw new Error('Could not parse <VariaScriptSdkTargetFramework> from backend/Directory.Build.props.')
  if (!readFileSync(sdkNupkgPath).toString('latin1').includes(sdkTfms.scriptSdkLibEntry)) {
    throw new Error(`Packaged resources/ssis-sdk/Varia.Ssis.ScriptSdk.nupkg does not contain ${sdkTfms.scriptSdkLibEntry}.`)
  }
  if (!existsSync(resolve(resources, 'ssis-sdk', 'Varia.Ssis.ScriptProxyShim.dll'))) {
    throw new Error('Packaged application is missing resources/ssis-sdk/Varia.Ssis.ScriptProxyShim.dll.')
  }
  if (existsSync(resolve(resources, 'sqltools-service'))) throw new Error('Packaged application must not bundle retired resources/sqltools-service files.')
  if (process.platform === 'win32' && !existsSync(resolve(resources, 'ssis-host', 'Varia.SsisHost.exe'))) {
    throw new Error('Packaged Windows application is missing resources/ssis-host/Varia.SsisHost.exe.')
  }
  if (process.platform === 'win32' && !existsSync(resolve(resources, 'ssis-host', 'Varia.SsisHost.exe.config'))) {
    throw new Error('Packaged Windows application is missing resources/ssis-host/Varia.SsisHost.exe.config.')
  }
}

// With --inspect fused off, Playwright's Electron launcher cannot attach to main; connect to Chromium's debugging port. A
// packaged build keeps that port only with VARIA_PACKAGED_SMOKE=1 and a profile other than the user's (sandbox-guard.ts):
// VARIA_PACKAGED_PROFILE=<dir>, or a fresh temporary one.
const server = createServer()
await new Promise((resolveListen, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolveListen))
const port = server.address().port
await new Promise(resolveClose => server.close(resolveClose))
const env = { ...process.env, VARIA_PACKAGED_SMOKE: '1' }
delete env.ELECTRON_RUN_AS_NODE
const temporaryProfile = process.env.VARIA_PACKAGED_PROFILE ? undefined : mkdtempSync(join(tmpdir(), 'varia-packaged-smoke-'))
const profile = temporaryProfile ?? resolve(process.env.VARIA_PACKAGED_PROFILE)
const args = [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])]
phase('starting owned application')
const child = spawn(executable, xvfbArgs(args), { env, stdio: 'ignore' })
let browser
async function smoke() {
  phase('connecting to application')
  const deadline = Date.now() + 120000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Packaged application exited before startup: ${child.exitCode}`)
    try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 2000 }); break } catch { await delay(500) }
  }
  if (!browser) throw new Error('Packaged application did not open its debugging port.')
  phase('finding application window')
  let page
  while (Date.now() < deadline && !page) {
    page = browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url() === 'app://varia/index.html')
    if (!page) await delay(250)
  }
  if (!page) throw new Error('Packaged application did not open its window.')
  phase('waiting for editor and backend readiness')
  await expect(page.locator('.monaco-editor[role=code]')).toBeVisible({ timeout: 60000 })
  await expect(backendReady(page)).toHaveText('Ready', { timeout: 60000 })
  phase('checking backend health')
  const health = await page.evaluate(() => window.varia.health())
  expect(health.ok && health.value.protocolVersion).toBe(2)
  expect(health.ok && health.value.smoVersion).toMatch(/^\d+\./)
  // The packaged smoke runs without a key store, so it never opens the saved index: only this native call shows the RID's
  // e_sqlite3 loads from the published layout (on Apple silicon, under its ad-hoc signature).
  expect(health.ok && health.value.sqliteVersion).toMatch(/^3\.\d+\.\d+/)
  phase('checking language availability')
  const languageStatus = await page.evaluate(() => window.varia.languageStatus())
  expect(languageStatus.ok && languageStatus.value.providers.find(provider => provider.id === 'sqlserver')?.configured).toBe(true)
  phase('checking bundled language service')
  const languageDocument = await page.evaluate(async () => {
    const documentId = crypto.randomUUID()
    const result = await window.varia.languageComplete({ documentId, version: 1, text: 'SEL', context: { providerId: 'sqlserver' }, position: { line: 0, character: 3 } })
    await window.varia.languageClose(documentId)
    return result
  })
  expect(languageDocument.ok, JSON.stringify(languageDocument)).toBe(true)
  // Exercise the published ReadyToRun connect path on every OS and native SNI loading on Windows against a closed loopback
  // port: the failure must be a connection/network/timeout error, never BACKEND_ERROR, DllNotFoundException or TypeInitializationException.
  phase('checking SQL Server connect path')
  const closedServer = createServer()
  await new Promise((resolveListen, reject) => closedServer.once('error', reject).listen(0, '127.0.0.1', resolveListen))
  const closedPort = closedServer.address().port
  await new Promise(resolveClose => closedServer.close(resolveClose))
  const connectResult = await page.evaluate(connectPort => window.varia.connect({
    provider: 'sqlserver',
    server: `tcp:127.0.0.1,${connectPort}`,
    database: '',
    authentication: 'sql',
    username: 'sa',
    password: 'not-a-real-password',
    trustServerCertificate: true,
    encrypt: 'mandatory',
    advanced: { connectTimeout: 2, connectRetryCount: 0 }
  }), closedPort)
  expect(connectResult.ok, JSON.stringify(connectResult)).toBe(false)
  expect(connectResult.code, JSON.stringify(connectResult)).not.toBe('BACKEND_ERROR')
  expect(['SQL_ERROR', 'TIMEOUT'], JSON.stringify(connectResult)).toContain(connectResult.code)
  expect(`${connectResult.error ?? ''} ${connectResult.details?.exception ?? ''}`, JSON.stringify(connectResult)).not.toMatch(/DllNotFoundException|TypeInitializationException|Unable to load DLL|Microsoft\.Data\.SqlClient\.SNI/i)
  expect(connectResult.error ?? '', JSON.stringify(connectResult)).toMatch(/network|connect|timeout|time limit|refused|accessible|provider/i)
  // The packaged page cannot read local files either.
  phase('checking file access boundary')
  expect(await page.evaluate(async () => { try { await fetch('file:///'); return 'read' } catch (error) { return error.name } })).toBe('TypeError')
  phase('closing application window')
  await within(page.close(), closeMs, () => { throw new Error('Packaged application window did not close within 45 s.') })
  // macOS keeps an app running with no windows; elsewhere closing the last window quits.
  if (process.platform !== 'darwin') {
    phase('waiting for graceful application exit')
    const exited = child.exitCode !== null || child.signalCode !== null || await within(new Promise(resolveExit => child.once('exit', () => resolveExit(true))), 30000, () => false)
    if (!exited && child.exitCode === null) throw new Error('Packaged application did not exit after closing its window.')
  }
  phase('finished functional checks')
}
try {
  await within(smoke(), 300000, () => { throw new Error(`Packaged smoke did not complete within 300 s during ${currentPhase}.`) })
} catch (error) {
  console.error(`Packaged smoke failed during ${currentPhase}.`, error)
  throw error
} finally {
  phase('stopping owned application')
  let stopFailure
  // End our app before disconnecting CDP: macOS deliberately keeps it alive after its last window closes.
  try {
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform === 'win32') {
        const stopped = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: closeMs })
        if (stopped.error || stopped.status !== 0) stopFailure = new Error('Packaged smoke could not stop its owned application within 45 s.')
      }
      else child.kill('SIGKILL')
    }
  } catch { stopFailure = new Error('Packaged smoke could not stop its owned application.') }
  // The kill returns before the app, its helpers and the backend have let go of the profile's files.
  if (!await exited(child, closeMs)) console.warn('Warning: the packaged application was still running 45 s after it was stopped.')
  try {
    phase('disconnecting application browser')
    if (browser) await within(browser.close().catch(() => {}), closeMs, () => { throw new Error('Packaged browser cleanup did not complete within 45 s.') })
  } finally {
    phase('removing temporary profile')
    // Best effort: a throw here would replace the error that failed the smoke, or fail one that passed.
    if (temporaryProfile) removeProfile(temporaryProfile)
  }
  if (stopFailure) throw stopFailure
}
phase('finished')
