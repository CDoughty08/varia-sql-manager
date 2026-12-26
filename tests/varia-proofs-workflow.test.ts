import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
// @ts-expect-error The runner is plain JavaScript.
import { answerHeadings, changedProofs, containerArguments, containerVariables, currentSystem, loadProofs, main, maxMinutes, maxPhases, planJobs, readCases, readProof, redactor, runProof } from '../prototypes/varia-system/run.mjs'

// The proofs of the Varia system (prototypes/varia-system/README.md) must cost other pull requests nothing, and must never
// hide a failure.

const yaml = readFileSync('.github/workflows/varia-proofs.yml', 'utf8')
const job = (name: string) => yaml.slice(yaml.indexOf(`\n  ${name}:\n`) + 1).split(/\n(?= {2}[\w#])/)[0]
type Json = Record<string, unknown>

describe('the proof workflow', () => {
  it('starts only for a pull request that changes the folder of the proofs', () => {
    expect(yaml.slice(yaml.indexOf('\non:'), yaml.indexOf('\nconcurrency:'))).toBe('\non:\n  pull_request:\n    paths:\n      - prototypes/varia-system/**\n')
  })
  it('may only read the repository, and cancels a run that a newer push replaced', () => {
    expect(yaml).toContain('\npermissions:\n  contents: read\n')
    expect(yaml.match(/permissions:|secrets\.|: write/g)).toEqual(['permissions:'])
    expect(yaml.match(/actions\/checkout@/g)).toHaveLength(yaml.match(/persist-credentials: false/g)!.length)
    expect(yaml).toContain("\nconcurrency:\n  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}\n  cancel-in-progress: true\n")
  })
  it('knows no proof by name, and neither does ci.yml', () => {
    for (const name of loadProofs().keys()) expect(yaml).not.toMatch(new RegExp(`\\b${name}\\b`))
    expect(readFileSync('.github/workflows/ci.yml', 'utf8')).not.toContain('varia-system')
  })
  it('has one job for each phase, which waits for the phase before but not for its success', () => {
    expect(yaml.match(/^ {2}phase\d:$/gm)).toHaveLength(maxPhases)
    for (let phase = 1; phase <= maxPhases; phase++) {
      const text = job(`phase${phase}`)
      expect(text).toContain(phase === 1 ? '\n    needs: plan\n' : `\n    needs: [plan, phase${phase - 1}]\n`)
      expect(text).toContain(`\n    if: \${{ !cancelled() && needs.plan.result == 'success' && needs.plan.outputs.phase${phase} != '[]' }}\n`)
      expect(text).toContain(`include: \${{ fromJSON(needs.plan.outputs.phase${phase}) }}\n`)
      expect(text).toContain('\n    timeout-minutes: ${{ matrix.minutes }}\n')
      expect(text).toMatch(phase === 1 ? /\n {4}steps: &steps\n/ : /\n {4}steps: \*steps\n?$/)
      expect(job('plan')).toContain(`phase${phase}: \${{ steps.plan.outputs.phase${phase} }}`)
    }
  })
  it('lets nothing between the runner and the job hide a failure', () => {
    const step = yaml.slice(yaml.indexOf('- name: Run the proof\n'), yaml.indexOf('- name: Keep the files'))
    expect(step).toMatch(/\n {10}\$\{display\[@\]\+"\$\{display\[@\]\}"\} node prototypes\/varia-system\/run\.mjs "\$PROOF" --phase "\$PHASE" --workflow\n *$/)
    expect(step).not.toMatch(/\n {8}if:/)
    expect(yaml).not.toMatch(/continue-on-error|\|\| *(true|:)|set \+e/)
  })
  it('gives a job only the files of its own proof', () => {
    expect(yaml).toContain('pattern: varia-proof_${{ matrix.proof }}_*\n')
    expect(yaml).toContain('name: varia-proof_${{ matrix.proof }}_${{ matrix.phase }}_${{ matrix.system }}\n')
    expect(() => readProof('with_underscore', minimal())).toThrow(/small letters/)
  })
})

const command = (name: string, more: Json = {}) => ({ name, run: ['node', `${name}.mjs`], ...more })
const minimal = (more: Json = {}): Json => ({ phases: [{ systems: ['windows', 'linux', 'mac'], commands: [command('one')] }], ...more })

describe('proof.json', () => {
  it('refuses more phases or minutes than the workflow has room for', () => {
    const phase = { systems: ['linux'], commands: [command('one')] }
    expect(() => readProof('p', { phases: Array.from({ length: 5 }, (_, i) => ({ ...phase, commands: [command(`c${i}`)] })) })).toThrow('phases has 5 phases, but the workflow has room for 4')
    expect(() => readProof('p', minimal({ minutes: 301 }))).toThrow(`minutes is 301, but a job may run 1 to ${maxMinutes} minutes`)
    for (const minutes of [0, 1.5, '30', null]) expect(() => readProof('p', minimal({ minutes })), String(minutes)).toThrow(/a job may run/)
    expect(readProof('p', minimal({ minutes: 300 })).minutes).toBe(300)
    expect(readProof('p', minimal()).minutes).toBe(30)
  })
  it('refuses what would otherwise be ignored without a word', () => {
    const refused = (json: Json, message: RegExp) => expect(() => readProof('p', json, { exists: (name: string) => name === 'other' })).toThrow(message)
    refused(minimal({ expectedToFial: [] }), /unknown key "expectedToFial"/)
    refused({}, /at least one phase/)
    refused(minimal({ sample: 'true' }), /sample must be true or false/)
    refused(minimal({ nodePackages: 1 }), /nodePackages must be true or false/)
    refused({ phases: [{ systems: ['mac', 'mac'], commands: [command('one')] }] }, /has "mac" twice/)
    refused(minimal({ uses: ['missing'] }), /"missing", which is not another proof/)
    refused(minimal({ expectedToFail: [{ command: 'two', systems: ['linux'], heading: 'H' }] }), /"two", which no phase has/)
    refused(minimal({ expectedToFail: [{ command: 'one', case: 'a', systems: ['linux'], heading: 'H' }] }), /does not have writesCases/)
    refused(minimal({ byHand: [{ command: 'one', needs: 'luck', heading: 'H' }] }), /must be one of: a quiet PC, a restart, a server, a person/)
    refused(minimal({ byHand: [{ command: 'one', needs: 'a person', heading: 'H' }], expectedToFail: [{ command: 'one', systems: ['linux'], heading: 'H' }] }), /cannot also be expected to fail/)
    refused({ phases: [{ systems: ['linux'], commands: [command('one', { writesCases: true })] }], byHand: [{ case: 'x', needs: 'a person', heading: 'H' }], expectedToFail: [{ command: 'one', case: 'x', systems: ['linux'], heading: 'H' }] }, /"one: x" is by hand, so it cannot also be expected to fail/)
    refused({ phases: [{ systems: ['linux', 'mac'], commands: [command('one', { systems: ['mac'] })] }] }, /phase 1 names linux, where none of its commands runs/)
    const linux = (more: Json) => ({ phases: [{ systems: ['linux'], commands: [command('one', more)] }] })
    refused({ ...linux({}), expectedToFail: [{ command: 'one', systems: ['mac'], heading: 'H' }] }, /names mac, where the command "one" does not run/)
    refused(linux({ containers: ['db'] }), /"db", which containers does not name/)
    refused(linux({ systems: ['mac'] }), /runs on mac, but its phase does not/)
    const db = { name: 'db', image: 'i', ready: ['true'] }
    refused(minimal({ containers: [db], phases: [{ systems: ['linux', 'mac'], commands: [command('one', { containers: ['db'] })] }] }), /run only on Linux/)
    refused(minimal({ containers: [{ ...db, testSql: true }] }), /needs the port 1433 and a user/)
    refused({ phases: [...linux({}).phases, { systems: ['linux'], inputs: ['1/mac/a'], commands: [command('two')] }] }, /no earlier phase 1 runs on mac/)
    refused({ phases: [...linux({}).phases, { systems: ['linux'], inputs: ['1/linux/../a'], commands: [command('two')] }] }, /not <phase>\/<system>\/<file>/)
  })
})

describe('which proofs a change runs', () => {
  const proofs = new Map([['a', {}], ['b', { uses: ['a'] }], ['c', { uses: ['b'] }], ['d', {}]].map(([name, more]) => [name, readProof(name, minimal(more as Json))]))
  const changed = (...paths: string[]) => changedProofs(paths, proofs)
  it('takes the changed proofs and everything that uses them', () => {
    expect(changed('prototypes/varia-system/a/x/y.cs')).toEqual(['a', 'b', 'c'])
    expect(changed('prototypes/varia-system/c/ANSWER.md', 'src/main/index.ts')).toEqual(['c'])
    expect(changed('prototypes/varia-system/removed/proof.json', 'prototypes/results-pane/a/b.html')).toEqual([])
  })
  it('takes all of them after a change to what they share, but none for the pages', () => {
    for (const path of ['prototypes/varia-system/run.mjs', 'prototypes/varia-system/Directory.Build.props', '.github/workflows/varia-proofs.yml']) expect(changed(path), path).toEqual(['a', 'b', 'c', 'd'])
    expect(changed('prototypes/varia-system/README.md', 'prototypes/varia-system/ANSWER.template.md')).toEqual([])
  })
  it('makes one job for each phase and system', () => {
    const proof = readProof('p', { minutes: 90, nodePackages: true, phases: [{ systems: ['windows', 'mac'], commands: [command('one')] }, { systems: ['linux'], commands: [command('two')] }] })
    const shared = { proof: 'p', minutes: 90, nodePackages: true }
    expect(planJobs(['p'], new Map([['p', proof]]))).toEqual([
      [{ ...shared, phase: 1, system: 'windows', runner: 'windows-latest' }, { ...shared, phase: 1, system: 'mac', runner: 'macos-latest' }],
      [{ ...shared, phase: 2, system: 'linux', runner: 'ubuntu-24.04' }], [], []
    ])
  })
})

describe('containers', () => {
  const env = { SA: '{password}', EDITION: 'Developer' }
  const proof = readProof('p', minimal({ containers: [{ name: 'my-db', image: 'image', env, ports: [1433, 5022], command: ['serve', '{password}'], ready: ['true'], user: 'sa', testSql: true }, { name: 'two', image: 'image', ready: ['true'] }] }))
  const one = { container: proof.containers[0], dockerName: 'net-my-db', ports: new Map([[1433, 40001], [5022, 40002]]) }
  it('get their settings, the password where it is asked for, and a name on the shared network', () => {
    expect(containerArguments(one, 'net', 'secret')).toEqual(['run', '--detach', '--name', 'net-my-db', '--hostname', 'my-db', '--network', 'net', '--network-alias', 'my-db',
      '--publish', '127.0.0.1:40001:1433', '--publish', '127.0.0.1:40002:5022', '--env', 'SA=secret', '--env', 'EDITION=Developer', 'image', 'serve', 'secret'])
  })
  it('are given to a command through variables', () => {
    expect(containerVariables([one, { container: proof.containers[1], dockerName: 'net-two', ports: new Map() }], 'net', 'secret')).toEqual({
      VARIA_PROOF_NETWORK: 'net', VARIA_PROOF_MY_DB_HOST: '127.0.0.1', VARIA_PROOF_MY_DB_PORT_1433: '40001', VARIA_PROOF_MY_DB_PORT_5022: '40002', VARIA_PROOF_MY_DB_USER: 'sa',
      VARIA_PROOF_MY_DB_PASSWORD: 'secret', VARIA_PROOF_MY_DB_CONTAINER: 'net-my-db', VARIA_TEST_SQL_SERVER: '127.0.0.1,40001', VARIA_TEST_SQL_USER: 'sa', VARIA_TEST_SQL_PASSWORD: 'secret',
      VARIA_PROOF_TWO_HOST: '127.0.0.1', VARIA_PROOF_TWO_USER: '', VARIA_PROOF_TWO_PASSWORD: 'secret', VARIA_PROOF_TWO_CONTAINER: 'net-two'
    })
  })
})

describe('the parts of a result', () => {
  it('hides every secret, and an empty one changes nothing', () => {
    expect(redactor(['pw', undefined, ''])('a pw and pw')).toBe('a *** and ***')
    expect(redactor(['abc', 'abcdef'])('abcdef abc')).toBe('*** ***')
  })
  it('refuses a file of cases that says nothing', () => {
    expect(readCases('[{"name":"a","passed":true}]').cases).toHaveLength(1)
    for (const text of [undefined, '', '{}', '[]', '[{"name":"a"}]', '[{"name":"a","passed":"yes"}]', '[{"name":"a","passed":true,"detail":3}]', '[{"name":"a","passed":true},{"name":"a","passed":false}]']) expect(readCases(text).problem, String(text)).toBeTruthy()
  })
  it('reads the headings of an answer and whether something is written under them', () => {
    const filled = (text: string) => Object.fromEntries(answerHeadings(text).map((heading: { text: string; filled: boolean }) => [heading.text, heading.filled]))
    expect(filled('# A\n\n## B\n<!-- later -->\n\n## C #\ntext\n### D\n')).toEqual({ A: true, B: false, C: true, D: false })
    expect(filled('## A\n### B\ntext\n## E\n```\n# not one\n```\n')).toEqual({ A: true, B: true, E: true })
    expect(filled('## C#\n---\n* * *\n## F ##\n```x``` is code\n## G\n`<!--` starts a comment\n## H\n<!-- never closed\n## I\ntext')).toEqual({ 'C#': false, F: true, G: true, H: false })
    expect(filled('## A\n```\n```x``` y\n```\n## B\n<!-- t -->\n## C\n```\nx\n```')).toEqual({ A: true, B: false, C: true })
    expect(filled('## A\r\n~~~md\r\n~~~js\r\n~~~\r\n## B\r\n<!-- a\r\nb --> \r\n## C\r\n1. ```sh\r\n   npm ci\r\n   ```\r\n## D\r\n<!-- a --> x')).toEqual({ A: true, B: false, C: true, D: true })
  })
})

const temporary: string[] = []
afterAll(() => { for (const path of temporary) rmSync(path, { recursive: true, force: true }) })

/** Runs a proof whose commands are small scripts, as if this computer had the given system. */
async function run(json: Json, { answer = '', scripts = {}, ...options }: { answer?: string; scripts?: Record<string, string> } & Json = {}) {
  const root = mkdtempSync(join(tmpdir(), 'varia-proofs-'))
  temporary.push(root)
  mkdirSync(join(root, 'p'))
  writeFileSync(join(root, 'p', 'proof.json'), JSON.stringify(json))
  writeFileSync(join(root, 'p', 'ANSWER.md'), answer)
  for (const [name, code] of Object.entries(scripts)) writeFileSync(join(root, 'p', `${name}.mjs`), `import { existsSync, readFileSync, writeFileSync } from 'node:fs'\nconst env = process.env\n${code}`)
  const printed: string[] = []
  const { green, lines } = await runProof('p', { root, work: join(root, 'work'), system: 'linux', containersHere: () => false, print: (line: string) => printed.push(line), ...options })
  return { green, text: printed.join('\n'), states: Object.fromEntries(lines.map((line: { name: string; state: string }) => [line.name, line.state])) }
}
const cases = (list: Record<string, boolean>, after = '') => `writeFileSync(env.VARIA_PROOF_CASES, ${JSON.stringify(JSON.stringify(Object.entries(list).map(([name, passed]) => ({ name, passed }))))})\n${after}`

describe('a run', () => {
  const listed = minimal({ phases: [{ systems: ['linux', 'mac'], commands: [command('one', { writesCases: true })] }], expectedToFail: [{ command: 'one', case: 'bad', systems: ['linux'], heading: 'Why' }] })
  const answer = '## Why\nBecause.\n'
  it('is green if exactly the listed cases fail', async () => {
    const result = await run(listed, { answer, scripts: { one: cases({ good: true, bad: false }) } })
    expect(result).toMatchObject({ green: true, states: { 'one: good': 'passed', 'one: bad': 'expected' } })
  })
  it('is red if another case fails, a listed one passes or is missing, or its heading is missing or empty', async () => {
    expect(await run(listed, { answer, scripts: { one: cases({ good: false, bad: false }) } })).toMatchObject({ green: false, states: { 'one: good': 'failed', 'one: bad': 'expected' } })
    expect(await run(listed, { answer, scripts: { one: cases({ bad: true }) } })).toMatchObject({ green: false, states: { 'one: bad': 'wrong' } })
    expect(await run(listed, { answer, scripts: { one: cases({ good: true }) } })).toMatchObject({ green: false, states: { 'one: bad': 'wrong' } })
    expect(await run(listed, { answer, system: 'mac', scripts: { one: cases({ bad: false }) } })).toMatchObject({ green: false, states: { 'one: bad': 'failed' } })
    for (const empty of ['', '## Why\n<!-- todo -->\n## Next\ntext']) {
      const result = await run(listed, { answer: empty, scripts: { one: cases({ bad: false }) } })
      expect(result.green).toBe(false)
      expect(result.text).toContain('heading "Why"')
    }
  })
  it('is red if a command that writes cases ends without them or with an error, whatever it wrote before', async () => {
    expect(await run(listed, { answer, scripts: { one: '' } })).toMatchObject({ green: false, states: { one: 'wrong' } })
    expect(await run(listed, { answer, scripts: { one: cases({ bad: false }, 'process.exitCode = 1') } })).toMatchObject({ green: false, states: { one: 'wrong', 'one: bad': 'expected' } })
  })
  it('takes a command without cases as one case, but not one that never started', async () => {
    const expected = minimal({ expectedToFail: [{ command: 'one', systems: ['linux'], heading: 'Why' }] })
    expect(await run(minimal(), { scripts: { one: '' } })).toMatchObject({ green: true, states: { one: 'passed' } })
    expect(await run(minimal(), { scripts: { one: 'process.exitCode = 3' } })).toMatchObject({ green: false, states: { one: 'failed' } })
    expect(await run(expected, { answer, scripts: { one: 'process.exitCode = 3' } })).toMatchObject({ green: true, states: { one: 'expected' } })
    const missing = { ...expected, phases: [{ systems: ['linux'], commands: [{ name: 'one', run: ['no-such-program-of-varia'] }] }] }
    expect(await run(missing, { answer })).toMatchObject({ green: false, states: { one: 'wrong' } })
  })
  // Linux ends a command like this when memory runs out. On Windows there are no signals, and it ends with exit code 1.
  it.skipIf(process.platform === 'win32')('is red if a signal ends a command, also one that is expected to fail or has written its cases', async () => {
    const killed = "process.kill(process.pid, 'SIGKILL')"
    const result = await run(minimal(), { scripts: { one: killed } })
    expect(result).toMatchObject({ green: false, states: { one: 'wrong' } })
    expect(result.text).toContain('was ended by SIGKILL')
    const expected = minimal({ expectedToFail: [{ command: 'one', systems: ['linux'], heading: 'Why' }] })
    expect(await run(expected, { answer, scripts: { one: killed } })).toMatchObject({ green: false, states: { one: 'wrong' } })
    expect(await run(listed, { answer, scripts: { one: cases({ good: true, bad: false }, killed) } })).toMatchObject({ green: false, states: { one: 'wrong' } })
  })
  it('goes on after a command that Windows refuses to start', async () => {
    const json = { phases: [{ systems: ['linux'], commands: [{ name: 'one', run: ['./one.cmd'] }, command('two')] }] }
    expect(await run(json, { scripts: { two: '' } })).toMatchObject({ green: false, states: { one: 'wrong', two: 'passed' } })
  })
  it('hands over something from every job of the workflow, so that a second attempt replaces the first', async () => {
    const out = mkdtempSync(join(tmpdir(), 'varia-proofs-out-'))
    temporary.push(out)
    expect((await run(minimal(), { scripts: { one: '' }, phase: 1, workflow: true, out })).green).toBe(true)
    expect(existsSync(join(out, '1', 'linux.ran'))).toBe(true)
    const later = { phases: [minimal().phases, { systems: ['linux'], inputs: ['1/linux/f'], commands: [command('two')] }].flat() }
    expect((await run(later, { phase: 2, workflow: true, out })).green).toBe(false)
    expect(existsSync(join(out, '2', 'linux.ran'))).toBe(true)
  })
  it('hands files to later phases, and names what it leaves out on one computer', async () => {
    const json = {
      phases: [
        { systems: ['linux', 'mac'], commands: [command('make')] },
        { systems: ['linux'], inputs: ['1/linux/f'], commands: [command('read'), command('mac-only', { systems: ['linux'] })] },
        { systems: ['linux'], inputs: ['1/linux/f', '1/mac/f'], commands: [command('both')] },
        { systems: ['mac'], commands: [command('other')] }
      ]
    }
    const scripts = { make: "writeFileSync(env.VARIA_PROOF_OUT + '/f', env.VARIA_PROOF_SYSTEM)", read: "if (readFileSync(env.VARIA_PROOF_FILES + '/1/linux/f', 'utf8') !== 'linux') throw 1", 'mac-only': '' }
    const result = await run(json, { scripts })
    expect(result).toMatchObject({ green: true, states: { make: 'passed', read: 'passed', both: 'left out', other: 'left out' } })
    expect(result.text).toMatch(/both \(missing 1\/mac\/f\)/)
    expect(result.text).toMatch(/other \(only on mac\)/)
    // In the workflow the same missing file is an error.
    expect(await run(json, { scripts, phase: 3, workflow: true })).toMatchObject({ green: false, states: { 'phase 3': 'wrong' } })
  })
  it('leaves out what needs containers where there are none, with its cases, but not in the workflow', async () => {
    const json = {
      containers: [{ name: 'db', image: 'i', ready: ['true'] }], phases: [{ systems: ['linux'], commands: [command('one', { containers: ['db'], writesCases: true }), command('two')] }],
      expectedToFail: [{ command: 'one', case: 'bad', systems: ['linux'], heading: 'Why' }]
    }
    expect(await run(json, { answer, scripts: { two: '' } })).toMatchObject({ green: true, states: { one: 'left out', 'one: bad': 'left out', two: 'passed' } })
    expect(await run(json, { answer, scripts: { two: '' }, phase: 1, workflow: true })).toMatchObject({ green: false, states: { one: 'wrong', two: 'passed' } })
  })
  // A shell script stands in for docker, and Windows starts no script by a bare name.
  it.skipIf(process.platform === 'win32')('starts the containers, hides their password, and removes them all, also when one stops too early', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'varia-proofs-docker-')), log = join(bin, 'log'), path = process.env.PATH
    temporary.push(bin)
    const fake = (running: boolean) => writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$*" >> '${log}'\ncase "$1" in\n  ps) echo added;;\n  inspect) echo ${running};;\n  exec) exit ${running ? 0 : 1};;\nesac\n`, { mode: 0o755 })
    const json = { containers: [{ name: 'db', image: 'i', env: { PW: '{password}' }, ready: ['true'] }], phases: [{ systems: ['linux'], commands: [command('one', { containers: ['db'] })] }] }
    const scripts = { one: 'console.log(`[${env.VARIA_PROOF_DB_PASSWORD}]`)' }
    process.env.PATH = `${bin}:${path}`
    try {
      for (const running of [true, false]) {
        fake(running)
        writeFileSync(log, '')
        const result = await run(json, { scripts, containersHere: () => true })
        expect(result).toMatchObject({ green: running, states: { one: running ? 'passed' : 'wrong' } })
        expect(result.text).toContain(running ? '[***]' : 'the container db stopped before it was ready')
        const calls = readFileSync(log, 'utf8')
        const [, network] = /^network create (\S+)$/m.exec(calls)!
        expect(calls).toMatch(new RegExp(`^run .*--name ${network}-db .*--env PW=Vp1\\w{40} i$`, 'm'))
        expect(calls).toContain(`rm --force --volumes ${network}-db added\nnetwork rm ${network}\n`)
      }
    } finally { process.env.PATH = path }
  })
  it('prints cases by hand as not run here, counts them only with --by-hand, and wants their result', async () => {
    const json = {
      phases: [{ systems: ['linux'], commands: [command('time'), command('mixed', { writesCases: true }), command('plain')] }],
      byHand: [{ command: 'time', needs: 'a quiet PC', heading: 'Time' }, { command: 'mixed', case: 'fast', needs: 'a quiet PC', heading: 'Fast' }, { case: 'verdict', needs: 'a person', heading: 'Verdict' }]
    }
    const scripts = { time: "if (env.VARIA_PROOF_BY_HAND !== '1') throw 1", mixed: cases({ fast: false, ends: true }), plain: '' }
    const answer = '## Time\n1 s\n## Fast\nNo.\n## Verdict\nGood.\n'
    const normal = await run(json, { answer, scripts })
    expect(normal).toMatchObject({ green: true, states: { time: 'left out', 'mixed: fast': 'left out', 'mixed: ends': 'passed', plain: 'passed', verdict: 'left out' } })
    expect(normal.text).toMatch(/not run here +time \(by hand, needs a quiet PC\)/)
    const byHand = await run(json, { answer, scripts, byHand: true })
    expect(byHand).toMatchObject({ green: false, states: { time: 'passed', 'mixed: fast': 'failed', 'mixed: ends': 'passed', verdict: 'left out' } })
    expect(byHand.states).not.toHaveProperty('plain')
    const without = await run(json, { answer: answer.replace('Good.', ''), scripts })
    expect(without.green).toBe(false)
    expect(without.text).toContain('ANSWER.md has nothing under heading "Verdict", the result of the case by hand "verdict"')
  })
  it('is red if a command writes a case that is by hand without naming the command', async () => {
    const json = { phases: [{ systems: ['linux'], commands: [command('one', { writesCases: true })] }], byHand: [{ case: 'x', needs: 'a person', heading: 'Why' }] }
    expect(await run(json, { answer, scripts: { one: cases({ x: true }) } })).toMatchObject({ green: false, states: { 'one: x': 'wrong', x: 'left out' } })
    expect(await run(json, { answer, scripts: { one: cases({ y: true }) } })).toMatchObject({ green: true, states: { 'one: y': 'passed', x: 'left out' } })
  })
  it('refuses --by-hand where no command is by hand', async () => {
    const phases = [{ systems: ['linux'], commands: [command('one')] }, { systems: ['linux'], commands: [command('two')] }]
    await expect(run({ phases, byHand: [{ case: 'verdict', needs: 'a person', heading: 'Why' }] }, { answer, byHand: true })).rejects.toThrow('p has nothing to run by hand: byHand')
    const second = { phases, byHand: [{ command: 'two', needs: 'a person', heading: 'Why' }] }
    await expect(run(second, { answer, byHand: true, phase: 1 })).rejects.toThrow('p has nothing to run by hand in phase 1: byHand')
    expect(await run(second, { answer, byHand: true, phase: 2, scripts: { two: '' } })).toMatchObject({ green: true, states: { two: 'passed' } })
  })
  it('never prints a password, and shows the values of the own server only to a run by hand', async () => {
    const json = minimal({ byHand: [{ command: 'hand', needs: 'a server', heading: 'Why' }], phases: [{ systems: ['linux'], commands: [command('one'), command('hand')] }] })
    const scripts = { one: 'console.log(`[${env.VARIA_TEST_SQL_PASSWORD}]`)', hand: 'console.log(`[${env.VARIA_TEST_SQL_PASSWORD}] ${env.VARIA_TEST_SQL_SERVER} ${env.VARIA_TEST_ENTRA_SP_SECRET}`)' }
    const env = { ...process.env, VARIA_TEST_SQL_PASSWORD: 'my-own-password', VARIA_TEST_SQL_SERVER: 'my-server', VARIA_TEST_ENTRA_SP_SECRET: 'my-own-secret' }
    expect((await run(json, { answer, scripts, env })).text).toContain('[undefined]')
    const { text } = await run(json, { answer, scripts, env, byHand: true })
    expect(text).toContain('[***] my-server ***')
    expect(text).not.toContain('my-own-password')
  })
})

// The workflow sees only the exit code of this process and the lists of jobs it writes. So start it as the workflow does, in
// a small repository with a copy of the runner and proofs of its own.
describe('the runner as a process', () => {
  const start = (proofs: Record<string, { json: Json; scripts: Record<string, string> }>) => {
    const root = mkdtempSync(join(tmpdir(), 'varia-proofs-repository-'))
    temporary.push(root)
    mkdirSync(join(root, 'scripts'))
    for (const path of ['scripts/ci-docker.mjs', 'scripts/ci-scope.mjs']) copyFileSync(path, join(root, path))
    const folder = join(root, 'prototypes/varia-system')
    mkdirSync(folder, { recursive: true })
    copyFileSync('prototypes/varia-system/run.mjs', join(folder, 'run.mjs'))
    for (const [name, { json, scripts }] of Object.entries(proofs)) {
      mkdirSync(join(folder, name))
      writeFileSync(join(folder, name, 'proof.json'), JSON.stringify(json))
      for (const [script, code] of Object.entries(scripts)) writeFileSync(join(folder, name, `${script}.mjs`), code)
    }
    const node = (args: string[], env: Record<string, string> = {}) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, ['prototypes/varia-system/run.mjs', ...args], { cwd: root, env: { ...process.env, ...env }, encoding: 'utf8' })
      return { status, text: stdout + stderr }
    }
    return { root, folder, node }
  }

  it('ends with exit code 0 only if the proof is green', () => {
    const { node } = start({ good: { json: minimal(), scripts: { one: '' } }, bad: { json: minimal(), scripts: { one: 'process.exitCode = 3' } } })
    for (const workflow of [[], ['--phase', '1', '--workflow']]) {
      expect(node(['good', ...workflow])).toMatchObject({ status: 0, text: expect.stringContaining('good is green: 1 passed') })
      expect(node(['bad', ...workflow])).toMatchObject({ status: 1, text: expect.stringContaining('bad is RED: 0 passed, 0 failed as expected, 1 failed') })
    }
  })
  it('hands files over through the folders that the workflow names', () => {
    const phases = [{ systems: [currentSystem], commands: [command('make')] }, { systems: [currentSystem], inputs: [`1/${currentSystem}/f`], commands: [command('read')] }]
    const scripts = { make: "import { writeFileSync } from 'node:fs'\nwriteFileSync(process.env.VARIA_PROOF_OUT + '/f', 'x')", read: `import { readFileSync } from 'node:fs'\nreadFileSync(process.env.VARIA_PROOF_FILES + '/1/${currentSystem}/f')` }
    const { root, node } = start({ p: { json: { phases }, scripts } })
    const [, into] = /\n {10}path: (\S+)\n {10}merge-multiple: true\n/.exec(yaml)!, [, from] = /\n {10}path: (\S+)\n {10}if-no-files-found:/.exec(yaml)!
    expect(node(['p', '--phase', '1', '--workflow']).status).toBe(0)
    expect(node(['p', '--phase', '2', '--workflow'])).toMatchObject({ status: 1, text: expect.stringContaining('missing 1/') })
    rmSync(join(root, into), { recursive: true, force: true })
    renameSync(join(root, from), join(root, into))
    expect(node(['p', '--phase', '2', '--workflow'])).toMatchObject({ status: 0, text: expect.stringContaining('p is green: 1 passed') })
  })
  it('plans the jobs of the changed proofs, of all of them when it cannot tell, and fails without the history', () => {
    const { root, folder, node } = start({ a: { json: minimal(), scripts: {} }, b: { json: minimal({ uses: ['a'] }), scripts: {} }, c: { json: minimal(), scripts: {} } })
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim()
    const commit = () => { git('add', '--all'); git('commit', '--quiet', '--message', 'x'); return git('rev-parse', 'HEAD') }
    const event = join(root, '.git', 'event.json'), output = join(root, '.git', 'output')
    const plan = (base: string, head: string, name = 'pull_request') => {
      writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }))
      writeFileSync(output, '')
      const { status } = node(['--plan'], { GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output })
      return { status, phases: readFileSync(output, 'utf8').split('\n').filter(Boolean).map(line => { const [, key, value] = /^(\w+)=(.*)$/.exec(line)!; return [key, JSON.parse(value).map((item: { proof: string; system: string }) => `${item.proof} ${item.system}`)] }) }
    }
    const jobs = (...names: string[]) => [['phase1', names.flatMap(name => ['windows', 'linux', 'mac'].map(system => `${name} ${system}`))], ['phase2', []], ['phase3', []], ['phase4', []]]
    git('init', '--quiet')
    const first = commit()
    writeFileSync(join(folder, 'a', 'one.mjs'), '// changed')
    const second = commit()
    writeFileSync(join(folder, 'README.md'), 'changed')
    const third = commit()
    expect(plan(first, third)).toEqual({ status: 0, phases: jobs('a', 'b') })
    expect(plan(second, third)).toEqual({ status: 0, phases: jobs() })
    expect(plan(first, third, 'workflow_dispatch')).toEqual({ status: 0, phases: jobs('a', 'b', 'c') })
    const lost = plan('1'.repeat(40), third)
    expect(lost.status).not.toBe(0)
    expect(lost.phases).toEqual([])
  })
})

describe('the sample', () => {
  it('shows every part of the form', () => {
    const hello = loadProofs().get('hello')
    expect(hello).toMatchObject({ sample: true, nodePackages: true })
    expect(hello.phases.map((phase: { systems: string[] }) => phase.systems)).toEqual([['windows', 'linux', 'mac'], ['mac'], ['windows']])
    expect(hello.containers).toHaveLength(2)
    expect(hello.expectedToFail).toHaveLength(1)
    expect(hello.byHand).toHaveLength(1)
  })
  it('ignores what a proof of another branch left behind, but not a proof without proof.json', () => {
    const root = mkdtempSync(join(tmpdir(), 'varia-proofs-'))
    temporary.push(root)
    execFileSync('git', ['init', '--quiet'], { cwd: root })
    mkdirSync(join(root, 'left', 'obj'), { recursive: true })
    writeFileSync(join(root, 'left', 'obj', 'a.json'), '')
    expect(loadProofs(root).size).toBe(0)
    execFileSync('git', ['add', 'left'], { cwd: root })
    expect(() => loadProofs(root)).toThrow(/left\/proof\.json is missing/)
  })
  it('also runs through a link to the folder', () => {
    const root = mkdtempSync(join(tmpdir(), 'varia-proofs-'))
    temporary.push(root)
    symlinkSync(process.cwd(), join(root, 'link'), 'junction')
    const { status, stderr } = spawnSync(process.execPath, [join(root, 'link', 'prototypes/varia-system/run.mjs'), 'no-such-proof'], { encoding: 'utf8' })
    rmSync(join(root, 'link'))
    expect(stderr).toContain('There is no proof "no-such-proof"')
    expect(status).toBe(2)
  })
  it('refuses arguments that mean nothing', async () => {
    for (const args of [[], ['hello', 'x'], ['hello', '--phase', '0'], ['hello', '--workflow'], ['hello', '--what']]) await expect(main(args), args.join(' ')).rejects.toThrow(/Usage/)
    await expect(main(['no-such-proof'])).rejects.toThrow(/There is no proof "no-such-proof"/)
    await expect(main(['hello', '--phase', '4'])).rejects.toThrow(/no phase 4/)
  })
})
