import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

// Database switches must go only through DatabaseSwitch.UseAsync: SqlClient's ChangeDatabaseAsync delegates
// synchronously to ChangeDatabase (ignoring cancellation tokens and hanging indefinitely when ConnectTimeout is 0),
// and client-constructed `USE [...]` is a single documented exception to the server-side QUOTENAME rule
// (docs/architecture.md, SQL the backend runs).
const root = join(__dirname, '..', 'backend', 'Varia.Backend')
const helperFile = 'DatabaseSwitch.cs'
const changeDatabaseCall = /\bChangeDatabase(Async)?\b/g
const clientUseSql = /(?:\$@|@\$|\$)"USE\s*\[\{|"USE\s*\[\{\d+\}|"USE\s*\["\s*\+|\b(?:Concat|Append|AppendLine)\s*\(\s*"USE\s*\["/g

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? (entry.name === 'bin' || entry.name === 'obj' ? [] : sources(join(dir, entry.name)))
      : entry.name.endsWith('.cs') ? [join(dir, entry.name)] : [])
}

/** Strips line and block comments while keeping string literals intact so comments may still document the rule. */
function code(text: string): string {
  return text.replace(/\r\n/g, '\n')
    .replace(/(@"(?:[^"]|"")*"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (_, literal?: string) => literal ?? '')
}

function matches(file: string, text: string, pattern: RegExp): string[] {
  const body = code(text)
  return [...body.matchAll(pattern)].map(match => `${file}:${body.slice(0, match.index).split('\n').length}`)
}

describe('database switch helper invariant', () => {
  const files = sources(root)

  it('replaces every ChangeDatabase/ChangeDatabaseAsync call in backend code', () => {
    expect(files.length).toBeGreaterThan(20)
    const calls = files.flatMap(file => matches(relative(root, file).replaceAll('\\', '/'), readFileSync(file, 'utf8'), changeDatabaseCall))
    expect(calls).toEqual([])
  })

  it('isolates client-constructed USE [escaped] SQL strictly to DatabaseSwitch.cs', () => {
    const useSites = files
      .map(file => relative(root, file).replaceAll('\\', '/'))
      .filter(rel => rel !== helperFile)
      .flatMap(rel => matches(rel, readFileSync(join(root, rel), 'utf8'), clientUseSql))
    expect(useSites).toEqual([])
  })

  it('keeps sysname validation, bracket escaping, Attention cancellation, and bounded fallback timeout in DatabaseSwitch.cs', () => {
    const helper = code(readFileSync(join(root, helperFile), 'utf8'))
    expect(helper).toContain('internal const int MaxNameLength = 128;')
    expect(helper).toContain('internal const int FallbackTimeoutSeconds = 30;')
    expect(helper).toContain("database.IndexOf('\\0') >= 0")
    expect(helper).toContain('database.Replace("]", "]]", StringComparison.Ordinal)')
    expect(helper).toContain('SqlService.Attention')
    expect(helper).toContain('command.CommandTimeout = 0;')
  })

  it('detects forbidden calls outside comments and ignores comments', () => {
    const sample = [
      'class Demo {',
      '    // Never call ChangeDatabaseAsync or build "USE [" outside DatabaseSwitch.',
      '    async Task Bad(SqlConnection c) {',
      '        await c.ChangeDatabaseAsync("db", token);',
      '        var sql = "USE [" + db + "]";',
      '        var verbatim = @$"USE [{db}]";',
      '        var concat = string.Concat("USE [", db, "]");',
      '        var formatted = string.Format("USE [{0}]", db);',
      '        if (batch.StartsWith("USE [", StringComparison.Ordinal)) return;',
      '    }',
      '}'
    ].join('\n')
    expect(matches('Demo.cs', sample, changeDatabaseCall)).toEqual(['Demo.cs:4'])
    expect(matches('Demo.cs', sample, clientUseSql)).toEqual(['Demo.cs:5', 'Demo.cs:6', 'Demo.cs:7', 'Demo.cs:8'])
  })
})
