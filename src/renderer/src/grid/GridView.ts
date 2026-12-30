import type { Platform } from '../../../shared/commands/keybindings'
import type { ResultColumn, ResultDescriptor } from '../../../shared/contracts'
import { baseTypeName, sortKindOf } from '../../../shared/results/sort-kind'
import { liveTones, type LiveTone } from '../../../shared/live/catalog'
import { codiconClass } from '../../../shared/icons'
import { nextFrame } from '../core/frame'
import { gesturesFor } from '../core/gestures'
import { observeResize, requestFrame, windowOf, windows } from '../core/windows'
import { typeScale } from '../../../shared/theme/metrics'
import { monoFontFamily, uiFontFamily } from '../fonts'
import type { ResultHandle, ResultSnapshot, RowWindow } from '../results/ResultClient'
import type { GridViewState, PushedView } from '../results/ResultsService'
import { formatCount, plural, truncationLimitFor, type CellCapLimits } from '../results/status'
import { FLAG_CAPPED, FLAG_ERROR, FLAG_NULL, FLAG_TRUNCATED } from '../results/worker-protocol'
import { registerGridAnchor, registerGridTarget, type GridTarget } from './anchor'
import { gridLimits as g } from './constants'
import { GridData, portBusy } from './data'
import { gridKeyAction, pageStep } from './keyboard'
import { cellKey, type GridMarks } from './marks'
import { ColumnLayout, frozenColumn, hitTest, rowHeaderWidth, visibleRange, type ColumnAxis, type VisibleRange } from './layout'
import { UniformLayout } from './uniform-layout'
import { displayColumns, fitWidth, initialWidth, measureCharWidth, sqlTypeLabel, startMostWidth, typeHintChars, type StartMost } from './measure'
import { freshRing, ringStep, rotation, slotOf, type RowRing } from './ring'
import { RowSizes } from './row-sizes'
import { applyWheel, ensureVisible, normalizeWheel, offsetsDropped, onNativeScroll, rebaseRow, remap, rowsContainerY, rowTop, scrollCap, scrollModel, toNative, topRowOf, type ScrollModel } from './scroll'
import { columnSelection, columnTitle, covered, dragSelection, navigate, pressButton, pressSelection, rotateSelection, selectAll, windowRanges, type CellRange, type GridHit, type GridSelection, withinCap } from './selection'
import type { GridStats } from './stats'
import { pickedSelection, remapSelection, remapTop, sameSelection, type RowMap } from './swap'
import { colorAt, highlightColors, type RowHighlights } from './highlights'
import { tableTiles, tileKey, transposedTiles, type TileShape } from './tiles'
import { whitespaceRuns, type WhitespaceMode } from './whitespace'
import { partnerKind, type DiffUnit } from './diff-navigation'
import { OverviewStrip } from './overview'
import { diffGutter, type DiffSides } from './diff-gutter'
import { diffSuffixOf, visibleColumnCount, type DiffSuffix } from './hidden-columns'
import { buildColumnViewLayout, effectivePinnedCount, MappedColumnAxis, mapSelectionToDescriptor, mapSelectionToDisplay, pinnedWidthCap, remapDrawnSelectionForLayout, type ColumnLayoutState, type ColumnViewLayout } from './column-layout'
import { displayText } from '../../../shared/ipc/wire/cells'
import { limits as wire } from '../../../shared/ipc/wire/protocol'
import { motion } from '../../../shared/theme/metrics'

/** The rows a grid draws: those available, and while a load into memory is open, the rows it showed before it. */
export function drawnRowCount(snapshot: ResultSnapshot): number {
  return Math.max(snapshot.rowsAvailable, snapshot.state === 'open' ? snapshot.rowsExpected ?? 0 : 0)
}

const extraNumericTypes = new Set(['int64', 'bignumeric', 'float64', 'integer', 'bigdecimal'])
/** Whether a column holds numeric values that right-align with tabular figures in table view. */
export function isNumericColumn(column: Pick<ResultColumn, 'dataType' | 'sortKind'>): boolean {
  const kind = sortKindOf(column)
  if (kind === 'integer' || kind === 'decimal' || kind === 'float') return true
  return column.sortKind === undefined && extraNumericTypes.has(baseTypeName(column.dataType))
}

// A cell's look is one of 8,192 class strings, picked by these bits.
// HIT, CUR and DIM are search in results' marks (marks.ts): a matched cell, the active match, a column the search leaves out.
// CHG and SOFT mark a diff's differing cell (results.diff): a value that changed, and one equal only by collation.
// NUM right-aligns numeric columns (table view only; transposed rows mix types).
const NULL = 1, TRUNC = 2, ERR = 4, LINK = 8, SEL = 16, ACT = 32, LOAD = 64, HIT = 128, CUR = 256, DIM = 512, CHG = 1024, SOFT = 2048, NUM = 4096
const classes = Array.from({ length: 8192 }, (_, bits) => 'rg-c' + (bits & NULL ? ' is-null' : '') + (bits & TRUNC ? ' is-trunc' : '') + (bits & ERR ? ' is-err' : '')
  + (bits & LINK ? ' is-link' : '') + (bits & SEL ? ' is-sel' : '') + (bits & ACT ? ' is-act' : '') + (bits & LOAD ? ' is-load' : '')
  + (bits & HIT ? ' is-hit' : '') + (bits & CUR ? ' is-cur' : '') + (bits & DIM ? ' is-dim' : '') + (bits & CHG ? ' is-chg' : '') + (bits & SOFT ? ' is-soft' : '')
  + (bits & NUM ? ' is-num' : ''))
/** A header's search mark: 0 none, 1 matched, 2 the active match, 3 dimmed. */
const headerMarks = ['', 'hit', 'cur', 'dim'] as const
/** A comparison's header cues by bits (1 has changes, 2 key column): what a screen reader hears, and the tooltip's line. */
const headerCues = ['', 'Has changes', 'Key column', 'Key column, has changes'] as const
// A row's look is one class string too: odd or even, and its tone (none, one of liveTones, or a diff's kind: an unchanged
// row, a changed entry in one row, an added or removed row, or a changed entry's old or new half); the row number's likewise.
/** A comparison's tone kinds (UnifiedDiff.Tone); no live tone uses them (tests/results-diff.test.ts). */
export const diffKinds = ['same', 'changed', 'added', 'removed', 'changedOld', 'changedNew'] as const
const rowTones = [...liveTones, ...diffKinds] as const
const toneIndex = new Map<string, number>(rowTones.map((tone, index) => [tone, index + 1]))
/** What a screen reader hears on a diff's row: a changed row's halves are heard as its removed and added rows. */
const diffLabels: Readonly<Record<string, string>> = { added: 'added row', removed: 'removed row', changedOld: 'removed row', changedNew: 'added row' }
/** A row's tone: its tone text's kind, the first token (a changed entry's halves are changedOld and changedNew). */
export function rowToneOf(toneText: string): string {
  const space = toneText.indexOf(' ')
  return space < 0 ? toneText : toneText.slice(0, space)
}
// A highlight (highlights.ts) adds its colour's class to both: 0 for none, else 1 + its index in highlightColors.
const highlightClass = ['', ...highlightColors.map(color => ' hl hl-' + color)]
const rowClasses = [false, true].map(odd => ['', ...rowTones].map(tone => highlightClass.map(hl => 'rg-row' + (odd ? ' odd' : '') + (tone ? ' tone-' + tone : '') + hl)))
const liveToneSet: ReadonlySet<string> = new Set(liveTones)
const pinRowClasses = [false, true].map(odd => ['', ...rowTones].map(tone => highlightClass.map((_, hlIndex) =>
  'rg-pin-row' + (odd && hlIndex === 0 && tone !== 'added' && tone !== 'removed' && !liveToneSet.has(tone) ? ' is-odd' : '') + (liveToneSet.has(tone) ? ' tone-' + tone : ''))))
const markClasses = [false, true].map(sel => ['', ...rowTones].map(tone => highlightClass.map(hl => 'rg-rn' + (sel ? ' sel' : '') + (tone ? ' tone-' + tone : '') + hl)))
let nextGridId = 1
/** What a screen reader hears on a highlighted row's header. */
const highlightLabel = (highlight: number): string => 'Highlighted ' + highlightColors[highlight - 1]

/** `mode` is the white space mode `value` was written under; `marked`, that the cell shows marks (runs of nodes) in place of
 *  `text` alone; `old`, a one-row comparison's changed cell's previous value as drawn before the new one (null for NULL,
 *  undefined for none: an unchanged cell, or its tile not read yet). */
interface CellSlot { readonly el: HTMLDivElement; readonly text: Text; column: number; bits: number; value: string; old: string | null | undefined; oldBits: number; mode: WhitespaceMode; decorKey: string; marked: boolean; label: string; shown: boolean; left: number; width: number }
/**
 * A pooled row. `header` is its row header for screen readers, inside the row; `mark` draws the number in the sticky
 * row-number column (one composited layer for every row, where a sticky header in each row made a layer per row). The
 * active row's spare slot has no mark: it is out of view.
 */
interface RowSlot {
  /** `size` is what the mark's row-size bar shows ('' for none), so it is written only when it changes. */
  readonly el: HTMLDivElement; readonly header: HTMLDivElement; readonly number: Text; readonly mark?: SizeMark & { readonly text: Text; readonly diffMark?: Text; readonly diffFlag?: Text } & NameParts
  readonly cells: CellSlot[]; readonly pin: CellSlot
  /** Pooled pinned-pane row wrapper and pinned cells (allocated lazily only while pinnedCount > 0). */
  pinnedEl?: HTMLDivElement; pinnedCells?: CellSlot[]
  row: number; top: number; width: number; odd: boolean; headerSel: boolean; shown: boolean
  /** 0 for none, else 1 + the tone's index in rowTones. */
  tone: number
  /** The tone text last parsed, and its tone (0 for none, else 1 + its index in rowTones). */
  toneText: string
  toneOf: number
  /** A diff row's differing cells, as its tone column lists them after the tone (column numbers, a soft one with "~"), and
   *  their bits (CHG or SOFT) by column, parsed with the tone text. */
  cellMarks: ReadonlyMap<number, number> | undefined
  /** 0 for none, else 1 + the highlight's index in highlightColors. */
  highlight: number
  /** A comparison row's gutter as last drawn: the suffix cells it was drawn from ('' while they load), and its name. */
  gutterKey: string
  gutter: string
}
/** What shows a row-size bar (a row's number). `size` is what the bar shows now. */
interface SizeMark { readonly el: HTMLElement; size: string }
interface SortButton { readonly el: HTMLSpanElement; readonly glyph: HTMLSpanElement; readonly order: Text; readonly busy: Text; state: string }
/** A sort or filter building the grid's view: the column whose sort button shows its ring, and its percentage (none while
 *  the backend has no total). */
export interface GridBusy { readonly column?: number; readonly percent?: number }
interface FunnelButton { readonly el: HTMLSpanElement; readonly glyph: HTMLSpanElement; on: boolean; note?: string }
/** What a header's sort button and funnel add to their tooltips: where they work (a windowed BigQuery result's, " in BigQuery"),
 *  and the columns whose sort is refused, with why. */
export interface HeaderNotes { readonly where: string; readonly refused: ReadonlyMap<number, string> }
/** A transposed grid's row mark is a name cell: it holds a column's name where a row number goes, with the type, sort
 *  button and funnel a header has. `look` is the class string it shows now (selected, unnamed, filterable, its search mark). */
interface NameParts { readonly type?: Text; readonly sort?: SortButton; readonly funnel?: FunnelButton; look?: string }
/** A highlighted row drawn as a column (transposed): one pooled band over its cells, since a cell's class has no bit left. */
interface BandSlot { readonly el: HTMLDivElement; color: number; left: number; width: number; height: number; shown: boolean }
/** A pooled column header: the name, then the SQL type (`type`, in muted small text and hidden from screen readers, which read it in the tooltip). Each is
 *  in its own bidi isolate (.rg-cn, .rg-ct), so a name with an unterminated override cannot reorder the type after it. */
interface HeaderSlot {
  readonly el: HTMLDivElement; readonly text: Text; readonly type: Text; column: number; sel: boolean; mark: number; shown: boolean; left: number; width: number
  /** The sort button (grids with `onSort`): its glyph, its place among several keys, and what it shows now ('' unsorted). */
  readonly sort?: SortButton
  /** The funnel button (grids with `onFilter`), filled while its column has a filter. */
  readonly funnel?: FunnelButton
  /** Transposed, where a header stands for a row: the text it shows ("Row 3", or the header column's value once read),
   *  the row's highlight (as RowSlot's) and its row-size bar. */
  label: string; highlight: number; size: string
  /** A comparison's column cue it shows: 0 none, else its changes (1) and key (2) bits (headerCues). */
  cue: number
}
/** A sorted column as its header shows it: its place among the sort's keys and its direction. */
export interface HeaderSortKey { readonly column: number; readonly descending: boolean }
interface Drag { readonly pointerId: number; readonly x0: number; readonly y0: number; x: number; y: number; dragging: boolean; readonly hit: GridHit; readonly modifiers: boolean }
/** A column border being dragged: the width follows the pointer once a frame, and Escape puts `width0` back. */
interface Resize { readonly pointerId: number; readonly column: number; readonly x0: number; readonly width0: number; readonly wasUserSized: boolean; x: number; applied: number }
/** What the React shell shows under the grid: a failed tile read, or a grid that stopped after repeated failures. */
/** `expired`: a tile read failed with REMOTE_EXPIRED (BigQuery no longer keeps the windowed result), so Retry cannot help. */
export interface GridStatus { readonly tileError?: string; readonly renderError?: boolean; readonly expired?: boolean }
/** What a frame showed: the first and last rows in the body, the rows available, and whether the view is at the end. */
export interface GridViewport { readonly firstRow: number; readonly lastRow: number; readonly rows: number; readonly atEnd: boolean }

/**
 * What a grid reads its rows through: a backend result (ResultHandle), a live table's revision (one too), or a local table
 * held in the renderer (LocalSource, grid/local-source.ts). The row-size bar needs `rowBytes` and `profile` as well, so a
 * source without them has none.
 */
export type GridSource = Pick<ResultHandle, 'getSnapshot' | 'subscribe' | 'getWindow' | 'peekWindow' | 'prefetch' | 'promoteWindow' | 'measure'> & Partial<Pick<ResultHandle, 'rowBytes' | 'profile'>> & {
  /** `measure` for rows held here: a grid's first measure is then done in the frame that first draws them, at their fitted widths. */
  measureNow?(first: number, count: number, colStart: number, colEnd: number): { readonly rows: number; readonly widths: Uint16Array }
}

export interface GridViewOptions {
  /** The grid's root (`role="grid"`) and its scroller, both rendered by the React shell; the view owns the scroller's children. */
  readonly root: HTMLElement
  readonly scroller: HTMLElement
  readonly handle: GridSource
  /** A query grid can keep its size under another output view. Other grids default to visible. */
  readonly visible?: boolean
  readonly descriptor: ResultDescriptor
  readonly state: GridViewState
  /** What the grid's selection belongs to: a result's entry key (a live grid has one of its own). A selection made for
   *  another counts as none. */
  readonly entry: string
  /** The number the result is named by, and how many the run shows: "Result 2 of 3". */
  readonly resultNumber: number
  readonly resultCount: number
  /** The name the query gave the result (a `#Name` marker), which comes before its number: "Open orders, Result 2 of 3".
   *  Set once: a re-execute mounts a new grid for the new result. */
  readonly resultName?: string
  /** The grid's name, which its accessible label starts with (a live grid's "Sessions"); "Result N of M" otherwise. */
  readonly label?: string
  readonly platform: Platform
  readonly stats?: GridStats
  /** Whether headers show each column's SQL type after its name (Tools › Options › Query Results › Results to Grid). */
  readonly showTypes?: boolean
  /** By column, a text its first width always has room for: the longest word of a fixed set, a whole time. The first rows may
   *  hold none of them, and they size the columns once. */
  readonly widest?: readonly (string | undefined)[]
  /** By column, the most its first width takes, under the usual 400 px: a long name must not push the column that matters out
   *  of view. Dragging or fitting the column widens it as any other. */
  readonly startMost?: readonly (StartMost | undefined)[]
  /** How cells show spaces, tabs and line breaks (queryResults.grid.whitespace); `none` by default. */
  readonly whitespace?: WhitespaceMode
  /** A bar behind each row number shows the row's bytes (queryResults.grid.rowSize); off by default. */
  readonly rowSize?: boolean
  /** Rows whose tracked key has not been placed yet on initial mount: withhold their selection highlight until placed or changed. */
  readonly unplaced?: readonly number[]
  /** Per-cell storage caps active for this result's query run (used in truncation tooltips). */
  readonly cellCaps?: CellCapLimits
  onSelection(selection: GridSelection | undefined): void
  /** The first cell became current as rows arrived: not a selection change to announce, but what follows the selection (the
   *  column profile) should show it. */
  onFirstCell?(): void
  /** Edit › Copy (the copy event), and a live grid's Ctrl+C (with `headers`, its Ctrl+Shift+C): runs Copy. */
  onCopy(headers?: boolean): void
  /**
   * The grid serves Ctrl+A, Ctrl+C and Ctrl+Shift+C (⌘ on macOS) itself: a live grid with its own menu. A results grid, and a
   * live grid in Query Output's menu, leave them to the catalogue's output.selectAll and output.copy, which KeybindingService
   * dispatches, so they can be remapped.
   */
  readonly clipboardKeys?: boolean
  /** Escape outside a drag or resize: cancels the tab's copy or save; false when there was none. */
  onEscape(): boolean
  onStatus(status: GridStatus): void
  /** Whether the columns are wider than the grid, so it shows a horizontal scroll bar when it has no vertical one; reported on
   *  change. `sized`: false while the columns still have the widths of their types, until the first rows are measured. */
  onWide?(wide: boolean, sized: boolean): void
  onError(error: unknown): void
  /** Opens an XML, JSON or plan value, or what a live table's link cell names; without it no cell is a link. */
  onOpenValue?(row: number, column: number): void
  /** Previews any cell (double-click on a data cell) in the Cell Preview side panel. */
  onPreviewCell?(row: number, column: number): void
  /**
   * The rows are what the owner's commands act on (a job monitor's Start, Disable; Activity Monitor's Details, Kill,
   * plan peeks): only a press or a key picks one. No first cell becomes current on its own, a swap keeps exactly the
   * picked rows still there (swap.ts, pickedSelection) where another grid moves on to a neighbour of a row that left,
   * and a menu asked for on the corner picks no row.
   */
  readonly pickedRows?: boolean
  /**
   * Whether a whole column can be selected from its header or with Ctrl+Space (true by default). False in a job monitor,
   * where selecting a column would pick every row for bulk commands (only Select All and the corner do that). With
   * `pickedRows` and column selection, commands act on the active row alone (pickedSelection's and pressSelection's `oneRow`).
   */
  readonly columnSelection?: boolean
  /** The rows change while the grid is open (a live table): a column the user has not sized grows when rows come with wider
   *  values, up to the width a first measure gives. It never shrinks, so samples do not make columns jump. A value still cut
   *  ends with an ellipsis. */
  readonly growColumns?: boolean
  /** The descriptor column (a log's message) that takes the width the others leave free, and never less than its values ask
   *  for. A width the user gives it stays. */
  readonly fillColumn?: number
  /** A live table's log (LiveGrid): when the view is at the last row as rows arrive, it stays at the last row. */
  readonly followTail?: boolean
  /** A fitted grid sized to all its rows inside an ancestor scroll container: virtualizes painted rows against the
   *  outer scroller so large natural-height lists keep bounded DOM pools with zero nested vertical scrolling. */
  readonly outerScroll?: boolean
  /** An outer-scroll grid's sticky toolbar, pinned to the top of its page. Keep column headings immediately below it. */
  readonly stickyToolbar?: HTMLElement
  /** After a frame that changed what it showed (LiveGrid: follow tail, tracked rows). */
  onViewport?(viewport: GridViewport): void
  /** What a screen reader hears for a toned row's active cell ("blocked"); nothing when it returns undefined. */
  toneLabel?(tone: LiveTone): string | undefined
  /** Optional lightweight decoration drawn before a cell's text via DOM Text nodes (e.g. Fleet Server color dot + [ENV] badge). */
  cellDecorator?(row: number, column: number): { readonly dotColor?: string; readonly badgeText?: string; readonly badgeTone?: string } | undefined
  /** A comparison's inputs as its gutter names them (diff-gutter.ts), and the larger one's row count. */
  readonly diffSides?: DiffSides
  /** A one-row comparison's pairs that have changed cells (its answer's `columnChanges`): only their widths make room for
   *  the previous value beside the new one. */
  readonly diffChanged?: readonly boolean[]
  /** A comparison's key columns (per visible column), marked ⚷ in their headers. */
  readonly diffKeys?: readonly boolean[]
  /** A comparison's active row and its tone once read (null: none, or not read yet), after each frame either changed in:
   *  what Go to Possible Match is offered for (CompareService.activeRow). -1 without an active cell. */
  onDiffRow?(row: number, tone: string | null): void
  /** The columns the grid is sorted by, in order; their headers show it. */
  readonly sort?: readonly HeaderSortKey[]
  /** A header's sort button was clicked (`add`: grid.addSortKey's modifier was held); without it headers have none. */
  onSort?(column: number, add: boolean): void
  /** The columns with a filter of their own; their funnels show it. */
  readonly filtered?: ReadonlySet<number>
  /** A header's funnel was clicked: the popover opens beside `anchor`, the column's band (`filterAnchor`). Without it headers have none. */
  onFilter?(column: number, anchor: DOMRect): void
  /** The columns whose headers have a funnel, when not every column's: a live source filters only some (its facets). */
  readonly filterable?: ReadonlySet<number>
  /**
   * Draws the result transposed: its columns as rows, named in a frozen first column, and its first
   * `limits.transpose.maxRows` rows as columns. Only what is drawn turns: the selection in the state, the marks, the
   * highlights and every callback stay in the result's own rows and columns. Fixed for the view's life (the shell builds
   * another to change it); the transposed view's scroll offsets and widths are kept apart, in the state's `transposed`.
   * Not for a result with a tone column (a comparison, a live table).
   */
  readonly transposed?: boolean
  /** Transposed: the column whose value heads each drawn column, in place of "Row N" (Using Column as Headers). */
  readonly headerColumn?: number
  /** Transposed: a search match to reveal is in a row past those drawn, so nothing moved. */
  onBeyondCap?(row: number): void
  /** A search match to reveal is in a user-hidden column, so nothing moved. */
  onHiddenMatch?(column: number): void
  /** A search match was revealed on a visible cell or column, clearing any prior hidden-match notice. */
  onVisibleMatch?(): void
}

/**
 * One result set's grid: an imperative view over pooled DOM nodes, so each frame costs only the cells that enter the
 * view. Rows and cells live in slots reused by index (row r in slot r mod n); a cell's look is one class string and its
 * text a persistent Text node, written only when they change. Up to the scroll cap the scroller is native; past it the
 * view maps a cap-tall scroller onto the rows (scroll.ts). Exactly one animation frame is pending at a time; a frame
 * reads the scroller first and writes after. Widths live in the grid's saved state: the first rows (and the
 * owner's `widest` texts) size the columns once, and after that only the user does, by dragging a header's border or
 * double-clicking it to fit, but for a live list's, which grow for wider values (`growColumns`). Every frame and
 * listener is contained: after 3 failures in a row the grid stops and its shell offers Retry.
 */
export class GridView {
  /** Views not yet disposed, by entry: a view its owner forgets keeps its listeners and subscriptions (smoke checks read it). */
  static readonly alive = new Map<string, number>()
  private readonly o: GridViewOptions
  private get gestures() { return gesturesFor(this.o.platform) }
  /** The grid element (GridShell's), which result visibility observes. */
  readonly root: HTMLElement
  private readonly scroller: HTMLElement
  private readonly spacer: HTMLDivElement
  private readonly head: HTMLDivElement
  private readonly corner: HTMLDivElement
  private readonly rowsEl: HTMLDivElement
  /** The sticky row-number column (hidden from screen readers, which read each row's own header) and its rows. */
  private readonly marks: HTMLDivElement
  private readonly marksRows: HTMLDivElement
  /** Preparing and swapping a result keeps the same place in the client's read queue. */
  private readonly readOwner = {}
  private data: GridData
  private handle: GridSource
  private descriptor: ResultDescriptor
  private stopHandle: () => void = () => {}
  private layout: ColumnAxis
  /** Per-result-entry user column layout (pinned, hidden, reordered); identity when unmodified or transposed. */
  private columnView: ColumnViewLayout
  private mappedAxis: MappedColumnAxis | undefined
  /** Effective pinned columns active on the last frame (clamped to <= 8 and <= 60% viewport width). */
  private pinnedCount = 0
  private pinnedWidth = 0
  private pinnedHeadEl: HTMLDivElement | undefined
  private pinnedHeaderSlots: HeaderSlot[] = []
  private pinnedCellsPerRow = 0
  private readonly tileColsScratch: number[] = []
  /** Transposed (the option): what is drawn is turned, and `layout` is `uniform`. */
  private readonly rotated: boolean
  private readonly uniform: UniformLayout | undefined
  /** The size of the tiles the grid reads and looks cells up in. */
  private readonly tiles: TileShape
  /** Where the view's scroll offsets are kept: the grid's saved state, or its `transposed` part. */
  private readonly offsets: { topRow: number; virtualTop: number; scrollLeft: number; pushed?: PushedView }
  /** Transposed: the column that heads the drawn columns, the state's selection and the same as drawn (turned once per
   *  change), the frozen name column's width, the highlight bands and the first drawn column of the last frame. */
  private headerColumn: number | undefined
  private turnedFrom: GridSelection | undefined
  private turnedTo: GridSelection | undefined
  private nameWidth = 0
  /** The state's saved name width when a drag of its border began, for Escape. */
  private nameWidthBefore: number | undefined
  private readonly bandsEl: HTMLDivElement | undefined
  private bands: BandSlot[] = []
  private lastFirstColumn = 0
  /** The columns shown: all but the hidden suffix (hidden-columns.ts): a live table's tone column (its last, at `tone`; -1
   *  when it has none), or a comparison's marker, row numbers and tone (`diff`), which its row header draws as a gutter. */
  private readonly columns: number
  private readonly tone: number
  private readonly diff: DiffSuffix | undefined
  /** A comparison's hidden runs of unchanged rows as drawn (setDiffGaps). */
  private gaps: { readonly shown: boolean; readonly trailing: number } = { shown: false, trailing: 0 }
  /** A change unit landed on before its row's tone was read: once it is, `settle` says where it lands (an added, removed or
   *  cut row takes the whole row), unless the selection moved meanwhile. */
  private landing: { readonly row: number; readonly selection: GridSelection; readonly whole: boolean; readonly descriptorColumn: number; readonly settle: (tone: string | null) => DiffUnit } | undefined
  /** The active row and tone last told to `onDiffRow`. */
  private diffRowKey: string | undefined
  /** Moves waiting for a row's tone (toneWhenRead), answered after a frame once it is read or can no longer come. */
  private toneWaiters: { readonly row: number; readonly resolve: (tone: string | null | undefined) => void }[] = []
  /** A comparison's overview strip (setOverview), beside the scroll bar while it shows the comparison's own rows. */
  private overview: OverviewStrip | undefined
  private overviewShown = false
  /** Rows a live revision lists as departed: muted, whatever their tone column says. */
  private muted: ReadonlySet<number> = new Set()
  /** Rows whose tracked key has not been placed in this revision yet: keep selection state without drawing a highlight on another row. */
  private unplaced: ReadonlySet<number> = new Set()
  /** Highlighted rows (setHighlights); only those of the handle shown are drawn. */
  private highlights: RowHighlights | undefined
  private highlightSets: readonly RowHighlights[] = []
  /** Search in results' marks, while the tab has a search. */
  private searchMarks: GridMarks | undefined
  /** A search match revealed in this grid, to bring into view in the panes around it (the results stack) once painted. */
  private outerReveal: { readonly row: number; readonly column: number; readonly rowOnly?: true; frames: number } | undefined
  private links: Uint8Array
  private numeric: Uint8Array
  private readonly gid = nextGridId++
  private readonly slots = new WeakMap<Element, { row?: RowSlot; cell?: CellSlot; header?: HeaderSlot }>()
  private readonly cleanup: (() => void)[] = []
  private rowSlots: RowSlot[] = []
  /** How rows map to `rowSlots` (ring.ts); undefined until the pool has rows to show. */
  private ring: RowRing | undefined
  /** The slot the DOM's rotation of row slots starts with: it catches up with the ring's once the rows stop moving. */
  private domStart = 0
  /** The first row the last frame showed, to tell a frame that scrolled from one that did not. */
  private shownFirst = Number.NaN
  private pinSlot: RowSlot
  /** Whether the active row's spare slot comes before the ring in the DOM (its row is above the rows shown). */
  private pinFirst = true
  private headerSlots: HeaderSlot[] = []
  private cellsPerRow = 0
  private model: ScrollModel | undefined
  private cap: number
  private capOverride: number | undefined
  private charWidth: number
  private headerWidth: (text: string) => number
  private typeWidth: (text: string) => number
  /** Each column's SQL type as its header shows it (of the result shown: a swap takes the new descriptor's). */
  private types: readonly string[]
  private showTypes: boolean
  private whitespace: WhitespaceMode
  /** Each sorted column's place among the keys and direction. */
  private sortKeys: ReadonlyMap<number, { readonly at: number; readonly descending: boolean }>
  private busy: GridBusy | undefined
  private filtered: ReadonlySet<number>
  private filterable: ReadonlySet<number> | undefined
  private notes: HeaderNotes | undefined
  /** Why every sort button and funnel waits, while a sort or filter building the view holds them off. */
  private held: string | undefined
  /** The row-size bar's sizes for the handle shown, while the bar is on. */
  private sizes: RowSizes | undefined
  private rowHeader = 0
  private width = -1
  private spacerHeight = -1
  private containerY = Number.NaN
  private baseRow = 0
  private written: number | undefined
  /** A match chosen before layout returns. Keep the cell until a frame can measure its viewport. */
  private pendingMatch?: { row: number; column: number }
  private pendingTop: number | undefined
  /** The height the last frame painted, and with `pickedRows` where the view was before a shorter one moved it to the picked row. */
  private paintedHeight = 0
  private lifted: { readonly from: number; readonly to: number; readonly height: number } | undefined
  private pendingLeft: number | undefined
  /** Whether a scroll event came since the last frame, and the scroller's offsets that frame left (offsetsDropped). */
  private scrolled = false
  /** The panes changed since the last frame (panesChanged), so offsets found at 0 may be a DOM move's reset. */
  private moved = false
  private lastTop = 0
  private lastLeft = 0
  private viewportWidth = 0
  private keptColumn: { readonly column: number; readonly startShown: boolean } | undefined
  /** The scroller's width with its vertical scroll bar, if any. */
  private outerWidth = 0
  private wide: boolean | undefined
  private wideSized = false
  private viewportHeight = 0
  private outerScroller: HTMLElement | undefined
  private outerViewportHeight = 0
  private headerOffset = 0
  private stopOuterScroll: (() => void) | undefined
  private lastTopRow = 0
  private cancelFrame: (() => void) | undefined
  private cancelRevealFrame: (() => void) | undefined
  private failures = 0
  private visible: boolean
  private stopped = false
  private disposed = false
  private wheelAttached = false
  private drag: Drag | undefined
  private resizing: Resize | undefined
  private resizeHover = false
  private fitting: AbortController | undefined
  private lastRange: VisibleRange | undefined
  private activeEl: HTMLElement | undefined
  private hovered: HTMLElement | undefined
  private ariaAt = Number.NEGATIVE_INFINITY
  private ariaRows = -1
  private ariaLabel = ''
  private ariaTimer: ReturnType<typeof setTimeout> | undefined
  private orderTimer: ReturnType<typeof setTimeout> | undefined
  /** The frame drew a cell still being read; the timer runs from the first such frame at this place to the bars (`rg-waiting`). */
  private unread = false
  private waiting = false
  private waitTimer: ReturnType<typeof setTimeout> | undefined
  /** Headers and cells wait, hidden, for the first widths (holdColumns); the timer ends the wait, which is for the first
   *  rows until `heldForMeasure`. */
  private columnsHeld: 'all' | 'rows' | undefined
  /** The widths whose headers each shell's root has on screen. A settling result's new view takes over the root and what it
   *  shows; a hidden grid shows nothing, and another tab, group or window has a root of its own. */
  private static readonly headersOn = new WeakMap<HTMLElement, object>()
  private heldForMeasure = false
  private holdTimer: ReturnType<typeof setTimeout> | undefined
  private waitRow = -1
  private waitColumn = -1
  private scrollSettleAt = 0
  /** Retries after a busy results port, cleared on dispose. */
  private readonly retries = new Set<ReturnType<typeof setTimeout>>()
  private resultCount: number
  private measuring: AbortController | undefined
  private measureRetry: ReturnType<typeof setTimeout> | undefined
  /** `growColumns`: how many rows of the result shown have been measured for wider values. */
  private grownTo = 0
  /** The click count of the last press (a double-click's second press opens no second value tab). */
  private clicks = 0
  private status: GridStatus = {}
  /** Whether the last frame showed the last row (a view with no rows counts as at the end): follow tail starts from it. */
  private atEnd = true
  private viewport: GridViewport | undefined

  constructor(o: GridViewOptions) {
    this.o = o
    if (o.unplaced?.length) this.unplaced = new Set(o.unplaced)
    this.visible = o.visible ?? true
    GridView.alive.set(o.entry, (GridView.alive.get(o.entry) ?? 0) + 1)
    this.root = o.root
    this.scroller = o.scroller
    this.handle = o.handle
    this.descriptor = o.descriptor
    this.tone = toneColumnOf(o.descriptor)
    this.columns = visibleColumnCount(o.descriptor)
    this.diff = o.transposed ? undefined : diffSuffixOf(o.descriptor)
    // The gutter's look (styles.css): a comparison's row headers draw its kind bar and mark.
    if (this.diff) o.root.dataset.gutter = 'diff'
    else delete o.root.dataset.gutter
    o.root.toggleAttribute('data-grow-columns', o.growColumns === true || o.fillColumn !== undefined)
    this.resultCount = o.resultCount
    // A follow-tail grid built over a kept state that had left the tail opens where it was, not at the newest rows.
    this.atEnd = o.state.following ?? true
    this.links = this.linksOf(o.descriptor)
    this.numeric = this.numericOf(o.descriptor)
    const measure = fontMeasure()
    this.charWidth = measure.charWidth
    this.headerWidth = measure.header
    this.typeWidth = measure.type
    this.types = o.descriptor.columns.map(sqlTypeLabel)
    this.showTypes = o.showTypes ?? true
    this.whitespace = o.whitespace ?? 'none'
    this.sortKeys = sortMap(o.sort)
    this.filtered = o.filtered ?? new Set()
    this.filterable = o.filterable
    if (o.rowSize) this.sizes = this.sizesFor(o.handle)
    this.capOverride = o.stats?.scrollCap
    this.cap = this.capOverride ?? scrollCap(windowOf(o.root).devicePixelRatio)
    this.rotated = !!o.transposed
    this.tiles = this.rotated ? transposedTiles : tableTiles
    this.headerColumn = this.rotated ? this.validHeaderColumn(o.headerColumn) : undefined
    this.columnView = buildColumnViewLayout(this.columns, this.rotated ? undefined : o.state.columnLayout)
    if (this.rotated) {
      // One width for every drawn column, from the widest type hint until the first rows are measured.
      const kept: NonNullable<GridViewState['transposed']> = o.state.transposed ??= { topRow: 0, virtualTop: 0, scrollLeft: 0, width: this.sharedWidth(Math.max(1, ...o.descriptor.columns.slice(0, this.columns).map(typeHintChars))), overrides: new Map(), sized: false }
      this.nameWidth = kept.nameWidth === undefined ? this.fittedNameWidth(g.nameColumnMaxWidth) : this.boundedNameWidth(kept.nameWidth)
      this.offsets = kept
      this.layout = this.uniform = new UniformLayout(kept, this.cap - this.nameWidth)
      this.uniform.setCount(this.drawnColumns())
      this.root.dataset.orientation = 'transposed'
    } else {
      // Widths belong to the grid's saved state; they are allocated on first mount, from the declared types.
      if (!o.state.widths || o.state.widths.length !== this.columns) {
        o.state.widths = Float64Array.from(o.descriptor.columns.slice(0, this.columns), (column, index) => this.automaticWidth(index, typeHintChars(column)))
        o.state.sized = false
        delete o.state.fillBase
        // Other columns than the state last showed: these have not been on screen.
        delete o.state.waitedForRows
        delete o.state.columnsShown
        GridView.headersOn.delete(o.root)
      } else if (o.state.widths.some(Number.isNaN)) {
        // A rebuilt Pivot keeps the widths of the columns it shares with the old one by name; the rest start as new.
        o.state.widths = o.state.widths.map((width, index) => Number.isNaN(width) ? this.automaticWidth(index, typeHintChars(o.descriptor.columns[index])) : width)
      }
      this.offsets = o.state
      const maxTotal = this.cap - rowHeaderWidth(0, this.charWidth)
      if (this.columnView.isDefault) {
        this.layout = new ColumnLayout(o.state.widths, maxTotal)
      } else {
        this.layout = this.mappedAxis = new MappedColumnAxis(o.state.widths, this.columnView, maxTotal)
      }
    }
    const doc = this.scroller.ownerDocument
    const div = (className: string, role?: string) => { const element = doc.createElement('div'); element.className = className; if (role) element.setAttribute('role', role); return element }
    this.spacer = div('rg-spacer')
    this.head = div('rg-head', 'row')
    this.head.setAttribute('aria-rowindex', '1')
    this.corner = div('rg-corner', 'columnheader')
    this.corner.setAttribute('aria-colindex', '1')
    this.corner.setAttribute('aria-label', 'Select all')
    const { batchNumber, iteration } = o.descriptor
    this.corner.title = batchNumber > 1 || iteration > 1 ? `Select all · Batch ${batchNumber}${iteration > 1 ? ' / repeat ' + iteration : ''}` : 'Select all'
    this.head.append(this.corner)
    this.rowsEl = div('rg-rows', 'rowgroup')
    this.marks = div('rg-rhs')
    this.marks.setAttribute('aria-hidden', 'true')
    this.marksRows = div('rg-rhs-rows')
    this.marks.append(this.marksRows)
    this.spacer.append(this.marks, this.head, this.rowsEl)
    if (this.rotated) {
      this.bandsEl = div('rg-bands')
      this.bandsEl.setAttribute('aria-hidden', 'true')
      this.spacer.append(this.bandsEl)
    }
    this.pinSlot = this.createRow(false)
    // On remount the other axis's scrollbar can take space from the viewport. Give the detached
    // spacer its saved extent before the first measurement, or that frame clamps away the final pixels.
    if (this.offsets.virtualTop || this.offsets.scrollLeft) {
      const rows = this.rows()
      this.spacer.style.width = Math.min(this.cap, this.rowHeaderFor(rows, this.cap) + this.layout.total) + 'px'
      this.spacer.style.height = scrollModel(this.drawnRows(rows), 0, this.cap).spacerHeight + 'px'
    }
    this.scroller.replaceChildren(this.spacer)
    this.root.setAttribute('aria-colcount', String(this.drawnColumns() + 1))
    this.data = this.dataFor(o.handle)
    this.listen()
    this.stopHandle = o.handle.subscribe(() => this.schedule())
    this.cleanup.push(() => this.stopHandle(), registerGridAnchor(this.root, () => this.menuAnchor()), registerGridTarget(this.root, element => this.targetOf(element)))
    if (this.rotated) this.cleanup.push(() => { delete this.root.dataset.orientation })
    if (o.stats) this.cleanup.push(o.stats.add({ counters: () => this.data.counters, nodes: () => this.root.getElementsByTagName('*').length + 1, setScrollCap: px => { this.capOverride = px; this.updateCap() } }))
    // The first frame is drawn now, not a frame later: the rows of a tile already cached show at once, and the others are
    // requested a frame sooner.
    this.runFrame()
  }

  /** A key from the shell's onKeyDown; true when the grid handled it (and the caller prevents its default). */
  key(event: KeyboardEvent): boolean {
    if (this.disposed || event.isComposing || event.altKey) return false
    const action = gridKeyAction(event, this.o.platform, !!this.o.clipboardKeys)
    if (!action) return false
    try {
      switch (action.type) {
        case 'copy': this.o.onCopy(); return true
        case 'copyHeaders': this.o.onCopy(true); return true
        case 'escape':
          if (this.resizing) { this.endResize(true); return true }
          if (this.drag) { this.endDrag(); return true }
          return this.o.onEscape()
        case 'open': {
          // A held Enter opens one tab, not one per repeat.
          if (event.repeat) return true
          const active = this.o.state.selection?.active
          if (!active || !this.links[active.column] || active.row >= (this.rotated ? this.drawnColumns() : this.rows()) || this.emptyLink(active.row, active.column)) return false
          this.o.onOpenValue?.(active.row, active.column)
          return true
        }
        default: {
          // As a press on a column's header: a whole column would be every row when column selection is off.
          if (this.o.columnSelection === false && action.type === 'selectColumns') return true
          // The keys move over what is drawn: in a transposed grid Right is the result's next row, and Ctrl+End the last
          // column's value in the last row drawn.
          const rows = this.drawnRows(), columns = this.drawnColumns()
          if (rows <= 0 || columns <= 0) return true
          const chosen = this.selection()
          if (!chosen && (this.o.pickedRows || this.o.state.cleared) && action.type === 'move' && ['up', 'down', 'left', 'right'].includes(action.move)) {
            // Nothing is picked: the first arrow picks the first row in view rather than the one after it.
            const row = Math.min(this.viewport?.firstRow ?? 0, rows - 1)
            this.select(cellSelection(this.o.entry, row, 0))
            this.revealActive(row, 0)
            return true
          }
          const current = chosen ?? firstCell(this.o.entry)
          const pageHeight = this.o.outerScroll && this.outerViewportHeight > 0 ? Math.min(this.viewportHeight, this.outerViewportHeight) : this.viewportHeight
          const next = navigate(current, action, { rows, columns, pageRows: pageStep(pageHeight - g.headerHeight), oneRow: this.oneRow })
          this.select(next)
          this.revealActive(next.active.row, next.active.column)
          return true
        }
      }
    } catch (error) { this.o.onError(error); return true }
  }

  /** `pickedRows` whose commands act on the active row alone. */
  private get oneRow(): boolean { return !!this.o.pickedRows && this.o.columnSelection !== false }

  /** Select All (Ctrl+A and the command): an open-ended block that grows as rows stream in. */
  selectAll(): void {
    if (this.o.pickedRows && this.drawnRows() <= 0) return
    this.select(selectAll(this.o.entry, this.selection()?.active))
  }
  /** Selects and reveals a drawn row by default. False selects silently behind an editor, true returns focus to the row. */
  selectRow(row: number, focus?: boolean): void {
    if (this.disposed || this.rotated || row < 0 || row >= this.drawnRows() || this.drawnColumns() <= 0) return
    const column = focus === undefined ? 0 : this.selection()?.active.column ?? 0
    this.select(cellSelection(this.o.entry, row, column))
    if (focus === false) return
    if (focus && this.visible) this.root.focus({ preventScroll: true })
    this.reveal(row, column)
  }
  /** Selects a whole column of the result (a column profile card) and scrolls it into view, keeping the active row and
   *  leaving the focus where it is. Transposed, the column is a drawn row. */
  selectColumn(column: number): void {
    if (this.o.columnSelection === false || (this.o.pickedRows && this.drawnRows() <= 0) || column < 0 || column >= this.columns) return
    // Transposed, the active row is a drawn column: one past those drawn is brought within them.
    const kept = this.sourceSelection()?.active.row ?? 0
    const row = this.rotated ? Math.min(kept, wire.transpose.maxRows - 1, Math.max(0, this.rows() - 1)) : kept
    if (this.rotated) {
      const source = columnSelection(this.o.entry, column, row)
      this.select(withinCap(rotateSelection(source)))
      this.reveal(column, -1)
      return
    }
    const displayCol = this.displayCol(column)
    if (displayCol < 0) return
    this.select(columnSelection(this.o.entry, displayCol, row))
    this.reveal(Math.min(Math.max(0, this.rows() - 1), this.viewport?.firstRow ?? row), displayCol)
  }
  /** Applies an updated user column layout (pinned, hidden, reordered) and repaints. No-op when transposed. */
  setColumnLayout(layoutState: ColumnLayoutState): void {
    if (this.rotated || this.disposed) return
    const prevView = this.columnView
    const prevDrawn = this.selection()
    const nextView = buildColumnViewLayout(this.columns, layoutState)
    this.columnView = nextView
    const maxTotal = this.cap - this.rowHeader
    if (nextView.isDefault) {
      this.mappedAxis = undefined
      this.layout = new ColumnLayout(this.o.state.widths!, maxTotal)
    } else {
      this.layout = this.mappedAxis = new MappedColumnAxis(this.o.state.widths!, nextView, maxTotal)
    }
    // Remap active selection across layout change while keeping the active cell on the same descriptor column.
    const remapped = remapDrawnSelectionForLayout(prevDrawn, prevView, nextView)
    if (remapped) {
      if (nextView.isDefault) {
        this.o.state.drawnSelection = undefined
        this.o.state.selection = remapped
      } else {
        this.o.state.drawnSelection = remapped
        this.o.state.selection = mapSelectionToDescriptor(remapped, nextView)
      }
      this.o.onSelection(this.o.state.selection)
    }
    for (const header of this.headerSlots) header.column = -1
    for (const header of this.pinnedHeaderSlots) header.column = -1
    for (const slot of this.rowSlots) {
      for (const cell of slot.cells) cell.column = -1
      if (slot.pinnedCells) for (const cell of slot.pinnedCells) cell.column = -1
      slot.pin.column = -1
    }
    this.pinSlot.pin.column = -1
    this.width = -1
    this.root.setAttribute('aria-colcount', String(this.drawnColumns() + 1))
    this.schedule()
  }
  /** Scrolls a base descriptor column into view (Jump-to-Column) and selects its cell in the current row. */
  jumpToColumn(descriptorColumn: number): void {
    if (this.rotated || this.disposed) return
    const displayCol = this.displayCol(descriptorColumn)
    if (displayCol < 0) return
    const rows = this.rows()
    const row = rows > 0 ? Math.min(Math.max(0, rows - 1), this.selection()?.active.row ?? this.viewport?.firstRow ?? 0) : 0
    if (rows > 0) this.selectCell(row, displayCol)
    this.reveal(row, displayCol)
  }
  /** Something beside the grid is taking part of its width (a side panel that opens): if the active cell is in view now, it
   *  is scrolled sideways, as little as it takes, once the grid is narrower. Only for the next frames, in which the panes
   *  settle: a later drag of a sash or resize of the window leaves the scroll alone. */
  keepActiveInView(): void {
    const active = this.selection()?.active
    if (this.disposed || !this.visible || !active || !this.viewportWidth || active.column >= this.layout.count) return
    const body = this.viewportHeight - g.headerHeight, top = active.row * g.rowHeight - (this.pendingTop ?? this.offsets.virtualTop)
    const pinned = active.column < this.pinnedCount
    const left = this.layout.xOf(active.column) - (pinned ? 0 : this.pendingLeft ?? this.offsets.scrollLeft), right = left + this.layout.width(active.column)
    if (pinned || top <= -g.rowHeight || top >= body || right <= this.pinnedWidth || left >= this.viewportWidth - this.rowHeader) return
    const kept = this.keptColumn = { column: active.column, startShown: left >= this.pinnedWidth }
    let frames = 3
    const settle = () => {
      if (this.keptColumn !== kept) return
      if (this.disposed || --frames <= 0) this.keptColumn = undefined
      else requestFrame(settle)
    }
    // Real frames, as the new width is laid out in one: a timer could run out first in a window that draws seldom.
    requestFrame(settle)
  }
  /** The grid became narrower beside a panel that opened: its active cell's column comes back in view. */
  private revealKeptColumn(): void {
    const kept = this.keptColumn
    if (!kept || kept.column >= this.layout.count) return
    // A column wider than the grid that was already scrolled into shows its middle either way.
    if (!kept.startShown && this.layout.width(kept.column) > this.viewportWidth - this.rowHeader - this.pinnedWidth) return
    this.pendingLeft = this.offsetsFor(-1, kept.column, this.rowHeader).scrollLeft
  }
  /** Current scroller client width and row-header width, for enforcing the 60% pinned-width cap. */
  pinMetrics(): { readonly viewportWidth: number; readonly rowHeader: number } {
    return { viewportWidth: this.viewportWidth || this.scroller.clientWidth, rowHeader: this.rowHeader }
  }
  /** A hidden output keeps its grid, scroll position, selection and explicit jobs. Its next frame reads the latest
   *  snapshot even when showing the output again did not resize it. */
  setVisible(visible: boolean): void {
    if (this.disposed || this.visible === visible) return
    this.visible = visible
    if (visible) {
      this.panesChanged()
      return
    }
    this.endDrag()
    this.endResize(false)
    this.cancelPaint()
    this.suspendReads()
  }

  /** The selection changed elsewhere (a command): paint it. */
  repaint(): void { this.schedule() }
  /** The active cell's box, which keyboard-opened menus open below. */
  activeCellRect(): DOMRect | undefined { return this.menuAnchor().getBoundingClientRect() }
  /** Retry after failed tile reads or a stopped grid. */
  retry(): void {
    this.failures = 0
    this.stopped = false
    this.data.retry()
    this.setStatus({})
    this.schedule()
  }
  /** `headerColumn` (a transposed grid's): a column, or null for none; absent leaves it as it is. */
  update(o: { resultCount: number; showTypes?: boolean; whitespace?: WhitespaceMode; sort?: readonly HeaderSortKey[]; rowSize?: boolean; filtered?: ReadonlySet<number>; filterable?: ReadonlySet<number> | null; headerColumn?: number | null; busy?: GridBusy | null; notes?: HeaderNotes | null; held?: string | null }): void {
    const notes = o.notes === undefined ? this.notes : o.notes ?? undefined, held = o.held === undefined ? this.held : o.held ?? undefined
    if (notes !== this.notes || held !== this.held) {
      this.notes = notes
      this.held = held
      // Every sort button and funnel paints its tooltip again.
      for (const header of this.headerSlots) { if (header.sort) header.sort.state = '0000'; if (header.funnel) header.funnel.note = '0000' }
      for (const header of this.pinnedHeaderSlots) { if (header.sort) header.sort.state = '0000'; if (header.funnel) header.funnel.note = '0000' }
      this.schedule()
    }
    if (o.busy !== undefined && (o.busy?.column !== this.busy?.column || o.busy?.percent !== this.busy?.percent)) { this.busy = o.busy ?? undefined; this.schedule() }
    if (this.rotated && o.headerColumn !== undefined && this.validHeaderColumn(o.headerColumn) !== this.headerColumn) {
      // Its tile is read with the rows from the next frame on, and each header shows its value once read.
      this.headerColumn = this.data.also = this.validHeaderColumn(o.headerColumn)
      this.schedule()
    }
    if (o.filtered && !sameSet(o.filtered, this.filtered)) { this.filtered = o.filtered; this.schedule() }
    // null: every column has a funnel again (a windowed result loaded into memory).
    if (o.filterable !== undefined && (o.filterable === null ? this.filterable !== undefined : !this.filterable || !sameSet(o.filterable, this.filterable))) {
      this.filterable = o.filterable ?? undefined
      // Each header shows or hides its funnel again (a transposed grid's name cells do each frame).
      for (const header of this.headerSlots) header.column = -1
      for (const header of this.pinnedHeaderSlots) header.column = -1
      this.schedule()
    }
    const showTypes = o.showTypes ?? this.showTypes, whitespace = o.whitespace ?? this.whitespace
    if (o.rowSize !== undefined && o.rowSize !== !!this.sizes) {
      this.sizes?.dispose()
      this.sizes = o.rowSize ? this.sizesFor(this.handle) : undefined
      this.schedule()
    }
    if ('sort' in o) {
      const sortKeys = sortMap(o.sort)
      if (!sameSortMap(sortKeys, this.sortKeys)) { this.sortKeys = sortKeys; this.schedule() }
    }
    if (o.resultCount === this.resultCount && showTypes === this.showTypes && whitespace === this.whitespace) return
    this.resultCount = o.resultCount
    // Each cell compares its mode with this one as it paints, and writes its value again.
    this.whitespace = whitespace
    if (showTypes !== this.showTypes) {
      // Widths stay as they are; every header writes its type again.
      this.showTypes = showTypes
      for (const header of this.headerSlots) header.column = -1
      for (const header of this.pinnedHeaderSlots) header.column = -1
      // A transposed grid shows the types after the names, down its name column, which fits them unless it was sized by hand.
      if (this.rotated) {
        for (const slot of this.rowSlots) slot.row = -1
        if (this.o.state.transposed!.nameWidth === undefined) this.nameWidth = this.fittedNameWidth(g.nameColumnMaxWidth)
      }
    }
    this.schedule()
  }
  invalidate(): void { this.schedule() }
  /** Search in results' marks for this grid (undefined: none). Cells marks name by row are drawn only while the grid shows
   *  the rows they number (`marks.handle`). */
  setMarks(marks: GridMarks | undefined): void {
    if (marks === this.searchMarks) return
    if (!marks || marks.current?.row !== this.searchMarks?.current?.row || marks.current?.column !== this.searchMarks?.current?.column
      || marks.currentColumn !== this.searchMarks?.currentColumn || marks.handle !== this.searchMarks?.handle) this.pendingMatch = undefined
    this.searchMarks = marks
    this.schedule()
  }
  /** Scrolls the active match into view: its cell, or in columns mode its column at the rows in view. False while hidden
   *  or when the marks number rows this grid does not show (a sort it has not swapped to yet). `select` (F3 in a grid): the match also becomes
   *  the active cell and this grid takes the focus, so the cell is announced and Copy copies it; only while the focus is
   *  still in one of the run's grids, so a reveal that waited (for the match's rows, a sort's swap or a search again) never
   *  takes it from the editor or the search box. */
  revealMark(select = false): boolean {
    if (!this.visible) return false
    const marks = this.searchMarks
    select &&= this.focusInRun()
    if (marks?.current && marks.handle === this.handle) {
      // Transposed, a match in a row past those drawn has no cell to show: the owner is told, and nothing moves.
      if (this.rotated && marks.current.row >= wire.transpose.maxRows) { this.o.onBeyondCap?.(marks.current.row); return true }
      const col = this.rotated ? marks.current.row : this.displayCol(marks.current.column)
      if (!this.rotated && col < 0) {
        if (marks.current.column < this.columns) this.o.onHiddenMatch?.(marks.current.column)
        return true
      }
      const at = this.rotated ? { row: marks.current.column, column: marks.current.row } : { row: marks.current.row, column: col }
      // A hidden column (a diff's or live table's tone) is never the active cell.
      if (select && marks.current.column < this.columns) this.selectCell(at.row, at.column)
      this.revealMatch(at.row, at.column)
      this.outerReveal = { row: at.row, column: at.column, frames: 10 }
      this.o.onVisibleMatch?.()
      return true
    }
    if (this.rotated && marks?.currentColumn !== undefined && marks.currentColumn < this.columns) {
      // A matched column is a drawn row: it scrolls into view vertically, at the drawn columns in view.
      const columns = this.drawnColumns()
      if (select && columns > 0) this.selectCell(marks.currentColumn, Math.min(columns - 1, this.firstColumnInView()))
      this.revealMatch(marks.currentColumn, -1)
      this.o.onVisibleMatch?.()
      return true
    }
    if (marks?.currentColumn !== undefined && marks.currentColumn < this.columns) {
      const displayCol = this.displayCol(marks.currentColumn)
      if (displayCol < 0) {
        this.o.onHiddenMatch?.(marks.currentColumn)
        return true
      }
      const rows = this.rows()
      const row = Math.min(Math.max(0, rows - 1), this.viewport?.firstRow ?? this.selection()?.active.row ?? 0)
      if (select && rows > 0) this.selectCell(row, displayCol)
      this.revealMatch(row, displayCol)
      this.o.onVisibleMatch?.()
      return true
    }
    return false
  }
  private focusInRun(): boolean { return focusInRun(this.root, this.root.ownerDocument.activeElement) }
  /** The first drawn column in the body now (not the overscan before it). */
  private firstColumnInView(): number { return Math.max(0, Math.min(this.layout.count - 1, this.layout.columnAt(this.offsets.scrollLeft))) }
  /** Makes a cell, named as drawn, the selection and the active cell. */
  private selectCell(row: number, column: number): void {
    this.select(cellSelection(this.o.entry, row, column))
    this.root.focus({ preventScroll: true })
  }

  /** The grid's highlighted rows, one set per handle it may show (its result's and a sorted view's): it draws the set of the
   *  handle it shows, now and after a swap. */
  /** A comparison in Changes only: whether its hidden runs of unchanged rows are drawn (no sort or filter applied), and the
   *  run hidden after its last row. Each run is a dashed rule, its count in the row header's name and tooltip. */
  setDiffGaps(o: { readonly shown: boolean; readonly trailing: number }): void {
    if (o.shown === this.gaps.shown && o.trailing === this.gaps.trailing) return
    this.gaps = { shown: o.shown, trailing: o.trailing }
    for (const slot of this.rowSlots) slot.gutterKey = '\0'
    this.pinSlot.gutterKey = '\0'
    this.schedule()
  }

  /** A comparison's overview (its answer's `overview` buckets of kind bits over its stored rows), drawn beside the scroll bar
   *  while `shown` (no sort or filter, a chip included, reorders or drops rows); clicking a mark scrolls there. */
  setOverview(o: { readonly buckets: readonly number[]; readonly shown: boolean } | undefined): void {
    if (!this.diff || this.rotated) return
    if (o && !this.overview) {
      this.overview = new OverviewStrip(this.root.ownerDocument, (bucket, buckets) => this.scrollToBucket(bucket, buckets))
      this.root.append(this.overview.el)
      const strip = this.overview
      this.cleanup.push(() => strip.el.remove())
    }
    this.overview?.draw(o?.buckets ?? [])
    this.overviewShown = !!o?.shown && (o?.buckets.some(bits => bits !== 0) ?? false)
    this.schedule()
  }
  /** Scrolls the first stored row of an overview bucket to the middle of the body. */
  private scrollToBucket(bucket: number, buckets: number): void {
    const rows = this.rows()
    if (this.disposed || rows === 0 || buckets <= 0) return
    // Bucket b holds the rows r with floor(r * buckets / rows) = b (DiffIndex): the first is ceil(b * rows / buckets).
    const row = Math.min(rows - 1, Math.ceil(bucket * rows / buckets))
    const body = Math.max(g.rowHeight, this.viewportHeight - g.headerHeight), most = Math.max(0, g.headerHeight + rows * g.rowHeight - this.viewportHeight)
    this.pendingTop = Math.min(most, Math.max(0, row * g.rowHeight - (body - g.rowHeight) / 2))
    this.schedule()
  }

  /** A comparison's active cell, whether its whole row (alone) is selected, and its row's tone (null for none, undefined
   *  while its tile is not read); undefined without an active cell. */
  diffActive(): { readonly row: number; readonly column: number; readonly whole: boolean; readonly tone: string | null | undefined } | undefined {
    // A landing whose tone came in since the last frame lands where the tone says first, so a move steps from there.
    this.settleLanding()
    const selection = this.diff ? this.sourceSelection() : undefined, rows = this.rows()
    if (!selection || rows === 0 || this.columns === 0) return undefined
    const row = Math.min(selection.active.row, rows - 1), column = Math.min(selection.active.column, this.columns - 1)
    const drawn = this.selection()
    const drawnBlock = drawn && drawn.blocks.length === 1 ? drawn.blocks[0] : undefined
    const block = drawnBlock ?? (selection.blocks.length === 1 ? selection.blocks[0] : undefined)
    const whole = block?.kind === 'rows' && block.anchor.row === row && block.focus.row === row
    return { row, column, whole, tone: this.diffTone(row) }
  }
  /** A comparison row's tone from the tiles read: null for none, undefined while its tile is not read. */
  diffTone(row: number): string | null | undefined {
    const diff = this.diff
    if (!diff || diff.tone < 0 || row < 0 || row >= this.rows()) return undefined
    const shape = this.tiles
    return this.hiddenText(row, diff.tone, (at, column) => this.data.peek(tileKey(Math.floor(at / shape.rows), Math.floor(column / shape.columns))) ?? null)
  }
  /**
   * Lands on a comparison's change unit (Go to Next or Previous Difference, Go to Possible Match): selects its cell, or its
   * row with the first column active, scrolls it into view and, with `focus`, takes the focus. `first` is where it lands
   * while the row's tone is not read; `settle` says where once it is (asked at once when it is read already).
   */
  landDiff(row: number, first: DiffUnit, settle: ((tone: string | null) => DiffUnit) | undefined, focus: boolean): void {
    if (this.disposed || !this.diff || row < 0 || row >= this.rows()) return
    const tone = settle ? this.diffTone(row) : undefined
    const unit = settle && tone !== undefined ? settle(tone) : first
    const selection = this.unitSelection(row, unit)
    const landedWhole = selection.blocks.length === 1 && selection.blocks[0].kind === 'rows'
    this.select(selection)
    if (focus && this.visible) this.root.focus({ preventScroll: true })
    this.revealUnit(row, unit)
    this.landing = settle && tone === undefined && this.o.state.selection
      ? { row, selection: this.o.state.selection, whole: landedWhole, descriptorColumn: landedWhole ? -1 : unit.column, settle }
      : undefined
  }
  /**
   * A comparison row's tone once its tile is read, so a quick repeat steps within the row it landed on. Only a landing still
   * waiting for its row's tone (whose scroll brings the row's tile in) is waited for, and only while the grid is drawn.
   * Undefined at once otherwise, or later when it cannot come: the landing settled elsewhere or the active cell left the
   * row, the tile's read failed, the pane hid, the grid stopped or went, or the move was given up (its result replaced).
   */
  toneWhenRead(row: number, signal: AbortSignal): Promise<string | null | undefined> {
    if (!this.visible || this.disposed) return Promise.resolve(undefined)
    const tone = this.diffTone(row)
    if (tone !== undefined || !this.diff || signal.aborted) return Promise.resolve(tone)
    if (this.stopped || this.landing?.row !== row || this.scroller.clientWidth <= 0 || this.scroller.clientHeight <= 0) return Promise.resolve(undefined)
    return new Promise(resolve => {
      const waiter = { row, resolve: (value: string | null | undefined) => { signal.removeEventListener('abort', abort); resolve(value) } }
      const abort = () => { this.toneWaiters = this.toneWaiters.filter(item => item !== waiter); waiter.resolve(undefined) }
      signal.addEventListener('abort', abort, { once: true })
      this.toneWaiters.push(waiter)
      this.schedule()
    })
  }
  private answerToneWaiters(): void {
    if (this.toneWaiters.length === 0) return
    const diff = this.diff, active = this.diffActive()
    this.toneWaiters = this.toneWaiters.filter(waiter => {
      const tone = this.diffTone(waiter.row)
      const gone = !diff || active?.row !== waiter.row || this.landing?.row !== waiter.row || this.data.failed(tileKey(Math.floor(waiter.row / this.tiles.rows), Math.floor(diff.tone / this.tiles.columns)))
      if (tone === undefined && !gone) return true
      waiter.resolve(tone)
      return false
    })
  }
  private unitSelection(row: number, unit: DiffUnit): GridSelection {
    const clampedDesc = Math.min(Math.max(0, this.columns - 1), unit.column)
    const display = unit.whole ? 0 : this.displayCol(clampedDesc)
    const whole = unit.whole || display < 0
    const col = whole ? 0 : display
    const cell = { row, column: Math.min(Math.max(0, this.drawnColumns() - 1), col) }
    return { entry: this.o.entry, blocks: [{ kind: whole ? 'rows' : 'cells', anchor: cell, focus: cell }], active: cell }
  }
  private revealUnit(row: number, unit: DiffUnit): void {
    const display = unit.whole ? 0 : this.displayCol(Math.min(Math.max(0, this.columns - 1), unit.column))
    const col = unit.whole || display < 0 ? 0 : display
    const column = Math.min(Math.max(0, this.drawnColumns() - 1), col)
    this.reveal(row, column)
    this.outerReveal = { row, column, frames: 10 }
  }
  /** After a frame: a landing waiting for its row's tone lands where the tone says, and `onDiffRow` hears of a new active
   *  row or tone. */
  private settleDiff(): void {
    this.settleLanding()
    this.answerToneWaiters()
    if (!this.o.onDiffRow) return
    const active = this.diffActive(), tone = active?.tone ?? null, key = active ? `${active.row}|${tone ?? ''}` : ''
    if (key === this.diffRowKey) return
    this.diffRowKey = key
    this.o.onDiffRow(active?.row ?? -1, tone)
  }
  /** A landing waiting for its row's tone: dropped once the selection moved, else landed where the tone says once read. */
  private settleLanding(): void {
    const landing = this.landing
    if (landing && this.o.state.selection !== landing.selection) this.landing = undefined
    else if (landing) {
      const tone = this.diffTone(landing.row)
      if (tone !== undefined) {
        this.landing = undefined
        const unit = landing.settle(tone)
        if (unit.whole !== landing.whole || (!unit.whole && unit.column !== landing.descriptorColumn)) {
          this.select(this.unitSelection(landing.row, unit))
          this.revealUnit(landing.row, unit)
        }
      }
    }
  }

  setHighlights(sets: readonly RowHighlights[]): void {
    this.highlightSets = sets
    const shown = sets.find(set => set.handle === this.handle)
    if (shown === this.highlights) return
    this.highlights = shown
    this.schedule()
  }

  /** Marks rows whose tracked key is not yet placed in this revision so the highlight of a selection held there is withheld until placed. */
  setUnplaced(rows: readonly number[]): void {
    if (this.disposed) return
    const next = new Set(rows)
    if (next.size === this.unplaced.size && [...next].every(row => this.unplaced.has(row))) return
    this.unplaced = next
    this.schedule()
  }

  /**
   * Shows another result with the same columns in place of this one (a live table's next revision or segment): widths and
   * scroll stay, the first row shown, the active cell and each block move through `mapRow` (swap.ts), and `muted` rows
   * (departed) are muted until the next swap; `top` puts the view at that offset instead (a restarted live log). Reads of
   * the old result stop; the old result is not closed (its owner does).
   */
  swap(handle: GridSource, descriptor: ResultDescriptor, mapRow: RowMap, o: { readonly muted?: readonly number[]; readonly top?: number; readonly unplaced?: readonly number[] } = {}): void {
    if (this.disposed) return
    if (toneColumnOf(descriptor) !== this.tone || visibleColumnCount(descriptor) !== this.columns || descriptor.columns.length !== this.descriptor.columns.length) throw new Error('A swapped result must have the grid\'s columns.')
    const state = this.o.state
    this.fitting?.abort()
    this.fitting = undefined
    this.cancelMeasure()
    this.measureShort = 0
    this.unmeasured = undefined
    this.stopHandle()
    this.pendingMatch = undefined
    this.data.dispose()
    const before = this.handle.getSnapshot().rowsAvailable
    this.handle = handle
    this.descriptor = descriptor
    this.grownTo = 0
    this.types = descriptor.columns.map(sqlTypeLabel)
    this.links = this.linksOf(descriptor)
    this.numeric = this.numericOf(descriptor)
    this.data = this.dataFor(handle)
    if (this.sizes) { this.sizes.dispose(); this.sizes = this.sizesFor(handle) }
    this.stopHandle = handle.subscribe(() => this.schedule())
    this.muted = new Set(o.muted ?? [])
    this.unplaced = new Set(o.unplaced ?? [])
    this.highlights = this.highlightSets.find(set => set.handle === handle)
    const selection = this.sourceSelection()
    if (selection) {
      const nextRows = handle.getSnapshot().rowsAvailable
      const moved = (from: GridSelection | undefined, columns: number) => this.o.pickedRows ? pickedSelection(from, mapRow, before, nextRows, columns, this.oneRow) : remapSelection(from, mapRow, nextRows, columns)
      if (!this.rotated && !this.columnView.isDefault && state.drawnSelection?.entry === this.o.entry) {
        const remappedDrawn = moved(state.drawnSelection, this.columnView.visibleCount)
        state.drawnSelection = remappedDrawn
        state.selection = remappedDrawn ? mapSelectionToDescriptor(remappedDrawn, this.columnView) : undefined
      } else {
        state.selection = moved(selection, this.columns)
        state.drawnSelection = undefined
      }
      // The owner hears of a moved or cleared selection as of any other (CellPreviewPanel, details pane, Kill, the active row's key).
      if (!state.selection || !sameSelection(selection, state.selection)) this.o.onSelection(state.selection)
    }
    if (!this.rotated) this.pendingTop = o.top ?? remapTop(this.pendingTop ?? this.offsets.virtualTop, mapRow)
    // Transposed, the rows run across: a new order or other rows start at the first of them again, and the widths given to
    // positions that now hold other rows go. Which column was being read (the vertical offset) stays.
    else if (o.top !== undefined) { this.pendingLeft = 0; this.uniform!.clearOverrides() }
    // Persist the reset for both orientations now. A hidden grid can unmount before its next frame.
    if (o.top !== undefined) {
      state.virtualTop = Math.max(0, o.top)
      state.topRow = topRowOf(state.virtualTop)
      state.pushed = undefined
      if (state.transposed) { state.transposed.scrollLeft = 0; state.transposed.overrides.clear() }
    }
    // An edited value can move its row in the sort after focus has returned. Only follow it while the grid owns focus.
    if (this.o.stickyToolbar && this.o.outerScroll && !this.rotated && this.visible && o.top === undefined
      && selection && state.selection && selection.active.row !== state.selection.active.row && this.root.ownerDocument.activeElement === this.root) {
      this.reveal(state.selection.active.row, -1)
    }
    if (this.hovered) { this.hovered.removeAttribute('title'); this.hovered = undefined }
    this.schedule()
  }
  /**
   * Reads the tiles a swap to `handle` shows first (from `firstRow`, over the rows and columns in view now) into the window
   * cache, so the swap paints whole rows at once rather than a frame of empty cells. Failures are left to the swap's reads.
   */
  private visibleTileColumns(range: VisibleRange, pinnedCount: number): readonly number[] | undefined {
    if (this.rotated || this.columnView.isDefault) return undefined
    const scratch = this.tileColsScratch
    scratch.length = 0
    const step = this.tiles.columns
    const pushDesc = (descCol: number) => {
      if (descCol < 0) return
      const tc = Math.floor(descCol / step)
      if (!scratch.includes(tc)) scratch.push(tc)
    }
    for (let d = 0; d < pinnedCount; d++) pushDesc(this.columnView.descriptorOf(d))
    for (let d = range.firstColumn; d <= range.lastColumn; d++) pushDesc(this.columnView.descriptorOf(d))
    return scratch
  }
  prepare(handle: GridSource, firstRow: number, signal?: AbortSignal): Promise<void> {
    if (!this.visible || this.disposed || signal?.aborted) return Promise.resolve()
    const range = this.lastRange && this.sourceRange(this.lastRange), rows = handle.getSnapshot().rowsAvailable
    if (!range || rows <= 0 || this.viewportWidth <= 0 || this.viewportHeight <= 0) return Promise.resolve()
    const first = Math.max(0, Math.min(firstRow, rows - 1)), last = Math.min(rows - 1, first + Math.max(0, range.lastRow - range.firstRow))
    const data = this.dataFor(handle)
    const tileCols = this.lastRange ? this.visibleTileColumns(this.lastRange, this.pinnedCount) : undefined
    return Promise.allSettled(data.plan({ ...range, firstRow: first, lastRow: last }, rows, tileCols).map(key => data.fetch(key, signal))).then(() => data.dispose())
  }
  /** Scrolls to the last row (a live log's "n new rows" button): follow tail goes on from there. */
  revealEnd(): void {
    this.pendingTop = Number.MAX_SAFE_INTEGER
    this.schedule()
  }
  /** The grid's selection, when it is in this grid. */
  currentSelection(): GridSelection | undefined { return this.sourceSelection() }
  /** Nothing is selected, not even the first cell, until a press or a key selects: the row that was chosen is gone, and no
   *  other was chosen in its place. */
  clearSelection(): void {
    const { state } = this.o
    this.unplaced = new Set()
    if (state.cleared && !state.selection) return
    state.cleared = true
    state.selection = state.drawnSelection = undefined
    this.o.onSelection(undefined)
    this.schedule()
  }
  /** A row's stored texts in these columns (NULL as null), in the result's rows and columns, from the tiles in memory: undefined
   *  while any of them is not read whole. */
  peekRow(row: number, columns: readonly number[]): readonly (string | null)[] | undefined {
    const texts: (string | null)[] = []
    for (const column of columns) {
      const window = this.data.peek(tileKey(Math.floor(row / this.tiles.rows), Math.floor(column / this.tiles.columns)))
      if (!window || row < window.first || row >= window.first + window.count || column < window.colStart || column >= window.colEnd) return undefined
      const index = (row - window.first) * (window.colEnd - window.colStart) + column - window.colStart, flags = window.flags[index]
      if (flags & (FLAG_ERROR | FLAG_CAPPED)) return undefined
      texts.push(flags & FLAG_NULL ? null : window.text[index])
    }
    return texts
  }
  /** What the last frame showed. */
  lastViewport(): GridViewport | undefined { return this.viewport }
  /**
   * The panes around the grid changed: closing and opening its pane within one frame moves the grid without resizing it,
   * and the move resets the scroller's offsets to 0 without a scroll event. Until the next frame writes the saved offsets
   * back, a press must take a reset to 0 for that move, not for a native scroll to the top.
   */
  panesChanged(): void {
    this.moved = true
    this.schedule()
  }
  private cancelMeasure(): void {
    this.measuring?.abort()
    this.measuring = undefined
    if (this.measureRetry !== undefined) {
      clearTimeout(this.measureRetry)
      this.retries.delete(this.measureRetry)
      this.measureRetry = undefined
    }
  }
  private suspendReads(): void {
    GridView.headersOn.delete(this.root)
    this.cancelMeasure()
    this.data.suspend()
    this.sizes?.suspend()
    for (const waiter of this.toneWaiters.splice(0)) waiter.resolve(undefined)
  }
  private cancelPaint(): void {
    this.cancelFrame?.()
    this.cancelFrame = undefined
    this.cancelRevealFrame?.()
    this.cancelRevealFrame = undefined
    this.outerReveal = undefined
    if (this.ariaTimer !== undefined) { clearTimeout(this.ariaTimer); this.ariaTimer = undefined }
    if (this.orderTimer !== undefined) { clearTimeout(this.orderTimer); this.orderTimer = undefined }
    if (this.waitTimer !== undefined) { clearTimeout(this.waitTimer); this.waitTimer = undefined }
    if (this.holdTimer !== undefined) { clearTimeout(this.holdTimer); this.holdTimer = undefined }
  }
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelPaint()
    this.cancelMeasure()
    // The root is the shell's too: the next view on it waits out its own placeholder delay.
    this.root.classList.remove('rg-waiting')
    if (this.columnsHeld) this.root.removeAttribute('data-measuring')
    for (const waiter of this.toneWaiters.splice(0)) waiter.resolve(undefined)
    const alive = (GridView.alive.get(this.o.entry) ?? 1) - 1
    if (alive > 0) GridView.alive.set(this.o.entry, alive); else GridView.alive.delete(this.o.entry)
    this.fitting?.abort()
    this.fitting = undefined
    this.resizing = undefined
    this.data.dispose()
    this.sizes?.dispose()
    for (const timer of this.retries) clearTimeout(timer)
    this.retries.clear()
    for (const dispose of this.cleanup.splice(0)) { try { dispose() } catch (error) { this.o.onError(error) } }
    // The scroller is the shell's and outlives this view: a listener left on it would keep cancelling the next view's
    // native wheel scrolling from this view's stale virtual model, and pin this view.
    if (this.wheelAttached) { this.wheelAttached = false; this.scroller.removeEventListener('wheel', this.onWheel) }
    this.scroller.replaceChildren()
  }

  private rows(): number { return drawnRowCount(this.handle.getSnapshot()) }

  private rowHeaderFor(rows: number, width: number): number {
    if (!this.rotated && this.handle.getSnapshot().state === 'open') rows = Math.max(rows, this.o.state.rowsBefore ?? 0)
    if (this.rotated) return Math.min(this.nameWidth, Math.max(g.nameColumnMinWidth, width - g.columnMinWidth))
    if (this.diff) return rowHeaderWidth(Math.max(rows, this.o.diffSides?.rows ?? 0), this.charWidth) + 2 * Math.ceil(this.charWidth) + g.diffGutterChrome
    return rowHeaderWidth(rows, this.charWidth)
  }
  /** Runs `callback` once the results port has had time to make room, unless the grid is disposed first. */
  private later(callback: () => void): ReturnType<typeof setTimeout> | undefined {
    if (this.disposed) return
    const timer = setTimeout(() => { if (this.retries.delete(timer) && !this.disposed) callback() }, g.busyRetryMs)
    this.retries.add(timer)
    return timer
  }
  /** The rows and columns drawn: the result's own, or turned, with at most `limits.transpose.maxRows` rows as columns. */
  private drawnRows(rows = this.rows()): number { return this.rotated ? this.columns : rows }
  private drawnColumns(rows = this.rows()): number { return this.rotated ? Math.min(rows, wire.transpose.maxRows) : this.columnView.visibleCount }
  /** Display column index -> base descriptor column index (identity on default/unmodified layouts). */
  private descriptorCol(displayColumn: number): number { return this.columnView.isDefault ? displayColumn : this.columnView.descriptorOf(displayColumn) }
  /** Base descriptor column index -> display column index (-1 when user-hidden; identity on default layouts). */
  private displayCol(descriptorColumn: number): number { return this.columnView.isDefault ? descriptorColumn : this.columnView.displayOf(descriptorColumn) }
  private sizesFor(handle: GridSource): RowSizes | undefined {
    const { rowBytes, profile } = handle
    return rowBytes && profile ? new RowSizes({ getSnapshot: () => handle.getSnapshot(), rowBytes: rowBytes.bind(handle), profile: profile.bind(handle) }, () => this.schedule()) : undefined
  }
  private dataFor(handle: GridSource): GridData {
    // A comparison's suffix read with each row tile starts at its marker; one row per entry, the previous values of the
    // columns in view are read beside them.
    return new GridData({ handle, columns: this.columns, tone: this.tone, suffix: this.diff ? this.diff.mark : this.columns, ...this.diff && this.diff.old >= 0 ? { previous: this.diff.old } : {}, shape: this.tiles, also: this.headerColumn, grid: this.readOwner, changed: () => this.schedule() })
  }
  private linksOf(descriptor: ResultDescriptor): Uint8Array {
    return Uint8Array.from(descriptor.columns, column => this.o.onOpenValue && (column.role === 'xml' || column.role === 'json' || column.role === 'plan' || column.role === 'link') ? 1 : 0)
  }
  private numericOf(descriptor: ResultDescriptor): Uint8Array {
    return Uint8Array.from(descriptor.columns, column => isNumericColumn(column) ? 1 : 0)
  }
  // The seams between what the grid draws and the result's own rows and columns. Geometry, pools, scrolling, presses, drags
  // and keys work in drawn rows and columns; the state, the marks and every callback are in the result's. In a table the two
  // are the same and each seam is the identity; transposed, each swaps rows with columns: the selection read (`selection`)
  // and written (`select`), the range the reads are asked for (`sourceRange`), a cell's lookup (`paintCell`), and what is
  // reported out (`targetOf`, `buttonColumn`, Open Value, Fit).
  /** The grid's selection as its state keeps it: in the result's rows and columns. */
  private sourceSelection(): GridSelection | undefined {
    const selection = this.o.state.selection
    return selection?.entry === this.o.entry && selection.blocks.length > 0 ? selection : undefined
  }
  /** The selection as drawn, which presses, drags, keys and the frame work in: the state's, turned when transposed or mapped when column layout is modified. */
  private selection(): GridSelection | undefined {
    const source = this.sourceSelection()
    if (!source) return undefined
    if (this.rotated) {
      if (source !== this.turnedFrom) { this.turnedFrom = source; this.turnedTo = withinCap(rotateSelection(source)) }
      return this.turnedTo
    }
    if (this.columnView.isDefault) return source
    const drawn = this.o.state.drawnSelection
    if (drawn && drawn.entry === this.o.entry && drawn.blocks.length > 0) return drawn
    const mapped = mapSelectionToDisplay(source, this.columnView)
    this.o.state.drawnSelection = mapped
    return mapped
  }
  /** Takes a selection as drawn; the state and the owner get it in the result's rows and columns. */
  private select(selection: GridSelection): void {
    this.o.state.cleared = undefined
    const hadUnplaced = this.unplaced.size > 0
    if (hadUnplaced) this.unplaced = new Set()
    if (!this.rotated) {
      if (this.columnView.isDefault) {
        if (selection === this.o.state.selection && !hadUnplaced) return
        this.o.state.drawnSelection = undefined
        this.o.state.selection = selection
      } else {
        if (selection === this.o.state.drawnSelection && !hadUnplaced) return
        this.o.state.drawnSelection = selection
        this.o.state.selection = mapSelectionToDescriptor(selection, this.columnView)
      }
    } else {
      if (selection === this.selection() && !hadUnplaced) return
      this.o.state.drawnSelection = undefined
      this.turnedTo = selection
      this.o.state.selection = this.turnedFrom = rotateSelection(selection)
    }
    this.o.onSelection(this.o.state.selection)
    this.schedule()
  }
  /** A frame's range in the result's rows and columns, as the reads are asked for. */
  private sourceRange(range: VisibleRange): VisibleRange {
    return this.rotated ? { firstRow: range.firstColumn, lastRow: range.lastColumn, firstColumn: range.firstRow, lastColumn: range.lastRow } : range
  }
  /** The outer scroll container's usable client box, below a toolbar that can wrap as the page narrows. */
  private outerClientBox(): { readonly top: number; readonly bottom: number; readonly height: number } | undefined {
    const outer = this.outerScroller
    if (!outer) return undefined
    const rect = outer.getBoundingClientRect()
    const inset = this.o.stickyToolbar?.getBoundingClientRect().height ?? 0
    const height = Math.max(0, outer.clientHeight - inset)
    const top = rect.top + outer.clientTop + inset
    return { top, bottom: top + height, height }
  }

  private revealMatch(row: number, column: number): void {
    if (!this.o.outerScroll && (this.moved || !this.viewportWidth || !this.viewportHeight)) {
      this.pendingMatch = { row, column }
      this.schedule()
    } else this.reveal(row, column)
  }

  /** `pickedRows`: a form or panel opening under the grid takes its lower rows, and with them the row it is about: the view moves
   *  up just enough to keep the active row, and back once the room is there again, unless it was scrolled meanwhile. */
  private keepPickedInView(height: number): void {
    const before = this.paintedHeight
    this.paintedHeight = height
    if (!this.o.pickedRows || this.rotated || this.o.outerScroll || !before || before === height) return
    const top = this.pendingTop ?? this.offsets.virtualTop, row = this.selection()?.active.row
    const kept = this.lifted && Math.abs(top - this.lifted.to) < 1 ? this.lifted : undefined
    const from = kept?.from ?? top, full = kept?.height ?? before, body = (of: number) => of - g.headerHeight
    this.lifted = undefined
    let to = from
    if (row !== undefined) {
      const rowTop = row * g.rowHeight, rowEnd = rowTop + g.rowHeight
      if (!kept && (rowEnd <= top || rowTop >= top + body(before))) return
      to = Math.max(from, Math.min(rowTop, rowEnd - body(height)))
    }
    if (to !== top) this.pendingTop = to
    if (height < full) this.lifted = { from, to, height: full }
  }

  private offsetsFor(row: number, column: number, rowHeader: number) {
    return ensureVisible({
      virtualTop: this.pendingTop ?? this.offsets.virtualTop, scrollLeft: this.pendingLeft ?? this.offsets.scrollLeft, viewportWidth: this.viewportWidth,
      viewportHeight: this.viewportHeight, rowHeader, layout: this.layout, rows: this.drawnRows(),
      ...(this.pinnedCount > 0 ? { pinnedCount: this.pinnedCount, pinnedWidth: this.pinnedWidth } : {})
    }, row, column)
  }

  /** Scrolls a cell into view on the next frame ('nearest', never smooth). */
  private reveal(row: number, column: number): void {
    this.pendingMatch = undefined
    const target = this.offsetsFor(row, column, this.rowHeader)
    if (this.o.outerScroll && !this.rotated) {
      if (!this.outerScroller || !this.outerScroller.isConnected) this.bindOuterScroller()
      const outer = this.outerClientBox()
      if (outer && outer.height > 0 && this.outerScroller) {
        const scrollerRect = this.scroller.getBoundingClientRect()
        // Keep the header above the first row and, when pinned, above every row we reveal.
        const rowTopScreen = scrollerRect.top + row * g.rowHeight + (row === 0 || this.o.stickyToolbar ? 0 : g.headerHeight)
        const rowBottomScreen = scrollerRect.top + g.headerHeight + (row + 1) * g.rowHeight
        if (rowTopScreen < outer.top) this.outerScroller.scrollTop = Math.max(0, this.outerScroller.scrollTop + (rowTopScreen - outer.top))
        else if (rowBottomScreen > outer.bottom) this.outerScroller.scrollTop += rowBottomScreen - outer.bottom
      }
      this.pendingTop = 0
    } else {
      this.pendingTop = target.virtualTop
    }
    this.pendingLeft = target.scrollLeft
    this.schedule()
  }

  /** Scrolls the cell a key moved to into view, in the stack around the grid too: a stacked grid can be taller than what
   *  shows of it. */
  private revealActive(row: number, column: number): void {
    this.reveal(row, column)
    this.outerReveal = { row, column, rowOnly: true, frames: 10 }
  }

  /** Finds and watches the nearest vertically scrolling ancestor for natural-height outer-scroll virtualization. */
  private bindOuterScroller(): void {
    this.stopOuterScroll?.()
    this.stopOuterScroll = undefined
    this.outerScroller = undefined
    if (!this.o.outerScroll || this.rotated || this.disposed) return
    const view = windowOf(this.root)
    let found: HTMLElement | undefined
    for (let node = this.root.parentElement; node; node = node.parentElement) {
      const overflowY = view.getComputedStyle?.(node)?.overflowY
      if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') { found = node; break }
    }
    if (!found) return
    this.outerScroller = found
    const onScroll = () => { try { this.schedule() } catch (error) { this.o.onError(error) } }
    found.addEventListener('scroll', onScroll, { passive: true })
    const resize = observeResize(this.o.stickyToolbar ? [found, this.o.stickyToolbar] : found, onScroll)
    this.stopOuterScroll = () => { found.removeEventListener('scroll', onScroll); resize.dispose() }
  }

  /** A grid sized to its rows has nothing to scroll: its match may be below the stack's fold, so the painted cell is
   *  brought into view in its scrolling ancestors and its own scroller, as little as it takes. A grid the stack has just
   *  built has no size for its first frames and paints nothing: the reveal waits a few frames for its cell. Deferred to the
   *  next frame so it reads clean post-paint layout instead of forcing a synchronous reflow right after render()'s writes. */
  private revealOuter(): void {
    const target = this.outerReveal
    if (!target || this.pendingMatch) return
    for (const slot of this.rowSlots) {
      if (!slot.shown || slot.row !== target.row) continue
      const cell = slot.pinnedCells?.find(cell => cell.shown && cell.column === target.column)
        ?? slot.cells.find(cell => cell.shown && cell.column === target.column)
      if (!cell) break
      this.outerReveal = undefined
      const { el } = cell, { row, column } = target
      this.cancelRevealFrame?.()
      this.cancelRevealFrame = nextFrame(() => {
        this.cancelRevealFrame = undefined
        if (this.disposed || !el.isConnected) return
        const info = this.slots.get(el)
        if (!info?.row?.shown || info.row.row !== row || !info.cell?.shown || info.cell.column !== column) return
        // A row action can move focus into a form between a navigation key and this deferred scroll.
        if (target.rowOnly && this.o.stickyToolbar && el.ownerDocument.activeElement !== this.root) return
        if (target.rowOnly) this.revealRowAround(el, row)
        else if (this.needsOuterReveal(el)) el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      })
      return
    }
    if (--target.frames <= 0) this.outerReveal = undefined
    else this.schedule()
  }

  /** Brings a cell's row into view in what scrolls around the grid, as little as it takes, and the header with the first
   *  row. The grid's own scroll is `reveal`'s, which knows its header and pinned columns. */
  private revealRowAround(el: HTMLElement, row: number): void {
    const view = windowOf(this.root)
    for (let around = this.root.parentElement; around; around = around.parentElement) {
      if (around.scrollHeight <= around.clientHeight + 1 || around.clientHeight <= 0) continue
      const cell = el.getBoundingClientRect(), start = around.getBoundingClientRect().top + around.clientTop, end = start + around.clientHeight
      const top = around === this.outerScroller && this.o.stickyToolbar ? cell.top - this.o.stickyToolbar.getBoundingClientRect().height - g.headerHeight
        : row === 0 ? Math.min(cell.top, this.root.getBoundingClientRect().top) : cell.top
      const by = top < start - 0.5 ? top - start : cell.bottom > end + 0.5 ? Math.min(cell.bottom - end, top - start) : 0
      if (by === 0 || !/^(?:auto|scroll|overlay)$/.test(view.getComputedStyle(around).overflowY)) continue
      around.scrollTop += by < 0 ? Math.floor(by) : Math.ceil(by)
    }
  }

  /** Whether `el` falls outside the visible client box of `this.scroller` or any scrollable ancestor. */
  private needsOuterReveal(el: HTMLElement): boolean {
    const doc = this.root.ownerDocument
    let cellRect: DOMRect | undefined
    for (let anc: HTMLElement | null = this.scroller; anc && anc !== doc.documentElement; anc = anc.parentElement) {
      const overflowY = anc.scrollHeight > anc.clientHeight + 1
      const overflowX = anc.scrollWidth > anc.clientWidth + 1
      if (!overflowY && !overflowX) continue
      const rect = anc.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) continue
      cellRect ??= el.getBoundingClientRect()
      if (overflowY && (cellRect.top < rect.top + anc.clientTop - 0.5 || cellRect.bottom > rect.top + anc.clientTop + anc.clientHeight + 0.5)) return true
      if (overflowX && (cellRect.left < rect.left + anc.clientLeft - 0.5 || cellRect.right > rect.left + anc.clientLeft + anc.clientWidth + 0.5)) return true
    }
    return false
  }

  private schedule(): void {
    if (!this.visible || this.cancelFrame || this.disposed || this.stopped) return
    this.cancelFrame = nextFrame(() => {
      this.cancelFrame = undefined
      this.runFrame()
    })
  }

  private runFrame(): void {
    if (!this.visible || this.disposed || this.stopped) return
    const started = performance.now()
    try {
      this.render()
      this.revealOuter()
      this.failures = 0
    } catch (error) {
      this.o.onError(error)
      if (++this.failures >= 3) {
        this.stopped = true
        this.setStatus({ ...this.status, renderError: true })
        // A stopped grid paints no more until Retry: no tone a move waits for will come.
        for (const waiter of this.toneWaiters.splice(0)) waiter.resolve(undefined)
      }
      else this.schedule()
    }
    this.o.stats?.frame(performance.now() - started)
  }

  /** Paints a frame that is still pending now, so the slots say what the next paint would show. */
  private flushFrame(): void {
    if (!this.cancelFrame) return
    this.cancelFrame()
    this.cancelFrame = undefined
    this.runFrame()
  }

  /**
   * What a keyboard-opened menu opens below: the active cell, else the first cell in view, else the header row. With
   * `pickedRows` or a cleared selection and none picked, the header row: the menu is about no row. A frame still pending (a click or key just moved
   * the active cell) is painted first.
   */
  private menuAnchor(): Element {
    this.flushFrame()
    if (this.activeEl) return this.activeEl
    const range = this.lastRange
    if (range && this.rowSlots.length > 0 && this.ring && !this.o.pickedRows && !this.o.state.cleared) {
      const slot = this.rowSlots[slotOf(this.ring, range.firstRow, this.rowSlots.length)]
      const first = slot.shown && slot.row === range.firstRow
        ? (slot.pinnedCells?.find(cell => cell.shown) ?? slot.cells.find(cell => cell.shown && cell.column === range.firstColumn))
        : undefined
      if (first) return first.el
    }
    return this.head
  }

  private setStatus(status: GridStatus): void {
    if (status.tileError === this.status.tileError && status.renderError === this.status.renderError && status.expired === this.status.expired) return
    this.status = status
    this.o.onStatus(status)
  }

  private updateCap(): void {
    const cap = this.capOverride ?? scrollCap(windowOf(this.root).devicePixelRatio)
    if (cap === this.cap) return
    this.cap = cap
    this.layout.setMaxTotal(cap - this.rowHeader)
    this.schedule()
  }

  private listen(): void {
    const on = <K extends keyof HTMLElementEventMap>(target: HTMLElement, type: K, listener: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions) => {
      const guarded = (event: HTMLElementEventMap[K]) => { try { listener(event) } catch (error) { this.o.onError(error) } }
      target.addEventListener(type, guarded, options)
      this.cleanup.push(() => target.removeEventListener(type, guarded, options))
    }
    on(this.scroller, 'scroll', () => { if (this.visible) { this.scrolled = true; this.schedule() } }, { passive: true })
    // A press on a scroll bar focuses the scroller, which has no name and no active cell: the grid keeps the focus.
    on(this.scroller, 'focus', () => this.root.focus({ preventScroll: true }))
    on(this.root, 'pointerdown', event => this.pointerDown(event))
    on(this.root, 'mousedown', event => this.mouseDown(event))
    on(this.root, 'pointermove', event => this.pointerMove(event))
    on(this.root, 'pointerup', event => this.pointerUp(event))
    on(this.root, 'lostpointercapture', () => { if (this.resizing) this.endResize(false); if (this.drag) this.endDrag() })
    on(this.root, 'dblclick', event => this.doubleClick(event))
    on(this.root, 'pointerover', event => this.hover(event.target))
    // Chromium enables Edit › Copy without a text selection only when beforecopy is cancelled; the copy event then runs Copy.
    const beforeCopy = (event: Event) => event.preventDefault()
    this.root.addEventListener('beforecopy', beforeCopy)
    this.cleanup.push(() => this.root.removeEventListener('beforecopy', beforeCopy))
    on(this.root, 'copy', event => { event.preventDefault(); this.o.onCopy() })
    // Observed from the window the grid is in, which changes when its panel pops out or docks back.
    const resize = observeResize(this.scroller, () => {
      if (this.disposed || !this.visible) return
      try {
        const before = this.viewportWidth
        this.viewportWidth = this.scroller.clientWidth
        this.outerWidth = this.scroller.offsetWidth
        this.viewportHeight = this.scroller.clientHeight
        if (this.viewportWidth < before) this.revealKeptColumn()
        this.updateCap()
        this.schedule()
      } catch (error) { this.o.onError(error) }
    })
    this.cleanup.push(() => resize.dispose())
    // The cap depends on the pixel ratio, which zoom and moving between displays change.
    // A popout on another display has its own ratio: the watch moves with the grid's window.
    let media: MediaQueryList | undefined
    const watchRatio = () => {
      media?.removeEventListener('change', onRatio)
      const view = windowOf(this.root)
      media = view.matchMedia(`(resolution: ${view.devicePixelRatio}dppx)`)
      media.addEventListener('change', onRatio, { once: true })
    }
    const onRatio = () => { if (this.disposed) return; this.updateCap(); watchRatio() }
    watchRatio()
    const adoption = windows.onDidAdopt(() => { if (!this.disposed) { this.updateCap(); watchRatio(); this.bindOuterScroller() } })
    this.bindOuterScroller()
    this.cleanup.push(() => { media?.removeEventListener('change', onRatio); adoption.dispose(); this.stopOuterScroll?.(); this.stopOuterScroll = undefined; this.outerScroller = undefined })
    const fonts = this.root.ownerDocument.fonts
    const onFonts = () => { if (this.disposed) return; this.charWidth = fontMeasure(true).charWidth; this.schedule() }
    fonts?.addEventListener('loadingdone', onFonts)
    this.cleanup.push(() => fonts?.removeEventListener('loadingdone', onFonts))
  }

  private readonly onWheel = (event: WheelEvent): void => {
    try {
      const model = this.model
      // Control+wheel (and a trackpad pinch) zooms the window, as Chromium does elsewhere.
      if (!model || model.mode !== 'virtual' || this.gestures.matches('global.wheelZoom', event)) return
      const dy = normalizeWheel(event.deltaY, event.deltaMode, this.viewportHeight)
      const step = applyWheel(model, this.pendingTop ?? this.offsets.virtualTop, dy)
      if (!step.handled) return
      event.preventDefault()
      this.pendingTop = step.virtualTop
      if (event.deltaX) this.pendingLeft = (this.pendingLeft ?? this.offsets.scrollLeft) + normalizeWheel(event.deltaX, event.deltaMode, this.viewportWidth)
      this.schedule()
    } catch (error) { this.o.onError(error) }
  }

  /** A point relative to the scroller's client box; not inside over its scroll bars. */
  private point(event: MouseEvent): { x: number; y: number; hitY: number; inside: boolean } {
    const box = this.scroller.getBoundingClientRect()
    const x = event.clientX - box.left, y = event.clientY - box.top
    // Only the header moves. Drag distances and body hits stay in the scroller's coordinates.
    const hitY = y >= this.headerOffset && y < this.headerOffset + g.headerHeight ? y - this.headerOffset : y
    return { x, y, hitY, inside: x >= 0 && y >= 0 && x < this.viewportWidth && y < this.viewportHeight && !this.overOverlayScrollBar(event, x, y) }
  }
  /**
   * Overlay scroll bars (macOS) take no room, so they lie over the cells, and a press on one targets the scroller itself
   * (a cell, row or header is the target anywhere else over the data). Classic bars sit outside the client box.
   */
  private overOverlayScrollBar(event: MouseEvent, x: number, y: number): boolean {
    const scroller = this.scroller
    if (event.target !== scroller) return false
    return (scroller.offsetWidth === scroller.clientWidth && scroller.scrollHeight > scroller.clientHeight && x >= this.viewportWidth - g.overlayScrollBar)
      || (scroller.offsetHeight === scroller.clientHeight && scroller.scrollWidth > scroller.clientWidth && y >= this.viewportHeight - g.overlayScrollBar)
  }
  private hitAt(x: number, y: number, clamp = false) {
    const pinned = this.pinnedCount > 0 ? { count: this.pinnedCount, width: this.pinnedWidth } : undefined
    return hitTest(x, y, { viewport: { top: this.offsets.virtualTop, left: this.offsets.scrollLeft, width: this.viewportWidth, height: this.viewportHeight }, rows: this.drawnRows(), layout: this.layout, rowHeader: this.rowHeader, clamp, frozenResize: this.rotated, ...(pinned ? { pinned } : {}) })
  }

  /** Native scrolling (including a cell's scrollIntoView) can precede its scroll event and our next frame. A press must
   *  use the offsets and size now on screen, or it can select a neighbouring link and open the wrong value. */
  private syncPointerFrame(): void {
    const width = this.scroller.clientWidth, outerWidth = this.scroller.offsetWidth, height = this.scroller.clientHeight
    const top = this.scroller.scrollTop, left = this.scroller.scrollLeft
    const scrolled = top !== this.lastTop || left !== this.lastLeft
    if (!scrolled && width === this.viewportWidth && outerWidth === this.outerWidth && height === this.viewportHeight) return
    this.viewportWidth = width
    this.outerWidth = outerWidth
    this.viewportHeight = height
    // Even a native scroll back to 0 is real here: its queued scroll event has not marked it yet. Offsets at 0 after the
    // panes changed are the move's reset instead, which the frame restores (offsetsDropped).
    this.scrolled ||= scrolled && !(this.moved && top === 0 && left === 0)
    this.cancelFrame?.()
    this.cancelFrame = undefined
    this.runFrame()
  }

  /** Presses inside the cells keep focus on the grid itself, not its scroller, and select no text. */
  private mouseDown(event: MouseEvent): void {
    this.clicks = event.detail
    if (!this.point(event).inside) return
    event.preventDefault()
    this.root.focus({ preventScroll: true })
  }

  private pointerDown(event: PointerEvent): void {
    const press = pressButton(event, this.o.platform)
    if (!press) return
    this.syncPointerFrame()
    const point = this.point(event)
    let hit = point.inside ? this.hitAt(point.x, point.hitY) : undefined
    // A column's border stays a resize grip over the header buttons drawn at its right end.
    const onButton = press === 'primary' && hit?.kind !== 'resize'
    // A press on a header's funnel opens its popover; it selects nothing and starts no drag.
    const funnel = onButton && this.o.onFilter ? (event.target as Element | null)?.closest?.('.rg-cf') : null
    const filterColumn = funnel ? this.buttonColumn(funnel) : -1
    if (funnel && !this.canFilter(filterColumn)) { event.preventDefault(); return }
    if (filterColumn >= 0) {
      event.preventDefault()
      this.o.onFilter!(filterColumn, this.filterAnchor(filterColumn))
      return
    }
    // A press on a header's sort button sorts; it selects nothing and starts no drag.
    const button = onButton && this.o.onSort ? (event.target as Element | null)?.closest?.('.rg-cs') : null
    const column = button ? this.buttonColumn(button) : -1
    if (column >= 0) {
      event.preventDefault()
      this.o.onSort!(column, this.gestures.matches('grid.addSortKey', event))
      return
    }
    if (!hit) return
    if (hit.kind === 'resize') {
      if (press === 'primary') { this.startResize(event.pointerId, point.x, hit.column); return }
      // A right-press on a border is a press on its column, which the menu then acts on (on the corner, for the name column's).
      hit = hit.column === frozenColumn ? { kind: 'corner' } : { kind: 'column', column: hit.column }
    }
    // Where whole-column selection is off, a column's header selects nothing.
    if (this.o.columnSelection === false && hit.kind === 'column') return
    // Where the rows are what commands act on, an empty grid has no rows to select and a menu asked for on the corner picks none.
    if (this.o.pickedRows && (this.drawnRows() <= 0 || (hit.kind === 'corner' && press !== 'primary'))) return
    const add = press === 'primary' && this.gestures.matches('grid.addToSelection', event), shift = this.gestures.matches('grid.extendSelection', event)
    this.select(pressSelection(this.selection(), hit, { entry: this.o.entry, shift, right: press === 'secondary', add, oneRow: this.oneRow, rows: this.drawnRows(), columns: this.drawnColumns() }))
    if (press !== 'primary' || hit.kind === 'corner') return
    this.drag = { pointerId: event.pointerId, x0: point.x, y0: point.y, x: point.x, y: point.y, dragging: false, hit, modifiers: shift || add }
    try { this.root.setPointerCapture(event.pointerId) } catch { /* A synthetic pointer has nothing to capture. */ }
  }

  private pointerMove(event: PointerEvent): void {
    const resize = this.resizing
    if (resize) {
      if (event.pointerId !== resize.pointerId) return
      resize.x = this.point(event).x
      this.schedule()
      return
    }
    const drag = this.drag
    if (!drag) { this.hoverBorder(event); return }
    if (event.pointerId !== drag.pointerId) return
    const point = this.point(event)
    drag.x = point.x
    drag.y = point.y
    if (!drag.dragging && Math.hypot(point.x - drag.x0, point.y - drag.y0) >= g.dragThreshold) drag.dragging = true
    if (drag.dragging) this.schedule()
  }

  private pointerUp(event: PointerEvent): void {
    if (this.resizing) { if (event.pointerId === this.resizing.pointerId) this.endResize(false); return }
    const drag = this.drag
    if (!drag || event.pointerId !== drag.pointerId) return
    this.endDrag()
    // Bring a partly covered row out from under the header before a double-click's second press can hit it.
    if (!drag.dragging && 'row' in drag.hit && drag.hit.row * g.rowHeight < this.headerOffset) {
      this.reveal(drag.hit.row, -1)
      this.flushFrame()
    }
    // A link opens on a single click: the second press of a double-click lands before the first one's tab has opened.
    if (drag.dragging || drag.modifiers || drag.hit.kind !== 'cell' || this.clicks > 1) return
    const row = this.rotated ? drag.hit.column : drag.hit.row, column = this.rotated ? drag.hit.row : this.descriptorCol(drag.hit.column)
    if (column >= 0 && this.links[column] && !this.emptyLink(row, column)) this.o.onOpenValue?.(row, column)
  }

  private endDrag(): void {
    const drag = this.drag
    this.drag = undefined
    if (drag && this.root.hasPointerCapture?.(drag.pointerId)) { try { this.root.releasePointerCapture(drag.pointerId) } catch { /* Already released. */ } }
  }

  /** The column-resize cursor over a header's border. Only header moves read the layout, so moving over cells costs nothing. */
  private hoverBorder(event: PointerEvent): void {
    let over = false
    if ((event.target as Element | null)?.closest?.('.rg-head')) {
      const point = this.point(event)
      over = point.inside && point.hitY < g.headerHeight && this.hitAt(point.x, point.hitY)?.kind === 'resize'
    }
    if (over === this.resizeHover) return
    this.resizeHover = over
    this.root.classList.toggle('rg-border-hover', over)
  }

  /** The column a pressed sort button or funnel is for: that of the header it is in, or in a transposed grid the one its
   *  name cell names. */
  private buttonColumn(button: Element): number {
    const slot = this.slots.get(button.parentElement!)
    if (this.rotated) return slot?.row?.row ?? -1
    const displayCol = slot?.header?.column ?? -1
    return displayCol >= 0 ? this.descriptorCol(displayCol) : -1
  }

  /** A press on a header's right border: the column follows the pointer (a new resize stops a running fit). */
  private startResize(pointerId: number, x: number, column: number): void {
    this.fitting?.abort()
    this.fitting = undefined
    if (this.rotated) {
      // The name column's width is the state's once dragged; a drawn column's own width is one of the layout's overrides.
      const kept = this.o.state.transposed!
      // The name column is dragged from the width it is drawn at, which a narrow pane may hold under the saved one.
      this.nameWidthBefore = kept.nameWidth
      this.resizing = column === frozenColumn ? { pointerId, column, x0: x, width0: this.rowHeader, wasUserSized: kept.nameWidth !== undefined, x, applied: x }
        : { pointerId, column, x0: x, width0: this.layout.width(column), wasUserSized: true, x, applied: x }
    } else {
      const userSized = this.o.state.userSized ??= new Set()
      const descCol = this.descriptorCol(column)
      this.resizing = { pointerId, column, x0: x, width0: this.layout.width(column), wasUserSized: descCol >= 0 && userSized.has(descCol), x, applied: x }
      if (descCol >= 0) userSized.add(descCol)
    }
    this.root.classList.add('rg-resizing')
    try { this.root.setPointerCapture(pointerId) } catch { /* A synthetic pointer has nothing to capture. */ }
  }
  /** Ends a resize; `restore` (Escape) puts the width back. A press that moved nothing does not count as sizing. */
  private endResize(restore: boolean): void {
    const resize = this.resizing
    if (!resize) return
    this.resizing = undefined
    this.root.classList.remove('rg-resizing')
    if (resize.column === frozenColumn) {
      // Escape puts back what was saved before the drag: the user's width, or none, and the names are fitted again.
      if (restore) {
        const kept = this.o.state.transposed!
        if (this.nameWidthBefore === undefined) { delete kept.nameWidth; this.nameWidth = this.fittedNameWidth(g.nameColumnMaxWidth) }
        else { kept.nameWidth = this.nameWidthBefore; this.nameWidth = this.boundedNameWidth(this.nameWidthBefore) }
      }
    } else {
      if (restore) this.layout.setWidth(resize.column, resize.width0)
      if (!this.rotated && !resize.wasUserSized && this.layout.width(resize.column) === resize.width0) {
        const descCol = this.descriptorCol(resize.column)
        if (descCol >= 0) this.o.state.userSized?.delete(descCol)
      }
    }
    if (this.root.hasPointerCapture?.(resize.pointerId)) { try { this.root.releasePointerCapture(resize.pointerId) } catch { /* Already released. */ } }
    this.schedule()
  }
  /** Maximum width a pinned display column may take while keeping total pinned width within the 60% viewport cap. */
  private maxPinnedWidthFor(displayColumn: number): number {
    const cap = pinnedWidthCap(this.viewportWidth, this.rowHeader)
    if (!Number.isFinite(cap)) return g.columnMaxWidth
    let others = 0
    for (let i = 0; i < this.pinnedCount; i++) if (i !== displayColumn) others += this.layout.width(i)
    return Math.max(g.columnMinWidth, Math.floor(cap - others))
  }
  /** Once a frame while resizing: the dragged border's column takes the pointer's offset, within [32, 3,000]. */
  private resizeStep(): void {
    const resize = this.resizing
    if (!resize || resize.x === resize.applied) return
    resize.applied = resize.x
    if (resize.column === frozenColumn) this.setNameWidth(resize.width0 + resize.x - resize.x0)
    else {
      let desired = resize.width0 + resize.x - resize.x0
      if (!this.rotated && resize.column >= 0 && resize.column < this.pinnedCount) {
        desired = Math.min(desired, this.maxPinnedWidthFor(resize.column))
      }
      this.layout.setWidth(resize.column, desired)
    }
  }
  /** A transposed grid's name column takes a width of the user's (a drag, a fit), kept in the state; the frame lays it out. */
  private setNameWidth(width: number): void {
    this.nameWidth = this.o.state.transposed!.nameWidth = this.boundedNameWidth(width)
  }
  /** A width for the name column: at least its minimum, and never so wide that no drawn column shows beside it. */
  private boundedNameWidth(width: number): number {
    const most = this.viewportWidth > 0 ? Math.max(g.nameColumnMinWidth, this.viewportWidth - g.columnMinWidth) : g.columnMaxWidth
    return Math.max(g.nameColumnMinWidth, Math.min(Math.round(Number.isFinite(width) ? width : g.nameColumnMinWidth), g.columnMaxWidth, most))
  }
  /** A header column the grid can read: one of its shown columns, or none. */
  private validHeaderColumn(column: number | null | undefined): number | undefined {
    return typeof column === 'number' && Number.isInteger(column) && column >= 0 && column < this.columns ? column : undefined
  }
  /** What the name column needs for its widest name (and type) and the two buttons, up to `most`. */
  private fittedNameWidth(most: number): number {
    let widest = 0
    for (let column = 0; column < this.columns; column++) widest = Math.max(widest, this.headerTextWidth(column))
    const buttons = (this.o.onSort ? g.sortButtonWidth : 0) + (this.o.onFilter ? g.funnelWidth : 0)
    return Math.min(most, Math.max(g.nameColumnMinWidth, Math.ceil(widest) + g.cellChrome + buttons))
  }

  /** A double-click on a header's border fits its column. */
  private doubleClick(event: MouseEvent): void {
    if (event.button !== 0) return
    const point = this.point(event)
    if (!point.inside) return
    if (point.hitY >= g.headerHeight) {
      if (!this.o.onPreviewCell || this.gestures.hasModifier(event)) return
      const hit = this.hitAt(point.x, point.y)
      if (hit?.kind !== 'cell') return
      const row = this.rotated ? hit.column : hit.row, column = this.rotated ? hit.row : this.descriptorCol(hit.column)
      // Active link cells (plan/XML/JSON/live link) already handled click 1 in pointerUp; never fire twice or preview a plan link on double-click.
      if (column < 0 || (this.links[column] && !this.emptyLink(row, column))) return
      this.o.onPreviewCell(row, column)
      return
    }
    const hit = this.hitAt(point.x, point.hitY)
    if (hit?.kind !== 'resize' || !this.gestures.matches('grid.fitColumn', event)) return
    // Transposed, the corner's border fits the name column to its names, and a header's its drawn column, which is a row.
    if (hit.column === frozenColumn) this.fitNames()
    else if (this.rotated) this.fitRow(hit.column)
    else { const descCol = this.descriptorCol(hit.column); if (descCol >= 0) this.fitColumn(descCol) }
  }
  /**
   * Fits a column to its header and the widest display text of its first 4,096 rows and the rows in view, measured by
   * the worker; a resize or another fit started meanwhile wins.
   */
  fitColumn(column: number): void {
    // Transposed, a column is a drawn row, and rows have one height: Fit there is of a drawn column (fitRow).
    if (this.rotated || this.disposed || !Number.isInteger(column) || column < 0 || column >= this.columns) return
    this.fitting?.abort()
    const abort = this.fitting = new AbortController()
    const rows = this.rows(), top = Math.min(g.measureFitRows, rows), range = this.lastRange
    // A one-row comparison's changed column measures its previous values too: old → new shares the cell.
    const old = this.previousOf(column)
    const measure = (first: number, count: number) => old < 0 ? this.handle.measure(first, count, column, column + 1, abort.signal)
      : Promise.all([this.handle.measure(first, count, column, column + 1, abort.signal), this.handle.measure(first, count, old, old + 1, abort.signal)])
        .then(([value, previous]) => ({ rows: value.rows, widths: Uint16Array.of(withPrevious(value.widths[0] ?? 0, previous.widths[0] ?? 0)) }))
    const measures = top > 0 ? [measure(0, top)] : []
    if (range && range.lastRow >= top) {
      const first = Math.max(top, range.firstRow)
      measures.push(measure(first, range.lastRow - first + 1))
    }
    const done = () => { if (this.fitting === abort) this.fitting = undefined }
    Promise.all(measures).then(results => {
      if (abort.signal.aborted || this.disposed) return
      done()
      let chars = 0
      for (const result of results) chars = Math.max(chars, result.widths[0] ?? 0)
      chars += this.decorationExtraChars(column, this.rows())
      const userSized = this.o.state.userSized ??= new Set()
      userSized.add(column)
      let nextWidth = fitWidth(this.headerTextWidth(column), chars, this.charWidth)
      const displayCol = this.displayCol(column)
      if (displayCol >= 0 && displayCol < this.pinnedCount) {
        nextWidth = Math.min(nextWidth, this.maxPinnedWidthFor(displayCol))
      }
      if (this.mappedAxis) this.mappedAxis.setDescriptorWidth(column, nextWidth)
      else this.layout.setWidth(column, nextWidth)
      this.schedule()
    }, error => {
      if (abort.signal.aborted || this.disposed) return
      done()
      // A full results port has room again shortly; a released or lost result is shown as such by its shell.
      if (portBusy(error)) this.later(() => { if (!abort.signal.aborted && !this.fitting) this.fitColumn(column) })
    })
  }

  /** Transposed: fits the name column to its names, past the width it takes on its own (the corner border's double-click,
   *  Fit Column on a name). Nothing in a table. */
  fitNames(): void {
    if (!this.rotated || this.disposed) return
    this.setNameWidth(this.fittedNameWidth(g.columnMaxWidth))
    this.schedule()
  }

  /**
   * Transposed: fits the drawn column that shows `row` to its header and that row's widest value, with one measure of a
   * single row across the columns. It becomes one of the layout's own widths. Nothing in a table, whose rows have one height.
   */
  fitRow(row: number): void {
    if (!this.rotated || this.disposed || !Number.isInteger(row) || row < 0 || row >= this.drawnColumns()) return
    this.fitting?.abort()
    const abort = this.fitting = new AbortController()
    const done = () => { if (this.fitting === abort) this.fitting = undefined }
    this.handle.measure(row, 1, 0, this.columns, abort.signal).then(({ widths }) => {
      if (abort.signal.aborted || this.disposed) return
      done()
      let chars = 0
      for (let index = 0; index < widths.length; index++) chars = Math.max(chars, widths[index])
      this.layout.setWidth(row, fitWidth(this.headerWidth(this.headerLabel(row, undefined)), chars, this.charWidth))
      this.schedule()
    }, error => {
      if (abort.signal.aborted || this.disposed) return
      done()
      if (portBusy(error)) this.later(() => { if (!abort.signal.aborted && !this.fitting) this.fitRow(row) })
    })
  }

  /** Computes drag auto-scroll deltas purely from geometry already read in render()'s read phase (zero DOM reads). */
  private dragScrollDelta(rowHeader: number, width: number, height: number, outerBox: { readonly top: number; readonly bottom: number; readonly height: number } | undefined, scrollerRect: { readonly top: number; readonly bottom: number; readonly height: number } | undefined): { readonly dy: number; readonly dx: number; readonly outerDy: number } {
    const drag = this.drag
    if (!drag?.dragging) return { dy: 0, dx: 0, outerDy: 0 }
    let dy = 0, dx = 0, outerDy = 0
    if (this.o.outerScroll && this.outerScroller && !this.rotated) {
      if (outerBox && outerBox.height > 0 && scrollerRect && !(this.o.stickyToolbar && drag.hit.kind === 'column')) {
        const screenY = scrollerRect.top + drag.y
        const above = Math.max(g.headerHeight - drag.y, outerBox.top + (this.o.stickyToolbar ? g.headerHeight : 0) - screenY), below = screenY - outerBox.bottom
        if (above > 0 || below > 0) outerDy = Math.min(40, 1 + Math.floor(Math.max(above, below) / 16)) * (above > 0 ? -1 : 1) * g.rowHeight
      }
    } else {
      const above = g.headerHeight - drag.y, below = drag.y - height
      if (above > 0 || below > 0) dy = Math.min(40, 1 + Math.floor(Math.max(above, below) / 16)) * (above > 0 ? -1 : 1) * g.rowHeight
    }
    const dragHitCol = 'column' in drag.hit ? drag.hit.column : -1
    const leftEdge = !this.rotated && this.pinnedCount > 0 && dragHitCol >= this.pinnedCount && this.offsets.scrollLeft > 0
      ? rowHeader + this.pinnedWidth : rowHeader
    const before = leftEdge - drag.x, after = drag.x - width
    if (before > 0 || after > 0) dx = Math.min(240, 16 + 2 * Math.max(before, after)) * (before > 0 ? -1 : 1)
    return { dy, dx, outerDy }
  }

  /** At most once a frame while dragging: extends the selection over the current frame's updated offsets (zero DOM reads). */
  private dragSelect(): void {
    const drag = this.drag
    if (!drag?.dragging) return
    const hit = this.hitAt(drag.x, this.headerOffset ? Math.max(this.headerOffset + g.headerHeight, drag.y) : drag.y, true)
    const selection = this.selection()
    if (hit && hit.kind !== 'resize' && selection) {
      const next = dragSelection(selection, hit)
      if (next !== selection) this.select(next)
    }
  }

  /** Tooltips only on the hovered header, or a hovered truncated, failed or link cell (B8); transposed, on the hovered name
   *  cell (what a header says of its column) and on a drawn column's header (its row), unless that shows its row-size bar,
   *  whose own tooltip stays. */
  private hover(target: EventTarget | null): void {
    let element = (target as Element | null)?.closest?.(this.rotated ? '.rg-ch, .rg-c, .rg-rn' : '.rg-ch, .rg-c') as HTMLElement | null
    let slot = element ? this.slots.get(element) : undefined
    if (this.rotated && slot?.header?.size) { element = null; slot = undefined }
    if (element === this.hovered) return
    if (this.hovered) this.hovered.removeAttribute('title')
    this.hovered = element ?? undefined
    if (!element) return
    let title = ''
    if (slot?.header && slot.header.column >= 0) {
      if (this.rotated) title = this.rowTitle(slot.header.column, slot.header.label)
      else { const descCol = this.descriptorCol(slot.header.column); if (descCol >= 0) title = this.headerTitle(descCol) }
    } else if (slot?.cell) {
      const bits = slot.cell.bits
      const descCol = this.rotated ? Math.max(0, slot.row?.row ?? 0) : this.descriptorCol(slot.cell.column)
      if (bits & LOAD) title = ''
      else if (bits & ERR) title = 'This value could not be read and is shown as NULL.'
      else if (bits & TRUNC && descCol >= 0) title = `This value was truncated at ${this.truncationLimit(descCol)}.`
      // A live table's link opens what it names (an Agent job, AG-16), which may be a tab already open.
      else if (bits & LINK && descCol >= 0) {
        const linkRole = this.descriptor.columns[descCol]?.role
        title = linkRole === 'link' ? 'Open (Enter)' : (linkRole === 'plan' || !this.o.onPreviewCell) ? 'Open in a new tab (Enter)' : 'Preview cell (Enter)'
      }
    } else if (this.rotated && slot?.row && slot.row.row >= 0) title = this.headerTitle(slot.row.row)
    if (title) element.title = title
  }
  /** A column's tooltip: its whole name, its type and whether it takes NULL. */
  private headerTitle(column: number): string {
    const info = this.descriptor.columns[column]
    const cue = this.diff ? headerCues[(this.o.diffChanged?.[column] ? 1 : 0) | (this.o.diffKeys?.[column] ? 2 : 0)] : ''
    const pinned = !this.rotated && this.columnView.isPinned(column) ? ' · Pinned' : ''
    return `${columnTitle(info.name)} (${this.types[column]}, ${info.nullable ? 'null' : 'not null'})${pinned}${cue ? '\n' + cue : ''}`
  }
  /** A transposed header's tooltip: the row it stands for, and the header column's value when that is what it shows. */
  private rowTitle(row: number, label: string): string {
    const name = 'Row ' + formatCount(row + 1)
    return label && label !== name ? `${name}: ${label}` : name
  }
  private truncationLimit(column: number): string {
    return truncationLimitFor(this.descriptor.columns[column], this.o.cellCaps)
  }

  private createRow(withCells = true): RowSlot {
    const doc = this.scroller.ownerDocument
    const el = doc.createElement('div'), header = doc.createElement('div'), number = doc.createTextNode('')
    el.className = 'rg-row'
    el.setAttribute('role', 'row')
    el.style.display = 'none'
    header.className = 'rg-rh'
    header.setAttribute('role', 'rowheader')
    header.setAttribute('aria-colindex', '1')
    header.append(number)
    el.append(header)
    let mark: RowSlot['mark']
    if (withCells) {
      mark = this.rotated ? this.nameMark() : { el: doc.createElement('div'), text: doc.createTextNode(''), size: '', ...this.diff ? { diffMark: doc.createTextNode(''), diffFlag: doc.createTextNode('') } : {} }
      mark.el.className = 'rg-rn'
      mark.el.style.display = 'none'
      if (mark.diffMark) {
        // A comparison's gutter: its kind's bar (CSS), its mark and its row's number in its own input.
        const glyph = doc.createElement('span')
        glyph.className = 'rg-dm'
        glyph.append(mark.diffMark)
        mark.el.append(glyph)
      }
      if (!this.rotated) mark.el.append(mark.text)
      if (mark.diffFlag) {
        // After the number: ≈ for a repeated key, else ? for a possible match.
        const flag = doc.createElement('span')
        flag.className = 'rg-df'
        flag.append(mark.diffFlag)
        mark.el.append(flag)
      }
      this.marksRows.append(mark.el)
    }
    const slot: RowSlot = { el, header, number, ...mark ? { mark } : {}, cells: [], pin: this.createCell(el), row: -1, top: Number.NaN, width: -1, odd: false, headerSel: false, shown: false, tone: 0, highlight: 0, toneText: '', toneOf: 0, cellMarks: undefined, gutterKey: '', gutter: '' }
    this.slots.set(el, { row: slot })
    // The active cell's spare slot and the row's number (a transposed grid's name cell) name their row too, for menu
    // targets and a name cell's buttons.
    this.slots.set(slot.pin.el, { cell: slot.pin, row: slot })
    if (mark) this.slots.set(mark.el, { row: slot })
    this.rowsEl.append(el)
    if (withCells) for (let index = 0; index < this.cellsPerRow; index++) slot.cells.push(this.createCell(el, slot))
    return slot
  }
  /** A transposed row's mark: its column's name and type, with the sort button and funnel a column header has. */
  private nameMark(): NonNullable<RowSlot['mark']> {
    const doc = this.scroller.ownerDocument
    const el = doc.createElement('div'), nameEl = doc.createElement('span'), text = doc.createTextNode(''), typeEl = doc.createElement('span'), type = doc.createTextNode('')
    nameEl.className = 'rg-cn'
    nameEl.append(text)
    typeEl.className = 'rg-ct'
    typeEl.append(type)
    el.append(nameEl, typeEl)
    const sort = this.o.onSort ? this.sortButton(el) : undefined, funnel = this.o.onFilter ? this.funnelButton(el) : undefined
    return { el, text, size: '', type, ...sort ? { sort } : {}, ...funnel ? { funnel } : {}, look: '' }
  }
  /** A sort button at the end of `parent` (a header, a name cell). Hidden from screen readers: aria-sort says how the
   *  column is sorted, and the menu's Sort commands sort it. */
  private sortButton(parent: HTMLElement): SortButton {
    const doc = parent.ownerDocument, button = doc.createElement('span'), glyph = doc.createElement('span'), orderEl = doc.createElement('span'), order = doc.createTextNode('')
    const busyEl = doc.createElement('span'), busy = doc.createTextNode('')
    button.className = 'rg-cs'
    button.setAttribute('aria-hidden', 'true')
    glyph.className = codiconClass('arrow-up')
    orderEl.className = 'rg-co'
    orderEl.append(order)
    // The ring and percentage of a sort or filter building the view (the toolbar's strip says it to screen readers).
    busyEl.className = 'rg-cb'
    busyEl.append(busy)
    button.append(glyph, orderEl, busyEl)
    button.title = 'Sort ascending'
    parent.append(button)
    return { el: button, glyph, order, busy, state: '' }
  }
  /** A funnel at the end of `parent`. Hidden from screen readers like the sort button: Filter Column Values (Alt+Down)
   *  opens the same popover. */
  private funnelButton(parent: HTMLElement): FunnelButton {
    const doc = parent.ownerDocument, button = doc.createElement('span'), glyph = doc.createElement('span')
    button.className = 'rg-cf'
    button.setAttribute('aria-hidden', 'true')
    button.title = 'Filter column values'
    glyph.className = codiconClass('filter')
    button.append(glyph)
    parent.append(button)
    return { el: button, glyph, on: false }
  }
  private createCell(parent: HTMLElement, row?: RowSlot): CellSlot {
    const el = parent.ownerDocument.createElement('div'), text = parent.ownerDocument.createTextNode('')
    el.className = classes[0]
    el.setAttribute('role', 'gridcell')
    el.setAttribute('aria-selected', 'false')
    el.style.display = 'none'
    el.append(text)
    parent.append(el)
    const cell: CellSlot = { el, text, column: -1, bits: 0, value: '', old: undefined, oldBits: 0, mode: 'none', decorKey: '', marked: false, label: '', shown: false, left: Number.NaN, width: -1 }
    this.slots.set(el, { cell, ...row ? { row } : {} })
    return cell
  }

  private createHeaderSlot(parent: HTMLElement, pinned = false): HeaderSlot {
    const doc = parent.ownerDocument, el = doc.createElement('div'), nameEl = doc.createElement('span'), text = doc.createTextNode(''), typeEl = doc.createElement('span'), type = doc.createTextNode('')
    el.className = pinned ? 'rg-ch is-pinned' : 'rg-ch'
    el.setAttribute('role', 'columnheader')
    el.style.display = 'none'
    if (pinned) {
      const pinBadge = doc.createElement('span')
      pinBadge.className = 'rg-cp ' + codiconClass('pinned')
      pinBadge.setAttribute('aria-hidden', 'true')
      el.append(pinBadge)
    }
    nameEl.className = 'rg-cn'
    nameEl.append(text)
    typeEl.className = 'rg-ct'
    typeEl.setAttribute('aria-hidden', 'true')
    typeEl.append(type)
    el.append(nameEl, typeEl)
    // A transposed grid's headers stand for rows, and there is nothing to sort or filter a row by: the buttons are in
    // its name cells.
    const sort = this.o.onSort && !this.rotated ? this.sortButton(el) : undefined
    const funnel = this.o.onFilter && !this.rotated ? this.funnelButton(el) : undefined
    if (funnel) el.classList.add('fb')
    parent.append(el)
    const header: HeaderSlot = { el, text, type, column: -1, sel: false, mark: 0, shown: false, left: Number.NaN, width: -1, label: '', highlight: 0, size: '', cue: 0, ...sort ? { sort } : {}, ...funnel ? { funnel } : {} }
    this.slots.set(el, { header })
    return header
  }

  /** Lazily mounts or tears down the DOM-pooled pinned-left header and sticky in-row pinned cells. Zero DOM overhead when pinnedCount === 0. */
  private syncPinnedPools(pinnedCount: number): boolean {
    if (pinnedCount <= 0) {
      if (!this.pinnedHeadEl && this.pinnedCellsPerRow === 0 && !this.root.classList.contains('has-pin')) return false
      this.pinnedHeadEl?.remove()
      this.pinnedHeadEl = undefined
      this.pinnedHeaderSlots = []
      this.pinnedCellsPerRow = 0
      for (const slot of this.rowSlots) {
        slot.pinnedEl?.remove()
        slot.pinnedEl = undefined
        slot.pinnedCells = undefined
      }
      this.root.classList.remove('has-pin')
      this.root.style.removeProperty('--rg-pinw')
      return true
    }
    let changed = false
    const doc = this.scroller.ownerDocument
    if (!this.root.classList.contains('has-pin')) this.root.classList.add('has-pin')
    if (!this.pinnedHeadEl) {
      const headPin = doc.createElement('div')
      headPin.className = 'rg-head-pin'
      headPin.setAttribute('role', 'presentation')
      this.corner.after(headPin)
      this.pinnedHeadEl = headPin
      changed = true
    }
    if (this.pinnedHeaderSlots.length !== pinnedCount) {
      while (this.pinnedHeaderSlots.length < pinnedCount) this.pinnedHeaderSlots.push(this.createHeaderSlot(this.pinnedHeadEl, true))
      while (this.pinnedHeaderSlots.length > pinnedCount) this.pinnedHeaderSlots.pop()!.el.remove()
      for (const header of this.pinnedHeaderSlots) header.column = -1
      changed = true
    }
    if (this.pinnedCellsPerRow !== pinnedCount || this.rowSlots.some(slot => !slot.pinnedEl)) {
      for (const slot of this.rowSlots) {
        if (!slot.pinnedEl) {
          const pel = doc.createElement('div')
          pel.className = pinRowClasses[slot.odd ? 1 : 0][slot.tone][slot.highlight]
          pel.setAttribute('role', 'presentation')
          slot.header.after(pel)
          this.slots.set(pel, { row: slot })
          slot.pinnedEl = pel
          slot.pinnedCells = []
          slot.row = -1
        }
        const cells = slot.pinnedCells!
        while (cells.length < pinnedCount) cells.push(this.createCell(slot.pinnedEl, slot))
        while (cells.length > pinnedCount) cells.pop()!.el.remove()
        for (const cell of cells) cell.column = -1
      }
      this.pinnedCellsPerRow = pinnedCount
      changed = true
    }
    return changed
  }

  /** Grows the pools to cover the frame; shrinks them only when more than 25 % too large. */
  private pools(rowSlots: number, cellsPerRow: number): boolean {
    let changed = false
    if (cellsPerRow > this.cellsPerRow || cellsPerRow < this.cellsPerRow * (1 - g.poolSlack)) {
      for (const slot of this.rowSlots) {
        while (slot.cells.length < cellsPerRow) slot.cells.push(this.createCell(slot.el, slot))
        while (slot.cells.length > cellsPerRow) slot.cells.pop()!.el.remove()
        for (const cell of slot.cells) cell.column = -1
      }
      this.cellsPerRow = cellsPerRow
      changed = true
    }
    if (rowSlots > this.rowSlots.length || rowSlots < this.rowSlots.length * (1 - g.poolSlack)) {
      while (this.rowSlots.length < rowSlots) this.rowSlots.push(this.createRow())
      while (this.rowSlots.length > rowSlots) { const slot = this.rowSlots.pop()!; slot.el.remove(); slot.mark?.el.remove(); slot.pinnedEl?.remove() }
      for (const slot of this.rowSlots) slot.row = -1
      // The ring starts again in slot order.
      this.ring = undefined
      this.rowsEl.prepend(this.pinSlot.el)
      this.pinFirst = true
      this.rowsEl.append(...this.rowSlots.map(slot => slot.el))
      changed = true
    }
    const headers = cellsPerRow
    if (headers > this.headerSlots.length || headers < this.headerSlots.length * (1 - g.poolSlack)) {
      while (this.headerSlots.length < headers) this.headerSlots.push(this.createHeaderSlot(this.head, false))
      while (this.headerSlots.length > headers) this.headerSlots.pop()!.el.remove()
      for (const header of this.headerSlots) header.column = -1
      changed = true
    }
    return changed
  }

  /** The first frame after rows arrive sizes columns the user has not sized, or one shared width when transposed. True when
   *  the widths changed before this frame is laid out (a source that measures at once). */
  private measureColumns(rows: number, revision: number | undefined): boolean {
    const state = this.o.state, kept = this.rotated ? state.transposed! : state
    if (kept.sized && this.o.growColumns && !this.rotated) { this.growWidths(rows); return false }
    if (kept.sized || this.unmeasured === kept || this.measuring || this.measureRetry !== undefined || rows <= 0 || this.columns === 0) return false
    const count = Math.min(g.measureInitialRows, rows), end = this.rotated ? this.columns : this.measuredEnd()
    const now = this.handle.measureNow?.(0, count, 0, end)
    if (now) {
      this.applyMeasured(kept, now.rows, now.widths, this.rowHeaderFor(rows, this.viewportWidth))
      // A growing list's next frame measures the rows past these.
      if (this.o.growColumns) this.schedule()
      return true
    }
    const abort = new AbortController()
    this.measuring = abort
    const current = () => {
      if (this.measuring !== abort) return false
      this.measuring = undefined
      if (abort.signal.aborted || this.disposed || kept.sized) return false
      // A BigQuery residence change can cancel a queued measurement or overtake its answer. Either way,
      // the new revision still needs sizing even if its frame already ran while this request was pending.
      if (this.handle.getSnapshot().revision === revision) return true
      this.measureShort = 0
      this.schedule()
      return false
    }
    this.handle.measure(0, count, 0, end, abort.signal).then(({ rows: measured, widths }) => {
      if (!current()) return
      if (measured <= 0 && this.measureShort++ < g.measureRetries) { this.measureShortly(); return }
      this.applyMeasured(kept, measured, widths, this.rowHeader)
      this.schedule()
    }, error => {
      if (!current()) return
      // A full results port has room again shortly.
      if (portBusy(error)) { this.measureShortly(); return }
      // The type hints stay until another result swaps in (a live view that had stopped starts again), whose rows size the
      // columns; a released or lost result is shown as such by its shell.
      this.unmeasured = kept
      if ((error as Error)?.name !== 'AbortError') this.schedule()
    })
    return false
  }

  /** Gives the columns the widths their first `measured` rows ask for. */
  private applyMeasured(kept: { sized: boolean }, measured: number, widths: Uint16Array, rowHeader: number): void {
    const state = this.o.state
    if (this.uniform) {
      let chars = 0
      for (let index = 0; index < widths.length; index++) chars = Math.max(chars, widths[index])
      this.uniform.setShared(this.sharedWidth(chars))
    } else {
      const { viewportWidth } = this.pinMetrics()
      // What the columns before this one leave in view.
      let room = viewportWidth - rowHeader
      for (let column = 0; column < this.columns; room -= state.widths![column]!, column++) {
        if (state.userSized?.has(column)) continue
        const extra = this.decorationExtraChars(column, measured)
        const chars = Math.max(widths[column] ?? 0, displayColumns(this.o.widest?.[column] ?? ''))
        const nextWidth = this.automaticWidth(column, withPrevious(chars + extra, widths[this.previousOf(column)] ?? 0), viewportWidth > 0 ? room : undefined)
        if (this.mappedAxis) this.mappedAxis.setDescriptorWidth(column, nextWidth)
        else this.layout.setWidth(column, nextWidth)
      }
      state.measured = state.widths!.map((width, column) => state.userSized?.has(column) ? Number.NaN : width)
    }
    kept.sized = true
    delete state.fillBase
  }

  /** The state whose first measure the shown result refused: it is not asked again. */
  private unmeasured: object | undefined

  /** `growColumns`: measures the rows not measured yet, at most a first measure's worth (of a long list, those in view on), and
   *  widens the columns the user has not sized whose values need it. */
  private growWidths(rows: number): void {
    if (rows <= this.grownTo || this.measuring || this.measureRetry !== undefined || this.columns === 0) return
    const last = Math.max(0, rows - g.measureInitialRows)
    const from = this.grownTo > 0 ? Math.max(this.grownTo, last) : Math.min(this.viewport?.firstRow ?? 0, last)
    const abort = new AbortController()
    this.measuring = abort
    const current = () => {
      if (this.measuring !== abort) return false
      this.measuring = undefined
      return !abort.signal.aborted && !this.disposed
    }
    this.handle.measure(from, Math.min(g.measureInitialRows, rows - from), 0, this.columns, abort.signal).then(({ rows: measured, widths }) => {
      if (!current()) return
      this.grownTo = rows
      const state = this.o.state
      const { viewportWidth, rowHeader } = this.pinMetrics()
      let grew = false, room = viewportWidth - rowHeader
      for (let column = 0; column < this.columns; room -= state.widths![column]!, column++) {
        const display = this.displayCol(column)
        if (display < 0 || state.userSized?.has(column)) continue
        const width = this.automaticWidth(column, (widths[column] ?? 0) + this.decorationExtraChars(column, from + measured, from), viewportWidth > 0 ? room : undefined)
        const fills = column === this.o.fillColumn
        if (width <= ((fills ? state.fillBase : undefined) ?? this.layout.width(display))) continue
        if (fills) state.fillBase = width
        this.layout.setWidth(display, Math.max(width, this.layout.width(display)))
        grew = true
      }
      // The next frame lays the columns out again, and measures the rows that came meanwhile.
      if (grew || this.rows() > rows) this.schedule()
    }, error => {
      if (!current()) return
      if (portBusy(error)) { this.measureShortly(); return }
      // A lost or released result is shown as such by its shell; the widths stay.
      this.grownTo = rows
    })
  }

  /** `fillColumn`: gives the column the room the others leave in this frame's viewport. True when its width changed. */
  private fillWidth(rowHeader: number, viewportWidth: number): boolean {
    const column = this.o.fillColumn, state = this.o.state
    if (column === undefined || this.rotated || !state.sized || state.userSized?.has(column)) return false
    const display = this.displayCol(column)
    if (display < 0) return false
    const width = this.layout.width(display)
    state.fillBase ??= width
    const free = Math.floor(viewportWidth - rowHeader - (this.layout.total - width))
    return this.layout.setWidth(display, Math.max(state.fillBase, free)) !== width
  }

  /** First measures that read no rows so far (bounded by g.measureRetries). */
  private measureShort = 0
  /** Measures again shortly: the results port was full, or a windowed result's rows were not read yet (the measure
   *  answered none), and sizing from headers alone would stay for good. */
  private measureShortly(): void {
    this.measureRetry = this.later(() => { this.measureRetry = undefined; this.schedule() })
  }

  /** A one-row comparison's previous-value column of a pair that has changes, else -1. */
  private previousOf(column: number): number {
    return this.diff && this.diff.old >= 0 && this.o.diffChanged?.[column] ? this.diff.old + column : -1
  }
  /** Where the first measure's columns end: past the previous values of the pairs that have changes, so both runs of a
   *  changed cell are measured. */
  private measuredEnd(): number {
    let end = this.columns
    for (let column = 0; column < this.columns; column++) { const old = this.previousOf(column); if (old >= 0) end = Math.max(end, old + 1) }
    return end
  }

  /** The shared width for values of `chars` characters: a header's ("Row 4,095") at least, and no wider than 240 px, since
   *  a drawn column holds a value of every column and the widest would size them all. */
  private sharedWidth(chars: number): number { return Math.min(g.transposedMaxWidth, initialWidth(this.headerWidth('Row ' + formatCount(wire.transpose.maxRows)), chars, this.charWidth)) }
  /** A transposed column's header: "Row N", or with a header column that column's value for the row, as a pivot names a
   *  column group (NULL, (blank), cut at 128 characters), once the tile that holds it has been read. `tile` is the frame's
   *  lookup; without it the cache is asked. */
  private headerLabel(row: number, tile: ((row: number, column: number) => RowWindow | null) | undefined): string {
    const fallback = 'Row ' + formatCount(row + 1), at = this.headerColumn
    if (at === undefined || at < 0 || at >= this.columns) return fallback
    const window = tile ? tile(row, at) : this.data.peek(tileKey(Math.floor(row / this.tiles.rows), Math.floor(at / this.tiles.columns)))
    if (!window || row - window.first >= window.count) return fallback
    const index = (row - window.first) * (window.colEnd - window.colStart) + at - window.colStart
    if (window.flags[index] & (FLAG_NULL | FLAG_ERROR)) return 'NULL'
    const text = displayText(window.text[index])
    return text === '' ? '(blank)' : text.length > g.headerValueChars ? text.slice(0, g.headerValueChars) : text
  }

  /** What a menu opened on `element` is for, in the result's rows and columns whatever the orientation (anchor.ts): a
   *  cell's row and column, a header's column, a row number's row (transposed: a header's row, a name cell's column);
   *  undefined on the corner and on a slot that shows nothing. A pending frame is painted first: until it runs, a slot
   *  marked to be written again (an update sets a shown header's column to -1) would read as showing nothing. */
  private targetOf(element: Element): GridTarget | undefined {
    this.flushFrame()
    for (let at: Element | null = element; at && at !== this.root; at = at.parentElement) {
      const slot = this.slots.get(at)
      if (!slot) continue
      if (slot.header) {
        if (slot.header.column < 0) return undefined
        if (this.rotated) return { row: slot.header.column }
        const descCol = this.descriptorCol(slot.header.column)
        return descCol >= 0 ? { column: descCol } : undefined
      }
      const row = slot.row && slot.row.row >= 0 ? slot.row.row : undefined
      // A comparison's row says whether it has a possible match, for Go to Possible Match in its menu.
      const partner = row !== undefined && this.diff && partnerKind(this.diffTone(row)) ? { partner: true } : {}
      if (slot.cell) {
        if (row === undefined || slot.cell.column < 0) return undefined
        if (this.rotated) return { row: slot.cell.column, column: row }
        const descCol = this.descriptorCol(slot.cell.column)
        return descCol >= 0 ? { row, column: descCol, ...partner } : undefined
      }
      return row === undefined ? undefined : this.rotated ? { column: row } : { row, ...partner }
    }
    return undefined
  }

  private render(): void {
    // A horizontal scroll bar that appears as columns widen shrinks the client box without resizing the scroller, and
    // ResizeObserver does not report it: a stale height hid the last row under the bar and undid scrolling to it. Read
    // in the frame's read phase, with the offsets below.
    this.viewportWidth = this.scroller.clientWidth
    this.outerWidth = this.scroller.offsetWidth
    this.viewportHeight = this.scroller.clientHeight
    const width = this.viewportWidth, height = this.viewportHeight
    // A scroller can also lose its size without the host changing views.
    if (width <= 0 || height <= 0) { this.suspendReads(); return }
    this.keepPickedInView(height)
    // The overview strip sits between the header and the horizontal scroll bar, left of the vertical one (read here, with
    // the other offsets; written after the paint).
    const bars = this.overview ? { right: Math.max(0, this.outerWidth - width), bottom: Math.max(0, this.scroller.offsetHeight - height) } : undefined
    const state = this.o.state, snapshot = this.handle.getSnapshot()
    // A result loading into memory keeps drawing the rows it showed (loading past those read): reads stop at those available.
    const rows = drawnRowCount(snapshot), available = snapshot.rowsAvailable
    // What is drawn: the rows and columns themselves, or turned. A transposed grid's columns grow as rows arrive.
    const drawnRows = this.drawnRows(rows), drawnColumns = this.drawnColumns(rows)
    if (this.uniform && this.uniform.count !== drawnColumns) this.uniform.setCount(drawnColumns)
    // Reads first: the scroller's offsets and (when outer-scrolled) the outer & scroller rects before any DOM writes.
    const scrollTop = this.scroller.scrollTop, scrollLeft = this.scroller.scrollLeft
    let outerBox: { readonly top: number; readonly bottom: number; readonly height: number } | undefined
    let scrollerRect: { readonly top: number; readonly bottom: number; readonly height: number } | undefined
    let outerScrollTop = 0
    let outerMaxScroll = 0
    if (this.o.outerScroll && !this.rotated) {
      if (!this.outerScroller || !this.outerScroller.isConnected) this.bindOuterScroller()
      outerBox = this.outerClientBox()
      if (outerBox && outerBox.height > 0) {
        const rect = this.scroller.getBoundingClientRect()
        scrollerRect = { top: rect.top, bottom: rect.bottom, height: rect.height }
        if (this.drag?.dragging && this.outerScroller) {
          outerScrollTop = this.outerScroller.scrollTop
          outerMaxScroll = Math.max(0, this.outerScroller.scrollHeight - this.outerScroller.clientHeight)
        }
      }
    }
    const previous = this.model
    // A scroller that lost its offsets shows the saved ones again, as a grid built afresh does.
    const wasScrolled = this.scrolled
    const restore = !previous || offsetsDropped({ scrolled: wasScrolled, scrollTop, scrollLeft, lastTop: this.lastTop, lastLeft: this.lastLeft })
    const userScrolledUp = wasScrolled && !!previous && scrollTop < this.lastTop - 0.5
    this.scrolled = false
    this.moved = false
    const sizedNow = this.measureColumns(rows, snapshot.revision)
    // Resize step updates column widths/nameWidth purely in JS memory before rowHeader & drag deltas are computed.
    this.resizeStep()
    // A name column sized in a wider pane still leaves a drawn column in view in this one; the saved width is kept.
    const rowHeader = this.rowHeaderFor(rows, width)
    let columnsMoved = this.fillWidth(rowHeader, width) || sizedNow
    if (this.pendingMatch) {
      const target = this.offsetsFor(this.pendingMatch.row, this.pendingMatch.column, rowHeader)
      this.pendingMatch = undefined
      this.pendingTop = target.virtualTop
      this.pendingLeft = target.scrollLeft
    }
    // Apply drag auto-scroll before scroll mapping so drag scrolling takes effect on THIS frame (zero 1-frame lag, zero mid-frame reflow).
    const dragScroll = this.dragScrollDelta(rowHeader, width, height, outerBox, scrollerRect)
    const model = scrollModel(drawnRows, height, this.cap)
    // A view near the end that got taller had to move up. It goes back once it is shorter again (an output mounted again is
    // taller until its Messages section opens), unless it was scrolled, its rows changed or another row was chosen meanwhile.
    const offsets = this.offsets, activeRow = this.selection()?.active.row
    const taller = !!previous && height > previous.viewportHeight
    const clampedBy = taller && scrollTop < this.lastTop && Math.abs(scrollTop - Math.max(0, previous.spacerHeight - height)) < 2
    // The browser may also bring the focused cell back into view as the grid gets shorter: part of the same way back.
    const broughtBack = !!previous && height < previous.viewportHeight && !!offsets.pushed && scrollTop > this.lastTop && scrollTop <= toNative(model, offsets.pushed.from) + 1
    const userScrolled = wasScrolled && Math.abs(scrollTop - this.lastTop) > 1 && !clampedBy && !broughtBack
    if (this.pendingTop !== undefined || dragScroll.dy !== 0 || userScrolled || previous && drawnRows !== previous.rows || offsets.pushed && offsets.pushed.activeRow !== activeRow) offsets.pushed = undefined
    if (!offsets.pushed && (taller || !previous) && this.pendingTop === undefined && !userScrolled) offsets.pushed = { from: offsets.virtualTop, activeRow }
    let virtualTop: number
    if (this.pendingTop !== undefined) virtualTop = this.pendingTop
    // Follow tail: a log opens at its newest rows, and a view at the end as rows arrive stays at the end, unless the user scrolled up.
    else if (this.o.followTail && this.atEnd && !userScrolledUp && (!previous || rows !== previous.rows)) virtualTop = Number.MAX_SAFE_INTEGER
    else if (offsets.pushed && (restore || height !== previous.viewportHeight)) virtualTop = offsets.pushed.from
    else if (restore) virtualTop = offsets.virtualTop
    else virtualTop = onNativeScroll(previous, scrollTop, this.offsets.virtualTop, this.written)
    if (dragScroll.dy !== 0) virtualTop = Math.max(0, virtualTop + dragScroll.dy)
    const mapped = remap(model, virtualTop)
    virtualTop = mapped.virtualTop
    if (offsets.pushed && offsets.pushed.from <= virtualTop) offsets.pushed = undefined
    const scrollMoved = wasScrolled || virtualTop !== this.offsets.virtualTop
    this.pendingTop = undefined

    // Then writes: sizes, scroll offsets, the row container.
    if (rowHeader !== this.rowHeader) {
      this.rowHeader = rowHeader
      this.root.style.setProperty('--rg-rhw', rowHeader + 'px')
      this.layout.setMaxTotal(this.cap - rowHeader)
      columnsMoved = true
    }
    const total = rowHeader + this.layout.total
    if (total !== this.width) {
      this.width = total
      this.spacer.style.width = total + 'px'
      this.head.style.width = total + 'px'
      columnsMoved = true
    }
    // Against the width beside a vertical scroll bar when there is one (a card past its rows): a grid sized to its rows
    // has none, and measuring it with one it only shows while short of room would flip back and forth.
    const wide = total > Math.min(this.viewportWidth, this.outerWidth)
    const widths = this.rotated ? this.o.state.transposed! : this.o.state
    const sized = !!widths.sized || this.unmeasured === widths || rows <= 0
    if ((wide !== this.wide || sized !== this.wideSized) && this.outerWidth > 0) { this.wide = wide; this.wideSized = sized; this.o.onWide?.(wide, sized) }
    if (model.spacerHeight !== this.spacerHeight) { this.spacerHeight = model.spacerHeight; this.spacer.style.height = model.spacerHeight + 'px' }
    if ((model.mode === 'virtual') !== this.wheelAttached) {
      this.wheelAttached = model.mode === 'virtual'
      if (this.wheelAttached) this.scroller.addEventListener('wheel', this.onWheel, { passive: false })
      else this.scroller.removeEventListener('wheel', this.onWheel)
    }
    let top = scrollTop
    if (Math.abs(mapped.scrollTop - scrollTop) >= 1 || (restore && mapped.scrollTop !== scrollTop)) {
      this.scroller.scrollTop = mapped.scrollTop
      top = mapped.scrollTop
    }
    this.written = model.mode === 'virtual' ? top : undefined
    const maxLeft = Math.max(0, total - width)
    const rawLeft = this.pendingLeft ?? (restore ? this.offsets.scrollLeft : scrollLeft)
    const left = Math.min(maxLeft, Math.max(0, rawLeft + dragScroll.dx))
    this.pendingLeft = undefined
    if (Math.abs(left - scrollLeft) >= 1) this.scroller.scrollLeft = left
    if (dragScroll.outerDy !== 0 && this.outerScroller) {
      const nextOuterTop = Math.min(outerMaxScroll, Math.max(0, outerScrollTop + dragScroll.outerDy))
      if (nextOuterTop !== outerScrollTop) {
        this.outerScroller.scrollTop = nextOuterTop
        if (scrollerRect) {
          const shift = nextOuterTop - outerScrollTop
          if (this.o.stickyToolbar && this.drag) this.drag.y += shift
          scrollerRect = { top: scrollerRect.top - shift, bottom: scrollerRect.bottom - shift, height: scrollerRect.height }
        }
      }
    }
    // The grid still owns horizontal scrolling. Move its one header inside that scroller as the page scrolls.
    if (this.o.stickyToolbar && this.o.outerScroll && !this.rotated) {
      const offset = outerBox && scrollerRect ? Math.max(0, Math.min(outerBox.top - scrollerRect.top, model.spacerHeight - g.headerHeight)) : 0
      if (offset !== this.headerOffset) {
        this.headerOffset = offset
        this.head.style.top = offset + 'px'
      }
    }
    this.lastTop = top
    this.lastLeft = left
    this.model = model
    offsets.virtualTop = virtualTop
    offsets.topRow = topRowOf(virtualTop)
    offsets.scrollLeft = left
    const baseRow = model.mode === 'virtual' ? rebaseRow(offsets.topRow) : 0
    const rebased = baseRow !== this.baseRow
    this.baseRow = baseRow
    const containerY = rowsContainerY(model, top, virtualTop, baseRow)
    if (containerY !== this.containerY) {
      this.containerY = containerY
      const translate = `translateY(${containerY}px)`
      this.rowsEl.style.transform = this.marksRows.style.transform = translate
    }
    // Effective pinned columns for this frame (clamped to <= 8 and <= 60% viewport width; 0 when transposed or unmodified).
    const nextPinnedCount = this.rotated || this.columnView.pinnedCount === 0 ? 0 : effectivePinnedCount(this.columnView, this.layout, width, rowHeader)
    const nextPinnedWidth = nextPinnedCount > 0 ? this.layout.xOf(nextPinnedCount) : 0
    if (nextPinnedCount !== this.pinnedCount || nextPinnedWidth !== this.pinnedWidth) {
      this.pinnedCount = nextPinnedCount
      this.pinnedWidth = nextPinnedWidth
      if (nextPinnedCount > 0) this.root.style.setProperty('--rg-pinw', nextPinnedWidth + 'px')
      columnsMoved = true
    }
    const pinnedSpan = nextPinnedCount > 0 ? { count: nextPinnedCount, width: nextPinnedWidth } : undefined
    // SSMS's current cell: once rows arrive, the first cell is selected until another is chosen, so Copy, Shift+click
    // and the keys start from it and screen readers hear it. It is not announced as a selection change.
    if (drawnRows > 0 && drawnColumns > 0 && !this.o.pickedRows && !state.cleared && !this.sourceSelection()) {
      const initial = firstCell(this.o.entry)
      if (!this.rotated && !this.columnView.isDefault) {
        state.drawnSelection = initial
        state.selection = mapSelectionToDescriptor(initial, this.columnView)
      } else {
        state.selection = initial
      }
      this.o.onFirstCell?.()
    }
    if (this.rotated) this.keepActiveDrawn()

    this.dragSelect()
    // A selection or first-cell listener can hide the grid before this frame issues its reads.
    if (!this.visible || this.disposed) return
    if (dragScroll.dy !== 0 || dragScroll.dx !== 0 || dragScroll.outerDy !== 0) this.schedule()
    let viewport = { top: virtualTop, left, width, height }
    let bodyRows = Math.ceil(Math.max(0, height - g.headerHeight) / g.rowHeight)
    let overscan: { rows: number; columns: number } = { rows: g.overscanRows, columns: g.overscanColumns }
    if (this.o.outerScroll && !this.rotated) {
      const outer = outerBox
      // Small natural-height lists (<= 20 rows) paint all rows directly even while offscreen; larger lists slice to the outer client box.
      const anchorRows = Math.min(drawnRows, 12)
      if (outer) {
        if (outer.height > 0 && scrollerRect) {
          this.outerViewportHeight = outer.height
          const bodyHeight = Math.max(0, height - g.headerHeight)
          const bodyTop = scrollerRect.top + g.headerHeight
          const visTop = Math.max(0, outer.top - bodyTop, this.headerOffset)
          const visBottom = Math.min(bodyHeight, outer.bottom - bodyTop)
          if (scrollerRect.height > 0 && visBottom > visTop) {
            viewport = { top: visTop, left, width, height: g.headerHeight + (visBottom - visTop) }
            bodyRows = Math.ceil((visBottom - visTop) / g.rowHeight)
          } else if (drawnRows > 20) {
            // Large list outside the outer scroll viewport: keep a small top anchor in the DOM for scroll-into-view and AT.
            viewport = { top: 0, left, width, height: g.headerHeight + anchorRows * g.rowHeight }
            bodyRows = Math.max(1, anchorRows)
            overscan = { rows: 0, columns: g.overscanColumns }
          }
        } else if (drawnRows > 20) {
          // Collapsed/hidden outer container: keep only the small top anchor so pools stay bounded.
          viewport = { top: 0, left, width, height: g.headerHeight + anchorRows * g.rowHeight }
          bodyRows = Math.max(1, anchorRows)
          overscan = { rows: 0, columns: g.overscanColumns }
        }
      } else if (drawnRows > 20) {
        // No scrolling ancestor found: cap pool height to the window viewport so large natural-height tables never over-allocate.
        const fallbackHeight = Math.min(height, Math.max(g.headerHeight + g.rowHeight * 20, windowOf(this.root).innerHeight || 600))
        viewport = { top: virtualTop, left, width, height: fallbackHeight }
        bodyRows = Math.ceil(Math.max(0, fallbackHeight - g.headerHeight) / g.rowHeight)
      }
    }
    let range = visibleRange(viewport, drawnRows, this.layout, rowHeader, overscan, pinnedSpan)
    // A very large view of narrow columns (a 4K screen) keeps less in reserve: every pooled cell costs style, layout and
    // paint when a jump rewrites them all.
    const scrollableCount = Math.max(0, range.lastColumn - range.firstColumn + 1)
    if ((bodyRows + 1 + 2 * overscan.rows) * (scrollableCount + nextPinnedCount) > g.poolCells) {
      overscan = { rows: g.reducedOverscanRows, columns: g.reducedOverscanColumns }
      range = visibleRange(viewport, drawnRows, this.layout, rowHeader, overscan, pinnedSpan)
    }
    // A transposed result with no rows has no column to draw, and still names its columns down the frozen one.
    if (this.rotated && drawnColumns === 0) range = { ...visibleRange(viewport, drawnRows, oneColumn, rowHeader, overscan), firstColumn: 0, lastColumn: -1 }
    this.lastRange = range
    // An empty result still shows its column headers.
    const headerRange = drawnRows > 0 ? range : visibleRange({ top: 0, left, width, height }, 1, this.layout, rowHeader, overscan, pinnedSpan)
    if (snapshot.state !== 'lost' && snapshot.state !== 'released') {
      // The reads are asked for in the result's rows and columns. Transposed, the rows run across, so a scroll too fast to
      // read is one across them.
      const view = this.sourceRange(range)
      const moved = this.rotated ? range.firstColumn - this.lastFirstColumn : offsets.topRow - this.lastTopRow
      const tileCols = this.visibleTileColumns(range, nextPinnedCount)
      const again = this.data.ensure(view, available, moved, Math.max(1, this.rotated ? range.lastColumn - range.firstColumn + 1 : bodyRows), state.selection?.active, tileCols)
      if (again) this.schedule()
      if (!this.rotated || view.lastRow >= view.firstRow) this.sizes?.ensure(view.firstRow, view.lastRow)
    }
    this.lastTopRow = offsets.topRow
    this.lastFirstColumn = range.firstColumn
    const tileError = this.data.error, expired = tileError !== undefined && this.data.expired ? true : undefined
    if (tileError !== this.status.tileError || expired !== this.status.expired) this.setStatus({ ...this.status, tileError, expired })
    const visibleColumns = Math.max(0, headerRange.lastColumn - headerRange.firstColumn + 1)
    // A transiently oversized viewport during a window move cannot show more rows than exist.
    const slots = Math.min(drawnRows, bodyRows + 1 + 2 * overscan.rows)
    if (this.pools(slots, Math.max(1, visibleColumns))) columnsMoved = true
    if (this.syncPinnedPools(nextPinnedCount)) columnsMoved = true
    this.unread = false
    this.paint(range, headerRange, drawnRows, drawnColumns, rebased, columnsMoved, scrollMoved)
    if (!widths.columnsShown) this.holdColumns(widths, rows, snapshot.state)
    this.markWaiting(range)
    if (this.rotated) this.paintBands(headerRange, Math.max(0, Math.min(height - g.headerHeight, drawnRows * g.rowHeight - virtualTop)))
    this.aria(snapshot.state, rows)
    this.report(model, this.o.outerScroll && !this.rotated ? viewport.top : virtualTop, drawnRows, this.o.outerScroll && !this.rotated ? viewport.height : height)
    if (this.diff) this.settleDiff()
    if (bars) this.overview!.place(this.overviewShown && rows > 0, g.headerHeight, bars.right, bars.bottom)
  }

  /** Transposed: an active cell in a row past those drawn (the selection was made in the table, or a swap moved it) moves
   *  to the same column in the last row drawn, and the owner hears of it as of a swap's move. The blocks stay: they select
   *  what they did, and show again when a filter or the table brings their rows back. */
  private keepActiveDrawn(): void {
    const selection = this.sourceSelection(), last = wire.transpose.maxRows - 1
    if (!selection || selection.active.row <= last) return
    this.o.state.drawnSelection = undefined
    this.o.state.selection = { ...selection, active: { row: last, column: selection.active.column } }
    this.o.onSelection(this.o.state.selection)
  }

  /** Tells the shell what the frame showed, when that changed. */
  private report(model: ScrollModel, virtualTop: number, rows: number, height: number): void {
    this.atEnd = virtualTop >= model.maxVirtual - 0.5
    if (this.o.followTail) this.o.state.following = this.atEnd
    const firstRow = rows > 0 ? Math.min(topRowOf(virtualTop), rows - 1) : 0
    const lastRow = Math.max(0, Math.min(rows - 1, Math.ceil((virtualTop + Math.max(0, height - g.headerHeight)) / g.rowHeight) - 1))
    const last = this.viewport
    if (last && last.firstRow === firstRow && last.lastRow === lastRow && last.rows === rows && last.atEnd === this.atEnd) return
    this.viewport = { firstRow, lastRow, rows, atEnd: this.atEnd }
    this.o.onViewport?.(this.viewport)
  }

  /** `rows` and `columns`, the ranges, the selection and the active cell here are as drawn; `tile` and the marks take the
   *  result's own rows and columns (paintCell is where a cell's place becomes the result's). */
  private paint(range: VisibleRange, headerRange: VisibleRange, rows: number, columns: number, rebased: boolean, columnsMoved: boolean, scrollMoved: boolean): void {
    const selection = this.selection()
    const window: CellRange = { top: range.firstRow, bottom: range.lastRow, left: this.pinnedCount > 0 ? 0 : range.firstColumn, right: Math.max(range.lastColumn, this.pinnedCount - 1) }
    // A block is drawn whole or not at all: with one end at another row's place, the rows between are not the chosen ones either.
    const hideUnplaced = !this.rotated && this.unplaced.size > 0
    const held = (cell: { readonly row: number }) => !this.unplaced.has(Math.min(cell.row, rows - 1))
    const drawn = hideUnplaced && selection ? { ...selection, blocks: selection.blocks.filter(block => block.kind === 'columns' || block.kind === 'all' || held(block.anchor) && held(block.focus)) } : selection
    const ranges = drawn ? windowRanges(drawn, rows, columns, window) : []
    const active = selection && rows > 0 && columns > 0 ? { row: Math.min(selection.active.row, rows - 1), column: Math.min(selection.active.column, columns - 1) } : undefined
    const drawnActive = hideUnplaced && active && !held(active) ? undefined : active
    const tiles = new Map<number, RowWindow | null>()
    const shape = this.tiles
    const tile = (row: number, column: number): RowWindow | null => {
      const key = tileKey(Math.floor(row / shape.rows), Math.floor(column / shape.columns))
      let found = tiles.get(key)
      if (found === undefined) tiles.set(key, found = this.data.peek(key) ?? null)
      return found
    }
    const count = this.rowSlots.length
    const used = new Set<RowSlot>()
    let activeCell: CellSlot | undefined
    if (range.lastRow >= range.firstRow) this.orderRows(range.firstRow, scrollMoved)
    const ring = this.ring
    if (ring) {
      for (let row = range.firstRow; row <= range.lastRow; row++) {
        const slot = this.rowSlots[slotOf(ring, row, count)]
        used.add(slot)
        const cell = this.paintRow(slot, row, range, ranges, drawnActive, tile, rebased, columnsMoved)
        if (cell) activeCell = cell
      }
    }
    for (const slot of this.rowSlots) if (!used.has(slot)) this.hideRow(slot)
    // The active row always has a slot, so aria-activedescendant resolves even when it is scrolled out of view; it sits
    // before or after the rows shown, as its row does.
    if (drawnActive && (drawnActive.row < range.firstRow || drawnActive.row > range.lastRow)) {
      const first = drawnActive.row < range.firstRow
      if (first !== this.pinFirst) {
        this.pinFirst = first
        if (first) this.rowsEl.prepend(this.pinSlot.el)
        else this.rowsEl.append(this.pinSlot.el)
      }
      const cell = this.paintRow(this.pinSlot, drawnActive.row, { ...range, firstColumn: drawnActive.column, lastColumn: drawnActive.column - 1 }, ranges, drawnActive, tile, rebased, columnsMoved)
      if (cell) activeCell = cell
    } else this.hideRow(this.pinSlot)
    this.paintHeaders(headerRange, ranges, columnsMoved, tile)
    const activeEl = activeCell?.el
    if (activeEl !== this.activeEl) {
      if (this.activeEl) { this.activeEl.removeAttribute('id'); this.activeEl.removeAttribute('aria-label') }
      this.activeEl = activeEl
      if (activeEl && active) {
        activeEl.id = `rg-${this.gid}-r${active.row}c${active.column}`
        this.root.setAttribute('aria-activedescendant', activeEl.id)
      } else this.root.removeAttribute('aria-activedescendant')
      if (activeCell) activeCell.label = ''
    } else if (activeEl && active && activeEl.id !== `rg-${this.gid}-r${active.row}c${active.column}`) {
      activeEl.id = `rg-${this.gid}-r${active.row}c${active.column}`
      this.root.setAttribute('aria-activedescendant', activeEl.id)
    }
    if (activeCell) {
      // A NULL and a value that could not be read both show NULL, as does the text 'NULL': the label tells them apart.
      const bits = activeCell.bits
      // A cell whose rows are still being read says so: an empty name reads as "blank", and the value that follows is a
      // name change some screen readers do not read for the active cell.
      const toned = active && !this.rotated ? this.activeTone(active.row) : undefined
      // A comparison's changed cell names its column and its values: one row per entry "Price, changed from 5120.00 to
      // 4980.00", in two rows "Price, old value 5120.00" on the − half and "Price, new value 4980.00" on the + half.
      const changedName = bits & CHG && active ? this.changedName(activeCell, active.row, this.descriptorCol(active.column)) : undefined
      const diff = changedName ? '' : bits & CHG ? ', changed' : bits & SOFT ? ', differs only by collation' : ''
      const label = bits & LOAD ? (bits & ERR ? 'Not loaded, use Retry to read these rows again' : 'Loading') : (changedName ?? displayText(activeCell.value) + (bits & ERR ? ', could not be read' : bits & NULL ? ', null value' : ''))
        + (bits & TRUNC ? ', truncated' : '') + (bits & LINK ? ', link, press Enter to open' : '') + (bits & HIT ? ', search match' : '') + diff + (toned && !changedName ? ', ' + toned : '')
      if (label !== activeCell.label) { activeCell.label = label; activeCell.el.setAttribute('aria-label', label) }
    }
  }

  /** A comparison's changed cell's accessible name, or undefined when the cell is not one (or its previous value is not
   *  read yet). A NULL is named NULL, a value that could not be read says so, and a cut-off previous value is marked. */
  private changedName(cell: CellSlot, row: number, column: number): string | undefined {
    if (!this.diff) return undefined
    const name = columnTitle(this.descriptor.columns[column]?.name ?? '')
    const said = (value: string | null, bits: number) => bits & ERR ? 'a value that could not be read' : (value === null ? 'NULL' : displayText(value)) + (bits & TRUNC ? ' (truncated)' : '')
    const value = said(cell.bits & (NULL | ERR) ? null : cell.value, cell.bits & ERR)
    if (cell.old !== undefined) return `${name}, changed from ${said(cell.old, cell.oldBits)} to ${value}`
    const slot = this.pinSlot.shown && this.pinSlot.row === row ? this.pinSlot : this.rowSlots.find(item => item.shown && item.row === row)
    const tone = slot && slot.tone ? rowTones[slot.tone - 1] : undefined
    return tone === 'changedOld' ? `${name}, old value ${value}` : tone === 'changedNew' ? `${name}, new value ${value}` : undefined
  }

  /** The tone label of the active row (the toneLabel option), from the slot that painted it. */
  private activeTone(row: number): string | undefined {
    const slot = this.pinSlot.shown && this.pinSlot.row === row ? this.pinSlot : this.rowSlots.find(item => item.shown && item.row === row)
    if (!slot || slot.tone === 0) return undefined
    const tone = rowTones[slot.tone - 1]
    return diffLabels[tone] ?? this.o.toneLabel?.(tone as LiveTone)
  }

  /** Cells still being read get their bars once the grid has stayed in one place for the placeholder delay, by one class on
   *  the root: a bar in every cell scrolled past would lay out hundreds of boxes a frame, for reads that are quick. A frame that
   *  moves nothing (a load's progress) leaves the timer running. */
  private markWaiting({ firstRow, firstColumn }: VisibleRange): void {
    const stayed = firstRow === this.waitRow && firstColumn === this.waitColumn
    this.waitRow = firstRow
    this.waitColumn = firstColumn
    if (this.waitTimer !== undefined && !(this.unread && stayed)) { clearTimeout(this.waitTimer); this.waitTimer = undefined }
    if (!this.unread) { if (this.waiting) { this.waiting = false; this.root.classList.remove('rg-waiting') } return }
    if (this.waiting || this.waitTimer !== undefined) return
    this.waitTimer = setTimeout(() => {
      this.waitTimer = undefined
      if (this.disposed || !this.unread) return
      this.waiting = true
      this.root.classList.add('rg-waiting')
    }, motion.delay.ms)
  }

  /**
   * Keeps the slots of the rows shown in row order in the DOM, as browse-mode screen readers read them (ring.ts). A row
   * moved in the DOM is styled and laid out again, so while the rows scroll (including smooth sub-row trackpad motion)
   * only the ring moves; the DOM catches up once scrolling settles.
   */
  private orderRows(firstRow: number, scrollMoved: boolean): void {
    const count = this.rowSlots.length
    if (count === 0) return
    const moving = firstRow !== this.shownFirst || scrollMoved
    this.shownFirst = firstRow
    if (moving) this.scrollSettleAt = performance.now() + 80
    if (!this.ring) { this.ring = freshRing(firstRow); this.domStart = this.ring.start; return }
    this.ring = ringStep(this.ring, firstRow, count).ring
    if (this.ring.start === this.domStart) return
    const remaining = this.scrollSettleAt - performance.now()
    if (moving || remaining > 0) {
      if (this.orderTimer === undefined) {
        this.orderTimer = setTimeout(() => {
          this.orderTimer = undefined
          if (!this.disposed) this.schedule()
        }, Math.max(16, Math.ceil(remaining)))
      }
      return
    }
    const step = rotation(this.domStart, this.ring.start, count)
    const end = this.pinFirst ? null : this.pinSlot.el
    for (const index of step.toEnd) this.rowsEl.insertBefore(this.rowSlots[index].el, end)
    let before = this.rowSlots[this.domStart].el
    for (const index of step.toFront) { const el = this.rowSlots[index].el; this.rowsEl.insertBefore(el, before); before = el }
    this.domStart = this.ring.start
  }

  /** Paints one row's cells over the frame's columns (and the active cell when it is out of them); returns the active cell. */
  private paintRow(slot: RowSlot, row: number, range: VisibleRange, ranges: readonly CellRange[], active: { row: number; column: number } | undefined,
    tile: (row: number, column: number) => RowWindow | null, rebased: boolean, columnsMoved: boolean): CellSlot | undefined {
    if (slot.row !== row || rebased || !slot.shown) {
      if (slot.row !== row) {
        slot.row = row
        // A transposed row is a column: its header and its mark show the name where a row has its number.
        const name = this.rotated ? columnTitle(this.descriptor.columns[row].name) : String(row + 1)
        slot.number.nodeValue = name
        if (slot.mark) {
          slot.mark.text.nodeValue = name
          if (slot.mark.type) slot.mark.type.nodeValue = this.showTypes ? this.types[row] : ''
          if (this.rotated && this.hovered === slot.mark.el) { this.hovered.removeAttribute('title'); this.hovered = undefined }
        }
        slot.el.setAttribute('aria-rowindex', String(row + 2))
        slot.gutterKey = '\0'
        for (const cell of slot.cells) cell.column = -1
        if (slot.pinnedCells) for (const cell of slot.pinnedCells) cell.column = -1
        slot.pin.column = -1
      }
      const top = slot === this.pinSlot && this.model?.mode === 'virtual' && Math.abs(row - this.baseRow) > 50_000 ? -1000 : rowTop(row, this.baseRow)
      if (top !== slot.top) { slot.top = top; slot.el.style.top = top + 'px'; if (slot.mark) slot.mark.el.style.top = top + 'px' }
      if (!slot.shown) { slot.shown = true; slot.el.style.display = ''; if (slot.mark) slot.mark.el.style.display = '' }
    }
    // A row's tone text is parsed only when it differs from the one the slot last painted (scrolling repaints rows).
    const toneText = this.rotated ? '' : this.toneOf(row, tile)
    if (toneText !== slot.toneText) {
      const space = toneText.indexOf(' ')
      slot.toneText = toneText
      slot.toneOf = toneIndex.get(rowToneOf(toneText)) ?? 0
      slot.cellMarks = space < 0 ? undefined : cellMarksOf(toneText.slice(space + 1))
    }
    if (this.diff) this.paintGutter(slot, row, tile)
    // A transposed row is a column, which no highlight names: a highlighted row tints its drawn column (paintBands).
    const odd = row % 2 === 1, tone = slot.toneOf, highlight = this.rotated ? 0 : colorAt(this.highlights, row)
    if (odd !== slot.odd || tone !== slot.tone || highlight !== slot.highlight) {
      slot.odd = odd
      const rowClass = rowClasses[odd ? 1 : 0][tone][highlight]
      slot.el.className = rowClass
      if (slot.pinnedEl) slot.pinnedEl.className = pinRowClasses[odd ? 1 : 0][tone][highlight]
      if (highlight !== slot.highlight) {
        if (highlight) slot.header.setAttribute('aria-description', highlightLabel(highlight))
        else slot.header.removeAttribute('aria-description')
      }
    }
    if (slot.width !== this.width) { slot.width = this.width; slot.el.style.width = this.width + 'px' }
    let headerSel = false
    for (const item of ranges) if (row >= item.top && row <= item.bottom) { headerSel = true; break }
    if (headerSel !== slot.headerSel || tone !== slot.tone || highlight !== slot.highlight) { slot.headerSel = headerSel; if (slot.mark && !this.rotated) slot.mark.el.className = markClasses[headerSel ? 1 : 0][tone][highlight] }
    if (slot.mark) { if (this.rotated) this.paintName(slot.mark, slot.header, row, headerSel); else this.paintSize(slot.mark, row, slot.gutter) }
    slot.tone = tone
    slot.highlight = highlight
    let activeCell: CellSlot | undefined
    const perRow = slot.cells.length
    // One row per entry, a changed entry's changed cells draw their previous value before the new one (old → new).
    const old = this.diff && this.diff.old >= 0 && rowTones[tone - 1] === 'changed' ? this.diff.old : -1
    // Paint pinned left cells (pooled in slot.pinnedCells) when pinnedCount > 0.
    if (slot.pinnedCells && this.pinnedCount > 0) {
      for (let column = 0; column < this.pinnedCount; column++) {
        const cell = slot.pinnedCells[column]
        this.paintCell(cell, row, column, ranges, active, tile, columnsMoved, slot.cellMarks, old, true)
        if (cell.bits & ACT) activeCell = cell
      }
    }
    for (let column = range.firstColumn; column <= range.lastColumn; column++) {
      const cell = slot.cells[column % perRow]
      this.paintCell(cell, row, column, ranges, active, tile, columnsMoved, slot.cellMarks, old, false)
      if (cell.bits & ACT) activeCell = cell
    }
    for (const cell of slot.cells) if (cell.column < range.firstColumn || cell.column > range.lastColumn) this.hideCell(cell)
    if (active && active.row === row && !activeCell) {
      this.paintCell(slot.pin, row, active.column, ranges, active, tile, columnsMoved, slot.cellMarks, old, false)
      activeCell = slot.pin
    } else this.hideCell(slot.pin)
    return activeCell
  }

  /**
   * The row-size bar behind a row number (or whatever element stands for the row): its share of the largest row (--rg-rs), marked large over half of it
   * (data-large, which CSS draws in the warning colour), the number in italics when its size is an estimate, and the exact bytes in its tooltip. Written
   * only when what it shows changes; a row whose size is not read yet shows none.
   */
  private paintSize(mark: SizeMark, row: number, gutter = ''): void {
    const size = this.sizes?.get(row)
    const share = size ? Math.round(size.share * 1000) / 1000 : 0
    const key = (size ? `${row}|${share}|${size.large ? 1 : 0}|${size.estimated ? 1 : 0}|${size.bytes}` : '') + (gutter ? '|' + gutter : '')
    if (key === mark.size) return
    mark.size = key
    // The tooltip is the bar's from here on (or gone with it): a hover that wrote one on this element no longer owns it.
    if (this.hovered === mark.el) this.hovered = undefined
    const style = mark.el.style
    if (!size) {
      style.removeProperty('--rg-rs')
      delete mark.el.dataset.large
      style.fontStyle = ''
      if (gutter) mark.el.title = gutter
      else mark.el.removeAttribute('title')
      return
    }
    style.setProperty('--rg-rs', String(share))
    if (size.large) mark.el.dataset.large = ''
    else delete mark.el.dataset.large
    style.fontStyle = size.estimated ? 'italic' : ''
    const bytes = `Row ${formatCount(row + 1)}: ${size.estimated ? 'about ' : ''}${formatCount(size.bytes)} ${plural(size.bytes, 'byte')} (the sum of DATALENGTH over its columns)`
    mark.el.title = gutter ? gutter + '\n' + bytes : bytes
  }

  /** A transposed row's name cell: its column's sort button (with aria-sort on `header`, the row's own header) and funnel,
   *  and its look: selected, unnamed, whether it has a funnel, and a column-name search's mark (matched, active, left out). */
  private paintName(mark: NonNullable<RowSlot['mark']>, header: HTMLElement, column: number, selected: boolean): void {
    if (mark.sort) this.paintSort(header, mark.sort, column)
    if (mark.funnel) this.paintFunnel(mark.funnel, column)
    const columns = this.searchMarks?.columns, state = columns && column < columns.length ? columns[column] : 2
    const search = state === 2 ? 0 : state === 0 ? 3 : this.searchMarks!.currentColumn === column ? 2 : 1
    const look = 'rg-rn' + (selected ? ' sel' : '') + (this.descriptor.columns[column].name ? '' : ' unnamed') + (mark.funnel && this.canFilter(column) ? ' fb' : '') + (search ? ' ' + headerMarks[search] : '')
    if (look !== mark.look) { mark.look = look; mark.el.className = look }
  }
  /** Transposed: a highlighted row is a drawn column, tinted by one pooled band over its cells in view (a frame costs one
   *  element per highlighted column in view); its header takes the colour as a row's number does (paintHeaders). The bands
   *  stay under the header row as the rows scroll, `height` tall: the rows in view. */
  private paintBands(range: VisibleRange, height: number): void {
    const marks = this.highlights, pool = this.bands
    let used = 0
    if (marks && this.bandsEl && height > 0) {
      for (let column = range.firstColumn; column <= range.lastColumn; column++) {
        const color = colorAt(marks, column)
        if (!color) continue
        let band = pool[used]
        if (!band) {
          const el = this.bandsEl.ownerDocument.createElement('div')
          this.bandsEl.append(el)
          pool.push(band = { el, color: 0, left: Number.NaN, width: -1, height: -1, shown: true })
        }
        used++
        if (color !== band.color) { band.color = color; band.el.className = 'rg-band hl-' + highlightColors[color - 1] }
        const left = this.rowHeader + this.layout.xOf(column), width = this.layout.width(column)
        if (left !== band.left) { band.left = left; band.el.style.left = left + 'px' }
        if (width !== band.width) { band.width = width; band.el.style.width = width + 'px' }
        if (height !== band.height) { band.height = height; band.el.style.height = height + 'px' }
        if (!band.shown) { band.shown = true; band.el.style.display = '' }
      }
    }
    for (let index = used; index < pool.length; index++) if (pool[index].shown) { pool[index].shown = false; pool[index].el.style.display = 'none' }
  }

  /** A row's tone text: muted when the revision lists it departed, else its tone column's ('' for none). A diff's tone may
   *  list the row's differing cells after its name. */
  private toneOf(row: number, tile: (row: number, column: number) => RowWindow | null): string {
    if (this.muted.has(row)) return 'muted'
    if (this.tone < 0) return ''
    return this.hiddenText(row, this.tone, tile) ?? ''
  }

  /** A previous-value cell's text (null for NULL or a value that could not be read) and its ERR and TRUNC bits; undefined
   *  while its tile is not read. */
  private previousCell(row: number, column: number, tile: (row: number, column: number) => RowWindow | null): { readonly text: string | null; readonly bits: number } | undefined {
    const window = tile(row, column)
    if (!window || row - window.first >= window.count || column >= window.colEnd || column < window.colStart) return undefined
    const index = (row - window.first) * (window.colEnd - window.colStart) + column - window.colStart, flags = window.flags[index]
    return flags & (FLAG_NULL | FLAG_ERROR) ? { text: null, bits: flags & FLAG_ERROR ? ERR : 0 } : { text: window.text[index], bits: flags & FLAG_TRUNCATED ? TRUNC : 0 }
  }

  /** A live table's link cell (role `link`, in the result's rows and columns) that names nothing: NULL, unreadable or not read
   *  yet, such as the Agent Job cell of an Activity Monitor session that runs no job. Enter and the click then go on as on any
   *  other cell. XML, JSON and plan cells open as before. */
  private emptyLink(row: number, column: number): boolean {
    if (this.descriptor.columns[column]?.role !== 'link') return false
    const window = this.data.peek(tileKey(Math.floor(row / this.tiles.rows), Math.floor(column / this.tiles.columns)))
    if (!window || row - window.first >= window.count || column >= window.colEnd || column < window.colStart) return true
    return !!(window.flags[(row - window.first) * (window.colEnd - window.colStart) + column - window.colStart] & (FLAG_NULL | FLAG_ERROR))
  }

  /** A hidden suffix cell's text: null for NULL, undefined while its tile is not read. */
  private hiddenText(row: number, column: number, tile: (row: number, column: number) => RowWindow | null): string | null | undefined {
    const window = tile(row, column)
    if (!window || row - window.first >= window.count || column >= window.colEnd || column < window.colStart) return undefined
    const index = (row - window.first) * (window.colEnd - window.colStart) + column - window.colStart
    return window.flags[index] & (FLAG_NULL | FLAG_ERROR) ? null : window.text[index]
  }

  /** A comparison row's gutter (diff-gutter.ts): its mark, its number in its own input, its flag (≈ or ?) and its name on
   *  the row header (and in the tooltip), from its marker, row number and tone cells; blank until their tiles are read. */
  private paintGutter(slot: RowSlot, row: number, tile: (row: number, column: number) => RowWindow | null): void {
    const diff = this.diff!, mark = this.hiddenText(row, diff.mark, tile), left = this.hiddenText(row, diff.leftRow, tile), right = this.hiddenText(row, diff.rightRow, tile)
    const tone = diff.tone < 0 ? null : this.hiddenText(row, diff.tone, tile)
    const loaded = mark !== undefined && left !== undefined && right !== undefined && tone !== undefined
    // The run hidden after the last row is drawn on that row; setDiffGaps clears the keys when the gaps change.
    const trailing = this.gaps.trailing > 0 && row === this.rows() - 1 ? this.gaps.trailing : 0
    const key = loaded ? `${mark}|${left}|${right}|${tone}|${trailing}` : ''
    if (key === slot.gutterKey) return
    slot.gutterKey = key
    const gutter = loaded ? diffGutter(mark, left, right, this.o.diffSides, tone, { shown: this.gaps.shown, trailing }) : undefined
    // Changes only: a dashed rule over the row after a hidden run, and under the last row before a trailing one.
    const gap = [gutter?.above ? 'above' : '', gutter?.below ? 'below' : ''].filter(Boolean).join(' ')
    const gapTargets = slot.mark ? (slot.pinnedEl ? [slot.el, slot.mark.el, slot.pinnedEl] : [slot.el, slot.mark.el]) : [slot.el]
    for (const el of gapTargets) {
      if (gap) el.dataset.gap = gap
      else delete el.dataset.gap
    }
    // The pinned active row has no drawn number, only its header, which still names the row.
    if (slot.mark?.diffMark) { slot.mark.diffMark.nodeValue = gutter?.mark ?? ''; slot.mark.text.nodeValue = gutter?.number ?? '' }
    if (slot.mark?.diffFlag) slot.mark.diffFlag.nodeValue = gutter?.flag ?? ''
    slot.number.nodeValue = gutter?.name ?? 'Loading'
    slot.gutter = gutter?.name ?? ''
  }

  private paintCell(cell: CellSlot, row: number, column: number, ranges: readonly CellRange[], active: { row: number; column: number } | undefined,
    tile: (row: number, column: number) => RowWindow | null, columnsMoved: boolean, cellMarks?: ReadonlyMap<number, number>, old = -1, pinned = false): void {
    if (cell.column !== column || columnsMoved) {
      if (cell.column !== column) { cell.column = column; cell.el.setAttribute('aria-colindex', String(column + 2)) }
      const left = (pinned ? 0 : this.rowHeader) + this.layout.xOf(column), width = this.layout.width(column)
      if (left !== cell.left) { cell.left = left; cell.el.style.left = left + 'px' }
      if (width !== cell.width) { cell.width = width; cell.el.style.width = width + 'px' }
    }
    if (!cell.shown) { cell.shown = true; cell.el.style.display = '' }
    let bits = 0, value = ''
    // The cell's place in the result: its text, link and marks are read there; the selection and the active cell are as drawn.
    const sourceRow = this.rotated ? column : row, sourceColumn = this.rotated ? row : this.descriptorCol(column)
    const window = tile(sourceRow, sourceColumn)
    if (!window || sourceRow - window.first >= window.count) {
      bits = LOAD
      // A tile whose read failed (the strip offers Retry) is not loading: LOAD with ERR names it as not loaded.
      if (this.data.failed(tileKey(Math.floor(sourceRow / this.tiles.rows), Math.floor(sourceColumn / this.tiles.columns)))) bits |= ERR
      else this.unread = true
    }
    else {
      const index = (sourceRow - window.first) * (window.colEnd - window.colStart) + sourceColumn - window.colStart
      const flags = window.flags[index]
      if (flags & FLAG_ERROR) { value = 'NULL'; bits = ERR }
      else if (flags & FLAG_NULL) { value = 'NULL'; bits = NULL }
      else { value = window.text[index]; if (flags & FLAG_TRUNCATED) bits = TRUNC; if (this.links[sourceColumn]) bits |= LINK }
    }
    if (cellMarks && !(bits & LOAD)) bits |= cellMarks.get(sourceColumn) ?? 0
    if (!this.rotated && this.numeric[sourceColumn]) bits |= NUM
    if (covered(ranges, row, column)) bits |= SEL
    if (active && active.row === row && active.column === column) bits |= ACT
    const marks = this.searchMarks
    if (marks) {
      if (marks.cells && marks.handle === this.handle && marks.cells.has(cellKey(sourceRow, sourceColumn))) bits |= marks.current && marks.current.row === sourceRow && marks.current.column === sourceColumn ? HIT | CUR : HIT
      if (marks.columns && sourceColumn < marks.columns.length && !marks.columns[sourceColumn]) bits |= DIM
    }
    if (bits !== cell.bits) {
      if ((bits ^ cell.bits) & SEL) cell.el.setAttribute('aria-selected', bits & SEL ? 'true' : 'false')
      cell.bits = bits
      cell.el.className = classes[bits]
    }
    // A changed cell of a one-row comparison: its previous value, once its tile is read (until then the new value alone).
    const read = old >= 0 && bits & CHG && !(bits & LOAD) ? this.previousCell(sourceRow, old + sourceColumn, tile) : undefined
    const previous = read === undefined ? undefined : read.text, previousBits = read?.bits ?? 0
    const decor = !(bits & (NULL | ERR | LOAD)) && read === undefined ? this.o.cellDecorator?.(sourceRow, sourceColumn) : undefined
    const decorKey = decor ? `${decor.dotColor ?? ''}\u001f${decor.badgeTone ?? ''}\u001f${decor.badgeText ?? ''}` : ''
    if (value !== cell.value || this.whitespace !== cell.mode || previous !== cell.old || previousBits !== cell.oldBits || decorKey !== cell.decorKey) {
      cell.value = value
      cell.mode = this.whitespace
      cell.old = previous
      cell.oldBits = previousBits
      cell.decorKey = decorKey
      const runs = bits & (NULL | ERR | LOAD) ? undefined : whitespaceRuns(value, this.whitespace)
      if (read !== undefined) this.writeChange(cell, read, displayText(value))
      else if (decor) this.writeDecorated(cell, decor, displayText(value))
      else if (runs) this.writeMarked(cell, runs)
      else {
        if (cell.marked) { cell.marked = false; cell.el.replaceChildren(cell.text) }
        // Tiles hold the value's own text; a cell shows it on one line, as SSMS does (line breaks and tabs as spaces).
        cell.text.nodeValue = displayText(value)
      }
    }
  }
  /** Extra character cells reserved for cellDecorator's dot and/or badge so short labels do not clip. */
  private decorationExtraChars(column: number, rowCount: number, first = 0): number {
    const decorator = this.o.cellDecorator
    if (!decorator || rowCount <= 0) return 0
    const limit = Math.min(rowCount, first + g.measureInitialRows)
    let extra = 0
    for (let row = first; row < limit; row++) {
      const decor = decorator(row, column)
      if (!decor) continue
      const needed = (decor.dotColor ? 2 : 0) + (decor.badgeText ? decor.badgeText.length + 2 : 0)
      if (needed > extra) extra = needed
    }
    return extra
  }
  /** Writes a decorated cell (color dot and/or environment badge before text) using only DOM elements and Text nodes. */
  private writeDecorated(cell: CellSlot, decor: { readonly dotColor?: string; readonly badgeText?: string; readonly badgeTone?: string }, text: string): void {
    const doc = cell.el.ownerDocument
    cell.marked = true
    const nodes: Node[] = []
    if (decor.dotColor) {
      const dot = doc.createElement('span')
      dot.className = 'rg-cell-dot'
      dot.style.backgroundColor = decor.dotColor
      dot.setAttribute('aria-hidden', 'true')
      nodes.push(dot)
    }
    if (decor.badgeText) {
      const badge = doc.createElement('span')
      badge.className = 'rg-cell-badge'
      if (decor.badgeTone) badge.dataset.tone = decor.badgeTone
      const badgeNode = doc.createTextNode('')
      badgeNode.nodeValue = decor.badgeText
      badge.append(badgeNode)
      nodes.push(badge)
    }
    cell.text.nodeValue = text
    nodes.push(cell.text)
    cell.el.replaceChildren(...nodes)
  }
  /**
   * Writes a value with its white space marked: its text as Text nodes, and the marks in spans hidden from screen readers,
   * which read the value itself in the active cell's label. Only cells with something to mark get more than one node.
   */
  private writeMarked(cell: CellSlot, runs: readonly { readonly kind: 'text' | 'mark' | 'badge'; readonly text: string }[]): void {
    const doc = cell.el.ownerDocument
    cell.marked = true
    cell.el.replaceChildren(...runs.map(run => {
      const text = doc.createTextNode('')
      text.nodeValue = run.text
      if (run.kind === 'text') return text
      const span = doc.createElement('span')
      span.className = run.kind === 'mark' ? 'rg-ws' : 'rg-ws rg-wsb'
      span.setAttribute('aria-hidden', 'true')
      span.append(text)
      return span
    }))
  }

  /**
   * A one-row comparison's changed cell: the previous value (removed colour, struck through, cut first with an ellipsis when
   * the cell is narrow), an arrow, then the new value (bold), each a Text node in its own span. The arrow is hidden from
   * screen readers, which hear "changed from … to …" in the active cell's label.
   */
  private writeChange(cell: CellSlot, previous: { readonly text: string | null; readonly bits: number }, value: string): void {
    const doc = cell.el.ownerDocument
    const run = (className: string, text: string, hidden = false) => {
      const span = doc.createElement('span'), node = doc.createTextNode('')
      node.nodeValue = text
      span.className = className
      if (hidden) span.setAttribute('aria-hidden', 'true')
      span.append(node)
      return span
    }
    cell.marked = true
    // A previous value that could not be read draws as such a cell does (NULL, in the error colour).
    const old = previous.bits & ERR ? 'rg-old is-err' : previous.text === null ? 'rg-old is-null' : 'rg-old'
    cell.el.replaceChildren(run(old, previous.text === null ? 'NULL' : displayText(previous.text)), run('rg-arrow', '→', true), run('rg-new', value))
  }

  /** A slot out of use is hidden and forgets its position, so no stale row or column index stays in the DOM. */
  private hideRow(slot: RowSlot): void {
    if (!slot.shown) return
    slot.shown = false
    slot.row = -1
    slot.el.style.display = 'none'
    slot.el.removeAttribute('aria-rowindex')
    if (slot.mark) slot.mark.el.style.display = 'none'
  }
  private hideCell(cell: CellSlot): void {
    if (!cell.shown) return
    cell.shown = false
    cell.column = -1
    cell.el.style.display = 'none'
    cell.el.removeAttribute('aria-colindex')
  }

  private paintHeaderSlot(header: HeaderSlot, column: number, ranges: readonly CellRange[], columnsMoved: boolean, tile: (row: number, column: number) => RowWindow | null, pinned: boolean): void {
    const descCol = this.rotated ? column : this.descriptorCol(column)
    if (header.column !== column || columnsMoved) {
      if (header.column !== column) {
        header.column = column
        // A transposed header stands for a row: its text is written below, each frame.
        if (this.rotated) header.label = ''
        else if (descCol >= 0) {
          const name = this.descriptor.columns[descCol].name
          header.text.nodeValue = columnTitle(name)
          header.type.nodeValue = this.showTypes ? this.types[descCol] : ''
          header.el.classList.toggle('unnamed', !name)
          header.el.classList.toggle('rg-ch-num', this.numeric[descCol] === 1)
        }
        header.el.setAttribute('aria-colindex', String(column + 2))
        if (header.funnel) header.el.classList.toggle('fb', !this.rotated && descCol >= 0 && this.canFilter(descCol))
        if (this.hovered === header.el) { this.hovered.removeAttribute('title'); this.hovered = undefined }
      }
      const left = (pinned ? 0 : this.rowHeader) + this.layout.xOf(column), width = this.layout.width(column)
      if (left !== header.left) { header.left = left; header.el.style.left = left + 'px' }
      if (width !== header.width) {
        header.width = width
        header.el.style.width = width + 'px'
        if (header.sort || header.funnel) header.el.classList.toggle('narrow', width < g.sortButtonMinWidth)
      }
      if (pinned) header.el.classList.toggle('is-pin-edge', column === this.pinnedCount - 1)
    }
    if (!header.shown) { header.shown = true; header.el.style.display = '' }
    if (this.rotated) {
      // Each frame: the header column's value may have been read since, and the row's highlight or size may have changed.
      const label = this.headerLabel(column, tile)
      if (label !== header.label) { header.label = label; header.text.nodeValue = label }
      const highlight = colorAt(this.highlights, column)
      if (highlight !== header.highlight) {
        if (header.highlight) header.el.classList.remove('hl', 'hl-' + highlightColors[header.highlight - 1])
        if (highlight) { header.el.classList.add('hl', 'hl-' + highlightColors[highlight - 1]); header.el.setAttribute('aria-description', highlightLabel(highlight)) }
        else header.el.removeAttribute('aria-description')
        header.highlight = highlight
      }
      if (this.sizes || header.size) this.paintSize(header, column)
    }
    let sel = false
    for (const item of ranges) if (column >= item.left && column <= item.right) { sel = true; break }
    if (sel !== header.sel) { header.sel = sel; header.el.classList.toggle('sel', sel) }
    // A transposed grid marks a matched name in its name cell (paintName).
    const columns = this.rotated ? undefined : this.searchMarks?.columns, state = columns && descCol >= 0 && descCol < columns.length ? columns[descCol] : 2
    const mark = state === 2 ? 0 : state === 0 ? 3 : this.searchMarks!.currentColumn === descCol ? 2 : 1
    if (mark !== header.mark) {
      if (header.mark) header.el.classList.remove(headerMarks[header.mark])
      if (mark) header.el.classList.add(headerMarks[mark])
      header.mark = mark
    }
    // A comparison (never transposed) underlines and dots its columns with changes, the cue for changes off-screen, and
    // marks its key columns ⚷ (CSS); a transposed header's description is its highlight's.
    const cue = this.diff && descCol >= 0 ? (this.o.diffChanged?.[descCol] ? 1 : 0) | (this.o.diffKeys?.[descCol] ? 2 : 0) : 0
    if (cue !== header.cue) {
      header.cue = cue
      header.el.classList.toggle('chg', (cue & 1) !== 0)
      header.el.classList.toggle('key', (cue & 2) !== 0)
      if (cue) header.el.setAttribute('aria-description', headerCues[cue])
      else header.el.removeAttribute('aria-description')
      if (this.hovered === header.el && descCol >= 0) header.el.title = this.headerTitle(descCol)
    }
    if (header.sort && descCol >= 0) this.paintSort(header.el, header.sort, descCol)
    if (header.funnel && descCol >= 0) this.paintFunnel(header.funnel, descCol)
  }

  private paintHeaders(range: VisibleRange, ranges: readonly CellRange[], columnsMoved: boolean, tile: (row: number, column: number) => RowWindow | null): void {
    if (this.pinnedCount > 0 && this.pinnedHeaderSlots.length > 0) {
      for (let column = 0; column < this.pinnedCount; column++) {
        this.paintHeaderSlot(this.pinnedHeaderSlots[column], column, ranges, columnsMoved, tile, true)
      }
    }
    const count = this.headerSlots.length
    if (count === 0) return
    const used = new Set<HeaderSlot>()
    for (let column = range.firstColumn; column <= range.lastColumn; column++) {
      const header = this.headerSlots[column % count]
      used.add(header)
      this.paintHeaderSlot(header, column, ranges, columnsMoved, tile, false)
    }
    for (const header of this.headerSlots) if (!used.has(header) && header.shown) { header.shown = false; header.column = -1; header.el.style.display = 'none'; header.el.removeAttribute('aria-colindex') }
  }

  /** A column's funnel, filled while the column has a filter. */
  private paintFunnel(funnel: FunnelButton, column: number): void {
    const on = this.filtered.has(column)
    const note = this.held ?? this.notes?.where ?? ''
    if (on === funnel.on && note === (funnel.note ?? '')) return
    funnel.note = note
    funnel.on = on
    funnel.el.classList.toggle('on', on)
    funnel.glyph.className = codiconClass(on ? 'filter-filled' : 'filter')
    funnel.el.title = this.held ?? `Filter column values${note}${on ? ' (filtered)' : ''}`
  }

  /** Whether a column's header has a funnel. */
  canFilter(column: number): boolean { return !!this.o.onFilter && column >= 0 && column < this.columns && (!this.filterable || this.filterable.has(column)) }

  /** The band a column's funnel popover opens beside, so it covers none of the column: the column's header and drawn
   *  cells, clipped to the grid; transposed, the column's row across the grid, kept inside the rows in view. */
  filterAnchor(column: number): DOMRect {
    const box = this.scroller.getBoundingClientRect()
    if (this.rotated) {
      const first = box.top + g.headerHeight, top = first + column * g.rowHeight - this.offsets.virtualTop
      return new DOMRect(box.left, Math.min(Math.max(first, box.bottom - g.rowHeight), Math.max(first, top)), box.width, g.rowHeight)
    }
    const displayCol = this.displayCol(column)
    if (displayCol < 0) return new DOMRect(box.left + this.rowHeader, box.top, 0, box.height)
    const start = box.left + this.rowHeader
    if (displayCol < this.pinnedCount) {
      const x = start + this.layout.xOf(displayCol)
      const left = Math.min(box.right, Math.max(start, x)), right = Math.min(box.right, Math.max(start, x + this.layout.width(displayCol)))
      return new DOMRect(left, box.top, right - left, box.height)
    }
    const scrollStart = start + this.pinnedWidth
    const x = start + this.layout.xOf(displayCol) - this.offsets.scrollLeft
    const left = Math.min(box.right, Math.max(scrollStart, x)), right = Math.min(box.right, Math.max(scrollStart, x + this.layout.width(displayCol)))
    return new DOMRect(left, box.top, right - left, box.height)
  }

  /** A column's sort button: the direction's arrow, its place when the grid sorts by several columns, and aria-sort on
   *  `target`, the element that heads the first key's column (ARIA allows one at a time). Unsorted, the button shows only
   *  while its header is hovered. */
  private paintSort(target: HTMLElement, sort: SortButton, column: number): void {
    const key = this.sortKeys.get(column), busy = this.busy?.column === column ? this.busy : undefined
    const state = (key ? `${key.at}:${key.descending ? 1 : 0}:${this.sortKeys.size}` : '') + (busy ? `|${busy.percent ?? '-'}` : '') + (this.notes ? `|${this.notes.where}|${this.notes.refused.get(column) ?? ''}` : '') + (this.held ? '|held' : '')
    if (state === sort.state) return
    sort.state = state
    sort.el.classList.toggle('on', !!key)
    sort.el.classList.toggle('busy', !!busy)
    sort.el.classList.toggle('indeterminate', !!busy && busy.percent === undefined)
    if (busy?.percent !== undefined) sort.el.style.setProperty('--rg-busy', `${busy.percent * 3.6}deg`)
    sort.busy.nodeValue = busy?.percent !== undefined ? `${busy.percent}%` : ''
    sort.glyph.className = codiconClass(key?.descending ? 'arrow-down' : 'arrow-up')
    sort.order.nodeValue = key && this.sortKeys.size > 1 ? String(key.at + 1) : ''
    const refused = this.notes?.refused.get(column)
    sort.el.title = this.held ?? refused ?? (!key ? 'Sort ascending' : key.descending ? 'Clear sort' : 'Sort descending') + (this.notes?.where ?? '')
    if (key && key.at === 0) target.setAttribute('aria-sort', key.descending ? 'descending' : 'ascending')
    else target.removeAttribute('aria-sort')
  }

  /** Until columns have been on screen with rows: keeps the headers and cells hidden in place while the first rows are on
   *  their way and while they are measured, each for at most g.measureRevealMs, so the columns appear once, at their fitted
   *  widths. Headers on screen now (`headersOn`: an empty grid's, or after the wait for the rows) stay, and only the rows wait:
   *  the headers then move once, as the rows appear. Columns shown with rows are never held again (`columnsShown`),
   *  whatever has them measured again. */
  private holdColumns(kept: NonNullable<GridViewState['transposed']> | GridViewState, rows: number, state: string): void {
    if (kept.sized || this.unmeasured === kept || this.columns === 0 || rows <= 0 && (state !== 'open' || kept.waitedForRows)) { this.showColumns(kept, rows > 0); return }
    const held = GridView.headersOn.get(this.root) === kept ? 'rows' : 'all'
    if (held !== this.columnsHeld) this.root.setAttribute('data-measuring', this.columnsHeld = held)
    const measuring = rows > 0
    if (this.holdTimer !== undefined) {
      if (!measuring || this.heldForMeasure) return
      clearTimeout(this.holdTimer)
    }
    this.heldForMeasure = measuring
    this.holdTimer = setTimeout(() => { this.holdTimer = undefined; this.showColumns(kept, measuring) }, g.measureRevealMs)
  }
  private showColumns(kept: { waitedForRows?: boolean; columnsShown?: boolean }, withRows: boolean): void {
    kept.waitedForRows = true
    GridView.headersOn.set(this.root, kept)
    if (withRows && this.columns > 0) kept.columnsShown = true
    if (this.holdTimer !== undefined) { clearTimeout(this.holdTimer); this.holdTimer = undefined }
    if (this.columnsHeld) { this.columnsHeld = undefined; this.root.removeAttribute('data-measuring') }
  }

  /** Keep header buttons available on first sizing. The user can still drag or fit a column narrower. */
  private automaticWidth(column: number, chars: number, room?: number): number {
    const width = initialWidth(this.headerTextWidth(column), chars, this.charWidth, startMostWidth(this.o.startMost?.[column], room))
    return this.o.onSort || this.o.onFilter ? Math.max(width, g.sortButtonMinWidth) : width
  }

  /** Extra room reserved in a live/growing header so its sort arrow and funnel never cut the column name. */
  private headerControlsWidth(column: number): number {
    if (!this.o.growColumns || this.rotated) return 0
    return (this.o.onSort ? g.sortButtonWidth : 0) + (this.canFilter(column) ? g.funnelWidth : 0)
  }

  /** What a column's header needs for its text: the name with a comparison's marks, and the gap and type after it when types are shown. */
  private headerTextWidth(column: number): number {
    let name = this.headerWidth(columnTitle(this.descriptor.columns[column].name))
    if (this.diff && this.o.diffKeys?.[column]) name += this.headerWidth('⚷') + g.headerMarkGap
    if (this.diff && this.o.diffChanged?.[column]) name += this.headerWidth('•') + g.headerMarkGap
    const text = this.showTypes ? name + g.typeGap + this.typeWidth(this.types[column]) : name
    return text + this.headerControlsWidth(column)
  }

  /** The grid's own ARIA: counts change at most once a second while rows stream in. */
  private aria(state: string, rows: number): void {
    const open = state === 'open'
    const name = this.o.label ?? `${this.o.resultName ? this.o.resultName + ', ' : ''}Result ${this.o.resultNumber} of ${this.resultCount}`, drawnColumns = this.drawnColumns(rows)
    const label = this.rotated ? transposedLabel(name, rows, this.columns, drawnColumns, open) : gridLabel(name, rows, drawnColumns, open)
    if (label === this.ariaLabel) return
    const now = performance.now()
    if (open && rows !== this.ariaRows && now - this.ariaAt < g.ariaRowCountMs) {
      this.ariaTimer ??= setTimeout(() => { this.ariaTimer = undefined; this.schedule() }, g.ariaRowCountMs - (now - this.ariaAt))
      return
    }
    this.ariaAt = now
    this.ariaRows = rows
    this.ariaLabel = label
    // The counts describe what is drawn, which is what a screen reader walks.
    this.root.setAttribute('aria-rowcount', String(this.drawnRows(rows) + 1))
    this.root.setAttribute('aria-colcount', String(drawnColumns + 1))
    this.root.setAttribute('aria-busy', String(open))
    this.root.setAttribute('aria-label', label)
  }
}

/** A grid's accessible label: its name, then how many rows and shown columns it has, and whether more rows are coming. */
export function gridLabel(name: string, rows: number, columns: number, open: boolean): string {
  return `${name}, ${formatCount(rows)} ${plural(rows, 'row')}, ${formatCount(columns)} ${plural(columns, 'column')}${open ? ', still loading' : ''}`
}
/** A transposed grid's label: what is drawn, and how many of the result's rows that is when the cap leaves some out. */
export function transposedLabel(name: string, rows: number, columns: number, drawn: number, open: boolean): string {
  const shown = drawn < rows ? `the first ${formatCount(drawn)} of ${formatCount(rows)} rows as columns` : `${formatCount(rows)} ${plural(rows, 'row')} as columns`
  return `${name}, transposed, ${formatCount(columns)} ${plural(columns, 'column')} as rows, ${shown}${open ? ', still loading' : ''}`
}
export { withinCap }
/** A stand-in axis of one column, for the rows a transposed grid shows while it has no column to draw. */
const oneColumn: ColumnAxis = { count: 1, total: 1, width: () => 1, xOf: column => column <= 0 ? 0 : 1, columnAt: () => 0, setWidth: () => 1, setMaxTotal: () => {} }
const toneEntry = /^(~?)(\d{1,5})(?:-(\d{1,5}))?$/
/** A diff row's differing cells from its tone text's tail ("4 ~6-8": column 4 changed, columns 6 to 8 equal only by
 *  collation). Runs are ranges (UnifiedDiff.Tone); anything else, such as the "…" a cut tone ends with, is skipped, and no
 *  run reaches past the widest result. */
export function cellMarksOf(text: string): ReadonlyMap<number, number> | undefined {
  if (!text) return undefined
  const marks = new Map<number, number>()
  for (const token of text.split(' ')) {
    const entry = toneEntry.exec(token)
    if (!entry) continue
    const first = Number(entry[2]), last = entry[3] === undefined ? first : Number(entry[3])
    if (last < first || last >= wire.page.maxColumns) continue
    for (let column = first; column <= last; column++) marks.set(column, entry[1] ? SOFT : CHG)
  }
  return marks.size > 0 ? marks : undefined
}

/** A changed column's widest text in characters with room for its widest previous value and the arrow (" → ") beside it. */
const withPrevious = (own: number, previous: number): number => previous > 0 ? own + previous + 3 : own

/** A live table's hidden tone column: its last column, when that column's role is tone; else -1. */

export function toneColumnOf(descriptor: Pick<ResultDescriptor, 'columns'>): number {
  const last = descriptor.columns.length - 1
  return last >= 1 && descriptor.columns[last].role === 'tone' ? last : -1
}

/** The first cell, as the current cell of a grid nothing has been selected in. */
function firstCell(entry: string): GridSelection { return cellSelection(entry, 0, 0) }
/** One cell, selected and active. */
function cellSelection(entry: string, row: number, column: number): GridSelection {
  const cell = { row, column }
  return { entry, blocks: [{ kind: 'cells', anchor: cell, focus: cell }], active: cell }
}

let measureContext: CanvasRenderingContext2D | null | undefined
let measuredCharWidth: number | undefined
/** The grid font's digit width and header measurers (canvas measureText in the UI font, for names and the smaller types).
 *  One canvas serves every grid, and the digit width is measured once, again only when fonts finish loading (`fresh`). */
function fontMeasure(fresh = false): { charWidth: number; header: (text: string) => number; type: (text: string) => number } {
  const context = measureContext === undefined ? measureContext = document.createElement('canvas').getContext('2d') : measureContext
  if (!context) return { charWidth: 7.2, header: text => text.length * 7, type: text => text.length * 6 }
  if (fresh || measuredCharWidth === undefined) measuredCharWidth = measureCharWidth(text => { context.font = `${g.fontSize}px ${monoFontFamily}`; return context.measureText(text).width })
  const header = (text: string) => { context.font = `600 ${g.fontSize}px ${uiFontFamily}`; return context.measureText(text).width }
  const type = (text: string) => { context.font = `${typeScale.xs.size}px ${monoFontFamily}`; return context.measureText(text).width }
  return { charWidth: measuredCharWidth, header, type }
}

const sortMap = (keys: readonly HeaderSortKey[] = []): ReadonlyMap<number, { readonly at: number; readonly descending: boolean }> =>
  new Map(keys.map((key, at) => [key.column, { at, descending: key.descending }]))
const sameSortMap = (a: ReadonlyMap<number, { readonly at: number; readonly descending: boolean }>, b: ReadonlyMap<number, { readonly at: number; readonly descending: boolean }>) =>
  a.size === b.size && [...a].every(([column, key]) => b.get(column)?.at === key.at && b.get(column)?.descending === key.descending)

/** Whether the focused element is in a grid of `root`'s run: results grids name their tab, and a live grid (no tab) never
 *  counts. A search step's reveal that waited selects only while this holds, so it never takes the focus from elsewhere. */
export function focusInRun(root: Pick<HTMLElement, 'dataset'>, active: Pick<Element, 'closest'> | null): boolean {
  const tabId = root.dataset.tabId
  return tabId !== undefined && active?.closest<HTMLElement>('[data-result-grid]')?.dataset.tabId === tabId
}
const sameSet = (a: ReadonlySet<number>, b: ReadonlySet<number>) => a.size === b.size && [...a].every(item => b.has(item))
