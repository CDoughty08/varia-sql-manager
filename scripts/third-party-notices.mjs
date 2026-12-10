// Writes THIRD-PARTY-NOTICES.txt: the attributions and license texts of everything a packaged Varia redistributes.
// - npm: the packages electron-vite bundles into out/, found as the dependency closure (package-lock.json) of the bare
//   imports under src/, with each package's own license files from node_modules.
// - NuGet: backend/package-licenses.json (scripts/package-licenses.mjs), with each package's copyright and license files
//   from the local NuGet cache (restore Varia.SqlManager.slnx and Varia.SsisHost.slnx first).
// Electron/Chromium and the .NET runtime ship their own notice files in the package and are only described here.
// tests/license.test.ts keeps the file in step. Usage: node scripts/third-party-notices.mjs
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const noticesPath = 'THIRD-PARTY-NOTICES.txt'
/** The text the Windows installer's license page shows (electron-builder.yml, nsis.license). */
export const installerLicensePath = 'build/installer-license.txt'
const licenseFile = /^(licen[sc]e|notice|copying|third-?party-?notices)(\.|-|$)/i
/** Packages that carry only type declarations, which no bundle contains. */
const typesOnly = /^@types\/|^@webgpu\/types$/
/** Where a package offers a choice of licenses, the one Varia takes. */
const elected = new Map([['dompurify', 'Apache-2.0']])
/** NuGet packages that name their license only by URL, read and found to be this license (tests/backend-licenses.test.ts). */
const urlLicenses = new Map([
  ['https://github.com/MiloszKrajewski/K4os.Compression.LZ4/blob/master/LICENSE?raw=true', 'MIT'],
  ['https://raw.githubusercontent.com/MiloszKrajewski/K4os.Hash.xxHash/master/LICENSE', 'MIT'],
  ['https://github.com/Microsoft/dotnet/blob/master/LICENSE', 'MIT']
])
/** License text for a package that names a license without shipping its text. */
const standardTexts = {
  MIT: `MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`,
  'BSD-3-Clause': `BSD 3-Clause License

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the
following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following
   disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following
   disclaimer in the documentation and/or other materials provided with the distribution.
3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote
   products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY,
WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF
THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`,
  'Apache-2.0': () => readFileSync('build/licenses/Apache-2.0.txt', 'utf8')
}

/** One text however it was checked out or saved: no BOM, LF, no trailing blanks. */
function normalise(text) {
  return text.replace(/^\u{FEFF}/u, '').replace(/\r\n?/g, '\n').split('\n').map(line => line.trimEnd()).join('\n').replace(/^\n+|\n+$/g, '')
}

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = `${dir}/${entry.name}`
    return entry.isDirectory() ? sourceFiles(path) : /\.tsx?$/.test(entry.name) ? [path] : []
  })
}

/** The npm packages the application's source imports by bare name (Electron is the runtime, not a bundled package). */
export function importedPackages(lock, dir = 'src') {
  const names = new Set()
  for (const file of sourceFiles(dir)) {
    for (const match of readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*\(?\s*'([^'.][^']*)'/g)) {
      const parts = match[1].split('/')
      const name = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
      if (name !== 'electron' && lock.packages[`node_modules/${name}`]) names.add(name)
    }
  }
  return [...names].sort()
}

/** Every package a bundle can contain: the imported ones and all they depend on, as package-lock.json resolves them. */
export function bundledPackages(lock, roots = importedPackages(lock)) {
  const found = new Map()
  const locate = (name, from) => {
    for (let base = from; ; base = base.slice(0, Math.max(0, base.lastIndexOf('/node_modules/')))) {
      const path = `${base ? `${base}/` : ''}node_modules/${name}`
      if (lock.packages[path]) return path
      if (!base) return undefined
    }
  }
  const visit = (name, from, optional) => {
    const path = locate(name, from)
    if (!path) { if (optional) return; throw new Error(`${name} is not in package-lock.json.`) }
    if (found.has(path)) return
    const entry = lock.packages[path]
    found.set(path, { name, version: entry.version, path })
    for (const dependency of Object.keys({ ...entry.dependencies, ...entry.optionalDependencies })) visit(dependency, path, false)
    for (const peer of Object.keys(entry.peerDependencies ?? {})) visit(peer, path, true)
  }
  for (const root of roots) visit(root, '', false)
  return [...found.values()].filter(item => !typesOnly.test(item.name)).sort((a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en'))
}

function npmComponents(lock) {
  return bundledPackages(lock).map(({ name, version, path }) => {
    const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
    const texts = readdirSync(path).filter(file => licenseFile.test(file)).sort().map(file => readFileSync(join(path, file), 'utf8'))
    if (!texts.length) throw new Error(`${name} ${version} ships no license file.`)
    const author = typeof manifest.author === 'string' ? manifest.author : manifest.author?.name
    const repository = typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url
    return {
      name, version, texts,
      license: elected.has(name) ? `${elected.get(name)} (offered as ${manifest.license})` : manifest.license,
      holder: author?.replace(/\s*<[^>]*>/, ''), holderLabel: 'Author',
      url: repository?.replace(/^git\+/, '').replace(/^git:/, 'https:').replace(/\.git$/, '') ?? manifest.homepage
    }
  })
}

/** True when the NuGet cache holds every package of the inventory, so the NuGet half can be written. */
export function nugetCacheComplete(inventory, cache) {
  return inventory.every(({ id, version }) => existsSync(join(cache, id.toLowerCase(), version.toLowerCase(), `${id.toLowerCase()}.nuspec`)))
}

function nugetComponents(inventory, cache) {
  return inventory.map(({ id, version, license }) => {
    const dir = join(cache, id.toLowerCase(), version.toLowerCase())
    const nuspecPath = join(dir, `${id.toLowerCase()}.nuspec`)
    if (!existsSync(nuspecPath)) throw new Error(`${id} ${version} is not in the NuGet cache; run dotnet restore Varia.SqlManager.slnx and dotnet restore Varia.SsisHost.slnx first.`)
    const nuspec = readFileSync(nuspecPath, 'utf8')
    const field = name => new RegExp(`<${name}>([^<]+)</${name}>`).exec(nuspec)?.[1]?.trim().replace(/&amp;/g, '&')
    const named = license.startsWith('file:') ? 'its own terms, below' : urlLicenses.get(license) ?? license
    // The .NET libraries' own third-party notices repeat the runtime's, which ships beside the backend; .rtf is not text.
    const texts = readdirSync(dir).filter(file => licenseFile.test(file) && !/\.rtf$/i.test(file)).sort()
      .map(file => readFileSync(join(dir, file), 'utf8'))
      .filter(text => !/^\u{FEFF}?\.NET (Runtime|Core) uses third-party libraries/u.test(text))
    if (!texts.length) {
      const standard = standardTexts[named]
      if (!standard) throw new Error(`${id} ${version} ships no license text and ${license} has no standard text here.`)
      texts.push(typeof standard === 'function' ? standard() : standard)
    }
    return { name: id, version, license: named, holder: field('copyright') ?? field('authors'), url: /<repository[^>]*url="([^"]+)"/.exec(nuspec)?.[1] ?? field('projectUrl'), texts }
  })
}

const preamble = `THIRD-PARTY NOTICES

Varia SQL Manager is licensed under the MIT License (see LICENSE). A packaged copy also contains the third-party
components listed here. Each remains under its own license, which the MIT License on Varia's own code does not change.

This file is generated by scripts/third-party-notices.mjs. Do not edit it by hand.


1. COMPONENTS THAT ARE NOT OPEN SOURCE

Microsoft.Data.SqlClient.SNI (Windows packages only)
  The native network library of Microsoft.Data.SqlClient, Microsoft.Data.SqlClient.SNI.dll, is not open source. It is
  included in object-code form as "Distributable Code" under the Microsoft Software License Terms reproduced in
  section 5 (Microsoft.Data.SqlClient.SNI.runtime). Those terms, not the MIT License, govern that file: it may be
  redistributed only as part of an application and not on its own, under terms that protect it at least as much as
  Microsoft's, and it may not be reverse engineered, decompiled or disassembled. Varia SQL Manager is not a Microsoft
  product and is not endorsed by Microsoft.


2. RUNTIMES AND INSTALLERS THAT SHIP THEIR OWN NOTICES

Electron and Chromium
  Electron is MIT licensed, Copyright (c) Electron contributors and Copyright (c) 2013-2020 GitHub Inc. Its license
  and the licenses of Chromium and the components Chromium includes are the files LICENSE.electron.txt and
  LICENSES.chromium.html beside the application's executable (on macOS, in the application bundle).

.NET runtime
  The backend is published self-contained, so the Microsoft .NET runtime (MIT, Copyright (c) .NET Foundation and
  Contributors) is included. Its license and its own third-party notices are in the licenses folder beside the backend
  (resources/backend/licenses), copied from the runtime pack the build used. The Windows update helper and the
  standalone Windows SSIS remote host contain the same runtime, the remote host also the ASP.NET Core runtime (MIT).

Installers
  The Windows installer and portable launcher are built with NSIS (zlib/libpng license, Copyright (c) 1999-2025
  Contributors) through electron-builder (MIT), and unpack with 7-Zip code (GNU LGPL, Copyright (c) Igor Pavlov;
  https://www.7-zip.org). The Linux AppImage starts with the AppImage runtime (MIT, Copyright (c) 2004-2024 Simon Peter
  and contributors).


3. ICONS AND FONTS

Codicons
  The codicon icon font (codicon.ttf, included with monaco-editor) is Copyright (c) Microsoft Corporation and licensed
  under the Creative Commons Attribution 4.0 International license (https://creativecommons.org/licenses/by/4.0/).
  Source: https://github.com/microsoft/vscode-codicons. The font is used unmodified.

Varia's own icons, application icon and artwork are original to this project and covered by its MIT License.


SOURCE CODE DERIVED FROM OTHER PROJECTS

SQL Tools Service
  backend/Varia.Backend/Scripting/SqlTypeText.cs is a port of the GetDatatype routine of Microsoft's SQL Tools Service
  (https://github.com/microsoft/sqltoolsservice), MIT, Copyright (c) Microsoft Corporation.

Monaco Editor and Dockview
  electron.vite.config.ts patches monaco-editor and dockview at build time and quotes short fragments of their source
  to do so. Both are MIT licensed and listed in section 4. The design mockup docs/mockups/bigquery-ui.html, which is
  in the source repository only, embeds their style sheets and the codicon font described above.
`

function section(title, note, components, textIndex) {
  const lines = [title, '', note, '']
  for (const item of components) {
    const numbers = item.texts.map(text => textIndex(normalise(text)))
    lines.push(`${item.name} ${item.version}`, `  License: ${item.license}`)
    if (item.holder) lines.push(`  ${item.holderLabel ?? 'Copyright'}: ${item.holder.replace(/^copyright\s+/i, '')}`)
    if (item.url) lines.push(`  Source: ${item.url}`)
    lines.push(`  Text: ${numbers.map(number => `[${number}]`).join(' ')}`, '')
  }
  return lines
}

/** The whole file. `nugetCache` must hold every package of `inventory`. */
export function notices({ lock, inventory, nugetCache }) {
  const texts = new Map()
  const textIndex = text => {
    const key = createHash('sha256').update(text).digest('hex')
    if (!texts.has(key)) texts.set(key, { number: texts.size + 1, text })
    return texts.get(key).number
  }
  const lines = [
    preamble, '',
    ...section('4. JAVASCRIPT PACKAGES', 'Bundled into the application. "Text" gives the numbers of the license texts in section 6.', npmComponents(lock), textIndex), '',
    ...section('5. .NET PACKAGES', 'Used by the backend and its helper programs. "Text" gives the numbers of the license texts in section 6. A text\nthat names no copyright holder is the standard text of that license; the holder is the one named here.', nugetComponents(inventory, nugetCache), textIndex), '',
    '6. LICENSE TEXTS', ''
  ]
  for (const { number, text } of texts.values()) lines.push('='.repeat(100), `[${number}]`, '='.repeat(100), '', text, '')
  return lines.join('\n').replace(/\n{4,}/g, '\n\n\n').trimEnd() + '\n'
}

/** Varia's own license, then the terms the installing user accepts for the one component that is not open source. */
export function installerLicense(license = readFileSync('LICENSE', 'utf8')) {
  return `${normalise(license)}


THIRD-PARTY COMPONENTS

Varia SQL Manager includes third-party components. Each remains under its own license; they are listed, with the full
text of every license, in resources\\THIRD-PARTY-NOTICES.txt in the installation folder.

One of them is not open source. Microsoft.Data.SqlClient.SNI.dll is licensed under the Microsoft Software License Terms
reproduced in that file, and not under the MIT License above. By installing Varia SQL Manager you agree that those terms
govern that file: you may use it only as part of Varia SQL Manager, you may not distribute it on its own, and you may
not reverse engineer, decompile or disassemble it. Varia SQL Manager is not a Microsoft product and is not endorsed by
Microsoft.
`
}

/** The `name version` lines of one numbered section of a notices file. */
export function listed(text, heading) {
  const start = text.indexOf(`\n${heading}\n`)
  if (start < 0) return []
  const end = text.slice(start + 1).search(/\n\d+\. \S/)
  const body = end < 0 ? text.slice(start) : text.slice(start, start + 1 + end)
  return [...body.matchAll(/^(\S+) (\S+)\n {2}License: /gm)].map(match => `${match[1]} ${match[2]}`)
}

export function inputs() {
  return {
    lock: JSON.parse(readFileSync('package-lock.json', 'utf8')),
    inventory: JSON.parse(readFileSync('backend/package-licenses.json', 'utf8')),
    nugetCache: process.env.NUGET_PACKAGES || join(homedir(), '.nuget', 'packages')
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const text = notices(inputs())
  writeFileSync(noticesPath, text)
  writeFileSync(installerLicensePath, installerLicense())
  console.log(`${noticesPath}: ${listed(text, '4. JAVASCRIPT PACKAGES').length} npm and ${listed(text, '5. .NET PACKAGES').length} NuGet packages, ${Math.round(text.length / 1024)} KiB`)
}
