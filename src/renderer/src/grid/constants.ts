import { typeScale } from '../../../shared/theme/metrics'

// The results grid's sizes and limits. Pixel values are CSS pixels; row math stays O(1) because every row is the same
// height. A tile (tileRows × tileColumns cells of at most maxCellChars characters) always fits the worker's window
// limits, so no window is ever cut short by its text budget.
export const gridLimits = {
  rowHeight: 20, headerHeight: 22, cellPadding: 6,
  /** The cell and header text size (.rg and .rg-ch use the same step); columns are measured with it. */
  fontSize: typeScale.sm.size,
  /** Two paddings and the 1 px gridline: what a column needs beyond its text. */
  cellChrome: 13,
  rowHeaderMinWidth: 40, rowHeaderMinRows: 9999,
  /** A comparison's gutter beyond its number and two characters (its mark and its flag): the 3 px kind bar and the gaps after the mark and before the flag. */
  diffGutterChrome: 15,
  columnMinWidth: 32, columnMaxWidth: 3000, initialMinWidth: 40, initialMaxWidth: 400,
  /** A transposed grid: the most its drawn columns share before the user sizes one (a drawn column holds a value of every
   *  column, and the widest would size them all), and its frozen name column, which fits its names within these until dragged. */
  transposedMaxWidth: 240, nameColumnMinWidth: 64, nameColumnMaxWidth: 320,
  /** The most of a header column's value a transposed grid's header shows, as a pivot cuts a column group's name. */
  headerValueChars: 128,
  /** The room a name cell keeps for its sort button and for its funnel (.rg-cs, .rg-cf). */
  sortButtonWidth: 20, funnelWidth: 18,
  overscanRows: 8, overscanColumns: 2,
  /** Past this many pooled cells (a 4K view of narrow columns) the overscan shrinks to the reduced one. */
  poolCells: 4000, reducedOverscanRows: 2, reducedOverscanColumns: 1,
  /** Pools shrink only when this much too large, so a resize back and forth does not churn DOM nodes. */
  poolSlack: 0.25,
  tileRows: 128, tileColumns: 32, maxCellChars: 512, textBudget: 2_100_000,
  uiCacheWindows: 256, uiCacheUnits: 16_777_216,
  fetchesPerGrid: 4, fetchesPerClient: 16, abortAfterFrames: 2, frontierPerSecond: 10,
  /** Read-ahead shares the window limit. Measurements, row sizes and statistics have their own pool. */
  speculativeReads: 4, detailReads: 4, refillRetries: 2,
  fastScrollViewports: 3, settleMs: 50, prefetchIdleFrames: 2, prefetchViewports: 2,
  /** A read refused because main's results port is full (many grids reading at once) is tried again after this. */
  busyRetryMs: 250,
  /** A first measure that read no rows (a windowed result's first block not read yet) is tried again this many times, each
   *  waiting on the backend's read, before the columns are sized from their headers. */
  measureRetries: 8,
  /** A tile read again that brings no new rows is read again after 250 ms, doubling, this many times (about 8 s), then
   *  marked failed (the grid offers Retry) unless more rows arrive first. */
  stallRetries: 5,
  scrollCap: 15_000_000, scrollCapPhysical: 30_000_000, rebaseRows: 4096,
  splitter: 5, stackMinRows: 4, stackBorder: 2, mountedGrids: 12, mountsPerFrame: 2,
  /** A set's caption (.rs-caption) and a grid's one-line strip (.rg-strip: 16 px line, 4 px padding, 1 px border), for sizing
   *  stacked sets to their rows. */
  captionHeight: 26, stripHeight: 25,
  /** A comparison's toolbar above its grid (.rg-compare-bar: 24 px controls, 2 px padding each side, 1 px border). */
  comparisonBarHeight: 29,
  /** One of a comparison's notices under that toolbar (.rg-compare-notice: 24 px, and the 1 px border under it). */
  comparisonNoticeHeight: 25,
  /** The permanent selection summary footer bar mounted beneath each grid (.rg-selection-bar). */
  selectionSummaryHeight: 24,
  /** Tabs layout: the row of result and comparison tabs (.rt-results) and the row of a result's view tabs (.rt-views), for
   *  the Messages strip's room; and the most result tabs drawn at once, a window around the selected one (the overflow
   *  picker, ResultsPicker, lists them all). */
  resultTabsHeight: 28, viewTabsHeight: 28, resultTabsDrawn: 64,
  /** The Messages strip's line (.messages-strip-toggle), and the least it takes open: the line, the log's padding and three
   *  lines of messages (.messages .msg, 12 px at 1.7), so an open strip always shows some. */
  messagesStripLine: 26, messagesStripOpen: 26 + 10 + 62 + 1,
  /** The space between a header's name and its SQL type (.rg-ct's margin). */
  typeGap: 6,
  /** The space between a header's name and a comparison's key or change mark (.rg-cn's ::before and ::after margins). */
  headerMarkGap: 4,
  /** Below this width a header's sort button (and funnel) would cover where a click selects the column: they only show a
   *  sorted column's arrow and a filtered column's funnel there, and the grid's menu sorts and filters. */
  sortButtonMinWidth: 64,
  selectionBlocks: 64, dragThreshold: 4, resizeZoneLeft: 4, resizeZoneRight: 3,
  /** How far a live grid looks, either way, for a row that survived when the active row left its table (swap.ts). */
  swapSearchRows: 64,
  /**
   * How far in from the edge a press on the scroller itself counts as a press on an overlay scroll bar (macOS). The bar is
   * 16 DIP whatever the page zoom, so 64 CSS px at Chromium's smallest zoom (25 %).
   */
  overlayScrollBar: 64,
  ariaRowCountMs: 1000, liveRegionMs: 300,
  measureInitialRows: 128, measureFitRows: 4096, measureCap: 512,
  /** The longest a new grid keeps its headers and cells hidden for its first rows, and again for their measurement. */
  measureRevealMs: 100,
  copyStripDelayMs: 300,
  /** An operation over a whole result (a sort or filter, a profile, a pivot, a comparison) shows its progress once it has
   *  run this long, so a quick one never flashes it; once shown, it stays at least `operationMinShownMs`, so it never blinks;
   *  past `operationElapsedMs` the strip adds how long it has run. */
  operationShowDelayMs: 300, operationMinShownMs: 500, operationElapsedMs: 10_000,
  /** How long the toolbar says how an operation ended ("Sort cancelled. The grid kept its previous order."). */
  operationNoticeMs: 8000,
  /** How long the toolbar shows how a save ended ("Saved 400 rows to results.csv."). */
  jobNoticeMs: 8000,
  /**
   * Stored values, formatted documents, and nesting accepted by the formatters. A large value document opens with a small
   * first chunk and fills a chunk a frame (Monaco's cost grows with the text added at once); over documentBracketChars it
   * has no bracket matching or colours, which Monaco computes over the whole document in one task.
   */
  storedChars: 2_097_152, formattedChars: 4_194_304, xmlDepth: 256, jsonDepth: 512, documentFirstChunk: 16_384, documentChunk: 131_072, documentBracketChars: 65_536
} as const

/** The last row of an open-ended range (whole columns, everything): a copy runs to the end of the result. */
export const openEnd = Number.MAX_SAFE_INTEGER
