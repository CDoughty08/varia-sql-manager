import { describe, expect, it } from 'vitest'
import { nameEnds, serverNameParts } from '../src/shared/server-name'
import { selectorParts } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'

describe('server names in narrow places', () => {
  it('sets a host\'s domain apart from its own name, instance and port', () => {
    expect(serverNameParts('sql01.corp.contoso.com')).toEqual({ name: 'sql01', domain: 'corp.contoso.com' })
    expect(serverNameParts('sql01.corp.contoso.com\\SALES,1433')).toEqual({ name: 'sql01\\SALES,1433', domain: 'corp.contoso.com' })
    expect(serverNameParts('tcp:sales.database.windows.net,1433')).toEqual({ name: 'tcp:sales,1433', domain: 'database.windows.net' })
  })
  it('leaves names without a domain and addresses whole', () => {
    for (const server of ['localhost', '.', '.\\SQLEXPRESS', '(localdb)\\MSSQLLocalDB', 'sql01\\SALES', '10.0.0.5', '10.0.0.5,1433', '10.0.0.5\\SALES', 'fe80::1', 'np:\\\\sql01.corp\\pipe\\sql\\query', '']) {
      expect(serverNameParts(server), server).toEqual({ name: server })
    }
  })
  it('keeps the end of a long name, where the nodes of a cluster differ, with its instance and port', () => {
    expect(nameEnds('PROD-SQLCLUSTER-EU-WEST-01')).toEqual({ start: 'PROD-SQLCLUSTER-EU', end: '-WEST-01' })
    expect(nameEnds('PROD-SQLCLUSTER-EU-WEST-02\\REPORTING,1433')).toEqual({ start: 'PROD-SQLCLUSTER-EU', end: '-WEST-02\\REPORTING,1433' })
    expect(nameEnds('sql-prod-01')).toEqual({ start: 'sql-prod-01', end: '' })
    // Cut between characters, never inside one.
    const parts = nameEnds('serveur-\u{1F600}-\u{1F600}23456')
    expect(parts.start + parts.end).toBe('serveur-\u{1F600}-\u{1F600}23456')
    expect(parts.end).toBe('\u{1F600}-\u{1F600}23456')
  })
  const declared = (selector: string, property: string) => stylesheetRules().filter(rule => !rule.at.length && selectorParts(rule.selector).includes(selector))
    .flatMap(rule => rule.declarations.filter(declaration => declaration.property === property).map(declaration => declaration.value))
  it('gives way before the counts beside it wrap, in Object Explorer\'s search summary', () => {
    // From 5em up to its text, so a short name takes only its own width and nothing is between it and the counts.
    expect(['flex', 'min-width', 'max-width'].flatMap(property => declared('.object-search-scope-server', property))).toEqual(['1 1 5em', '0', 'max-content'])
    // Any shrink of its own would wrap the counts by a fraction of a pixel.
    expect(declared('.object-search-scope-summary', 'flex')).toEqual(['none'])
  })
  it('lets the start give way first, and the end only when it alone is wider than the room', () => {
    expect(declared('.middle-ellipsis > span', 'text-overflow')).toEqual(['ellipsis'])
    expect(declared('.middle-ellipsis > span:first-child', 'flex')).toEqual(['0 1 auto'])
    expect(declared('.middle-ellipsis > span:last-child', 'flex')).toEqual(['none'])
    expect(declared('.middle-ellipsis > span:last-child', 'max-width')).toEqual(['calc(100% - 1.25em)'])
  })
})
