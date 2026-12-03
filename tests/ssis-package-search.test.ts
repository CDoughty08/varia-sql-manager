import { describe, expect, it } from 'vitest'
import {
  findSsisPackage, parseSsisPackagePath, searchSsisPackages, ssisEntryPath, ssisFolderKey, ssisMatchRanges, ssisPackageTree, ssisProjectKey, ssisRecentLimit, ssisRevealKeys,
  ssisSearchTerms, withRecentSsisPackage, type SsisPackageEntry
} from '../src/shared/agent/ssis-package-search'

const entry = (folder: string, project: string, name: string, entryPoint = true): SsisPackageEntry => ({ folder, project, name, entryPoint })
const catalog: SsisPackageEntry[] = [
  entry('Finance', 'ETL', 'LoadStaging.dtsx'), entry('Finance', 'ETL', 'LoadStagingSales.dtsx'), entry('Finance', 'ETL', 'Helpers_Lookup.dtsx', false),
  entry('Finance', 'Reporting', 'RefreshCubes.dtsx'), entry('Sales', 'CRMSync', 'PullAccounts.dtsx'), entry('Sales', 'Forecast', 'LoadTargets.dtsx'),
  entry('HR', 'Payroll', 'LoadStagingPayroll.dtsx'), entry('Operations', 'Logistics', 'SalesShipments.dtsx')
]
const names = (list: readonly SsisPackageEntry[]) => list.map(item => item.name)

describe('the SSIS step package search', () => {
  it('splits a query into lowercased words on spaces and backslashes, without the catalog name', () => {
    expect(ssisSearchTerms('  Fin   SALES ')).toEqual(['fin', 'sales'])
    expect(ssisSearchTerms('\\SSISDB\\Finance\\ETL')).toEqual(['finance', 'etl'])
    expect(ssisSearchTerms('load load')).toEqual(['load'])
    expect(ssisSearchTerms('   ')).toEqual([])
  })
  it('keeps a package only when every word appears in its folder, project or name', () => {
    expect(names(searchSsisPackages(catalog, 'fin sales'))).toEqual(['LoadStagingSales.dtsx'])
    expect(names(searchSsisPackages(catalog, 'zzz'))).toEqual([])
    expect(searchSsisPackages(catalog, '')).toEqual([])
  })
  it('brings every package of a folder or project a word names', () => {
    expect(names(searchSsisPackages(catalog, 'reporting'))).toEqual(['RefreshCubes.dtsx'])
    expect(searchSsisPackages(catalog, 'finance').map(item => item.folder)).toEqual(['Finance', 'Finance', 'Finance', 'Finance'])
  })
  it('ranks name prefixes, then name substrings, then folder or project matches, then the shorter path', () => {
    // "sales": SalesShipments starts with it; LoadStagingSales contains it; PullAccounts and LoadTargets are only in the Sales folder, same length, so by path.
    expect(names(searchSsisPackages(catalog, 'sales'))).toEqual(['SalesShipments.dtsx', 'LoadStagingSales.dtsx', 'PullAccounts.dtsx', 'LoadTargets.dtsx'])
    expect(names(searchSsisPackages(catalog, 'load')).slice(0, 2)).toEqual(['LoadStaging.dtsx', 'LoadTargets.dtsx'])
  })
  it('highlights every occurrence of every word, merged where they overlap', () => {
    expect(ssisMatchRanges('LoadStagingSales.dtsx', ['sales', 'stag'])).toEqual([[4, 8], [11, 16]])
    expect(ssisMatchRanges('aaaa', ['aa'])).toEqual([[0, 4]])
    expect(ssisMatchRanges('ETL', ['load'])).toEqual([])
    expect(ssisMatchRanges('StagingSales', ['xyz', 'gsa'])).toEqual([[6, 9]])
  })
})

describe('pasted package paths', () => {
  it('reads \\SSISDB\\Folder\\Project\\Package with or without the leading backslash, in any case', () => {
    expect(parseSsisPackagePath('\\SSISDB\\Finance\\ETL\\LoadStaging.dtsx')).toEqual({ folder: 'Finance', project: 'ETL', name: 'LoadStaging.dtsx' })
    expect(parseSsisPackagePath(' ssisdb\\F\\P\\K ')).toEqual({ folder: 'F', project: 'P', name: 'K' })
    expect(parseSsisPackagePath('\\SSISDB\\Finance\\ETL')).toBeUndefined()
    expect(parseSsisPackagePath('\\Other\\F\\P\\K')).toBeUndefined()
    expect(parseSsisPackagePath('\\SSISDB\\F\\\\K')).toBeUndefined()
  })
  it('finds the listed package a path names, exactly first and then without case', () => {
    expect(findSsisPackage(catalog, ssisEntryPath(catalog[1]!))).toBe(catalog[1])
    expect(findSsisPackage(catalog, '\\ssisdb\\finance\\etl\\loadstagingsales.DTSX')).toBe(catalog[1])
    expect(findSsisPackage(catalog, '\\SSISDB\\Finance\\ETL\\Missing.dtsx')).toBeUndefined()
    expect(findSsisPackage(catalog, 'LoadStaging')).toBeUndefined()
  })
})

describe('the SSIS step package tree', () => {
  it('shows only folders and projects that hold the packages given, opened for search results', () => {
    const rows = ssisPackageTree(searchSsisPackages(catalog, 'staging'), true, new Set())
    expect(rows.map(row => `${row.depth}:${row.label}`)).toEqual(['0:Finance', '1:ETL', '2:LoadStaging.dtsx', '2:LoadStagingSales.dtsx', '0:HR', '1:Payroll', '2:LoadStagingPayroll.dtsx'])
    expect(rows[0]).toMatchObject({ kind: 'folder', open: true, count: 2 })
  })
  it('starts the browse tree closed and opens what is toggled', () => {
    expect(ssisPackageTree(catalog, false, new Set()).map(row => row.label)).toEqual(['Finance', 'HR', 'Operations', 'Sales'])
    const open = ssisPackageTree(catalog, false, new Set(ssisRevealKeys(catalog[4]!)))
    expect(open.map(row => row.label)).toEqual(['Finance', 'HR', 'Operations', 'Sales', 'CRMSync', 'PullAccounts.dtsx', 'Forecast'])
  })
  it('folds a search result branch the user closes', () => {
    const rows = ssisPackageTree(searchSsisPackages(catalog, 'staging'), true, new Set([ssisFolderKey('Finance'), ssisProjectKey('HR', 'Payroll')]))
    expect(rows.map(row => row.label)).toEqual(['Finance', 'HR', 'Payroll'])
  })
  it('keys names that hold quotes or separators apart', () => {
    expect(ssisFolderKey('a","b')).not.toBe(ssisProjectKey('a', 'b'))
    expect(ssisProjectKey('a\\b', 'c')).not.toBe(ssisProjectKey('a', 'b\\c'))
  })
})

describe('recent packages', () => {
  it('puts the newest first, once, up to the limit', () => {
    let recent: SsisPackageEntry[] = []
    for (const item of catalog) recent = withRecentSsisPackage(recent, item)
    expect(recent).toHaveLength(ssisRecentLimit)
    expect(recent[0]).toBe(catalog[catalog.length - 1])
    recent = withRecentSsisPackage(recent, { ...catalog[5]! })
    expect(names(recent)).toEqual(['LoadTargets.dtsx', 'SalesShipments.dtsx', 'LoadStagingPayroll.dtsx', 'PullAccounts.dtsx', 'RefreshCubes.dtsx'])
  })
})
