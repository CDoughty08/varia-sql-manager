# Plan: Monaco-Based Messages Pane (`be-results-4`)

Prototype design for replacing the DOM `<pre>` list in `MessagesView` with a read-only Monaco editor, lifting the message count and character caps safely within protocol v2 bounds, and keeping full `BigQueryJobCard`, multi-server filtering, `Go to line`, keyboard, and context-menu parity.

## Goals

1. **Eliminate DOM jank and lift the 1,000-entry message ceiling** for chatty T-SQL scripts (`PRINT` loops, `SET STATISTICS IO/TIME`, `DBCC`, `RAISERROR ... WITH NOWAIT`, multi-server runs) while staying strictly inside protocol v2 frame limits.
2. **Gain native editor capabilities in Messages** — virtualized viewport rendering, `Ctrl+F` / `⌘F` find (including regex/case/whole-word and match highlights), crisp selection/copy across thousands of lines, and error overview-ruler markers — without violating `KeybindingService` or `MenuService` single-listener invariants.
3. **Preserve every existing Messages workflow** — red SQL errors styled with `--varia-*` tokens, `Go to line N` button + double-click navigation (`messages.revealError`), multi-server filter bar outside `[data-output-view="messages"]`, and `BigQueryJobCard` in both the full Messages tab and the compact `MessagesStrip`.

## 1. Wire and Backend Cap Lifting

### Current Bottlenecks
- `QueryMessages` (`backend/Varia.Backend/QueryMessages.cs`) caps stored messages at `1,000` entries and `1,000,000` UTF-16 characters (plus `20` late errors of up to `16,384` characters).
- `QueryEventSink` flushes `messages` `EVENT` frames at `64 KiB` of characters or `QueryMessages.MaxMessages` entries. Raising `MaxMessages` naively would allow a burst of short entries to exceed `ProtocolLimits.EventBody` (`256 KiB`), and raising `MaxCharacters` naively with 3-byte UTF-8 characters could push a `RESPONSE` frame with `8 MiB` of result descriptors past `ProtocolLimits.ResponseBody` (`16 MiB`).

### Proposed Bounded Design
All caps remain strictly bounded in both C# (`QueryMessages`, `QueryEventSink`) and TypeScript (`src/shared/ipc/wire/protocol.ts`, `src/shared/ipc/port-messages.ts`, `ResultsService`):

| Limit | Current | Proposed | Rationale |
| --- | --- | --- | --- |
| `MaxMessages` (`limits.messages.count`) | `1,000` | `20,000` | 20× entry capacity for loops, `STATISTICS IO/TIME`, and multi-server runs. |
| `MaxEventMessages` (`limits.messages.eventCount`) | `1,000` | `1,000` | Decouples streaming `EVENT` batch size from total summary cap so each `EVENT` stays well below `256 KiB`. |
| `MaxCharacters` (`limits.messages.characters`) | `1,000,000` | `4,000,000` | 4× total text capacity across all stored entries. |
| `MaxEntryCharacters` (`limits.messages.entryCharacters`) | `1,000,000` | `1,000,000` | Bounds any single `MessageEntry.text` in zod and C#. |
| `MaxWireBytes` (`limits.messages.bytes`) | — | `4 MiB` (`4,194,304` B) | Tracks estimated MessagePack wire bytes (`UTF-8(text) + UTF-8(targetKey) + UTF-8(dialect) + 64 B` framing per entry). Guarantees multi-byte Unicode and 20,000 multi-server entries never exceed `~4 MiB` (+ `~1 MiB` worst-case for `20` late errors), leaving `>= 11 MiB` inside the `16 MiB` `RESPONSE` frame for `8 MiB` of descriptors, plans, and BigQuery job metadata. |
| `MaxLateErrors` / `MaxLateCharacters` | `20` / `16,384` | `20` / `16,384` | Preserved unchanged: after any cap (`MaxMessages`, `MaxCharacters`, or `MaxWireBytes`) is reached, the truncation notice is inserted at the cut point and up to `20` late error entries are still retained. |

### Streaming `QueryEventSink` Safety
- `QueryEventSink` tracks estimated wire bytes (`pendingBytes`) alongside entry count.
- Before adding an entry, if `messages.Count > 0` and adding it would exceed `FlushBytes` (`64 KiB`) or `MaxEventMessages` (`1,000`), the current batch flushes first.
- If a single entry's estimated wire size exceeds `MaxEventBytes` (`192 KiB`, safely below `ProtocolLimits.EventBody` = `256 KiB`), it is omitted from the droppable streaming `EVENT` and delivered authoritatively in the final `RESPONSE` frame so `ProtocolHost.Emit` never rejects an oversized event.
- Surrogate pairs are never split when truncating text to fit `MaxEntryCharacters`, `MaxCharacters`, or `MaxWireBytes`.

## 2. Renderer Monaco Integration

### Architecture
- **`src/renderer/src/results/messages-document.ts`**: Pure builder converting filtered `MessageEntry[]` + `messageTail(tab)` into:
  - Plain normalized `\n`-delimited text for Monaco (clean copy: zero UI button text mixed into the model).
  - `MessageLineSpan[]` mapping each rendered entry's `[startLine, endLine]` to its unfiltered `originalIndex` in `tab.messages`, `kind`, `line`, `dialect`, `targetKey`, and optional `[targetLabel] ` prefix length.
  - Pre-indexed `errorSpans` (sorted by `startLine`) for O(errors) decoration generation and O(log E) line hit-testing, plus `firstErrorLine` for `MessagesStrip`.
- **`src/renderer/src/results/messages-editor-registry.ts`**: WeakMap registry (mirroring `registerLiveOutput` in `menus/targets.ts`) connecting `[data-output-view="messages"]` to its live Monaco controller (`selectedText()`, `hasText()`, `selectAll()`, `focus()`).
  - `MenuTargetService.outputTarget` reads `selectedText()` from the Monaco selection (falling back to DOM selection for non-Monaco environments).
  - `output.selectAll` (`Ctrl+A`) and `Edit › Select All` call `controller.selectAll()`, selecting every line in the Monaco model (including virtualized off-screen lines) without selecting the filter bar, `BigQueryJobCard`, or window chrome.
  - `output.copy` (`Copy` in context menu) and native `Ctrl+C` copy only clean message text — never `Go to line` labels.
- **Read-only Monaco instance** created via `createQueryEditor` with:
  - `readOnly: { message: 'Messages are read-only.' }` (`tabFocusMode: true` so `Tab`/`Shift+Tab` never traps focus).
  - `contextKey: peekEditorContextKey` so Varia's query-editor chord bridge (`Ctrl+K Ctrl+C`, etc.) never targets Messages.
  - `contextmenu: false` (Varia's single `MenuService` `contextmenu` listener owns right-click menus).
  - `definitionLinks: false`, `selectionClipboard: false`, `inEditorPane: false`.
  - Messages-tailored options: `lineNumbers: 'off'`, `glyphMargin: false`, `folding: false`, `minimap: { enabled: false }`, `stickyScroll: { enabled: false }`, `wordWrap: 'on'`, `matchBrackets: 'never'`, `bracketPairColorization: { enabled: false }`, `renderLineHighlight: 'none'`, `scrollBeyondLastLine: false`, `overviewRulerLanes: 2`.
  - Panel-matched surface styling using `var(--varia-panel-background)` and `var(--varia-resultsMessages-foreground)` so the editor integrates seamlessly in both Dark and Light themes.

### Error Decorations & `Go to line` Affordance
- **Theme-token decorations**: Every error span receives:
  - `inlineClassName: 'messages-error-text'` (`color: var(--varia-errorForeground)`).
  - `linesDecorationsClassName: 'messages-error-gutter'` (2px `--varia-errorForeground` left accent bar).
  - Overview-ruler markers resolved from `--varia-errorForeground` so errors stand out immediately in long outputs.
- **Virtualized `Go to line N` buttons**: Using Monaco `IContentWidget`s scoped strictly to visible viewport ranges (`getVisibleRanges()` + `onDidScrollChange`, capped to visible errors), React portals render `<button type="button" className="message-source-link ..."><Icon name="go-to-file" /><span>Go to line {line}</span></button>` at the end of each visible error header line.
  - Real `<button>` elements preserve keyboard focusability, ARIA accessibility (`getByRole('button', { name: 'Go to line N' })`), live `disabled` reactivity when the query text is edited (`documents.revision(tabId)`), and zero text pollution on `Ctrl+A` / `Ctrl+C`.
  - Located error header lines that approach or exceed the viewport width receive an `after` injected-text spacer of non-breaking spaces (`InjectedTextCursorStops.None`, excluded from model copy/selectAll, omitted on short lines) sized from Monaco's live character width so `wordWrap` reserves space cleanly, and `getPosition()` switches from `EXACT` to `BELOW` (with post-portal `layoutContentWidget`) only when Monaco actually wrapped a blank visual line inside that error line so the `Go to line` pill never clips or overlaps line N+1.
- **Double-click navigation**: Monaco's `onMouseDown` checks `gestures.matches('messages.revealError', browserEvent)` on double-click (`detail === 2`) and dispatches `output.revealError` using the span's unfiltered `originalIndex` and `line`.

### `BigQueryJobCard` & Multi-Server Filter Bar Compatibility
- **Multi-server filter bar**: Remains a sibling **outside** `[data-output-view="messages"]` (pills for `<= 6` targets in the Messages tab; `<select>` for `> 6` targets or inside `MessagesStrip`).
- **`BigQueryJobCard` dock (`.messages-job-dock`)**:
  - When a query has no BigQuery job summary (SQL Server runs), the dock is absent and the Monaco Messages editor takes `100%` of the height.
  - When `tab.summary?.job` or filtered multi-server BigQuery `multiJobs` are present (after execution finishes), `.messages-job-dock` docks cleanly below `.messages-monaco` inside `[data-output-view="messages"]` with:
    - A pinned collapsible summary header (`.messages-job-dock-bar`) displaying job count and structured fact segments (so only failure/warning status segments take error/warning colors while neutral metrics like `14 script tables` and bytes processed stay `--varia-descriptionForeground`), letting users collapse the dock to a single bar when reading long logs (also shown in compact `MessagesStrip` when `> 1` job or `> 5` script child tables are present, defaulting collapsed there so short strips never crowd errors).
    - A flush-overlaid horizontal drag/keyboard resize splitter (`.messages-job-dock-splitter`, `role="separator"`, `aria-controls`/`aria-valuenow`/`min`/`max`, `cursor: row-resize`, `--varia-sash-hoverBorder`, `followPointerDrag`, double-click/`Home` reset) in the full Messages tab, bounded alongside default `max-height` (`58%` full / `52%` compact) so `.messages-editor-host` always retains a usable minimum height (`>= 96px` full) even when `Job details` expands, 14+ child tables render, or 6–8 multi-server job cards stack.
    - Inside `BigQueryJobCard`: sticky `.bq-job-card-head` (`overflow: clip`) keeps the Job ID and `Hide job info` button visible while scrolling; `.bq-job-details` opens directly beneath `.bq-job-card-head` (before destination/child tables) so expanding it never scrolls the card header away or slices rows; `.bq-job-children-list` is collapsible and scrolls cleanly inside the single `.messages-job-dock-body` scroller (no nested scroll-within-a-scroll); `.bq-job-card-identity` flexes cleanly so stacked multi-server cards maintain uniform single-line header alignment.
  - All `BigQueryJobCard` actions (`Inspect Properties`, `Copy SQL Ref`, `Query in New Tab`, `Insert`, `Show in Job History`, `Console Link`, `Job details`) and compact strip mode continue working unchanged.

## 3. Keyboard, Context Keys, and Single-Listener Invariants

- **No new `keydown` or `contextmenu` listeners**: `KeybindingService` remains the single key listener and `MenuService` remains the single `contextmenu` listener.
- **Context keys (`contextkeys.ts`)**:
  - `messagesFocus` becomes `!!element.closest('[data-output-view="messages"]') && !element.closest('.find-widget')`, so `Ctrl+A` inside Monaco's Find input selects the Find box text while `Ctrl+A` in Messages text runs `output.selectAll`.
  - `Ctrl+F` (`editor.find`, `native: true`) passes straight through `KeybindingService` to Monaco's built-in Find widget.
- **No focus trap**: The outer `[data-output-view="messages"]` wrapper uses `tabIndex={-1}` when Monaco is mounted (supporting programmatic `.focus()` by delegating to `editor.focus()`) while `Tab`/`Shift+Tab` moves cleanly between toolbar, Monaco (`tabFocusMode: true`), `Go to line` buttons, and `BigQueryJobCard` controls.
- **Fallback for SSR / minimal test doubles**: When `workbench.monaco?.editor?.create` or `createModel` is unavailable (e.g., `renderToStaticMarkup` or minimal `workbenchFixture`), `MessagesView` renders the static DOM fallback transparently.

## 4. Memory and Disposal Hygiene

- **Lazy model creation while hidden**: `OutputPane` passes `visible={visible[pane]}` to `MessagesView`. When the Messages panel is not visible (including right after **Close Results**, which switches focus back to Results), `MessagesView` disposes its Monaco `ITextModel`, clears decorations/content widgets, and allocates no model until Messages is viewed again.
- **Fresh model per run (`runKey = ${tabId}\0${tab.queryId}`)**: On **re-execute** or **tab switch**, the previous run's `ITextModel` is immediately detached (`setModel(null)`) and disposed before creating the new run's model, releasing large piece-tree buffers promptly.
- **Incremental streaming appends**: During an active run with unchanged filter, newly streamed messages are appended via `model.applyEdits` at the end of the model in O(delta) rather than rewriting the full buffer on every 100 ms flush.
- **Full cleanup on unmount / tab close / window move**: Unmounting `MessagesView` (tab close, `MessagesStrip` collapse, popout close) or moving across windows disposes all content widgets, decorations, Monaco listeners, `ResizeObserver`, `editorOptions` subscription, `messages-editor-registry` entry, `ITextModel`, `QueryEditorInstance`, and body-level overflow widget host.

## 5. Verification Plan

- **.NET offline & live checks**: Verify `20,000`-entry cap, `4 MiB` UTF-8 wire byte budget (ASCII + 3-byte Unicode + surrogate-pair safety), `1,000,000`-char single-entry cap, late error retention after any cap, and `QueryEventSink` chunking under `ProtocolLimits.EventBody` (`256 KiB`).
- **Vitest**: Verify `messages-document.ts` mapping/escaping/tail/multi-server labels, `MessagesView` Monaco lifecycle (model creation, incremental streaming append, red error decorations + injected spacer, virtualized `Go to line` buttons & edit-invalidation, double-click reveal, `Ctrl+A`/`output.selectAll`, `BigQueryJobCard` docked layout including 14+ script child tables, 7+ multi-server BigQuery jobs, dock collapse/resize, child-table toggle, and strict model disposal on unmount, tab switch, re-execute, and hide/Close Results), plus all existing messages/BigQuery/multi-server/lint suites.
- **Visual & Electron smoke verification**: Capture full-window (`1400×900`) Dark and Light screenshots of SQL Server (multi-line output + red SQL error with `Go to line` + completion time), single BigQuery job, heavy BigQuery script with 14 child jobs + expanded `Job details`, and multi-server BigQuery run with 7 targets in the real built Electron app, and verify `results-smoke.mjs`, `electron-smoke.mjs`, and `backend-smoke.mjs`.
