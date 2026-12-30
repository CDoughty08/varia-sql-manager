import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import type { ApiResult } from '../../../../shared/contracts'
import type { CommandId } from '../../../../shared/commands/catalog'
import { effectiveRules } from '../../../../shared/commands/effective'
import { platforms as allPlatforms, type Platform } from '../../../../shared/commands/keybindings'
import { shortcutSchemes } from '../../../../shared/commands/schemes'
import { shortcutFileSchema, type ShortcutFile } from '../../../../shared/commands/shortcut-schema'
import Icon from '../../Icon'
import { Chip, ChipGroup } from '../../kit/Chip'
import Segmented from '../../kit/Segmented'
import SearchField from '../../kit/SearchField'
import StateChipPopover from '../../kit/StateChipPopover'
import CaptureField, { KeyCaps, type CaptureSource } from './CaptureField'
import { captureFieldId, Sheet } from './ConflictSheet'
import { filterGestureRows, gestureRows, type LinkedSettings } from './gesture-rows'
import ImportPreview, { type ImportMode } from './ImportPreview'
import Inspector from './Inspector'
import MouseView from './MouseView'
import {
  commandRows, draftProblems, importSummary, mergeImport, removeEntries, replaceImport, resetAll, resetAllCounts, resetRow, stagedChanges, type CommandRow, type ImportSummary
} from './shortcut-draft'
import { chipCounts, chipTokens, commandCount, filterShortcutRows, hasToken, isEmptyQuery, parseShortcutQuery, shortcutSearchChars, showsKind, toggleToken, type ChipToken, type ShortcutRowMatch } from './shortcuts-search'
import { windows } from '../../core/windows'
import ShortcutTable, { platformTitles, selectionKey, type ShortcutSelection } from './ShortcutTable'

/** Main's file dialogs, through `ShortcutsService`: Import reads and validates a file without saving it; Export writes one. */
export interface ShortcutsFileApi {
  importFile(): Promise<ApiResult<{ readonly cancelled: true } | { readonly file: ShortcutFile; readonly problems: readonly string[] }>>
  exportFile(file: ShortcutFile): Promise<ApiResult<{ readonly cancelled: boolean }>>
}
export type ShortcutsView = 'all' | 'keyboard' | 'mouse'

interface Props {
  /** The staged file: every edit here makes a new one, which OK saves. */
  readonly draft: ShortcutFile
  /** Main's file, for the staged count. */
  readonly stored: ShortcutFile
  readonly onChange: (next: ShortcutFile) => void
  readonly platform: Platform
  readonly files: ShortcutsFileApi
  readonly capture?: CaptureSource
  /** Main set part of the file aside when it read it: the fixed notice to show once. */
  readonly salvaged?: string
  /** The Options dialog's unsaved value of the settings the Mouse view links to. */
  readonly linked?: LinkedSettings
  /** Opens another Options page (for linked settings in the Mouse view). */
  readonly onOpenPage?: (page: string) => void
  /** Says in the dialog's footer what an action here did. */
  readonly onStatus?: (text: string) => void
  /** Switches to the Mouse view, scrolls this clashing gesture's row into view and focuses it, then says so: a request holds once. */
  readonly revealGesture?: string
  readonly onGestureRevealed?: () => void
  /** Floating save/conflict alert anchored inside the Shortcuts page so it never shifts the table or depends on rail width. */
  readonly overlayAlert?: ReactNode
}

const chipTitles: Readonly<Record<ChipToken, string>> = { modified: 'Modified', conflicts: 'Conflicts', unbound: 'Unbound' }
const cannotImport = 'This file cannot be imported'
const plural = (count: number, one: string, many = one + 's') => `${count} ${count === 1 ? one : many}`
const salvageText = 'Some shortcuts could not be read. Varia kept the valid ones and moved the original file aside. Nothing else changed.'
const selectionOf = (match: ShortcutRowMatch): ShortcutSelection => ({ command: match.row.id, index: match.binding ? match.row.bindings.indexOf(match.binding) : -1 })
/**
 * The row the inspector shows: the selected one; else the same command's first row in the table (its keys changed, or
 * Show other platforms keeps one row a command); else, for a `pinned` command just edited that the filter no longer
 * matches, that command from every row, so the inspector does not jump to another command.
 */
function selectedMatch(order: readonly ShortcutRowMatch[], rows: readonly CommandRow[], selected: ShortcutSelection | undefined, pinned?: CommandId): ShortcutRowMatch | undefined {
  if (!selected) return undefined
  const exact = order.find(match => selectionKey(selectionOf(match)) === selectionKey(selected))
  if (exact) return exact
  const same = order.find(match => match.row.id === selected.command)
  if (same || pinned !== selected.command) return same
  const row = rows.find(item => item.id === pinned)
  return row && { row, binding: row.bindings[selected.index] ?? row.bindings[0], first: true }
}

type SheetState =
  | { readonly kind: 'resetAll'; readonly everywhere: boolean }
  | { readonly kind: 'import'; readonly file: ShortcutFile; readonly summary: ImportSummary; readonly problems: readonly string[] }
  | { readonly kind: 'refused'; readonly title: string; readonly message: string }

/**
 * Tools › Options › Environment › Shortcuts: SSMS's Keyboard page with Varia's mouse gestures. A segmented control shows
 * All, Keyboard or Mouse; the scheme row holds Import, Export and Reset All; the search box takes words, `@` tokens and
 * Record Keys; the table lists every command with its shortcuts, and the inspector below edits the selected one.
 * Every change is staged in `draft` until OK.
 */
export default function ShortcutsPage({ draft, stored, onChange, platform, files, capture, salvaged, linked, onOpenPage, onStatus, revealGesture, onGestureRevealed, overlayAlert }: Props) {
  const [view, setView] = useState<ShortcutsView>('all')
  const [query, setQuery] = useState('')
  const [recording, setRecording] = useState(false)
  const [record, setRecord] = useState<readonly string[]>([])
  const [byPlatform, setByPlatform] = useState(false)
  const [builtInOpen, setBuiltInOpen] = useState(false)
  const [selected, setSelected] = useState<ShortcutSelection>()
  const [sheet, setSheet] = useState<SheetState>()
  const [showSalvage, setShowSalvage] = useState(true)
  const [showNotices, setShowNotices] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pinned, setPinned] = useState<{ readonly command: CommandId; readonly query: string }>()
  const pageRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!revealGesture) return
    if (view !== 'mouse') {
      setView('mouse')
      setRecording(false)
      setRecord([])
      setQuery('')
      return
    }
    const row = pageRef.current?.querySelector<HTMLElement>(`tr[data-gesture="${CSS.escape(revealGesture)}"]`)
    if (!row && query) {
      setQuery('')
      return
    }
    onGestureRevealed?.()
    // The control, not its row: in a low window a row is taller than the room above the message.
    const control = row?.querySelector<HTMLElement>('select') ?? row
    control?.scrollIntoView?.({ block: 'center' })
    control?.focus({ preventScroll: true })
  }, [revealGesture, onGestureRevealed, view, query])

  const effective = useMemo(() => effectiveRules(platform, draft), [platform, draft])
  const rows = useMemo(() => commandRows(draft, platform, effective), [draft, platform, effective])
  // Record Keys replaces the search box in keyboard views, so the text it hides does not filter (and chips are disabled).
  const activeRecording = view !== 'mouse' && recording
  const searched = activeRecording ? '' : query
  const parsed = useMemo(() => parseShortcutQuery(searched), [searched])
  const groups = useMemo(() => filterShortcutRows(rows, searched, activeRecording && record.length ? record : undefined), [rows, searched, activeRecording, record])
  const multiCursorModifier = linked?.multiCursorModifier
  const allGestures = useMemo(
    () => view === 'all' ? gestureRows(draft, platform, '', multiCursorModifier ? { multiCursorModifier } : undefined) : [],
    [view, draft, platform, multiCursorModifier]
  )
  const gestures = useMemo(
    () => view === 'all' && showsKind(parsed, 'mouse') && !(activeRecording && record.length)
      ? filterGestureRows(allGestures, searched) : [],
    [view, parsed, activeRecording, record.length, allGestures, searched]
  )
  const platformRows = useMemo(() => byPlatform ? Object.fromEntries(allPlatforms.map(item => [item, new Map(commandRows(draft, item).map(row => [row.id, row]))])) as unknown as Record<Platform, ReadonlyMap<CommandId, CommandRow>> : undefined, [byPlatform, draft])
  const counts = useMemo(() => chipCounts(rows, allGestures), [rows, allGestures])
  const problems = useMemo(() => draftProblems(draft, platform, effective), [draft, platform, effective])
  const shownCommands = commandCount(groups)
  // The table's order: with Show other platforms, one row a command.
  const order = useMemo(() => groups.flatMap(group => group.rows.filter(match => !platformRows || match.first)), [groups, platformRows])
  const current = selectedMatch(order, rows, selected, pinned?.query === searched ? pinned.command : undefined) ?? order[0]
  /** The inspector edited `current`: it stays on that command while the filter is unchanged, even if it no longer matches. */
  const editCurrent = (next: ShortcutFile) => {
    if (current) { setSelected(selectionOf(current)); setPinned({ command: current.row.id, query: searched }) }
    onChange(next)
  }
  const filtering = !isEmptyQuery(parsed) || (activeRecording && record.length > 0)
  const changeView = (next: ShortcutsView) => {
    setView(next)
    if (next === 'mouse') { setRecording(false); setRecord([]) }
  }

  const searchInput = useRef<HTMLInputElement>(null), viewGroup = useRef<HTMLDivElement>(null)
  /** The link goes with the empty table, so the search box, which recording keys had replaced, has the focus. */
  const clearFilters = () => {
    flushSync(() => { setQuery(''); setRecord([]); setRecording(false) })
    searchInput.current?.focus()
  }
  /** A gesture's row goes with the table: the view it opened has the focus. */
  const showMouse = () => {
    flushSync(() => changeView('mouse'))
    viewGroup.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus()
  }
  const searchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // As in Options' own search box, Enter or Down goes to the results.
    if (event.key === 'Enter' || event.key === 'ArrowDown') {
      event.preventDefault(); event.stopPropagation()
      event.currentTarget.ownerDocument.querySelector<HTMLElement>('.shortcuts-table [data-row][tabindex="0"]')?.focus()
    }
  }
  const startImport = async () => {
    if (busy) return
    setBusy(true); onStatus?.('')
    try {
      const result = await files.importFile()
      if (!result.ok) { setSheet({ kind: 'refused', title: cannotImport, message: `${result.error} Nothing was changed.` }); return }
      if ('cancelled' in result.value) return
      const checked = shortcutFileSchema.safeParse(result.value.file)
      if (!checked.success) { setSheet({ kind: 'refused', title: cannotImport, message: 'It is not a Varia shortcuts file. Nothing was changed.' }); return }
      const file = checked.data as ShortcutFile
      setSheet({ kind: 'import', file, summary: importSummary(draft, file, platform), problems: result.value.problems })
    } finally { setBusy(false) }
  }
  const finishImport = (file: ShortcutFile, mode: ImportMode) => {
    onChange(mode === 'merge' ? mergeImport(draft, file, platform) : replaceImport(draft, file))
    setSheet(undefined)
  }
  const startExport = async () => {
    if (busy) return
    setBusy(true); onStatus?.('')
    try {
      const result = await files.exportFile(draft)
      if (!result.ok) setSheet({ kind: 'refused', title: 'Export failed', message: `${result.error.replace(/\.$/, '')}.` })
      else if (!result.value.cancelled) onStatus?.(`Exported ${plural(draft.bindings.length, 'shortcut')} and ${plural(Object.keys(draft.gestures).length, 'gesture')}, without the defaults`)
    } finally { setBusy(false) }
  }
  const salvage = showSalvage && salvaged !== undefined
  const lapsed = `${problems.length} no longer ${problems.length === 1 ? 'applies' : 'apply'}`
  const noticeLabel = problems.length ? lapsed + (salvage ? ', some not read' : '') : salvage ? 'Some not read' : ''
  /** A settled notice takes its button away: the other notice's button has the focus first, or, as the last one takes the chip too, a control that stays. */
  const settleNotice = (button: HTMLElement, action: () => void) => {
    const other = [...button.closest('.shortcuts-notices')?.querySelectorAll('button') ?? []].find(item => item !== button)
    other?.focus()
    action()
    if (other) return
    setShowNotices(false);
    (windows.activeDocument() ?? document).getElementById('shortcuts-scheme')?.focus()
  }
  const reset = resetAllCounts(draft, platform)
  const staged = stagedChanges(draft, stored)

  return <div ref={pageRef} className="shortcuts-page" data-has-alert={overlayAlert ? 'true' : undefined}>
    <div className="shortcuts-head">
      <div ref={viewGroup} className="shortcuts-head-main">
        <h4 className="shortcuts-title">Keyboard and mouse shortcuts</h4>
        <span id="shortcuts-view-label" className="visually-hidden">Show</span>
        <Segmented id="shortcuts-view" labelledBy="shortcuts-view-label" value={view} onChange={value => changeView(value as ShortcutsView)}
          segments={[{ value: 'all', label: 'All' }, { value: 'keyboard', label: 'Keyboard' }, { value: 'mouse', label: 'Mouse' }]} />
        {noticeLabel && <StateChipPopover open={showNotices} onOpenChange={setShowNotices} tone="warning" placement="below" dismissOnModal={false} autoFocusOnKeyboard
          triggerClassName="shortcuts-notice-chip" triggerTitle={noticeLabel} triggerContent={<><Icon name="warning" /><span className="chip-text">{noticeLabel}</span></>}
          popoverClassName="shortcuts-notices" popoverAriaLabel="Shortcut notices">
          {problems.length > 0 && <div className="shortcuts-notice">
            <div><strong>{problems.length === 1 ? '1 shortcut no longer applies.' : `${problems.length} shortcuts no longer apply.`}</strong> {problems.length === 1 ? 'It stays in the file until you remove it.' : 'They stay in the file until you remove them.'}</div>
            <ul>{problems.slice(0, 5).map(problem => <li key={problem.index}>{problem.label ? <KeyCaps label={problem.label} /> : <code>{problem.binding.key}</code>} for {problem.binding.command}: {problem.message}</li>)}
              {problems.length > 5 && <li>and {problems.length - 5} more</li>}</ul>
            <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={event => settleNotice(event.currentTarget, () => onChange(removeEntries(draft, problems.map(problem => problem.index), platform)))}>Remove</button>
          </div>}
          {salvage && <div className="shortcuts-notice">
            <div>{salvaged || salvageText}</div>
            <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" onClick={event => settleNotice(event.currentTarget, () => setShowSalvage(false))}>Dismiss</button>
          </div>}
        </StateChipPopover>}
        <span className="visually-hidden" role="status">{noticeLabel && `Shortcuts: ${noticeLabel}`}</span>
      </div>
      <div className="shortcuts-scheme">
        <label htmlFor="shortcuts-scheme" className="visually-hidden">Mapping Scheme:</label>
        <select id="shortcuts-scheme" aria-label="Mapping Scheme" className="ui-field" value={draft.scheme} onChange={event => onChange({ ...draft, scheme: event.target.value })}>
          {shortcutSchemes.map(scheme => <option key={scheme.id} value={scheme.id}>{scheme.title}</option>)}
          {!shortcutSchemes.some(scheme => scheme.id === draft.scheme) && <option value={draft.scheme}>{draft.scheme} (not in this version)</option>}
        </select>
        <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" aria-disabled={busy || undefined} onClick={() => void startImport()}><Icon name="folder-opened" />Import…</button>
        <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" aria-disabled={busy || undefined} onClick={() => void startExport()}><Icon name="export" />Export…</button>
        <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" disabled={!reset.here && !reset.elsewhere && !reset.gestures} onClick={() => setSheet({ kind: 'resetAll', everywhere: false })}><Icon name="discard" />Reset All…</button>
      </div>
    </div>
    <div className="shortcuts-toolbar">
      {activeRecording
        ? <div className="shortcuts-search" data-recording>
          <Icon name="search" />
          <CaptureField id="shortcuts-record" platform={platform} value={record} onChange={setRecord} capture={capture} label="Record Keys" autoFocus className="shortcuts-search-input"
            placeholder="Press a shortcut… (Escape and Enter are recorded too; Tab leaves)" />
        </div>
        : <SearchField inputRef={searchInput} className="shortcuts-search" label="Search Shortcuts" maxLength={shortcutSearchChars} value={query}
          placeholder={view === 'mouse' ? 'Search mouse gestures' : 'Search shortcuts: try @modified, @scope:editor, @source:user'} onChange={setQuery} onKeyDown={searchKeyDown} />}
      {view !== 'mouse' && <>
        <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" aria-pressed={recording} title="Record Keys: filter by the exact shortcut you press" onClick={() => { setRecording(!recording); setRecord([]) }}><Icon name="record-keys" />Record Keys</button>
        <ChipGroup label="Filters">
          {chipTokens.map(token => <Chip key={token} label={chipTitles[token]} count={counts[token]} pressed={!activeRecording && hasToken(query, token)} disabled={activeRecording} onToggle={() => setQuery(toggleToken(query, token))} />)}
        </ChipGroup>
        <label className="shortcuts-check"><input type="checkbox" checked={byPlatform} onChange={event => setByPlatform(event.target.checked)} />Show other platforms</label>
        <span className="shortcuts-count" role="status">{gestures.length > 0 ? (shownCommands > 0 ? `${plural(shownCommands, 'command')} · ${plural(gestures.length, 'gesture')}` : plural(gestures.length, 'gesture')) : plural(shownCommands, 'command')}{byPlatform ? ` · ${allPlatforms.map(item => platformTitles[item]).join(', ')}` : ''}</span>
      </>}
    </div>
    {view === 'mouse'
      ? <div className="shortcuts-mouse-wrap"><MouseView draft={draft} onChange={onChange} platform={platform} search={query} onClearFilters={clearFilters} onOpenPage={onOpenPage} multiCursorModifier={linked?.multiCursorModifier} /></div>
      : <>
        <ShortcutTable groups={groups} platform={platform} gestures={gestures} onShowMouse={showMouse}
          selected={current ? selectionOf(current) : undefined}
          onSelect={setSelected} onActivate={() => (windows.activeDocument() ?? document).getElementById(captureFieldId)?.focus()} onReset={binding => editCurrent(resetRow(draft, binding, platform))}
          builtIn={filtering ? undefined : { open: builtInOpen, onToggle: () => setBuiltInOpen(!builtInOpen) }}
          byPlatform={platformRows}
          empty={<><div>{recording && record.length ? 'No shortcut uses those keys.' : 'No shortcuts match.'}</div><button type="button" className="shortcuts-link" onClick={clearFilters}>Clear filters</button></>} />
        {current && <Inspector key={current.row.id} row={current.row} draft={draft} platform={platform} onChange={editCurrent} capture={capture} />}
      </>}
    <span className="visually-hidden" role="status">{staged ? `${plural(staged, 'shortcut change')} staged` : ''}</span>
    {overlayAlert}
    {sheet?.kind === 'resetAll' && <Sheet title="Reset all shortcuts?" fallback="shortcuts-scheme" onCancel={() => setSheet(undefined)}>
      <p>This removes your {plural(reset.here, 'change')} on {platformTitles[platform]} and restores the defaults.{reset.gestures ? ' Mouse gestures reset too.' : ''}{reset.elsewhere && !sheet.everywhere ? ` ${plural(reset.elsewhere, 'entry', 'entries')} for other platforms stay in the file.` : ''}</p>
      {reset.elsewhere > 0 && <label className="shortcuts-check"><input type="checkbox" checked={sheet.everywhere} onChange={event => setSheet({ kind: 'resetAll', everywhere: event.target.checked })} />Also remove entries for other platforms</label>}
      <p className="shortcuts-muted">Nothing changes until you choose OK in Options.</p>
      <div className="shortcuts-sheet-actions">
        <button type="button" className="ui-button primary" autoFocus onClick={() => { onChange(resetAll(draft, platform, sheet.everywhere)); setSheet(undefined) }}>Reset All</button>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => setSheet(undefined)}>Cancel</button>
      </div>
    </Sheet>}
    {sheet?.kind === 'import' && <ImportPreview summary={sheet.summary} problems={sheet.problems} onImport={mode => finishImport(sheet.file, mode)} onCancel={() => setSheet(undefined)} />}
    {sheet?.kind === 'refused' && <Sheet title={sheet.title} onCancel={() => setSheet(undefined)}>
      <p className="shortcuts-message" data-kind="refused"><Icon name="error" /><span>{sheet.message}</span></p>
      <div className="shortcuts-sheet-actions"><button type="button" className="ui-button primary" autoFocus onClick={() => setSheet(undefined)}>OK</button></div>
    </Sheet>}
  </div>
}
