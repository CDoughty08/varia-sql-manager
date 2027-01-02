import { memo, useCallback, useEffect, useRef, type CSSProperties, type DragEvent, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode, type RefCallback, type SyntheticEvent } from 'react'
import type { BackendStatus } from '../../../shared/contracts'
import { explorerLimits, folderSpecs, kindSpecs, systemFolderIds, type FolderId } from '../../../shared/explorer/catalog.ts'
import { displayText } from '../../../shared/explorer/refs.ts'
import { environmentTag } from '../../../shared/environments'
import EnvironmentTag from '../EnvironmentTag'
import { liveJobStatus, loginChips, queryStoreChips, type StatusChip } from '../../../shared/explorer/status.ts'
import type { ProviderId } from '../../../shared/providers.ts'
import { codiconClass } from '../../../shared/icons'
import { isBigQueryPropertyKind } from '../../../shared/bigquery/objects'
import { isPeekKind } from '../../../shared/explorer/peek.ts'
import Icon from '../Icon'
import StatusPill from '../kit/StatusPill'
import { useBackendStatus, useConnectionAccent, useOptionalWorkbench, useWorkbench } from '../core/WorkbenchContext'
import { useCommandEnabled } from '../core/useCommand'
import { useMenuTarget } from '../menus/useMenuTarget'
import { inputTarget } from '../menus/targets'
import type { GestureEvent } from '../core/gestures'
import { formatPeekValue } from './peek-format'
import ExplorerIcon, { type BadgeName } from './ExplorerIcon'
import { ConnectionFolderBadge, PinnedItemActions } from './ExplorerPins'
import type { RowStatus } from './ExplorerStatusService'
import { RowKind, type TreeAction, type TreeNode } from './tree-model'
import { serverConnectionStatus } from './connection-state'
import MiddleEllipsis from '../kit/MiddleEllipsis'
import { nameEnds } from '../../../shared/server-name.ts'

const numbers = new Intl.NumberFormat('en-US')

/**
 * Whether a primary press or click belongs to a part of the row with its own action, which leaves the selection alone: the
 * arrow of a row that expands, or a button at its end. The arrow's slot in a row without one is the row's, as its name is.
 */
const onOwnPart = (target: EventTarget | null | undefined, expandable: boolean): boolean => {
  const element = target as Element | null | undefined
  return expandable && !!element?.closest?.('.oe-twistie') || !!element?.closest?.('.oe-actions')
}
/** A row's click, for Open Peek as Tab's gesture: not on its arrow, and not a double-click's second click (Ctrl+double-click opens one tab). */
export function rowClick(actions: Pick<RowActions, 'click'>, rowId: number, event: GestureEvent & { readonly detail: number; readonly target: EventTarget | null }, expandable: boolean): void {
  if (event.detail <= 1 && !onOwnPart(event.target, expandable)) actions.click(rowId, event)
}

/** Recovery buttons expose the synthetic row's Enter action while the tree keeps its single keyboard stop. */
export function recoveryLabel(action: TreeAction): string | undefined {
  return action.type === 'retry' ? 'Retry' : action.type === 'continue' ? 'Continue loading' : action.type === 'filter' ? 'Filter…' : undefined
}

/** Pointer mousedown fields forwarded to GestureService and secondary-click checks (never raw modifier reads). */
export type RowMouseEvent = GestureEvent & { readonly button: number; readonly target?: EventTarget | null; readonly preventDefault?: () => void }

/** Row actions the tree carries out: selection, the chevron, and a lost server's buttons. */
export interface RowActions {
  select(rowId: number): void
  /** Top-level server row press: handles checkbox toggle, `grid.secondaryClick`, and plain selection; defers draggable `mod+click` to `serverClick`. */
  serverMouseDown?(rowId: number, event: RowMouseEvent): void
  /** Top-level server row click: completes a non-drag `explorer.addToSelection` toggle without disrupting `Ctrl+Drag`; returns true if a toggle ran. */
  serverClick?(rowId: number, event: RowMouseEvent): boolean
  toggle(rowId: number): void
  /** A double-click on a node that does not expand: its kind's default action, if it has one. */
  activate(rowId: number): void
  reconnect(rowId: number): void
  remove(rowId: number): void
  /** Toggles starred state on a non-billing BigQuery project row without disrupting expansion. */
  toggleProjectStar?(rowId: number): void
  /** Unpins an object row inside Pinned. */
  unpin?(rowId: number): void
  /** Fills a drag's data with the row's insert text, or starts moving a server row; false cancels the drag. */
  dragStart(rowId: number, transfer: DataTransfer): boolean
  /**
   * A drag over a row: a server being moved may drop above or below a server row, or last over the lower half of the tree's
   * last row (`edge`: the pointer's half of the row; an expanded server's whole row is its top edge).
   */
  dragOver(rowId: number, edge: 'before' | 'after', event: Pick<DragEvent, 'preventDefault' | 'dataTransfer'>): void
  /** The drag ended, dropped or not. */
  dragEnd(): void
  /** The Rename box's Enter (`refocus`: focus returns to the tree) or blur; false keeps the box open (an invalid name). */
  commitRename(rowId: number, text: string, refocus: boolean): Promise<boolean>
  /** Escape in the Rename box, or the box going away: nothing is sent. */
  cancelRename(refocus: boolean): void
  /** The pointer moved over a node row (with the keys held then) or left it (`held` absent): Peek on Hover's gesture peeks (Ctrl, ⌘ on macOS). */
  peekHover(rowId: number, held?: GestureEvent): void
  /** A click on a node row: Open Peek as Tab's gesture (Ctrl+click, ⌘-click on macOS) opens the object in a Peek tab. A
   *  double-click's second click is not one: Ctrl+double-click opens one tab. */
  click(rowId: number, event: GestureEvent): void
}
export interface RowProps {
  readonly rowId: number
  readonly kind: RowKind
  /** The row's offset from the top of the tree, in px (servers are taller than other rows). */
  readonly top: number
  readonly level: number
  readonly posinset: number
  readonly setsize: number
  /** The node, for node rows; its `rev` makes a changed node render again. */
  readonly node: TreeNode | undefined
  readonly rev: number
  /** A synthetic row's text, already through `displayText` (ExplorerService.rowText). */
  readonly text: string
  readonly selected: boolean
  /** The row has a name to drag into a query. */
  readonly draggable: boolean
  /** The server of the active query. */
  readonly active: boolean
  /** The connection's color, for a server row. */
  readonly color: string | undefined
  /** The connection's environment label, for a server row: a tag at the row's end, also in its name and tooltip. */
  readonly environment?: string
  readonly actions: RowActions
  readonly menuTarget: RefCallback<HTMLDivElement>
  /** The label is the inline Rename box. */
  readonly renaming?: boolean
  /** Live status (ExplorerStatusService): chips at the row's end; for a database, its state in place of the listing's. */
  readonly status?: RowStatus
  readonly recovery?: { readonly label: string; run(): void }
  /**
   * A server being dragged would drop above or below this server row, or (after) below everything when it is the tree's last
   * row; `into` a Connection Folder's header, which is outlined.
   */
  readonly drop?: 'before' | 'after' | 'into'
  /** Where the drop line starts, in px from the row's start: the indent of the level the dragged row lands at. */
  readonly dropIndent?: number
  /** A server row's hairlines (tree-model.ts, serverLines). */
  readonly lines?: string
  /** Row currently holds `aria-activedescendant` focus in the tree. */
  readonly focused?: boolean
  /** Top-level server row is a member of `multiSelected`. */
  readonly multiSelected?: boolean
  /** Multi-server selection mode (`multiSelected.length > 0`) is active. */
  readonly inMultiSelect?: boolean
  /** Connected top-level server whose engine does not match the active multi-select engine lock. */
  readonly incompatible?: boolean
  /** Locked engine while `inMultiSelect` is active, for the `SQL only` / `BQ only` pill. */
  readonly lockedProvider?: ProviderId
}

const statusWords = { disabled: ', disabled', unavailable: ', unavailable', noAccess: ', no access', readOnly: '' } as const
const statusSentences = {
  disabled: 'It is disabled.',
  unavailable: 'The database is not available. Bring it online, then refresh Databases.',
  noAccess: 'The current login cannot open this database.',
  readOnly: ''
} as const
/** A row's static chips, from its listing rather than a probe: a login's Disabled and Connect denied (D4a), or Query Store's mode badge. */
const listedChips = (node: Pick<TreeNode, 'kind' | 'folder' | 'sublabel' | 'status' | 'connectDenied'>): StatusChip[] =>
  node.kind === 'login' ? loginChips(node.status, node.connectDenied)
    : node.kind === 'folder' && node.folder === 'queryStore' ? queryStoreChips(node.sublabel)
      : []
/** A database whose live state is not the one Databases listed it with (its chevron and folders are the list's). */
export const changedSentence = 'Its state changed since Databases loaded. Refresh Databases to update it.'
const clip = (text: string) => text.length > explorerLimits.detail ? text.slice(0, explorerLimits.detail - 1) + '…' : text

/**
 * How many objects Pinned holds, or a listing folder's first page counted (with Filter Settings applied)
 * excluding static subfolders. Other rows and unloaded folders have no count.
 */
export function itemCount(node: Pick<TreeNode, 'kind' | 'folder' | 'syntheticKind' | 'total' | 'staticCount'>): number | undefined {
  if (node.kind !== 'folder' || node.total === undefined) return undefined
  if (node.syntheticKind === 'pinnedFolder') return node.total
  if (!node.folder || !folderSpecs[node.folder].list) return undefined
  return Math.max(0, node.total - node.staticCount)
}
const items = (value: number) => `${numbers.format(value)} item${value === 1 ? '' : 's'}`
/** A server's connection, as the dot at the end of its row shows it. */
export type ConnectionState = 'online' | 'error' | 'lost' | 'connecting' | 'disconnecting'
export const connectionState = (node: Pick<TreeNode, 'lost' | 'connectionError' | 'connectionLifecycle'>): ConnectionState => node.connectionLifecycle?.state === 'connecting' ? 'connecting' : node.connectionLifecycle?.state === 'disconnecting' ? 'disconnecting' : node.lost ? 'lost' : node.connectionError ? 'error' : 'online'
const connectionWords: Readonly<Record<ConnectionState, string>> = { online: 'Connected', error: 'Connection failed', lost: 'Disconnected', connecting: 'Connecting', disconnecting: 'Disconnecting' }

/**
 * What the tooltip says after the name: kind and creation date, facts, item count, status, and any error.
 */
function tooltipFacts(node: TreeNode, note?: string, backend: BackendStatus = 'ready'): string[] {
  const kind = node.kind === 'folder' ? undefined : [kindSpecs[node.kind].title, node.created && `Created ${formatPeekValue({ format: 'date' }, node.created)}`].filter(Boolean).join(' · ')
  const error = node.error ?? node.connectionError, count = itemCount(node)
  const listed = listedChips(node)
  const status = serverConnectionStatus(node, { backend })?.sentence ?? (listed.length ? listed.map(chip => chip.title).join('\n') : node.status && statusSentences[node.status])
  const role = node.kind === 'bqProject' && node.bigQueryProjectRole === 'starred' ? 'Starred project' : undefined
  return [kind, role, node.lost && node.sublabel && displayText(node.sublabel), node.detail && displayText(node.detail), count !== undefined && items(count), status, note,
    error && `Could not load: ${displayText(error.message)}`, node.note && displayText(node.note.sentence)].filter((line): line is string => !!line)
}
/** The row's tooltip: name, kind and creation date, facts, status, `note` (such as a live state), any error, and another
 *  service's note on the node. */
export function rowTooltip(node: TreeNode, note?: string, backend: BackendStatus = 'ready'): string {
  const name = [node.label, node.filtered && '(filtered)', serverConnectionStatus(node) ? shownSublabel(node) : node.sublabel, !node.lost && node.note?.label].filter(Boolean).join(' ')
  // A long project name and impersonated account can crowd the billing limit out of a clipped tooltip.
  const text = displayText(name), facts = tooltipFacts(node, note, backend)
  if (node.kind === 'server' && node.detail && text.length > explorerLimits.detail / 2) return clip([...facts, text].join('\n'))
  return clip([text, ...facts].join('\n'))
}
/**
 * The row's accessible description: the tooltip without the name, which the accessible name already says (a title
 * alone would be the description, so screen readers would read the name twice).
 */
export function rowDescription(node: TreeNode, note?: string, backend: BackendStatus = 'ready'): string | undefined {
  return clip(tooltipFacts(node, note, backend).join('\n')) || undefined
}

/**
 * A database row as its live status shows it: the chips' words in place of the listing's sublabel, and the live state as
 * its status (a login that cannot open the database keeps noAccess, unless the database is unavailable to everyone).
 * `changed` when that status is not the one the list loaded, whose chevron and folders the row still has.
 */
export function liveDatabase(node: TreeNode, status: RowStatus): { node: TreeNode; changed: boolean } {
  const effective = status.state === 'unavailable' ? 'unavailable' : node.status === 'noAccess' ? 'noAccess' : status.state
  return { node: { ...node, sublabel: status.words ? `(${status.words})` : undefined, status: effective }, changed: effective !== node.status }
}

/** A job row as its live status shows it: disabled when the read found it disabled, not when it found it enabled, unless the
 *  row was listed after that read (a Disable re-lists it at once); the same node object when that is what the listing said,
 *  so the memoised row does not change for it. */
export function liveJob(node: TreeNode, status: RowStatus): TreeNode {
  const effective = liveJobStatus(node.status, node.listedAt, status)
  return effective === node.status ? node : { ...node, status: effective }
}

/** What a row says of chips whose view waits for a live slot: when they were read. */
export function waitingNote(waiting: RowStatus['waiting']): string | undefined {
  if (!waiting) return undefined
  const time = waiting.since === undefined ? undefined : new Date(waiting.since).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  return time ? `as of ${time}; live status is waiting for a free slot` : 'live status is waiting for a free slot'
}

/** A row's live chips. Their words are in the row's accessible name, so the chips are hidden from screen readers. Chips
 *  whose view waits for a live slot are its last read's: drawn faded, and their tooltips say as of when. */
function StatusChips({ chips, waiting }: { chips: readonly StatusChip[]; waiting?: RowStatus['waiting'] }) {
  const note = waitingNote(waiting)
  const tail = note ? [note[0].toUpperCase() + note.slice(1) + '.'] : []
  // The room styles.css keeps for a count on a server's line when its word goes.
  const digits = Math.max(...chips.map(chip => chip.value?.length ?? 0)), style = digits ? { '--oe-chip-digits': digits } as CSSProperties : undefined
  return <span className={`oe-chips${waiting ? ' waiting' : ''}`} aria-hidden="true" data-waiting={waiting ? '' : undefined} style={style}>
    {chips.map(chip => <StatusPill key={chip.id} tone={chip.tone} label={displayText(chip.label)} {...chip.value !== undefined ? { value: displayText(chip.value) } : {}} size="small" title={[...chip.title.split('\n').map(displayText), ...tail].join('\n')} {...chip.icon !== undefined ? { icon: chip.icon } : {}} />)}
  </span>
}
/** The row's accessible name: the label and sublabel as shown, then its state (a static chip's words, as a server's chips say theirs). */
export function rowName(node: TreeNode): string {
  const listed = listedChips(node)
  // Query Store folder carries its state in a static chip ("Query Store Read Write"); suppress the duplicate sublabel text.
  const suppressSublabel = node.kind === 'folder' && node.folder === 'queryStore' && listed.length > 0
  const sublabel = suppressSublabel ? undefined : serverConnectionStatus(node) ? shownSublabel(node) : node.sublabel
  const state = node.load === 'error' || node.more === 'error' || node.connectionError ? ', could not load'
    : listed.length ? listed.map(chip => ', ' + chip.words).join('') : node.status ? statusWords[node.status] : ''
  const note = !node.lost && node.note ? ' ' + displayText(node.note.label) : ''
  return `${displayText(node.label)}${node.filtered ? ' (filtered)' : ''}${sublabel ? ' ' + displayText(sublabel) : ''}${note}${state}`
}
function badgeOf(node: TreeNode): BadgeName | undefined {
  if (serverConnectionStatus(node)?.busy) return 'loading'
  if (node.lost) return 'lost'
  if (node.load === 'error' || node.more === 'error' || node.connectionError) return 'error'
  if (node.showLoading) return 'loading'
  return node.status === 'readOnly' ? undefined : node.status
}

/** A lost server's Reconnect… and Remove buttons; the tree keeps its one tab stop, so they are not tabbable (Enter and the menu are). */
function LostActions({ rowId, label, actions }: { rowId: number; label: string; actions: RowActions }) {
  const explorer = useWorkbench().explorer, node = explorer.menuNode(rowId), args = node ? { target: { kind: 'explorer' as const, node } } : undefined
  const canReconnect = useCommandEnabled('connection.reconnect', args), canRemove = useCommandEnabled('connection.removeFromExplorer', args)
  const status = explorer.node(rowId), action = status ? serverConnectionStatus(status)?.action ?? 'Reconnect' : 'Reconnect'
  return <span className="oe-actions">
    <button tabIndex={-1} disabled={!canReconnect} aria-label={action === 'Reconnect' ? 'Reconnect ' + label : `${action} for ${label}`} title={action + '…'} onClick={event => { event.stopPropagation(); actions.reconnect(rowId) }}><Icon name="plug" /></button>
    <button tabIndex={-1} disabled={!canRemove} aria-label={'Remove ' + label + ' from Explorer'} title="Remove from Explorer" onClick={event => { event.stopPropagation(); actions.remove(rowId) }}><Icon name="close" /></button>
  </span>
}
const systemFolders: ReadonlySet<FolderId> = new Set<FolderId>(systemFolderIds)

/** Whether a column row is part of its table's primary key (its variant icon or SSMS sublabel prefix). */
export const isPrimaryKeyColumn = (node: Pick<TreeNode, 'kind' | 'icon' | 'sublabel'>): boolean =>
  node.kind === 'column' && (node.icon === 'key' || /^\(PK(?:,|\))/.test(node.sublabel ?? ''))

/** Removes the leading "PK, " from a primary-key column's displayed sublabel since the PK badge shows it. */
export const columnDisplaySublabel = (sublabel: string | undefined, primaryKey: boolean): string | undefined =>
  primaryKey && sublabel?.startsWith('(PK, ') ? `(${sublabel.slice(5)}` : sublabel

const accentStyle = (accent: string | undefined, base?: CSSProperties): CSSProperties | undefined =>
  accent ? { ...base, '--server-accent': accent } as CSSProperties : base

/** What a row's label shows before the object's own name: its schema and the dot, or nothing where the label is the name. */
export const schemaPrefix = (label: string, name: string | undefined): string => name && label.endsWith('.' + name) ? label.slice(0, -name.length) : ''

const stop = (event: SyntheticEvent) => event.stopPropagation()
/**
 * SSMS's inline Rename: the object's name, all selected, after the schema its row shows (`schema`, with its dot), which stays. Enter commits, Escape cancels, and leaving
 * the box commits. Its keys, presses and clipboard events stay in the box, so the tree neither navigates nor copies the
 * node's name; a box whose row goes away (scrolled out, refreshed, removed) cancels without a request.
 */
function RenameBox({ rowId, name, schema, title, actions }: { rowId: number; name: string; schema: string; title: string; actions: RowActions }) {
  const input = useRef<HTMLInputElement>(null), settled = useRef(false), menuTargets = useOptionalWorkbench()?.menuTargets
  useEffect(() => {
    const element = input.current
    element?.focus()
    element?.select()
    // StrictMode replays this effect with the element still in the document; only a removed box cancels.
    return () => queueMicrotask(() => { if (!settled.current && !element?.isConnected) { settled.current = true; actions.cancelRename(false) } })
  }, [actions])
  const commit = async (refocus: boolean) => {
    if (settled.current) return
    settled.current = true
    if (!await actions.commitRename(rowId, input.current?.value ?? '', refocus)) { settled.current = false; input.current?.focus() }
  }
  // The box's own context menu (Cut, Paste…) takes focus without leaving the box; focus comes back when it closes.
  const blur = (event: FocusEvent<HTMLInputElement>) => { if (!(event.relatedTarget as Element | null)?.closest?.('.menu-layer')) void commit(false) }
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation()
    if (event.key === 'Enter') { event.preventDefault(); void commit(true) }
    else if (event.key === 'Escape') { event.preventDefault(); settled.current = true; actions.cancelRename(true) }
  }
  // A press on the schema or the box's edge is still in the box: it neither takes the focus, which would commit, nor selects the row.
  const press = (event: MouseEvent) => { event.stopPropagation(); if (event.target !== input.current) { event.preventDefault(); input.current?.focus() } }
  // Likewise a menu asked for there is the box's own: the row's would take the focus and so commit.
  const menuTarget = useCallback((element: HTMLSpanElement | null) => {
    if (element) menuTargets?.register(element, () => input.current && inputTarget(input.current, () => true), () => input.current ?? undefined)
  }, [menuTargets])
  return <span ref={menuTarget} className="explorer-rename" onMouseDown={press} onClick={stop} onDoubleClick={stop}>
    {schema && <bdi>{displayText(schema)}</bdi>}
    <input ref={input} maxLength={128} aria-label={'Rename ' + title} defaultValue={name} spellCheck={false} autoComplete="off"
      onKeyDown={keyDown} onBlur={blur} onCopy={stop} onCut={stop} onPaste={stop} onDragStart={stop} />
  </span>
}

/** The label, with hidden characters shown as displayText marks them. */
export function Label({ text }: { text: string }) {
  return <bdi className="oe-label">{displayText(text)}</bdi>
}

/** A server's name: its own name keeps its end when cut and leaves its domain to the second line; a custom name shows as given. */
function ServerLabel({ node }: { readonly node: TreeNode }) {
  const own = node.serverName && displayText(node.serverName.name)
  if (own === undefined || own === displayText(node.label) && !nameEnds(own).end) return <Label text={node.label} />
  // `data-name` is the whole name, for what looks a row up by it.
  return <bdi className="oe-label" data-name={displayText(node.label)}><MiddleEllipsis {...nameEnds(own)} /></bdi>
}

/** The text after a node's label: a server's version and login in brief (its name keeps SSMS's full text), or a lost one's state. */
export const shownSublabel = (node: Pick<TreeNode, 'lost' | 'brief' | 'sublabel' | 'connectionLifecycle'>): string | undefined => {
  const status = serverConnectionStatus(node)
  return status ? `(${status.label})` : node.brief ?? node.sublabel
}

/**
 * The row's end, right-aligned: first the indicators (`children`: E3's state chips, then E2's environment tag), then the
 * active query's glyph (`active`), the item count and the connection dot, then `actions` (a lost server's buttons). It
 * takes the room the label leaves (the label keeps a share, see `.oe-label`); an indicator shrinks within that
 * (`flex: 0 1 auto; min-width: 0`) under a cap such as `max-width: min(40cqw, 12em)` (the row is an inline-size
 * container), never a percentage, which would resolve against this content-sized box (explorer-smoke 10b measures the
 * environment tag here).
 */
export function RowEnd({ count, connection, active, children, actions }: { count?: number; connection?: ConnectionState; active?: boolean; children?: ReactNode; actions?: ReactNode }) {
  return <span className="oe-end">
    {children}
    {active && <span className="oe-active" title="Server of the active query" aria-hidden="true"><Icon name="file-code" /></span>}
    {count !== undefined && <span className="oe-count" aria-hidden="true">{numbers.format(count)}</span>}
    {connection && <span className="oe-dot" data-state={connection} title={connectionWords[connection]} aria-hidden="true" />}
    {actions}
  </span>
}

/** Shared 2-line content for both in-tree server rows and pinned server bands, keeping top/bottom sticky stacking jump-free. */
function ServerBandContent({ node, twistie, sublabel, active, environment, tag, chips, actions, multiSelected, inMultiSelect, incompatible, lockedProvider }: {
  node: TreeNode; twistie: ReactNode; sublabel: string | undefined; active: boolean; environment?: string; tag: ReturnType<typeof environmentTag>; chips?: readonly StatusChip[]; actions?: ReactNode
  multiSelected?: boolean; inMultiSelect?: boolean; incompatible?: boolean; lockedProvider?: ProviderId
}) {
  const icon = <ExplorerIcon name={node.icon} badge={badgeOf(node)} />
  const lockLabel = lockedProvider === 'bigquery' ? 'BQ only' : 'SQL only'
  const lockTitle = lockedProvider === 'bigquery'
    ? 'Multi-server selection is locked to BigQuery connections. Use New Cross-Engine SELECT… to query SQL Server and BigQuery together.'
    : 'Multi-server selection is locked to SQL Server connections. Use New Cross-Engine SELECT… to query SQL Server and BigQuery together.'
  const showCheck = !!inMultiSelect && !node.lost && !incompatible
  // A state takes the brief's place, without the parentheses it has in the accessible name. The domain that the label leaves to
  // this line still comes first, as in the brief: the dot and the buttons say the state too, but only the domain tells two hosts of one name apart.
  const status = serverConnectionStatus(node), domain = node.serverName?.domain
  return <>
    <span className="oe-server-top">
      {twistie}
      {/* The check box takes the icon's place, so names stay where they are when picking servers starts. */}
      {showCheck ? <span className={`oe-server-check${multiSelected ? ' checked' : ''}`} data-checked={multiSelected ? '' : undefined} aria-hidden="true">
        {multiSelected && <Icon name="check" />}
      </span> : incompatible ? <span className="oe-icon-muted">{icon}</span> : icon}
      <ServerLabel node={node} />
      <RowEnd connection={connectionState(node)}>
        {tag && <EnvironmentTag environment={environment} place="explorer" />}
      </RowEnd>
    </span>
    <span className="oe-server-sub">
      {sublabel && <span className="oe-sublabel">{displayText(status ? [node.sqlIdentity ? node.brief : domain, status.label].filter(Boolean).join(' · ') : sublabel)}</span>}
      {!node.lost && node.note && <span className="oe-sublabel">{displayText(node.note.label)}</span>}
      <span className="oe-server-sub-end">
        {incompatible && lockedProvider && <span className="oe-lock-tag" aria-hidden="true">
          <StatusPill tone="neutral" variant="tag" size="small" icon="lock" label={lockLabel} title={lockTitle} />
        </span>}
        {chips && chips.length > 0 && <StatusChips chips={chips} />}
        {active && <span className="oe-active" title="Server of the active query" aria-hidden="true"><Icon name="file-code" /></span>}
        {actions}
      </span>
    </span>
  </>
}

/** A shortcut to the server's real tree row, with the same 44 px 2-line band and connection indicators. */
export function PinnedServerRow({ node, edge, current, active, color, environment, status, menu, lines, top, jump, selected, multiSelected, inMultiSelect, incompatible, lockedProvider, onServerMouseDown }: {
  node: TreeNode; edge: 'top' | 'bottom'; current: boolean; /** The tree's selected row, or one of the picked servers. */ selected: boolean; active: boolean; color: string | undefined; environment?: string; status?: RowStatus; menu: boolean; /** Its hairlines (tree-model.ts, pinnedServerLines). */ lines?: string; top?: number; jump(): void
  multiSelected?: boolean; inMultiSelect?: boolean; incompatible?: boolean; lockedProvider?: ProviderId; onServerMouseDown?: (event: RowMouseEvent) => void
}) {
  const { explorer, gestures, notifications } = useWorkbench()
  const backend = useBackendStatus()
  const accent = useConnectionAccent(color)
  const menuTarget = useMenuTarget<HTMLButtonElement>(button => {
    const target = explorer.menuNode(node.id)
    // A popover is above the custom menu layer. Dismiss the shortcut list before opening the node's full menu.
    button.closest<HTMLElement>('[popover]')?.hidePopover()
    return target ? { kind: 'explorer', node: target } : null
  }, button => {
    const popup = button.closest<HTMLElement>('[popover]')
    return popup ? button.ownerDocument.querySelector<HTMLButtonElement>(`[popovertarget="${CSS.escape(popup.id)}"]`) ?? undefined : button
  })
  const suppressNextClick = useRef(false)
  const suppressCleanup = useRef<(() => void) | undefined>(undefined)
  const clearSuppress = () => {
    suppressCleanup.current?.()
    suppressCleanup.current = undefined
    suppressNextClick.current = false
  }
  useEffect(() => clearSuppress, [])
  const handleMouseDown = (event: MouseEvent<HTMLButtonElement>) => {
    clearSuppress()
    const isSecondary = event.button === 2 || (event.button === 0 && !!gestures?.matches('grid.secondaryClick', event))
    const onCheck = (event.target as Element | null)?.closest?.('.oe-server-check') != null
    const isMultiToggle = event.button === 0 && (onCheck || !!gestures?.matches('explorer.addToSelection', event))
    const suppress = event.button === 0 && (isSecondary || isMultiToggle)
    suppressNextClick.current = suppress
    if (suppress) {
      const win = event.currentTarget.ownerDocument.defaultView
      if (win) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const onMouseUp = () => {
          // Macrotask runs after the browser's synchronous mouseup -> click sequence, clearing stale flags and removing the blur listener when the user drags off.
          timer = setTimeout(() => {
            timer = undefined
            clearSuppress()
          }, 0)
        }
        win.addEventListener('mouseup', onMouseUp, { once: true })
        win.addEventListener('blur', clearSuppress, { once: true })
        suppressCleanup.current = () => {
          win.removeEventListener('mouseup', onMouseUp)
          win.removeEventListener('blur', clearSuppress)
          if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        }
      }
    }
    if (onServerMouseDown) { onServerMouseDown(event); return }
    if (isSecondary) {
      const currentSelected = explorer.settle().multiSelected
      if (currentSelected.length >= 2 && currentSelected.includes(node.id)) return
      explorer.endOpen()
      explorer.select(node.id)
      return
    }
    if (isMultiToggle) {
      event.preventDefault()
      explorer.endOpen()
      const result = explorer.toggleMultiSelect(node.id, { silentNotice: !!notifications })
      if (result.notice) notifications?.notify({ severity: 'info', key: 'explorer.multiSelect.engineLock', message: result.notice })
    }
  }
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (suppressNextClick.current) { clearSuppress(); return }
    if ((event.target as Element | null)?.closest?.('.oe-server-check')) return
    if (gestures?.matches('explorer.addToSelection', event) || gestures?.matches('grid.secondaryClick', event)) return
    jump()
  }
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Enter' || event.key === ' ') clearSuppress()
  }
  const sublabel = shownSublabel(node), tag = environmentTag(environment)
  const lockWords = incompatible && lockedProvider
    ? (lockedProvider === 'bigquery' ? 'locked to BigQuery selection' : 'locked to SQL Server selection')
    : undefined
  const lockDescription = lockDescriptionOf(incompatible, lockedProvider)
  const tooltipFacts = [status?.words && displayText(status.words), tag?.description, lockDescription]
  const nameFacts = [status?.words && displayText(status.words), tag?.description, selected && 'selected', lockWords]
  const name = [`Jump to ${rowName(node)}`, ...nameFacts, active && 'server of the active query', current && 'current section'].filter(Boolean).join(', ')
  return <button ref={menuTarget} type="button"
    className={`explorer-row server explorer-pinned-server${node.level > 1 ? ' oe-grouped-server' : ''}${active ? ' active-connection' : ''}${node.lost ? ' lost dimmed' : ''}${incompatible ? ' dimmed engine-incompatible' : ''}`}
    style={accentStyle(accent, top === undefined ? undefined : { top })} data-accent={accent ? '' : undefined} data-lines={lines} data-current-section={current || undefined}
    data-selected={selected ? '' : undefined} data-engine-incompatible={incompatible ? '' : undefined}
    role={menu ? 'menuitem' : undefined} tabIndex={menu ? -1 : undefined}
    aria-label={name} title={clip([rowTooltip(node, undefined, backend), ...tooltipFacts].filter(Boolean).join('\n'))} onMouseDown={handleMouseDown} onClick={handleClick} onKeyDown={handleKeyDown}>
    <ServerBandContent node={node} twistie={<span className="oe-twistie"><Icon name={edge === 'top' ? 'arrow-up' : 'arrow-down'} /></span>}
      sublabel={sublabel} active={active} environment={environment} tag={tag} chips={status?.chips}
      multiSelected={multiSelected} inMultiSelect={inMultiSelect} incompatible={incompatible} lockedProvider={lockedProvider} />
  </button>
}

function lockDescriptionOf(incompatible: boolean | undefined, lockedProvider: ProviderId | undefined): string | undefined {
  if (!incompatible || !lockedProvider) return undefined
  return lockedProvider === 'bigquery'
    ? 'Multi-server selection is locked to BigQuery connections. Use New Cross-Engine SELECT… to query SQL Server and BigQuery together.'
    : 'Multi-server selection is locked to SQL Server connections. Use New Cross-Engine SELECT… to query SQL Server and BigQuery together.'
}

/** Root server treeitem: subscribes to the theme accent only on server rows so non-server rows avoid extra subscriptions. */
function ServerTreeRow({ rowId, top, level, posinset, setsize, lines, node, selected, focused, multiSelected, inMultiSelect, incompatible, lockedProvider, draggable, active, color, environment, actions, menuTarget, status, drop, dropIndent, expandable, dimmed, sublabel, tag, chips, name, serverWords, note, peekable, select, toggle, edgeOf }: {
  rowId: number; top: number; level: number; posinset: number; setsize: number; lines?: string; node: TreeNode; selected: boolean; focused?: boolean; multiSelected?: boolean; inMultiSelect?: boolean; incompatible?: boolean; lockedProvider?: ProviderId
  draggable: boolean; active: boolean; color: string | undefined; environment?: string
  actions: RowActions; menuTarget: RefCallback<HTMLDivElement>; status?: RowStatus; drop?: RowProps['drop']; dropIndent?: number; expandable: boolean; dimmed: boolean; sublabel: string | undefined
  tag: ReturnType<typeof environmentTag>; chips?: readonly StatusChip[]; name: string; serverWords?: string; note?: string; peekable: boolean
  select: (event: MouseEvent) => void; toggle: (event: MouseEvent) => void; edgeOf: (event: DragEvent) => 'before' | 'after'
}) {
  const workbench = useOptionalWorkbench()
  const gestures = workbench?.gestures
  const backend = useBackendStatus()
  const accent = useConnectionAccent(color)
  const style = accentStyle(accent, { transform: `translateY(${top}px)` })
  const lastToggleAt = useRef(-Infinity)
  const lockDescription = lockDescriptionOf(incompatible, lockedProvider)
  const description = [rowDescription(node, note, backend), lockDescription].filter(Boolean).join(' ') || undefined
  const fullTooltip = [rowTooltip(node, note, backend), serverWords, tag?.description, lockDescription].filter(Boolean).join('\n')
  return <div ref={menuTarget} role="treeitem" id={`oe-${rowId}`} data-row-id={rowId}
    className={`explorer-row server${level > 1 ? ' oe-grouped-server' : ''}${node.lost ? ' lost' : ''}${active ? ' active-connection' : ''}${dimmed || incompatible ? ' dimmed' : ''}${multiSelected ? ' multi-selected' : ''}${incompatible ? ' engine-incompatible' : ''}`}
    aria-level={level} aria-setsize={setsize || undefined} aria-posinset={posinset || undefined} aria-expanded={expandable ? node.expanded : undefined} aria-selected={selected}
    aria-busy={node.load === 'loading' || serverConnectionStatus(node)?.busy || undefined} aria-label={name} aria-description={description} title={clip(fullTooltip)} style={style} draggable={draggable || undefined}
    data-accent={accent ? '' : undefined} data-lines={lines} data-peekable={peekable || undefined} data-drop={drop}
    data-focused={focused ? '' : undefined} data-multi-selected={multiSelected ? '' : undefined} data-engine-incompatible={incompatible ? '' : undefined}
    onMouseDown={event => {
      const target = event.target as Element | null
      if (event.button === 0 && !gestures?.matches('grid.secondaryClick', event) && target?.closest?.('.oe-server-check')) {
        lastToggleAt.current = performance.now()
      }
      select(event)
    }}
    onClick={event => {
      const target = event.target as Element | null
      if (onOwnPart(target, expandable) || target?.closest?.('.oe-server-check')) return
      if (actions.serverClick?.(rowId, event)) {
        lastToggleAt.current = performance.now()
      }
    }}
    onDoubleClick={event => {
      if (gestures?.matches('explorer.addToSelection', event) || (event.target as Element | null)?.closest?.('.oe-server-check') || performance.now() - lastToggleAt.current < 600) return
      if (expandable) actions.toggle(rowId); else actions.activate(rowId)
    }}
    onMouseMove={(event: MouseEvent) => actions.peekHover(rowId, event)} onMouseLeave={() => actions.peekHover(rowId)}
    onDragStart={draggable ? (event: DragEvent) => { lastToggleAt.current = -Infinity; if (!actions.dragStart(rowId, event.dataTransfer)) event.preventDefault() } : undefined}
    onDragOver={(event: DragEvent) => actions.dragOver(rowId, edgeOf(event), event)} onDragEnd={() => actions.dragEnd()}>
    <ServerBandContent node={node}
      twistie={<span className={`oe-twistie${expandable ? ' ' + codiconClass(node.expanded ? 'chevron-down' : 'chevron-right') : ''}`} aria-hidden="true" onClick={toggle} />}
      sublabel={sublabel} active={active} environment={environment} tag={tag} chips={chips ?? status?.chips}
      multiSelected={multiSelected} inMultiSelect={inMultiSelect} incompatible={incompatible} lockedProvider={lockedProvider}
      actions={node.lost && <LostActions rowId={rowId} label={node.label} actions={actions} />} />
    <DropLine drop={drop} indent={dropIndent} />
  </div>
}

/** The line a dragged row drops at, above or below the row, from `indent` (an element, so it can start at a level's indent). */
function DropLine({ drop, indent }: { drop: RowProps['drop']; indent: number | undefined }) {
  if (drop !== 'before' && drop !== 'after') return null
  return <span className="oe-drop-line" aria-hidden="true" style={indent ? { insetInlineStart: indent } : undefined} />
}

/** One windowed row of the tree: a node, or a loading, error, progress, stopped, capped, or paused row. */
function ExplorerRow({ rowId, kind, top, level, posinset, setsize, lines, node: listed, text, selected, focused, multiSelected, inMultiSelect, incompatible, lockedProvider, draggable, active, color, environment, actions, menuTarget, renaming, status, recovery, drop, dropIndent }: RowProps) {
  const style = { transform: `translateY(${top}px)` }
  const indent = level > 1 ? <span className="oe-indent" style={{ width: (level - 1) * explorerLimits.indent }} aria-hidden="true" /> : null
  const gestures = useOptionalWorkbench()?.gestures
  const expandable = kind === RowKind.Node && !!listed?.hasChildren && !listed.lost
  // A press for the menu selects the row wherever it lands, so the menu is always the selected row's.
  const selects = (event: MouseEvent) => event.button === 2 || event.button === 0 && (!!gestures?.matches('grid.secondaryClick', event) || !onOwnPart(event.target, expandable))
  const select = (event: MouseEvent) => { if (selects(event)) actions.select(rowId) }
  const serverMouseDown = (event: MouseEvent) => {
    if (!selects(event)) return
    if (actions.serverMouseDown) actions.serverMouseDown(rowId, event)
    else actions.select(rowId)
  }
  const half = (event: DragEvent): 'before' | 'after' => { const box = event.currentTarget.getBoundingClientRect(); return event.clientY < box.top + box.height / 2 ? 'before' : 'after' }
  if (kind !== RowKind.Node || !listed) {
    // Loading rows do nothing; the capped row's Enter opens Filter Settings, so it is not announced as unavailable.
    const inert = kind === RowKind.Loading || kind === RowKind.More
    const tone = kind === RowKind.Error || kind === RowKind.MoreError ? ' error' : kind === RowKind.More || kind === RowKind.Loading ? ' progress' : ''
    const icon = kind === RowKind.Error || kind === RowKind.MoreError ? 'error' : kind === RowKind.Loading || kind === RowKind.More ? 'loading' : 'info'
    // As the tree's last row it carries the line a server dragged below everything draws (drop).
    return <div ref={menuTarget} role="treeitem" id={`oe-${rowId}`} data-row-id={rowId} className={'explorer-row synthetic' + tone} aria-level={level} aria-selected={selected}
      aria-disabled={inert || undefined} aria-label={text} title={text} style={style} data-drop={drop} data-focused={focused ? '' : undefined} onMouseDown={select}
      // Not a place a server drops, except below it when it is a Connection Folder's last row or the tree's last row: passing
      // over it clears the line the row above left, so releasing here moves nothing.
      onDragOver={(event: DragEvent) => actions.dragOver(rowId, half(event), event)}>
      {indent}<span className="oe-twistie" /><span className="oe-icon" aria-hidden="true"><Icon name={icon} /></span><bdi className="oe-text">{text}</bdi>
      {!inert && recovery && <button type="button" className="oe-recovery-action" tabIndex={-1} title={`${recovery.label} (Enter)`}
        onMouseDown={event => { event.preventDefault(); event.stopPropagation(); actions.select(rowId) }} onClick={() => { actions.select(rowId); recovery.run() }}>{recovery.label}</button>}
      <DropLine drop={drop} indent={dropIndent} />
    </div>
  }
  // A database the live status covers shows its state from the chips; any other row keeps the list's.
  const live = status?.live && listed.kind === 'database' ? liveDatabase(listed, status) : undefined
  // A job row the live read covers (AG-12) is dimmed and badged as that read finds it enabled or not, whatever its listing said.
  const job = listed.kind === 'agentJob' && status ? liveJob(listed, status) : undefined
  const node = live?.node ?? job ?? listed, note = live?.changed ? changedSentence : undefined
  const folder = node.kind === 'folder', isServer = node.kind === 'server'
  const isPinnedFolder = node.syntheticKind === 'pinnedFolder', isConnectionFolder = node.syntheticKind === 'connectionFolder'
  const toggle = (event: MouseEvent) => { if (expandable) { event.stopPropagation(); actions.toggle(rowId) } }
  const dimmed = node.status === 'disabled' || node.status === 'unavailable' || node.status === 'noAccess' || node.lost
  const sublabel = node.kind === 'folder' && node.folder === 'queryStore' && queryStoreChips(node.sublabel).length > 0 ? undefined : shownSublabel(node)
  const tag = isServer ? environmentTag(environment) : undefined
  // A server's chips (running jobs, availability groups) sit on line 2 beside its host/version. Server, database and
  // SQL Server Agent rows show live chips (group names are the server's text); a login or Query Store folder shows static chips.
  const agent = node.kind === 'agent', agentJob = node.kind === 'agentJob'
  const staticList = live || isServer ? [] : listedChips(node)
  const staticChips = staticList.length > 0 ? staticList : undefined
  const chips = staticChips ?? (live || isServer || agent || agentJob ? status?.chips : undefined)
  const waitingWords = agentJob && status?.words ? waitingNote(status.waiting) : undefined
  const serverWords = (isServer || agent || agentJob) && status?.words ? displayText(status.words) + (waitingWords ? ` (${waitingWords})` : '') : undefined
  const name = [rowName(node), serverWords, tag?.description].filter(Boolean).join(', ')
  const tooltip = [rowTooltip(node, note), serverWords, tag?.description].filter(Boolean).join('\n')
  // The tree shows the peek cursor over these while Peek on Hover's modifier is held (styles.css, data-peek-armed).
  const peekable = !node.syntheticKind && node.ref.type === 'object' && node.kind !== 'folder' && (isPeekKind(node.kind) || isBigQueryPropertyKind(node.kind)) && !node.lost
  // An open server's children follow its row, so a server dropped after it lands below them, not where a line under its
  // row would show: its whole row drops above it (below it is the next server's top half, or the background below the last).
  const edgeOf = (event: DragEvent): 'before' | 'after' => {
    return (isServer || isConnectionFolder) && expandable && node.expanded ? 'before' : half(event)
  }
  if (isServer) {
    return <ServerTreeRow rowId={rowId} top={top} level={level} posinset={posinset} setsize={setsize} lines={lines} node={node} selected={selected} focused={focused}
      multiSelected={multiSelected} inMultiSelect={inMultiSelect} incompatible={incompatible} lockedProvider={lockedProvider} draggable={draggable && !renaming}
      active={active} color={color} environment={environment} actions={actions} menuTarget={menuTarget} status={status} drop={drop} dropIndent={dropIndent} expandable={expandable}
      dimmed={dimmed} sublabel={sublabel} tag={tag} chips={chips} name={name} serverWords={serverWords} note={note} peekable={peekable} select={serverMouseDown} toggle={toggle} edgeOf={edgeOf} />
  }
  const column = node.kind === 'column' || node.kind === 'bqColumn'
  const primaryKey = isPrimaryKeyColumn(node)
  const shown = column ? columnDisplaySublabel(sublabel, primaryKey) : sublabel
  const systemFolder = folder && !!node.folder && systemFolders.has(node.folder)
  const starRole = node.kind === 'bqProject' && !node.lost && !node.pinnedItem && (node.bigQueryProjectRole === 'starred' || node.bigQueryProjectRole === 'session') ? node.bigQueryProjectRole : undefined
  const starAction = starRole ? <span className="oe-actions">
    <button type="button" tabIndex={-1} className={`oe-star-button${starRole === 'starred' ? ' starred' : ''}`}
      aria-label={`Star ${node.label}`}
      aria-pressed={starRole === 'starred'}
      title={starRole === 'starred' ? 'Unstar Project' : 'Star project to keep in Object Explorer'}
      onMouseDown={event => event.preventDefault()} onDoubleClick={stop}
      onClick={event => { event.stopPropagation(); actions.toggleProjectStar?.(rowId) }}>
      <Icon name={starRole === 'starred' ? 'star-full' : 'star-empty'} />
    </button>
  </span> : node.pinnedItem ? <PinnedItemActions rowId={rowId} label={node.label} onUnpin={actions.unpin} /> : undefined
  const folderBadge = isConnectionFolder ? <ConnectionFolderBadge count={node.connectionFolderTotal ?? 0} live={node.connectionFolderLiveCount ?? 0} /> : undefined
  const count = itemCount(node), counted = count !== undefined && !chips?.length
  const rowStyle = { ...style, '--oe-indent': `${(level - 1) * explorerLimits.indent}px`, ...chips?.length ? { '--oe-first-digits': chips[0].value?.length ?? 0 } : {} } as CSSProperties
  const folderIcon = !isPinnedFolder && (folder || node.icon === 'folder')
  const rowIcon = isPinnedFolder ? 'pinned' : folderIcon && node.expanded ? 'folder-opened' : node.icon
  return <div ref={menuTarget} role="treeitem" id={`oe-${rowId}`} data-row-id={rowId}
    className={`explorer-row${folder ? ' folder' : ''}${systemFolder ? ' system-folder' : ''}${isPinnedFolder ? ' oe-pinned-folder' : ''}${isConnectionFolder ? ' oe-connection-folder' : ''}${node.pinnedItem ? ' oe-pinned-item' : ''}${column ? ' column' : ''}${node.lost ? ' lost' : ''}${active ? ' active-connection' : ''}${dimmed ? ' dimmed' : ''}${chips?.length ? ' has-chips' : ''}${staticChips?.length ? ' static-chips' : ''}${counted ? ' counted' : ''}${node.filtered ? ' filtered' : ''}`}
    aria-level={level} aria-setsize={setsize || undefined} aria-posinset={posinset || undefined} aria-expanded={expandable ? node.expanded : undefined} aria-selected={selected}
    aria-busy={node.load === 'loading' || serverConnectionStatus(node)?.busy || undefined} aria-label={name} aria-description={rowDescription(node, note)} title={clip(tooltip)} style={rowStyle} draggable={(draggable && !renaming) || undefined}
    data-peekable={peekable || undefined} data-drop={drop} data-focused={focused ? '' : undefined}
    onMouseDown={select} onDoubleClick={() => { if (expandable) actions.toggle(rowId); else actions.activate(rowId) }}
    onClick={(event: MouseEvent) => rowClick(actions, rowId, event, expandable)}
    onMouseMove={(event: MouseEvent) => actions.peekHover(rowId, event)} onMouseLeave={() => actions.peekHover(rowId)}
    onDragStart={draggable ? (event: DragEvent) => { if (!actions.dragStart(rowId, event.dataTransfer)) event.preventDefault() } : undefined}
    onDragOver={(event: DragEvent) => actions.dragOver(rowId, edgeOf(event), event)} onDragEnd={() => actions.dragEnd()}>
    {indent}
    <span className={`oe-twistie${expandable ? ' ' + codiconClass(node.expanded ? 'chevron-down' : 'chevron-right') : ''}`} aria-hidden="true" onClick={toggle} />
    <ExplorerIcon name={rowIcon} folder={folderIcon} badge={badgeOf(node)} />
    {renaming && node.ref.type === 'object' && node.kind !== 'folder'
      ? <RenameBox rowId={rowId} name={node.ref.object.name ?? ''} schema={schemaPrefix(node.label, node.ref.object.name)} title={kindSpecs[node.kind].title} actions={actions} />
      : <Label text={node.label} />}
    {primaryKey && !renaming && <span className="oe-pk-badge" aria-hidden="true">PK</span>}
    {node.filtered && <span className="oe-filtered">(filtered)<span className={`oe-badge ${codiconClass('filter-filled')}`} data-badge="filtered" aria-hidden="true" /></span>}
    {shown && !live && <span className="oe-sublabel">{displayText(shown)}</span>}
    {agent && status?.sublabel && <span className="oe-sublabel">{displayText(status.sublabel)}</span>}
    {!node.lost && node.note && <span className="oe-sublabel">{displayText(node.note.label)}</span>}
    {chips && chips.length > 0 && <span className="oe-chips-room" aria-hidden="true" />}
    <RowEnd count={count} active={active} actions={starAction}>
      {folderBadge}
      {chips && chips.length > 0 && <StatusChips chips={chips} {...agentJob && status?.waiting ? { waiting: status.waiting } : {}} />}
    </RowEnd>
    <DropLine drop={drop} indent={dropIndent} />
  </div>
}

export default memo(ExplorerRow)
