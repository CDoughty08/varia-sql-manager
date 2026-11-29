import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { containerOf, defaultSuites, defaultVersions, images, keptHint, parseArgs, password, poll, portOf, runArgs, testArgs, testEnv } from '../scripts/sql-matrix.mjs'

// CI's live job runs SQL Server 2022 only; scripts/sql-matrix.mjs runs the live suites on 2017, 2019 and 2022 containers
// (docs/testing.md, Version matrix), with a password made for the run that no argument or output carries.
describe('sql-matrix', () => {
  it('reads versions, suites and flags, and refuses what it does not know', () => {
    expect(parseArgs([])).toMatchObject({ versions: ['2017', '2019', '2022'], suites: ['Query', 'Explorer'], all: false, build: true, keep: false, serial: false })
    expect(parseArgs(['--versions', '2017,2017', '--suite', 'Explorer,Login', '--no-build', '--keep', '--serial'])).toMatchObject({ versions: ['2017'], suites: ['Explorer', 'Login'], build: false, keep: true, serial: true })
    expect(parseArgs(['--all', '--distro', 'Ubuntu-26.04', '--committed'])).toMatchObject({ all: true, distro: 'Ubuntu-26.04', committed: true })
    expect(() => parseArgs(['--versions', '2016'])).toThrow(/No image for SQL Server 2016/)
    expect(() => parseArgs(['--all', '--suite', 'Query'])).toThrow(/not both/)
    expect(() => parseArgs(['--suite', 'a;rm -rf ~'])).toThrow(/Not a suite/)
    expect(() => parseArgs(['--suite'])).toThrow(/needs a value/)
    expect(() => parseArgs(['--bogus'])).toThrow(/Unknown option/)
  })

  it('takes 2017, 2019 and 2022 by default, each on its own image and loopback port', () => {
    expect(defaultVersions).toEqual(['2017', '2019', '2022'])
    expect(defaultSuites).toEqual(['Query', 'Explorer'])
    for (const version of Object.keys(images)) expect(images[version as keyof typeof images]).toBe(`mcr.microsoft.com/mssql/server:${version}-latest`)
    expect(Object.keys(images).map(portOf)).toEqual([14317, 14319, 14322, 14325])
    expect(containerOf('2019')).toBe('varia-matrix-2019')
  })

  it('never puts the password in an argument: the engine and the checks read it from the environment', () => {
    const secret = password()
    expect(secret).toMatch(/^[A-Za-z0-9!]{32}$/)
    expect(secret).toMatch(/[A-Z]/)
    expect(secret).toMatch(/[a-z]/)
    expect(secret).toMatch(/\d/)
    expect(secret).toMatch(/!/)
    expect(password()).not.toBe(secret)
    const args = runArgs('2017')
    expect(args).not.toContain(secret)
    expect(args).toEqual(expect.arrayContaining(['-e', 'MSSQL_SA_PASSWORD', '-p', '127.0.0.1:14317:1433', 'mcr.microsoft.com/mssql/server:2017-latest']))
    expect(args.some(arg => arg.startsWith('MSSQL_SA_PASSWORD='))).toBe(false)
    expect(testEnv({ VARIA_TEST_SQL_SERVER: 'lpc:.', OTHER: 'kept' }, '2022', secret)).toEqual({
      OTHER: 'kept', VARIA_TEST_SQL_SERVER: '127.0.0.1,14322', VARIA_TEST_SQL_USER: 'sa', VARIA_TEST_SQL_PASSWORD: secret, VARIA_TEST_SQL_SCRATCH: '1', VARIA_TEST_SQL_AGENT: '1'
    })
  })

  it('says how to remove kept containers from where the run started, inside WSL for a run from Windows', () => {
    expect(keptHint('podman', parseArgs(['--versions', '2017,2019']))).toBe('podman rm -f varia-matrix-2017 varia-matrix-2019')
    const distro = process.env.WSL_DISTRO_NAME
    process.env.WSL_DISTRO_NAME = 'Ubuntu-26.04'
    try { expect(keptHint('podman', parseArgs(['--versions', '2022', '--in-wsl']))).toBe('wsl -d Ubuntu-26.04 -e podman rm -f varia-matrix-2022') }
    finally { if (distro === undefined) delete process.env.WSL_DISTRO_NAME; else process.env.WSL_DISTRO_NAME = distro }
  })

  it('removes the containers on a hang-up too, as on an interrupt or a stop', () => {
    const source = readFileSync('scripts/sql-matrix.mjs', 'utf8')
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) expect(source).toContain(`process.once('${signal}', onSignal)`)
  })

  it('runs the named suites, or every live suite as one group', () => {
    expect(testArgs(parseArgs([]))).toEqual(['--live-suite', 'Query,Explorer'])
    expect(testArgs(parseArgs(['--all']))).toEqual(['--live-group', '1/1'])
  })

  it('is wired as npm run test:live:matrix and prints no password', () => {
    expect(JSON.parse(readFileSync('package.json', 'utf8')).scripts['test:live:matrix']).toBe('node scripts/sql-matrix.mjs')
    const source = readFileSync('scripts/sql-matrix.mjs', 'utf8')
    expect(source).not.toMatch(/console\.(log|error)\([^)]*(secret|PASSWORD)/)
    expect(source).not.toMatch(/'-P'/)
  })

  it('gives every lock hold its own environment, since acquire marks the one it gets as held and a second hold on it never waits', () => {
    const source = readFileSync('scripts/sql-matrix.mjs', 'utf8')
    const holds = source.split('\n').filter(line => line.includes('await acquire('))
    expect(holds.length).toBe(4)
    // Only two holds take an environment as it is: the Windows shared hold (the one passed to WSL, which the clone hold never
    // marked) and the containers hold, on a copy without the Windows run's mark, so a run from Windows still waits on it in WSL.
    expect(holds.filter(line => !/env: \{ \.\.\.(env|process\.env) \}/.test(line))).toEqual([
      expect.stringContaining("acquire('shared', { label: 'sql-matrix', env })"),
      expect.stringContaining("acquire('exclusive', { label: 'sql-matrix containers', env, dir:")
    ])
    expect(source).toMatch(/const env = \{ \.\.\.process\.env \}\n\s+delete env\.VARIA_LOCK_HELD\n\s+const own = await acquire\('exclusive', \{ label: 'sql-matrix containers', env,/)
    expect(source).toMatch(/try \{\n\s+if \(options\.inWsl\) return await linux\(options\)/)
  })

  it('stops waiting for a container once another version failed, as soon as it stopped, or at its deadline', async () => {
    let clock = 0
    const wait = async (ms: number) => { clock += ms }
    const now = () => clock
    const stop = { stopped: false }
    let probes = 0
    // Another version fails after two probes: this loop ends at its next turn instead of running out its 300 s.
    const stopped = await poll({ signsIn: () => { if (++probes === 2) stop.stopped = true; return false }, running: () => null, stop, timeoutMs: 300_000, wait, now })
    expect([stopped, probes, clock]).toEqual(['stopped', 2, 4000])
    expect(await poll({ signsIn: () => false, running: () => false, stop: { stopped: false }, timeoutMs: 300_000, wait, now })).toBe('exited')
    clock = 0
    expect(await poll({ signsIn: () => false, running: () => null, stop: { stopped: false }, timeoutMs: 10_000, wait, now })).toBe('timeout')
    expect(clock).toBe(10_000)
    let tries = 0
    expect(await poll({ signsIn: () => ++tries === 3, running: () => null, stop: { stopped: false }, timeoutMs: 300_000, wait, now })).toBe('up')
  })

  it('decodes each check process\'s output as one stream, so a character split across two chunks stays whole', () => {
    expect(readFileSync('scripts/sql-matrix.mjs', 'utf8')).toMatch(/const prefix = stream => \{\n(\s+\/\/[^\n]*\n)?\s+stream\.setEncoding\('utf8'\)/)
  })
})
