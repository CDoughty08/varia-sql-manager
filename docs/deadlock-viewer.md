# Deadlock Graph Viewer

Varia SQL Manager renders SQL Server deadlock graphs on its shared PixiJS WebGL canvas (`src/renderer/src/core/pixi-canvas.ts`), supporting both saved `.xdl` files and live recent deadlocks read from SQL Server's built-in `system_health` Extended Events session.

## Opening a deadlock graph

- **`.xdl` files:** Use **File › Open**, drag and drop a `.xdl` file onto the workbench, pass it on the command line, or run **File: Open Deadlock Graph…** from the Command Palette (which defaults the file dialog filter to `Deadlock graphs (*.xdl)`). `.xml` files whose root element is `<deadlock>` or `<deadlock-list>` are also detected automatically. Multi-deadlock `<deadlock-list>` files (such as Profiler's Extract Deadlock Events) show an informational notice and a deadlock picker to step through every deadlock in the file. An opened file takes the focus on the selected node of its graph, where the arrow keys, **Home** and **End** move between nodes; a file without a graph takes it on **View XML source**. That button and the graph's **Open XML** move the focus into the XML. Each `.xdl` tab keeps its underlying Monaco XML text model for Save, AutoRecover, Hot Exit, and switching between **Graph** and **XML source**.
- **Live recent deadlocks (`system_health`):** Click the **View Recent Deadlocks** icon button on Activity Monitor's **Memory Grants Pending** tile, choose **View › View Recent Deadlocks…**, right-click a SQL Server node in Object Explorer and select **View Recent Deadlocks…**, or run **Tools: View Recent Deadlocks…** from the Command Palette. The commands are unavailable until a SQL Server is connected. The **Recent Deadlocks** tab names the server and focuses the event list once it loads, so the arrow keys step through them. Its tab, its commands and opened deadlock graphs share one icon.

In Recent Deadlocks, the breadcrumb identifies the server. Each event lists its UTC time and source. Point to the
time to see the full timestamp, which **Copy Summary** also includes. Varia can read reports even when SQL Server
leaves `&` or `<` unescaped in an object name. If the graph still cannot be read, select the event and choose
**Open XML** to inspect the report.

Reconnect and Reconnect All move a Recent Deadlocks tab to the new connection to the same server, and it reads again.

## Live `system_health` collection & platform guards

- **Supported servers:** SQL Server 2016–2025 (box editions) and Azure SQL Managed Instance (`EngineEdition == 8`).
- **Azure SQL Database (`EngineEdition == 5`):** Server-level `system_health` Extended Events are not exposed on Azure SQL Database. Varia gates the query off cleanly without issuing server-scoped XE SQL and directs you to `master.sys.event_log` (`WHERE event_type = 'deadlock'`), a database-scoped Extended Events session, or opening a saved `.xdl` file.
- **Permissions:** Requires `VIEW SERVER PERFORMANCE STATE` on SQL Server 2022+ (box) or `VIEW SERVER STATE` on SQL Server 2016–2019 and Azure SQL Managed Instance. When denied, Varia offers a **Copy GRANT Statement** action (never executed automatically).
- **`ring_buffer` truncation & bounded `.xel` reads:** `deadlocks.list` materializes `system_health`'s `ring_buffer` target once into a local `@doc xml` variable via `TRY_CAST(@raw AS xml)` before shredding `xml_deadlock_report` events with `OUTER APPLY @doc.nodes('/RingBufferTarget/event[@name="xml_deadlock_report"]')` (avoiding per-row XML re-casting on the server). It detects both valid-XML output capping (`<RingBufferTarget truncated="1">`, which omits the newest ring-buffer events) and invalid-XML NULL / error 9400 truncation (falling back to bounded linear raw-text salvage) so normal refreshes transfer only deadlock payloads. Whenever `ring_buffer` is truncated (`truncated="1"` or salvage) or has fewer than the requested entries, Varia supplements results from the **single latest rollover `.xel` file** via `sys.fn_xe_file_target_read_file` ordered newest-first under a linked `.xel` time budget (leaving headroom before the 15 s backend budget and 20 s IPC deadline so a slow `.xel` scan under load returns already-parsed `ring_buffer` entries with a clear note instead of failing with `TIMEOUT`), with bounded row/character caps (stopping after the 16 Mi-character per-refresh read budget, which bounds peak allocation to roughly 16 Mi characters plus up to one in-flight row of at most 4 Mi characters per source), `LOCK_TIMEOUT 2000`, `DEADLOCK_PRIORITY LOW`, and `OPTION (MAXDOP 1)`. Older rolled-over `system_health*.xel` files on the server are not scanned. `deadlocks.get` transfers only the raw XML (parsed on the renderer) and caches XML under an honest 8 MiB UTF-16 memory budget per connection and per tab.
- **XXE hardening:** Both the C# backend (`DeadlockXmlParser`) and TypeScript `.xdl` parser (`src/shared/deadlocks/parser.ts`) strictly prohibit `DOCTYPE` / `ENTITY` declarations (`DtdProcessing.Prohibit`, `XmlResolver = null`) and enforce size (4 MiB), element, depth, process, resource, edge, and frame caps. A graph that reaches one of the process, resource, edge or frame caps says so behind a warning chip in the toolbar.

## Canvas & docked inspector

In narrow documents the event list moves above the graph. The inspector moves below it when there is too
little room for two columns, and gets shorter in a short document so that the graph stays readable. The graph fits the available space as the document resizes until you pan or
zoom. Choose **Fit to view** to restore automatic fitting. Arrows at the edges of crowded rows reveal more graph
controls and nodes.

- **Process nodes:** Show SPID, login, host, application, isolation level, wait time, open transactions, and a red **VICTIM** badge for the process SQL Server rolled back. When several processes share a session ID (SPID), their cards, chips and copied summary also show the execution context ID (ECID), including zero. If a thread has no ECID, its process ID distinguishes it. Red marks only the victim: waiter edges are amber and owner edges use the accent color.
- **Resource nodes:** Show lock type (`Key Lock`, `Page Lock`, `Object Lock`, `HoBT Lock`, `RID Lock`, `Exchange`, etc.), object/index name, and HoBT/page detail.
- **Directed edges:** Follow SSMS deadlock cycle flow — **Owner** edges flow `Resource → Process` (`OWNS <mode>`, solid) and **Waiter** edges flow `Process → Resource` (`WAITS <mode>`, dashed) so the circular wait cycle reads continuously around the ring.
- **Inspector & actions:** Inspect the selected process's SQL input buffer, execution stack frames, and locks, switch to the **Lock Matrix** tab to navigate every owner/waiter edge, **Copy Summary** for incident notes, **Open XML** in a new XML tab (or switch to **XML source** for `.xdl` files), and **Save .xdl…** from live deadlocks.
