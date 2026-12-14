# Deadlock Graph Viewer

Varia SQL Manager renders SQL Server deadlock graphs on its shared PixiJS WebGL canvas (`src/renderer/src/core/pixi-canvas.ts`), supporting both saved `.xdl` files and live recent deadlocks read from SQL Server's built-in `system_health` Extended Events session.

## Opening a deadlock graph

- **`.xdl` files:** Use **File › Open**, drag and drop a `.xdl` file onto the workbench, pass it on the command line, or run **File: Open Deadlock Graph…** from the Command Palette (which defaults the file dialog filter to `Deadlock graphs (*.xdl)`). `.xml` files whose root element is `<deadlock>` or `<deadlock-list>` are also detected automatically. Multi-deadlock `<deadlock-list>` files (such as Profiler's Extract Deadlock Events) show an informational notice and a deadlock picker to step through every deadlock in the file. Each `.xdl` tab keeps its underlying Monaco XML text model for Save, AutoRecover, Hot Exit, and switching between **Graph** and **XML source**.
- **Live recent deadlocks (`system_health`):** Click the **View Recent Deadlocks** icon button on Activity Monitor's **Memory Grants Pending** tile, choose **View › View Recent Deadlocks…**, right-click a SQL Server node in Object Explorer and select **View Recent Deadlocks…**, or run **Tools: View Recent Deadlocks…** from the Command Palette.

## Live `system_health` collection & platform guards

- **Supported servers:** SQL Server 2016–2025 (box editions) and Azure SQL Managed Instance (`EngineEdition == 8`).
- **Azure SQL Database (`EngineEdition == 5`):** Server-level `system_health` Extended Events are not exposed on Azure SQL Database. Varia gates the query off cleanly without issuing server-scoped XE SQL and directs you to `master.sys.event_log` (`WHERE event_type = 'deadlock'`), a database-scoped Extended Events session, or opening a saved `.xdl` file.
- **Permissions:** Requires `VIEW SERVER PERFORMANCE STATE` on SQL Server 2022+ (box) or `VIEW SERVER STATE` on SQL Server 2016–2019 and Azure SQL Managed Instance. When denied, Varia offers a **Copy GRANT statement** action (never executed automatically).
- **`ring_buffer` truncation & bounded `.xel` reads:** `deadlocks.list` shreds `xml_deadlock_report` events on the server via `TRY_CAST` + `OUTER APPLY x.doc.nodes('/RingBufferTarget/event[@name="xml_deadlock_report"]')` and detects both valid-XML output capping (`<RingBufferTarget truncated="1">`, which holds only older events) and invalid-XML NULL / error 9400 truncation (falling back to linear raw-text salvage) so normal refreshes transfer only deadlock payloads. Whenever `ring_buffer` is truncated (`truncated="1"` or salvage) or has fewer than the requested entries, Varia supplements results from the **single latest rollover `.xel` file** via `sys.fn_xe_file_target_read_file` ordered newest-first with bounded row/character caps (including a 16 Mi-character cumulative per-refresh read budget), `LOCK_TIMEOUT 2000`, `DEADLOCK_PRIORITY LOW`, and `OPTION (MAXDOP 1)`. Older rolled-over `system_health*.xel` files on the server are not scanned. `deadlocks.get` transfers only the raw XML (parsed on the renderer) and caches XML under an honest 8 MiB UTF-16 memory budget per connection and per tab.
- **XXE hardening:** Both the C# backend (`DeadlockXmlParser`) and TypeScript `.xdl` parser (`src/shared/deadlocks/parser.ts`) strictly prohibit `DOCTYPE` / `ENTITY` declarations (`DtdProcessing.Prohibit`, `XmlResolver = null`) and enforce size (4 MiB), element, depth, process, resource, edge, and frame caps.

## Canvas & docked inspector

- **Process nodes:** Show SPID, login, host, application, isolation level, wait time, open transactions, and a distinct **VICTIM** badge for the process SQL Server rolled back.
- **Resource nodes:** Show lock type (`Key Lock`, `Page Lock`, `Object Lock`, `HoBT Lock`, `RID Lock`, `Exchange`, etc.), object/index name, and HoBT/page detail.
- **Directed edges:** Follow SSMS deadlock cycle flow — **Owner** edges flow `Resource → Process` (`OWNS <mode>`, solid) and **Waiter** edges flow `Process → Resource` (`WAITS <mode>`, dashed) so the circular wait cycle reads continuously around the ring.
- **Inspector & actions:** Inspect the selected process's SQL input buffer, execution stack frames, and locks, switch to the **Lock Matrix** tab to navigate every owner/waiter edge, **Copy Summary** for incident notes, **Open XML** in a new XML tab (or switch to **XML source** for `.xdl` files), and **Save .xdl…** from live deadlocks.
