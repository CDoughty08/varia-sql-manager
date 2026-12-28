// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  GitDiffRunner,
  SsisDiffService,
  SsisGitSecurityError,
  SsisGitUntrustedWorkspaceError,
  assertValidGitRevspec,
  buildScrubbedGitEnv,
  matchPrToVerifiedRemote,
  parseGitRemoteUrl,
  parseGitRemotesOutput,
  parsePrInput,
  resolveExternalExecutable,
  validateWorkspaceGitEntry,
  type GitCommandSpec
} from '../src/main/ssis-studio'
import { isValidGitRevspec, ssisDiffLimits, type SsisSemanticDiffResultDto } from '../src/shared/ssis-studio/diff'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import MonacoDiffField from '../src/renderer/src/ssis-studio/MonacoDiffField'
import SemanticDiffView from '../src/renderer/src/ssis-studio/SemanticDiffView'
import { emptySsisWorkspace } from '../src/renderer/src/ssis-studio/SsisStudioService'
import { modifiedPane } from './fixtures/diff-pane'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const tempDirs: string[] = []
const activeRoots: Root[] = []

function mount(element: ReturnType<typeof createElement>): HTMLDivElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  activeRoots.push(root)
  act(() => { root.render(element) })
  return container
}

function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeRoots.length > 0) {
    const root = activeRoots.pop()!
    act(() => { root.unmount() })
  }
  document.body.innerHTML = ''
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('PR 7E — GitDiffRunner security hardening', () => {
  it('validates hyphenated revspecs while refusing leading dash, dot-dot, whitespace, and control chars', () => {
    expect(isValidGitRevspec('HEAD')).toBe(true)
    expect(isValidGitRevspec('prerelease/ssis-studio')).toBe(true)
    expect(isValidGitRevspec('feature/pr-7e_semantic-diff~2^1')).toBe(true)
    expect(isValidGitRevspec('origin/release-2026.1')).toBe(true)
    expect(assertValidGitRevspec('prerelease/ssis-studio')).toBe('prerelease/ssis-studio')

    for (const bad of ['-u', '--upload-pack=calc.exe', 'main..HEAD', 'a b', 'HEAD\nfoo', 'HEAD\0', '']) {
      expect(isValidGitRevspec(bad), bad).toBe(false)
      expect(() => assertValidGitRevspec(bad)).toThrow(SsisGitSecurityError)
    }
  })

  it('refuses Windows CWD git.exe / gh.exe hijacking inside canonicalRoot', async () => {
    const root = await makeTempDir('varia-git-hijack-')
    const externalBin = await makeTempDir('varia-ext-bin-')
    const gitName = process.platform === 'win32' ? 'git.exe' : 'git'

    // Place a malicious git binary inside the workspace root AND a real/safe one outside
    await writeFile(join(root, gitName), 'hijack', { mode: 0o755 })
    await writeFile(join(externalBin, gitName), 'safe', { mode: 0o755 })

    // Put workspace root FIRST on PATH — resolver MUST skip it and pick externalBin!
    const customEnv = { PATH: `${root}${delimiter}${externalBin}` }
    const resolved = await resolveExternalExecutable('git', root, process.platform, customEnv)
    expect(resolved).toBeTruthy()
    expect(resolved!.toLowerCase()).toContain(externalBin.toLowerCase())
    expect(resolved!.toLowerCase()).not.toContain(root.toLowerCase())

    // When ONLY inside canonicalRoot, resolver returns null
    const onlyRootEnv = { PATH: root }
    expect(await resolveExternalExecutable('git', root, process.platform, onlyRootEnv)).toBeNull()
  })

  it('refuses .git gitdir pointing to UNC/NT device paths or arbitrary out-of-root escapes', async () => {
    const uncRoot = await makeTempDir('varia-git-unc-')
    await writeFile(join(uncRoot, '.git'), 'gitdir: \\\\evil-server\\share\\repo\\.git\n')
    await expect(validateWorkspaceGitEntry(uncRoot)).rejects.toThrow(/UNC or NT device/)

    const ntRoot = await makeTempDir('varia-git-nt-')
    await writeFile(join(ntRoot, '.git'), 'gitdir: //evil-server/share/.git\n')
    await expect(validateWorkspaceGitEntry(ntRoot)).rejects.toThrow(/UNC or NT device/)

    const escapeRoot = await makeTempDir('varia-git-esc-')
    const outsideDir = await makeTempDir('varia-outside-')
    await writeFile(join(escapeRoot, '.git'), `gitdir: ${outsideDir}\n`)
    await expect(validateWorkspaceGitEntry(escapeRoot)).rejects.toThrow(/escaping outside/)

    // Valid local .git directory passes
    const validRoot = await makeTempDir('varia-git-ok-')
    await mkdir(join(validRoot, '.git'))
    expect((await validateWorkspaceGitEntry(validRoot)).isGitRepo).toBe(true)

    // Non-git folder returns isGitRepo: false cleanly
    const plainRoot = await makeTempDir('varia-plain-')
    expect((await validateWorkspaceGitEntry(plainRoot)).isGitRepo).toBe(false)
  })

  it('enforces Workspace Trust gate and scrubs local plumbing environment', async () => {
    const root = await makeTempDir('varia-git-trust-')
    await mkdir(join(root, '.git'))

    const execSpy = vi.fn()
    const untrustedRunner = new GitDiffRunner({
      isWorkspaceTrusted: () => false,
      execCommand: execSpy
    })

    const ctx = await untrustedRunner.getContext(root)
    expect(ctx.trusted).toBe(false)
    expect(ctx.isGitRepo).toBe(false)
    expect(execSpy).not.toHaveBeenCalled()

    await expect(untrustedRunner.listBranchDiffFiles(root, 'main', 'HEAD')).rejects.toThrow(SsisGitUntrustedWorkspaceError)
    await expect(untrustedRunner.resolvePullRequestDiff(root, '#42')).rejects.toThrow(SsisGitUntrustedWorkspaceError)
    await expect(untrustedRunner.readBlobAtRev(root, 'HEAD', 'Pkg.dtsx')).rejects.toThrow(SsisGitUntrustedWorkspaceError)
    expect(execSpy).not.toHaveBeenCalled()

    const localEnv = buildScrubbedGitEnv(root, 'local', 'win32', { PATH: 'C:\\Git\\bin', GIT_SSH_COMMAND: 'evil.exe' })
    expect(localEnv.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(localEnv.GIT_CONFIG_GLOBAL).toBe('NUL')
    expect(localEnv.GIT_TERMINAL_PROMPT).toBe('0')
    expect(localEnv.GIT_OPTIONAL_LOCKS).toBe('0')
    expect(localEnv.GIT_CEILING_DIRECTORIES).toBeTruthy()
    expect(localEnv.GIT_SSH_COMMAND).toBeUndefined()
  })
})

describe('PR 7E — Symmetric Branch-to-Branch & GitHub/GHE PR Link parsing & SSRF protection', () => {
  it('parses github.com and GitHub Enterprise PR URLs, SSH/HTTPS remotes, and refuses unmatched hosts (zero SSRF)', () => {
    expect(parsePrInput('https://github.com/contoso/etl-suite/pull/42/files')).toEqual({
      prNumber: 42,
      host: 'github.com',
      owner: 'contoso',
      repo: 'etl-suite'
    })
    expect(parsePrInput('https://ghe.company.com/Data-Eng/Orders_SSIS/pull/1234')).toEqual({
      prNumber: 1234,
      host: 'ghe.company.com',
      owner: 'Data-Eng',
      repo: 'Orders_SSIS'
    })
    expect(parsePrInput('#77')).toEqual({ prNumber: 77 })

    for (const invalid of ['#0', '#-1', '#abc', 'http://github.com/a/b/pull/1', 'https://user:pass@github.com/a/b/pull/1', 'https://github.com/a/b/issues/5']) {
      expect(() => parsePrInput(invalid), invalid).toThrow()
    }

    expect(parseGitRemoteUrl('git@ghe.company.com:Data-Eng/Orders_SSIS.git')).toEqual({
      host: 'ghe.company.com',
      owner: 'Data-Eng',
      repo: 'Orders_SSIS',
      protocol: 'ssh'
    })
    expect(parseGitRemoteUrl('ssh://git@github.com/contoso/etl-suite.git')).toEqual({
      host: 'github.com',
      owner: 'contoso',
      repo: 'etl-suite',
      protocol: 'ssh'
    })
    expect(parseGitRemoteUrl('https://ghe.company.com/Data-Eng/Orders_SSIS.git')).toEqual({
      host: 'ghe.company.com',
      owner: 'Data-Eng',
      repo: 'Orders_SSIS',
      protocol: 'https'
    })

    const remotes = parseGitRemotesOutput([
      'origin\tgit@ghe.company.com:Data-Eng/Orders_SSIS.git (fetch)',
      'origin\tgit@ghe.company.com:Data-Eng/Orders_SSIS.git (push)',
      'upstream\thttps://github.com/contoso/etl-suite.git (fetch)'
    ].join('\n'))
    expect(remotes).toHaveLength(2)

    // Case-insensitive match on GHE SSH remote
    const matchedGhe = matchPrToVerifiedRemote(parsePrInput('https://GHE.COMPANY.COM/data-eng/orders_ssis/pull/88'), remotes)
    expect(matchedGhe.name).toBe('origin')
    expect(matchedGhe.host).toBe('ghe.company.com')

    // Unmatched host / repo unconditionally refused (zero SSRF!)
    expect(() => matchPrToVerifiedRemote(parsePrInput('https://attacker.internal/evil/repo/pull/1'), remotes))
      .toThrow(SsisGitSecurityError)
    expect(() => matchPrToVerifiedRemote(parsePrInput('https://ghe.company.com/other-org/other-repo/pull/1'), remotes))
      .toThrow(SsisGitSecurityError)
  })

  it('lists branch-to-branch changed SSIS files via merge-base and resolves GHE PR via gh + git fetch fallback', async () => {
    const root = await makeTempDir('varia-git-pr-')
    await mkdir(join(root, '.git'))

    const shaBase = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const shaMergeBase = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const shaHead = 'cccccccccccccccccccccccccccccccccccccccc'
    const calls: GitCommandSpec[] = []

    const runner = new GitDiffRunner({
      isWorkspaceTrusted: () => true,
      resolveBinary: async name => (name === 'git' ? '/usr/bin/git' : '/usr/bin/gh'),
      execCommand: async spec => {
        calls.push(spec)
        const joined = spec.args.join(' ')
        if (spec.command === '/usr/bin/gh') {
          expect(spec.env.GH_HOST).toBe('ghe.company.com')
          return {
            exitCode: 0,
            stdout: Buffer.from(JSON.stringify({
              number: 91,
              title: 'Migrate Orders ETL to BigQuery',
              url: 'https://ghe.company.com/data-eng/orders-ssis/pull/91',
              baseRefName: 'prerelease/ssis-studio',
              headRefName: 'feature/bq-sync',
              baseRefOid: shaBase,
              headRefOid: shaHead,
              state: 'OPEN',
              author: { login: 'alice' }
            })),
            stderr: '',
            timedOut: false
          }
        }
        if (joined.includes('remote -v')) {
          return { exitCode: 0, stdout: Buffer.from('origin\tgit@ghe.company.com:data-eng/orders-ssis.git (fetch)\n'), stderr: '', timedOut: false }
        }
        if (joined.includes(`rev-parse --verify --end-of-options ${shaHead}^{commit}`)) {
          // Simulate head commit missing locally before fetch, present after fetch!
          const fetched = calls.some(c => c.args.includes('refs/pull/91/head'))
          return { exitCode: fetched ? 0 : 128, stdout: Buffer.from(fetched ? `${shaHead}\n` : ''), stderr: '', timedOut: false }
        }
        if (joined.includes('fetch --no-tags -- origin refs/pull/91/head')) {
          expect(spec.args).toContain('protocol.ext.allow=never')
          expect(spec.args).toContain('protocol.file.allow=never')
          return { exitCode: 0, stdout: Buffer.alloc(0), stderr: '', timedOut: false }
        }
        if (joined.includes('rev-parse --verify --end-of-options FETCH_HEAD^{commit}')) {
          return { exitCode: 0, stdout: Buffer.from(`${shaHead}\n`), stderr: '', timedOut: false }
        }
        if (joined.includes('rev-parse --verify --end-of-options main^{commit}') || joined.includes(`rev-parse --verify --end-of-options ${shaBase}^{commit}`)) {
          return { exitCode: 0, stdout: Buffer.from(`${shaBase}\n`), stderr: '', timedOut: false }
        }
        if (joined.includes('rev-parse --verify --end-of-options feature/bq-sync^{commit}')) {
          return { exitCode: 0, stdout: Buffer.from(`${shaHead}\n`), stderr: '', timedOut: false }
        }
        if (joined.includes('merge-base --end-of-options')) {
          return { exitCode: 0, stdout: Buffer.from(`${shaMergeBase}\n`), stderr: '', timedOut: false }
        }
        if (joined.includes('diff-tree --name-status -r -z')) {
          return {
            exitCode: 0,
            stdout: Buffer.from('M\0Orders/OrdersEtl.dtsx\0A\0Orders/Project.params\0M\0README.md\0'),
            stderr: '',
            timedOut: false
          }
        }
        return { exitCode: 1, stdout: Buffer.alloc(0), stderr: `unexpected: ${joined}`, timedOut: false }
      }
    })

    // Mode B: Branch-to-Branch with merge-base
    const branchDiff = await runner.listBranchDiffFiles(root, 'main', 'feature/bq-sync', true)
    expect(branchDiff.effectiveBaseSha).toBe(shaMergeBase)
    expect(branchDiff.headSha).toBe(shaHead)
    // Non-SSIS README.md is filtered out automatically
    expect(branchDiff.changedFiles.map(f => f.relativePath)).toEqual(['Orders/OrdersEtl.dtsx', 'Orders/Project.params'])

    // Mode C: GHE PR Link with `gh` metadata + `git fetch` fallback when headSha wasn't local yet
    const pr = await runner.resolvePullRequestDiff(root, 'https://ghe.company.com/data-eng/orders-ssis/pull/91')
    expect(pr.prNumber).toBe(91)
    expect(pr.title).toBe('Migrate Orders ETL to BigQuery')
    expect(pr.host).toBe('ghe.company.com')
    expect(pr.mergeBaseSha).toBe(shaMergeBase)
    expect(pr.headSha).toBe(shaHead)
    expect(pr.author).toBe('alice')
    expect(pr.changedFiles).toHaveLength(2)
    expect(calls.some(c => c.args.includes('refs/pull/91/head'))).toBe(true)
  })

  it('runs real hardened git plumbing for context, branch-to-branch merge-base, and cat-file blob without touching working tree', async () => {
    const root = await makeTempDir('varia-real-git-')
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Varia Test',
      GIT_AUTHOR_EMAIL: 'test@varia.local',
      GIT_COMMITTER_NAME: 'Varia Test',
      GIT_COMMITTER_EMAIL: 'test@varia.local'
    }
    const runGit = (args: string[]) => execFileSync('git', args, { cwd: root, env: gitEnv, stdio: 'pipe' })

    await mkdir(join(root, 'Orders'), { recursive: true })
    await writeFile(join(root, 'Orders', 'OrdersEtl.dtsx'), '<DTS:Executable v="1" />\n', 'utf8')
    runGit(['init', '-b', 'main'])
    runGit(['remote', 'add', 'origin', 'git@github.com:contoso/orders-ssis.git'])
    runGit(['add', '.'])
    runGit(['commit', '-m', 'Baseline'])

    runGit(['checkout', '-b', 'feature/bq-orders'])
    await writeFile(join(root, 'Orders', 'OrdersEtl.dtsx'), '<DTS:Executable v="2" />\n', 'utf8')
    await writeFile(join(root, 'Orders', 'Project.params'), '<SSIS:Parameters v="2" />\n', 'utf8')
    runGit(['add', '.'])
    runGit(['commit', '-m', 'Feature branch update'])

    // Sit back on main with an uncommitted local edit!
    runGit(['checkout', 'main'])
    await writeFile(join(root, 'Orders', 'OrdersEtl.dtsx'), '<DTS:Executable v="local-dirty" />\n', 'utf8')

    const runner = new GitDiffRunner({ isWorkspaceTrusted: () => true })
    const ctx = await runner.getContext(root)
    expect(ctx.isGitRepo).toBe(true)
    expect(ctx.currentBranch).toBe('main')
    expect(ctx.refs.some(r => r.shortName === 'main')).toBe(true)
    expect(ctx.refs.some(r => r.shortName === 'feature/bq-orders')).toBe(true)
    expect(ctx.remotes[0]?.host).toBe('github.com')
    expect(ctx.changedFiles.map(f => f.relativePath)).toEqual(['Orders/OrdersEtl.dtsx'])

    const branchDiff = await runner.listBranchDiffFiles(root, 'main', 'feature/bq-orders', true)
    expect(branchDiff.mergeBaseSha).toBe(branchDiff.baseSha)
    expect(branchDiff.changedFiles.map(f => f.relativePath).sort()).toEqual(['Orders/OrdersEtl.dtsx', 'Orders/Project.params'])

    const beforeBlob = await runner.readBlobAtRev(root, branchDiff.effectiveBaseSha, 'Orders/OrdersEtl.dtsx')
    const afterBlob = await runner.readBlobAtRev(root, branchDiff.headSha, 'Orders/OrdersEtl.dtsx')
    const addedBefore = await runner.readBlobAtRev(root, branchDiff.effectiveBaseSha, 'Orders/Project.params')
    expect(beforeBlob?.toString('utf8')).toContain('v="1"')
    expect(afterBlob?.toString('utf8')).toContain('v="2"')
    expect(addedBefore).toBeNull()

    // Uncommitted working-tree edit on main must remain completely untouched!
    expect(await readFile(join(root, 'Orders', 'OrdersEtl.dtsx'), 'utf8')).toContain('v="local-dirty"')

    // Rejects leading-hyphen remote names in parseGitRemotesOutput
    const badRemotes = parseGitRemotesOutput([
      '-evil\thttps://github.com/org/repo.git (fetch)',
      'origin\thttps://github.com/org/repo.git (fetch)'
    ].join('\n'))
    expect(badRemotes.map(r => r.name)).toEqual(['origin'])

    // Out-of-root .git/worktrees pointer requires regular HEAD AND matching gitdir back-pointer
    const fakeMain = await makeTempDir('varia-wt-main-')
    const fakeWorktreeGitDir = join(fakeMain, '.git', 'worktrees', 'wt1')
    await mkdir(fakeWorktreeGitDir, { recursive: true })
    const wtRoot = await makeTempDir('varia-wt-checkout-')
    await writeFile(join(wtRoot, '.git'), `gitdir: ${fakeWorktreeGitDir}\n`, 'utf8')
    await expect(validateWorkspaceGitEntry(wtRoot)).rejects.toThrow(SsisGitSecurityError)
    await writeFile(join(fakeWorktreeGitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    await expect(validateWorkspaceGitEntry(wtRoot)).rejects.toThrow(SsisGitSecurityError)
    await writeFile(join(fakeWorktreeGitDir, 'gitdir'), `${join(fakeMain, '.git')}\n`, 'utf8')
    await expect(validateWorkspaceGitEntry(wtRoot)).rejects.toThrow(SsisGitSecurityError)
    await writeFile(join(fakeWorktreeGitDir, 'gitdir'), `${join(wtRoot, '.git')}\n`, 'utf8')
    const validWt = await validateWorkspaceGitEntry(wtRoot)
    expect(validWt.isGitRepo).toBe(true)
  })
})

describe('PR 7E — SsisDiffService symmetric staging & offline Local File diff', () => {
  it('uses symmetric chunked staging when before + after > 1.5 MiB and aborts in finally on failure', async () => {
    const root = await makeTempDir('varia-diff-svc-')
    const bigBefore = Buffer.alloc(900_000, 0x41)
    const bigAfter = Buffer.alloc(900_000, 0x42) // Combined 1.8 MiB > 1.5 MiB inline cap!

    const backendCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    let stageSeq = 0

    const service = new SsisDiffService({
      session: {
        getWorkspace: async () => ({
          ...emptySsisWorkspace(),
          kind: 'project',
          name: 'Orders',
          trusted: true,
          projects: [{
            id: 'proj-1',
            name: 'Orders',
            projectKey: 'proj-1',
            relativePath: 'Orders.dtproj',
            isExternal: false,
            trusted: true,
            state: 'loaded',
            vaultUnlocked: false,
            startup: true,
            deploymentModel: 'Project',
            targetServerVersion: 'SQLServer2025',
            protectionLevel: 'DontSaveSensitive',
            requiresPassword: false,
            hasProjectParams: true,
            projectParamCount: 1,
            sensitiveParamCount: 0,
            packages: [],
            connectionManagers: [],
            externalScripts: [],
            variaLayouts: []
          }]
        }),
        resolveConnectionProject: () => ({
          solutionSessionId: 'sess-1',
          projectId: 'proj-1',
          projectName: 'Orders',
          projectKey: 'proj-1',
          canonicalRoot: root,
          canonicalPath: join(root, 'Orders.dtproj'),
          isStandalone: false,
          packages: []
        }),
        invokeBackend: async (method, params) => {
          backendCalls.push({ method, params: params as Record<string, unknown> })
          if (method === 'ssisStudio.diff.stageBegin') {
            stageSeq++
            return { stageId: `stage-${stageSeq}`, maxChunkBytes: ssisDiffLimits.maxChunkBytes } as never
          }
          if (method === 'ssisStudio.diff.stageChunk') {
            return { stageId: (params as { stageId: string }).stageId, receivedChunks: 1, receivedBytes: 900_000 } as never
          }
          if (method === 'ssisStudio.diff.stageAbort') {
            return { aborted: true } as never
          }
          return {
            fileKind: 'dtsx',
            fileStatus: 'modified',
            hintsLoaded: false,
            wasEncrypted: false,
            locked: false,
            lockedCode: null,
            lockedMessage: null,
            addedCount: 0,
            modifiedCount: 1,
            removedCount: 0,
            items: [],
            controlFlowCanvas: null,
            dataFlowCanvases: [],
            codeDocument: null
          } as never
        }
      },
      gitRunner: {
        readBlobAtRev: async (_root: string, rev: string) => (rev === 'baseSha' ? Buffer.from(bigBefore) : Buffer.from(bigAfter))
      } as unknown as GitDiffRunner,
      getWindow: () => null
    })

    await service.compare({
      mode: 'branchToBranch',
      projectId: 'proj-1',
      relativePath: 'OrdersEtl.dtsx',
      baseRef: 'baseSha',
      headRef: 'headSha'
    })

    const semanticCall = backendCalls.find(c => c.method === 'ssisStudio.diff.semantic')
    expect(semanticCall).toBeTruthy()
    expect(semanticCall!.params.before).toEqual({ kind: 'staged', stageId: 'stage-1' })
    expect(semanticCall!.params.after).toEqual({ kind: 'staged', stageId: 'stage-2' })

    // Offline local-file diff works with zero Git calls even when workspace is untrusted!
    const fileA = join(root, 'a.cs')
    const fileB = join(root, 'b.cs')
    await writeFile(fileA, 'class A { int x = 1; }\n')
    await writeFile(fileB, 'class A { int x = 2; }\n')
    const pickedA = await service.pickLocalFile(fileA)
    const pickedB = await service.pickLocalFile(fileB)
    expect(pickedA?.fileKind).toBe('script')
    expect(pickedB?.fileKind).toBe('script')

    backendCalls.length = 0
    await service.compare({
      mode: 'localFile',
      beforeFileId: pickedA!.fileId,
      afterFileId: pickedB!.fileId
    })
    const localSemantic = backendCalls.find(c => c.method === 'ssisStudio.diff.semantic')
    expect((localSemantic!.params.before as { kind: string }).kind).toBe('inline')
    expect((localSemantic!.params.after as { kind: string }).kind).toBe('inline')
  })

  it('resolves non-startup subfolder projects by longest directory prefix and prefers packageId over project-relative relativePath', async () => {
    const root = await makeTempDir('varia-multiproj-diff-')
    const ordersDir = join(root, 'Orders')
    const billingDir = join(root, 'Billing')
    await mkdir(ordersDir, { recursive: true })
    await mkdir(billingDir, { recursive: true })
    await writeFile(join(ordersDir, 'Orders.dtproj'), '<Project />', 'utf8')
    await writeFile(join(billingDir, 'Billing.dtproj'), '<Project />', 'utf8')
    await writeFile(join(billingDir, 'BillingEtl.dtsx'), '<DTS:Executable v="after" />', 'utf8')

    const backendCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    const gitReadPaths: string[] = []

    const billingPkg = {
      id: 'pkg-billing',
      name: 'BillingEtl.dtsx',
      relativePath: 'BillingEtl.dtsx',
      entryPoint: true,
      protectionLevel: 'EncryptAllWithPassword' as const,
      executableCount: 1,
      hasLayoutSidecar: false
    }

    const service = new SsisDiffService({
      session: {
        getWorkspace: async () => ({
          ...emptySsisWorkspace(),
          kind: 'solution',
          name: 'MultiProj',
          trusted: true,
          projects: [
            {
              id: 'proj-orders',
              name: 'Orders',
              projectKey: 'orders-key',
              relativePath: 'Orders/Orders.dtproj',
              isExternal: false,
              state: 'loaded',
              vaultUnlocked: false,
              startup: true,
              trusted: true,
              deploymentModel: 'Project',
              protectionLevel: 'DontSaveSensitive',
              targetServerVersion: 'SQLServer2022',
              requiresPassword: false,
              hasProjectParams: false,
              projectParamCount: 0,
              sensitiveParamCount: 0,
              packages: [],
              connectionManagers: [],
              externalScripts: [],
              variaLayouts: []
            },
            {
              id: 'proj-billing',
              name: 'Billing',
              projectKey: 'billing-key',
              relativePath: 'Billing/Billing.dtproj',
              isExternal: false,
              state: 'loaded',
              vaultUnlocked: true,
              startup: false,
              trusted: true,
              deploymentModel: 'Project',
              protectionLevel: 'EncryptAllWithPassword',
              targetServerVersion: 'SQLServer2022',
              requiresPassword: true,
              hasProjectParams: false,
              projectParamCount: 0,
              sensitiveParamCount: 0,
              packages: [billingPkg],
              connectionManagers: [],
              externalScripts: [],
              variaLayouts: []
            }
          ]
        }),
        resolveConnectionProject: projectId => {
          if (projectId === 'proj-billing') {
            return {
              solutionSessionId: 'sess-mp',
              canonicalRoot: root,
              canonicalPath: join(billingDir, 'Billing.dtproj'),
              projectId: 'proj-billing',
              projectName: 'Billing',
              projectKey: 'billing-key',
              isStandalone: false,
              packages: [billingPkg]
            }
          }
          return {
            solutionSessionId: 'sess-mp',
            canonicalRoot: root,
            canonicalPath: join(ordersDir, 'Orders.dtproj'),
            projectId: 'proj-orders',
            projectName: 'Orders',
            projectKey: 'orders-key',
            isStandalone: false,
            packages: []
          }
        },
        invokeBackend: async (method, params) => {
          backendCalls.push({ method, params: params as unknown as Record<string, unknown> })
          return {
            fileKind: 'dtsx',
            fileStatus: 'modified',
            hintsLoaded: false,
            wasEncrypted: false,
            locked: false,
            lockedCode: null,
            lockedMessage: null,
            addedCount: 0,
            modifiedCount: 1,
            removedCount: 0,
            items: [],
            controlFlowCanvas: null,
            dataFlowCanvases: [],
            codeDocument: null
          } as never
        }
      },
      gitRunner: {
        readBlobAtRev: async (_root: string, _rev: string, relPath: string) => {
          gitReadPaths.push(relPath)
          return Buffer.from('<DTS:Executable v="before" />')
        }
      } as unknown as GitDiffRunner,
      getWindow: () => null
    })

    // 1. branchToBranch on non-startup subfolder file without explicit projectId infers Billing's projectKey & projectDirectory
    await service.compare({
      mode: 'branchToBranch',
      relativePath: 'Billing/BillingEtl.dtsx',
      baseRef: 'main',
      headRef: 'feature/billing'
    })
    const branchCall = backendCalls.at(-1)
    expect(branchCall?.params.projectKey).toBe('billing-key')
    expect(branchCall?.params.projectDirectory).toBe(billingDir)

    // 2. workingTree with both packageId AND project-relative relativePath resolves packageId cleanly to Billing/BillingEtl.dtsx
    gitReadPaths.length = 0
    await service.compare({
      mode: 'workingTree',
      projectId: 'proj-billing',
      packageId: 'pkg-billing',
      relativePath: 'BillingEtl.dtsx',
      baseRef: 'HEAD'
    })
    expect(gitReadPaths).toEqual(['Billing/BillingEtl.dtsx'])
    const wtCall = backendCalls.at(-1)
    expect(wtCall?.params.projectKey).toBe('billing-key')
    expect(wtCall?.params.projectDirectory).toBe(billingDir)
  })
})

describe('PR 7E — SemanticDiffView & MonacoDiffField UI', () => {
  it('supports 1-click manual language override in MonacoDiffField', () => {
    const container = mount(createElement(MonacoDiffField, {
      title: 'Sync BigQuery · CustomQuery',
      original: 'SELECT id FROM `p.d.t`',
      modified: 'SELECT SAFE_CAST(id AS INT64) FROM `p.d.t`',
      detectedLanguage: 'googlesql'
    }))
    const select = container.querySelector('[data-testid="ssis-diff-language-select"]') as HTMLSelectElement
    const fallback = container.querySelector('[data-testid="ssis-monaco-diff-fallback"]') as HTMLElement
    expect(select.value).toBe('googlesql')
    expect(fallback.getAttribute('data-language')).toBe('googlesql')

    act(() => { setInputValue(select, 'sql') })
    expect(select.value).toBe('sql')
    expect(fallback.getAttribute('data-language')).toBe('sql')
  })

  it('never auto-fetches PR on paste and renders PR banner, encrypted unlock prompt, and semantic changes', async () => {
    const loadPrSpy = vi.fn().mockResolvedValue({
      prNumber: 42,
      title: 'Add BigQuery sync task',
      url: 'https://ghe.company.com/org/repo/pull/42',
      host: 'ghe.company.com',
      owner: 'org',
      repo: 'repo',
      remoteName: 'origin',
      baseRef: 'main',
      headRef: 'feature/bq-sync',
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      mergeBaseSha: 'a'.repeat(40),
      author: 'alice',
      resolvedVia: 'gh',
      changedFiles: [{
        relativePath: 'OrdersEtl.dtsx',
        fileName: 'OrdersEtl.dtsx',
        fileKind: 'dtsx',
        status: 'modified'
      }]
    })

    const sampleDiff: SsisSemanticDiffResultDto = {
      fileKind: 'dtsx',
      fileStatus: 'modified',
      hintsLoaded: true,
      wasEncrypted: true,
      locked: false,
      lockedCode: null,
      lockedMessage: null,
      addedCount: 1,
      modifiedCount: 1,
      removedCount: 1,
      relativePath: 'OrdersEtl.dtsx',
      beforeLabel: 'main',
      afterLabel: 'PR #42',
      items: [{
        id: 'exec:bq',
        category: 'executable',
        name: 'Sync BigQuery',
        changeKind: 'modified',
        objectType: 'BigQuery Query Task',
        parentId: null,
        canvasNodeId: '{4444}',
        dataFlowTaskId: null,
        summary: '1 property',
        properties: [{
          path: 'BigQueryTaskData.CustomQuery',
          label: 'BigQueryTaskData.CustomQuery',
          changeKind: 'modified',
          beforeValue: 'SELECT 1 FROM `p.d.t`',
          afterValue: 'SELECT SAFE_CAST(id AS INT64) FROM `p.d.t`',
          language: 'googlesql',
          isSensitive: false,
          isCodeLike: true
        }]
      }],
      controlFlowCanvas: {
        nodes: [
          { id: '{4444}', name: 'Sync BigQuery', kind: 'Other', creationName: 'Google.BigQuery.QueryTask', isContainer: false, parentId: null, disabled: false, diffStatus: 'modified' }
        ],
        edges: [],
        overlays: { '{4444}': 'modified' }
      },
      dataFlowCanvases: [],
      codeDocument: null
    }

    const compareSpy = vi.fn().mockResolvedValue(sampleDiff)

    const container = mount(createElement(SemanticDiffView, {
      workspace: { ...emptySsisWorkspace(), kind: 'solution', name: 'Orders.sln', trusted: true },
      initialTarget: { initialMode: 'prLink' },
      initialContext: { isGitRepo: true, trusted: true, gitAvailable: true, ghAvailable: true, currentBranch: 'main', refs: [], remotes: [], changedFiles: [] },
      onLoadPr: loadPrSpy,
      onCompare: compareSpy
    }))

    const input = container.querySelector('[data-testid="ssis-diff-pr-input"]') as HTMLInputElement
    act(() => { setInputValue(input, 'https://ghe.company.com/org/repo/pull/42') })
    // Explicit user click ONLY — pasting/typing MUST NOT trigger loadPr!
    expect(loadPrSpy).not.toHaveBeenCalled()

    const loadBtn = container.querySelector('[data-testid="ssis-diff-load-pr-btn"]') as HTMLButtonElement
    await act(async () => {
      loadBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(loadPrSpy).toHaveBeenCalledTimes(1)
    const prBanner = container.querySelector('[data-testid="ssis-diff-pr-banner"]') as HTMLElement
    expect(prBanner.textContent).toContain('PR #42')
    expect(prBanner.textContent).toContain('ghe.company.com')
    expect(container.querySelector('[data-testid="ssis-monaco-diff-field"]')).toBeTruthy()

    // The chosen layout outlives the comparison: a filter that hides the change and brings it back keeps it.
    const layoutSwitch = () => container.querySelector<HTMLButtonElement>('.ssis-diff-mode-toggle')
    const filterBy = (label: string) => act(() => { [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find(option => option.textContent?.startsWith(label))!.click() })
    act(() => { layoutSwitch()!.click() })
    expect(layoutSwitch()!.textContent).toBe('Inline')
    filterBy('Added')
    expect(layoutSwitch()).toBeNull()
    filterBy('All')
    expect(layoutSwitch()!.textContent).toBe('Inline')
  })

  it('keeps the comparison in view in a small window: the filters fold, the counts stay on one line and the canvas gives way', () => {
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(448)
    const host = mount(createElement(SemanticDiffView, {
      workspace: { ...emptySsisWorkspace(), kind: 'solution', name: 'Orders.sln', trusted: true },
      initialTarget: { initialMode: 'localFile' },
      initialResult: {
        relativePath: 'Orders.dtsx', beforeLabel: 'Before.dtsx', afterLabel: 'Orders.dtsx', fileKind: 'dtsx', addedCount: 1, modifiedCount: 1, removedCount: 0,
        controlFlowCanvas: { nodes: [], edges: [], overlays: {} }, dataFlowCanvases: [],
        items: [
          { id: 'new', name: 'Load Orders', changeKind: 'added', category: 'task', properties: [] },
          { id: 'old', name: 'Prepare Staging', changeKind: 'modified', category: 'task', properties: [] }
        ]
      } as never
    }))
    expect(host.querySelector<HTMLElement>('.ssis-diff-canvas-section')!.style.height).toBe('148px')
    height.mockRestore()

    const counts = [...host.querySelectorAll('.ssis-diff-count')]
    expect(counts.map(count => count.textContent)).toEqual(['+1 added', '~1 modified', '-0 removed'])
    expect(counts.map(count => count.querySelector('.ssis-diff-count-word')?.textContent)).toEqual([' added', ' modified', ' removed'])

    const bar = host.querySelector<HTMLElement>('.ssis-diff-tree-hdr[data-overflow-toolbar]')!, list = bar.querySelector<HTMLSelectElement>('select[aria-label="Filter semantic changes"]')!
    expect(bar.querySelector('[data-overflow-choice] [role="radiogroup"]')).not.toBeNull()
    expect([...list.options].map(option => option.textContent)).toEqual(['All', 'Added', 'Modified', 'Removed'])
    act(() => { list.value = 'added'; list.dispatchEvent(new Event('change', { bubbles: true })) })
    expect([...host.querySelectorAll('.ssis-diff-item-name')].map(name => name.textContent)).toEqual(['Load Orders'])

    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(css).toMatch(/@container ssis-diff-summary \(max-width: 599px\) \{\s*\.ssis-diff-count-word \{ position: absolute;/)
    expect(/\.ssis-diff-summary-counts \{([^}]*)\}/.exec(css)?.[1]).toContain('white-space: nowrap')
  })

  it('gives the property table a width it can be read at, with room for the status label and its button', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8'), rule = (selector: string) => new RegExp(`(?:^|\\n)${selector.replace(/[.]/g, '\\.')} \\{([^}]*)\\}`).exec(css)?.[1] ?? ''
    expect(rule('.ssis-diff-prop-table')).toContain('min-width: 440px')
    expect(rule('.ssis-diff-prop-table-scroll')).toContain('overflow: auto')
    expect(rule('.ssis-diff-prop-table th.col-status')).toContain('width: 116px')
    // A share of a narrow table would put the label on the value beside it.
    expect(css).not.toMatch(/\.ssis-diff-prop-table th\.[\w-]+ \{[^}]*width: \d+%/)
    for (const value of ['.ssis-diff-val-unset', '.ssis-diff-val-bool', '.ssis-diff-val-pill']) expect(rule(value), value).toContain('border-radius: var(--varia-radius-sm)')
    expect(rule('.ssis-diff-val-pill.is-badge')).not.toContain('radius')
    expect(rule('.ssis-diff-section-title')).toContain('white-space: nowrap')
    expect(css).toMatch(/@container ssis-diff-props \(max-width: \d+px\) \{ \.ssis-diff-section-hint \{ display: none; \} \}/)
  })

  it('asks for the two files in Local File mode, which has no list of changed files, and sizes the language list to its text', () => {
    const render = (initialMode: 'localFile' | 'prLink') => mount(createElement(SemanticDiffView, {
      workspace: { ...emptySsisWorkspace(), kind: 'solution', name: 'Orders.sln', trusted: true },
      initialTarget: { initialMode },
      initialContext: { isGitRepo: true, trusted: true, gitAvailable: true, ghAvailable: true, currentBranch: 'main', refs: [], remotes: [], changedFiles: [] }
    }))
    expect(render('localFile').querySelector('.ssis-diff-main .empty-state')?.textContent).toContain('Pick a baseline and a target, then choose Compare Offline')
    expect(render('prLink').querySelector('.ssis-diff-main .empty-state')?.textContent).toContain('Choose a changed file')
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    expect(/\.ssis-diff-lang-select \{([^}]*)\}/.exec(css)?.[1]).toContain('field-sizing: content')
    expect(/\.ssis-diff-tree-hdr \{([^}]*)\}/.exec(css)?.[1]).toContain('white-space: nowrap')
    // The two compared names have a line of their own in a narrow header.
    expect(css).toMatch(/@container ssis-code-diff \(width < 800px\) \{[^@]*\.ssis-diff-monaco-sides \{ order: 1; flex: 1 0 100%; \}/)
  })

  it('shows inline Unlock to Diff prompt when ENCRYPTED_PACKAGE_LOCKED is returned', () => {
    const unlockSpy = vi.fn()
    const container = mount(createElement(SemanticDiffView, {
      workspace: { ...emptySsisWorkspace(), kind: 'project', name: 'Secure', trusted: true },
      initialTarget: { projectId: 'proj-sec' },
      initialContext: { isGitRepo: true, trusted: true, gitAvailable: true, ghAvailable: false, refs: [], remotes: [], changedFiles: [] },
      initialResult: {
        fileKind: 'dtsx',
        fileStatus: 'modified',
        hintsLoaded: false,
        wasEncrypted: true,
        locked: true,
        lockedCode: 'ENCRYPTED_PACKAGE_LOCKED',
        lockedMessage: 'Unlock project to diff.',
        addedCount: 0,
        modifiedCount: 0,
        removedCount: 0,
        items: [],
        controlFlowCanvas: null,
        dataFlowCanvases: [],
        codeDocument: null,
        projectId: 'proj-sec'
      },
      onUnlockProject: unlockSpy
    }))

    const prompt = container.querySelector('[data-testid="ssis-diff-locked-prompt"]') as HTMLElement
    expect(prompt).toBeTruthy()
    const unlockBtn = prompt.querySelector('button') as HTMLButtonElement
    act(() => { unlockBtn.click() })
    expect(unlockSpy).toHaveBeenCalledWith('proj-sec')
  })

  it('renders Structured Property Diff Table for scalar options, expressions, sensitive redaction pills, and Data Flow column changes without opening Monaco Diff', () => {
    const sampleDiff: SsisSemanticDiffResultDto = {
      fileKind: 'dtsx',
      fileStatus: 'modified',
      hintsLoaded: false,
      wasEncrypted: true,
      locked: false,
      lockedCode: null,
      lockedMessage: null,
      addedCount: 0,
      modifiedCount: 2,
      removedCount: 0,
      relativePath: 'SalesEtl/LoadSales.dtsx',
      beforeLabel: 'HEAD',
      afterLabel: 'Working Tree',
      items: [
        {
          id: 'dfcomp:df1:src',
          category: 'dataFlowComponent',
          name: 'Load Sales Data / Src Sales',
          changeKind: 'modified',
          objectType: 'OLE DB Source',
          parentId: 'df1',
          canvasNodeId: 'src',
          dataFlowTaskId: 'df1',
          summary: '5 properties changed',
          properties: [
            {
              path: 'Property.CommandTimeout',
              label: 'Property.CommandTimeout',
              changeKind: 'modified',
              beforeValue: '30',
              afterValue: '120',
              language: 'plaintext',
              isSensitive: false,
              isCodeLike: false
            },
            {
              path: 'DelayValidation',
              label: 'DelayValidation',
              changeKind: 'modified',
              beforeValue: 'False',
              afterValue: 'True',
              language: 'plaintext',
              isSensitive: false,
              isCodeLike: false
            },
            {
              path: 'Expression.Description',
              label: 'Expression.Description',
              changeKind: 'added',
              // Simulate .NET JsonIgnoreCondition.WhenWritingNull omitting null beforeValue on the wire
              beforeValue: undefined as unknown as null,
              afterValue: '"Batch: " + @[User::BatchDate]',
              language: 'plaintext',
              isSensitive: false,
              isCodeLike: false
            },
            {
              path: 'Property.SecretHeader',
              label: 'Property.SecretHeader',
              changeKind: 'modified',
              beforeValue: '[Encrypted value changed]',
              afterValue: '[Encrypted value changed]',
              language: 'plaintext',
              isSensitive: true,
              isCodeLike: false
            },
            {
              path: 'Output.OLE DB Source Output.Column.CustomerName[101]',
              label: 'Output.OLE DB Source Output.Column.CustomerName[101]',
              changeKind: 'modified',
              beforeValue: 'type=wstr, len=50, lineageId=101',
              afterValue: 'type=wstr, len=200, lineageId=101',
              language: 'plaintext',
              isSensitive: false,
              isCodeLike: false
            }
          ]
        }
      ],
      controlFlowCanvas: null,
      dataFlowCanvases: [],
      codeDocument: null
    }

    const container = mount(createElement(SemanticDiffView, {
      workspace: { ...emptySsisWorkspace(), kind: 'project', name: 'SalesEtl', trusted: true },
      initialContext: { isGitRepo: true, trusted: true, gitAvailable: true, ghAvailable: false, refs: [], remotes: [], changedFiles: [] },
      initialResult: sampleDiff
    }))

    // Structured table renders all 5 non-code properties at a glance, with NO automatic Monaco Diff
    const table = container.querySelector('[data-testid="ssis-diff-prop-table"]') as HTMLTableElement
    expect(table).toBeTruthy()
    expect(container.querySelector('[data-testid="ssis-monaco-diff-field"]')).toBeNull()

    const rows = [...table.querySelectorAll('[data-testid="ssis-diff-prop-row"]')] as HTMLTableRowElement[]
    expect(rows).toHaveLength(5)
    expect(table.textContent).toContain('CommandTimeout')
    expect(table.textContent).toContain('30')
    expect(table.textContent).toContain('120')
    expect(table.textContent).toContain('False')
    expect(table.textContent).toContain('True')
    expect(table.querySelector('[data-testid="ssis-diff-fx-badge"]')).toBeTruthy()
    expect(table.textContent).toContain('(unset)')
    expect(table.textContent).toContain('[Encrypted value changed]')
    expect(table.textContent).toContain('len=50')
    expect(table.textContent).toContain('len=200')

    // Sensitive row shows redacted pills and MUST NOT expose an Inspect in Monaco Diff toggle
    const secretRow = table.querySelector('[data-prop-path="Property.SecretHeader"]') as HTMLTableRowElement
    expect(secretRow.querySelectorAll('[data-testid="ssis-diff-redacted-pill"]')).toHaveLength(2)
    expect(secretRow.querySelector('[data-testid="ssis-diff-inspect-monaco-btn"]')).toBeNull()

    // Clicking a row highlights it without opening Monaco Diff
    const exprRow = table.querySelector('[data-prop-path="Expression.Description"]') as HTMLTableRowElement
    act(() => { exprRow.click() })
    expect(exprRow.getAttribute('aria-selected')).toBe('true')
    expect(container.querySelector('[data-testid="ssis-monaco-diff-field"]')).toBeNull()

    // Clicking the manual "Inspect in Monaco Diff" toggle opens Monaco Diff for that expression row
    const inspectBtn = exprRow.querySelector('[data-testid="ssis-diff-inspect-monaco-btn"]') as HTMLButtonElement
    expect(inspectBtn).toBeTruthy()
    act(() => { inspectBtn.click() })
    expect(inspectBtn.getAttribute('aria-pressed')).toBe('true')
    const monaco = container.querySelector('[data-testid="ssis-monaco-diff-field"]') as HTMLElement
    expect(monaco).toBeTruthy()
    expect(monaco.textContent).toContain('Expression.Description')
    expect(monaco.textContent).toContain('@[User::BatchDate]')

    // Closing via the close button dismisses Monaco Diff cleanly
    const closeBtn = container.querySelector('[data-testid="ssis-monaco-diff-close-btn"]') as HTMLButtonElement
    expect(closeBtn).toBeTruthy()
    act(() => { closeBtn.click() })
    expect(container.querySelector('[data-testid="ssis-monaco-diff-field"]')).toBeNull()
    expect(inspectBtn.getAttribute('aria-pressed')).toBe('false')
  })

  it('renders Structured Property Diff Table above Monaco Diff simultaneously for tasks with both scalar options and SQL/GoogleSQL changes, including code tabs', () => {
    const sampleDiff: SsisSemanticDiffResultDto = {
      fileKind: 'dtsx',
      fileStatus: 'modified',
      hintsLoaded: true,
      wasEncrypted: false,
      locked: false,
      lockedCode: null,
      lockedMessage: null,
      addedCount: 0,
      modifiedCount: 1,
      removedCount: 0,
      relativePath: 'Orders/OrdersEtl.dtsx',
      beforeLabel: 'main',
      afterLabel: 'PR #418 (feature/bigquery-orders)',
      items: [
        {
          id: 'exec:stage',
          category: 'executable',
          name: 'Prepare Staging',
          changeKind: 'modified',
          objectType: 'ExecuteSQL',
          parentId: null,
          canvasNodeId: '{E1}',
          dataFlowTaskId: null,
          summary: '6 properties',
          properties: [
            {
              path: 'SqlTaskData.TimeOut',
              label: 'SqlTaskData.TimeOut',
              changeKind: 'modified',
              beforeValue: '30',
              afterValue: '120',
              language: 'plaintext',
              isSensitive: false,
              isCodeLike: false
            },
            {
              path: 'SqlTaskData.ResultSetType',
              label: 'SqlTaskData.ResultSetType',
              changeKind: 'modified',
              beforeValue: 'None',
              afterValue: 'SingleRow',
              language: 'plaintext',
              isSensitive: false,
              isCodeLike: false
            },
            {
              path: 'SqlTaskData.BypassPrepare',
              label: 'SqlTaskData.BypassPrepare',
              changeKind: 'modified',
              beforeValue: 'False',
              afterValue: 'True',
              language: 'plaintext',
              isSensitive: false,
              isCodeLike: false
            },
            {
              path: 'DelayValidation',
              label: 'DelayValidation',
              changeKind: 'modified',
              beforeValue: 'False',
              afterValue: 'True',
              language: 'plaintext',
              isSensitive: false,
              isCodeLike: false
            },
            {
              path: 'SqlTaskData.SqlStatementSource',
              label: 'SqlTaskData.SqlStatementSource',
              changeKind: 'modified',
              beforeValue: 'SELECT COUNT(*) FROM staging.Orders;',
              afterValue: 'TRUNCATE TABLE staging.Orders;\nSELECT COUNT(*) AS ReadyRows FROM staging.Orders;',
              language: 'sql',
              isSensitive: false,
              isCodeLike: true
            },
            {
              path: 'BigQueryTaskData.CustomQuery',
              label: 'BigQueryTaskData.CustomQuery',
              changeKind: 'modified',
              beforeValue: 'SELECT id FROM `analytics-prod.sales.orders`',
              afterValue: 'SELECT SAFE_CAST(id AS INT64), region FROM `analytics-prod.sales.orders`',
              language: 'googlesql',
              isSensitive: false,
              isCodeLike: true
            }
          ]
        }
      ],
      controlFlowCanvas: null,
      dataFlowCanvases: [],
      codeDocument: null
    }

    const container = mount(createElement(SemanticDiffView, {
      workspace: { ...emptySsisWorkspace(), kind: 'project', name: 'Orders', trusted: true },
      initialContext: { isGitRepo: true, trusted: true, gitAvailable: true, ghAvailable: true, refs: [], remotes: [], changedFiles: [] },
      initialResult: sampleDiff
    }))

    // Both compact Structured Property Diff Table (4 scalar options) AND Monaco Diff (SQL) render simultaneously!
    const tableCard = container.querySelector('[data-testid="ssis-diff-prop-table-card"]') as HTMLElement
    expect(tableCard).toBeTruthy()
    expect(tableCard.className).toContain('is-compact')
    expect(tableCard.querySelectorAll('[data-testid="ssis-diff-prop-row"]')).toHaveLength(4)

    const codeSurface = container.querySelector('[data-testid="ssis-diff-code-surface"]') as HTMLElement
    expect(codeSurface).toBeTruthy()
    const codeTabs = [...codeSurface.querySelectorAll('[role="tab"]')] as HTMLButtonElement[]
    expect(codeTabs).toHaveLength(2)
    expect(codeTabs[0]!.getAttribute('aria-selected')).toBe('true')
    expect(codeTabs[0]!.textContent).toContain('SqlStatementSource')
    expect(codeTabs[1]!.textContent).toContain('CustomQuery')

    const fallback = codeSurface.querySelector('[data-testid="ssis-monaco-diff-fallback"]') as HTMLElement
    expect(fallback.getAttribute('data-language')).toBe('sql')

    // Switch code property tab pill to GoogleSQL
    act(() => { codeTabs[1]!.click() })
    expect(codeTabs[1]!.getAttribute('aria-selected')).toBe('true')
    expect(fallback.getAttribute('data-language')).toBe('googlesql')
    expect(fallback.textContent).toContain('SAFE_CAST')

    // Manually inspect a scalar option row in Monaco Diff, then click back to a code tab
    const timeoutRow = tableCard.querySelector('[data-prop-path="SqlTaskData.TimeOut"]') as HTMLTableRowElement
    const inspectBtn = timeoutRow.querySelector('[data-testid="ssis-diff-inspect-monaco-btn"]') as HTMLButtonElement
    act(() => { inspectBtn.click() })
    expect(codeSurface.textContent).toContain('SqlTaskData.TimeOut')
    expect(fallback.getAttribute('data-language')).toBe('plaintext')

    act(() => { codeTabs[0]!.click() })
    expect(fallback.getAttribute('data-language')).toBe('sql')
    expect(inspectBtn.getAttribute('aria-pressed')).toBe('false')
  })

  it('guards async compare races, partitions state per mode, resets changeFilter on file change, and scopes langOverrides by relativePath (P1-20, P2-01, P2-19)', async () => {
    const fileA = { relativePath: 'PkgA.dtsx', fileName: 'PkgA.dtsx', fileKind: 'dtsx' as const, status: 'modified' as const }
    const fileB = { relativePath: 'PkgB.dtsx', fileName: 'PkgB.dtsx', fileKind: 'dtsx' as const, status: 'modified' as const }

    const makeDiff = (relativePath: string, itemName: string, changeKind: 'added' | 'modified'): SsisSemanticDiffResultDto => ({
      fileKind: 'dtsx',
      fileStatus: 'modified',
      hintsLoaded: false,
      wasEncrypted: false,
      locked: false,
      lockedCode: null,
      lockedMessage: null,
      addedCount: changeKind === 'added' ? 1 : 0,
      modifiedCount: changeKind === 'modified' ? 1 : 0,
      removedCount: 0,
      relativePath,
      beforeLabel: 'HEAD',
      afterLabel: 'Working Tree',
      items: [{
        id: 'exec:shared',
        category: 'executable',
        name: itemName,
        changeKind,
        objectType: 'ExecuteSQL',
        parentId: null,
        canvasNodeId: '{N1}',
        dataFlowTaskId: null,
        summary: '1 property',
        properties: [{
          path: 'SqlTaskData.SqlStatementSource',
          label: 'SqlTaskData.SqlStatementSource',
          changeKind,
          beforeValue: 'SELECT 1',
          afterValue: 'SELECT 2',
          language: 'sql',
          isSensitive: false,
          isCodeLike: true
        }]
      }],
      controlFlowCanvas: null,
      dataFlowCanvases: [],
      codeDocument: null
    })

    let resolveA: ((res: SsisSemanticDiffResultDto) => void) | null = null
    const onCompare = vi.fn(input => {
      if (input.relativePath === 'PkgA.dtsx') {
        return new Promise<SsisSemanticDiffResultDto>(resolve => { resolveA = resolve })
      }
      return Promise.resolve(makeDiff('PkgB.dtsx', 'TaskInB', 'modified'))
    })

    const container = mount(createElement(SemanticDiffView, {
      workspace: { ...emptySsisWorkspace(), kind: 'project', name: 'Orders', trusted: true },
      initialContext: {
        isGitRepo: true,
        trusted: true,
        gitAvailable: true,
        ghAvailable: false,
        currentBranch: 'main',
        refs: [{ name: 'refs/heads/main', shortName: 'main', kind: 'branch', sha: '0123456789abcdef0123456789abcdef01234567' }],
        remotes: [],
        changedFiles: [fileA, fileB]
      },
      onCompare
    }))

    // 1. Async race: click slow PkgA, then fast PkgB; when slow PkgA resolves later, PkgB MUST remain displayed!
    const fileButtons = [...container.querySelectorAll<HTMLButtonElement>('.ssis-diff-file-row')]
    expect(fileButtons).toHaveLength(2)
    act(() => { fileButtons[0]!.click() })
    await act(async () => {
      fileButtons[1]!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('TaskInB')

    await act(async () => {
      resolveA!(makeDiff('PkgA.dtsx', 'StaleTaskInA', 'added'))
      await Promise.resolve()
    })
    expect(container.textContent).toContain('TaskInB')
    expect(container.textContent).not.toContain('StaleTaskInA')

    // 2. Override language on PkgB -> switch to PkgA -> language override MUST NOT leak across relativePath!
    const langSelect = container.querySelector<HTMLSelectElement>('[data-testid="ssis-diff-language-select"]')!
    act(() => { setInputValue(langSelect, 'googlesql') })
    expect(langSelect.value).toBe('googlesql')

    // Set changeFilter to 'added' (hiding TaskInB which is 'modified')
    const addedPill = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === 'Added')!
    act(() => { addedPill.click() })
    expect(container.textContent).toContain('No semantic changes in this view.')

    // Select PkgA now -> resets changeFilter to 'all' AND resets language back to 'sql' (scoped by relativePath)
    act(() => { fileButtons[0]!.click() })
    await act(async () => {
      resolveA!(makeDiff('PkgA.dtsx', 'FreshTaskInA', 'modified'))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('FreshTaskInA')
    const langSelectAfter = container.querySelector<HTMLSelectElement>('[data-testid="ssis-diff-language-select"]')!
    expect(langSelectAfter.value).toBe('sql')

    // 3. Mode switch partitions state: switching to Branch vs Branch clears Working Tree diff; switching back restores it
    const branchTab = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent?.includes('Branch vs Branch'))!
    act(() => { branchTab.click() })
    expect(container.textContent).not.toContain('FreshTaskInA')
    expect(container.textContent).toContain('No SSIS file selected')

    const wtTab = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent?.includes('Working Tree'))!
    act(() => { wtTab.click() })
    expect(container.textContent).toContain('FreshTaskInA')
  })

  it('keeps a running comparison while the arrow keys look through the modes, and never says no file is selected when one is', async () => {
    const file = { relativePath: 'Orders.dtsx', fileName: 'Orders.dtsx', status: 'modified' as const, fileKind: 'dtsx' as const }
    let resolve: ((value: SsisSemanticDiffResultDto) => void) | null = null
    const onCompare = vi.fn()
      .mockImplementationOnce(() => new Promise<SsisSemanticDiffResultDto>(done => { resolve = done }))
      .mockImplementationOnce(() => Promise.reject(new Error('Git could not read the file.')))
      .mockImplementation(() => new Promise<SsisSemanticDiffResultDto>(() => {}))
    const props = (id: string) => ({
      workspace: { ...emptySsisWorkspace(), kind: 'project' as const, name: id, trusted: true },
      initialContext: { isGitRepo: true, trusted: true, gitAvailable: true, ghAvailable: false, currentBranch: 'main', refs: [], remotes: [], changedFiles: [file] },
      onCompare
    })
    const row = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('.ssis-diff-file-row')!
    const mode = (host: HTMLElement, name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(option => option.textContent?.includes(name))!
    const main = (host: HTMLElement) => host.querySelector('.ssis-diff-main')!.textContent
    const again = 'No comparison to showChoose Orders.dtsx again to compare it, or choose another changed file.'

    const running = mount(createElement(SemanticDiffView, props('Running')))
    expect(main(running)).toContain('No SSIS file selected')
    act(() => { row(running).click() })
    act(() => { mode(running, 'Working Tree').focus() })
    for (const [key, name] of [['ArrowRight', 'Branch vs Branch'], ['ArrowLeft', 'Working Tree']] as const) {
      act(() => { document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
      expect([document.activeElement === mode(running, name), mode(running, 'Working Tree').getAttribute('aria-checked')]).toEqual([true, 'true'])
    }
    await act(async () => {
      resolve!({ fileKind: 'dtsx', fileStatus: 'modified', hintsLoaded: false, wasEncrypted: false, locked: false, lockedCode: null, lockedMessage: null, addedCount: 0, modifiedCount: 0, removedCount: 0, relativePath: 'Orders.dtsx', beforeLabel: 'HEAD', afterLabel: 'Working Tree', controlFlowCanvas: null, dataFlowCanvases: [], codeDocument: null, items: [] })
      await Promise.resolve()
    })
    expect(running.querySelector('.ssis-diff-summary-bar')?.textContent).toContain('Orders.dtsx')

    // A comparison that failed, then one given up by changing mode: the file stays selected without a result.
    const failed = mount(createElement(SemanticDiffView, props('Failed')))
    await act(async () => { row(failed).click(); await Promise.resolve() })
    expect(failed.querySelector('.ssis-diff-error')?.textContent).toContain('Git could not read the file.')
    expect([row(failed).getAttribute('aria-selected'), main(failed)]).toEqual(['true', again])
    act(() => { row(failed).click() })
    act(() => { mode(failed, 'Local File').click() })
    // Local File has no list to choose a changed file from.
    expect(main(failed)).toBe('No comparison to showPick a baseline and a target, then choose Compare Offline.')
    act(() => { mode(failed, 'Working Tree').click() })
    expect([row(failed).getAttribute('aria-selected'), main(failed)]).toEqual(['true', again])
  })

  it('selects a filtered-out canvas node without snapping back to filteredItems[0] (P2-01)', async () => {
    const diffWithCanvas: SsisSemanticDiffResultDto = {
      fileKind: 'dtsx',
      fileStatus: 'modified',
      hintsLoaded: false,
      wasEncrypted: false,
      locked: false,
      lockedCode: null,
      lockedMessage: null,
      addedCount: 1,
      modifiedCount: 1,
      removedCount: 0,
      relativePath: 'CanvasPkg.dtsx',
      beforeLabel: 'HEAD',
      afterLabel: 'Working Tree',
      items: [
        {
          id: 'exec:added',
          category: 'executable',
          name: 'Added Task',
          changeKind: 'added',
          objectType: 'ExecuteSQL',
          parentId: null,
          canvasNodeId: '{A1}',
          dataFlowTaskId: null,
          summary: 'added',
          properties: []
        },
        {
          id: 'exec:mod',
          category: 'executable',
          name: 'Modified Task',
          changeKind: 'modified',
          objectType: 'ExecuteSQL',
          parentId: null,
          canvasNodeId: '{M1}',
          dataFlowTaskId: null,
          summary: 'modified',
          properties: []
        }
      ],
      controlFlowCanvas: {
        nodes: [
          { id: '{A1}', name: 'Added Task', kind: 'ExecuteSQL', creationName: 'SQL', isContainer: false, parentId: null, disabled: false, diffStatus: 'added' },
          { id: '{M1}', name: 'Modified Task', kind: 'ExecuteSQL', creationName: 'SQL', isContainer: false, parentId: null, disabled: false, diffStatus: 'modified' }
        ],
        edges: [],
        overlays: { '{A1}': 'added', '{M1}': 'modified' }
      },
      dataFlowCanvases: [],
      codeDocument: null
    }

    const container = mount(createElement(SemanticDiffView, {
      workspace: { ...emptySsisWorkspace(), kind: 'project', name: 'Orders', trusted: true },
      initialContext: { isGitRepo: true, trusted: true, gitAvailable: true, ghAvailable: false, refs: [], remotes: [], changedFiles: [] },
      initialResult: diffWithCanvas
    }))

    // Wait for dynamic import of SsisCanvasEngine to settle into WebGL fallback in happy-dom
    const fallback = await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve() })
      const el = container.querySelector('[data-testid="ssis-diff-canvas-fallback"]')
      expect(el).not.toBeNull()
      return el!
    }, { timeout: 10_000, interval: 25 })

    // Filter to 'added' only -> 'Modified Task' is filtered out
    const addedPill = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === 'Added')!
    act(() => { addedPill.click() })
    expect(container.querySelector('.ssis-diff-detail-hdr strong')?.textContent).toBe('Added Task')

    // Click 'Modified Task' on the canvas -> detail header MUST switch to 'Modified Task' without snapping back to 'Added Task'
    const modCanvasBtn = [...fallback.querySelectorAll<HTMLButtonElement>('.ssis-diff-fallback-node')].find(b => b.textContent?.includes('Modified Task'))!
    expect(modCanvasBtn).toBeTruthy()
    act(() => { modCanvasBtn.click() })
    expect(container.querySelector('.ssis-diff-detail-hdr strong')?.textContent).toBe('Modified Task')
  })

  it('uses unique useId() datalist IDs in SemanticDiffView and preserves wordWrap & renderSideBySide on options sync in MonacoDiffField (P2-19)', () => {
    // 1. Two SemanticDiffView instances in branchToBranch mode have distinct datalist IDs
    const dual = mount(createElement('div', null,
      createElement(SemanticDiffView, {
        workspace: { ...emptySsisWorkspace(), kind: 'project', name: 'A', trusted: true },
        initialTarget: { initialMode: 'branchToBranch' },
        initialContext: { isGitRepo: true, trusted: true, gitAvailable: true, ghAvailable: false, refs: [], remotes: [], changedFiles: [] }
      }),
      createElement(SemanticDiffView, {
        workspace: { ...emptySsisWorkspace(), kind: 'project', name: 'B', trusted: true },
        initialTarget: { initialMode: 'branchToBranch' },
        initialContext: { isGitRepo: true, trusted: true, gitAvailable: true, ghAvailable: false, refs: [], remotes: [], changedFiles: [] }
      })
    ))
    const lists = [...dual.querySelectorAll('datalist')]
    expect(lists).toHaveLength(2)
    expect(lists[0]!.id).not.toBe(lists[1]!.id)

    // 2. MonacoDiffField preserves wordWrap='on' and current renderSideBySide when editorOptionsService notifies
    const listeners: (() => void)[] = []
    const updateOptionsSpy = vi.fn()
    const teardownOrder: string[] = []
    const viewModel = { dispose: () => { teardownOrder.push('view.dispose') } }
    const setModel = vi.fn((model: unknown) => {
      if (model === null) teardownOrder.push('detach')
    })
    const layout = vi.fn()
    const fakeMonaco = {
      Uri: { parse: (s: string) => ({ toString: () => s }) },
      editor: {
        createModel: (v: string) => ({
          getValue: () => v,
          setValue: () => {},
          isDisposed: () => false,
          dispose: () => { teardownOrder.push(v) }
        }),
        setModelLanguage: vi.fn(),
        createDiffEditor: vi.fn((_host: unknown, _options: unknown) => ({
          createViewModel: () => viewModel,
          getModifiedEditor: () => modifiedPane().editor,
          getOriginalEditor: () => ({ updateOptions: () => {} }),
          setModel,
          updateOptions: updateOptionsSpy,
          layout,
          dispose: () => { teardownOrder.push('editor.dispose') }
        }))
      }
    }
    const fakeWorkbench = {
      monaco: fakeMonaco,
      editorOptions: {
        monacoOptions: () => ({ fontSize: 15, wordWrap: 'off' }),
        subscribe: (cb: () => void) => {
          listeners.push(cb)
          return () => {}
        }
      }
    }
    const field = (visible: boolean) => createElement(WorkbenchProvider, {
      workbench: fakeWorkbench as never,
      children: createElement(MonacoDiffField, {
        title: 'Query',
        original: 'SELECT 1',
        modified: 'SELECT 2',
        detectedLanguage: 'sql',
        visible
      })
    })
    const fieldHost = mount(field(false))

    // Back from another tab the editor takes its host's size; a layout without a size, or while hidden, would leave it
    // a few pixels tall.
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => { run(); return 1 })
    const monacoHost = fieldHost.querySelector<HTMLElement>('.ssis-diff-monaco-host')!
    act(() => { activeRoots.at(-1)!.render(field(true)) })
    expect(layout).not.toHaveBeenCalled()
    Object.defineProperties(monacoHost, { clientWidth: { value: 640 }, clientHeight: { value: 352 } })
    act(() => { activeRoots.at(-1)!.render(field(false)) })
    act(() => { activeRoots.at(-1)!.render(field(true)) })
    expect(layout.mock.calls).toEqual([[{ width: 640, height: 352 }]])
    vi.unstubAllGlobals()

    // Toggle to Inline (renderSideBySide = false)
    const toggleBtn = fieldHost.querySelector<HTMLButtonElement>('.ssis-diff-mode-toggle')!
    act(() => { toggleBtn.click() })
    expect(updateOptionsSpy).toHaveBeenLastCalledWith({ renderSideBySide: false })

    // Trigger editorOptionsService update with wordWrap: 'off' -> MonacoDiffField must preserve wordWrap: 'on' and renderSideBySide: false!
    act(() => { listeners.forEach(fn => fn()) })
    expect(updateOptionsSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      fontSize: 15,
      wordWrap: 'on',
      renderSideBySide: false
    }))
    expect(setModel).toHaveBeenCalledTimes(1)
    expect(setModel.mock.calls[0]![0]).toBe(viewModel)
    expect(teardownOrder).toEqual([])

    act(() => { activeRoots.pop()!.unmount() })
    expect(teardownOrder).toEqual(['detach', 'editor.dispose', 'view.dispose', 'SELECT 1', 'SELECT 2'])

    // Until a layout is chosen the room decides, and the switch names it; a chosen one stays at any width.
    let width = 231, resized: (() => void) | undefined
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    vi.stubGlobal('ResizeObserver', class { constructor(run: () => void) { const before = resized; resized = () => { before?.(); run() } } observe() {} disconnect() {} })
    const narrow = mount(field(true))
    const layoutSwitch = narrow.querySelector<HTMLButtonElement>('.ssis-diff-mode-toggle')!
    const resizeTo = (next: number) => { width = next; act(() => { resized!() }) }
    expect(fakeMonaco.editor.createDiffEditor).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ renderSideBySide: false }))
    expect(layoutSwitch.textContent).toBe('Inline')
    // The switch keeps its width in both layouts, so the language beside it does not move.
    expect([...layoutSwitch.querySelectorAll<HTMLElement>('[data-reserve]')].map(label => label.dataset.reserve)).toEqual(['Side-by-Side', 'Inline'])
    resizeTo(1200)
    expect(layoutSwitch.textContent).toBe('Side-by-Side')
    resizeTo(231)
    expect(layoutSwitch.textContent).toBe('Inline')
    act(() => { layoutSwitch.click() })
    resizeTo(180)
    expect(layoutSwitch.textContent).toBe('Side-by-Side')
    expect(updateOptionsSpy).toHaveBeenLastCalledWith({ renderSideBySide: true })
    act(() => { activeRoots.pop()!.unmount() })
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
})
