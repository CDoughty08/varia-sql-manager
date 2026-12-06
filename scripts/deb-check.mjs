// Checks the Linux .deb package (package.yml): archive contents, non-setuid chrome-sandbox, desktop entry, MIME
// associations, AppArmor userns postinst/postrm scripts, bundled backend/SDK/icons, and Electron fuses.
// Usage: node scripts/deb-check.mjs inspect <file.deb>
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { getCurrentFuseWire } from '@electron/fuses'
import { parseDirectoryBuildProps } from '../build/backend-tfm.cjs'

const requiredEntries = [
  './opt/Varia SQL Manager/varia-sql-manager',
  './opt/Varia SQL Manager/chrome-sandbox',
  './opt/Varia SQL Manager/resources/app.asar',
  './opt/Varia SQL Manager/resources/backend/Varia.Backend',
  './opt/Varia SQL Manager/resources/backend/Varia.Ssis.ScriptLangHost',
  './opt/Varia SQL Manager/resources/backend/Varia.Ssis.Runner',
  './opt/Varia SQL Manager/resources/ssis-sdk/Varia.Ssis.ScriptSdk.nupkg',
  './opt/Varia SQL Manager/resources/ssis-sdk/Varia.Ssis.ScriptProxyShim.dll',
  './opt/Varia SQL Manager/resources/icons/256x256.png',
  './usr/share/applications/varia-sql-manager.desktop',
  './usr/share/mime/packages/varia-sql-manager.xml',
  './usr/share/icons/hicolor/256x256/apps/varia-sql-manager.png'
]

/** Parses `dpkg-deb -c` output lines into `{ mode, path }` records. */
export function parseDebListing(output) {
  const entries = []
  for (const line of output.split(/\r?\n/)) {
    const match = /^([dlcbps-][rwxstST-]{9})\s+\S+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.+?)(?:\s+->\s+.+)?$/.exec(line)
    if (match) entries.push({ mode: match[1], path: match[2].trim() })
  }
  return entries
}

/** Validates the archive entries of a .deb package from `dpkg-deb -c`. */
export function debListingProblems(output) {
  const entries = parseDebListing(output)
  const paths = new Set(entries.map(entry => entry.path))
  const problems = []
  for (const required of requiredEntries) {
    if (!paths.has(required)) problems.push(`missing ${required}`)
  }
  if (entries.some(entry => entry.path.includes('sqltools-service'))) {
    problems.push('must not bundle retired resources/sqltools-service files')
  }
  const sandbox = entries.find(entry => entry.path === './opt/Varia SQL Manager/chrome-sandbox')
  if (sandbox && /[sS]/.test(sandbox.mode)) {
    problems.push(`chrome-sandbox must not have setuid/setgid bits (${sandbox.mode})`)
  }
  return problems
}

/** Validates the generated desktop entry inside the .deb package. */
export function debDesktopProblems(text) {
  const problems = []
  if (!/^Exec="\/opt\/Varia SQL Manager\/varia-sql-manager" %U$/m.test(text)) {
    problems.push('Exec line must launch "/opt/Varia SQL Manager/varia-sql-manager" %U without --no-sandbox')
  }
  if (text.includes('--no-sandbox')) problems.push('desktop entry must not pass --no-sandbox')
  if (!/^Icon=varia-sql-manager$/m.test(text)) problems.push('desktop entry must set Icon=varia-sql-manager')
  const mime = /^MimeType=(.*)$/m.exec(text)?.[1] ?? ''
  for (const type of ['application/sql', 'application/xml']) {
    if (!mime.split(';').includes(type)) problems.push(`desktop entry MimeType lacks ${type}`)
  }
  return problems
}

/** Validates the shared-mime-info XML inside the .deb package. */
export function debMimeProblems(xml) {
  const problems = []
  if (!/<mime-type type="application\/sql">[\s\S]*?<glob pattern="\*\.sql"\/>[\s\S]*?<\/mime-type>/.test(xml)) {
    problems.push('MIME XML lacks *.sql -> application/sql')
  }
  if (!/<mime-type type="application\/xml">[\s\S]*?<glob pattern="\*\.sqlplan"\/>[\s\S]*?<\/mime-type>/.test(xml)) {
    problems.push('MIME XML lacks *.sqlplan -> application/xml')
  }
  return problems
}

/** Validates postinst and postrm scripts (LF line endings, AppArmor userns profile, no setuid chrome-sandbox). */
export function debMaintainerScriptProblems(postinst, postrm) {
  const problems = []
  if (postinst.includes('\r')) problems.push('postinst must use LF line endings')
  if (postrm.includes('\r')) problems.push('postrm must use LF line endings')
  if (/chmod\s+(?:[0-7]*[4567][0-7]{3}|[ugoa]*\+[rwxXst]*s)/.test(postinst)) {
    problems.push('postinst must never set setuid/setgid bits on chrome-sandbox')
  }
  for (const snippet of ['/etc/apparmor.d/varia-sql-manager', 'profile "varia-sql-manager" "/opt/Varia SQL Manager/varia-sql-manager"', 'userns,', 'chmod 0755']) {
    if (!postinst.includes(snippet)) problems.push(`postinst lacks ${snippet}`)
  }
  if (/\$\{(?:executable|sanitizedProductName)\}/.test(postinst)) problems.push('postinst left unexpanded electron-builder template macros')
  for (const snippet of ['/etc/apparmor.d/varia-sql-manager', 'apparmor_parser --remove', 'remove|purge']) {
    if (!postrm.includes(snippet)) problems.push(`postrm lacks ${snippet}`)
  }
  if (/\$\{(?:executable|sanitizedProductName)\}/.test(postrm)) problems.push('postrm left unexpanded electron-builder template macros')
  return problems
}

async function inspect(debPath) {
  const list = spawnSync('dpkg-deb', ['-c', debPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (list.status !== 0) throw new Error(`dpkg-deb -c failed (exit ${list.status}): ${list.stderr}`)
  const listingIssues = debListingProblems(list.stdout)
  if (listingIssues.length) throw new Error(`.deb listing issues:\n- ${listingIssues.join('\n- ')}`)

  const work = mkdtempSync(join(tmpdir(), 'varia-deb-check-'))
  try {
    const controlDir = join(work, 'control'), dataDir = join(work, 'data')
    const extractControl = spawnSync('dpkg-deb', ['-e', debPath, controlDir], { encoding: 'utf8' })
    if (extractControl.status !== 0) throw new Error(`dpkg-deb -e failed (exit ${extractControl.status}): ${extractControl.stderr}`)
    const extractData = spawnSync('dpkg-deb', ['-x', debPath, dataDir], { encoding: 'utf8' })
    if (extractData.status !== 0) throw new Error(`dpkg-deb -x failed (exit ${extractData.status}): ${extractData.stderr}`)

    const postinst = readFileSync(join(controlDir, 'postinst'), 'utf8')
    const postrm = readFileSync(join(controlDir, 'postrm'), 'utf8')
    const scriptIssues = debMaintainerScriptProblems(postinst, postrm)
    if (scriptIssues.length) throw new Error(`.deb maintainer script issues:\n- ${scriptIssues.join('\n- ')}`)

    const desktopIssues = debDesktopProblems(readFileSync(join(dataDir, 'usr/share/applications/varia-sql-manager.desktop'), 'utf8'))
    if (desktopIssues.length) throw new Error(`.deb desktop entry issues:\n- ${desktopIssues.join('\n- ')}`)

    const mimeIssues = debMimeProblems(readFileSync(join(dataDir, 'usr/share/mime/packages/varia-sql-manager.xml'), 'utf8'))
    if (mimeIssues.length) throw new Error(`.deb MIME issues:\n- ${mimeIssues.join('\n- ')}`)

    const tfms = parseDirectoryBuildProps()
    if (!tfms) throw new Error('Could not parse <VariaScriptSdkTargetFramework> from backend/Directory.Build.props.')
    const sdkNupkg = readFileSync(join(dataDir, 'opt/Varia SQL Manager/resources/ssis-sdk/Varia.Ssis.ScriptSdk.nupkg'))
    if (!sdkNupkg.toString('latin1').includes(tfms.scriptSdkLibEntry)) {
      throw new Error(`.deb resources/ssis-sdk/Varia.Ssis.ScriptSdk.nupkg does not contain ${tfms.scriptSdkLibEntry}.`)
    }
    if (existsSync(join(dataDir, 'opt/Varia SQL Manager/resources/sqltools-service'))) {
      throw new Error('.deb must not bundle retired resources/sqltools-service files.')
    }

    const { fuseMismatches } = createRequire(import.meta.url)('../build/fuses.cjs')
    const binary = join(dataDir, 'opt/Varia SQL Manager/varia-sql-manager')
    const wrong = fuseMismatches(await getCurrentFuseWire(binary))
    if (wrong.length) throw new Error(`.deb executable lacks its fuses: ${wrong.join(', ')}`)

    console.log('.deb inspected: contents, non-setuid chrome-sandbox, desktop entry, MIME types, AppArmor postinst/postrm, and Electron fuses are as expected.')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [mode, file] = process.argv.slice(2)
  if (mode !== 'inspect' || !file) {
    console.error('Usage: node scripts/deb-check.mjs inspect <file.deb>')
    process.exit(2)
  }
  if (process.platform !== 'linux') throw new Error('The .deb inspect check runs on Linux.')
  await inspect(resolve(file))
}
