import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const fsHook = vi.hoisted(() => ({
  beforeOpen: undefined as ((path: string) => NodeJS.ErrnoException | undefined) | undefined,
  beforeLstat: undefined as ((path: string) => NodeJS.ErrnoException | undefined) | undefined,
  beforeRm: undefined as ((path: string) => NodeJS.ErrnoException | undefined) | undefined
}))

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    open: ((path: Parameters<typeof fs.open>[0], ...rest: unknown[]) => {
      const injected = fsHook.beforeOpen?.(String(path))
      if (injected) return Promise.reject(injected)
      return (fs.open as (...args: unknown[]) => ReturnType<typeof fs.open>)(path, ...rest)
    }) as typeof fs.open,
    lstat: ((path: Parameters<typeof fs.lstat>[0], ...rest: unknown[]) => {
      const injected = fsHook.beforeLstat?.(String(path))
      if (injected) return Promise.reject(injected)
      return (fs.lstat as (...args: unknown[]) => ReturnType<typeof fs.lstat>)(path, ...rest)
    }) as typeof fs.lstat,
    rm: ((path: Parameters<typeof fs.rm>[0], ...rest: unknown[]) => {
      const injected = fsHook.beforeRm?.(String(path))
      if (injected) return Promise.reject(injected)
      return (fs.rm as (...args: unknown[]) => ReturnType<typeof fs.rm>)(path, ...rest)
    }) as typeof fs.rm
  }
})

import { QueryHistoryKeyStore, queryHistoryKeyFile } from '../src/main/query-history-key'
import { openHistoryEnvelope, QueryHistoryStore as HistoryStore, sealHistoryEnvelope } from '../src/main/query-history-store'
import { lockedCipher, testCipher } from '../src/main/secret-cipher'
import { queryHistoryLimits, redactCredentialDdl } from '../src/shared/query-history'

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'varia-qh-test-'))
  tempDirs.push(dir)
  return dir
}

const openStores: QueryHistoryStore[] = []
/**
 * The store, refusing work once its test has ended and its folder is no longer listed: a test that timed out keeps
 * running, and its next write would land in the folder being removed.
 */
class QueryHistoryStore extends HistoryStore {
  constructor(...args: ConstructorParameters<typeof HistoryStore>) {
    super(...args)
    openStores.push(this)
    const [dir] = args, own = this as unknown as { serial<T>(task: () => Promise<T>): Promise<T> }, serial = own.serial.bind(this)
    own.serial = task => tempDirs.some(root => dir.startsWith(root)) ? serial(task) : Promise.reject(new Error('This store\'s test has ended.'))
  }

  /** Waits for the operations already queued. */
  idle(): Promise<void> { return (this as unknown as { queue: Promise<void> }).queue }
}

afterEach(async () => {
  fsHook.beforeOpen = undefined
  fsHook.beforeLstat = undefined
  fsHook.beforeRm = undefined
  const ended = tempDirs.splice(0)
  await Promise.all(openStores.splice(0).map(store => store.idle()))
  await Promise.all(ended.map(dir => rm(dir, { recursive: true, force: true })))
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
    const target = { id: 'f8b615f3-20a3-4491-9bc1-fda3236d614f', endpoint: 'sql-stage', principal: { provider: 'sqlserver', authentication: 'sql', id: 'account-unique-01' } } as const
    const recorded = await store.record({
      sqlText: markerSql,
      dialect: 'sqlserver',
      server: 'PROD-SQL-UNIQUE-01',
      target,
      database: 'SalesDBUnique',
      finalDatabase: 'ReportsDBUnique',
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
      expect(latin1).not.toContain('ReportsDBUnique')
      expect(latin1).not.toContain(target.principal.id)
    }

    // Reopen fresh store instance and verify decryption works end-to-end
    const reloaded = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    const listed = await reloaded.list()
    expect(listed.status.persistenceMode).toBe('encrypted')
    expect(listed.entries).toHaveLength(1)
    expect(listed.entries[0]!.id).toBe(recorded!.id)
    expect(listed.entries[0]!.server).toBe('PROD-SQL-UNIQUE-01')
    expect(listed.entries[0]!.target).toEqual(target)
    expect(listed.entries[0]).toMatchObject({ database: 'SalesDBUnique', finalDatabase: 'ReportsDBUnique' })
    expect((await reloaded.list({ search: 'reportsdbunique' })).entries.map(item => item.id)).toEqual([recorded!.id])
    const fetched = await reloaded.get(recorded!.id)
    expect(fetched?.target).toEqual(target)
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
    expect((await store.list({ entryId: e1.id, limit: 1 })).entries.map(item => item.id)).toEqual([e1.id])
    expect((await store.list({ entryId: e2.id, limit: 1 })).total).toBe(0)
    await expect(store.list({ entryId: 'invalid' })).rejects.toThrow()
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

    const unpinned = afterBytes.entries.filter(entry => !entry.pinned).map(entry => entry.id)
    expect(await reloaded.clear({ keepPinned: true })).toEqual({ deleted: unpinned.length, deletedIds: unpinned })
    expect(await reloaded.clear({ keepPinned: true })).toEqual({ deleted: 0 })
    expect((await reloaded.get(e1.id))?.pinned).toBe(true)
    expect(await reloaded.get(e5.id)).toBeNull()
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
    const storeA = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), { now: () => 1_700_000_000_000 })
    const newest = (await storeA.record({ sqlText: 'SELECT 0 AS row_num;', dialect: 'sqlserver', server: 'SQL-A', status: 'succeeded', durationMs: 5 }))!
    await storeA.flush()
    // 149 older entries go straight to disk: recording each one syncs its file, which took a busy Windows runner's disk 20 s.
    const key = await new QueryHistoryKeyStore(keyPath, testCipher()).key()
    if (key.kind !== 'key') throw new Error('expected encrypted key')
    const entries = [newest, ...Array.from({ length: 149 }, (_, i) => ({ ...newest, id: randomUUID(), executedAt: newest.executedAt - 1000 * (i + 1) }))]
    await Promise.all(entries.slice(1).map(entry => writeFile(join(historyDir, 'entries', `${entry.id}.bin`), sealHistoryEnvelope(Buffer.from('SELECT 0 AS row_num;'), key.key, entry.id))))
    await writeFile(join(historyDir, 'index.bin'), sealHistoryEnvelope(Buffer.from(JSON.stringify({ version: 1, epoch: 1, entries })), key.key, 'index'))
    const seeded = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    expect((await seeded.status()).entryCount).toBe(150)
    expect((await seeded.get(entries[149]!.id))?.sqlText).toBe('SELECT 0 AS row_num;')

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
    expect(listed.entries.map(entry => entry.id)).toEqual(entries.slice(0, 100).map(entry => entry.id))
    const filesOnDisk = await readdir(join(historyDir, 'entries'))
    expect(filesOnDisk.sort()).toEqual(entries.slice(0, 100).map(entry => `${entry.id}.bin`).sort())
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

  it('retries initialization after a transient journal.bin read failure so pinned, journaled, and newly recorded entries all survive', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    const journalPath = join(historyDir, 'journal.bin')
    let clock = 1_700_000_000_000

    const writer = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })
    const pinned = (await writer.record({ sqlText: "SELECT 'PINNED_BASE';", dialect: 'sqlserver', server: 'SRV-1', status: 'succeeded', durationMs: 10 }))!
    const unpinned = (await writer.record({ sqlText: "SELECT 'UNPINNED_BASE';", dialect: 'sqlserver', server: 'SRV-1', status: 'succeeded', durationMs: 10 }))!
    await writer.togglePin({ entryId: pinned.id, pinned: true })
    await writer.flush()

    // Leave two more mutations in journal.bin (not flushed to index.bin)
    const journaled = (await writer.record({ sqlText: "SELECT 'JOURNALED_ENTRY';", dialect: 'sqlserver', server: 'SRV-2', status: 'succeeded', durationMs: 12 }))!
    const journalPinned = (await writer.record({ sqlText: "SELECT 'JOURNALED_PINNED';", dialect: 'sqlserver', server: 'SRV-2', status: 'succeeded', durationMs: 12 }))!
    await writer.togglePin({ entryId: journalPinned.id, pinned: true })
    expect(await readdir(historyDir)).toContain('journal.bin')

    // Reopen with transient EBUSY failures exhausting the 3 bounded read retries on list()
    let remainingJournalFailures = 3
    fsHook.beforeOpen = path => {
      if (path === journalPath && remainingJournalFailures > 0) {
        remainingJournalFailures--
        return Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
      }
      return undefined
    }

    const reopened = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })
    const degradedList = await reopened.list()
    expect(degradedList.entries).toEqual([])
    expect(degradedList.status.persistenceMode).toBe('memory-only')
    expect(degradedList.status.persistenceReason).toBe('unavailable')
    expect(remainingJournalFailures).toBe(0)

    // File is now readable again: recording a new query must retry initialization and preserve all prior entries
    const added = (await reopened.record({ sqlText: "SELECT 'AFTER_TRANSIENT_RECOVERY';", dialect: 'sqlserver', server: 'SRV-3', status: 'succeeded', durationMs: 15 }))!
    expect((await reopened.status()).persistenceMode).toBe('encrypted')
    await reopened.dispose()

    // Clean reopen verifies every original pinned/unpinned/journaled entry AND the new entry survived with payloads intact
    const clean = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    const cleanList = await clean.list()
    expect(cleanList.status.persistenceMode).toBe('encrypted')
    expect(cleanList.entries.map(item => item.id)).toEqual([added.id, journalPinned.id, journaled.id, unpinned.id, pinned.id])
    expect(cleanList.entries.find(item => item.id === pinned.id)?.pinned).toBe(true)
    expect(cleanList.entries.find(item => item.id === journalPinned.id)?.pinned).toBe(true)
    expect((await clean.get(pinned.id))?.sqlText).toBe("SELECT 'PINNED_BASE';")
    expect((await clean.get(unpinned.id))?.sqlText).toBe("SELECT 'UNPINNED_BASE';")
    expect((await clean.get(journaled.id))?.sqlText).toBe("SELECT 'JOURNALED_ENTRY';")
    expect((await clean.get(journalPinned.id))?.sqlText).toBe("SELECT 'JOURNALED_PINNED';")
    expect((await clean.get(added.id))?.sqlText).toBe("SELECT 'AFTER_TRANSIENT_RECOVERY';")
  })

  it('degrades to session memory-only without touching disk on persistent journal.bin read failures', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    const indexPath = join(historyDir, 'index.bin')
    const journalPath = join(historyDir, 'journal.bin')
    let clock = 1_700_000_000_000

    const writer = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })
    const pinned = (await writer.record({ sqlText: "SELECT 'PERSIST_PINNED';", dialect: 'sqlserver', server: 'SRV-1', status: 'succeeded', durationMs: 10 }))!
    const unpinned = (await writer.record({ sqlText: "SELECT 'PERSIST_UNPINNED';", dialect: 'sqlserver', server: 'SRV-1', status: 'succeeded', durationMs: 10 }))!
    await writer.togglePin({ entryId: pinned.id, pinned: true })
    await writer.flush()
    const journaled = (await writer.record({ sqlText: "SELECT 'PERSIST_JOURNALED';", dialect: 'sqlserver', server: 'SRV-2', status: 'succeeded', durationMs: 10 }))!

    const indexBefore = await readFile(indexPath)
    const journalBefore = await readFile(journalPath)
    const entryFilesBefore = (await readdir(join(historyDir, 'entries'))).sort()

    // Persistent EACCES on journal.bin throughout the entire degraded session
    fsHook.beforeOpen = path => path === journalPath
      ? Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      : undefined

    const degraded = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })
    const initialList = await degraded.list()
    expect(initialList.entries).toEqual([])
    expect(initialList.status.persistenceMode).toBe('memory-only')
    expect(initialList.status.persistenceReason).toBe('unavailable')

    const sessionOnly = (await degraded.record({ sqlText: "SELECT 'SESSION_MEMORY_ONLY';", dialect: 'sqlserver', server: 'SRV-3', status: 'succeeded', durationMs: 8 }))!
    expect((await degraded.status()).persistenceMode).toBe('memory-only')
    expect((await degraded.status()).persistenceReason).toBe('unavailable')
    expect((await degraded.get(sessionOnly.id))?.sqlText).toBe("SELECT 'SESSION_MEMORY_ONLY';")

    // Further mutating operations in the degraded session must never touch disk
    await degraded.togglePin({ entryId: sessionOnly.id, pinned: true })
    await degraded.configure({ maxEntries: 100 })
    await degraded.clear({ keepPinned: false })
    await degraded.dispose()

    // Restore file access and verify disk files were untouched byte-for-byte
    fsHook.beforeOpen = undefined
    expect((await readFile(indexPath)).equals(indexBefore)).toBe(true)
    expect((await readFile(journalPath)).equals(journalBefore)).toBe(true)
    expect((await readdir(join(historyDir, 'entries'))).sort()).toEqual(entryFilesBefore)

    // Clean reopen recovers all original pinned, unpinned, and journaled entries intact
    const clean = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    const cleanList = await clean.list()
    expect(cleanList.status.persistenceMode).toBe('encrypted')
    expect(cleanList.entries.map(item => item.id)).toEqual([journaled.id, unpinned.id, pinned.id])
    expect(cleanList.entries.find(item => item.id === pinned.id)?.pinned).toBe(true)
    expect((await clean.get(pinned.id))?.sqlText).toBe("SELECT 'PERSIST_PINNED';")
    expect((await clean.get(unpinned.id))?.sqlText).toBe("SELECT 'PERSIST_UNPINNED';")
    expect((await clean.get(journaled.id))?.sqlText).toBe("SELECT 'PERSIST_JOURNALED';")
  })

  it('protects existing history across transient and persistent index.bin read failures', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    const indexPath = join(historyDir, 'index.bin')
    let clock = 1_700_000_000_000

    const writer = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })
    const pinned = (await writer.record({ sqlText: "SELECT 'IDX_PINNED';", dialect: 'sqlserver', server: 'SRV-1', status: 'succeeded', durationMs: 10 }))!
    await writer.togglePin({ entryId: pinned.id, pinned: true })
    await writer.flush()
    const journaled = (await writer.record({ sqlText: "SELECT 'IDX_JOURNALED';", dialect: 'sqlserver', server: 'SRV-2', status: 'succeeded', durationMs: 10 }))!

    // 1. Transient index.bin failure exhausting list() retries recovers on subsequent write
    let remainingIndexFailures = 3
    fsHook.beforeOpen = path => {
      if (path === indexPath && remainingIndexFailures > 0) {
        remainingIndexFailures--
        return Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
      }
      return undefined
    }
    const transient = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })
    expect((await transient.status()).persistenceMode).toBe('memory-only')
    const recovered = (await transient.record({ sqlText: "SELECT 'IDX_RECOVERED';", dialect: 'sqlserver', server: 'SRV-3', status: 'succeeded', durationMs: 10 }))!
    expect((await transient.status()).persistenceMode).toBe('encrypted')
    await transient.dispose()

    // 2. Persistent index.bin failure on direct record() stays memory-only and preserves disk
    fsHook.beforeOpen = path => path === indexPath
      ? Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      : undefined
    const persistent = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })
    const memOnly = (await persistent.record({ sqlText: "SELECT 'IDX_MEM_ONLY';", dialect: 'sqlserver', server: 'SRV-4', status: 'succeeded', durationMs: 10 }))!
    expect((await persistent.status()).persistenceMode).toBe('memory-only')
    expect((await persistent.get(memOnly.id))?.sqlText).toBe("SELECT 'IDX_MEM_ONLY';")
    await persistent.dispose()

    // 3. Clean reopen sees all persisted entries intact
    fsHook.beforeOpen = undefined
    const clean = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    const cleanList = await clean.list()
    expect(cleanList.entries.map(item => item.id)).toEqual([recovered.id, journaled.id, pinned.id])
    expect(cleanList.entries.find(item => item.id === pinned.id)?.pinned).toBe(true)
    expect((await clean.get(pinned.id))?.sqlText).toBe("SELECT 'IDX_PINNED';")
    expect((await clean.get(journaled.id))?.sqlText).toBe("SELECT 'IDX_JOURNALED';")
    expect((await clean.get(recovered.id))?.sqlText).toBe("SELECT 'IDX_RECOVERED';")
  })

  it('recovers via bounded read retry on direct record(), rejects clear() on unreadable disk, and keeps togglePin/delete recoverable', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    const journalPath = join(historyDir, 'journal.bin')
    let clock = 1_700_000_000_000

    const writer = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })
    const base = (await writer.record({ sqlText: "SELECT 'RETRY_BASE';", dialect: 'sqlserver', server: 'SRV-1', status: 'succeeded', durationMs: 10 }))!
    await writer.togglePin({ entryId: base.id, pinned: true })
    await writer.flush()
    const journaled = (await writer.record({ sqlText: "SELECT 'RETRY_JOURNALED';", dialect: 'sqlserver', server: 'SRV-2', status: 'succeeded', durationMs: 10 }))!

    // 1. Brief 2-attempt EBUSY on direct record() recovers transparently inside readRegularFileVerified without degrading!
    let briefFailures = 2
    fsHook.beforeOpen = path => {
      if (path === journalPath && briefFailures > 0) {
        briefFailures--
        return Object.assign(new Error('EBUSY: brief lock'), { code: 'EBUSY' })
      }
      return undefined
    }
    const directWriter = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })
    const directAdded = (await directWriter.record({ sqlText: "SELECT 'DIRECT_RECORD_RECOVERED';", dialect: 'sqlserver', server: 'SRV-3', status: 'succeeded', durationMs: 10 }))!
    expect(briefFailures).toBe(0)
    expect((await directWriter.status()).persistenceMode).toBe('encrypted')
    expect((await directWriter.list()).entries.map(item => item.id)).toEqual([directAdded.id, journaled.id, base.id])

    // 2. Sustained failure on togglePin(), delete(), and clear(): clear() throws (never lies with deleted: 0),
    //    and togglePin()/delete() do NOT permanently lock the store into memory-only!
    fsHook.beforeOpen = path => path === journalPath
      ? Object.assign(new Error('EBUSY: sustained lock'), { code: 'EBUSY' })
      : undefined
    const recovering = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })
    expect(await recovering.togglePin({ entryId: journaled.id, pinned: true })).toBeNull()
    expect(await recovering.delete(journaled.id)).toBe(false)
    await expect(recovering.clear()).rejects.toThrow('Could not read query history storage.')

    // Once the lock clears, the SAME instance recovers cleanly to encrypted mode!
    fsHook.beforeOpen = undefined
    const pinnedNow = await recovering.togglePin({ entryId: journaled.id, pinned: true })
    expect(pinnedNow?.pinned).toBe(true)
    expect((await recovering.status()).persistenceMode).toBe('encrypted')
    expect((await recovering.list()).entries.map(item => item.id)).toEqual([directAdded.id, journaled.id, base.id])
  })

  it('preserves opted-out zero-touch invariant across get/togglePin/delete/clear, orphaned files, and lstat errors', async () => {
    const validId = '11111111-1111-4111-8111-111111111111'

    // 1. Fresh opted-out store: get/togglePin/delete/clear never touch keyStore.key() or disk
    const freshRoot = await makeTempDir()
    const freshKeyStore = new QueryHistoryKeyStore(join(freshRoot, queryHistoryKeyFile), testCipher())
    const freshKeySpy = vi.spyOn(freshKeyStore, 'key')
    const freshStore = new QueryHistoryStore(join(freshRoot, 'query-history'), freshKeyStore, { enabled: false })
    expect(await freshStore.get(validId)).toBeNull()
    expect(await freshStore.togglePin({ entryId: validId })).toBeNull()
    expect(await freshStore.delete(validId)).toBe(false)
    expect(await freshStore.clear()).toEqual({ deleted: 0 })
    expect(freshKeySpy).not.toHaveBeenCalled()
    expect(await readdir(freshRoot)).toEqual([])

    // 2. Opted-out store with orphaned index.bin and NO query-history-key.json: never calls key(), never quarantines or writes
    const orphanRoot = await makeTempDir()
    const orphanDir = join(orphanRoot, 'query-history')
    await mkdir(orphanDir, { recursive: true })
    const orphanIndex = join(orphanDir, 'index.bin')
    await writeFile(orphanIndex, Buffer.from('ORPHANED_ENCRYPTED_BYTES'))
    const orphanKeyStore = new QueryHistoryKeyStore(join(orphanRoot, queryHistoryKeyFile), testCipher())
    const orphanKeySpy = vi.spyOn(orphanKeyStore, 'key')
    const orphanStore = new QueryHistoryStore(orphanDir, orphanKeyStore, { enabled: false })

    const orphanStatus = await orphanStore.status()
    expect(orphanStatus.persistenceMode).toBe('memory-only')
    expect(orphanStatus.persistenceReason).toBe('unavailable')
    expect((await orphanStore.list()).entries).toEqual([])
    expect(await orphanStore.get(validId)).toBeNull()
    expect(await orphanStore.togglePin({ entryId: validId })).toBeNull()
    expect(await orphanStore.delete(validId)).toBe(false)
    await expect(orphanStore.clear()).rejects.toThrow('Could not access query history storage.')
    expect(orphanKeySpy).not.toHaveBeenCalled()
    expect(await readdir(orphanRoot)).toEqual(['query-history'])
    expect(await readdir(orphanDir)).toEqual(['index.bin'])

    // 3. Opted-out store where lstat on key file or index.bin fails with EACCES: never calls key() or writes
    const errRoot = await makeTempDir()
    const errKeyPath = join(errRoot, queryHistoryKeyFile)
    const errKeyStore = new QueryHistoryKeyStore(errKeyPath, testCipher())
    const errKeySpy = vi.spyOn(errKeyStore, 'key')
    const errStore = new QueryHistoryStore(join(errRoot, 'query-history'), errKeyStore, { enabled: false })
    fsHook.beforeLstat = path => path === errKeyPath
      ? Object.assign(new Error('EACCES'), { code: 'EACCES' })
      : undefined
    const errStatus = await errStore.status()
    expect(errStatus.persistenceMode).toBe('memory-only')
    expect(errStatus.persistenceReason).toBe('unavailable')
    await expect(errStore.clear()).rejects.toThrow('Could not access query history storage.')
    expect(errKeySpy).not.toHaveBeenCalled()
    fsHook.beforeLstat = undefined
    expect(await readdir(errRoot)).toEqual([])
  })

  it('retries after transient keyStore unavailability on read paths and preserves blobs when journal.bin was quarantined', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    const writer = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    const saved = (await writer.record({ sqlText: "SELECT 'KEY_RETRY_SURVIVOR';", dialect: 'sqlserver', server: 'SRV-1', status: 'succeeded', durationMs: 10 }))!
    await writer.dispose()

    // 1. Transient keyStore.key() returning unavailable does not permanently lock out read/mutate recovery
    const realKeyStore = new QueryHistoryKeyStore(keyPath, testCipher())
    let failKeyCalls = 2
    const flakyKeyStore = {
      key: async () => {
        if (failKeyCalls > 0) {
          failKeyCalls--
          return { kind: 'unavailable' as const, reason: 'unavailable' as const }
        }
        return realKeyStore.key()
      },
      probe: () => realKeyStore.probe()
    }
    const store = new QueryHistoryStore(historyDir, flakyKeyStore)
    const firstList = await store.list()
    expect(firstList.entries).toEqual([])
    expect(firstList.status.persistenceMode).toBe('memory-only')
    expect(firstList.status.persistenceReason).toBe('unavailable')
    await expect(store.clear()).rejects.toThrow('Could not access query history storage.')

    // Next call succeeds once key store recovers
    const recoveredList = await store.list()
    expect(recoveredList.status.persistenceMode).toBe('encrypted')
    expect(recoveredList.entries.map(item => item.id)).toEqual([saved.id])
    expect((await store.get(saved.id))?.sqlText).toBe("SELECT 'KEY_RETRY_SURVIVOR';")

    // 2. Quarantined journal.bin.invalid-* (with absent index.bin and journal.bin) protects entry .bin blobs from orphan sweep
    await rm(join(historyDir, 'index.bin'), { force: true })
    await rm(join(historyDir, 'journal.bin'), { force: true })
    await writeFile(join(historyDir, 'journal.bin.invalid-11111111-1111-4111-8111-111111111111.json'), Buffer.from('quarantined'))

    const restarted = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    expect((await restarted.list()).entries).toEqual([])
    expect(await readdir(join(historyDir, 'entries'))).toContain(`${saved.id}.bin`)
  })

  it('does not truncate full-text search when a background record() triggers retention eviction mid-scan (UI-564)', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    let clock = 1_700_000_000_000

    // Fill store to maxEntries = 20 with uncached long queries (> preview length) containing needle past chunk 1 (>8 entries).
    const writer = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      maxEntries: 20,
      now: () => (clock += 1000)
    })
    const pad = ' '.repeat(320)
    const ids: string[] = []
    for (let i = 0; i < 20; i++) {
      // Every entry except the very oldest (index 0, which will be evicted) contains the deep needle beyond preview.
      const suffix = i === 0 ? 'OLDEST_EVICT_TARGET' : `DEEP_UI564_NEEDLE_${i}`
      const rec = (await writer.record({
        sqlText: `SELECT ${i} AS idx;${pad}/* ${suffix} */`,
        dialect: 'sqlserver',
        server: 'SRV-SEARCH',
        status: 'succeeded',
        durationMs: 5
      }))!
      ids.push(rec.id)
    }
    await writer.flush()

    // Reopen fresh store so searchTextCache is empty and list({ search }) must scan payloads from disk across multiple chunks.
    const reader = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      maxEntries: 20,
      now: () => (clock += 1000)
    })

    let triggeredEviction = false
    let bgRecordPromise: Promise<unknown> | undefined
    fsHook.beforeOpen = path => {
      if (!triggeredEviction && path.includes('entries') && path.endsWith('.bin')) {
        triggeredEviction = true
        // Trigger a background record() that evicts the oldest entry (ids[0]) while list() is mid-scan!
        bgRecordPromise = reader.record({
          sqlText: `SELECT 999;${pad}/* UNRELATED_BG */`,
          dialect: 'sqlserver',
          server: 'SRV-SEARCH',
          status: 'succeeded',
          durationMs: 5
        })
      }
      return undefined
    }

    const res = await reader.list({ search: 'deep_ui564_needle_' })
    await bgRecordPromise
    expect(triggeredEviction).toBe(true)
    // All 19 matching entries across all scan chunks must be returned (not truncated after chunk 1!).
    expect(res.total).toBe(19)
    expect(res.entries).toHaveLength(19)
  })

  it('retries removing a temporarily locked journal.bin instead of resetting journalFrames to 0 (UI-564)', async () => {
    const root = await makeTempDir()
    const keyPath = join(root, queryHistoryKeyFile)
    const historyDir = join(root, 'query-history')
    const journalPath = join(historyDir, 'journal.bin')
    let clock = 1_700_000_000_000

    const store = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()), {
      now: () => (clock += 1000)
    })
    const first = (await store.record({ sqlText: "SELECT 'FIRST_FLUSH';", dialect: 'sqlserver', server: 'SRV-1', status: 'succeeded', durationMs: 5 }))!
    await store.flush()
    const second = (await store.record({ sqlText: "SELECT 'LOCKED_JOURNAL';", dialect: 'sqlserver', server: 'SRV-1', status: 'succeeded', durationMs: 5 }))!
    expect(await readdir(historyDir)).toContain('journal.bin')

    // Inject EBUSY on rm(journal.bin) during flush(): index.bin updates, but journal.bin stays locked.
    let lockJournal = true
    fsHook.beforeRm = path => {
      if (lockJournal && path === journalPath) {
        return Object.assign(new Error('EBUSY: journal locked by scanner'), { code: 'EBUSY' })
      }
      return undefined
    }

    await store.flush()
    // journal.bin still exists on disk because rm failed.
    expect(await readdir(historyDir)).toContain('journal.bin')

    // Release the lock: a subsequent flush() MUST retry removal (not short-circuit because journalFrames was wrongly reset to 0).
    lockJournal = false
    await store.flush()
    expect(await readdir(historyDir)).not.toContain('journal.bin')

    // Also verify a record() after a locked flush removes the stale journal.bin before appending new frames.
    const third = (await store.record({ sqlText: "SELECT 'THIRD_LOCKED';", dialect: 'sqlserver', server: 'SRV-1', status: 'succeeded', durationMs: 5 }))!
    lockJournal = true
    await store.flush()
    expect(await readdir(historyDir)).toContain('journal.bin')

    lockJournal = false
    const fourth = (await store.record({ sqlText: "SELECT 'FOURTH_CLEAN';", dialect: 'sqlserver', server: 'SRV-1', status: 'succeeded', durationMs: 5 }))!
    const reopened = new QueryHistoryStore(historyDir, new QueryHistoryKeyStore(keyPath, testCipher()))
    const listed = await reopened.list()
    expect(listed.entries.map(e => e.id)).toEqual([fourth.id, third.id, second.id, first.id])
  })
})
