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
      },
      // PR #957 review #4: dynamic SQL, OPENROWSET positional user;password, CONNECTION_OPTIONS, approle & change_users_login procs
      {
        sql: "EXEC('CREATE LOGIN x WITH PASSWORD = ''DynPass1!''')",
        secrets: ['DynPass1!'],
        keep: ['CREATE LOGIN x']
      },
      {
        sql: "EXECUTE('CREATE LOGIN y WITH PASSWORD = ''DynPass2!''')",
        secrets: ['DynPass2!'],
        keep: ['CREATE LOGIN y']
      },
      {
        sql: "EXEC('EXEC(''CREATE LOGIN z WITH PASSWORD = ''''NestedPass3!'''''')')",
        secrets: ['NestedPass3!'],
        keep: ['CREATE LOGIN z']
      },
      {
        sql: "EXEC sp_executesql N'ALTER LOGIN sa WITH PASSWORD = ''ExecSqlPass4!'''",
        secrets: ['ExecSqlPass4!'],
        keep: ['ALTER LOGIN sa']
      },
      {
        sql: "EXEC [sys].[sp_executesql] @stmt = N'CREATE LOGIN w WITH PASSWORD = ''NamedStmtPass5!'''",
        secrets: ['NamedStmtPass5!'],
        keep: ['CREATE LOGIN w']
      },
      {
        sql: "SELECT * FROM OPENROWSET('SQLNCLI', 'x'; 'user'; 'PosRowsetPass6!', 'select 1')",
        secrets: ['PosRowsetPass6!'],
        keep: ["'SQLNCLI'", "'x'", "'user'", "'select 1'"]
      },
      {
        sql: "CREATE EXTERNAL DATA SOURCE ds WITH (LOCATION = 'sqlserver://host', CONNECTION_OPTIONS='Pwd=ConnOptPass7!;Encrypt=yes');",
        secrets: ['ConnOptPass7!'],
        keep: ['CONNECTION_OPTIONS=', 'Encrypt=yes']
      },
      {
        sql: "EXEC sp_setapprole 'finance_role', 'SetAppPass8!'",
        secrets: ['SetAppPass8!'],
        keep: ['finance_role']
      },
      {
        sql: "EXEC sp_setapprole @rolename = 'finance_role', @password = 'SetAppNamed9!'",
        secrets: ['SetAppNamed9!'],
        keep: ['finance_role']
      },
      {
        sql: "EXEC sp_addapprole 'sales_role', 'AddAppPass10!'",
        secrets: ['AddAppPass10!'],
        keep: ['sales_role']
      },
      {
        sql: "EXEC sp_approlepassword 'sales_role', 'ChgAppPass11!'",
        secrets: ['ChgAppPass11!'],
        keep: ['sales_role']
      },
      {
        sql: "EXEC sp_approlepassword @rolename = 'sales_role', @newpwd = 'ChgAppNamed12!'",
        secrets: ['ChgAppNamed12!'],
        keep: ['sales_role']
      },
      {
        sql: "EXEC sp_change_users_login 'Auto_Fix', 'orphan_u', NULL, 'ChangeLoginPass13!'",
        secrets: ['ChangeLoginPass13!'],
        keep: ['Auto_Fix', 'orphan_u']
      },
      {
        sql: "EXEC sp_change_users_login @Action = 'Auto_Fix', @UserNamePattern = 'orphan_u', @Password = 'ChangeLoginNamed14!'",
        secrets: ['ChangeLoginNamed14!'],
        keep: ['Auto_Fix', 'orphan_u']
      },
      // Round 1 findings #11 & #14: sp_setapprole `{ encrypt N'...' }` and named param spanning newline before '='
      {
        sql: "EXEC sp_setapprole 'finance_role', { encrypt N'EncryptAppPass15!' }",
        secrets: ['EncryptAppPass15!'],
        keep: ['finance_role']
      },
      {
        sql: "EXEC sp_setapprole @rolename = 'finance_role', @password = { encrypt N'EncryptNamedPass16!' }",
        secrets: ['EncryptNamedPass16!'],
        keep: ['finance_role']
      },
      {
        sql: "EXEC sp_password @old\n= 'NewlineOld17!', @new\n= 'NewlineNew18!', @loginame = 'sa'",
        secrets: ['NewlineOld17!', 'NewlineNew18!'],
        keep: ['sa']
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

    // Benign dynamic SQL must not be flagged as redacted
    const benignExec = "EXEC('SELECT ''hello'' AS greeting')"
    const benignRes = redactCredentialDdl(benignExec, 'sqlserver')
    expect(benignRes.redacted).toBe(false)
    expect(benignRes.sqlText).toBe(benignExec)

    // Round 1 finding #4: BigQuery EXECUTE IMMEDIATE with escaped quotes, \n preservation, raw & 2-char prefixed literals
    const bqEscaped = "EXECUTE IMMEDIATE 'ALTER USER u IDENTIFIED BY \\'BqSecret1!\\'\\nSELECT \\'ok\\''"
    const bqEscapedRes = redactCredentialDdl(bqEscaped, 'bigquery')
    expect(bqEscapedRes.redacted).toBe(true)
    expect(bqEscapedRes.sqlText).not.toContain('BqSecret1!')
    expect(bqEscapedRes.sqlText).toContain("\\'***REDACTED***\\'")
    expect(bqEscapedRes.sqlText).toContain('\\n')
    expect(bqEscapedRes.sqlText).not.toContain('\\\\n')

    const bqRaw = `EXECUTE IMMEDIATE r"ALTER USER u IDENTIFIED BY 'BqRawSecret2!'\\nSELECT 1"`
    const bqRawRes = redactCredentialDdl(bqRaw, 'bigquery')
    expect(bqRawRes.redacted).toBe(true)
    expect(bqRawRes.sqlText).not.toContain('BqRawSecret2!')
    expect(bqRawRes.sqlText).toContain("'***REDACTED***'")
    expect(bqRawRes.sqlText).toContain('\\n')

    const bqRawBytes = `EXECUTE IMMEDIATE rb"""ALTER USER u IDENTIFIED BY 'BqRbSecret3!'"""`
    const bqRawBytesRes = redactCredentialDdl(bqRawBytes, 'bigquery')
    expect(bqRawBytesRes.redacted).toBe(true)
    expect(bqRawBytesRes.sqlText).not.toContain('BqRbSecret3!')
    expect(bqRawBytesRes.sqlText).toContain("'***REDACTED***'")

    // Round 2 finding #2: BigQuery nested escaped backslash+quote (\\\') and non-raw triple-quoted '''...'''
    const bqNestedBackslashQuote = "EXECUTE IMMEDIATE 'ALTER USER u IDENTIFIED BY \\'abc\\\\\\'SecretTail\\'\\nSELECT \\'ok\\''"
    const bqNestedRes = redactCredentialDdl(bqNestedBackslashQuote, 'bigquery')
    expect(bqNestedRes.redacted).toBe(true)
    expect(bqNestedRes.sqlText).not.toContain('SecretTail')
    expect(bqNestedRes.sqlText).not.toContain('abc')
    expect(bqNestedRes.sqlText).toBe("EXECUTE IMMEDIATE 'ALTER USER u IDENTIFIED BY \\'***REDACTED***\\'\\nSELECT \\'ok\\''")

    const bqTripleNonRaw = "EXECUTE IMMEDIATE '''ALTER USER u IDENTIFIED BY \\'TripleSec4!\\'\\nSELECT 1'''"
    const bqTripleRes = redactCredentialDdl(bqTripleNonRaw, 'bigquery')
    expect(bqTripleRes.redacted).toBe(true)
    expect(bqTripleRes.sqlText).not.toContain('TripleSec4!')
    expect(bqTripleRes.sqlText).toBe("EXECUTE IMMEDIATE '''ALTER USER u IDENTIFIED BY '***REDACTED***'\\nSELECT 1'''")

    const bqTripleAdjacentEnd = "EXECUTE IMMEDIATE '''ALTER USER u IDENTIFIED BY \\'TripleEnd5!\\''''"
    const bqTripleEndRes = redactCredentialDdl(bqTripleAdjacentEnd, 'bigquery')
    expect(bqTripleEndRes.redacted).toBe(true)
    expect(bqTripleEndRes.sqlText).not.toContain('TripleEnd5!')
    expect(bqTripleEndRes.sqlText).toBe("EXECUTE IMMEDIATE '''ALTER USER u IDENTIFIED BY '***REDACTED***\\''''")
  })

  it('redacts 20,000 unterminated credential proc lines and 10,000 unclosed parens in linear time without corrupting subsequent statements', () => {
    const lines: string[] = []
    for (let i = 0; i < 20_000; i++) {
      lines.push(`EXEC sp_password NULL, 'pw${i}', 'u${i}'`)
    }
    lines.push("SELECT 'keep_literal_safe' AS ok")
    const script = lines.join('\n')
    expect(script.length).toBeLessThan(queryHistoryLimits.maxSqlChars)

    const started = performance.now()
    const result = redactCredentialDdl(script, 'sqlserver')
    const elapsedMs = performance.now() - started

    expect(result.redacted).toBe(true)
    expect(elapsedMs).toBeLessThan(2_500)
    expect(result.sqlText).not.toContain("'pw0'")
    expect(result.sqlText).not.toContain("'pw10000'")
    expect(result.sqlText).not.toContain("'pw19999'")
    expect(result.sqlText).toContain("'u0'")
    expect(result.sqlText).toContain("'u19999'")
    expect(result.sqlText).toContain("SELECT 'keep_literal_safe' AS ok")

    // Round 1 finding #3: 10,000 unclosed EXEC( and EXEC sp_password ( lines must stay strictly linear
    const unclosedExec = Array.from({ length: 10_000 }, (_, i) => `EXEC('SELECT ${i}'`).join('\n')
      + "\nSELECT 'after_unclosed_exec' AS ok"
    const t1 = performance.now()
    const unclosedExecRes = redactCredentialDdl(unclosedExec, 'sqlserver')
    expect(performance.now() - t1).toBeLessThan(2_500)
    expect(unclosedExecRes.sqlText).toContain("SELECT 'after_unclosed_exec' AS ok")

    const unclosedProc = Array.from({ length: 10_000 }, (_, i) => `EXEC sp_password ('old${i}', 'new${i}'`).join('\n')
      + "\nSELECT 'after_unclosed_proc' AS ok"
    const t2 = performance.now()
    const unclosedProcRes = redactCredentialDdl(unclosedProc, 'sqlserver')
    expect(performance.now() - t2).toBeLessThan(2_500)
    expect(unclosedProcRes.redacted).toBe(true)
    expect(unclosedProcRes.sqlText).not.toContain("'old9999'")
    expect(unclosedProcRes.sqlText).not.toContain("'new9999'")
    expect(unclosedProcRes.sqlText).toContain("SELECT 'after_unclosed_proc' AS ok")

    // Round 2 finding #1: Deeply nested *matched* parens in EXEC(, OPENROWSET(, sp_password, and sp_executesql must all stay strictly linear
    const nestedExec = 'EXEC('.repeat(50_000) + "'SELECT 1'" + ')'.repeat(50_000)
    const t3 = performance.now()
    expect(redactCredentialDdl(nestedExec, 'sqlserver').redacted).toBe(false)
    expect(performance.now() - t3).toBeLessThan(2_500)

    const nestedOpenRowset = 'OPENROWSET('.repeat(50_000) + ')'.repeat(50_000)
    const t4 = performance.now()
    expect(redactCredentialDdl(nestedOpenRowset, 'sqlserver').redacted).toBe(false)
    expect(performance.now() - t4).toBeLessThan(2_500)

    const nestedSpPassword = 'EXEC sp_password ('.repeat(10_000) + ')'.repeat(10_000)
    const t5 = performance.now()
    expect(redactCredentialDdl(nestedSpPassword, 'sqlserver').redacted).toBe(false)
    expect(performance.now() - t5).toBeLessThan(2_500)

    const nestedSpExecuteSql = 'EXEC sp_executesql ('.repeat(10_000) + ')'.repeat(10_000)
    const t6 = performance.now()
    expect(redactCredentialDdl(nestedSpExecuteSql, 'sqlserver').redacted).toBe(false)
    expect(performance.now() - t6).toBeLessThan(2_500)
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

  it('refuses record() without initializing safeStorage or touching disk when disabled', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    const keyStore = new QueryHistoryKeyStore(keyPath, testCipher())
    const keySpy = vi.spyOn(keyStore, 'key')
    const store = new QueryHistoryStore(historyDir, keyStore, { enabled: false })

    const ignored = await store.record({
      sqlText: 'SELECT 1;',
      dialect: 'sqlserver',
      server: 'SQL-01',
      status: 'succeeded',
      durationMs: 10
    })
    expect(ignored).toBeNull()
    expect(keySpy).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])

    // Round 1 finding #8: Opening Options/Panel (status() & list()) while opted out must NOT create query-history-key.json or call key()
    const probedStatus = await store.status()
    expect(probedStatus.persistenceMode).toBe('encrypted')
    expect(probedStatus.entryCount).toBe(0)
    const probedList = await store.list()
    expect(probedList.entries).toEqual([])
    expect(probedList.status.persistenceMode).toBe('encrypted')
    expect(keySpy).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])

    // Locked cipher probe reports memory-only without touching disk or key()
    const lockedRoot = await makeTempDir()
    const lockedKeyStore = new QueryHistoryKeyStore(join(lockedRoot, queryHistoryKeyFile), lockedCipher('no-keyring'))
    const lockedKeySpy = vi.spyOn(lockedKeyStore, 'key')
    const lockedStore = new QueryHistoryStore(join(lockedRoot, 'query-history'), lockedKeyStore, { enabled: false })
    const lockedStatus = await lockedStore.status()
    expect(lockedStatus.persistenceMode).toBe('memory-only')
    expect(lockedStatus.persistenceReason).toBe('no-keyring')
    expect(lockedKeySpy).not.toHaveBeenCalled()
    expect(await readdir(lockedRoot)).toEqual([])

    // Enabling recording allows capture; disabling again stops new writes while keeping existing entries readable (even across restarts!)
    await store.configure({ enabled: true })
    const kept = await store.record({
      sqlText: 'SELECT 2;',
      dialect: 'sqlserver',
      server: 'SQL-01',
      status: 'succeeded',
      durationMs: 10
    })
    expect(kept).not.toBeNull()
    await store.configure({ enabled: false })
    const ignoredAfterPause = await store.record({
      sqlText: 'SELECT 3;',
      dialect: 'sqlserver',
      server: 'SQL-01',
      status: 'succeeded',
      durationMs: 10
    })
    expect(ignoredAfterPause).toBeNull()
    expect((await store.list()).entries.map(item => item.id)).toEqual([kept!.id])

    // Fresh store starting disabled over an existing key/store directory still reads previously recorded entries
    const pausedReload = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), { enabled: false })
    expect((await pausedReload.list()).entries.map(item => item.id)).toEqual([kept!.id])
  })

  it('enforces lowered maxEntries immediately on load when configured before initialization', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    let clock = 1_700_000_000_000
    const storeA = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })
    for (let i = 0; i < 150; i++) {
      await storeA.record({
        sqlText: `SELECT ${i} AS row_num;`,
        dialect: 'sqlserver',
        server: 'SQL-A',
        status: 'succeeded',
        durationMs: 5
      })
    }
    await storeA.flush()
    expect((await storeA.status()).entryCount).toBe(150)

    // Store B lowers maxEntries before initialization: keyStore is NOT touched during configure(),
    // then status() and list() immediately enforce the 100-entry cap on load and delete evicted blobs.
    const keyStoreB = new QueryHistoryKeyStore(keyPath, testCipher())
    const keySpyB = vi.spyOn(keyStoreB, 'key')
    const storeB = new QueryHistoryStore(historyDir, keyStoreB)
    await storeB.configure({ maxEntries: 100 })
    expect(keySpyB).not.toHaveBeenCalled()

    const st = await storeB.status()
    expect(st.entryCount).toBe(100)
    expect(st.maxEntries).toBe(100)
    const listed = await storeB.list()
    expect(listed.total).toBe(100)
    expect(listed.entries).toHaveLength(100)
    const filesOnDisk = await readdir(join(historyDir, 'entries'))
    expect(filesOnDisk).toHaveLength(100)
  })

  it('replays encrypted journal frames across restarts without flush and compacts cleanly on flush', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    let clock = 1_700_000_000_000
    const store = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })

    const e1 = (await store.record({ sqlText: "SELECT 'JOURNAL_SECRET_ONE';", dialect: 'sqlserver', server: 'SRV-J1', status: 'succeeded', durationMs: 5 }))!
    const e2 = (await store.record({ sqlText: "SELECT 'JOURNAL_SECRET_TWO';", dialect: 'sqlserver', server: 'SRV-J2', status: 'succeeded', durationMs: 5 }))!
    const e3 = (await store.record({ sqlText: "SELECT 'JOURNAL_SECRET_THREE';", dialect: 'sqlserver', server: 'SRV-J3', status: 'succeeded', durationMs: 5 }))!
    await store.togglePin({ entryId: e2.id, pinned: true })
    await store.delete(e1.id)

    // journal.bin exists with zero plaintext markers
    const journalRaw = await readFile(join(historyDir, 'journal.bin'))
    const journalLatin1 = journalRaw.toString('latin1')
    expect(journalLatin1).not.toContain('JOURNAL_SECRET_TWO')
    expect(journalLatin1).not.toContain('SRV-J2')

    // Fresh store reloads index.bin + journal.bin WITHOUT calling flush() on writer
    const replayed = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    const listed = await replayed.list()
    expect(listed.entries.map(item => item.id)).toEqual([e3.id, e2.id])
    expect(listed.entries.find(item => item.id === e2.id)?.pinned).toBe(true)

    // flush() compacts journal into index.bin and removes journal.bin
    await store.flush()
    expect(await readdir(historyDir)).not.toContain('journal.bin')
    const afterFlush = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    expect((await afterFlush.list()).entries.map(item => item.id)).toEqual([e3.id, e2.id])

    // Round 1 finding #13: Re-planting a stale prior-epoch journal.bin is ignored on reload and compacted away
    await writeFile(join(historyDir, 'journal.bin'), journalRaw)
    const afterStaleJournal = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    expect((await afterStaleJournal.list()).entries.map(item => item.id)).toEqual([e3.id, e2.id])
    expect(await readdir(historyDir)).not.toContain('journal.bin')
  })
})
