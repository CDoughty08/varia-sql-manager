import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { SsisPresetsStore } from '../src/main/ssis-presets-store'
import {
  containsSecretToken,
  isSensitiveOverrideName,
  isSensitivePropertyPath,
  preparePresetForSave,
  ssisPresetLimits,
  type SsisExecutePreset,
  type SsisSavePresetInput
} from '../src/shared/ssis/presets'
import { buildSsisCatalogActionScript } from '../src/shared/ssis/environment-script'
import { parameterOverrideKey, sensitiveScriptHeader, sensitiveValuePlaceholder } from '../src/shared/ssis/execute-script'
import {
  cloneEnvironmentMaxPayloadBytes,
  estimateCloneEnvironmentBytes,
  ssisExecuteSchema,
  type SsisPackageExecuteModel,
  type SsisParameter
} from '../src/shared/ssis/schema'
import { SsisPropertiesService } from '../src/renderer/src/ssis/SsisPropertiesService'
import { CatalogPropertiesService } from '../src/renderer/src/ssis/CatalogPropertiesService'
import { menuForTarget } from '../src/renderer/src/menus/targets'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import SsisExecutePackageView from '../src/renderer/src/ssis/SsisExecutePackage'
import { deferred } from './fixtures/documents'
import { connectionInfo, readyBackend, workbenchFixture } from './fixtures/workbench'

const tempDirs: string[] = []
const cleanups: (() => void)[] = []

afterEach(() => {
  cleanups.splice(0).forEach(fn => fn())
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempFile(name = 'ssis-execute-presets.json'): { readonly dir: string; readonly file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'varia-ssis-presets-'))
  tempDirs.push(dir)
  return { dir, file: join(dir, name) }
}

const param = (overrides: Partial<SsisParameter> & { readonly name: string }): SsisParameter => ({
  dataType: 'String',
  required: false,
  sensitive: false,
  valueSet: false,
  valueType: 'V',
  ...overrides
})

const sampleModel = (): SsisPackageExecuteModel => ({
  view: 'packageExecute',
  id: 1,
  folder: 'Finance',
  project: 'Warehouse',
  name: 'LoadSales.dtsx',
  entryPoint: true,
  auth: 'integrated',
  cloud: false,
  scaleOutSupported: true,
  scaleOutWorkers: 2,
  defaultLoggingLevel: 1,
  projectParameters: [
    param({ name: 'TargetEnv', valueSet: true, valueType: 'R', variable: 'EnvName', required: true }),
    param({ name: 'CM.WarehouseDB.ServerName', valueSet: true, valueType: 'V', value: 'sql-prod-01' }),
    param({ name: 'CM.WarehouseDB.ConnectionString', valueSet: false, valueType: 'V' }),
    param({ name: 'CM.WarehouseDB.Password', sensitive: true, valueSet: true, valueType: 'V' })
  ],
  packageParameters: [
    param({ name: 'BatchSize', dataType: 'Int32', designDefault: '5000' }),
    param({ name: 'ApiKey', sensitive: true, required: true }),
    param({ name: 'AzureBlobUrl', valueSet: false, valueType: 'V' })
  ],
  references: [
    { id: 10, type: 'R', environment: 'Prod', validationStatus: 'N' },
    { id: 11, type: 'A', folder: 'Shared', environment: 'QA', validationStatus: 'N' }
  ],
  environmentVariables: [
    { environmentFolder: 'Finance', environment: 'Prod', name: 'EnvName', type: 'String', sensitive: false, masked: false, value: 'Production' }
  ],
  customizedLoggingLevels: [{ name: 'AuditOnly' }],
  truncated: false
})

const settled = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)) }

describe('SSIS Execute Package preset secret scrubbing', () => {
  it('detects raw secret tokens case-insensitively including quoted values, URL userinfo, JSON/colon payloads, spaced keys, short Bearer/Basic, and sensitive identifier suffixes', () => {
    const secrets = [
      'Server=sql01;Database=DW;User Id=etl;Password=MySuperSecret123!;',
      'Server=sql01;Password="foo;bar";Encrypt=true',
      "Server=sql01;Pwd='secret123';Encrypt=true",
      'Server=sql01;pwd=hunter2;Encrypt=true',
      'DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=abc123XYZ==;',
      'Account Key=spacedKey123;',
      'BlobEndpoint=https://acct.blob.core.windows.net;SharedAccessSignature=sv=2022&sig=abc123',
      'Shared Access Signature=sv=2022&sig=spaced',
      'client_id=abc;SECRET=top-secret-val',
      'https://api.example.com?accessToken=eyJhbGciOiJIUzI1NiJ9',
      'https://svc_etl:MyUrlPass!@api.contoso.com/v1/ingest',
      'sqlserver://sa:StrongPass1@sql01.contoso.local:1433',
      '{"password":"secret-json-value","user":"etl"}',
      '{"client_secret": "xyz-secret"}',
      'Authorization: Bearer abc',
      'Authorization: Basic dXNlcjpw'
    ]
    for (const sample of secrets) {
      expect(containsSecretToken(sample), sample).toBe(true)
    }
    const safe = [
      'Server=sql01;Database=DW;Integrated Security=SSPI;Encrypt=True;',
      '5000',
      'Production',
      'C:\\Drop\\sales.csv',
      'https://storage.example.com/container/file.parquet'
    ]
    for (const sample of safe) {
      expect(containsSecretToken(sample), sample).toBe(false)
    }
    expect(isSensitiveOverrideName('20:cm.warehousedb.password')).toBe(true)
    expect(isSensitiveOverrideName('30:dbpassword')).toBe(true)
    expect(isSensitiveOverrideName('30:my_api_key')).toBe(true)
    expect(isSensitiveOverrideName('30:apikey')).toBe(true)
    expect(isSensitiveOverrideName('20:cm.warehousedb.servername')).toBe(false)
    expect(isSensitivePropertyPath('\\Package.Variables[User::DbPassword].Properties[Value]')).toBe(true)
    expect(isSensitivePropertyPath('\\Package.Connections[Db].Properties[Password]')).toBe(true)
    expect(isSensitivePropertyPath('\\Package\\DFT.Properties[DefaultBufferMaxRows]')).toBe(false)
  })

  it('guards SECRET_URL_USERINFO_REGEX against quadratic backtracking on long scheme-like runs (<1 ms for 4,000 chars)', () => {
    const hostile = 'a'.repeat(4000)
    // Time the matcher alone. A preempted Windows worker can lose a whole time slice
    // mid-batch, so allow two more batches to meet the same per-call bound.
    expect(containsSecretToken(hostile)).toBe(false)
    let avgMs = Infinity
    for (let batch = 0; batch < 3 && avgMs >= 1; batch++) {
      const start = performance.now()
      const results = Array.from({ length: 10 }, () => containsSecretToken(hostile))
      avgMs = (performance.now() - start) / results.length
      expect(results.every(result => result === false)).toBe(true)
    }
    expect(avgMs).toBeLessThan(1)
    // Real URL userinfo still matches cleanly (even after punctuation/whitespace).
    expect(containsSecretToken('endpoint=https://svc:Pass123@api.contoso.com/v1')).toBe(true)
    expect(containsSecretToken('sqlserver+tcp://sa:StrongPass@sql01:1433')).toBe(true)
  })

  it('never persists sensitive values and scrubs secret tokens across both overrides (including CM.*) and propertyOverrides', () => {
    const model = sampleModel()
    const prepared = preparePresetForSave({
      name: 'Nightly Prod',
      server: 'sql-prod-01',
      folder: model.folder,
      project: model.project,
      package: model.name,
      model,
      draft: {
        useEnvironment: true,
        referenceId: 10,
        use32bit: false,
        runInScaleOut: false,
        useAnyWorker: true,
        retryCount: 0,
        loggingLevel: 2,
        customizedLoggingLevel: '',
        dumpOnError: false,
        dumpOnEvent: false,
        dumpEventCode: '0',
        openLiveMonitor: true,
        overrides: {
          [parameterOverrideKey(30, 'BatchSize')]: '2500',
          [parameterOverrideKey(30, 'ApiKey')]: 'raw-sensitive-api-key',
          [parameterOverrideKey(20, 'CM.WarehouseDB.ServerName')]: 'sql-prod-02',
          [parameterOverrideKey(20, 'CM.WarehouseDB.Password')]: 'cm-secret-pass',
          [parameterOverrideKey(20, 'CM.WarehouseDB.ConnectionString')]: 'Server=sql-prod-02;User ID=etl;Password=InlineConnSecret!;',
          [parameterOverrideKey(30, 'AzureBlobUrl')]: 'https://acct.blob.core.windows.net/c?SharedAccessSignature=sv=2025&sig=sasSecret'
        },
        propertyOverrides: [
          { path: '\\Package\\DFT.Properties[DefaultBufferMaxRows]', value: '50000', sensitive: false },
          { path: '\\Package.Variables[User::Token].Properties[Value]', value: 'explicit-sensitive-prop', sensitive: true },
          { path: '\\Package.Connections[Blob].Properties[ConnectionString]', value: 'DefaultEndpointsProtocol=https;AccountKey=rawAzureKey999==;', sensitive: false }
        ]
      }
    })

    const serialized = JSON.stringify(prepared.input)
    // Zero plaintext secret leakage anywhere in the saved payload.
    expect(serialized).not.toContain('raw-sensitive-api-key')
    expect(serialized).not.toContain('cm-secret-pass')
    expect(serialized).not.toContain('InlineConnSecret!')
    expect(serialized).not.toContain('sasSecret')
    expect(serialized).not.toContain('explicit-sensitive-prop')
    expect(serialized).not.toContain('rawAzureKey999==')

    // Safe non-secret overrides are preserved.
    expect(prepared.input.overrides).toEqual({
      '30:batchsize': '2500',
      '20:cm.warehousedb.servername': 'sql-prod-02'
    })
    // Sensitive parameters recorded only as metadata keys.
    expect(prepared.input.sensitiveOverrides).toEqual(['30:apikey', '20:cm.warehousedb.password'])
    // Secret-bearing non-sensitive overrides (including CM.* ConnectionString) scrubbed and tracked.
    expect(prepared.input.strippedSecretOverrides).toEqual(['20:cm.warehousedb.connectionstring', '30:azurebloburl'])
    // Property overrides: safe row keeps value; sensitive & secret-bearing rows omit value and require secret on load.
    expect(prepared.input.propertyOverrides).toEqual([
      { path: '\\Package\\DFT.Properties[DefaultBufferMaxRows]', value: '50000', sensitive: false },
      { path: '\\Package.Variables[User::Token].Properties[Value]', sensitive: true, requiresSecret: true },
      { path: '\\Package.Connections[Blob].Properties[ConnectionString]', sensitive: true, requiresSecret: true }
    ])
    expect(prepared.omittedSensitiveCount).toBe(3)
    expect(prepared.scrubbedSecretCount).toBe(3)
  })
})

describe('SsisPresetsStore atomic persistence and main-process security boundary', () => {
  const validSave = (overrides: Partial<SsisSavePresetInput> = {}): SsisSavePresetInput => ({
    name: 'Prod Run',
    server: 'sql-prod-01',
    folder: 'Finance',
    project: 'Warehouse',
    package: 'LoadSales.dtsx',
    useEnvironment: true,
    environmentFolder: 'Finance',
    environment: 'Prod',
    use32bit: false,
    runInScaleOut: false,
    useAnyWorker: true,
    retryCount: 0,
    loggingLevel: 1,
    dumpOnError: false,
    dumpOnEvent: false,
    openLiveMonitor: true,
    overrides: { '30:batchsize': '2500' },
    sensitiveOverrides: ['30:apikey'],
    strippedSecretOverrides: ['20:cm.warehousedb.connectionstring'],
    propertyOverrides: [
      { path: '\\Package\\DFT.Properties[DefaultBufferMaxRows]', value: '50000', sensitive: false },
      { path: '\\Package.Variables[Secret].Properties[Value]', sensitive: true, requiresSecret: true }
    ],
    ...overrides
  })

  it('round-trips presets atomically across reload, updates by name, filters by package, and deletes cleanly', async () => {
    const { file } = tempFile()
    const store1 = new SsisPresetsStore(file, { now: () => new Date('2026-12-13T04:00:00.000Z') })
    const saved = await store1.save(validSave())
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/)

    // Overwriting same name on same package preserves id and replaces fields.
    const updated = await store1.save(validSave({ overrides: { '30:batchsize': '9000' } }))
    expect(updated.id).toBe(saved.id)
    expect(updated.overrides['30:batchsize']).toBe('9000')

    // Second package preset is isolated by filter.
    await store1.save(validSave({ name: 'Other Pkg', package: 'Other.dtsx' }))

    // Reload from disk in a fresh store instance.
    const store2 = new SsisPresetsStore(file)
    const filtered = await store2.list({ folder: 'finance', project: 'warehouse', package: 'loadsales.dtsx' })
    expect(filtered).toHaveLength(1)
    expect(filtered[0]).toMatchObject({ id: saved.id, name: 'Prod Run', overrides: { '30:batchsize': '9000' } })
    expect(await store2.list()).toHaveLength(2)

    expect(await store2.delete(saved.id)).toBe(true)
    expect(await store2.delete(saved.id)).toBe(false)
    expect(await store2.list({ folder: 'Finance', project: 'Warehouse', package: 'LoadSales.dtsx' })).toHaveLength(0)
  })

  it('strictly refuses plaintext secrets sent directly to main (overrides, CM.*, propertyOverrides)', async () => {
    const { file } = tempFile()
    const store = new SsisPresetsStore(file)

    // Raw Password= in CM.* override
    await expect(store.save(validSave({
      overrides: { '20:cm.warehousedb.connectionstring': 'Server=sql01;Pwd=leaked!' }
    }))).rejects.toThrow()

    // Sensitive parameter name with plaintext value
    await expect(store.save(validSave({
      overrides: { '20:cm.warehousedb.password': 'plain-pass' }
    }))).rejects.toThrow()

    // Sensitive override key also present in overrides
    await expect(store.save(validSave({
      overrides: { '30:apikey': 'plain-key' },
      sensitiveOverrides: ['30:apikey']
    }))).rejects.toThrow()

    // Property override with sensitive: true and non-empty value
    await expect(store.save(validSave({
      propertyOverrides: [{ path: '\\Package.Variables[Tok]', value: 'secret-token', sensitive: true }]
    }))).rejects.toThrow()

    // Property override with raw AccessToken= token
    await expect(store.save(validSave({
      propertyOverrides: [{ path: '\\Package.Connections[Api].Properties[Url]', value: 'https://x?AccessToken=raw123', sensitive: false }]
    }))).rejects.toThrow()

    // Property override with bracketed sensitive variable path (\Package.Variables[User::DbPassword].Properties[Value])
    await expect(store.save(validSave({
      propertyOverrides: [{ path: '\\Package.Variables[User::DbPassword].Properties[Value]', value: 'plain-db-pass', sensitive: false }]
    }))).rejects.toThrow()

    // Uppercase override key rejected
    await expect(store.save(validSave({
      overrides: { '30:BatchSize': '100' }
    }))).rejects.toThrow()

    // Nothing was written to disk.
    expect(await store.list()).toEqual([])
  })

  it('prevents duplicate names on rename and enforces maxPresetsPerPackage when moving an existing id across packages', async () => {
    const { file } = tempFile()
    const store = new SsisPresetsStore(file)
    const first = await store.save(validSave({ name: 'Alpha' }))
    const second = await store.save(validSave({ name: 'Beta' }))
    // Renaming second to Alpha on the same package must be refused.
    await expect(store.save(validSave({ id: second.id, name: 'alpha' }))).rejects.toThrow(/already exists/)

    // Fill TargetPkg up to maxPresetsPerPackage, then attempt to move `first` into TargetPkg.
    for (let i = 0; i < ssisPresetLimits.maxPresetsPerPackage; i++) {
      await store.save(validSave({ package: 'TargetPkg.dtsx', name: `Target ${i}` }))
    }
    await expect(store.save(validSave({ id: first.id, package: 'TargetPkg.dtsx', name: 'Moved Alpha' }))).rejects.toThrow(/At most 50 presets/)
  })

  it('quarantines corrupted JSON files rather than crashing or losing evidence, and enforces per-package bounds', async () => {
    const { dir, file } = tempFile()
    writeFileSync(file, '{ not valid json', 'utf8')
    const store = new SsisPresetsStore(file)
    expect(await store.list()).toEqual([])
    const files = readdirSync(dir)
    expect(files.some(name => name.includes('.invalid-'))).toBe(true)

    // Per-package limit enforcement.
    for (let i = 0; i < ssisPresetLimits.maxPresetsPerPackage; i++) {
      await store.save(validSave({ name: `Preset ${i}` }))
    }
    await expect(store.save(validSave({ name: 'One Too Many' }))).rejects.toThrow(/At most 50 presets/)
    const rawDisk = readFileSync(file, 'utf8')
    expect(rawDisk).toContain('"version": 1')
  })

  it('honors pathsRefused smoke guard without touching disk', async () => {
    const { dir, file } = tempFile()
    const store = new SsisPresetsStore(file, { pathsRefused: true })
    await store.save(validSave())
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('Execute Package UI & service preset workflow', () => {
  it('saves, loads with missing-secret execution guard & inline highlight, clears guard when filled, and deletes', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    const model = sampleModel()
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model, elapsedMs: 1 } })

    const stored: SsisExecutePreset[] = []
    fixture.api.listSsisExecutePresets.mockImplementation(async () => ({ ok: true, value: [...stored] }))
    fixture.api.saveSsisExecutePreset.mockImplementation(async input => {
      const saved: SsisExecutePreset = { ...input, id: input.id ?? randomUUID(), updatedAt: new Date().toISOString() }
      const idx = stored.findIndex(item => item.id === saved.id || item.name.toLowerCase() === saved.name.toLowerCase())
      if (idx >= 0) stored[idx] = saved
      else stored.unshift(saved)
      return { ok: true, value: saved }
    })
    fixture.api.deleteSsisExecutePreset.mockImplementation(async id => {
      const idx = stored.findIndex(item => item.id === id)
      if (idx >= 0) stored.splice(idx, 1)
      return { ok: true, value: { deleted: idx >= 0 } }
    })

    fixture.connect(connectionInfo('c1'))
    const docId = fixture.ssisExecute.open({ connectionId: 'c1', folder: model.folder, project: model.project, package: model.name })
    await settled()

    // Populate overrides including sensitive ApiKey, secret-bearing CM.* connection string, and secret property override.
    fixture.ssisExecute.updateDraft(docId, { useEnvironment: true, referenceId: 10, loggingLevel: 2 })
    fixture.ssisExecute.setOverride(docId, parameterOverrideKey(30, 'BatchSize'), '4000')
    fixture.ssisExecute.setOverride(docId, parameterOverrideKey(30, 'ApiKey'), 'live-secret-key')
    fixture.ssisExecute.setOverride(docId, parameterOverrideKey(20, 'CM.WarehouseDB.ConnectionString'), 'Server=sql;Password=secret-conn;')
    fixture.ssisExecute.addPropertyOverride(docId)
    const propRowId = fixture.ssisExecute.get(docId)!.draft.propertyOverrides[0].id
    fixture.ssisExecute.updatePropertyOverride(docId, propRowId, {
      path: '\\Package.Variables[Secret].Properties[Value]',
      value: 'prop-secret',
      sensitive: true
    })

    expect(await fixture.ssisExecute.savePreset(docId, 'Nightly Batch')).toBe(true)
    expect(stored).toHaveLength(1)
    expect(JSON.stringify(stored[0])).not.toMatch(/live-secret-key|secret-conn|prop-secret/)

    // Reset draft and apply preset -> Execute is blocked until missing secrets are supplied!
    fixture.ssisExecute.setOverride(docId, parameterOverrideKey(30, 'ApiKey'), undefined)
    fixture.ssisExecute.applyPreset(docId, stored[0].id)
    const afterLoad = fixture.ssisExecute.get(docId)!
    expect(afterLoad.draft.loggingLevel).toBe(2)
    expect(afterLoad.draft.overrides['30:batchsize']).toBe('4000')
    expect(afterLoad.pendingPresetSecrets).toEqual(['30:apikey', '20:cm.warehousedb.connectionstring'])
    expect(afterLoad.pendingPresetPropertySecretIds).toHaveLength(1)
    expect(fixture.ssisExecute.canExecute(docId)).toBe(false)

    // Render view: Presets trigger beside Environment + zero-shift status chip for missing preset secrets + Preset secret badge.
    const markup = renderToStaticMarkup(createElement(
      WorkbenchProvider,
      { workbench: fixture as unknown as Workbench, children: createElement(SsisExecutePackageView, { documentId: docId }) }
    ))
    expect(markup).toContain('Presets: Nightly Batch')
    expect(markup).toContain('3 preset secrets needed')
    expect(markup).toContain('Preset secret')

    // Supply all 3 missing secrets -> canExecute turns true!
    fixture.ssisExecute.setOverride(docId, parameterOverrideKey(30, 'ApiKey'), 'entered-key')
    fixture.ssisExecute.setOverride(docId, parameterOverrideKey(20, 'CM.WarehouseDB.ConnectionString'), 'Server=sql;Password=entered-pass;')
    const loadedPropRowId = fixture.ssisExecute.get(docId)!.draft.propertyOverrides[0].id
    fixture.ssisExecute.updatePropertyOverride(docId, loadedPropRowId, { value: 'entered-prop-secret' })
    expect(fixture.ssisExecute.get(docId)!.pendingPresetSecrets).toEqual([])
    expect(fixture.ssisExecute.get(docId)!.pendingPresetPropertySecretIds).toEqual([])
    expect(fixture.ssisExecute.canExecute(docId)).toBe(true)

    // Delete preset.
    expect(await fixture.ssisExecute.deletePreset(docId, stored[0].id)).toBe(true)
    expect(fixture.ssisExecute.get(docId)!.presets).toHaveLength(0)

    // Removed/stale preset secrets never permanently lock out Execute; Skip/dismiss clears optional secrets; prefill resets pending preset secrets.
    const stalePreset: SsisExecutePreset = {
      id: randomUUID(),
      name: 'Legacy Preset',
      folder: model.folder,
      project: model.project,
      package: model.name,
      updatedAt: new Date().toISOString(),
      useEnvironment: true,
      environmentFolder: 'Finance',
      environment: 'Prod',
      use32bit: false,
      runInScaleOut: false,
      useAnyWorker: true,
      retryCount: 0,
      loggingLevel: 1,
      dumpOnError: false,
      dumpOnEvent: false,
      openLiveMonitor: true,
      overrides: {},
      sensitiveOverrides: ['30:removedsecretparam', '20:cm.warehousedb.password'],
      strippedSecretOverrides: [],
      propertyOverrides: []
    }
    stored.push(stalePreset)
    await fixture.ssisExecute.loadPresets(docId)
    fixture.ssisExecute.applyPreset(docId, stalePreset.id)
    // Only the existing parameter (`20:cm.warehousedb.password`) is pending; `30:removedsecretparam` was skipped!
    expect(fixture.ssisExecute.get(docId)!.pendingPresetSecrets).toEqual(['20:cm.warehousedb.password'])
    expect(fixture.ssisExecute.get(docId)!.presetNotice?.text).toContain('Skipped 1 removed parameter')
    // Dismissing optional sensitive override unlocks it.
    fixture.ssisExecute.dismissPendingPresetSecret(docId, '20:cm.warehousedb.password')
    expect(fixture.ssisExecute.get(docId)!.pendingPresetSecrets).toEqual([])
    // A Re-run request cannot replace a preset or bypass its missing-secret guard.
    fixture.ssisExecute.applyPreset(docId, stalePreset.id)
    expect(fixture.ssisExecute.get(docId)!.pendingPresetSecrets).toHaveLength(1)
    fixture.ssisExecute.open({ connectionId: 'c1', folder: model.folder, project: model.project, package: model.name }, { use32bit: true })
    expect(fixture.ssisExecute.get(docId)!.pendingPresetSecrets).toEqual(['20:cm.warehousedb.password'])
    expect(fixture.ssisExecute.get(docId)!.activePresetId).toBe(stalePreset.id)
    expect(fixture.ssisExecute.canExecute(docId)).toBe(false)
    expect(fixture.notifications.getSnapshot().visible.at(-1)?.message).toContain('already has edits')
    fixture.notifications.clear()

    // Failed preset saves (empty name and IPC error) both emit visible error toasts via NotificationService.
    expect(await fixture.ssisExecute.savePreset(docId, '   ')).toBe(false)
    expect(fixture.notifications.getSnapshot().visible.at(-1)).toMatchObject({
      severity: 'error',
      message: 'Enter a name for the preset.'
    })
    fixture.api.saveSsisExecutePreset.mockResolvedValueOnce({ ok: false, error: 'Preset store quota exceeded.' })
    expect(await fixture.ssisExecute.savePreset(docId, 'Quota Fail')).toBe(false)
    expect(fixture.notifications.getSnapshot().visible.at(-1)).toMatchObject({
      severity: 'error',
      message: 'Preset store quota exceeded.'
    })

    // Loading a preset whose environment reference and customized logging level no longer exist warns explicitly and runs reconcileDraft.
    const missingEnvPreset: SsisExecutePreset = {
      id: randomUUID(),
      name: 'Removed Env Preset',
      folder: model.folder,
      project: model.project,
      package: model.name,
      updatedAt: new Date().toISOString(),
      useEnvironment: true,
      environmentFolder: 'DeletedFolder',
      environment: 'DeletedEnv',
      use32bit: false,
      runInScaleOut: false,
      useAnyWorker: true,
      retryCount: 0,
      loggingLevel: 100,
      customizedLoggingLevel: 'DeletedCustomLevel',
      dumpOnError: false,
      dumpOnEvent: false,
      openLiveMonitor: true,
      overrides: {},
      sensitiveOverrides: [],
      strippedSecretOverrides: [],
      propertyOverrides: []
    }
    stored.push(missingEnvPreset)
    await fixture.ssisExecute.loadPresets(docId)
    fixture.ssisExecute.applyPreset(docId, missingEnvPreset.id)
    const afterMissingEnv = fixture.ssisExecute.get(docId)!
    expect(afterMissingEnv.draft.useEnvironment).toBe(false)
    expect(afterMissingEnv.draft.referenceId).toBeNull()
    expect(afterMissingEnv.droppedPresetEnvironment).toBe('DeletedFolder\\DeletedEnv')
    // reconcileDraft reset the missing customizedLoggingLevel to the model's first valid customized level ('AuditOnly').
    expect(afterMissingEnv.draft.customizedLoggingLevel).toBe('AuditOnly')
    expect(afterMissingEnv.presetNotice?.tone).toBe('warning')
    expect(afterMissingEnv.presetNotice?.text).toContain('DeletedFolder\\DeletedEnv')
    expect(afterMissingEnv.presetNotice?.text).toContain('was not found on this project and was cleared')
    expect(afterMissingEnv.presetNotice?.text).toContain('DeletedCustomLevel')
    expect(fixture.notifications.getSnapshot().visible.at(-1)).toMatchObject({
      severity: 'warning'
    })

    // When the server has NO customized logging levels configured at all, loading a preset with loggingLevel=100 still warns explicitly.
    fixture.api.describeSsis.mockResolvedValueOnce({
      ok: true,
      value: { model: { ...model, customizedLoggingLevels: [] }, elapsedMs: 1 }
    })
    fixture.ssisExecute.refresh(docId)
    await settled()
    fixture.ssisExecute.applyPreset(docId, missingEnvPreset.id)
    const afterNoCustomLevels = fixture.ssisExecute.get(docId)!
    expect(afterNoCustomLevels.presetNotice?.tone).toBe('warning')
    expect(afterNoCustomLevels.presetNotice?.text).toContain('DeletedCustomLevel')
    expect(afterNoCustomLevels.presetNotice?.text).toContain('no customized logging levels are configured')
  })
})

describe('SSISDB Environment, Clone, and Parameter Binding scripts & schemas', () => {
  it('generates T-SQL with unquoted <sensitive value> placeholders and never echoes secrets', () => {
    const createSensitive = buildSsisCatalogActionScript({
      verb: 'createEnvironmentVariable',
      folder: 'Finance',
      environment: 'Prod',
      variableName: 'ApiSecret',
      dataType: 'String',
      sensitive: true,
      value: 'never-in-script-secret'
    })
    expect(createSensitive.startsWith(`${sensitiveScriptHeader}\n`)).toBe(true)
    expect(createSensitive).toContain(`@value = ${sensitiveValuePlaceholder}`)
    expect(createSensitive).not.toContain('never-in-script-secret')

    const cloneScript = buildSsisCatalogActionScript({
      verb: 'cloneEnvironment',
      targetFolder: 'Finance',
      targetEnvironment: 'Prod_Copy',
      variables: [
        { name: 'Port', dataType: 'Int32', sensitive: false, value: '1433' },
        { name: 'ApiSecret', dataType: 'String', sensitive: true, value: 'clone-secret-xyz' }
      ]
    }, ['SkippedToken', 'Evil*/DROP TABLE x;\n--'])
    expect(cloneScript).toContain('DECLARE @var0 int = 1433;')
    expect(cloneScript).toContain(`@value = ${sensitiveValuePlaceholder}`)
    expect(cloneScript).toContain('SkippedToken')
    expect(cloneScript).not.toContain('clone-secret-xyz')
    // Block-comment breakout & newline injection prevented via single-line `--` sanitized comment.
    const commentLine = cloneScript.split('\n').find(line => line.startsWith('-- Note:'))!
    expect(commentLine).toBeDefined()
    expect(commentLine).not.toContain('*/')
    expect(cloneScript).not.toContain('\nDROP TABLE')

    const protectionScript = buildSsisCatalogActionScript({
      verb: 'setEnvironmentVariableProtection',
      folder: 'Finance',
      environment: 'Prod',
      variableName: 'ApiSecret',
      sensitive: true
    })
    expect(protectionScript).toBe("EXEC [SSISDB].[catalog].[set_environment_variable_protection] @folder_name = N'Finance', @environment_name = N'Prod', @variable_name = N'ApiSecret', @sensitive = 1;")

    const bindVar = buildSsisCatalogActionScript({
      verb: 'setObjectParameterValue',
      objectType: 30,
      folder: 'Finance',
      project: 'Warehouse',
      package: 'LoadSales.dtsx',
      parameterName: 'BatchSize',
      dataType: 'Int32',
      valueType: 'R',
      value: 'BatchVar'
    })
    expect(bindVar).toContain('[SSISDB].[catalog].[set_object_parameter_value]')
    expect(bindVar).toContain("@value_type = 'R'")
    expect(bindVar).toContain("@object_name = N'LoadSales.dtsx'")

    const bindSensitiveLit = buildSsisCatalogActionScript({
      verb: 'setObjectParameterValue',
      objectType: 20,
      folder: 'Finance',
      project: 'Warehouse',
      parameterName: 'ApiKey',
      dataType: 'String',
      valueType: 'V',
      value: 'super-secret-literal',
      sensitive: true
    })
    expect(bindSensitiveLit).toContain(sensitiveScriptHeader)
    expect(bindSensitiveLit).toContain(`@parameter_value = ${sensitiveValuePlaceholder}`)
    expect(bindSensitiveLit).not.toContain('super-secret-literal')

    const clearParam = buildSsisCatalogActionScript({
      verb: 'clearObjectParameterValue',
      objectType: 20,
      folder: 'Finance',
      project: 'Warehouse',
      parameterName: 'ApiKey'
    })
    expect(clearParam).toContain('[SSISDB].[catalog].[clear_object_parameter_value]')
    expect(clearParam).toContain('@object_name = NULL')

    // DateTime uses datetime2(7) (handles 7-digit fractions without Msg 241), and Decimal/Double strip thousands commas like ConvertVariant.
    const dateScript = buildSsisCatalogActionScript({
      verb: 'createEnvironmentVariable',
      folder: 'Finance',
      environment: 'Prod',
      variableName: 'Cutoff',
      dataType: 'DateTime',
      sensitive: false,
      value: '2026-06-15T08:30:00.1234567'
    })
    expect(dateScript).toContain("DECLARE @var_value datetime2(7) = N'2026-06-15T08:30:00.1234567';")

    const decScript = buildSsisCatalogActionScript({
      verb: 'setEnvironmentVariableValue',
      folder: 'Finance',
      environment: 'Prod',
      variableName: 'Budget',
      dataType: 'Decimal',
      value: '1,234.5'
    })
    expect(decScript).toContain('DECLARE @var_value decimal(38, 1) = 1234.5;')

    const dblScript = buildSsisCatalogActionScript({
      verb: 'setEnvironmentVariableValue',
      folder: 'Finance',
      environment: 'Prod',
      variableName: 'Rate',
      dataType: 'Double',
      value: '1,234.5e2'
    })
    expect(dblScript).toContain('DECLARE @var_value float = 1234.5e2;')

    // Payload estimator flags 512 x 4,000-char 3-byte UTF-8 values (>6 MB) above the 4 MiB frame ceiling.
    const bigValue = '€'.repeat(4000)
    const hugeClone = {
      targetFolder: 'Finance',
      targetEnvironment: 'HugeCopy',
      variables: Array.from({ length: 512 }, (_, idx) => ({
        name: `Var${idx}`,
        dataType: 'String' as const,
        sensitive: false,
        value: bigValue
      }))
    }
    expect(estimateCloneEnvironmentBytes(hugeClone)).toBeGreaterThan(cloneEnvironmentMaxPayloadBytes)
  })

  it('validates all 10 new ssis.execute verbs in ssisExecuteSchema and preserves Azure-SSIS IR guard in SsisPropertiesService', async () => {
    const ids = { connectionId: randomUUID(), requestId: randomUUID() }
    const validActions = [
      { verb: 'createFolder', folder: 'Finance' },
      { verb: 'createEnvironment', folder: 'Finance', environment: 'Prod', description: 'Prod env' },
      { verb: 'deleteEnvironment', folder: 'Finance', environment: 'Prod' },
      { verb: 'createEnvironmentVariable', folder: 'Finance', environment: 'Prod', variableName: 'Port', dataType: 'Int32', sensitive: false, value: '1433' },
      { verb: 'setEnvironmentVariableValue', folder: 'Finance', environment: 'Prod', variableName: 'Port', dataType: 'Int32', value: '1434' },
      { verb: 'setEnvironmentVariableProperty', folder: 'Finance', environment: 'Prod', variableName: 'Port', propertyName: 'Description', propertyValue: 'SQL port' },
      { verb: 'setEnvironmentVariableProtection', folder: 'Finance', environment: 'Prod', variableName: 'Port', sensitive: true },
      { verb: 'deleteEnvironmentVariable', folder: 'Finance', environment: 'Prod', variableName: 'Port' },
      { verb: 'cloneEnvironment', targetFolder: 'Finance', targetEnvironment: 'QA', variables: [{ name: 'Port', dataType: 'Int32', sensitive: false, value: '1433' }] },
      { verb: 'setObjectParameterValue', objectType: 20, folder: 'Finance', project: 'Loads', parameterName: 'Port', dataType: 'Int32', valueType: 'R', value: 'Port' },
      { verb: 'setObjectParameterValue', objectType: 20, folder: 'Finance', project: 'Loads', parameterName: 'SignedByte', dataType: 'SByte', valueType: 'V', value: '-5' },
      { verb: 'clearObjectParameterValue', objectType: 30, folder: 'Finance', project: 'Loads', package: 'Daily.dtsx', parameterName: 'BatchSize' }
    ]
    for (const action of validActions) {
      expect(ssisExecuteSchema.safeParse({ ...ids, action }).success, action.verb).toBe(true)
    }
    // Reject Sensitive on setEnvironmentVariableProperty, SByte on environment variables, and missing package on objectType 30.
    expect(ssisExecuteSchema.safeParse({
      ...ids,
      action: { verb: 'setEnvironmentVariableProperty', folder: 'Finance', environment: 'Prod', variableName: 'Port', propertyName: 'Sensitive', propertyValue: 'True' }
    }).success).toBe(false)
    expect(ssisExecuteSchema.safeParse({
      ...ids,
      action: { verb: 'createEnvironmentVariable', folder: 'Finance', environment: 'Prod', variableName: 'Bad', dataType: 'SByte', sensitive: false, value: '1' }
    }).success).toBe(false)
    expect(ssisExecuteSchema.safeParse({
      ...ids,
      action: { verb: 'setObjectParameterValue', objectType: 30, folder: 'Finance', project: 'Loads', parameterName: 'BatchSize', dataType: 'Int32', valueType: 'V', value: '10' }
    }).success).toBe(false)

    // SsisPropertiesService Azure-SSIS IR check: box SQL login is read-only; Azure SQL DB (5) and MI (8) are writable!
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    const envModel = {
      view: 'environment' as const,
      id: 5,
      folder: 'Finance',
      name: 'Prod',
      createdBy: 'CONTOSO\\etl',
      created: '2026-10-21T14:05:06+00:00',
      variables: [{ name: 'Port', type: 'Int32', sensitive: false, value: '1433' }],
      truncated: false
    }
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: envModel, elapsedMs: 1 } })

    fixture.connect({
      ...connectionInfo('box-sql'),
      engineEdition: 3,
      authentication: { principal: { provider: 'sqlserver', authentication: 'sql', id: 'sa' } }
    })
    fixture.connect({
      ...connectionInfo('azure-ir'),
      engineEdition: 5,
      authentication: { principal: { provider: 'sqlserver', authentication: 'sql', id: 'ssisadmin' } }
    })

    const boxId = fixture.ssisProperties.open({
      connectionId: 'box-sql',
      kind: 'ssisEnvironment',
      label: 'Prod',
      ref: { type: 'object', object: { kind: 'ssisEnvironment', ssisFolder: 'Finance', name: 'Prod' } },
      lost: false
    } as never)
    const azureId = fixture.ssisProperties.open({
      connectionId: 'azure-ir',
      kind: 'ssisEnvironment',
      label: 'Prod',
      ref: { type: 'object', object: { kind: 'ssisEnvironment', ssisFolder: 'Finance', name: 'Prod' } },
      lost: false
    } as never)
    await settled()

    expect(fixture.ssisProperties.catalogReadOnly(boxId)).toContain('27123')
    expect(fixture.ssisProperties.canWriteCatalog(boxId)).toBe(false)
    expect(fixture.ssisProperties.catalogReadOnly(azureId)).toBeUndefined()
    expect(fixture.ssisProperties.canWriteCatalog(azureId)).toBe(true)

    fixture.api.executeSsis.mockResolvedValueOnce({
      ok: true,
      value: {
        steps: [
          { status: 'done', title: 'Create environment Prod_Copy' },
          { status: 'done', title: 'Create variable Port' }
        ],
        elapsedMs: 12
      }
    })
    await fixture.ssisProperties.runCatalogAction(azureId, {
      verb: 'cloneEnvironment',
      targetFolder: 'Finance',
      targetEnvironment: 'Prod_Copy',
      variables: [{ name: 'Port', dataType: 'Int32', sensitive: false, value: '1433' }]
    }, 'Clone environment')
    await settled()
    expect(fixture.ssisProperties.get(azureId)?.catalogEditor?.notice).toMatchObject({
      tone: 'success',
      steps: [
        { status: 'done', title: 'Create environment Prod_Copy' },
        { status: 'done', title: 'Create variable Port' }
      ]
    })

    // setScriptPreview is a strict no-op when called repeatedly with equal action/skipped values (#17).
    let notifications = 0
    const unsub = fixture.ssisProperties.subscribe(() => { notifications++ })
    const previewAction = { verb: 'createFolder' as const, folder: 'Finance' }
    fixture.ssisProperties.setScriptPreview(azureId, previewAction)
    expect(notifications).toBe(1)
    fixture.ssisProperties.setScriptPreview(azureId, { verb: 'createFolder', folder: 'Finance' })
    expect(notifications).toBe(1)
    unsub()

    // Deleting the currently open environment marks gone cleanly without calling describeSsis again (#11).
    const describeCallsBeforeDelete = fixture.api.describeSsis.mock.calls.length
    fixture.api.executeSsis.mockResolvedValueOnce({
      ok: true,
      value: { steps: [{ status: 'done', title: 'Delete the environment' }], elapsedMs: 5 }
    })
    await fixture.ssisProperties.runCatalogAction(azureId, { verb: 'deleteEnvironment', folder: 'Finance', environment: 'Prod' }, 'Delete environment Prod')
    await settled()
    expect(fixture.api.describeSsis.mock.calls.length).toBe(describeCallsBeforeDelete)
    expect(fixture.ssisProperties.get(azureId)?.gone).toBe(true)
    expect(fixture.ssisProperties.get(azureId)?.error).toBeUndefined()
  })

  it('refreshes Object Explorer on folder/environment writes, cancels in-flight writes on Stop/close/dispose, and exposes New Folder from the catalog node', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    const refreshed: [string, string][] = []
    fixture.ssisProperties.dispose()
    const svc = new SsisPropertiesService({
      api: fixture.api,
      documents: fixture.documents,
      files: fixture.files,
      connections: fixture.connections,
      notify: toast => { fixture.notifications.notify(toast) },
      refreshExplorer: (connectionId, verb) => { refreshed.push([connectionId, verb]) }
    })
    cleanups.push(() => svc.dispose())

    fixture.connect(connectionInfo('c1'))
    const envModel = {
      view: 'environment' as const,
      id: 1,
      folder: 'Finance',
      name: 'Prod',
      createdBy: 'CONTOSO\\etl',
      created: '2026-10-21T14:05:06+00:00',
      variables: [{ name: 'Port', type: 'Int32', sensitive: false, value: '1433' }],
      truncated: false
    }
    fixture.api.describeSsis.mockResolvedValue({ ok: true, value: { model: envModel, elapsedMs: 1 } })
    const docId = svc.open({
      id: 1,
      connectionId: 'c1',
      kind: 'ssisEnvironment',
      label: 'Prod',
      ref: { type: 'object', object: { kind: 'ssisEnvironment', ssisFolder: 'Finance', name: 'Prod' } },
      lost: false
    })
    await settled()

    // 1. Refresh callback fires on createFolder, createEnvironment, cloneEnvironment, deleteEnvironment.
    for (const [verb, action] of [
      ['createFolder', { verb: 'createFolder' as const, folder: 'Ops' }],
      ['createEnvironment', { verb: 'createEnvironment' as const, folder: 'Finance', environment: 'QA' }],
      ['cloneEnvironment', { verb: 'cloneEnvironment' as const, targetFolder: 'Finance', targetEnvironment: 'Stage', variables: [] }],
      ['deleteEnvironment', { verb: 'deleteEnvironment' as const, folder: 'Finance', environment: 'QA' }]
    ] as const) {
      fixture.api.executeSsis.mockResolvedValueOnce({ ok: true, value: { steps: [{ status: 'done', title: verb }], elapsedMs: 2 } })
      await svc.runCatalogAction(docId, action, verb)
      await settled()
    }
    expect(refreshed).toEqual([
      ['c1', 'createFolder'],
      ['c1', 'createEnvironment'],
      ['c1', 'cloneEnvironment'],
      ['c1', 'deleteEnvironment']
    ])

    // 2. Partial clone failure records partialCloneTarget and triggers explorer refresh.
    fixture.api.executeSsis.mockResolvedValueOnce({
      ok: true,
      value: {
        steps: [
          { status: 'done', title: 'Create environment PartialCopy' },
          { status: 'failed', title: 'Create variable Bad', message: 'Failed' }
        ],
        elapsedMs: 4,
        error: { code: 'SQL_ERROR', message: 'Failed at step 2', retryable: true }
      }
    })
    await svc.runCatalogAction(docId, {
      verb: 'cloneEnvironment',
      targetFolder: 'Finance',
      targetEnvironment: 'PartialCopy',
      variables: [{ name: 'Bad', dataType: 'String', sensitive: false, value: 'x' }]
    }, 'Clone environment')
    await settled()
    expect(svc.get(docId)?.catalogEditor?.notice?.partialCloneTarget).toEqual({ folder: 'Finance', environment: 'PartialCopy' })
    expect(refreshed.at(-1)).toEqual(['c1', 'cloneEnvironment'])

    // 3. In-flight catalog write can be stopped via stopCatalogAction (calls cancelSsis) and tab close cancels an in-flight write too.
    const inflight1 = deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>()
    fixture.api.executeSsis.mockReturnValueOnce(inflight1.promise)
    const run1 = svc.runCatalogAction(docId, {
      verb: 'cloneEnvironment',
      targetFolder: 'Finance',
      targetEnvironment: 'SlowCopy',
      variables: []
    }, 'Clone environment')
    expect(svc.canStopCatalogAction(docId)).toBe(true)
    const reqId1 = svc.get(docId)!.catalogEditor!.writing!.requestId
    svc.stopCatalogAction(docId)
    expect(fixture.api.cancelSsis).toHaveBeenCalledWith([reqId1])
    inflight1.resolve({ ok: true, value: { steps: [{ status: 'cancelled', title: 'Create environment SlowCopy' }], elapsedMs: 1, error: { code: 'CANCELLED', message: 'Canceled', retryable: true } } })
    await run1
    await settled()

    const inflight2 = deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>()
    fixture.api.executeSsis.mockReturnValueOnce(inflight2.promise)
    void svc.runCatalogAction(docId, {
      verb: 'cloneEnvironment',
      targetFolder: 'Finance',
      targetEnvironment: 'CloseCopy',
      variables: []
    }, 'Clone environment')
    const reqId2 = svc.get(docId)!.catalogEditor!.writing!.requestId
    fixture.documents.close(docId)
    expect(fixture.api.cancelSsis).toHaveBeenCalledWith([reqId2])
    inflight2.resolve({ ok: false, error: 'Canceled', code: 'CANCELLED' })

    // 3b. dispose() also cancels an in-flight write:<id> via cancelSsis.
    const docId2 = svc.open({
      id: 2,
      connectionId: 'c1',
      kind: 'ssisEnvironment',
      label: 'Prod',
      ref: { type: 'object', object: { kind: 'ssisEnvironment', ssisFolder: 'Finance', name: 'Prod' } },
      lost: false
    })
    await settled()
    const inflight3 = deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>()
    fixture.api.executeSsis.mockReturnValueOnce(inflight3.promise)
    void svc.runCatalogAction(docId2, {
      verb: 'cloneEnvironment',
      targetFolder: 'Finance',
      targetEnvironment: 'DisposeCopy',
      variables: []
    }, 'Clone environment')
    const reqId3 = svc.get(docId2)!.catalogEditor!.writing!.requestId
    svc.dispose()
    expect(fixture.api.cancelSsis).toHaveBeenCalledWith([reqId3])
    inflight3.resolve({ ok: false, error: 'Canceled', code: 'CANCELLED' })

    // 4. Context menus expose New Folder… on ssisCatalog (0 folders!), New Environment… on ssisFolder & ssisEnvironments,
    // Clone Environment… on ssisEnvironment, and Edit Parameter Binding… on ssisProject & ssisPackage.
    const catalogMenu = fixture.menus.resolve(menuForTarget.explorer, {
      kind: 'explorer',
      node: { id: 10, connectionId: 'c1', lost: false, kind: 'ssisCatalog', label: 'SSISDB', ref: { type: 'object', object: { kind: 'ssisCatalog', name: 'SSISDB' } } }
    })
    expect(catalogMenu.some(item => item.kind === 'command' && item.id === 'ssis.newFolder' && item.enabled)).toBe(true)

    const envsFolderMenu = fixture.menus.resolve(menuForTarget.explorer, {
      kind: 'explorer',
      node: { id: 11, connectionId: 'c1', lost: false, kind: 'folder', folder: 'ssisEnvironments', label: 'Environments', ref: { type: 'folder', owner: { kind: 'ssisFolder', name: 'Finance' }, folder: 'ssisEnvironments' } }
    })
    expect(envsFolderMenu.some(item => item.kind === 'command' && item.id === 'ssis.newEnvironment' && item.enabled)).toBe(true)

    const envMenu = fixture.menus.resolve(menuForTarget.explorer, {
      kind: 'explorer',
      node: { id: 12, connectionId: 'c1', lost: false, kind: 'ssisEnvironment', label: 'Prod', ref: { type: 'object', object: { kind: 'ssisEnvironment', ssisFolder: 'Finance', name: 'Prod' } } }
    })
    expect(envMenu.some(item => item.kind === 'command' && item.id === 'ssis.cloneEnvironment' && item.enabled)).toBe(true)

    const projMenu = fixture.menus.resolve(menuForTarget.explorer, {
      kind: 'explorer',
      node: { id: 13, connectionId: 'c1', lost: false, kind: 'ssisProject', label: 'Warehouse', ref: { type: 'object', object: { kind: 'ssisProject', ssisFolder: 'Finance', name: 'Warehouse' } } }
    })
    expect(projMenu.some(item => item.kind === 'command' && item.id === 'ssis.editParameterBinding' && item.enabled)).toBe(true)

    // Executing ssis.newFolder on the ssisCatalog node opens Catalog Properties with its New Folder panel active.
    await fixture.commands.execute('ssis.newFolder', {
      target: {
        kind: 'explorer',
        node: { id: 10, connectionId: 'c1', lost: false, kind: 'ssisCatalog', label: 'SSISDB', ref: { type: 'object', object: { kind: 'ssisCatalog', name: 'SSISDB' } } }
      }
    }, 'menu')
    const catalogDocs = Object.values(fixture.ssisCatalogProperties.getSnapshot().documents)
    expect(catalogDocs).toHaveLength(1)
    expect(catalogDocs[0].creatingFolder).toBe(true)
  })

  it('cancels CatalogPropertiesService.createFolder on disconnect and retarget and ignores late replies', async () => {
    const fixture = workbenchFixture()
    cleanups.push(() => fixture.dispose())
    fixture.api.push(readyBackend())
    fixture.ssisCatalogProperties.dispose()
    const catRefreshed: string[] = []
    const catToasts: string[] = []
    const catSvc = new CatalogPropertiesService({
      api: fixture.api,
      documents: fixture.documents,
      files: fixture.files,
      connections: fixture.connections,
      targetIdOf: () => 'same-server',
      notify: toast => { catToasts.push(toast.message) },
      refreshExplorer: connectionId => { catRefreshed.push(connectionId) }
    })
    cleanups.push(() => catSvc.dispose())
    fixture.api.describeSsis.mockResolvedValue({
      ok: true,
      value: {
        model: {
          view: 'catalog' as const,
          name: 'SSISDB',
          profile: {
            band: 17, cloud: false, hostPlatform: 'Windows' as const, auth: 'integrated' as const, rcsi: false,
            features: { customizedLoggingLevels: true, scaleOut: true, eventMessageGuid: true, executedCount: true, operationLogSize: true, checkSchemaVersion: true },
            roles: { sysadmin: true, admin: true, ssisAdmin: false, ssisLogreader: false }
          },
          folders: 0,
          properties: [{ name: 'RETENTION_WINDOW', value: '365' }],
          truncated: false
        },
        revision: 'a'.repeat(64),
        elapsedMs: 1
      }
    })
    fixture.connect(connectionInfo('c1'))
    const catNode = { id: 10, connectionId: 'c1', lost: false, kind: 'ssisCatalog' as const, label: 'SSISDB', ref: { type: 'object' as const, object: { kind: 'ssisCatalog' as const, name: 'SSISDB' } } }
    const catDocId = catSvc.openNewFolder(catNode)
    await settled()

    // Disconnect while createFolder is in flight -> cancels folder:<id>, clears creatingFolderBusy, ignores late reply.
    const catInflight1 = deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>()
    fixture.api.executeSsis.mockReturnValueOnce(catInflight1.promise)
    const createPromise1 = catSvc.createFolder(catDocId, 'FirstFolder')
    expect(catSvc.get(catDocId)?.creatingFolderBusy).toBe(true)
    const folderReqId1 = fixture.api.executeSsis.mock.calls.at(-1)![0].requestId
    fixture.connections.remove('c1')
    expect(fixture.api.cancelSsis).toHaveBeenCalledWith([folderReqId1])
    expect(catSvc.get(catDocId)?.creatingFolderBusy).toBeUndefined()
    catInflight1.resolve({ ok: true, value: { steps: [{ status: 'done', title: 'Create the folder' }], elapsedMs: 2 } })
    expect(await createPromise1).toBe(false)
    expect(catRefreshed).toEqual([])
    expect(catToasts).toEqual([])

    // Reconnect on c2 and retarget to c3 while a second createFolder is in flight -> cancels folder:<id>, clears creatingFolderBusy, ignores late reply.
    fixture.connect(connectionInfo('c2'))
    fixture.documents.update(catDocId, { connectionId: 'c2' })
    await settled()
    catSvc.setCreatingFolder(catDocId, true)
    const catInflight2 = deferred<Awaited<ReturnType<typeof fixture.api.executeSsis>>>()
    fixture.api.executeSsis.mockReturnValueOnce(catInflight2.promise)
    const createPromise2 = catSvc.createFolder(catDocId, 'RetargetFolder')
    expect(catSvc.get(catDocId)?.creatingFolderBusy).toBe(true)
    const folderReqId2 = fixture.api.executeSsis.mock.calls.at(-1)![0].requestId
    fixture.connect(connectionInfo('c3'))
    fixture.documents.update(catDocId, { connectionId: 'c3' })
    expect(fixture.api.cancelSsis).toHaveBeenCalledWith([folderReqId2])
    expect(catSvc.get(catDocId)?.creatingFolderBusy).toBeUndefined()
    catInflight2.resolve({ ok: true, value: { steps: [{ status: 'done', title: 'Create the folder' }], elapsedMs: 2 } })
    expect(await createPromise2).toBe(false)
    expect(catRefreshed).toEqual([])
    expect(catToasts).toEqual([])
  })
})
