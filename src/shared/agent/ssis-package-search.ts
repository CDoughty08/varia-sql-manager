/** The Agent SSIS step's package picker: search, ranking, highlighting and the tree, over the packages view's list
 *  (ssis.describe view 'packages'). Pure, so the renderer only draws what these return. */

export interface SsisPackageEntry { readonly folder: string; readonly project: string; readonly name: string; readonly entryPoint: boolean }

/** Recent packages the picker keeps per server for the app session. */
export const ssisRecentLimit = 5

export const ssisEntryPath = (entry: Pick<SsisPackageEntry, 'folder' | 'project' | 'name'>) => `\\SSISDB\\${entry.folder}\\${entry.project}\\${entry.name}`
const same = (a: Pick<SsisPackageEntry, 'folder' | 'project' | 'name'>, b: Pick<SsisPackageEntry, 'folder' | 'project' | 'name'>) =>
  a.folder === b.folder && a.project === b.project && a.name === b.name

/** The words a query matches: split on spaces and backslashes, lowercased, without the catalog's own name. */
export function ssisSearchTerms(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[\s\\]+/).filter(term => term && term !== 'ssisdb'))]
}

/** A pasted `\SSISDB\Folder\Project\Package` (the leading backslash and the catalog's case optional), or undefined. */
export function parseSsisPackagePath(text: string): { folder: string; project: string; name: string } | undefined {
  const parts = text.trim().replace(/^\\/, '').split('\\')
  if (parts.length !== 4 || parts[0]!.toLowerCase() !== 'ssisdb' || parts.slice(1).some(part => !part)) return undefined
  return { folder: parts[1]!, project: parts[2]!, name: parts[3]! }
}

/** The listed package a pasted path names (names compared without case, as SSISDB's collation usually does). */
export function findSsisPackage(packages: readonly SsisPackageEntry[], text: string): SsisPackageEntry | undefined {
  const path = parseSsisPackagePath(text)
  if (!path) return undefined
  const lower = (value: string) => value.toLowerCase()
  return packages.find(item => same(item, path)) ?? packages.find(item => lower(item.folder) === lower(path.folder) && lower(item.project) === lower(path.project) && lower(item.name) === lower(path.name))
}

/** Packages every term appears in (folder, project or package name), ranked: terms in the package name first (a prefix
 *  before a substring), then the shorter path, then the path in order. A term that names a folder or project keeps all of
 *  its packages. No terms: none. */
export function searchSsisPackages(packages: readonly SsisPackageEntry[], text: string): SsisPackageEntry[] {
  const terms = ssisSearchTerms(text)
  if (!terms.length) return []
  const scored: { entry: SsisPackageEntry; score: number; path: string }[] = []
  for (const entry of packages) {
    const folder = entry.folder.toLowerCase(), project = entry.project.toLowerCase(), name = entry.name.toLowerCase()
    let score = 0, all = true
    for (const term of terms) {
      if (name.startsWith(term)) score -= 3
      else if (name.includes(term)) score -= 2
      else if (!folder.includes(term) && !project.includes(term)) { all = false; break }
    }
    if (all) scored.push({ entry, score, path: ssisEntryPath(entry) })
  }
  return scored.sort((a, b) => a.score - b.score || a.path.length - b.path.length || ordered(a.path, b.path)).map(item => item.entry)
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
const ordered = (a: string, b: string) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)

/** Where the terms appear in `text`, as merged [start, end) ranges, for highlighting. */
export function ssisMatchRanges(text: string, terms: readonly string[]): [number, number][] {
  const lower = text.toLowerCase(), marks: [number, number][] = []
  for (const term of terms) for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + 1)) marks.push([at, at + term.length])
  marks.sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const mark of marks) {
    const last = merged[merged.length - 1]
    if (last && mark[0] <= last[1]) last[1] = Math.max(last[1], mark[1])
    else merged.push([mark[0], mark[1]])
  }
  return merged
}

/** One drawn row of the tree: a folder, a project or a package, with its depth and whether it is open. */
export type SsisTreeRow =
  | { readonly kind: 'folder'; readonly key: string; readonly depth: 0; readonly label: string; readonly open: boolean; readonly count: number }
  | { readonly kind: 'project'; readonly key: string; readonly depth: 1; readonly label: string; readonly open: boolean; readonly count: number }
  | { readonly kind: 'package'; readonly key: string; readonly depth: 2; readonly label: string; readonly entry: SsisPackageEntry }

export const ssisFolderKey = (folder: string) => JSON.stringify(['f', folder])
export const ssisProjectKey = (folder: string, project: string) => JSON.stringify(['p', folder, project])
export const ssisPackageKey = (entry: Pick<SsisPackageEntry, 'folder' | 'project' | 'name'>) => JSON.stringify(['k', entry.folder, entry.project, entry.name])

/** The packages as a folder › project › package tree in path order. A folder or project is open when `openByDefault` and not
 *  in `toggled`, or closed by default and in `toggled`: search results start open, the browse tree starts closed. */
export function ssisPackageTree(packages: readonly SsisPackageEntry[], openByDefault: boolean, toggled: ReadonlySet<string>): SsisTreeRow[] {
  const isOpen = (key: string) => openByDefault !== toggled.has(key)
  const folders = new Map<string, Map<string, SsisPackageEntry[]>>()
  for (const entry of packages) {
    let projects = folders.get(entry.folder)
    if (!projects) folders.set(entry.folder, projects = new Map())
    let list = projects.get(entry.project)
    if (!list) projects.set(entry.project, list = [])
    list.push(entry)
  }
  const rows: SsisTreeRow[] = []
  for (const folder of [...folders.keys()].sort(ordered)) {
    const projects = folders.get(folder)!, key = ssisFolderKey(folder), open = isOpen(key)
    rows.push({ kind: 'folder', key, depth: 0, label: folder, open, count: [...projects.values()].reduce((sum, list) => sum + list.length, 0) })
    if (!open) continue
    for (const project of [...projects.keys()].sort(ordered)) {
      const list = projects.get(project)!, projectKey = ssisProjectKey(folder, project), projectOpen = isOpen(projectKey)
      rows.push({ kind: 'project', key: projectKey, depth: 1, label: project, open: projectOpen, count: list.length })
      if (projectOpen) for (const entry of [...list].sort((a, b) => ordered(a.name, b.name))) rows.push({ kind: 'package', key: ssisPackageKey(entry), depth: 2, label: entry.name, entry })
    }
  }
  return rows
}

/** The browse tree's folds that show `entry`: its folder and project, so a set package opens in place. */
export const ssisRevealKeys = (entry: Pick<SsisPackageEntry, 'folder' | 'project'>) => [ssisFolderKey(entry.folder), ssisProjectKey(entry.folder, entry.project)]

/** `entry` first in the recent list, once, at most ssisRecentLimit long. */
export function withRecentSsisPackage(recent: readonly SsisPackageEntry[], entry: SsisPackageEntry): SsisPackageEntry[] {
  return [entry, ...recent.filter(item => !same(item, entry))].slice(0, ssisRecentLimit)
}
