// Runs one proof of the Varia system: node prototypes/varia-system/run.mjs <proof>
// README.md beside this file explains proof.json. .github/workflows/varia-proofs.yml calls this file too, so a proof
// behaves the same there as on one computer.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { pullWithRetry } from '../../scripts/ci-docker.mjs'
import { changeRange } from '../../scripts/ci-scope.mjs'

const folder = dirname(fileURLToPath(import.meta.url))
const repository = resolve(folder, '../..')
const folderInGit = 'prototypes/varia-system/'
const workflowInGit = '.github/workflows/varia-proofs.yml'

export const maxPhases = 4
export const maxMinutes = 300
const defaultMinutes = 30
const runners = { windows: 'windows-latest', linux: 'ubuntu-24.04', mac: 'macos-latest' }
const systems = Object.keys(runners)
const byHandNeeds = ['a quiet PC', 'a restart', 'a server', 'a person']
const readySeconds = 300
export const currentSystem = { win32: 'windows', linux: 'linux', darwin: 'mac' }[process.platform]

/** A mistake in proof.json, in the arguments or on this computer. Its message is all the reader needs. */
export class Refused extends Error {}

// --- proof.json ---

const nameRule = /^[a-z0-9]+(-[a-z0-9]+)*$/
const fileRule = /^([1-4])\/(windows|linux|mac)\/([^/\\]+(?:\/[^/\\]+)*)$/

/** Returns the proof with every default filled in, or throws with everything that is wrong with it. */
export function readProof(name, json, { exists = () => true } = {}) {
  const problems = []
  const wrong = text => { problems.push(text) }
  const isText = value => typeof value === 'string' && value.trim() !== ''
  // An unknown key is refused: a misspelt expectedToFail would otherwise be ignored without a word.
  const object = (value, where, keys) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) { wrong(`${where} must be an object`); return {} }
    for (const key of Object.keys(value)) if (!keys.includes(key)) wrong(`${where} has the unknown key "${key}"`)
    return value
  }
  const list = (value, where) => {
    if (value === undefined) return []
    if (!Array.isArray(value)) { wrong(`${where} must be a list`); return [] }
    return value
  }
  const texts = (value, where) => list(value, where).filter(item => isText(item) || wrong(`${where} must hold only text`))
  const flag = (value, where) => { if (value !== undefined && typeof value !== 'boolean') wrong(`${where} must be true or false`); return value === true }
  const systemList = (value, where, fallback) => {
    const named = value === undefined && fallback ? fallback : texts(value, where)
    if (!named.length) wrong(`${where} must name at least one of ${systems.join(', ')}`)
    for (const system of named) if (!systems.includes(system)) wrong(`${where} names "${system}", which is none of ${systems.join(', ')}`)
    unique(named, where)
    return named
  }
  const unique = (names, where) => { for (const item of new Set(names.filter((item, index) => names.indexOf(item) !== index))) wrong(`${where} has "${item}" twice`) }

  if (!nameRule.test(name)) wrong('the folder of a proof is named with small letters, digits and single hyphens')
  const proof = object(json, 'proof.json', ['sample', 'uses', 'nodePackages', 'minutes', 'containers', 'phases', 'expectedToFail', 'byHand'])
  const sample = flag(proof.sample, 'sample'), nodePackages = flag(proof.nodePackages, 'nodePackages')
  const minutes = proof.minutes === undefined ? defaultMinutes : proof.minutes
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > maxMinutes) wrong(`minutes is ${JSON.stringify(minutes)}, but a job may run 1 to ${maxMinutes} minutes`)
  const uses = texts(proof.uses, 'uses')
  for (const used of uses) if (used === name || !nameRule.test(used) || !exists(used)) wrong(`uses names "${used}", which is not another proof`)

  const containers = list(proof.containers, 'containers').map((value, index) => {
    const where = `container ${index + 1}`
    const container = object(value, where, ['name', 'image', 'env', 'ports', 'command', 'ready', 'user', 'testSql'])
    if (!isText(container.name) || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(container.name)) wrong(`${where} needs a name with small letters, digits and single hyphens`)
    if (!isText(container.image) || container.image.startsWith('-')) wrong(`${where} needs an image`)
    const env = container.env === undefined ? {} : object(container.env, `the env of ${where}`, Object.keys(container.env ?? {}))
    for (const [key, item] of Object.entries(env)) if (!/^\w+$/.test(key) || typeof item !== 'string') wrong(`the env value "${key}" of ${where} must be text`)
    const ports = list(container.ports, `the ports of ${where}`)
    for (const port of ports) if (!Number.isInteger(port) || port < 1 || port > 65535) wrong(`${where} has the port ${JSON.stringify(port)}`)
    const ready = texts(container.ready, `ready of ${where}`)
    if (!ready.length) wrong(`${where} needs ready, the command inside it that succeeds once it can be used`)
    if (container.user !== undefined && !isText(container.user)) wrong(`the user of ${where} must be text`)
    const testSql = flag(container.testSql, `testSql of ${where}`)
    if (testSql && !(ports.includes(1433) && container.user)) wrong(`${where} has testSql, so it needs the port 1433 and a user`)
    return { name: container.name, image: container.image, env, ports, command: texts(container.command, `the command of ${where}`), ready, user: container.user ?? '', testSql }
  })
  unique(containers.map(container => container.name), 'containers')
  if (containers.filter(container => container.testSql).length > 1) wrong('only one container can have testSql')

  const phaseList = list(proof.phases, 'phases')
  if (!phaseList.length) wrong('phases needs at least one phase')
  if (phaseList.length > maxPhases) wrong(`phases has ${phaseList.length} phases, but the workflow has room for ${maxPhases}`)
  const phases = phaseList.map((value, index) => {
    const where = `phase ${index + 1}`
    const phase = object(value, where, ['systems', 'inputs', 'commands'])
    const phaseSystems = systemList(phase.systems, `systems of ${where}`)
    const commands = list(phase.commands, `commands of ${where}`).map((item, position) => {
      const place = `command ${position + 1} of ${where}`
      const command = object(item, place, ['name', 'run', 'systems', 'containers', 'writesCases'])
      if (!isText(command.name)) wrong(`${place} needs a name`)
      const run = texts(command.run, `run of ${place}`)
      if (!run.length) wrong(`${place} needs run, a list with the program and its arguments`)
      const own = systemList(command.systems, `systems of ${place}`, phaseSystems)
      for (const system of own) if (systems.includes(system) && !phaseSystems.includes(system)) wrong(`${place} runs on ${system}, but its phase does not`)
      const needed = texts(command.containers, `containers of ${place}`)
      for (const container of needed) if (!containers.some(known => known.name === container)) wrong(`${place} needs the container "${container}", which containers does not name`)
      if (needed.length && own.some(system => system !== 'linux')) wrong(`${place} needs containers, which run only on Linux: give it "systems": ["linux"]`)
      return { name: command.name, run, systems: own, containers: needed, writesCases: flag(command.writesCases, `writesCases of ${place}`) }
    })
    if (!commands.length) wrong(`${where} needs at least one command`)
    // Its job would be green without having tried anything.
    else for (const system of phaseSystems) if (systems.includes(system) && !commands.some(command => command.systems.includes(system))) wrong(`${where} names ${system}, where none of its commands runs`)
    return { systems: phaseSystems, inputs: texts(phase.inputs, `inputs of ${where}`), commands }
  })
  phases.forEach((phase, index) => {
    for (const input of phase.inputs) {
      const [, from, system, file] = fileRule.exec(input) ?? []
      if (!from || file.split('/').some(part => part === '.' || part === '..')) wrong(`phase ${index + 1} has the input "${input}", which is not <phase>/<system>/<file>`)
      else if (from > index || !phases[from - 1].systems.includes(system)) wrong(`phase ${index + 1} has the input "${input}", but no earlier phase ${from} runs on ${system}`)
    }
  })
  const commands = phases.flatMap(phase => phase.commands)
  unique(commands.map(command => command.name), 'the commands')

  /** Checks which command and case an entry means. */
  const target = (entry, where) => {
    const command = commands.find(known => known.name === entry.command)
    if (!command) wrong(`${where} names the command "${entry.command}", which no phase has`)
    else if (entry.case !== undefined && !command.writesCases) wrong(`${where} names a case, but the command "${entry.command}" does not have writesCases`)
    else if (entry.case === undefined && command.writesCases && where.startsWith('expectedToFail')) wrong(`${where} must name the case, because the command "${entry.command}" writes several`)
    return command
  }
  const expectedToFail = list(proof.expectedToFail, 'expectedToFail').map((value, index) => {
    const where = `expectedToFail ${index + 1}`
    const entry = object(value, where, ['command', 'case', 'systems', 'heading'])
    if (entry.case !== undefined && !isText(entry.case)) wrong(`the case of ${where} must be text`)
    if (!isText(entry.heading)) wrong(`${where} needs the heading in ANSWER.md that explains it`)
    const command = target(entry, where), own = systemList(entry.systems, `systems of ${where}`)
    for (const system of own) if (command && systems.includes(system) && !command.systems.includes(system)) wrong(`${where} names ${system}, where the command "${entry.command}" does not run`)
    return { command: entry.command, case: entry.case, systems: own, heading: entry.heading }
  })
  const byHand = list(proof.byHand, 'byHand').map((value, index) => {
    const where = `byHand ${index + 1}`
    const entry = object(value, where, ['command', 'case', 'needs', 'heading'])
    if (entry.case !== undefined && !isText(entry.case)) wrong(`the case of ${where} must be text`)
    if (entry.command === undefined && entry.case === undefined) wrong(`${where} needs a command, a case, or both`)
    if (entry.command !== undefined) target(entry, where)
    if (!byHandNeeds.includes(entry.needs)) wrong(`needs of ${where} must be one of: ${byHandNeeds.join(', ')}`)
    if (!isText(entry.heading)) wrong(`${where} needs the heading in ANSWER.md that has its result`)
    return { command: entry.command, case: entry.case, needs: entry.needs, heading: entry.heading }
  })
  unique(byHand.map(entry => label(entry.command, entry.case)), 'byHand')
  unique(expectedToFail.flatMap(entry => entry.systems.map(system => `${label(entry.command, entry.case)} on ${system}`)), 'expectedToFail')
  for (const entry of expectedToFail) {
    // An entry by hand may leave out the command, or the case if it means all of the command.
    if (byHand.some(hand => (hand.command === undefined || hand.command === entry.command) && (hand.case === undefined || hand.case === entry.case))) wrong(`"${label(entry.command, entry.case)}" is by hand, so it cannot also be expected to fail`)
  }
  if (problems.length) throw new Refused(`${name}/proof.json cannot be used:\n${problems.map(problem => `  - ${problem}`).join('\n')}`)
  return { name, sample, uses, nodePackages, minutes, containers, phases, expectedToFail, byHand }
}

function label(command, name) {
  return [command, name].filter(Boolean).join(': ')
}

export function loadProof(name, root = folder) {
  const path = join(root, name, 'proof.json')
  if (!nameRule.test(name) || !existsSync(path)) throw new Refused(`There is no proof "${name}": ${folderInGit}${name}/proof.json is missing.`)
  let json
  try { json = JSON.parse(readFileSync(path, 'utf8')) } catch (error) { throw new Refused(`${name}/proof.json is not JSON: ${error.message}`) }
  return readProof(name, json, { exists: other => existsSync(join(root, other, 'proof.json')) })
}

// --- ANSWER.md ---

/** The headings of a Markdown text, each with whether something is written under it. Comments and rules do not count. */
export function answerHeadings(markdown) {
  const headings = []
  // The text also belongs to every heading above this one that is still open.
  const fill = () => { let limit = 7; for (const heading of headings.toReversed()) if (heading.level < limit) { heading.filled = true; limit = heading.level } }
  let fence, comment = false
  for (let line of markdown.split(/\r?\n/)) {
    if (fence) {
      const end = line.trim()
      if (end.length >= fence.length && end === fence[0].repeat(end.length)) fence = undefined
      else if (end) fill()
      continue
    }
    if (comment) {
      const end = line.indexOf('-->')
      if (end < 0) continue
      line = line.slice(end + 3)
      comment = false
    }
    // What looks like a comment inside code is text.
    line = line.replace(/(`+)[^`]+\1|<!--.*?(?:-->|$)/g, part => {
      if (!part.startsWith('<!--')) return part
      comment = !part.endsWith('-->')
      return ''
    })
    // A fence may start on the line of a list item.
    fence = /^\s*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[1]
    if (fence) continue
    const [, level, text] = /^ {0,3}(#{1,6})\s+(.*)$/.exec(line) ?? []
    if (level) headings.push({ level: level.length, text: text.trim().replace(/\s#+$/, '').trim(), filled: false })
    else if (line.trim() && !/^([-*_])(\s*\1){2,}$/.test(line.trim())) fill()
  }
  return headings
}

export function answerProblems(proof, markdown) {
  const headings = answerHeadings(markdown ?? '')
  return [
    ...proof.expectedToFail.map(entry => [entry, 'the explanation of the case that is expected to fail']),
    ...proof.byHand.map(entry => [entry, 'the result of the case by hand'])
  ].flatMap(([entry, what]) => {
    const found = headings.filter(heading => heading.text === entry.heading.trim())
    if (found.some(heading => heading.filled)) return []
    return [`ANSWER.md has ${found.length ? 'nothing under' : 'no'} heading "${entry.heading}", ${what} "${label(entry.command, entry.case)}"`]
  })
}

// --- Which proofs a change needs ---

/** The changed proofs and those that use them, or all of them after a change to what they share. */
export function changedProofs(paths, proofs) {
  // Only the texts in the folder itself are shared by no run. Any other file there may be read by every proof.
  const shared = path => path === workflowInGit || path.startsWith(folderInGit) && !path.slice(folderInGit.length).includes('/') && !path.endsWith('.md')
  if (paths.some(shared)) return [...proofs.keys()]
  const wanted = new Set(paths.filter(path => path.startsWith(folderInGit)).map(path => path.slice(folderInGit.length).split('/')[0]))
  for (let before = -1; before !== wanted.size;) {
    before = wanted.size
    for (const [name, proof] of proofs) if (proof.uses.some(used => wanted.has(used))) wanted.add(name)
  }
  return [...proofs.keys()].filter(name => wanted.has(name))
}

/** One list of jobs for each of the workflow's phase jobs. A list is empty when no proof has that phase. */
export function planJobs(names, proofs) {
  return Array.from({ length: maxPhases }, (_, index) => names.flatMap(name => {
    const proof = proofs.get(name)
    return (proof.phases[index]?.systems ?? []).map(system => ({ proof: name, phase: index + 1, system, runner: runners[system], minutes: proof.minutes, nodePackages: proof.nodePackages }))
  }))
}

export function loadProofs(root = folder) {
  const names = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  // A folder without proof.json is refused, unless Git tracks nothing in it: the build output of a proof that another branch has.
  const tracked = name => execFileSync('git', ['ls-files', '--', name], { cwd: root, encoding: 'utf8' }) !== ''
  return new Map(names.filter(name => existsSync(join(root, name, 'proof.json')) || tracked(name)).map(name => [name, loadProof(name, root)]))
}

function plan({ env, print }) {
  const proofs = loadProofs()
  const range = changeRange(env.GITHUB_EVENT_NAME, JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')))
  let names = [...proofs.keys()]
  if (range) {
    const paths = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', range, '--'], { cwd: repository, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean)
    names = changedProofs(paths, proofs)
  }
  print(names.length ? `Proofs to run: ${names.join(', ')}` : 'This change needs no proof to run.')
  appendFileSync(env.GITHUB_OUTPUT, planJobs(names, proofs).map((jobs, index) => `phase${index + 1}=${JSON.stringify(jobs)}\n`).join(''))
  return 0
}

// --- Containers ---

const variableName = name => name.toUpperCase().replaceAll('-', '_')

/** What a command of the proof is told about the containers that run. */
export function containerVariables(started, network, password) {
  const variables = started.length ? { VARIA_PROOF_NETWORK: network } : {}
  for (const { container, dockerName, ports } of started) {
    const prefix = `VARIA_PROOF_${variableName(container.name)}`
    Object.assign(variables, { [`${prefix}_HOST`]: '127.0.0.1', [`${prefix}_USER`]: container.user, [`${prefix}_PASSWORD`]: password, [`${prefix}_CONTAINER`]: dockerName })
    for (const [inside, outside] of ports) variables[`${prefix}_PORT_${inside}`] = String(outside)
    if (container.testSql) Object.assign(variables, { VARIA_TEST_SQL_SERVER: `127.0.0.1,${ports.get(1433)}`, VARIA_TEST_SQL_USER: container.user, VARIA_TEST_SQL_PASSWORD: password })
  }
  return variables
}

/** The arguments of docker run. The port outside is fixed, so that it stays the same when a command restarts the container. */
export function containerArguments({ container, dockerName, ports }, network, password) {
  const fill = text => text.replaceAll('{password}', password)
  return ['run', '--detach', '--name', dockerName, '--hostname', container.name, '--network', network, '--network-alias', container.name,
    ...[...ports].flatMap(([inside, outside]) => ['--publish', `127.0.0.1:${outside}:${inside}`]),
    ...Object.entries(container.env).flatMap(([key, value]) => ['--env', `${key}=${fill(value)}`]),
    container.image, ...container.command.map(fill)]
}

async function freePorts(count) {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise((done, failed) => {
    const server = createServer().once('error', failed).listen(0, '127.0.0.1', () => done(server))
  })))
  const ports = servers.map(server => server.address().port)
  await Promise.all(servers.map(server => new Promise(done => server.close(done))))
  return ports
}

/** Containers run only on Linux. Elsewhere, and without Docker, what needs them is not run here. */
const hasContainers = system => system === 'linux' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0

const docker = args => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

async function startContainers(containers, { network, password, print }) {
  for (const image of new Set(containers.map(container => container.image))) await pullWithRetry(image)
  docker(['network', 'create', network])
  const free = await freePorts(containers.reduce((sum, container) => sum + container.ports.length, 0))
  const started = containers.map(container => ({ container, dockerName: `${network}-${container.name}`, ports: new Map(container.ports.map(port => [port, free.shift()])) }))
  // All start before any is waited for: one may be ready only once it reaches another.
  for (const one of started) docker(containerArguments(one, network, password))
  const deadline = Date.now() + readySeconds * 1000
  for (const { container, dockerName } of started) {
    const ready = container.ready.map(part => part.replaceAll('{password}', password))
    while (spawnSync('docker', ['exec', dockerName, ...ready], { stdio: 'ignore', timeout: 30_000 }).status !== 0) {
      const stopped = docker(['inspect', '--format', '{{.State.Running}}', dockerName]) !== 'true'
      if (stopped || Date.now() > deadline) {
        const { stdout, stderr } = spawnSync('docker', ['logs', '--tail', '40', dockerName], { encoding: 'utf8' })
        print(`${stdout}${stderr}`)
        throw new Error(`the container ${container.name} ${stopped ? 'stopped before it was ready' : `was not ready within ${readySeconds} seconds`}`)
      }
      await new Promise(done => setTimeout(done, 1000))
    }
    print(`The container ${container.name} is ready.`)
  }
  return started
}

/** Removes the containers of this run, also one that was cut off the network, and those that a command added to it. */
function removeContainers(network, names) {
  const quiet = args => spawnSync('docker', args, { encoding: 'utf8' })
  const left = quiet(['ps', '--all', '--quiet', '--filter', `network=${network}`]).stdout?.split(/\s+/).filter(Boolean) ?? []
  quiet(['rm', '--force', '--volumes', ...names.map(name => `${network}-${name}`), ...left])
  quiet(['network', 'rm', network])
}

// --- Running and judging a command ---

// The longest first, because a short one may be the start of another.
export const redactor = secrets => text => secrets.filter(Boolean).toSorted((a, b) => b.length - a.length).reduce((clean, secret) => clean.replaceAll(secret, '***'), text)

/** Runs a command, prints what it says line by line, and returns its exit code, or why it did not start. */
function runCommand([program, ...args], { cwd, env, print }) {
  return new Promise(done => {
    let child
    // Windows refuses a .cmd file by throwing, and not through the error event.
    try { child = spawn(program === 'node' ? process.execPath : program, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }) } catch (error) { done({ problem: `did not start: ${error.message}` }); return }
    for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream, crlfDelay: Infinity }).on('line', line => print(`    ${line}`))
    child.once('error', error => done({ problem: `did not start: ${error.message}` }))
    child.once('close', (code, signal) => done(code === null ? { problem: `was ended by ${signal}` } : { code }))
  })
}

/** The cases a command wrote, or what is wrong with its file. */
export function readCases(text) {
  if (text === undefined) return { problem: 'ended without writing its cases' }
  let cases
  try { cases = JSON.parse(text) } catch { return { problem: 'wrote its cases, but not as JSON' } }
  if (!Array.isArray(cases) || !cases.length) return { problem: 'wrote no cases' }
  if (cases.some(item => typeof item?.name !== 'string' || !item.name.trim() || typeof item.passed !== 'boolean')) return { problem: 'wrote a case without a name or without passed as true or false' }
  if (cases.some(item => item.detail !== undefined && item.detail !== null && typeof item.detail !== 'string')) return { problem: 'wrote a case with a detail that is not text' }
  const names = cases.map(item => item.name)
  const twice = names.find((name, index) => names.indexOf(name) !== index)
  return twice ? { problem: `wrote the case "${twice}" twice` } : { cases }
}

/**
 * Compares what a command did with what proof.json says. Each line has the case and what became of it: passed, failed,
 * expected (it failed, as listed), wrong (anything else that makes the result red) or left out (not run here).
 */
export function judge(proof, command, system, byHand, { code, problem, cases }) {
  const expected = proof.expectedToFail.filter(entry => entry.command === command.name && entry.systems.includes(system))
  const hand = proof.byHand.filter(entry => entry.command === command.name && entry.case !== undefined)
  const lines = []
  const add = (state, name, detail) => { lines.push({ state, name: label(command.name, name), detail }) }
  if (problem) add('wrong', undefined, problem)
  // A command that writes cases says there what failed. Its own failure means that it did not get to the end.
  else if (command.writesCases && code !== 0) add('wrong', undefined, `ended with exit code ${code}. A command that writes cases ends with 0, also when a case failed`)
  const outcomes = command.writesCases ? cases ?? [] : problem ? [] : [{ passed: code === 0, detail: code === 0 ? undefined : `exit code ${code}` }]
  for (const outcome of outcomes) {
    const listed = expected.some(entry => entry.case === outcome.name)
    if (!byHand && hand.some(entry => entry.case === outcome.name)) continue
    if (outcome.name !== undefined && proof.byHand.some(entry => entry.command === undefined && entry.case === outcome.name)) add('wrong', outcome.name, 'is by hand in proof.json, which does not name this command for it')
    else if (listed && outcome.passed) add('wrong', outcome.name, 'passed, but proof.json lists it as expected to fail')
    else add(outcome.passed ? 'passed' : listed ? 'expected' : 'failed', outcome.name, outcome.detail)
  }
  if (cases) for (const entry of byHand ? [...expected, ...hand] : expected) if (!cases.some(item => item.name === entry.case)) add('wrong', entry.case, 'is in proof.json, but the command did not write it')
  if (!byHand) for (const entry of hand) add('left out', entry.case, `by hand, needs ${entry.needs}`)
  return lines
}

const words = { passed: 'passed', failed: 'FAILED', expected: 'failed, as expected', wrong: 'WRONG', 'left out': 'not run here' }

/** Runs a proof, or one phase of it, and returns whether everything that ran ended as expected. */
export async function runProof(name, { root = folder, work = join(repository, 'artifacts', 'varia-proofs', name), out = work, system = currentSystem, phase: only, byHand = false, workflow = false, print: write = console.log, env: outer = process.env, containersHere = hasContainers } = {}) {
  if (!system) throw new Refused(`A proof runs on ${systems.join(', ')}, not on ${process.platform}.`)
  const proof = loadProof(name, root)
  if (only !== undefined && !proof.phases[only - 1]) throw new Refused(`${name} has ${proof.phases.length} phases, so there is no phase ${only}.`)
  if (byHand && !proof.phases.some((phase, index) => (only === undefined || only === index + 1) && phase.commands.some(command => proof.byHand.some(entry => entry.command === command.name)))) {
    throw new Refused(`${name} has nothing to run by hand${only === undefined ? '' : ` in phase ${only}`}: byHand in its proof.json names no command${only === undefined ? '' : ' of it'}.`)
  }
  if (proof.nodePackages && !existsSync(join(repository, 'node_modules', 'electron'))) throw new Refused(`${name} needs the Node packages of the repository. Run npm ci first.`)

  // Letters and digits only, so that it means the same in a connection string, a shell and an address. SQL Server wants three kinds of characters.
  const password = `Vp1${randomBytes(20).toString('hex')}`
  const clean = redactor([password, ...Object.keys(outer).filter(key => /^VARIA_TEST_.*(PASSWORD|SECRET|TOKEN)/i.test(key)).map(key => outer[key])])
  const print = text => { for (const line of clean(text).split('\n')) write(line) }
  const base = Object.fromEntries(Object.entries(outer).filter(([key]) => !/^VARIA_PROOF_/i.test(key) && (byHand || !/^VARIA_TEST_/i.test(key))))
  // Build servers of .NET would stay behind and keep the output of the command open, which then never ends.
  Object.assign(base, { MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_USE_MSBUILD_SERVER: '0', UseSharedCompilation: 'false', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' })

  const lines = []
  const report = (...added) => { for (const line of added) { lines.push(line); print(`  ${words[line.state].padEnd(20)}${line.name}${line.detail ? ` (${line.detail.replace(/\s+/g, ' ')})` : ''}`) } }
  const leaveOut = (command, reason) => {
    const inside = [...proof.expectedToFail, ...proof.byHand].filter(entry => entry.command === command.name && entry.case !== undefined)
    report(...[undefined, ...new Set(inside.map(entry => entry.case))].map(item => ({ state: 'left out', name: label(command.name, item), detail: reason })))
  }
  const handEntry = command => proof.byHand.find(entry => entry.command === command.name && (byHand || entry.case === undefined))

  // Files of an earlier run would hide that a phase is missing its input.
  if (only === undefined && !byHand) rmSync(work, { recursive: true, force: true })
  for (const [index, phase] of proof.phases.entries()) {
    const number = index + 1
    if (only !== undefined && only !== number) continue
    const commands = byHand ? phase.commands.filter(handEntry) : phase.commands
    if (!commands.length) continue
    print(`${name}, phase ${number} of ${proof.phases.length}, on ${system}${byHand ? ', by hand' : ''}`)
    // So every job hands over something, and when it runs again, that replaces the files of its first attempt.
    if (workflow) { mkdirSync(join(out, String(number)), { recursive: true }); writeFileSync(join(out, String(number), `${system}.ran`), '') }
    const missing = phase.inputs.filter(input => !existsSync(join(work, input)))
    if (missing.length && phase.systems.includes(system) && workflow) { report({ state: 'wrong', name: `phase ${number}`, detail: `missing ${missing.join(', ')}` }); continue }
    const here = commands.filter(command => {
      if (!byHand && handEntry(command)) leaveOut(command, `by hand, needs ${handEntry(command).needs}`)
      else if (!command.systems.includes(system)) leaveOut(command, `only on ${command.systems.join(', ')}`)
      else if (missing.length) leaveOut(command, `missing ${missing.join(', ')}`)
      else return true
      return false
    })
    const made = join(out, String(number), system)
    if (!byHand) rmSync(made, { recursive: true, force: true })
    if (here.length) mkdirSync(made, { recursive: true })

    const needed = proof.containers.filter(container => here.some(command => command.containers.includes(container.name)))
    const network = `varia-proof-${name}-${randomBytes(4).toString('hex')}`
    const remove = () => removeContainers(network, needed.map(container => container.name))
    const stop = signal => { remove(); process.exit(signal === 'SIGINT' ? 130 : 143) }
    let started = [], noContainers
    try {
      if (needed.length && !containersHere(system)) noContainers = { state: workflow ? 'wrong' : 'left out', reason: 'needs containers, and Docker does not run here' }
      else if (needed.length) {
        process.once('SIGINT', stop).once('SIGTERM', stop)
        try { started = await startContainers(needed, { network, password, print }) } catch (error) { noContainers = { state: 'wrong', reason: `its containers did not start: ${error.message}` } }
      }
      for (const command of here) {
        if (command.containers.length && noContainers) {
          if (noContainers.state === 'left out') leaveOut(command, noContainers.reason)
          else report({ state: 'wrong', name: command.name, detail: noContainers.reason })
          continue
        }
        print(`  ${command.name}: ${command.run.join(' ')}`)
        const casesPath = join(made, `.cases-${randomBytes(4).toString('hex')}.json`)
        const result = await runCommand(command.run, {
          cwd: join(root, name), print,
          env: {
            ...base, ...containerVariables(started, network, password), VARIA_PROOF_SYSTEM: system, VARIA_PROOF_PHASE: String(number), VARIA_PROOF_BY_HAND: byHand ? '1' : '',
            VARIA_PROOF_FILES: work, VARIA_PROOF_OUT: made, ...command.writesCases && { VARIA_PROOF_CASES: casesPath }
          }
        })
        if (command.writesCases) {
          const { cases, problem } = readCases(existsSync(casesPath) ? readFileSync(casesPath, 'utf8') : undefined)
          rmSync(casesPath, { force: true })
          Object.assign(result, { cases, problem: result.problem ?? (problem && result.code ? `${problem}, with exit code ${result.code}` : problem) })
        }
        report(...judge(proof, command, system, byHand, result))
      }
    } finally {
      if (needed.length && noContainers?.state !== 'left out') remove()
      process.off('SIGINT', stop).off('SIGTERM', stop)
    }
  }

  const answer = join(root, name, 'ANSWER.md')
  for (const entry of proof.byHand) if (entry.command === undefined) report({ state: 'left out', name: entry.case, detail: `by hand, needs ${entry.needs}` })
  for (const problem of answerProblems(proof, existsSync(answer) ? readFileSync(answer, 'utf8') : undefined)) report({ state: 'wrong', name: problem })
  const count = state => lines.filter(line => line.state === state).length
  const green = !count('failed') && !count('wrong')
  print(`${name} is ${green ? 'green' : 'RED'}: ${count('passed')} passed, ${count('expected')} failed as expected, ${count('failed')} failed, ${count('wrong')} wrong, ${count('left out')} not run here.`)
  return { green, lines }
}

const usage = `Usage: node ${folderInGit}run.mjs <proof> [--phase <n>] [--by-hand]
  --phase <n>   only this phase, with the files that earlier phases left
  --by-hand     only what proof.json marks as by hand and has a command for
The workflow uses --plan, and --workflow with a proof and a phase.`

export async function main(args, { env = process.env, print = console.log } = {}) {
  let parsed
  try { parsed = parseArgs({ args, allowPositionals: true, options: { phase: { type: 'string' }, 'by-hand': { type: 'boolean' }, workflow: { type: 'boolean' }, plan: { type: 'boolean' } } }) } catch (error) { throw new Refused(`${error.message}\n${usage}`) }
  const { values, positionals } = parsed
  if (values.plan) return plan({ env, print })
  if (positionals.length !== 1 || values.phase !== undefined && !/^[1-9]$/.test(values.phase) || values.workflow && (values.phase === undefined || values['by-hand'])) throw new Refused(usage)
  // In the workflow a job gets the files of earlier phases in one folder and hands over only its own from another.
  const folders = values.workflow ? { work: join(repository, 'artifacts', 'varia-proofs-in'), out: join(repository, 'artifacts', 'varia-proofs-out') } : {}
  const { green } = await runProof(positionals[0], { ...folders, phase: values.phase && Number(values.phase), byHand: values['by-hand'], workflow: values.workflow, env, print })
  return green ? 0 : 1
}

// The real path, because the folder may have been opened through a link. Doing nothing would look like green.
if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { process.exitCode = await main(process.argv.slice(2)) } catch (error) {
    if (!(error instanceof Refused)) throw error
    console.error(error.message)
    process.exitCode = 2
  }
}
