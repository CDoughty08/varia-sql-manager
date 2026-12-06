import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SsisWorkspaceTrustStore } from '../src/main/ssis-workspace-trust'

const tempDirs: string[] = []
function makeTempDir(prefix = 'varia-ssis-trust-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('SsisWorkspaceTrustStore', () => {
  it('defaults newly opened roots to Restricted Mode and keys trust strictly by exact canonical realpath with zero parent/sibling inheritance', async () => {
    const base = makeTempDir()
    const trustFile = join(base, 'ssis-workspace-trust.json')
    const parent = join(base, 'Repos')
    const solution = join(parent, 'EnterpriseEtl')
    const child = join(solution, 'Warehouse')
    const sibling = join(parent, 'SharedCommon')
    mkdirSync(child, { recursive: true })
    mkdirSync(sibling, { recursive: true })

    const store = new SsisWorkspaceTrustStore(trustFile)
    expect(await store.isTrusted(solution)).toBe(false)
    expect(await store.isTrusted(child)).toBe(false)
    expect(await store.isTrusted(sibling)).toBe(false)

    // Trusting the parent folder does NOT trust the solution, child, or sibling.
    await store.trust(parent)
    expect(await store.isTrusted(parent)).toBe(true)
    expect(await store.isTrusted(solution)).toBe(false)
    expect(await store.isTrusted(child)).toBe(false)
    expect(await store.isTrusted(sibling)).toBe(false)

    // Trusting the solution root persists across reloads, without trusting external sibling.
    await store.trust(solution)
    const reloaded = new SsisWorkspaceTrustStore(trustFile)
    expect(await reloaded.isTrusted(solution)).toBe(true)
    expect(await reloaded.isTrusted(sibling)).toBe(false)

    // Revoking trust removes only the exact root.
    await reloaded.revoke(solution)
    expect(await reloaded.isTrusted(solution)).toBe(false)
    expect(await reloaded.isTrusted(parent)).toBe(true)
  })

  it('quarantines corrupt trust files instead of crashing or silently discarding evidence', async () => {
    const base = makeTempDir()
    const trustFile = join(base, 'ssis-workspace-trust.json')
    const ws = join(base, 'SolutionA')
    mkdirSync(ws, { recursive: true })
    writeFileSync(trustFile, '{corrupt json', 'utf8')

    const store = new SsisWorkspaceTrustStore(trustFile)
    expect(await store.isTrusted(ws)).toBe(false)
    const quarantined = readdirSync(base).filter(name => name.includes('.invalid-'))
    expect(quarantined.length).toBeGreaterThanOrEqual(1)

    await store.trust(ws)
    expect(await store.isTrusted(ws)).toBe(true)
  })

  it('refuses reading or writing trust entries in smokeProfile mode', async () => {
    const base = makeTempDir()
    const trustFile = join(base, 'ssis-workspace-trust.json')
    const ws = join(base, 'SolutionA')
    mkdirSync(ws, { recursive: true })

    const normal = new SsisWorkspaceTrustStore(trustFile)
    await normal.trust(ws)
    expect(await normal.isTrusted(ws)).toBe(true)

    const smoke = new SsisWorkspaceTrustStore(trustFile, { smokeProfile: 'packaged' })
    expect(await smoke.isTrusted(ws)).toBe(false)
    await expect(smoke.trust(ws)).rejects.toThrow('smoke profile')
  })
})
