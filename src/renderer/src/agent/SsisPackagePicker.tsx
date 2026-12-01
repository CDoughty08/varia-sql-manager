// The SSIS step's package field (docs/sql-server-agent.md › SSIS package steps; mock docs/mockups/ssis-package-picker.html): one
// combobox that holds the package's path. Typing searches every folder, project and package name in SSISDB (ssis-package-search.ts);
// click, double-click or Enter on a package writes it into the field. Esc or leaving the field keeps the current package.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  findSsisPackage, parseSsisPackagePath, searchSsisPackages, ssisEntryPath, ssisMatchRanges, ssisPackageKey, ssisPackageTree, ssisRevealKeys, ssisSearchTerms,
  type SsisPackageEntry
} from '../../../shared/agent/ssis-package-search.ts'
import Icon from '../Icon'

type PackageRef = Pick<SsisPackageEntry, 'folder' | 'project' | 'name'>
type Row =
  | { readonly kind: 'heading'; readonly key: string; readonly label: string }
  | { readonly kind: 'folder' | 'project'; readonly key: string; readonly depth: number; readonly label: string; readonly open: boolean }
  | { readonly kind: 'package'; readonly key: string; readonly depth: number; readonly entry: SsisPackageEntry; readonly where: boolean }

export interface SsisPackagePickerProps {
  readonly id: string
  readonly index?: { readonly packages: readonly SsisPackageEntry[]; readonly truncated: boolean }
  readonly loading: boolean
  readonly error?: string
  readonly current?: PackageRef
  readonly recent: readonly SsisPackageEntry[]
  readonly editable: boolean
  readonly onPick: (entry: PackageRef & { readonly entryPoint?: boolean }) => void
}

/** `text` with the terms' matches marked. */
function Marked({ text, terms }: { readonly text: string; readonly terms: readonly string[] }): ReactNode {
  const ranges = ssisMatchRanges(text, terms)
  if (!ranges.length) return text
  const out: ReactNode[] = []
  let at = 0
  for (const [start, end] of ranges) {
    if (start > at) out.push(text.slice(at, start))
    out.push(<mark key={start}>{text.slice(start, end)}</mark>)
    at = end
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}

const plural = (count: number, one: string) => `${count.toLocaleString()} ${one}${count === 1 ? '' : 's'}`
const projectCount = (packages: readonly SsisPackageEntry[]) => new Set(packages.map(item => JSON.stringify([item.folder, item.project]))).size

export default function SsisPackagePicker({ id, index, loading, error, current, recent, editable, onPick }: SsisPackagePickerProps) {
  const currentPath = current ? ssisEntryPath(current) : ''
  /** What the field shows while the user edits it; undefined shows the current package. */
  const [text, setText] = useState<string>()
  const [open, setOpen] = useState(false)
  const [browse, setBrowse] = useState(false)
  const [mode, setMode] = useState<'list' | 'tree'>('list')
  const [active, setActive] = useState(0)
  /** Folds the user changed: search results start open, the browse tree closed. */
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set())
  const input = useRef<HTMLInputElement>(null)
  const shown = text ?? currentPath
  const packages = index?.packages ?? []
  const typed = useMemo(() => ssisSearchTerms(shown), [shown])
  const searching = !browse && text !== undefined && typed.length > 0
  /** The words matches are marked with: none outside a search. */
  const terms = searching ? typed : []
  const hits = useMemo(() => searching ? searchSsisPackages(packages, shown) : [], [searching, packages, shown])
  const found = current && index ? findSsisPackage(packages, currentPath) : undefined

  const rows = useMemo<Row[]>(() => {
    if (!index) return []
    if (searching) {
      if (mode === 'list') return hits.map(entry => ({ kind: 'package', key: ssisPackageKey(entry), depth: 0, entry, where: true }))
      return ssisPackageTree(hits, true, toggled).map(row => row.kind === 'package' ? { kind: 'package', key: row.key, depth: row.depth, entry: row.entry, where: false } : row)
    }
    const out: Row[] = []
    const known = recent.map(item => findSsisPackage(packages, ssisEntryPath(item))).filter((item): item is SsisPackageEntry => !!item)
    if (known.length && !browse) {
      out.push({ kind: 'heading', key: 'recent', label: 'Recent' })
      for (const entry of known) out.push({ kind: 'package', key: 'recent:' + ssisPackageKey(entry), depth: 0, entry, where: true })
      out.push({ kind: 'heading', key: 'all', label: 'All folders' })
    }
    for (const row of ssisPackageTree(packages, false, toggled)) out.push(row.kind === 'package' ? { kind: 'package', key: row.key, depth: row.depth, entry: row.entry, where: false } : row)
    return out
  }, [index, searching, mode, hits, toggled, recent, packages, browse])
  const choosable = rows.map((row, at) => row.kind === 'heading' ? -1 : at).filter(at => at >= 0)
  const activeRow = choosable.includes(active) ? active : choosable[0] ?? -1

  useEffect(() => {
    if (open && activeRow >= 0) document.getElementById(`${id}-opt-${activeRow}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeRow, id])

  const show = (all: boolean) => {
    setOpen(true)
    setBrowse(all)
    setActive(0)
    // The browse tree opens on the current package.
    if (all || text === undefined) setToggled(new Set(current ? ssisRevealKeys(current) : []))
  }
  const close = () => { setOpen(false); setBrowse(false); setText(undefined) }
  const commit = (entry: PackageRef & { readonly entryPoint?: boolean }) => {
    close()
    onPick(entry)
    requestAnimationFrame(() => input.current?.select())
  }
  const toggle = (key: string) => setToggled(prior => { const next = new Set(prior); if (next.has(key)) next.delete(key); else next.add(key); return next })
  const choose = (at: number) => {
    const row = rows[at]
    if (!row || row.kind === 'heading') return
    if (row.kind === 'package') commit(row.entry)
    else toggle(row.key)
  }
  const move = (by: number) => {
    if (!choosable.length) return
    const at = Math.max(0, choosable.indexOf(activeRow))
    setActive(choosable[Math.min(choosable.length - 1, Math.max(0, at + by))]!)
  }
  const key = (event: KeyboardEvent<HTMLInputElement>) => {
    const row = rows[activeRow]
    if (event.key === 'ArrowDown' && event.altKey) show(true)
    else if (event.key === 'ArrowDown') { if (open) move(1); else show(false) }
    else if (event.key === 'ArrowUp') { if (open) move(-1) }
    else if (event.key === 'PageDown' && open) move(10)
    else if (event.key === 'PageUp' && open) move(-10)
    else if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && open && row && (row.kind === 'folder' || row.kind === 'project')) {
      if ((event.key === 'ArrowRight') !== row.open) toggle(row.key)
    } else if (event.key === 'Enter') {
      const pasted = findSsisPackage(packages, shown)
      const path = parseSsisPackagePath(shown)
      if (text !== undefined && pasted) commit(pasted)
      // With no complete list to check against, a pasted path is taken as written.
      else if (text !== undefined && path && (!index || index.truncated)) commit(path)
      else if (open && activeRow >= 0) choose(activeRow)
      else return
    } else if (event.key === 'Escape' && (open || text !== undefined)) { close(); input.current?.select() }
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  const listId = `${id}-packages`
  const count = !index ? '' : searching ? (hits.length ? `${plural(hits.length, 'package')} in ${plural(projectCount(hits), 'project')}` : '')
    : `${plural(packages.length, 'package')} in ${plural(projectCount(packages), 'project')}`
  const status = !current || text !== undefined ? undefined
    : found ? <span className="agent-ssis-status" data-tone="ok"><Icon name="check" />In SSISDB</span>
      : index && !index.truncated ? <span className="agent-ssis-status" data-tone="warning"><Icon name="warning" />Not in SSISDB</span> : undefined

  return <div className="agent-ssis-combo">
    <div className="agent-ssis-field" data-open={open || undefined}>
      <Icon name="search" />
      <input ref={input} id={`${id}-package`} type="text" role="combobox" aria-label="Package" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
        aria-activedescendant={open && activeRow >= 0 ? `${id}-opt-${activeRow}` : undefined} spellCheck={false} autoComplete="off" maxLength={1_024} disabled={!editable}
        data-path={text === undefined && !!current || undefined}
        placeholder="Search folders, projects and packages, or paste \SSISDB\Folder\Project\Package.dtsx" value={shown}
        onFocus={event => { if (text === undefined) event.currentTarget.select() }}
        onMouseDown={() => { if (!open) show(false) }}
        onChange={event => { setText(event.target.value); setOpen(true); setBrowse(false); setActive(0); setToggled(new Set()) }}
        onBlur={() => close()}
        onKeyDown={key} />
      {status}
      <button type="button" className="agent-ssis-browse" disabled={!editable} title="Browse every folder (Alt+Down)" aria-label="Browse SSISDB"
        onMouseDown={event => event.preventDefault()} onClick={() => { input.current?.focus(); if (open && browse) close(); else show(true) }}>Browse</button>
    </div>
    {open && <div className="agent-ssis-pop" onMouseDown={event => event.preventDefault()}>
      <div className="agent-ssis-pophead">
        <span className="agent-ssis-count">{count}</span>
        {searching && <span className="segmented" role="radiogroup" aria-label="Show results as">
          {(['list', 'tree'] as const).map(value => <button key={value} type="button" role="radio" className="segmented-option" aria-checked={mode === value}
            onClick={() => { setMode(value); setActive(0) }}><Icon name={value === 'list' ? 'list-flat' : 'list-tree'} />{value === 'list' ? 'List' : 'Tree'}</button>)}
        </span>}
      </div>
      {index?.truncated && <p className="agent-ssis-note" role="note"><Icon name="warning" />{`SSISDB has more packages than the ${packages.length.toLocaleString()} searched here. Narrow by folder, or paste the package's path.`}</p>}
      {error && <p className="property-field-error agent-ssis-note" role="alert"><Icon name="error" />{`SSISDB could not be read: ${error} Paste the package's path to use it anyway.`}</p>}
      {!index && !error && loading && <p className="field-note agent-ssis-note"><Icon name="loading" spin />Reading SSISDB…</p>}
      {index && searching && !hits.length && <p className="field-note agent-ssis-note">{`No folder, project or package matches “${shown.trim()}”. Every word must appear in the path.`}</p>}
      {index && !searching && !packages.length && <p className="field-note agent-ssis-note">SSISDB has no packages this login can read.</p>}
      <div id={listId} role="listbox" aria-label="Packages in SSISDB" className="agent-ssis-list">
        {rows.map((row, at) => {
          if (row.kind === 'heading') return <div key={row.key} role="presentation" className="agent-ssis-heading">{row.label}</div>
          const selected = at === activeRow
          const common = { id: `${id}-opt-${at}`, role: 'option', 'aria-selected': selected, className: 'agent-ssis-option', 'data-active': selected || undefined, style: { paddingLeft: `calc(var(--varia-space-2) + ${row.depth} * var(--varia-space-4))` } } as const
          if (row.kind === 'package') {
            const isCurrent = !!current && current.folder === row.entry.folder && current.project === row.entry.project && current.name === row.entry.name
            return <div key={row.key} {...common} aria-label={`${row.entry.name}, ${row.entry.folder} › ${row.entry.project}`} onMouseEnter={() => setActive(at)} onClick={() => choose(at)}>
              <Icon name="ssis-package" /><span className="agent-ssis-name"><Marked text={row.entry.name} terms={terms} /></span>
              {row.where && <span className="agent-ssis-where"><Marked text={row.entry.folder} terms={terms} /> › <Marked text={row.entry.project} terms={terms} /></span>}
              {isCurrent && <span className="agent-ssis-where">· current</span>}
              {!row.entry.entryPoint && <span className="agent-step-tag">not an entry point</span>}
            </div>
          }
          return <div key={row.key} {...common} aria-expanded={row.open} onMouseEnter={() => setActive(at)} onClick={() => choose(at)}>
            <Icon name={row.open ? 'chevron-down' : 'chevron-right'} /><Icon name={row.kind === 'folder' ? 'folder-library' : 'project'} />
            <span className="agent-ssis-name"><Marked text={row.label} terms={terms} /></span>
          </div>
        })}
      </div>
      <div className="agent-ssis-foot field-note"><span><kbd aria-label="Up"><Icon name="arrow-up" /></kbd><kbd aria-label="Down"><Icon name="arrow-down" /></kbd> move</span><span><kbd>Enter</kbd> use package</span><span><kbd aria-label="Left"><Icon name="arrow-left" /></kbd><kbd aria-label="Right"><Icon name="arrow-right" /></kbd> fold</span><span><kbd>Esc</kbd> keep current</span><span>Every word must match</span></div>
    </div>}
  </div>
}
