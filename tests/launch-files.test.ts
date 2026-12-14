import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OpenedFiles } from '../src/shared/contracts'
import { deliverLaunchFiles, droppedFileExtensions, droppedPathsSchema, droppedRefusedRoots, fileArguments, isSsisFilePath, LaunchQueue, maxLaunchFiles, openEach, secondInstanceSchema, ssisFileExtensions, ssisLaunchKind, validateDroppedPath } from '../src/main/launch-files'
import { reloadPromptSchema } from '../src/main/sql-files'

const windows = { cwd: 'C:\\Work', defaultApp: false, platform: 'win32' as const }
const linux = { cwd: '/home/me/work', defaultApp: false, platform: 'linux' as const }

describe('files on the command line', () => {
  it('skips the executable and resolves the rest against the working directory', () => {
    expect(fileArguments(['C:\\Program Files\\Varia\\Varia.exe', 'orders.sql', '..\\shared\\a.sql', 'D:\\b.sql', '.'], windows))
      .toEqual(['C:\\Work\\orders.sql', 'C:\\shared\\a.sql', 'D:\\b.sql', 'C:\\Work'])
    expect(fileArguments(['/opt/varia/varia', 'orders.sql', '/tmp/a.sql'], linux)).toEqual(['/home/me/work/orders.sql', '/tmp/a.sql'])
  })
  it('skips the app path of an unpackaged run, after Chromium\'s and Playwright\'s switches', () => {
    expect(fileArguments(['electron.exe', '--inspect=0', '--remote-debugging-port=0', '.', 'a.sql'], { ...windows, defaultApp: true })).toEqual(['C:\\Work\\a.sql'])
    expect(fileArguments(['electron', 'out/main/index.js'], { ...linux, defaultApp: true })).toEqual([])
  })
  it('skips switches, and SSMS\'s with their values, which this version ignores', () => {
    const argv = ['ssms.exe', '-S', 'sql01', '-d', 'Sales', '-U', 'sa', '-P', 'secret', '-E', '-G', '-nosplash', '-resetsettings', '-?', '--allow-file-access-from-files', 'q.sql']
    expect(fileArguments(argv, windows)).toEqual(['C:\\Work\\q.sql'])
    // -log takes a file name only when one follows.
    expect(fileArguments(['ssms.exe', '-log', 'trace.log', 'q.sql'], windows)).toEqual(['C:\\Work\\q.sql'])
    expect(fileArguments(['ssms.exe', 'q.sql', '-log'], windows)).toEqual(['C:\\Work\\q.sql'])
    expect(fileArguments(['ssms.exe', '-log', '-nosplash', 'q.sql'], windows)).toEqual(['C:\\Work\\q.sql'])
    // Windows also writes them with a slash; elsewhere /S is a path.
    expect(fileArguments(['ssms.exe', '/S', 'sql01', '/nosplash', 'q.sql', '/x'], windows)).toEqual(['C:\\Work\\q.sql', 'C:\\x'])
    expect(fileArguments(['varia', '/S', 'q.sql'], linux)).toEqual(['/S', '/home/me/work/q.sql'])
  })
  it('names each file once (case folded on Windows) and at most 32', () => {
    expect(fileArguments(['varia.exe', 'a.sql', 'A.SQL', 'C:\\Work\\a.sql', 'b.sql'], windows)).toEqual(['C:\\Work\\a.sql', 'C:\\Work\\b.sql'])
    expect(fileArguments(['varia', 'a.sql', 'A.sql'], linux)).toEqual(['/home/me/work/a.sql', '/home/me/work/A.sql'])
    const many = fileArguments(['varia', ...Array.from({ length: 40 }, (_, index) => `${index}.sql`)], linux)
    expect(many).toHaveLength(maxLaunchFiles)
    expect(many.at(-1)).toBe('/home/me/work/31.sql')
  })
})

describe('files waiting for the page', () => {
  it('keeps files from before the window is ready, in order, once each, absolute only, at most 32', () => {
    const queue = new LaunchQueue()
    // macOS can send open-file before the app is ready.
    queue.add([process.platform === 'win32' ? 'C:\\a.sql' : '/a.sql'])
    queue.add([process.platform === 'win32' ? 'C:\\a.sql' : '/a.sql', 'relative.sql'])
    expect(queue.size).toBe(1)
    const absolute = (index: number) => process.platform === 'win32' ? `C:\\q\\${index}.sql` : `/q/${index}.sql`
    queue.add(Array.from({ length: 40 }, (_, index) => absolute(index)))
    expect(queue.size).toBe(maxLaunchFiles)
    const taken = queue.take()
    expect(taken[0]).toBe(process.platform === 'win32' ? 'C:\\a.sql' : '/a.sql')
    expect(taken[1]).toBe(absolute(0))
    expect(queue.take()).toEqual([])
  })
})

describe('file request schemas', () => {
  it('accepts at most 32 dropped paths of at most 4096 characters', () => {
    expect(droppedPathsSchema.safeParse(['C:\\a.sql']).success).toBe(true)
    for (const value of [[''], ['x'.repeat(4097)], Array.from({ length: 33 }, () => 'C:\\a.sql'), 'C:\\a.sql', [1]]) expect(droppedPathsSchema.safeParse(value).success).toBe(false)
  })
  it('reads a second instance\'s files strictly', () => {
    expect(secondInstanceSchema.safeParse({ files: ['/a.sql'] }).success).toBe(true)
    for (const value of [{ files: ['/a.sql'], cwd: '/' }, { files: Array.from({ length: 33 }, () => '/a.sql') }, { files: [''] }, null, ['/a.sql']]) expect(secondInstanceSchema.safeParse(value).success).toBe(false)
  })
  it('takes File changed\'s request by file id, never a name or path', () => {
    const fileId = '6f7f1d7a-3c0e-4b8e-9d55-2f0f0a6f0b11'
    expect(reloadPromptSchema.safeParse({ fileId, dirty: false, more: true }).success).toBe(true)
    for (const value of [{ fileId: 'C:\\a.sql', dirty: false, more: false }, { fileId, dirty: 'no', more: false }, { fileId, dirty: false, more: false, name: 'a.sql' }, { fileId, dirty: false }]) {
      expect(reloadPromptSchema.safeParse(value).success).toBe(false)
    }
  })
})

describe('delivering waiting files', () => {
  /** A main whose page state the test moves, and whose reads finish when the test says. */
  function host() {
    const state = { ready: true, generation: 1 }
    const reads: { paths: readonly string[]; finish: () => void }[] = []
    const sent: OpenedFiles[] = []
    const value = {
      ready: () => state.ready, generation: () => state.generation, send: (opened: OpenedFiles) => { sent.push(opened) },
      open: vi.fn((paths: readonly string[]) => new Promise<OpenedFiles>(resolve => { reads.push({ paths, finish: () => resolve({ files: [], errors: paths.map(path => `${path}: read`) }) }) }))
    }
    return { state, reads, sent, value }
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const [a, b] = ['a.sql', 'b.sql'].map(name => process.platform === 'win32' ? `C:\\${name}` : `/${name}`)
  it('waits for a ready page, and sends what it read', async () => {
    const queue = new LaunchQueue(), { state, reads, sent, value } = host()
    queue.add([a])
    state.ready = false
    deliverLaunchFiles(queue, value)
    expect(value.open).not.toHaveBeenCalled()
    state.ready = true
    deliverLaunchFiles(queue, value)
    expect(queue.size).toBe(0)
    reads[0].finish(); await settle()
    expect(sent).toEqual([{ files: [], errors: [`${a}: read`] }])
  })
  it('gives files a page lost while they were read to the next page, also when it was ready before the read ended', async () => {
    const queue = new LaunchQueue(), { state, reads, sent, value } = host()
    queue.add([a, b])
    deliverLaunchFiles(queue, value)
    // The page reloads; the new one says it is ready while the read still runs, and finds nothing waiting.
    state.generation = 2
    deliverLaunchFiles(queue, value)
    expect(value.open).toHaveBeenCalledTimes(1)
    reads[0].finish(); await settle()
    expect(sent).toEqual([])
    expect(value.open).toHaveBeenCalledTimes(2)
    expect(reads[1].paths).toEqual([a, b])
    reads[1].finish(); await settle()
    expect(sent).toEqual([{ files: [], errors: [`${a}: read`, `${b}: read`] }])
  })
  it('keeps them waiting when the next page is not ready yet', async () => {
    const queue = new LaunchQueue(), { state, reads, sent, value } = host()
    queue.add([a])
    deliverLaunchFiles(queue, value)
    state.generation = 2
    state.ready = false
    reads[0].finish(); await settle()
    expect(value.open).toHaveBeenCalledTimes(1)
    expect(queue.size).toBe(1)
    expect(sent).toEqual([])
  })
})

describe('opening several files', () => {
  it('opens the rest when one fails, in order, reporting the failure as described and skipping a folder', async () => {
    const open = vi.fn(async (path: string) => {
      if (path === '/b.sql') throw Object.assign(new Error('denied'), { code: 'EACCES' })
      return path === '/folder' ? undefined : { path }
    })
    const opened = await openEach(['/a.sql', '/b.sql', '/folder', '/c.sql'], open, (path, error) => `${path}: ${(error as Error).message}`)
    expect(opened).toEqual({ files: [{ path: '/a.sql' }, { path: '/c.sql' }], errors: ['/b.sql: denied'] })
    expect(open.mock.calls.map(([path]) => path)).toEqual(['/a.sql', '/b.sql', '/folder', '/c.sql'])
  })

  it('opens at most the launch limit', async () => {
    const open = vi.fn(async (path: string) => path)
    const opened = await openEach(Array.from({ length: maxLaunchFiles + 3 }, (_, index) => `/${index}.sql`), open, () => '')
    expect(opened.files).toHaveLength(maxLaunchFiles)
    expect(open).toHaveBeenCalledTimes(maxLaunchFiles)
  })

  it('is what File › Open uses, so one unreadable file in a selection does not fail the others', () => {
    const source = readFileSync('src/main/index.ts', 'utf8')
    const handler = source.slice(source.indexOf("handle('varia:files-open'"), source.indexOf("handle('varia:files-save'"))
    // A folder (a macOS package) is reported rather than skipped: Open said nothing at all for it otherwise.
    expect(handler).toContain("return openPaths(selected.filePaths, 'It is a folder, not a file.')")
    expect(source).toContain('if (!file && folder) throw new Error(folder)')
    expect(handler).not.toContain('Promise.all')
    expect(source).toMatch(/function openPaths\([^)]*\)[^{]*\{[^}]*openEach\(/)
  })
})

describe('drag-and-drop path validation', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  async function sandbox() {
    const root = await mkdtemp(join(tmpdir(), 'varia-drop-test-'))
    dirs.push(root)
    const home = join(root, 'home')
    const userData = join(root, 'userData')
    const work = join(root, 'work')
    for (const folder of [home, userData, work, join(home, '.ssh'), join(home, '.aws'), join(home, '.azure'), join(home, '.config', 'gcloud'), join(home, '.gnupg')]) {
      await mkdir(folder, { recursive: true })
    }
    return { root, home, userData, work, policy: { userData, home, env: {} as NodeJS.ProcessEnv } }
  }

  it('allows the documented extensions case-insensitively outside protected folders', async () => {
    expect([...droppedFileExtensions].sort()).toEqual(['.ddl', '.dtproj', '.dtsx', '.ispac', '.sln', '.slnx', '.sql', '.sqlplan', '.tsql', '.txt', '.xdl', '.xml'])
    expect([...ssisFileExtensions].sort()).toEqual(['.dtproj', '.dtsx', '.ispac', '.sln', '.slnx'])
    const { work, policy } = await sandbox()
    for (const name of ['query.sql', 'UPPER.SQL', 'plan.SqlPlan', 'graph.XDL', 'show.XML', 'notes.TxT', 'schema.ddl', 'proc.TSQL', 'ETL.SLN', 'Modern.slnx', 'Proj.dtproj', 'Pkg.DTSX', 'Build.ispac']) {
      const file = join(work, name)
      await writeFile(file, 'SELECT 1')
      expect(await validateDroppedPath(file, policy)).toBe(await realpath(file))
    }
    expect(ssisLaunchKind('/tmp/ETL.sln', 'linux')).toBe('solution')
    expect(ssisLaunchKind('C:\\work\\Modern.SLNX', 'win32')).toBe('solution')
    expect(ssisLaunchKind('C:\\work\\Proj.dtproj', 'win32')).toBe('project')
    expect(ssisLaunchKind('C:\\work\\Pkg.dtsx', 'win32')).toBe('package')
    expect(ssisLaunchKind('C:\\work\\Build.ispac', 'win32')).toBe('ispac')
    expect(isSsisFilePath('C:\\work\\query.sql', 'win32')).toBe(false)
  })

  it('refuses disallowed extensions, extensionless files, and dotfiles (including dotfile.sql)', async () => {
    const { work, policy } = await sandbox()
    for (const name of ['script.sh', 'app.exe', 'config.json', 'README', 'query.sql.bak']) {
      const file = join(work, name)
      await expect(validateDroppedPath(file, policy)).rejects.toThrow(/Only \.sql, \.sqlplan, \.xdl, \.xml, \.txt, \.ddl, \.tsql, \.sln, \.slnx, \.dtproj, \.dtsx, and \.ispac/)
    }
    for (const name of ['.bashrc', '.env', '.hidden.sql', '.sql']) {
      const file = join(work, name)
      await expect(validateDroppedPath(file, policy)).rejects.toThrow(/Hidden files/)
    }
  })

  it('refuses paths inside userData and standard credential folders', async () => {
    const { home, userData, policy } = await sandbox()
    const blocked = [
      join(userData, 'settings.sql'),
      join(userData, 'nested', 'query.sql'),
      join(home, '.ssh', 'notes.sql'),
      join(home, '.aws', 'config.txt'),
      join(home, '.azure', 'tokens.xml'),
      join(home, '.config', 'gcloud', 'adc.txt'),
      join(home, '.gnupg', 'keys.txt')
    ]
    for (const file of blocked) {
      await expect(validateDroppedPath(file, policy)).rejects.toThrow(/protected application or credential folders/)
    }
    // A sibling folder whose name only shares a prefix with userData is still allowed.
    const sibling = join(userData + '-other', 'ok.sql')
    await mkdir(userData + '-other', { recursive: true })
    await writeFile(sibling, 'SELECT 1')
    expect(await validateDroppedPath(sibling, policy)).toBe(await realpath(sibling))
  })

  it('resolves canonical realpath to block symlinks pointing into .ssh, userData, dotfiles, or disallowed extensions', async () => {
    const { home, userData, work, policy } = await sandbox()
    const sshSql = join(home, '.ssh', 'leaked.sql')
    const sshKey = join(home, '.ssh', 'id_rsa')
    const userDataSql = join(userData, 'saved.sql')
    const dotSql = join(work, '.secret.sql')
    const targetJson = join(work, 'secrets.json')
    await Promise.all([
      writeFile(sshSql, 'secret'),
      writeFile(sshKey, 'private-key'),
      writeFile(userDataSql, 'userdata'),
      writeFile(dotSql, 'dotfile'),
      writeFile(targetJson, '{}')
    ])

    // Simulated realpath (covers every OS, including Windows runners without SeCreateSymbolicLinkPrivilege).
    const links = new Map<string, string>([
      [join(work, 'via-ssh.sql'), await realpath(sshSql)],
      [join(work, 'via-key.sql'), await realpath(sshKey)],
      [join(work, 'via-userdata.sql'), await realpath(userDataSql)],
      [join(work, 'via-dot.sql'), await realpath(dotSql)],
      [join(work, 'via-json.sql'), await realpath(targetJson)]
    ])
    const simulated = { ...policy, realpath: async (p: string) => links.get(p) ?? realpath(p) }
    await expect(validateDroppedPath(join(work, 'via-ssh.sql'), simulated)).rejects.toThrow(/protected application or credential folders/)
    await expect(validateDroppedPath(join(work, 'via-key.sql'), simulated)).rejects.toThrow(/Only \.sql/)
    await expect(validateDroppedPath(join(work, 'via-userdata.sql'), simulated)).rejects.toThrow(/protected application or credential folders/)
    await expect(validateDroppedPath(join(work, 'via-dot.sql'), simulated)).rejects.toThrow(/Hidden files/)
    await expect(validateDroppedPath(join(work, 'via-json.sql'), simulated)).rejects.toThrow(/Only \.sql/)

    // Real filesystem symlinks whenever the OS permits creating them.
    const realSshLink = join(work, 'real-ssh.sql')
    const realUserDataLink = join(work, 'real-userdata.sql')
    let symlinksSupported = true
    try {
      await symlink(sshSql, realSshLink)
      await symlink(userDataSql, realUserDataLink)
    } catch { symlinksSupported = false }
    if (symlinksSupported) {
      await expect(validateDroppedPath(realSshLink, policy)).rejects.toThrow(/protected application or credential folders/)
      await expect(validateDroppedPath(realUserDataLink, policy)).rejects.toThrow(/protected application or credential folders/)
    }
  })

  it('matches protected roots case-insensitively on Windows and macOS, and includes CLOUDSDK_CONFIG and Windows APPDATA gcloud', async () => {
    const winPolicy = {
      userData: 'C:\\Users\\Alice\\AppData\\Roaming\\Varia',
      home: 'C:\\Users\\Alice',
      env: { APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming', CLOUDSDK_CONFIG: 'D:\\CloudSdk' },
      platform: 'win32' as const,
      realpath: async (p: string) => p
    }
    expect(droppedRefusedRoots(winPolicy)).toContain('D:\\CloudSdk')
    expect(droppedRefusedRoots(winPolicy)).toContain('C:\\Users\\Alice\\AppData\\Roaming\\gcloud')
    expect(droppedRefusedRoots(winPolicy)).toContain('C:\\Users\\Alice\\AppData\\Roaming\\gnupg')
    await expect(validateDroppedPath('C:\\Users\\ALICE\\.SSH\\key.sql', winPolicy)).rejects.toThrow(/protected application or credential folders/)
    await expect(validateDroppedPath('C:\\Users\\Alice\\.ssh.\\key.sql', winPolicy)).rejects.toThrow(/protected application or credential folders/)
    await expect(validateDroppedPath('C:\\Users\\Alice\\.ssh \\key.sql', winPolicy)).rejects.toThrow(/protected application or credential folders/)
    await expect(validateDroppedPath('C:\\Users\\Alice\\AppData\\Roaming\\gnupg\\pub.txt', winPolicy)).rejects.toThrow(/protected application or credential folders/)
    await expect(validateDroppedPath('c:\\users\\alice\\appdata\\roaming\\varia\\q.sql', winPolicy)).rejects.toThrow(/protected application or credential folders/)
    await expect(validateDroppedPath('d:\\cloudsdk\\creds.txt', winPolicy)).rejects.toThrow(/protected application or credential folders/)
    expect(await validateDroppedPath('C:\\Work\\QUERY.TSQL', winPolicy)).toBe('C:\\Work\\QUERY.TSQL')

    // Windows UNC/admin shares, device/NT paths, drive-relative paths, and NTFS ADS are refused on both raw and canonical paths.
    for (const blocked of [
      '\\\\127.0.0.1\\c$\\Users\\Alice\\.ssh\\a.sql',
      '\\\\localhost\\c$\\Users\\Alice\\a.sql',
      '//server/share/a.sql',
      '\\\\?\\C:\\Users\\Alice\\.ssh\\a.sql',
      '\\\\.\\C:\\Work\\a.sql',
      '//?/C:/Work/a.sql',
      '\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\Work\\a.sql',
      '/foo.sql',
      '\\foo.sql',
      'C:\\Work\\secret.json:a.sql'
    ]) {
      await expect(validateDroppedPath(blocked, winPolicy), blocked).rejects.toThrow(/local drive/)
    }
    const viaUnc = { ...winPolicy, realpath: async () => '\\\\127.0.0.1\\c$\\Users\\Alice\\.ssh\\a.sql' }
    await expect(validateDroppedPath('C:\\Work\\link.sql', viaUnc)).rejects.toThrow(/local drive/)
    const viaVolume = { ...winPolicy, realpath: async () => '\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\a.sql' }
    await expect(validateDroppedPath('C:\\Work\\link.sql', viaVolume)).rejects.toThrow(/local drive/)

    const macPolicy = {
      userData: '/Users/Alice/Library/Application Support/Varia',
      home: '/Users/Alice',
      platform: 'darwin' as const,
      realpath: async (p: string) => p
    }
    await expect(validateDroppedPath('/Users/alice/.SSH/id.sql', macPolicy)).rejects.toThrow(/protected application or credential folders/)
    await expect(validateDroppedPath('/Users/alice/.CONFIG/GCLOUD/a.txt', macPolicy)).rejects.toThrow(/protected application or credential folders/)
  })

  it('preserves drop vs launch source across LaunchQueue re-queuing and keeps main wired only for drops', async () => {
    const queue = new LaunchQueue()
    const [dropped, launched] = ['drop.sql', 'cli.sql'].map(name => process.platform === 'win32' ? `C:\\${name}` : `/${name}`)
    queue.add([dropped], 'drop')
    queue.add([launched], 'launch')
    const state = { ready: true, generation: 1 }
    const seen: { paths: readonly string[]; dropped?: readonly string[] }[] = []
    let finishFirst!: () => void
    const host = {
      ready: () => state.ready,
      generation: () => state.generation,
      send: vi.fn(),
      open: vi.fn((paths: readonly string[], droppedSet?: ReadonlySet<string>) => {
        seen.push({ paths: [...paths], dropped: droppedSet ? [...droppedSet] : undefined })
        if (seen.length === 1) return new Promise<OpenedFiles>(resolve => { finishFirst = () => resolve({ files: [], errors: [] }) })
        return Promise.resolve({ files: [], errors: [] })
      })
    }
    deliverLaunchFiles(queue, host)
    expect(seen[0]).toEqual({ paths: [dropped, launched], dropped: [dropped] })
    // Reload before the first read finishes: re-queued dropped paths must stay marked as dropped.
    state.generation = 2
    finishFirst()
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    expect(seen[1]).toEqual({ paths: [launched, dropped], dropped: [dropped] })

    const mainSource = readFileSync('src/main/index.ts', 'utf8')
    const dropHandler = mainSource.slice(mainSource.indexOf("ipcMain.on('varia:files-dropped'"), mainSource.indexOf("ipcMain.on('varia:files-dropped'") + 400)
    expect(dropHandler).toContain("launchFiles.add(dropped.data.filter(path => isAbsolute(path)), 'drop')")
    expect(mainSource).toContain('validateDroppedPath(rawPath, droppedPathPolicy())')
  })
})
