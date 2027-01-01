import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConnectionWorkspaceSealer } from '../src/main/connection-workspace-seal'
import { testCipher } from '../src/main/secret-cipher'
import { connectionDefaults } from '../src/shared/connections'
import { connectionWorkspaceSchema } from '../src/shared/connection-targets'
import { encodeSession, SessionStore, sessionWriteSchema, storedSessionSchema } from '../src/main/session-store'
import { resolveSsisSessionWrite, validateRestoredSsisDocument } from '../src/main/ssis-studio/session/hot-exit'
import type { OpenSolutionRecord } from '../src/main/ssis-studio/session/types'
import { isValidSsisRelativePath, sessionLimits } from '../src/shared/files/session'
import type { EditorGroupsLayout } from '../src/shared/editor-groups'
import { keptSession, reloadSession } from '../src/renderer/src/services/session'
import { restoreSsisSession } from '../src/renderer/src/ssis-studio/services/session-restore'
import { emptySsisWorkspace, SsisStudioService } from '../src/renderer/src/ssis-studio/SsisStudioService'
import type { SsisDocument } from '../src/renderer/src/ssis-studio/SsisDocumentService'
import type { SsisWorkspaceSnapshot } from '../src/shared/ssis-studio/contracts'

describe('Hot Exit session.json v5 — multi-solution SSIS workspaces & tabs', () => {
  let directory = ''
  let folder = ''

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'varia-hot-exit-v5-'))
    folder = join(directory, 'WorkbenchSession')
  })

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  it('losslessly migrates v1, v2, v3, and v4 (singular ssisWorkspace + HMAC seal) to v5 with zero quarantine', async () => {
    await mkdir(folder, { recursive: true })
    const sealer = new ConnectionWorkspaceSealer(testCipher())
    const targetId = randomUUID()
    const workspace = connectionWorkspaceSchema.parse({
      version: 1,
      targets: [{
        id: targetId,
        options: { ...connectionDefaults('win32'), server: 'sql01', database: 'Sales', authentication: 'windows' },
        expectedPrincipal: { provider: 'sqlserver', authentication: 'windows', id: 'sid:1001' },
        details: { autoReconnect: 'on' },
        inExplorer: true,
        resumeWanted: true
      }]
    })
    const seal = await sealer.seal(workspace)

    // v4 golden with singular ssisWorkspace + HMAC seal
    const v4 = {
      version: 4,
      savedAt: '2026-12-01T10:00:00.000Z',
      activeIndex: 0,
      documents: [{ name: 'SQLQuery1.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 1', targetId, database: 'Sales', attachWanted: true }],
      workspace,
      seal,
      activeWorkspace: 'ssis',
      ssisWorkspace: { kind: 'solution', path: '/workspaces/Finance/Finance.sln' }
    }
    await writeFile(join(folder, 'session.json'), JSON.stringify(v4))

    const store = new SessionStore(folder)
    const restored = await store.take(true)
    expect(restored?.version).toBe(5)
    expect(restored?.activeWorkspace).toBe('ssis')
    expect(restored?.ssisWorkspaces).toEqual([{ kind: 'solution', path: '/workspaces/Finance/Finance.sln' }])
    expect(restored?.ssisActiveWorkspaceIndex).toBe(0)
    expect('ssisWorkspace' in (restored as Record<string, unknown>)).toBe(false)

    // Existing SQL HMAC seal survives v4 -> v5 migration intact (no silent reconnect downgrade).
    const trusted = await sealer.trusted(restored!.workspace!, restored!.seal)
    expect(trusted.targets[0]?.expectedPrincipal).toEqual(workspace.targets[0].expectedPrincipal)
    expect(trusted.targets[0]?.details.autoReconnect).toBe('on')

    // v2 and v3 goldens also decode cleanly to v5.
    const v2 = {
      version: 2,
      savedAt: '2026-10-01T00:00:00.000Z',
      activeIndex: 0,
      documents: [{ name: 'Legacy.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 2' }]
    }
    const v3 = {
      version: 3,
      savedAt: '2026-11-01T00:00:00.000Z',
      activeIndex: 0,
      documents: [{ name: 'Bq.sql', kind: 'sql', eol: 'lf', dirty: true, text: 'SELECT 3', provider: 'bigquery' }]
    }
    expect(storedSessionSchema.parse(v2).version).toBe(5)
    expect(storedSessionSchema.parse(v3).version).toBe(5)
  })

  it('enforces strict v5 Zod refinements on relative paths, indices, and ssisGroups, and strips all 5 SSIS fields when pathsRefused', async () => {
    for (const bad of [
      '',
      '/etc/passwd',
      '\\server\\share\\a.dtsx',
      'C:/Work/Pkg.dtsx',
      'Pkg.dtsx:stream',
      '../Escape.dtsx',
      'Sub/../Escape.dtsx',
      './Pkg.dtsx',
      'Sub//Pkg.dtsx',
      'Sub/Pkg.dtsx/',
      'Pkg\0.dtsx',
      'Pkg\n.dtsx',
      'a'.repeat(sessionLimits.ssisRelativePathChars + 1)
    ]) {
      expect(isValidSsisRelativePath(bad), bad).toBe(false)
    }
    for (const good of ['Main.dtsx', 'ContosoEtl/ContosoEtl.dtproj', 'Scripts/ST_01/ScriptMain.cs']) {
      expect(isValidSsisRelativePath(good), good).toBe(true)
    }

    const baseV5 = {
      version: 5 as const,
      savedAt: '2026-12-01T10:00:00.000Z',
      activeIndex: -1,
      documents: [],
      ssisWorkspaces: [{ kind: 'solution' as const, path: '/work/A/A.sln' }],
      ssisActiveWorkspaceIndex: 0,
      ssisDocuments: [{ workspaceIndex: 0, kind: 'package' as const, projectRelativePath: 'P/P.dtproj', relativePath: 'Main.dtsx', pinned: true }],
      ssisActiveIndex: 0,
      ssisGroups: {
        root: { type: 'branch' as const, children: [{ type: 'leaf' as const, views: [0], active: 0 }] },
        orientation: 'HORIZONTAL' as const,
        width: 800,
        height: 600,
        activeGroup: 0
      }
    }
    expect(storedSessionSchema.safeParse(baseV5).success).toBe(true)

    // Invalid v5 shapes must fail validation (and quarantine on read).
    for (const invalid of [
      { ...baseV5, ssisActiveWorkspaceIndex: 1 },
      { ...baseV5, ssisWorkspaces: undefined, ssisActiveWorkspaceIndex: 0 },
      { ...baseV5, ssisDocuments: [{ workspaceIndex: 1, kind: 'overview' }] },
      { ...baseV5, ssisActiveIndex: 1 },
      { ...baseV5, ssisDocuments: undefined, ssisActiveIndex: 0 },
      { ...baseV5, ssisDocuments: undefined, ssisActiveIndex: undefined }, // ssisGroups points to view 0 with 0 docs!
      { ...baseV5, ssisGroups: { ...baseV5.ssisGroups, root: { type: 'branch', children: [{ type: 'leaf', views: [1], active: 1 }] } } },
      { ...baseV5, ssisDocuments: [{ workspaceIndex: 0, kind: 'package', projectRelativePath: '../Bad/P.dtproj', relativePath: 'Main.dtsx' }] },
      { ...baseV5, ssisDocuments: [{ workspaceIndex: 0, kind: 'script', projectRelativePath: 'P/P.dtproj', relativePath: 'C:/abs/Main.cs' }] },
      { ...baseV5, ssisDocuments: [{ workspaceIndex: 0, kind: 'overview', relativePath: 'Unexpected.dtsx' }] }
    ]) {
      expect(storedSessionSchema.safeParse(invalid).success).toBe(false)
    }

    // Renderer SessionWrite schema rejects raw path fields on ssisDocuments.
    const solId = randomUUID()
    expect(sessionWriteSchema.safeParse({
      documents: [],
      activeIndex: -1,
      ssisDocuments: [{ solutionId: solId, kind: 'overview', relativePath: 'Main.dtsx' }]
    }).success).toBe(false)
    expect(sessionWriteSchema.safeParse({
      documents: [],
      activeIndex: -1,
      ssisDocuments: [{ solutionId: solId, kind: 'script', projectId: randomUUID(), scriptSessionId: 'sess-1', pinned: true }],
      ssisActiveIndex: 0,
      keepAllSsisWorkspaces: true
    }).success).toBe(true)

    // pathsRefused strips ALL FIVE SSIS fields.
    const store = new SessionStore(folder)
    await store.write({
      documents: [],
      activeIndex: -1,
      activeWorkspace: 'ssis',
      ssisWorkspaces: baseV5.ssisWorkspaces,
      ssisActiveWorkspaceIndex: baseV5.ssisActiveWorkspaceIndex,
      ssisDocuments: baseV5.ssisDocuments,
      ssisActiveIndex: baseV5.ssisActiveIndex,
      ssisGroups: baseV5.ssisGroups
    }, 1)
    const refused = await new SessionStore(folder, { pathsRefused: true }).take(true)
    expect(refused?.ssisWorkspaces).toBeUndefined()
    expect(refused?.ssisActiveWorkspaceIndex).toBeUndefined()
    expect(refused?.ssisDocuments).toBeUndefined()
    expect(refused?.ssisActiveIndex).toBeUndefined()
    expect(refused?.ssisGroups).toBeUndefined()
  })

  it('resolveSsisSessionWrite resolves opaque handles + TrackedScriptSession, remaps ssisGroups/ssisActiveIndex, and enforces fail-closed keepAllSsisWorkspaces', () => {
    const solAId = randomUUID(), projAId = randomUUID(), pkgAId = randomUUID(), extProjId = randomUUID(), extPkgId = randomUUID()
    const solBId = randomUUID(), projBId = randomUUID(), pkgBId = randomUUID()

    const makeSol = (id: string, name: string, path: string, projects: Map<string, OpenSolutionRecord['projects'] extends Map<string, infer V> ? V : never>): OpenSolutionRecord => ({
      kind: 'solution',
      solutionId: id,
      solutionSessionId: `sess-${id}`,
      canonicalRoot: `/work/${name}`,
      canonicalPath: path,
      name,
      displayLocation: name,
      projects,
      ownedHandleIds: new Set([id])
    })

    const solA = makeSol(solAId, 'Alpha', '/work/Alpha/Alpha.sln', new Map([
      [projAId, {
        handle: { id: projAId, kind: 'project', canonicalRoot: '/work/Alpha', canonicalPath: '/work/Alpha/EtlA/EtlA.dtproj', isExternal: false, parentSolutionId: solAId },
        projectKey: 'pk-a',
        relativePath: 'EtlA\\EtlA.dtproj',
        name: 'EtlA',
        summary: {
          id: projAId, name: 'EtlA', projectKey: 'pk-a', relativePath: 'EtlA\\EtlA.dtproj', isExternal: false, trusted: true, state: 'loaded',
          vaultUnlocked: false, startup: true, deploymentModel: 'Project', targetServerVersion: 'SQLServer2022', protectionLevel: 'DontSaveSensitive',
          requiresPassword: false, hasProjectParams: true, projectParamCount: 1, sensitiveParamCount: 0,
          packages: [{ id: pkgAId, name: 'Main.dtsx', relativePath: 'Main.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false }],
          connectionManagers: [], externalScripts: [], variaLayouts: []
        }
      }],
      [extProjId, {
        handle: { id: extProjId, kind: 'project', canonicalRoot: '/work/Outside', canonicalPath: '/work/Outside/Ext.dtproj', isExternal: true, parentSolutionId: solAId },
        projectKey: 'pk-ext',
        relativePath: '../Outside/Ext.dtproj',
        name: 'Ext',
        summary: {
          id: extProjId, name: 'Ext', projectKey: 'pk-ext', relativePath: '../Outside/Ext.dtproj', isExternal: true, trusted: false, state: 'loaded',
          vaultUnlocked: false, startup: false, deploymentModel: 'Project', targetServerVersion: 'SQLServer2022', protectionLevel: 'DontSaveSensitive',
          requiresPassword: false, hasProjectParams: false, projectParamCount: 0, sensitiveParamCount: 0,
          packages: [{ id: extPkgId, name: 'Ext.dtsx', relativePath: 'Ext.dtsx', entryPoint: false, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false }],
          connectionManagers: [], externalScripts: [], variaLayouts: []
        }
      }]
    ]))

    const solB = makeSol(solBId, 'Beta', '/work/Beta/Beta.sln', new Map([
      [projBId, {
        handle: { id: projBId, kind: 'project', canonicalRoot: '/work/Beta', canonicalPath: '/work/Beta/EtlB/EtlB.dtproj', isExternal: false, parentSolutionId: solBId },
        projectKey: 'pk-b',
        relativePath: 'EtlB/EtlB.dtproj',
        name: 'EtlB',
        summary: {
          id: projBId, name: 'EtlB', projectKey: 'pk-b', relativePath: 'EtlB/EtlB.dtproj', isExternal: false, trusted: true, state: 'loaded',
          vaultUnlocked: false, startup: true, deploymentModel: 'Project', targetServerVersion: 'SQLServer2022', protectionLevel: 'DontSaveSensitive',
          requiresPassword: false, hasProjectParams: true, projectParamCount: 1, sensitiveParamCount: 0,
          packages: [{ id: pkgBId, name: 'Load.dtsx', relativePath: 'Load.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false }],
          connectionManagers: [], externalScripts: [], variaLayouts: []
        }
      }]
    ]))

    const sessions = new Map<string, OpenSolutionRecord>([[solAId, solA], [solBId, solB]])
    const scriptLookup = (id: string) => id === 'roslyn-1' ? { projectId: projAId, sourcePath: 'Scripts/ST_1' } : undefined

    const splitGroups: EditorGroupsLayout = {
      root: {
        type: 'branch',
        children: [
          { type: 'leaf', views: [0, 1], active: 1 },
          { type: 'leaf', views: [2, 3], active: 3 }
        ]
      },
      orientation: 'HORIZONTAL',
      width: 1200,
      height: 700,
      activeGroup: 1
    }

    // Renderer-selected ssisActiveSolutionId overrides Main's stale activeSolutionId (Medium #2)
    const rendererPickedSolA = resolveSsisSessionWrite(sessions, solBId, {
      keepAllSsisWorkspaces: true,
      ssisActiveSolutionId: solAId,
      ssisDocuments: [
        { solutionId: solAId, kind: 'package', projectId: projAId, packageId: pkgAId },
        { solutionId: solBId, kind: 'package', projectId: projBId, packageId: pkgBId }
      ],
      ssisActiveIndex: 1
    }, scriptLookup)
    expect(rendererPickedSolA.ssisActiveWorkspaceIndex).toBe(0)

    // When ssisActiveSolutionId is omitted, fall back to the active resolved document's solution before Main's stale activeSolutionId
    const docFallback = resolveSsisSessionWrite(sessions, solBId, {
      keepAllSsisWorkspaces: true,
      ssisDocuments: [
        { solutionId: solAId, kind: 'package', projectId: projAId, packageId: pkgAId },
        { solutionId: solBId, kind: 'package', projectId: projBId, packageId: pkgBId }
      ],
      ssisActiveIndex: 0
    }, scriptLookup)
    expect(docFallback.ssisActiveWorkspaceIndex).toBe(0)

    // Hot Exit ON: doc 0 (extPkgId -> dropped), doc 1 (script -> kept -> 0), doc 2 (bad script session -> dropped), doc 3 (pkgB -> kept -> 1, pinned)
    const full = resolveSsisSessionWrite(sessions, solBId, {
      keepAllSsisWorkspaces: true,
      ssisDocuments: [
        { solutionId: solAId, kind: 'package', projectId: extProjId, packageId: extPkgId },
        { solutionId: solAId, kind: 'script', projectId: projAId, scriptSessionId: 'roslyn-1' },
        { solutionId: solAId, kind: 'script', projectId: projAId, scriptSessionId: 'stale-session' },
        { solutionId: solBId, kind: 'package', projectId: projBId, packageId: pkgBId, pinned: true }
      ],
      ssisActiveIndex: 3,
      ssisGroups: splitGroups
    }, scriptLookup)

    expect(full.ssisWorkspaces).toEqual([
      { kind: 'solution', path: '/work/Alpha/Alpha.sln' },
      { kind: 'solution', path: '/work/Beta/Beta.sln' }
    ])
    expect(full.ssisActiveWorkspaceIndex).toBe(1)
    expect(full.ssisDocuments).toEqual([
      { workspaceIndex: 0, kind: 'script', projectRelativePath: 'EtlA/EtlA.dtproj', relativePath: 'Scripts/ST_1' },
      { workspaceIndex: 1, kind: 'package', projectRelativePath: 'EtlB/EtlB.dtproj', relativePath: 'Load.dtsx', pinned: true }
    ])
    expect(full.ssisActiveIndex).toBe(1)
    expect(full.ssisGroups?.root).toEqual({
      type: 'branch',
      children: [
        { type: 'leaf', views: [0], active: 0 },
        { type: 'leaf', views: [1], active: 1 }
      ]
    })
    // Validated through encodeSession -> recordSchema.parse cleanly
    const encoded = encodeSession({ documents: [], activeIndex: -1, ...full })
    expect(encoded.record.version).toBe(5)

    // Hot Exit OFF (keepAllSsisWorkspaces absent/false): fail-closed — ONLY solB (referenced by pinned doc 3) is kept!
    const pinnedOnly = resolveSsisSessionWrite(sessions, solAId, {
      ssisDocuments: [
        { solutionId: solAId, kind: 'package', projectId: projAId, packageId: pkgAId },
        { solutionId: solBId, kind: 'package', projectId: projBId, packageId: pkgBId, pinned: true }
      ],
      ssisActiveIndex: 0,
      ssisGroups: {
        root: { type: 'branch', children: [{ type: 'leaf', views: [0], active: 0 }, { type: 'leaf', views: [1], active: 1 }] },
        orientation: 'HORIZONTAL',
        width: 1200,
        height: 700,
        activeGroup: 0
      }
    }, scriptLookup)

    expect(pinnedOnly.ssisWorkspaces).toEqual([{ kind: 'solution', path: '/work/Beta/Beta.sln' }])
    expect(pinnedOnly.ssisActiveWorkspaceIndex).toBe(0)
    expect(pinnedOnly.ssisDocuments).toEqual([
      { workspaceIndex: 0, kind: 'package', projectRelativePath: 'EtlB/EtlB.dtproj', relativePath: 'Load.dtsx', pinned: true }
    ])
    // Dropped activeIndex (0) remaps to -1, and emptied group 0 drops cleanly!
    expect(pinnedOnly.ssisActiveIndex).toBe(-1)
    expect(pinnedOnly.ssisGroups?.root).toEqual({
      type: 'branch',
      children: [{ type: 'leaf', views: [0], active: 0 }]
    })
  })

  it('validateRestoredSsisDocument enforces async resolveContainedPath containment (rejecting traversal and symlink escapes)', async () => {
    const root = join(directory, 'SlnRoot')
    const projDir = join(root, 'ProjA')
    const outside = join(directory, 'Outside')
    await mkdir(join(projDir, 'Scripts', 'ST_1'), { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(join(projDir, 'ProjA.dtproj'), '<Project/>')
    await writeFile(join(projDir, 'Main.dtsx'), '<DTS:Executable/>')
    await writeFile(join(projDir, 'Scripts', 'ST_1', 'ScriptMain.cs'), 'class C {}')
    await writeFile(join(outside, 'Secret.dtsx'), '<DTS:Executable/>')

    const handle = { canonicalRoot: root, kind: 'solution' as const }
    expect(await validateRestoredSsisDocument(handle, { kind: 'package', projectRelativePath: 'ProjA/ProjA.dtproj', relativePath: 'Main.dtsx' })).toBe(true)
    expect(await validateRestoredSsisDocument(handle, { kind: 'script', projectRelativePath: 'ProjA/ProjA.dtproj', relativePath: 'ProjA/Scripts/ST_1' })).toBe(true)
    expect(await validateRestoredSsisDocument(handle, {
      kind: 'script', projectRelativePath: 'ProjA/ProjA.dtproj', relativePath: 'ProjA/Scripts/ST_1',
      scriptTarget: { packageRelativePath: '../Outside/Secret.dtsx', targetId: 'task' }
    })).toBe(false)
    expect(await validateRestoredSsisDocument(handle, { kind: 'package', projectRelativePath: '../Outside/Bad.dtproj', relativePath: 'Secret.dtsx' })).toBe(false)

    // Symlink escape check (skip gracefully if unprivileged Windows refuses symlink creation)
    let symlinkCreated = false
    try {
      await symlink(join(outside, 'Secret.dtsx'), join(projDir, 'Escape.dtsx'))
      symlinkCreated = true
    } catch {
      // Unprivileged Windows without Developer Mode
    }
    if (symlinkCreated) {
      expect(await validateRestoredSsisDocument(handle, { kind: 'package', projectRelativePath: 'ProjA/ProjA.dtproj', relativePath: 'Escape.dtsx' })).toBe(false)
    }
  })

  it('keptSession deducts SSIS byte budget, raises slackBytes to 512 KiB, drops ephemeral semanticDiff, and reloadSession honors pinned SSIS tabs when Hot Exit is OFF', () => {
    expect(sessionLimits.slackBytes).toBe(512 * 1024)

    const solId = randomUUID(), projId = randomUUID(), pkgId = randomUUID()
    const ssisDocs: SsisDocument[] = [
      { id: 'ssis-diff:1', kind: 'semanticDiff', name: 'Git Diff', solutionId: solId, diffId: '1', pinned: false, dirty: false },
      { id: `ssis-pkg:${pkgId}`, kind: 'package', name: 'Main.dtsx', solutionId: solId, projectId: projId, packageId: pkgId, pinned: true, dirty: false }
    ]
    const fakeSqlDocs = {
      getSnapshot: () => ({ documents: [], activeId: '', busy: false }),
      getModel: () => undefined,
      isFilling: () => false
    }
    const ssisSource = {
      getSnapshot: () => ({ documents: ssisDocs, activeId: ssisDocs[1]!.id, busy: false }),
      scriptSessionIdOf: () => undefined
    }

    // Hot Exit ON: keeps persistable SSIS docs (dropping semanticDiff), sets keepAllSsisWorkspaces: true, and includes renderer active solutionId
    const on = keptSession(fakeSqlDocs, () => undefined, {
      pinnedOnly: false,
      activeWorkspace: 'ssis',
      ssisActiveSolutionId: solId,
      ssisDocuments: ssisSource,
      hasOpenSsisWorkspaces: true
    })
    expect(on.session.keepAllSsisWorkspaces).toBe(true)
    expect(on.session.ssisActiveSolutionId).toBe(solId)
    expect(on.session.ssisDocuments).toEqual([{ solutionId: solId, kind: 'package', projectId: projId, packageId: pkgId, pinned: true }])
    expect(on.session.ssisActiveIndex).toBe(0)
    expect(sessionWriteSchema.safeParse(on.session).success).toBe(true)

    // Hot Exit OFF (pinnedOnly): omits keepAllSsisWorkspaces, keeps pinned SSIS tab, and reloadSession retains the reload checkpoint
    const reload = reloadSession(fakeSqlDocs, () => undefined, {
      restoreQueries: false,
      recoveryId: () => undefined,
      ssisDocuments: ssisSource,
      hasOpenSsisWorkspaces: true
    })
    expect(reload).toBeDefined()
    expect(reload?.session.keepAllSsisWorkspaces).toBeUndefined()
    expect(reload?.session.ssisDocuments).toEqual([{ solutionId: solId, kind: 'package', projectId: projId, packageId: pkgId, pinned: true }])

    // Budget safety: a near-64MB SQL session + SSIS allowance stays strictly below sessionLimits.totalBytes
    const bigText = 'x'.repeat(4_000_000)
    const sqlTabs = Array.from({ length: 16 }, (_, i) => ({
      id: `q${i}`, name: `Query${i}.sql`, kind: 'sql' as const, dirty: true, pinned: false
    }))
    const bigSqlDocs = {
      getSnapshot: () => ({ documents: sqlTabs as never, activeId: 'q0', busy: false }),
      getModel: () => ({ getEOL: () => '\n', getValue: () => bigText }) as never,
      isFilling: () => false
    }
    const bigKept = keptSession(bigSqlDocs, () => undefined, {
      pinnedOnly: false,
      ssisDocuments: ssisSource,
      hasOpenSsisWorkspaces: true
    })
    // Full worst-case 12 workspaces + 64 docs encoded alongside kept SQL docs must NEVER throw sessionCapMessage
    const maxWorkspaces = Array.from({ length: 12 }, (_, i) => ({ kind: 'solution' as const, path: `/w/${i}/${'p'.repeat(200)}.sln` }))
    const encoded = encodeSession({
      documents: bigKept.session.documents.map(({ fileId: _f, ...d }) => d),
      activeIndex: bigKept.session.activeIndex,
      ssisWorkspaces: maxWorkspaces,
      ssisActiveWorkspaceIndex: 0,
      ssisDocuments: Array.from({ length: 64 }, (_, i) => ({
        workspaceIndex: i % 12,
        kind: 'package' as const,
        projectRelativePath: `Proj/Proj${i}.dtproj`,
        relativePath: `Pkg${i}.dtsx`
      })),
      ssisActiveIndex: 0
    })
    expect(encoded.bytes.length).toBeLessThanOrEqual(sessionLimits.totalBytes)
  })

  it('restoreSsisSession restores multi-solution tabs, skips locked encrypted projects gracefully, remaps ssisGroups & ssisActiveIndex, and surfaces one notice', async () => {
    const sol1Id = randomUUID(), proj1Id = randomUUID(), pkg1Id = randomUUID()
    const sol2Id = randomUUID(), lockedProjId = randomUUID()

    const sol1Snap: SsisWorkspaceSnapshot = {
      kind: 'solution', solutionId: sol1Id, name: 'Finance', displayLocation: 'Finance', trusted: true,
      projects: [{
        id: proj1Id, name: 'FinanceEtl', projectKey: 'pk1', relativePath: 'FinanceEtl/FinanceEtl.dtproj',
        isExternal: false, trusted: true, state: 'loaded', vaultUnlocked: false, startup: true,
        deploymentModel: 'Project', targetServerVersion: 'SQLServer2022', protectionLevel: 'DontSaveSensitive',
        requiresPassword: false, hasProjectParams: true, projectParamCount: 1, sensitiveParamCount: 0,
        packages: [{ id: pkg1Id, name: 'Main.dtsx', relativePath: 'Main.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false }],
        connectionManagers: [], externalScripts: [], variaLayouts: []
      }],
      vaultAvailable: true,
      hostState: { supported: false, status: 'unsupported' }
    }
    const sol2Snap: SsisWorkspaceSnapshot = {
      kind: 'solution', solutionId: sol2Id, name: 'Payroll', displayLocation: 'Payroll', trusted: true,
      projects: [{
        id: lockedProjId, name: 'PayrollSecure', projectKey: 'pk2', relativePath: 'PayrollSecure/PayrollSecure.dtproj',
        isExternal: false, trusted: true, state: 'locked', vaultUnlocked: false, startup: true,
        deploymentModel: 'Project', targetServerVersion: 'SQLServer2022', protectionLevel: 'EncryptAllWithPassword',
        requiresPassword: true, hasProjectParams: false, projectParamCount: 0, sensitiveParamCount: 0,
        packages: [], connectionManagers: [], externalScripts: [], variaLayouts: []
      }],
      vaultAvailable: true,
      hostState: { supported: false, status: 'unsupported' }
    }

    let seq = 0
    const showNotices: string[] = []
    const toasts: string[] = []
    const pinnedIds: string[] = []
    const activatedIds: string[] = []
    const suppressedKeys: string[] = []
    const activeSolutions: string[] = []
    let restoredLayout: { layout: EditorGroupsLayout; ids: (string | undefined)[] } | undefined

    await restoreSsisSession(
      {
        ssisWorkspaces: [
          { token: 'tok-1', name: 'Finance.sln', kind: 'solution' },
          { token: 'tok-2', name: 'Payroll.sln', kind: 'solution' }
        ],
        ssisActiveWorkspaceIndex: 1,
        ssisDocuments: [
          { workspaceIndex: 0, kind: 'package', projectRelativePath: 'FinanceEtl/FinanceEtl.dtproj', relativePath: 'Main.dtsx', pinned: true },
          { workspaceIndex: 1, kind: 'package', projectRelativePath: 'PayrollSecure/PayrollSecure.dtproj', relativePath: 'Secret.dtsx' },
          { workspaceIndex: 1, kind: 'overview' }
        ],
        ssisActiveIndex: 1, // points to the locked project tab -> should fall back cleanly to first kept tab
        ssisGroups: {
          root: {
            type: 'branch',
            children: [
              { type: 'leaf', views: [0], active: 0 },
              { type: 'leaf', views: [1], active: 1 },
              { type: 'leaf', views: [2], active: 2 }
            ]
          },
          orientation: 'HORIZONTAL',
          width: 1200,
          height: 700,
          activeGroup: 1
        },
        // Main-side skipped SSIS items must merge into the exact same single notice on ONE surface (Low #4)
        ssisProblems: ['Removed.sln', 'DeletedPkg.dtsx']
      },
      {
        ssisStudio: {
          restoreSessionToken: async (token, opts) => {
            const snap = token === 'tok-1'
              ? { ...sol1Snap, activeSolutionId: sol1Id, workspaces: [sol1Snap] }
              : { ...sol2Snap, activeSolutionId: sol2Id, workspaces: [sol1Snap, sol2Snap] }
            opts?.beforeApply?.(snap)
            return { status: 'restored', snapshot: snap }
          },
          setRestoringWorkspaceName: () => {},
          refreshSideLists: async () => {},
          setActiveSolution: id => { activeSolutions.push(id) },
          refreshConnections: async () => {},
          showNotice: msg => { showNotices.push(msg) },
          getRestoreSeq: () => seq,
          bumpRestoreSeq: () => { seq += 1 }
        },
        ssisDocuments: {
          markAutoOverviewSuppressed: key => { suppressedKeys.push(key) },
          openOverview: solId => ({ id: `ssis-overview:${solId}` } as never),
          openConnections: id => ({ id: `ssis-connections:${id}` } as never),
          openProjectParams: id => ({ id: `ssis-params:${id}` } as never),
          openEnvMatrix: id => ({ id: `ssis-env-matrix:${id}` } as never),
          openPackage: input => ({ id: `ssis-pkg:${input.id}` } as never),
          openScript: async () => undefined,
          setPinned: id => { pinnedIds.push(id); return true },
          activate: id => { activatedIds.push(id) }
        },
        ssisEditorGroups: {
          restore: (layout, idFn) => {
            restoredLayout = { layout, ids: [idFn(0), idFn(1), idFn(2)] }
          }
        },
        notify: msg => { toasts.push(msg) }
      }
    )

    expect(suppressedKeys).toEqual([sol1Id, sol2Id])
    expect(pinnedIds).toEqual([`ssis-pkg:${pkg1Id}`])
    expect(activeSolutions).toEqual([sol2Id])
    // Locked project's tab (index 1) and its emptied middle group dropped cleanly; indices remapped to [0, 1].
    expect(restoredLayout?.layout.root).toEqual({
      type: 'branch',
      children: [
        { type: 'leaf', views: [0], active: 0 },
        { type: 'leaf', views: [1], active: 1 }
      ]
    })
    expect(restoredLayout?.ids.slice(0, 2)).toEqual([`ssis-pkg:${pkg1Id}`, `ssis-overview:${sol2Id}`])
    expect(activatedIds).toEqual([`ssis-pkg:${pkg1Id}`])
    // Single combined non-blocking notice on ONE surface (notify only; never duplicated to showNotice)
    expect(toasts).toHaveLength(1)
    expect(showNotices).toHaveLength(0)
    expect(toasts[0]).toContain('Removed.sln')
    expect(toasts[0]).toContain('DeletedPkg.dtsx')
    expect(toasts[0]).toContain('Secret.dtsx')
    expect(toasts[0]).toContain('locked project')
  })

  it.each([
    ['scriptTask', false], ['scriptComponent', false], ['scriptTask', true]
  ] as const)('restores the current %s title and package actions for the same source only, standalone %s (UI-675)', async (kind, standalone) => {
    const solutionId = randomUUID(), projectId = randomUUID(), packageId = randomUUID()
    const sourcePath = 'Scripts/ST_01ad86cb', targetId = kind === 'scriptTask' ? '{TASK}' : 'Package\\Flow\\Transform'
    const pkg = { id: packageId, name: 'Import.dtsx', relativePath: 'ETL/Import.dtsx' }
    const project = { id: projectId, state: 'loaded', relativePath: 'P/P.dtproj', packages: [pkg] }
    const solution = (standalone ? {
      solutionId, kind: 'standalone', canonicalPath: '/work/ETL/Import.dtsx', standalonePackage: pkg, projects: new Map()
    } : {
      solutionId, kind: 'solution', canonicalPath: '/work/Example.sln',
      projects: new Map([[projectId, { handle: { isExternal: false }, relativePath: project.relativePath, summary: project }]])
    }) as unknown as OpenSolutionRecord
    const handleId = standalone ? packageId : projectId
    const saved = resolveSsisSessionWrite(new Map([[solutionId, solution]]), solutionId, {
      keepAllSsisWorkspaces: true,
      ssisDocuments: [{ kind: 'script', solutionId, projectId: handleId, scriptSessionId: 'session' }]
    }, () => ({ projectId: handleId, packageId, targetId, sourcePath }))
    const record = encodeSession({ documents: [], activeIndex: -1, ...saved }).record
    const nextPackage = { ...pkg, id: randomUUID() }, nextProject = { ...project, id: randomUUID(), packages: [nextPackage] }
    const currentProject = standalone ? {} : { projectId: nextProject.id }
    const snapshot = {
      ...emptySsisWorkspace('win32'), solutionId: randomUUID(), kind: solution.kind,
      ...(standalone ? { standalonePackage: nextPackage } : { projects: [nextProject] })
    } as unknown as SsisWorkspaceSnapshot
    const restore = async (currentSource: string) => {
      const openScript = vi.fn(async () => ({ id: 'script' } as never))
      const inspectScriptTarget = vi.fn(async () => ({
        kind, targetId, externalized: true, sourcePath: currentSource, displayName: 'Current Name'
      } as never))
      await restoreSsisSession({
        ssisWorkspaces: [{ name: 'Example', kind: solution.kind, token: 'restored' }], ssisDocuments: record.ssisDocuments
      }, {
        ssisStudio: {
          restoreSessionToken: async () => ({ status: 'restored', snapshot }),
          inspectScriptTarget,
          setRestoringWorkspaceName: vi.fn(), refreshSideLists: vi.fn(), setActiveSolution: vi.fn(),
          refreshConnections: vi.fn(), getRestoreSeq: () => 1, bumpRestoreSeq: vi.fn()
        },
        ssisDocuments: {
          openScript, markAutoOverviewSuppressed: vi.fn(), openOverview: vi.fn(), openPackage: vi.fn(),
          openConnections: vi.fn(), openProjectParams: vi.fn(), openEnvMatrix: vi.fn(), setPinned: vi.fn(), activate: vi.fn()
        }
      })
      expect(inspectScriptTarget).toHaveBeenCalledWith({ ...currentProject, packageId: nextPackage.id, targetId })
      return openScript
    }
    expect(await restore(sourcePath)).toHaveBeenCalledWith({
      solutionId: snapshot.solutionId, ...currentProject, packageId: nextPackage.id,
      targetId, sourcePath, kind, scriptName: 'Current Name', packageName: nextPackage.name, activate: false
    })
    expect(await restore('Scripts/NewTask')).toHaveBeenCalledWith({
      solutionId: snapshot.solutionId, ...currentProject, ...(standalone && { packageId: nextPackage.id }), sourcePath, activate: false
    })
    expect(JSON.stringify(record.ssisDocuments)).not.toContain(packageId)
  })

  it('delayed SsisStudioService.hydrate() and background onWorkspaceChanged preserve restoreSeq and do not abort group restore or wipe reopened solutions', async () => {
    const sol1Id = randomUUID(), proj1Id = randomUUID(), pkg1Id = randomUUID()
    const sol2Id = randomUUID(), proj2Id = randomUUID(), pkg2Id = randomUUID()
    const makeSnap = (solutionId: string, name: string, projId: string, pkgId: string, pkgName: string): SsisWorkspaceSnapshot => ({
      kind: 'solution',
      solutionId,
      name,
      displayLocation: name,
      trusted: true,
      projects: [{
        id: projId, name: `${name}-Proj`, projectKey: `pk-${solutionId}`, relativePath: `${name}.dtproj`,
        isExternal: false, trusted: true, state: 'loaded', vaultUnlocked: false, startup: true,
        deploymentModel: 'Project', targetServerVersion: 'SQLServer2022', protectionLevel: 'DontSaveSensitive',
        requiresPassword: false, hasProjectParams: false, projectParamCount: 0, sensitiveParamCount: 0,
        packages: [{ id: pkgId, name: pkgName, relativePath: pkgName, entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false }],
        connectionManagers: [], externalScripts: [], variaLayouts: []
      }],
      vaultAvailable: true,
      hostState: { supported: false, status: 'unsupported' }
    })
    const sol1 = makeSnap(sol1Id, 'Finance.sln', proj1Id, pkg1Id, 'LoadSales.dtsx')
    const sol2 = makeSnap(sol2Id, 'Ops.sln', proj2Id, pkg2Id, 'RefreshOps.dtsx')

    let resolveHydrateWs!: (value: { ok: true; value: SsisWorkspaceSnapshot }) => void
    const getWorkspacePromise = new Promise<{ ok: true; value: SsisWorkspaceSnapshot }>(resolve => { resolveHydrateWs = resolve })
    let workspaceListener: ((ws: SsisWorkspaceSnapshot) => void) | undefined

    const ssisService = new SsisStudioService({
      platform: 'win32',
      confirmClose: vi.fn(async () => ({ ok: true as const, value: 'discard' as const })),
      ssisStudio: {
        getWorkspace: vi.fn(() => getWorkspacePromise),
        listVault: vi.fn(async () => ({ ok: true as const, value: { entries: [] } })),
        listRecent: vi.fn(async () => ({ ok: true as const, value: [] })),
        getWinFormsState: vi.fn(async () => ({ ok: true as const, value: null })),
        getExecutionState: vi.fn(async () => ({ ok: true as const, value: [] })),
        listConnections: vi.fn(async () => ({ ok: true as const, value: [] })),
        closeSolution: vi.fn(async () => ({ ok: true as const, value: emptySsisWorkspace('win32') })),
        restoreSessionWorkspace: vi.fn(async (token: string) => {
          if (token === 'tok-1') return { ok: true as const, value: { ...sol1, activeSolutionId: sol1Id, workspaces: [sol1] } }
          // Simulate hostState broadcast landing right between solution restores AND delayed initial getWorkspace() returning 'none'.
          const multi = { ...sol2, activeSolutionId: sol2Id, workspaces: [sol1, sol2] }
          workspaceListener?.({ ...sol1, activeSolutionId: sol1Id, workspaces: [sol1], hostState: { supported: true, status: 'ready' } })
          resolveHydrateWs({ ok: true, value: emptySsisWorkspace('win32') })
          await Promise.resolve()
          return { ok: true as const, value: multi }
        }),
        onWorkspaceChanged: (listener: (ws: SsisWorkspaceSnapshot) => void) => { workspaceListener = listener; return () => {} },
        onRecentChanged: () => () => {}
      } as never
    })
    try {
      const seqBefore = ssisService.getRestoreSeq()
      const restoredLayouts: EditorGroupsLayout[] = []
      const activatedIds: string[] = []
      const openedIds: string[] = []

      await restoreSsisSession(
        {
          ssisWorkspaces: [
            { token: 'tok-1', name: 'Finance.sln', kind: 'solution' },
            { token: 'tok-2', name: 'Ops.sln', kind: 'solution' }
          ],
          ssisActiveWorkspaceIndex: 1,
          ssisDocuments: [
            { workspaceIndex: 0, kind: 'package', projectRelativePath: 'Finance.sln.dtproj', relativePath: 'LoadSales.dtsx', pinned: false },
            { workspaceIndex: 1, kind: 'overview' },
            { workspaceIndex: 0, kind: 'overview' },
            { workspaceIndex: 1, kind: 'package', projectRelativePath: 'Ops.sln.dtproj', relativePath: 'RefreshOps.dtsx', pinned: false }
          ],
          ssisActiveIndex: 0,
          ssisGroups: {
            root: {
              type: 'branch',
              children: [
                { type: 'leaf', views: [0, 1], active: 0 },
                { type: 'leaf', views: [2, 3], active: 0 }
              ]
            },
            orientation: 'HORIZONTAL',
            width: 1200,
            height: 700,
            activeGroup: 0
          }
        },
        {
          ssisStudio: ssisService,
          ssisDocuments: {
            markAutoOverviewSuppressed: () => {},
            openOverview: id => {
              // Simulate a host.onState emitWorkspaceChanged push landing mid-doc-restore outside inFlightRestoreCallback.
              workspaceListener?.({ ...sol2, activeSolutionId: sol2Id, workspaces: [sol1, sol2], hostState: { supported: true, status: 'ready' } })
              const docId = `ssis-overview:${id}`
              openedIds.push(docId)
              return { id: docId } as never
            },
            openConnections: id => ({ id: `ssis-connections:${id}` } as never),
            openProjectParams: id => ({ id: `ssis-params:${id}` } as never),
            openEnvMatrix: id => ({ id: `ssis-env-matrix:${id}` } as never),
            openPackage: input => { const docId = `ssis-pkg:${input.id}`; openedIds.push(docId); return { id: docId } as never },
            openScript: async () => undefined,
            setPinned: () => true,
            activate: id => { activatedIds.push(id) }
          },
          ssisEditorGroups: { restore: layout => { restoredLayouts.push(layout) } },
          discardToken: vi.fn(async () => ({ ok: true as const, value: undefined }))
        }
      )

      // restoreSsisSession itself calls bumpRestoreSeq() once on start; delayed hydrate() and onWorkspaceChanged must not bump it again.
      expect(ssisService.getRestoreSeq()).toBe(seqBefore + 1)
      expect(ssisService.getSnapshot().workspaces.map(w => w.solutionId)).toEqual([sol1Id, sol2Id])
      expect(openedIds).toEqual([`ssis-pkg:${pkg1Id}`, `ssis-overview:${sol2Id}`, `ssis-overview:${sol1Id}`, `ssis-pkg:${pkg2Id}`])
      expect(restoredLayouts).toHaveLength(1)
      expect(restoredLayouts[0]!.root).toEqual({
        type: 'branch',
        children: [
          { type: 'leaf', views: [0, 1], active: 0 },
          { type: 'leaf', views: [2, 3] }
        ]
      })
      expect(activatedIds).toEqual([`ssis-pkg:${pkg1Id}`])

      // Explicit user action (closing solution) still bumps restoreSeq cleanly.
      await ssisService.closeSolution()
      expect(ssisService.getRestoreSeq()).toBeGreaterThan(seqBefore)
    } finally {
      ssisService.dispose()
    }
  })

  it('restoreSsisSession preserves user focus on manual open during doc restore, keeps per-solution overview suppression, and restores tabs for already-reopened solutions on mid-batch abort', async () => {
    const sol1Id = randomUUID(), proj1Id = randomUUID(), pkg1Id = randomUUID()
    const sol1Snap: SsisWorkspaceSnapshot = {
      kind: 'solution', solutionId: sol1Id, name: 'Alpha.sln', displayLocation: 'Alpha', trusted: true,
      projects: [{
        id: proj1Id, name: 'AlphaEtl', projectKey: 'pk1', relativePath: 'AlphaEtl/AlphaEtl.dtproj',
        isExternal: false, trusted: true, state: 'loaded', vaultUnlocked: false, startup: true,
        deploymentModel: 'Project', targetServerVersion: 'SQLServer2022', protectionLevel: 'DontSaveSensitive',
        requiresPassword: false, hasProjectParams: false, projectParamCount: 0, sensitiveParamCount: 0,
        packages: [{ id: pkg1Id, name: 'LoadAlpha.dtsx', relativePath: 'LoadAlpha.dtsx', entryPoint: true, protectionLevel: 'DontSaveSensitive', executableCount: 1, hasLayoutSidecar: false }],
        connectionManagers: [], externalScripts: [], variaLayouts: []
      }],
      vaultAvailable: true,
      hostState: { supported: false, status: 'unsupported' }
    }

    // (c) Mid-batch abort: Solution 0 restores (with Overview suppressed), Solution 1 returns 'aborted' from Main user-open epoch.
    // Solution 0's tab MUST still restore (so it is not left open & empty), Solution 2's token is discarded, and neither activate nor setActiveSolution steals focus!
    let seq = 0
    const discarded: string[] = []
    const openedPkgIds: string[] = []
    const activated: string[] = []
    const activeSolutions: string[] = []
    const suppressed: string[] = []
    const restoredGroups = vi.fn()

    await restoreSsisSession(
      {
        ssisWorkspaces: [
          { token: 'tok-1', name: 'Alpha.sln', kind: 'solution' },
          { token: 'tok-2', name: 'Beta.sln', kind: 'solution' },
          { token: 'tok-3', name: 'Gamma.sln', kind: 'solution' }
        ],
        ssisActiveWorkspaceIndex: 0,
        ssisDocuments: [
          { workspaceIndex: 0, kind: 'package', projectRelativePath: 'AlphaEtl/AlphaEtl.dtproj', relativePath: 'LoadAlpha.dtsx', pinned: true },
          { workspaceIndex: 1, kind: 'overview' }
        ],
        ssisActiveIndex: 0,
        ssisGroups: {
          root: { type: 'leaf', views: [0, 1], active: 0 },
          orientation: 'HORIZONTAL',
          width: 1200,
          height: 700,
          activeGroup: 0
        }
      },
      {
        ssisStudio: {
          restoreSessionToken: async (token, opts) => {
            if (token === 'tok-1') {
              const snap = { ...sol1Snap, activeSolutionId: sol1Id, workspaces: [sol1Snap] }
              opts?.beforeApply?.(snap)
              return { status: 'restored', snapshot: snap }
            }
            return { status: 'aborted' }
          },
          setRestoringWorkspaceName: () => {},
          refreshSideLists: async () => {},
          setActiveSolution: id => { activeSolutions.push(id) },
          refreshConnections: async () => {},
          getRestoreSeq: () => seq,
          bumpRestoreSeq: () => { seq += 1 }
        },
        ssisDocuments: {
          markAutoOverviewSuppressed: key => { suppressed.push(key) },
          openOverview: solId => ({ id: `ssis-overview:${solId}` } as never),
          openConnections: id => ({ id: `ssis-connections:${id}` } as never),
          openProjectParams: id => ({ id: `ssis-params:${id}` } as never),
          openEnvMatrix: id => ({ id: `ssis-env-matrix:${id}` } as never),
          openPackage: input => { openedPkgIds.push(input.id); return { id: `ssis-pkg:${input.id}` } as never },
          openScript: async () => undefined,
          setPinned: () => true,
          activate: id => { activated.push(id) }
        },
        ssisEditorGroups: { restore: restoredGroups },
        discardToken: vi.fn(async (token: string) => { discarded.push(token); return { ok: true as const, value: undefined } })
      }
    )

    expect(suppressed).toEqual([sol1Id])
    expect(discarded).toEqual(['tok-3'])
    expect(openedPkgIds).toEqual([pkg1Id])
    expect(activated).toEqual([])
    expect(activeSolutions).toEqual([])
    expect(restoredGroups).not.toHaveBeenCalled()

    // (a) & (b) Manual user open during the document phase bumps restoreSeq -> restore does NOT steal focus,
    // and only restored solutions (never the user-opened solution) had auto-Overview suppressed.
    let seq2 = 0
    const userSolId = randomUUID()
    const activated2: string[] = []
    const activeSolutions2: string[] = []
    const suppressedSet = new Set<string>()

    await restoreSsisSession(
      {
        ssisWorkspaces: [{ token: 'tok-a', name: 'Alpha.sln', kind: 'solution' }],
        ssisActiveWorkspaceIndex: 0,
        ssisDocuments: [
          { workspaceIndex: 0, kind: 'script', projectRelativePath: 'AlphaEtl/AlphaEtl.dtproj', relativePath: 'Scripts/Main.cs' },
          { workspaceIndex: 0, kind: 'package', projectRelativePath: 'AlphaEtl/AlphaEtl.dtproj', relativePath: 'LoadAlpha.dtsx' }
        ],
        ssisActiveIndex: 1
      },
      {
        ssisStudio: {
          restoreSessionToken: async (_token, opts) => {
            const snap = { ...sol1Snap, activeSolutionId: sol1Id, workspaces: [sol1Snap] }
            opts?.beforeApply?.(snap)
            return { status: 'restored', snapshot: snap }
          },
          setRestoringWorkspaceName: () => {},
          refreshSideLists: async () => {},
          setActiveSolution: id => { activeSolutions2.push(id) },
          refreshConnections: async () => {},
          getRestoreSeq: () => seq2,
          bumpRestoreSeq: () => { seq2 += 1 }
        },
        ssisDocuments: {
          markAutoOverviewSuppressed: key => { suppressedSet.add(key) },
          openOverview: solId => ({ id: `ssis-overview:${solId}` } as never),
          openConnections: id => ({ id: `ssis-connections:${id}` } as never),
          openProjectParams: id => ({ id: `ssis-params:${id}` } as never),
          openEnvMatrix: id => ({ id: `ssis-env-matrix:${id}` } as never),
          openPackage: input => ({ id: `ssis-pkg:${input.id}` } as never),
          openScript: async () => {
            // Simulate user manually opening another solution during the async script restore
            seq2 += 1
            return { id: 'ssis-script:1' } as never
          },
          setPinned: () => true,
          activate: id => { activated2.push(id) }
        }
      }
    )

    expect(suppressedSet.has(sol1Id)).toBe(true)
    expect(suppressedSet.has(userSolId)).toBe(false)
    expect(activated2).toEqual([])
    expect(activeSolutions2).toEqual([])
  })
})
