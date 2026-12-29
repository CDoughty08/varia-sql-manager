import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import MiddleEllipsis from '../src/renderer/src/kit/MiddleEllipsis'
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
    // A short host leaves enough before the cut to give way, and an instance or port is never what a short host costs.
    expect(nameEnds('SQLPROD01\\SALES')).toEqual({ start: 'SQLP', end: 'ROD01\\SALES' })
    expect(nameEnds('10.20.30.40,1433')).toEqual({ start: '10.2', end: '0.30.40,1433' })
    expect(nameEnds('SQL01\\REPORTING')).toEqual({ start: 'SQL0', end: '1\\REPORTING' })
    expect(nameEnds('SQL\\REPORTING_2025')).toEqual({ start: 'SQL', end: '\\REPORTING_2025' })
    // Cut between characters, never inside one.
    const parts = nameEnds('serveur-\u{1F600}-\u{1F600}23456')
    expect(parts.start + parts.end).toBe('serveur-\u{1F600}-\u{1F600}23456')
    expect(parts.end).toBe('\u{1F600}-\u{1F600}23456')
  })
  const declared = (selector: string, property: string) => stylesheetRules().filter(rule => !rule.at.length && selectorParts(rule.selector).includes(selector))
    .flatMap(rule => rule.declarations.filter(declaration => declaration.property === property).map(declaration => declaration.value))
  it('gives way before the counts beside it wrap, in Object Explorer\'s search summary', () => {
    // From room for its first letter and the end it keeps, up to its text, so a short name takes only its own width and nothing is between it and the counts.
    expect(['flex', 'min-width', 'max-width'].flatMap(property => declared('.object-search-scope-server', property))).toEqual(['1 1 max(5em, 1.25em + var(--kept-end, 0) * 0.65em)', '0', 'max-content'])
    // Without that room the counts go below it whole, and neither half of the name is cut for them.
    expect(declared('.object-search-pane-status > .object-search-summary:has(> .object-search-scope-server)', 'flex-wrap')).toEqual(['wrap'])
    // Any shrink of its own would wrap the counts by a fraction of a pixel.
    expect(declared('.object-search-scope-summary', 'flex')).toEqual(['none'])
    // The dot before them is in the name's margin: beside the name it takes that room, on a line of their own it is outside the summary.
    expect([declared('.object-search-scope-dot', 'position'), declared('.object-search-scope-dot', 'inset-inline-end'), declared('.object-search-scope-dot', 'width')]).toEqual([['absolute'], ['100%'], declared('.object-search-scope-server', 'margin-inline-end')])
    expect(declared('.object-search-pane-status > .object-search-summary:has(> .object-search-scope-server)', 'overflow-x')).toEqual(['clip'])
  })
  it('holds the text for screen readers in a positioned box, so a list that scrolls clips it', () => {
    expect(renderToStaticMarkup(createElement(MiddleEllipsis, { start: 'PROD', end: '-WEST-01', spoken: true })))
      .toBe('<span class="middle-ellipsis-spoken"><span class="visually-hidden">PROD-WEST-01</span><span class="middle-ellipsis" aria-hidden="true"><span>PROD</span><span>-WEST-01</span></span></span>')
    expect(declared('.middle-ellipsis-spoken', 'position')).toEqual(['relative'])
  })
  it('cuts nothing that fits, and lets the start give way to its ellipsis before the end does', () => {
    expect(declared('.middle-ellipsis > span', 'text-overflow')).toEqual(['ellipsis'])
    expect(declared('.middle-ellipsis > span:first-child', 'flex')).toEqual(['0 1000000 auto'])
    expect(declared('.middle-ellipsis > span:first-child', 'min-width')).toEqual(['calc-size(max-content, min(size, 1.25em))'])
    expect(declared('.middle-ellipsis > span:last-child', 'flex')).toEqual(['0 1 auto'])
    expect(declared('.middle-ellipsis > span:last-child', 'max-width')).toEqual([])
  })
  it('keeps the last characters visible when even the suffix is too wide', () => {
    expect(['display', 'justify-content', 'text-overflow'].flatMap(property => declared('.middle-ellipsis > span:last-child', property)))
      .toEqual(['flex', 'flex-end', 'clip'])
  })
})
