# Progress for operations on a whole result

Sorts, filters, column profiles, pivots, comparisons, distinct values, Copy and Save run in the backend over the
whole result. For large results these operations can take several seconds. Open **Output progress** in the query’s
output toolbar to see what is running and cancel an operation. The panel opens over the grid so its rows stay in
place. Each query has its own progress panel.

The backend sends `op.progress` events ([Sorted views](ipc.md#sorted-views)). `ResultOperations` tracks work on each result
for the progress panel, the grid’s bar and the ring in its column header.

![Output progress showing the active sort and Cancel above a grid in the dark theme](images/result-progress-states-dark.png)

![The same sort in the light theme](images/result-progress-states-light.png)

## What the backend reports

Every operation knows its rows and pages before it starts (`SealedSnapshot`), and its parallel work runs page by page
or slice by slice through `WorkerGate`, so most phases have an honest fraction:

| Operation | Phases | Percentage |
| --- | --- | --- |
| Sort | filters (pages), keys (pages × sort keys), sort slices, merge rounds (log2 slices), map back | One figure across phases, weighted by the sorter's cost model (`SortCost`) |
| Filter | value keys and the keep pass per filtered column (pages, rows) | Yes |
| Profile | pass 1 (pages), merge, pass 2 for histograms (pages, only when needed) | Yes; pass 2's share is known once pass 1 merges |
| Distinct values | keys, scan, group or sort and runs | Yes |
| Pivot | keys, grouping, aggregation (pages, one thread), write (rows) | Yes |
| Compare | finding row keys, match, align, write | None while finding row keys (it tries key candidates until one holds); yes from matching on |
| Copy, Save | rows written of a known total (`job.progress`) | Yes |

Each page or slice item bumps one `Interlocked` counter (an item is a page or at least 32K rows, so there is no
contention), and a Stopwatch-throttled droppable EVENT goes out on the request at most every 250 ms, as `job.progress`
and `action.progress` do: `{ type: 'op.progress', phase, percent? }`, `percent` left out while a phase has no total. The
backend computes the percentage, which never moves backwards. Main validates the event and the results worker forwards it to the renderer. Nothing polls, and
nothing touches the grid's paint path.

## What the user sees

- **At the start** the sort arrow turns or the filter chip changes. The grid keeps the previous view until its
  replacement is ready.
- **After 300 ms** a bar appears along the top of the grid. A ring on the column’s sort button or filter funnel
  shows the percentage. Open **Output progress** for the operation, result, phase, meter, percentage and **Cancel**.
  Elapsed time appears after ten seconds.
- **Without a known total** the bar slides and the ring spins until the backend reports a percentage.
- **Fast operations** that finish within 300 ms normally show no progress. Once shown, progress stays visible for
  at least 500 ms to avoid flicker (`operationShowDelayMs` and `operationMinShownMs`).
- **Sort Text By** re-sorts affected in-memory grids in that query tab. The progress panel lists active
  operations separately. A filter chip shows its progress alongside the ring.
- **Column Profile**, **Pivot Results** and **Compare Results** share the progress panel. Column Profile and Pivot Results also use the grid’s bar.
  The previous Pivot stays readable while the builder’s fields are unavailable and Build turns into Cancel.
  A new comparison shows progress in place of its rows.
- **Copy** and **Save** show rows processed in the progress panel. A new Copy replaces a running one.
  A second Save is refused (`JOB_BUSY`).
- **Cancel** in the panel or **Escape** in the grid stops the operation. A cancelled or failed sort or filter
  leaves the previous view in place. Open **Output progress** to read the outcome.

## Held off and live

While a sort or filter runs, the following controls wait for that grid only.

- Sort buttons, column header sorting, filter funnels and filter commands in menus and the palette.
- Keep Selected Rows, Save Results As, and Pivot Build and Update from that grid.

**Sort Text By** waits for all sorts and filters in its own query tab.

These controls stay focusable with `aria-disabled` and an explanation. A click shows progress immediately,
pulses the **Output progress** button once and explains why the action must wait; a held sort button or funnel says so in its
tooltip too. It never queues another request. Otherwise the controls dim only after 300 ms.

You can still scroll, select, read, copy the previous view, find values or resize columns. Other results, the editor
and the Column Profile panel remain available. Execute and Close Results release the results and cancel their operations.
The Column Profile panel updates after a sort or filter completes.

`ResultsService` shares the state of each operation with the column header, toolbar, command context keys and panels.
Cancel and failure release the controls.

## Accessibility

- The grid’s bar and the panel’s meter use `role="progressbar"`. They expose a percentage when one is available
  and omit the value while progress is indeterminate. The grid uses `aria-busy` while the backend builds a view.
- A polite live region in the query announces the start and outcome once. It skips intermediate percentages.
- Open **Output progress** and press **Tab** to reach **Cancel**. **Escape** in the progress panel closes it.
  **Escape** in the grid cancels the operation.
- Reduced motion stops the slide and spin. Forced colours use Highlight for the fill.
