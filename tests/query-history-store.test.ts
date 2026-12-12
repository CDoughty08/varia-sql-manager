import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryHistoryKeyStore, queryHistoryKeyFile } from '../src/main/query-history-key'
import { openHistoryEnvelope, QueryHistoryStore, sealHistoryEnvelope } from '../src/main/query-history-store'
import { lockedCipher, testCipher } from '../src/main/secret-cipher'
import { queryHistoryLimits, redactCredentialDdl } from '../src/shared/query-history'

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'varia-qh-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('credential-bearing DDL redaction', () => {
  it('redacts passwords and secrets across SQL Server DDL statements while preserving comments and regular queries', () => {
    const cases = [
      {
        sql: "CREATE LOGIN [app_user] WITH PASSWORD = 'SuperSecret123!', CHECK_POLICY = ON;",
        secret: 'SuperSecret123!'
      },
      {
        sql: "ALTER LOGIN [app_user] WITH PASSWORD = N'NewPass99!' OLD_PASSWORD = 'OldPass88!';",
        secret: 'NewPass99!',
        secondSecret: 'OldPass88!'
      },
      {
        sql: "CREATE CREDENTIAL [azure_cred] WITH IDENTITY = 'svc-account', SECRET = 'TopSecretTokenValue';",
        secret: 'TopSecretTokenValue',
        keep: 'svc-account'
      },
      {
        sql: "CREATE MASTER KEY ENCRYPTION BY PASSWORD = 'MasterKeyPassword!';",
        secret: 'MasterKeyPassword!'
      },
      {
        sql: "OPEN MASTER KEY DECRYPTION BY PASSWORD = 'MasterKeyPassword!';",
        secret: 'MasterKeyPassword!'
      },
      {
        sql: "CREATE SYMMETRIC KEY [sym1] WITH ALGORITHM = AES_256 ENCRYPTION BY PASSWORD = 'SymKeySecret!';",
        secret: 'SymKeySecret!'
      },
      {
        sql: "CREATE CERTIFICATE [cert1] WITH PRIVATE KEY (DECRYPTION BY PASSWORD = 'DecSecret!', ENCRYPTION BY PASSWORD = 'EncSecret!');",
        secret: 'DecSecret!',
        secondSecret: 'EncSecret!'
      },
      {
        sql: "ALTER USER app_user IDENTIFIED BY 'MyIdentSecret!';",
        secret: 'MyIdentSecret!'
      }
    ]
    for (const item of cases) {
      const result = redactCredentialDdl(item.sql, 'sqlserver')
      expect(result.redacted, item.sql).toBe(true)
      expect(result.sqlText, item.sql).not.toContain(item.secret)
      if (item.secondSecret) expect(result.sqlText, item.sql).not.toContain(item.secondSecret)
      if (item.keep) expect(result.sqlText, item.sql).toContain(item.keep)
      expect(result.sqlText, item.sql).toContain("'***REDACTED***'")
    }
  })

  it('does not falsely redact comments, non-credential strings, or ordinary SELECT queries', () => {
    const tsql = "-- CREATE LOGIN foo WITH PASSWORD = 'commented'\n/* SECRET = 'block-commented' */\nSELECT 'PASSWORD = literal' AS note, u.Name FROM dbo.Users u WHERE u.Status = 'Active';"
    const res = redactCredentialDdl(tsql, 'sqlserver')
    expect(res.redacted).toBe(false)
    expect(res.sqlText).toBe(tsql)

    const bq = "# SECRET = 'bq-comment'\nSELECT 'ok' AS status FROM `proj.ds.events` WHERE region = 'us';"
    const bqRes = redactCredentialDdl(bq, 'bigquery')
    expect(bqRes.redacted).toBe(false)
    expect(bqRes.sqlText).toBe(bq)
  })

  it('redacts @variable/bracketed params, positional & named sp_password/sp_addlogin/sp_addlinkedsrvlogin, passphrase functions, hex passwords, and OPENROWSET connection strings (C3)', () => {
    const cases: { sql: string; secrets: string[]; keep?: string[] }[] = [
      {
        sql: "EXEC sp_password @loginame = 'sa', @old = 'OldPass1!', @new = 'NewPass2!';",
        secrets: ['OldPass1!', 'NewPass2!'],
        keep: ['sa']
      },
      {
        sql: "EXEC [dbo].[sp_password] 'PosOld1!', 'PosNew2!', 'sa_user';",
        secrets: ['PosOld1!', 'PosNew2!'],
        keep: ['sa_user']
      },
      {
        sql: "EXEC sp_addlogin 'bob_user', 'BobSecret1!';",
        secrets: ['BobSecret1!'],
        keep: ['bob_user']
      },
      {
        sql: "EXEC sp_addlogin @loginame = 'bob_user', @passwd = 'BobNamed2!';",
        secrets: ['BobNamed2!'],
        keep: ['bob_user']
      },
      {
        sql: "EXEC sp_addlinkedsrvlogin 'LNK1', 'false', NULL, 'rmt_user', 'LinkedPos1!';",
        secrets: ['LinkedPos1!'],
        keep: ['LNK1', 'rmt_user']
      },
      {
        sql: "EXEC sp_addlinkedsrvlogin @rmtsrvname = 'LNK1', @rmtpassword = 'LinkedNamed2!';",
        secrets: ['LinkedNamed2!'],
        keep: ['LNK1']
      },
      {
        sql: "SELECT ENCRYPTBYPASSPHRASE('EncPhrase1!', 'hello'), DECRYPTBYPASSPHRASE('DecPhrase2!', @bin), PWDENCRYPT('PwdEnc3!'), PWDCOMPARE('PwdCmp4!', @hash);",
        secrets: ['EncPhrase1!', 'DecPhrase2!', 'PwdEnc3!', 'PwdCmp4!'],
        keep: ['hello']
      },
      {
        sql: 'CREATE LOGIN [hex_user] WITH PASSWORD = 0x0200AABBCCDD11223344 HASHED;',
        secrets: ['0x0200AABBCCDD11223344'],
        keep: ['hex_user']
      },
      {
        sql: "BACKUP DATABASE Sales TO DISK = 'x.bak' WITH MEDIAPASSWORD = 'MediaSec1!';",
        secrets: ['MediaSec1!'],
        keep: ['x.bak']
      },
      {
        sql: "SET @p = PASSPHRASE = 'StandPass1!'; ALTER EXTERNAL DATA SOURCE s WITH (IDENTITY_VALUE = 'IdVal2!', API_KEY = 'ApiKey3!', AUTH_TOKEN = 'AuthTok4!', ACCESS_TOKEN = 'AccTok5!');",
        secrets: ['StandPass1!', 'IdVal2!', 'ApiKey3!', 'AuthTok4!', 'AccTok5!']
      },
      {
        sql: "SELECT * FROM OPENROWSET('MSOLEDBSQL', 'Server=sql1;Uid=app;Password=ConnSecret1!;Encrypt=yes', 'SELECT 1');",
        secrets: ['ConnSecret1!'],
        keep: ['Server=sql1', 'Uid=app']
      },
      {
        sql: "SELECT * FROM OPENDATASOURCE('MSOLEDBSQL', 'Data Source=sql2;User ID=u;Pwd=ConnSecret2!;').db.dbo.t;",
        secrets: ['ConnSecret2!'],
        keep: ['Data Source=sql2']
      },
      {
        sql: "EXEC sp_addlinkedserver @server = 'S', @provstr = 'Provider=MSOLEDBSQL;Uid=u;Password=ProvSecret3!';",
        secrets: ['ProvSecret3!'],
        keep: ['Provider=MSOLEDBSQL']
      },
      {
        sql: "SELECT * FROM OPENROWSET('MSOLEDBSQL', 'Server=sql3;Uid=u;Password=My''Secret!;Encrypt=yes', 'SELECT 1');",
        secrets: ["My''Secret!", 'Secret!'],
        keep: ['Server=sql3', 'Encrypt=yes']
      },
      {
        sql: "SELECT * FROM OPENROWSET('MSOLEDBSQL', 'Server=sql4;Uid=u;Password=''MySecret'';Encrypt=yes', 'SELECT 1');",
        secrets: ['MySecret'],
        keep: ['Server=sql4', 'Encrypt=yes']
      },
      {
        sql: "SELECT * FROM OPENROWSET('MSOLEDBSQL', 'Server=sql5;Uid=u;Password=''semi;colon'';Encrypt=yes', 'SELECT 1');",
        secrets: ['semi;colon', 'colon'],
        keep: ['Server=sql5', 'Encrypt=yes']
      }
    ]
    for (const item of cases) {
      const result = redactCredentialDdl(item.sql, 'sqlserver')
      expect(result.redacted, item.sql).toBe(true)
      for (const secret of item.secrets) {
        expect(result.sqlText, `${item.sql} leaked ${secret}`).not.toContain(secret)
      }
      for (const keep of item.keep ?? []) {
        expect(result.sqlText, `${item.sql} lost ${keep}`).toContain(keep)
      }
    }
  })
})

describe('QueryHistoryStore encrypted persistence & security', () => {
  it('stores index and per-entry payloads strictly AES-256-GCM encrypted with zero plaintext SQL on disk and reloads across instances', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    const keyStore = new QueryHistoryKeyStore(keyPath, testCipher())
    const store = new QueryHistoryStore(historyDir, keyStore)

    const markerSql = "SELECT 'UNIQUE_PLAINTEXT_MARKER_42', OrderId FROM SalesDB.dbo.SecretOrders WHERE CustomerName = 'AcmeCorpUnique';"
    const recorded = await store.record({
      sqlText: markerSql,
      dialect: 'sqlserver',
      server: 'PROD-SQL-UNIQUE-01',
      database: 'SalesDBUnique',
      environment: 'Production',
      status: 'succeeded',
      durationMs: 142,
      rowCount: 84
    })
    expect(recorded).not.toBeNull()
    expect(recorded!.redacted).toBe(false)

    // Inspect raw bytes of every file on disk: zero plaintext SQL, preview, server, or database strings!
    const indexRaw = await readFile(join(historyDir, 'index.bin'))
    const entryRaw = await readFile(join(historyDir, 'entries', `${recorded!.id}.bin`))
    const keyRaw = await readFile(keyPath)
    for (const raw of [indexRaw, entryRaw, keyRaw]) {
      const latin1 = raw.toString('latin1')
      expect(latin1).not.toContain('UNIQUE_PLAINTEXT_MARKER_42')
      expect(latin1).not.toContain('AcmeCorpUnique')
      expect(latin1).not.toContain('PROD-SQL-UNIQUE-01')
      expect(latin1).not.toContain('SalesDBUnique')
    }

    // Reopen fresh store instance and verify decryption works end-to-end
    const reloaded = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    const listed = await reloaded.list()
    expect(listed.status.persistenceMode).toBe('encrypted')
    expect(listed.entries).toHaveLength(1)
    expect(listed.entries[0]!.id).toBe(recorded!.id)
    expect(listed.entries[0]!.server).toBe('PROD-SQL-UNIQUE-01')
    const fetched = await reloaded.get(recorded!.id)
    expect(fetched?.sqlText).toBe(markerSql)
  })

  it('uses fresh random IVs and rejects tampered ciphertext or swapped AAD/entryId files', async () => {
    const key = Buffer.alloc(32, 0x3b)
    const payload = Buffer.from('SELECT 1;', 'utf8')
    const idA = '11111111-1111-4111-8111-111111111111'
    const idB = '22222222-2222-4222-8222-222222222222'
    const env1 = sealHistoryEnvelope(payload, key, idA)
    const env2 = sealHistoryEnvelope(payload, key, idA)
    expect(env1.equals(env2)).toBe(false)
    expect(openHistoryEnvelope(env1, key, idA, 1024).toString('utf8')).toBe('SELECT 1;')

    // Wrong AAD (file swap attack) must fail authentication
    expect(() => openHistoryEnvelope(env1, key, idB, 1024)).toThrow()

    // Tampered ciphertext byte must fail authentication
    const tampered = Buffer.from(env1)
    tampered[tampered.length - 1] ^= 0xff
    expect(() => openHistoryEnvelope(tampered, key, idA, 1024)).toThrow()

    // Decompression bomb guard: payload larger than maxOutputLength must throw
    const large = Buffer.from('A'.repeat(20_000), 'utf8')
    const largeEnv = sealHistoryEnvelope(large, key, idA)
    expect(() => openHistoryEnvelope(largeEnv, key, idA, 4096)).toThrow()
    expect(openHistoryEnvelope(largeEnv, key, idA, 32_768).length).toBe(20_000)
  })

  it('stores full 1,000,000-character SQL without truncation and rejects scripts above maxSqlChars', async () => {
    const root = await makeTempDir()
    const store = new QueryHistoryStore(join(root, 'query-history'), new QueryHistoryKeyStore(join(root, queryHistoryKeyFile), testCipher()))
    const prefix = 'SELECT /* start */ '
    const suffix = ' /* end_marker_1m */;'
    const body = '1 + '.repeat(Math.floor((queryHistoryLimits.maxSqlChars - prefix.length - suffix.length) / 4))
    const oneMillion = (prefix + body + suffix).padEnd(queryHistoryLimits.maxSqlChars, ' ')
    expect(oneMillion.length).toBe(queryHistoryLimits.maxSqlChars)

    const entry = await store.record({
      sqlText: oneMillion,
      dialect: 'sqlserver',
      server: 'SQL-01',
      status: 'succeeded',
      durationMs: 50
    })
    expect(entry).not.toBeNull()
    expect(entry!.charCount).toBe(queryHistoryLimits.maxSqlChars)
    const loaded = await store.get(entry!.id)
    expect(loaded?.sqlText.length).toBe(queryHistoryLimits.maxSqlChars)
    expect(loaded?.sqlText).toBe(oneMillion)

    await expect(store.record({
      sqlText: oneMillion + 'x',
      dialect: 'sqlserver',
      server: 'SQL-01',
      status: 'succeeded',
      durationMs: 10
    })).rejects.toThrow()
  })

  it('enforces maxEntries and maxPayloadBytes ring buffers, preserves pinned entries, and deletes evicted and orphan .bin files', async () => {
    const root = await makeTempDir()
    const historyDir = join(root, 'query-history')
    let clock = 1_700_000_000_000
    const keyStore = new QueryHistoryKeyStore(join(root, queryHistoryKeyFile), testCipher())
    const store = new QueryHistoryStore(historyDir, keyStore, {
      now: () => (clock += 1000),
      testCaps: { maxEntries: 3, maxPayloadBytes: 600 }
    })

    const e1 = (await store.record({ sqlText: 'SELECT 1 -- ' + 'a'.repeat(120), dialect: 'sqlserver', server: 'S1', status: 'succeeded', durationMs: 10 }))!
    await store.togglePin({ entryId: e1.id, pinned: true })
    const e2 = (await store.record({ sqlText: 'SELECT 2 -- ' + 'b'.repeat(120), dialect: 'sqlserver', server: 'S1', status: 'succeeded', durationMs: 10 }))!
    const e3 = (await store.record({ sqlText: 'SELECT 3 -- ' + 'c'.repeat(120), dialect: 'sqlserver', server: 'S1', status: 'succeeded', durationMs: 10 }))!
    // Adding e4 exceeds maxEntries=3; e1 is pinned so e2 (oldest unpinned) must be evicted!
    const e4 = (await store.record({ sqlText: 'SELECT 4 -- ' + 'd'.repeat(120), dialect: 'sqlserver', server: 'S1', status: 'succeeded', durationMs: 10 }))!

    const listed = await store.list()
    expect(listed.entries.map(item => item.id)).toEqual([e4.id, e3.id, e1.id])
    const entryFiles = await readdir(join(historyDir, 'entries'))
    expect(entryFiles.sort()).toEqual([`${e1.id}.bin`, `${e3.id}.bin`, `${e4.id}.bin`].sort())
    expect(await store.get(e2.id)).toBeNull()

    // Adding a larger e5 triggers maxPayloadBytes=600 eviction while preserving pinned e1
    const e5 = (await store.record({ sqlText: 'SELECT 5 -- ' + 'e'.repeat(350), dialect: 'sqlserver', server: 'S1', status: 'succeeded', durationMs: 10 }))!
    const afterBytes = await store.list()
    expect(afterBytes.entries.some(item => item.id === e1.id)).toBe(true)
    expect(afterBytes.entries.some(item => item.id === e5.id)).toBe(true)
    expect(afterBytes.status.totalPayloadBytes).toBeLessThanOrEqual(600)

    // Plant an orphan .bin file and verify fresh reload cleans it up
    const orphanId = '99999999-9999-4999-8999-999999999999'
    await writeFile(join(historyDir, 'entries', `${orphanId}.bin`), Buffer.from('orphan'))
    const reloaded = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(join(root, queryHistoryKeyFile), testCipher()), {
      testCaps: { maxEntries: 3, maxPayloadBytes: 600 }
    })
    await reloaded.list()
    const filesAfterClean = await readdir(join(historyDir, 'entries'))
    expect(filesAfterClean).not.toContain(`${orphanId}.bin`)
  })

  it('falls back to in-memory-only mode with ZERO disk writes when OS encryption is unavailable or profilePathsRefused is true', async () => {
    for (const scenario of [
      { name: 'no-keyring', cipher: lockedCipher('no-keyring'), pathsRefused: false, expectedReason: 'no-keyring' },
      { name: 'unknown-backend', cipher: lockedCipher('unknown-backend'), pathsRefused: false, expectedReason: 'unknown-backend' },
      { name: 'profile-refused', cipher: testCipher(), pathsRefused: true, expectedReason: 'profile-refused' }
    ] as const) {
      const root = await makeTempDir()
      const keyPath = join(root, queryHistoryKeyFile)
      const historyDir = join(root, 'query-history')
      const keyStore = new QueryHistoryKeyStore(keyPath, scenario.cipher, { pathsRefused: scenario.pathsRefused })
      const store = new QueryHistoryStore(historyDir, keyStore, { pathsRefused: scenario.pathsRefused })

      const recorded = await store.record({
        sqlText: 'SELECT 12345 AS in_memory_only;',
        dialect: 'bigquery',
        server: 'analytics-prod',
        database: 'core_ds',
        status: 'succeeded',
        durationMs: 25
      })
      expect(recorded, scenario.name).not.toBeNull()
      const status = await store.status()
      expect(status.persistenceMode, scenario.name).toBe('memory-only')
      expect(status.persistenceReason, scenario.name).toBe(scenario.expectedReason)
      expect((await store.get(recorded!.id))?.sqlText, scenario.name).toBe('SELECT 12345 AS in_memory_only;')

      // ZERO files or directories written anywhere under root
      const rootEntries = await readdir(root)
      expect(rootEntries, scenario.name).toEqual([])
    }
  })

  it('rejects path traversal and malformed entryId values on get, togglePin, and delete', async () => {
    const root = await makeTempDir()
    const store = new QueryHistoryStore(join(root, 'query-history'), new QueryHistoryKeyStore(join(root, queryHistoryKeyFile), testCipher()))
    for (const badId of ['../index.bin', '..\\index.bin', '../../etc/passwd', 'not-a-uuid', '11111111-1111-4111-8111-11111111111A']) {
      await expect(store.get(badId), badId).rejects.toThrow()
      await expect(store.delete(badId), badId).rejects.toThrow()
      await expect(store.togglePin({ entryId: badId }), badId).rejects.toThrow()
    }
  })

  it('redacts credential DDL before storing preview and payload, and supports lazy full-text search beyond preview length', async () => {
    const root = await makeTempDir()
    const store = new QueryHistoryStore(join(root, 'query-history'), new QueryHistoryKeyStore(join(root, queryHistoryKeyFile), testCipher()))
    const credEntry = (await store.record({
      sqlText: "CREATE LOGIN [svc_etl] WITH PASSWORD = 'VerySecretPassword999!';",
      dialect: 'sqlserver',
      server: 'SQL-PROD',
      status: 'succeeded',
      durationMs: 15
    }))!
    expect(credEntry.redacted).toBe(true)
    expect(credEntry.preview).not.toContain('VerySecretPassword999!')
    expect(credEntry.preview).toContain("'***REDACTED***'")
    const credFull = await store.get(credEntry.id)
    expect(credFull?.sqlText).not.toContain('VerySecretPassword999!')

    // Long query where search needle appears only after char 400 (past previewChars=240)
    const longSql = `SELECT ${'a, '.repeat(160)} DeepNeedleTokenXYZ FROM dbo.WideTable;`
    const longEntry = (await store.record({
      sqlText: longSql,
      dialect: 'sqlserver',
      server: 'SQL-PROD',
      status: 'succeeded',
      durationMs: 80
    }))!
    expect(longEntry.preview).not.toContain('DeepNeedleTokenXYZ')
    const found = await store.list({ search: 'deepneedletokenxyz' })
    expect(found.entries.map(item => item.id)).toEqual([longEntry.id])
  })

  it('allows redaction expansion past 1,000,000 chars and salvages/quarantines corrupt index.bin without deleting entry blobs (C1)', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    const keyStore = new QueryHistoryKeyStore(keyPath, testCipher())
    const store = new QueryHistoryStore(historyDir, keyStore)

    // 999,995-char SQL whose `'x'` expands to `'***REDACTED***'` (+13 chars -> 1,000,008 chars)
    const head = "CREATE LOGIN [big] WITH PASSWORD = 'x'; -- "
    const expandedSql = head + 'a'.repeat(999_995 - head.length)
    expect(expandedSql.length).toBe(999_995)

    const recorded = (await store.record({
      sqlText: expandedSql,
      dialect: 'sqlserver',
      server: 'SQL-BIG',
      status: 'succeeded',
      durationMs: 30
    }))!
    expect(recorded.redacted).toBe(true)
    expect(recorded.charCount).toBeGreaterThan(queryHistoryLimits.maxSqlChars)

    // Reload cleanly from disk
    const reloaded = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    const listed = await reloaded.list()
    expect(listed.entries).toHaveLength(1)
    expect(listed.entries[0]!.id).toBe(recorded.id)
    expect((await reloaded.get(recorded.id))?.sqlText).toContain("'***REDACTED***'")

    // Partially corrupt index.bin (1 valid entry + 1 malformed entry): salvage valid, quarantine index.bin, preserve blobs!
    const key = await new QueryHistoryKeyStore(keyPath, testCipher()).key()
    if (key.kind !== 'key') throw new Error('expected encrypted key')
    const partialPayload = Buffer.from(JSON.stringify({ version: 1, entries: [recorded, { id: 'bad-id', invalid: true }] }), 'utf8')
    await writeFile(join(historyDir, 'index.bin'), sealHistoryEnvelope(partialPayload, key.key, 'index'))

    const salvagedStore = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    const salvagedList = await salvagedStore.list()
    expect(salvagedList.entries).toHaveLength(1)
    expect(salvagedList.entries[0]!.id).toBe(recorded.id)
    const dirNames = await readdir(historyDir)
    expect(dirNames.some(name => name.startsWith('index.bin.invalid-'))).toBe(true)
    const entryFilesAfterPartial = await readdir(join(historyDir, 'entries'))
    expect(entryFilesAfterPartial).toContain(`${recorded.id}.bin`)

    // R2-L1: Salvaged index was persisted immediately so a fresh restart with zero writes still sees the salvaged entry!
    const restartAfterSalvage = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    const restartList = await restartAfterSalvage.list()
    expect(restartList.entries).toHaveLength(1)
    expect(restartList.entries[0]!.id).toBe(recorded.id)

    // Fully tampered index.bin: quarantine and NEVER delete existing entry .bin blobs
    await writeFile(join(historyDir, 'index.bin'), Buffer.from('NOT_A_VALID_ENVELOPE'))
    const corruptStore = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    const corruptList = await corruptStore.list()
    expect(corruptList.entries).toEqual([])
    const entryFilesAfterCorrupt = await readdir(join(historyDir, 'entries'))
    expect(entryFilesAfterCorrupt).toContain(`${recorded.id}.bin`)
  })

  it('defers key initialization when configure() runs before the store is initialized (C2)', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    const keyStore = new QueryHistoryKeyStore(keyPath, testCipher())
    const keySpy = vi.spyOn(keyStore, 'key')
    const store = new QueryHistoryStore(historyDir, keyStore)

    await store.configure({ maxEntries: 250, maxPayloadBytes: 32 * 1024 * 1024 })
    expect(keySpy).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])
  })

  it('supports concurrent non-blocking full-text search, handles pinned budget saturation, sweeps root temp files, and sanitizes storage errors (H5, H6, M8, L1, L2)', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    const store = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      testCaps: { maxEntries: 2, maxPayloadBytes: 2048 }
    })

    const a = (await store.record({ sqlText: `SELECT ${'x, '.repeat(120)} AlphaNeedle;`, dialect: 'sqlserver', server: 'S1', status: 'succeeded', durationMs: 5 }))!
    const b = (await store.record({ sqlText: `SELECT ${'y, '.repeat(120)} BetaNeedle;`, dialect: 'sqlserver', server: 'S1', status: 'succeeded', durationMs: 5 }))!
    // Concurrent searches and get run cleanly without deadlock
    const [searchA, searchB, fetchedA] = await Promise.all([
      store.list({ search: 'alphaneedle' }),
      store.list({ search: 'betaneedle' }),
      store.get(a.id)
    ])
    expect(searchB.entries.map(item => item.id)).toEqual([b.id])
    expect(searchA.entries.every(item => item.id === a.id)).toBe(true)
    expect(fetchedA?.sqlText).toContain('AlphaNeedle')

    // Sweep stale .varia-*.tmp files in root historyDir too (L1)
    const staleTmp = `.varia-${'11111111-1111-4111-8111-111111111111'}.tmp`
    await writeFile(join(historyDir, staleTmp), Buffer.from('temp'))
    const reloaded = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      testCaps: { maxEntries: 2, maxPayloadBytes: 2048 }
    })
    await reloaded.list()
    expect(await readdir(historyDir)).not.toContain(staleTmp)

    // Pin both entries to saturate maxEntries=2: recording a 3rd entry returns null, leaves no orphan blob, and sets pinnedBudgetFull (L2)
    await reloaded.togglePin({ entryId: a.id, pinned: true })
    await reloaded.togglePin({ entryId: b.id, pinned: true })
    const overflow = await reloaded.record({ sqlText: 'SELECT 999;', dialect: 'sqlserver', server: 'S1', status: 'succeeded', durationMs: 5 })
    expect(overflow).toBeNull()
    expect((await reloaded.status()).pinnedBudgetFull).toBe(true)
    expect((await readdir(join(historyDir, 'entries'))).sort()).toEqual([`${a.id}.bin`, `${b.id}.bin`].sort())

    // Non-directory at storage path is rejected cleanly with sanitized error message (H6, M8)
    const badRoot = await makeTempDir()
    const badPath = join(badRoot, 'not-a-dir')
    await writeFile(badPath, 'file-blocking-dir')
    const badStore = new QueryHistoryStore(badPath, new QueryHistoryKeyStore(join(badRoot, queryHistoryKeyFile), testCipher()))
    let caughtMessage = ''
    try {
      await badStore.record({ sqlText: 'SELECT 1;', dialect: 'sqlserver', server: 'S1', status: 'succeeded', durationMs: 1 })
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error)
    }
    expect(caughtMessage).toBe('Query history storage location is not a regular directory.')
    expect(caughtMessage).not.toContain(badRoot)
  })
})
