import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

// Recent Expensive Queries knows Varia's own statements by the comment their text starts with (backend OwnSql.cs). A statement run through
// sp_executesql has a text of its own, so each one a background read passes on as @stmt has to carry the comment itself; what the user asked
// for (object actions, scripts, Table Designer) never does. The backend's checks cover the prologues and the texts they can build.
const root = join(__dirname, '..', 'backend', 'Varia.Backend')
const asked = ['Actions/', 'Designer/', 'Scripting/']
const passed = readdirSync(root, { recursive: true, encoding: 'utf8' })
  .filter(name => name.endsWith('.cs') && !/(^|[\\/])(bin|obj)[\\/]/.test(name))
  .flatMap(name => readFileSync(join(root, name), 'utf8').split(/\r?\n/).filter(line => /\bAdd\(.*"@stmt"/.test(line)).map(line => ({ file: relative(root, join(root, name)).replaceAll('\\', '/'), line: line.trim() })))
const byUser = (file: string) => asked.some(folder => file.startsWith(folder))

describe('the statements the backend passes to sp_executesql', () => {
  it('carry Varia\'s comment in every background read', () => {
    const reads = passed.filter(({ file }) => !byUser(file))
    expect([...new Set(reads.map(({ file }) => file))].sort()).toEqual(['Explorer/ExplorerService.cs', 'Language/DefinitionService.cs', 'Search/ObjectSearchService.cs', 'SqlService.cs'])
    // tables.columns' constant has the comment in it, which ActivityQueryChecks holds.
    expect(reads.filter(({ line }) => !line.includes('OwnSql.Mark(') && !line.includes('Value = ColumnsSql'))).toEqual([])
  })
  it('do not carry it in what the user asks to run', () => {
    const users = passed.filter(({ file }) => byUser(file))
    expect(users.length).toBeGreaterThan(5)
    expect(users.filter(({ line }) => line.includes('OwnSql'))).toEqual([])
  })
})
