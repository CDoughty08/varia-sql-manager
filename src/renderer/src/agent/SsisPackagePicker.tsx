// The SSIS step's package field (docs/sql-server-agent.md › SSIS package steps; mock docs/mockups/ssis-package-picker.html): one
// combobox that holds the package's path. Typing searches every folder, project and package name in SSISDB (ssis-package-search.ts);
// click or Enter on a package writes it into the field. Esc or leaving the field keeps the current package.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  findSsisPackage, parseSsisPackagePath, searchSsisPackages, ssisEntryPath, ssisMatchRanges, ssisPackageKey, ssisPackageTree, ssisRevealKeys, ssisSearchTerms,
  type SsisPackageEntry
} from '../../../shared/agent/ssis-package-search.ts'
import Icon from '../Icon'
import TabLabel from '../kit/TabLabel'

type PackageRef = Pick<SsisPackageEntry, 'folder' | 'project' | 'name'>
type Row =
  | { readonly kind: 'folder' | 'project'; readonly key: string; readonly depth: number; readonly label: string; readonly open: boolean }
  | { readonly kind: 'package'; readonly key: string; readonly depth: number; readonly entry: SsisPackageEntry; readonly where: boolean }
/** Rows under an optional group label (Recent, All folders); a search has one unlabelled section. */
interface Section { readonly label?: string; readonly rows: readonly Row[] }

/** Rows the list draws at most; more say how many were left out, so a broad word or a large project stays quick with a 5,000-package catalog. */
export const ssisPickerRowLimit = 300

export interface SsisPackagePickerProps {
  readonly id: string
  readonly index?: { readonly packages: readonly SsisPackageEntry[]; readonly truncated: boolean }
  readonly loading: boolean
  readonly error?: string
  readonly current?: PackageRef
  readonly recent: readonly SsisPackageEntry[]
  readonly editable: boolean
  readonly onPick: (entry: PackageRef & { readonly entryPoint?: boolean }) => void
  /** Read SSISDB's packages again (deployed since the tab opened, or after a failed read). */
  readonly onRefresh: () => void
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
const countLine = (packages: readonly SsisPackageEntry[]) =>
  `${plural(packages.length, 'package')} in ${plural(new Set(packages.map(item => JSON.stringify([item.folder, item.project]))).size, 'project')}`
const treeRows = (rows: ReturnType<typeof ssisPackageTree>): Row[] => rows.map(row => row.kind === 'package' ? { kind: 'package', key: row.key, depth: row.depth, entry: row.entry, where: false } : row)

export default function SsisPackagePicker({ id, index, loading, error, current, recent, editable, onPick, onRefresh }: SsisPackagePickerProps) {
  const currentPath = current ? ssisEntryPath(current) : ''
  /** What the field shows while the user edits it; undefined shows the current package. */
  const [text, setText] = useState<string>()
  const [open, setOpen] = useState(false)
  const [browse, setBrowse] = useState(false)
  const [mode, setMode] = useState<'list' | 'tree'>('list')
  /** The highlighted row, once the keys or the pointer move it; until then the first package of a search, or the current package. */
  const [active, setActive] = useState<number>()
  /** Whether the keys moved the highlight: only then does it win over a pasted path, and do Left and Right fold. */
  const [keyed, setKeyed] = useState(false)
  /** Folds the user changed: search results start open, the browse tree closed. */
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set())
  const input = useRef<HTMLInputElement>(null)
  const shown = text ?? currentPath
  const packages = useMemo(() => index?.packages ?? [], [index])
  const typed = useMemo(() => ssisSearchTerms(shown), [shown])
  const searching = !browse && text !== undefined && typed.length > 0
  /** The words matches are marked with: none outside a search. */
  const terms = searching ? typed : []
  const hits = useMemo(() => searching ? searchSsisPackages(packages, shown) : [], [searching, packages, shown])
  const found = useMemo(() => current && index ? findSsisPackage(packages, ssisEntryPath(current)) : undefined, [current, index, packages])
  const catalogCount = useMemo(() => countLine(packages), [packages])
  const hitCount = useMemo(() => hits.length ? countLine(hits) : '', [hits])
  const reveal = () => new Set(current ? ssisRevealKeys(current) : [])

  const { sections, left } = useMemo<{ sections: Section[]; left: number }>(() => {
    if (!index) return { sections: [], left: 0 }
    if (searching) {
      const all = mode === 'list' ? hits.map((entry): Row => ({ kind: 'package', key: ssisPackageKey(entry), depth: 0, entry, where: true })) : treeRows(ssisPackageTree(hits, true, toggled))
      return { sections: [{ rows: all.slice(0, ssisPickerRowLimit) }], left: Math.max(0, all.length - ssisPickerRowLimit) }
    }
    const all = treeRows(ssisPackageTree(packages, false, toggled))
    const tree = all.slice(0, ssisPickerRowLimit), left = all.length - tree.length
    const known = recent.map(item => findSsisPackage(packages, ssisEntryPath(item))).filter((item): item is SsisPackageEntry => !!item)
    if (!known.length || browse) return { sections: [{ rows: tree }], left }
    return { sections: [{ label: 'Recent', rows: known.map((entry): Row => ({ kind: 'package', key: 'recent:' + ssisPackageKey(entry), depth: 0, entry, where: true })) }, { label: 'All folders', rows: tree }], left }
  }, [index, searching, mode, hits, toggled, recent, packages, browse])
  const rows = useMemo(() => sections.flatMap(section => section.rows), [sections])
  const firstPackage = rows.findIndex(row => row.kind === 'package')
  const currentRow = useMemo(() => found ? rows.findIndex(row => row.kind === 'package' && row.entry === found) : -1, [found, rows])
  const moved = active !== undefined && active < rows.length
  const navigated = moved && keyed
  const activeRow = moved ? active : searching ? firstPackage : currentRow >= 0 ? currentRow : rows.length ? 0 : -1

  useEffect(() => {
    if (open && activeRow >= 0) input.current?.ownerDocument.getElementById(`${id}-opt-${activeRow}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeRow, id])

  const show = (all: boolean) => {
    setOpen(true)
    setBrowse(all)
    setActive(undefined); setKeyed(false)
    // The browse tree opens on the current package.
    if (all || text === undefined) setToggled(reveal())
  }
  const close = () => { setOpen(false); setBrowse(false); setText(undefined); setActive(undefined); setKeyed(false) }
  const commit = (entry: PackageRef & { readonly entryPoint?: boolean }) => {
    close()
    onPick(entry)
    requestAnimationFrame(() => input.current?.select())
  }
  const toggle = (key: string) => setToggled(prior => { const next = new Set(prior); if (next.has(key)) next.delete(key); else next.add(key); return next })
  const choose = (at: number) => {
    const row = rows[at]
    if (!row) return
    if (row.kind === 'package') commit(row.entry)
    else toggle(row.key)
  }
  const move = (by: number) => {
    if (!rows.length) return
    setActive(Math.min(rows.length - 1, Math.max(0, Math.max(0, activeRow) + by)))
    setKeyed(true)
  }
  const key = (event: KeyboardEvent<HTMLInputElement>) => {
    const row = rows[activeRow]
    if (event.key === 'ArrowDown' && event.altKey) show(true)
    else if (event.key === 'ArrowDown') { if (open) move(1); else show(false) }
    else if (event.key === 'ArrowUp') { if (open) move(-1) }
    else if (event.key === 'PageDown' && open) move(10)
    else if (event.key === 'PageUp' && open) move(-10)
    // Left and Right fold the row the user moved to; until then they move the caret.
    else if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && open && navigated && row && row.kind !== 'package' && (event.key === 'ArrowRight') !== row.open) toggle(row.key)
    else if (event.key === 'Enter') {
      const pasted = text === undefined ? undefined : findSsisPackage(packages, shown)
      const path = text === undefined ? undefined : parseSsisPackagePath(shown)
      // A row the keys moved to wins; then a full path as written (listed, or flagged Not in SSISDB once picked); then the highlighted row.
      // An unedited or cleared field keeps the current package.
      if (open && navigated) choose(activeRow)
      else if (pasted) commit(pasted)
      else if (path) commit(path)
      else if (text === undefined || !text.trim()) { if (open) close(); else return }
      else if (open && activeRow >= 0) choose(activeRow)
      else return
    } else if (event.key === 'Escape' && (open || text !== undefined)) { close(); input.current?.select() }
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  const listId = `${id}-packages`
  const count = !index ? '' : searching ? hitCount : catalogCount
  const status = !current || text !== undefined ? undefined
    : found ? <span className="agent-ssis-status" data-tone="ok" title="In SSISDB"><Icon name="check" /><span className="agent-ssis-status-text">In SSISDB</span></span>
      : index && !index.truncated ? <span className="agent-ssis-status" data-tone="warning" title="Not in SSISDB"><Icon name="warning" /><span className="agent-ssis-status-text">Not in SSISDB</span></span> : undefined
  let at = -1
  const option = (row: Row) => {
    const position = ++at, selected = position === activeRow
    const common = {
      id: `${id}-opt-${position}`, role: 'option', 'aria-selected': selected, className: 'agent-ssis-option', 'data-active': selected || undefined,
      style: { paddingLeft: `calc(var(--varia-space-2) + ${row.depth} * var(--varia-space-4))` }, onMouseEnter: () => { setActive(position); setKeyed(false) }, onClick: () => choose(position)
    } as const
    if (row.kind === 'package') {
      const { entry } = row
      const isCurrent = !!current && current.folder === entry.folder && current.project === entry.project && current.name === entry.name
      return <div key={row.key} {...common} title={ssisEntryPath(entry)} aria-label={`${entry.name}, ${entry.folder} › ${entry.project}`}>
        <Icon name="ssis-package" /><span className="agent-ssis-name"><Marked text={entry.name} terms={terms} /></span>
        {row.where && <span className="agent-ssis-where"><Marked text={entry.folder} terms={terms} /> › <Marked text={entry.project} terms={terms} /></span>}
        {isCurrent && <span className="agent-ssis-where">· current</span>}
        {!entry.entryPoint && <span className="agent-step-tag">not an entry point</span>}
      </div>
    }
    return <div key={row.key} {...common} aria-label={`${row.label}, ${row.kind}, ${row.open ? 'expanded' : 'collapsed'}`}>
      <Icon name={row.open ? 'chevron-down' : 'chevron-right'} /><Icon name={row.kind === 'folder' ? 'folder-library' : 'project'} />
      <span className="agent-ssis-name"><Marked text={row.label} terms={terms} /></span>
    </div>
  }

  return <div className="agent-ssis-combo">
    <div className="agent-ssis-field" data-open={open || undefined}>
      <Icon name="search" />
      <input ref={input} id={`${id}-package`} type="text" role="combobox" aria-label="Package" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
        aria-activedescendant={open && activeRow >= 0 ? `${id}-opt-${activeRow}` : undefined} spellCheck={false} autoComplete="off" maxLength={1_024} disabled={!editable}
        data-path={text === undefined && !!current || undefined} title={text === undefined && current ? currentPath : undefined}
        placeholder="Search packages, or paste a \SSISDB\… path" value={shown}
        onFocus={event => { if (text === undefined) event.currentTarget.select() }}
        onMouseDown={() => { if (!open) show(false) }}
        onChange={event => {
          const value = event.target.value
          setText(value); setOpen(true); setBrowse(false); setActive(undefined); setKeyed(false)
          // A cleared field browses again, opened on the current package.
          setToggled(value.trim() ? new Set() : reveal())
        }}
        onBlur={() => close()}
        onKeyDown={key} />
      {status}
      <button type="button" className="agent-ssis-browse" disabled={!editable} title="Browse every folder (Alt+Down)" aria-label="Browse SSISDB"
        onMouseDown={event => event.preventDefault()} onClick={() => { input.current?.focus(); if (open && browse) close(); else show(true) }}>Browse</button>
    </div>
    {open && <div className="agent-ssis-pop" onMouseDown={event => event.preventDefault()}>
      {(count || searching || index || error) && <div className="agent-ssis-pophead">
        <span className="agent-ssis-count">{count}</span>
        {searching && <span className="segmented" role="radiogroup" aria-label="Show results as">
          {(['list', 'tree'] as const).map(value => <button key={value} type="button" role="radio" className="segmented-option" aria-checked={mode === value}
            onClick={() => { setMode(value); setActive(undefined); setKeyed(false) }}><Icon name={value === 'list' ? 'list-flat' : 'list-tree'} /><TabLabel text={value === 'list' ? 'List' : 'Tree'} /></button>)}
        </span>}
        <button type="button" className="agent-ssis-refresh" title="Read SSISDB's packages again" aria-label="Read SSISDB again" disabled={loading} onClick={onRefresh}><Icon name={loading ? 'loading' : 'refresh'} spin={loading} /></button>
      </div>}
      {index?.truncated && <p className="agent-ssis-note" role="note"><Icon name="warning" />{`SSISDB lists more packages than the first ${packages.length.toLocaleString()} (by folder, project and name) searched here. Paste a package's full path to use one that is not listed.`}</p>}
      {error && <p className="property-field-error agent-ssis-note" role="alert"><Icon name="error" />{index
        ? `SSISDB could not be read again: ${error} The list below is the one read earlier.`
        : `SSISDB could not be read: ${error} Paste the package's path to use it anyway.`}</p>}
      {!index && !error && loading && <p className="field-note agent-ssis-note"><Icon name="loading" spin />Reading SSISDB…</p>}
      {index && searching && !hits.length && <p className="field-note agent-ssis-note">{`No folder, project or package matches “${shown.trim()}”. Every word must appear in the path.`}</p>}
      {index && !searching && !packages.length && <p className="field-note agent-ssis-note">SSISDB has no packages this login can read.</p>}
      <div id={listId} role="listbox" aria-label="Packages in SSISDB" className="agent-ssis-list">
        {sections.map((section, place) => section.label
          ? <div key={section.label} role="group" aria-labelledby={`${id}-group-${place}`}>
            <div id={`${id}-group-${place}`} role="presentation" className="agent-ssis-heading">{section.label}</div>
            {section.rows.map(option)}
          </div>
          : section.rows.map(option))}
      </div>
      {left > 0 && <p className="field-note agent-ssis-note">{`${plural(left, 'more row')} not shown. ${searching ? 'Type more words to narrow the search.' : 'Type to search for the rest.'}`}</p>}
      <div className="agent-ssis-foot field-note"><span><kbd aria-label="Up"><Icon name="arrow-up" /></kbd><kbd aria-label="Down"><Icon name="arrow-down" /></kbd> move</span><span><kbd>Enter</kbd> use package</span><span><kbd aria-label="Left"><Icon name="arrow-left" /></kbd><kbd aria-label="Right"><Icon name="arrow-right" /></kbd> fold</span><span><kbd>Esc</kbd> keep current</span><span>Every word must match</span></div>
    </div>}
  </div>
}
