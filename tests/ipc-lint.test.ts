import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'

const wire = join('src', 'shared', 'ipc', 'wire')
const wireFiles = readdirSync(wire).filter(name => name.endsWith('.ts')).map(name => join(wire, name))
const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(directory, entry.name)) : /\.(m?[jt]sx?)$/.test(entry.name) ? [join(directory, entry.name)] : [])
const imports = (source: string): string[] => [...source.matchAll(/\b(?:import|export)\b[^'"]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)].map(match => match[1] ?? match[2])

describe('IPC wire lint', () => {
  it('keeps the wire code erasable TypeScript, so Node can run it by type stripping', () => {
    expect(wireFiles.map(file => relative(wire, file)).sort()).toEqual(['cells.ts', 'frames.ts', 'msgpack.ts', 'pages.ts', 'protocol.ts'])
    // Strip mode throws on enums, namespaces, parameter properties, and other syntax that needs a transform.
    for (const file of wireFiles) expect(() => stripTypeScriptTypes(readFileSync(file, 'utf8'), { mode: 'strip' }), file).not.toThrow()
  })
  it('imports only sibling wire modules, by their .ts names', () => {
    for (const file of wireFiles) {
      for (const specifier of imports(readFileSync(file, 'utf8'))) expect(specifier, `${file} imports ${specifier}`).toMatch(/^\.\/[a-z-]+\.ts$/)
    }
  })
  it('loads every wire module in plain Node 24, as the fake backend does', () => {
    const script = wireFiles.map(file => `await import(${JSON.stringify(pathToFileURL(file).href)})`).join(';')
    const result = spawnSync(process.execPath, ['--input-type=module', '--disable-warning=ExperimentalWarning', '-e', script], { encoding: 'utf8' })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
  })
  it('loads the results worker core in plain Node 24, as the IPC benchmark\'s results thread does', () => {
    const core = pathToFileURL(join('src', 'renderer', 'src', 'results', 'worker-core.ts')).href
    // tests/bench/results-thread.mjs's resolve hook: the renderer's imports leave out the .ts extension.
    const script = `import { registerHooks } from 'node:module'
registerHooks({ resolve(specifier, context, next) { try { return next(specifier, context) } catch (error) { if (!specifier.startsWith('.') || /\\.[cm]?[jt]s$/.test(specifier)) throw error; return next(specifier + '.ts', context) } } })
await import(${JSON.stringify(core)})`
    const result = spawnSync(process.execPath, ['--input-type=module', '--disable-warning=ExperimentalWarning', '-e', script], { encoding: 'utf8' })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
  })
  it('keeps the method policies loadable by the fake backend: erasable, with type-only imports or a shared catalogue by its .ts name', () => {
    const file = join('src', 'shared', 'ipc', 'methods.ts')
    const source = readFileSync(file, 'utf8')
    expect(() => stripTypeScriptTypes(source, { mode: 'strip' })).not.toThrow()
    // A value import (the actions catalogue's long-action drain, D1c; providers.ts) names its .ts file, so Node's own loader finds it.
    for (const statement of source.match(/^import\b.*$/gm) ?? []) expect(statement).toMatch(/^import type |^import \{[^}]+\} from '\.\.\/(?:[a-z-]+\/)?[a-z-]+\.ts'$/)
    const script = `const { methodPolicies } = await import(${JSON.stringify(pathToFileURL(file).href)}); if (methodPolicies['actions.execute'].drainMs({ action: 'delete' }) !== 0) process.exit(2)`
    const result = spawnSync(process.execPath, ['--input-type=module', '--disable-warning=ExperimentalWarning', '-e', script], { encoding: 'utf8' })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
  })
  it('knows every error code the backend throws by name, and documents every code', async () => {
    const { errorCodes } = await import('../src/shared/ipc/wire/protocol')
    // Main turns a code it does not know into BACKEND_ERROR, so a new backend code must be added to errorCodes. Only codes
    // written where they are thrown are seen: one passed through a variable (a connection failure's) is not.
    const sources = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? (entry.name === 'bin' || entry.name === 'obj' ? [] : sources(join(directory, entry.name))) : entry.name.endsWith('.cs') ? [join(directory, entry.name)] : [])
    const thrown = new Set(sources(join('backend', 'Varia.Backend')).flatMap(file => [...readFileSync(file, 'utf8').matchAll(/RequestException\("([A-Z_]+)"|\bnew\("([A-Z][A-Z_]+)", \$?"/g)].map(match => match[1] ?? match[2])))
    expect(thrown).toContain('BUDGET_STOPPED')
    // A target-typed new("CODE", "message") is seen too.
    expect(thrown).toContain('REMOTE_RESULT')
    expect(thrown).toContain('REMOTE_EXPIRED')
    expect([...thrown].filter(code => !(errorCodes as readonly string[]).includes(code))).toEqual([])
    const docs = readFileSync(join('docs', 'ipc.md'), 'utf8')
    expect(errorCodes.filter(code => !docs.includes('`' + code + '`'))).toEqual([])
    // ...and in the catalogue of codes by origin, not only somewhere in the text.
    const table = docs.slice(docs.indexOf('| Origin | Codes |'), docs.indexOf('\n\n', docs.indexOf('| Origin | Codes |')))
    expect(table.length).toBeGreaterThan(100)
    expect(errorCodes.filter(code => !table.includes('`' + code + '`'))).toEqual([])
  })
  it('reads a backend answer\'s null member as absent: the backend leaves nulls out (Contracts.cs, WhenWritingNull)', () => {
    // A bare .nullable() member is required, so an answer that leaves it out is refused, and the feature reads it as a
    // failure ("The results could not be compared."): the backend never sends a null member, it leaves it out.
    // Every shared and main schema is scanned, as a backend answer's schema may live in any of them (validation.ts,
    // supervisor.ts, connection.ts); a null that is not a member the backend could leave out is listed with why. A line
    // an allowance names may hold only the one null it excuses; a pattern matches a whole line too generic to quote.
    const allowed: readonly (readonly [file: string, text: string | RegExp, why: string])[] = [
      [join('src', 'shared', 'activity', 'schema.ts'), 'hostProcessId: z.number()', 'a request member the renderer sends, never a backend answer'],
      [join('src', 'shared', 'language-service.ts'), 'languageHoverSchema = z.object(', 'the whole answer, not a member: no hover answers null'],
      [join('src', 'shared', 'language-service.ts'), /^\}\)\.strict\(\)\.nullable\(\)$/, 'the unindented end of languageDefinitionSchema: the whole answer, not a member: no definition answers null'],
      [join('src', 'shared', 'live', 'schema.ts'), 'metrics: z.array(z.number().nullable())', 'array elements, whose nulls the backend keeps'],
      [join('src', 'shared', 'query-hints', 'facts.ts'), 'types: z.array(hintLabelSchema.nullable())', 'unknown type entries retain their place in the array'],
      [join('src', 'shared', 'query-hints', 'facts.ts'), 'dataTypes: z.array(dataType.nullable())', 'unknown conversion operands retain their projected column ordinal in the array'],
      [join('src', 'shared', 'settings', 'schema.ts'), 'settingsPatchSchema = z.object(', 'a patch the renderer sends, where null resets a setting'],
      [join('src', 'shared', 'theme', 'choice.ts'), 'themePreviewSchema = z.object(', 'the renderer\'s own value, never a backend answer'],
      [join('src', 'main', 'index.ts'), 'recoveryIds: z.array(', 'array elements of a request the renderer sends'],
      [join('src', 'main', 'validation.ts'), 'rows: z.array(z.array(z.string().max(localTableLimits.cellChars).nullable())', 'NULL cells of a local table the renderer sends to save, never a backend answer'],
      [join('src', 'main', 'validation.ts'), 'viewIds: z.array(u32.nullable())', 'per-sheet view ids of a save request the renderer sends, never a backend answer'],
      [join('src', 'main', 'validation.ts'), 'sheetHeaderColumns: z.array(z.number().int().min(0).max(limits.page.maxColumns - 1).nullable())', 'per-sheet transposed header columns of a save request the renderer sends, never a backend answer'],
      [join('src', 'main', 'ssis-host', 'execution-client.ts'), 'cells: z.array(z.string().max(ssisDataViewerLimits.maxCellChars).nullable())', 'NULL cells in wideRow chunk array from Varia.SsisHost execution.viewerBatch'],
      [join('src', 'main', 'ssis-host', 'execution-client.ts'), 'rows: z.array(z.array(z.string().max(ssisDataViewerLimits.maxCellChars).nullable())', 'NULL cells in row arrays from Varia.SsisHost execution.viewerBatch'],
      [join('src', 'shared', 'formatting', 'schema.ts'), 'const nullableProfileIdSchema = profileIdSchema.nullable()', 'main profile store & renderer scoped-default clear/inherit request (null means inherit), never a backend answer']
    ]
    const names = (line: string, text: string | RegExp) => typeof text === 'string' ? line.includes(text) : text.test(line)
    const nulls = (line: string) => [...line.matchAll(/\.nullable\(\)(?!\.(?:optional|default)\()|\bz\.nullable\(|\bz\.null\(\)|\bz\.literal\(null\)/g)].length
    const scanned = [...files(join('src', 'shared')), ...files(join('src', 'main'))].filter(file => file.endsWith('.ts'))
    const bare = scanned.flatMap(file => readFileSync(file, 'utf8').split('\n').flatMap((line, at) => {
      const excused = allowed.some(([path, text]) => path === file && names(line, text)) ? 1 : 0
      return nulls(line) > excused ? [`${file}:${at + 1}`] : []
    }))
    expect(bare, 'use .optional() for a member the backend may leave out, or list a null that is not one').toEqual([])
    // Each allowance still matches a line, so none outlives what it excused.
    for (const [file, text, why] of allowed) expect(readFileSync(file, 'utf8').split('\n').some(line => names(line, text) && nulls(line) === 1), `${file}: ${why}`).toBe(true)
  })
  it('honours the backend test seams only in unpackaged smoke runs', () => {
    const main = readFileSync(join('src', 'main', 'index.ts'), 'utf8')
    expect(main).toContain("const testSeams = process.env.VARIA_SMOKE_TEST === '1' && !app.isPackaged")
    expect(main.match(/installTestHooks\(|VARIA_BACKEND_LIVENESS_MS|--varia-test-mode|VARIA_TEST_SAFE_STORAGE|testCipher\(/g)).toHaveLength(5)
    expect(main).toContain('if (testSeams) testHooks = installTestHooks(backend, results)')
    // Test-only live sources (debug.synthetic) pass main's port schema only in unpackaged smoke runs.
    expect(main).toContain('createChannel: () => new MessageChannelMain(), testSources: testSeams })')
    expect(main).toContain('const livenessMs = testSeams ? Number(process.env.VARIA_BACKEND_LIVENESS_MS) : NaN')
    expect(main).toContain("...(testSeams ? ['--varia-test-mode'] : [])")
    // Smoke runs follow their emulated reduced motion without the setting; packaged builds never honour the variable.
    expect(main).toContain("const followSystemMotion = testSeams && process.env.VARIA_TEST_FOLLOW_SYSTEM_MOTION === '1'")
    expect(main.match(/VARIA_TEST_FOLLOW_SYSTEM_MOTION|--varia-follow-system-motion/g)).toHaveLength(2)
    // Remember password's reversible test cipher, for smoke runs on machines without a keyring, and a system with no key store.
    expect(main).toContain('const testStorage = testSeams ? process.env.VARIA_TEST_SAFE_STORAGE : undefined')
    expect(main).toContain("const secretCipher = smokeProfile ? lockedCipher() : testStorage === 'test' ? testCipher() : testStorage === 'none' ? lockedCipher('no-keyring') : safeStorageCipher(safeStorage, process.platform)")
    // Updates follow a loopback test feed (plain http) only in unpackaged smoke runs; every other build reads GitHub over https.
    expect(main).toContain("const testUpdateFeed = testSeams && /^http:\\/\\/127\\.0\\.0\\.1:\\d{1,5}\\/$/.test(process.env.VARIA_TEST_UPDATE_FEED ?? '') ? process.env.VARIA_TEST_UPDATE_FEED : undefined")
    expect(main.match(/VARIA_TEST_UPDATE_FEED/g)).toHaveLength(2)
    // Each check waits for the Network route's proxy to be set on the updater's session first, follows redirects on
    // Electron's session while enforcing HTTPS-only hops via webRequest.onBeforeRequest, and gates test delay on feed.
    expect(main).toContain('const secureOnly = !feed')
    expect(main).toContain('const requestGuard = createUpdateRequestGuard(secureOnly)')
    expect(main).toContain('network.webRequest.onBeforeRequest((details, callback) => {')
    expect(main).toContain('callback(requestGuard.beforeRequest(details.url, details.id))')
    expect(main).toContain('const rawFirstCheckMs = feed ? process.env.VARIA_TEST_UPDATE_FIRST_CHECK_MS?.trim() : undefined')
    expect(main).toContain('const testFirstCheckMs = rawFirstCheckMs && /^\\d+$/.test(rawFirstCheckMs) ? Number(rawFirstCheckMs) : NaN')
    expect(main).toMatch(/fetch: async \(url, init\) => \{\s*await proxySet\s*const attempt = requestGuard\.begin\(\)\s*try \{\s*return await network\.fetch\(url, \{ \.\.\.init, cache: 'no-store', redirect: 'follow' \}\)[\s\S]*?finally \{\s*attempt\.end\(\)\s*\}/)
    expect(main).toContain('secureOnly,')
    // The fake backend is chosen in the spawn spec, after the packaged branch and only for smoke tests.
    const spec = readFileSync(join('src', 'main', 'backend', 'spawn-spec.ts'), 'utf8')
    expect(spec.indexOf('if (o.packaged) return')).toBeLessThan(spec.indexOf('VARIA_TEST_BACKEND :'))
    expect(spec).toContain('const fake = o.smokeTest ? o.env?.VARIA_TEST_BACKEND : undefined')
    // The backend's own hooks (synthetic results, a budget override) are removed case-insensitively outside smoke runs.
    expect(spec.match(/withoutTestHooks\(o\.env\)/g)).toHaveLength(2)
    expect(spec).toContain("const testHookVariables = new Set(['VARIA_BACKEND_TEST_HOOKS', 'VARIA_RESULT_BUDGET_BYTES', 'VARIA_TEST_FINGERPRINT_FAILS'])")
    expect(spec).toContain('for (const name of Object.keys(copy)) if (testHookVariables.has(name.toUpperCase())) delete copy[name]')
  })
  it('checks the backend answers that have a result schema before the renderer sees them', () => {
    const main = readFileSync(join('src', 'main', 'index.ts'), 'utf8')
    const handler = main.slice(main.indexOf("ipcMain.handle('varia:request'"), main.indexOf("handle('varia:explorer-cancel'"))
    const request = handler.indexOf('result = await backend.request(')
    const validation = handler.indexOf('result = validateResult(method as RpcMethod, result, validated)')
    expect(request).toBeGreaterThanOrEqual(0)
    expect(validation).toBeGreaterThan(request)
    expect(validation).toBeLessThan(handler.indexOf('return { ok: true, value: result }'))
  })
  it('offers developer tools in every build, as VS Code does, and keeps the page sandboxed', () => {
    const main = readFileSync(join('src', 'main', 'index.ts'), 'utf8')
    // One window setting, the same whether packaged or not; the page keeps its isolation and sandbox.
    expect(main.match(/devTools:/g)).toEqual(['devTools:'])
    expect(main).toContain('devTools: true }')
    expect(main).toContain('contextIsolation: true, nodeIntegration: false, sandbox: true')
    // Nothing tells the page whether it may offer them: the command, its menu item and its key exist everywhere.
    const sources = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(file => /\.tsx?$/.test(file)).map(file => readFileSync(join('src', file), 'utf8')).join('\n')
    expect(sources).not.toMatch(/varia-developer-tools|developerTools|\.development\b/)
  })
  it('forwards result pages to the renderer only as exact-size ArrayBuffers', () => {
    const port = readFileSync(join('src', 'main', 'backend', 'results-port.ts'), 'utf8')
    const pages = [...port.matchAll(/t: 'page'[^}]*\}/g)].map(match => match[0])
    expect(pages.length).toBeGreaterThan(0)
    for (const page of pages) expect(page).toMatch(/body: toExactArrayBuffer\(/)
    // Main never decodes DATA: the page codec stays out of main.
    for (const file of files(join('src', 'main'))) expect(readFileSync(file, 'utf8').includes('wire/pages'), file).toBe(false)
  })
  it('never imports the differential-test MessagePack library from application code', () => {
    for (const file of files('src')) expect(readFileSync(file, 'utf8').includes('@msgpack/msgpack'), file).toBe(false)
  })
})
