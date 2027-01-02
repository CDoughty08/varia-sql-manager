# Search Objects

Search Objects searches every object a server's login can see, not just the nodes Object Explorer has loaded: every kind
Object Explorer lists, from logins and databases down to columns and parameters. It matches names and, optionally, text
inside definitions (procedures, functions, views and triggers, and constraint, computed column and plan guide
expressions).

When you rename a database in Object Explorer, Search Objects updates the database filter and repeats your search
under the new name. Searches on other servers keep their own filters.

## Where to search

**Object Explorer's search box** (top of the pane). Search in Object Explorer (Ctrl+Shift+F, Cmd+Shift+F on macOS; Ctrl+F or
Cmd+F while the Object Explorer pane has focus; or the palette) focuses it and selects its text. It searches the server of the tree's selection, or the first connected
server; with more than one server connected, the line above the hits starts with the name of the one it searched (not when it
reports a regular expression that is not valid). Hits show in a
band above the tree. Select a hit to reveal its object. The band opens with the first answer or, after a second, to show that
the search is running. It can grow to fit more results, up to half the pane. Shorter or empty results keep the height it
reached, even when you select another server. Clear the box to close it.

Drag the divider below the results or focus it and use the arrow keys to set the height. Double-click the divider or press
Enter while it has focus to fit the current results and let the band grow again.

- In the box: Enter reveals the first hit and keeps focus; each further Enter reveals the next, wrapping (Shift+Enter goes
  back); typed before the answer, it searches at once. ↓ moves into the hits and selects the first. Escape clears the text, or in an empty box
  returns to the tree, where Left and Right collapse and expand.
- In the hits (one tab stop): ↑ ↓, Page Up, Page Down, Home and End walk; a click or Enter reveals with focus kept; ↑ on
  the first hit, or Escape, returns to the box. A child shows its own name, with its table or module in the path below
  (`Sales › dbo.Orders › Columns`), so columns of one table can be told apart in the narrow pane; a match that reaches into
  the table's name shows the full label.
- Scope (All, Names, Definitions) appears above the hits. Object types opens a checkbox popover (stacked below the scope in narrow
  sidebars, following the pane's width); chosen types show as a summary with Clear. Search options holds Match Case,
  Match Whole Word, Use Regular Expression, Fuzzy Match and Ignore Object Declaration (on by default when searching
  definitions), its button marked when any non-default option is active. Search and index details
  shows index counts, limits and timing. Progress, errors and incomplete indexes appear above the hits. In a very short
  pane, scroll back up to see them and the search controls. Escape or a click outside dismisses a popover. Escape
  returns focus to its button.

**The Search Objects tab** (View › Search Objects…, a server or database node's menu, or the palette). A server picker
appears when more than one server is connected and can also search *All servers* (below). Opened from a database's menu,
results are scoped to that database in a removable Database chip; clearing it, or choosing another server or All
servers, searches every database (the index still covers the whole server). Hits are one tab stop: a click selects; ↑ ↓,
Page Up, Page Down (to the last hit in view first, then a page on), Home and End move; double-click or Enter reveals the
hit in Object Explorer without taking focus. ↓ in the box selects the first hit, which shows its details. ↑ on the first hit, and Escape, return to the box. Beside the hits, behind a
sash (below them when the tab is narrower than 760 px), is [the details pane](#the-details-pane).

When SQL Server connections share a name, the server picker, page heading and **All servers** groups
show the login and, if needed, the database. The query bar uses the same labels.

**The header's Search** (View › Search…, Ctrl+Q on Windows) lists objects below the queries and commands it matches: names
only, Fuzzy Match, every connected server, as you type (nothing without text), at most 50 hits per server with server
and database. A command is listed when it has a word of what you typed, not when only its scattered letters match (F1
still finds those), and one that cannot run now comes after those that can. It never builds an index; a server without one (`objectExplorer.search.indexOnConnect` off) is named in a
message until built (Build index in Search Objects, or Rebuild Search Index). A hit reveals its object in Object
Explorer, which takes focus. The last row, *See all in Search Objects*, opens a tab with the text and Fuzzy Match on (All
servers when several are connected). New text drops stale hits at once, so Enter never reveals a stale object; a row
stays active on its object as other servers answer. The search ends when the widget closes or changes mode.

In all of them the hits are a listbox announcing the selected option, and each hit has a [context menu](#a-hits-menu):
right-click (which selects the hit), or Shift+F10 or the context-menu key on the selected hit.

### Searching on disk (cold search)

The **Index** count includes names and children such as columns, even when they are still on disk after
a restart. Loading them into memory leaves the count unchanged.

When parts of an index have been evicted to the encrypted SQLite store (definitions, columns/children, or stub-only units past the names cap):

- **Search Objects tabs** search hot memory first, drop all hot leases when the hot phase returns, and immediately stream hits from disk via `explorer.search.more` into an **On disk** group below the hot hits (with its own top-N cap equal to the hot cap, and per-server **On disk** subgroups with scroll anchoring under **All servers**).
- **Stable list & patches.** Hits never move once you have interacted with the list (clicked, used arrow keys, scrolled, or opened a menu): before interaction, an exact name match found on disk moves to the top; after interaction, it lands at the top of its **On disk** group with a clickable status link. Hot rows that also match a cold definition are patched in place with their match count and preview (never duplicated and never counted twice in `total`), and patches from replaced reads or unsent rows are dropped.
- **Bounded work & pre-filter.** At most 2 cold scans run globally in strict arrival order, each taking an 8 MiB scratch slot per ~100 ms slice (released between slices and IPC calls, never pinning a SQLite WAL reader across IPC). Whole blocks are decrypted in place into scratch and filtered by a SIMD UTF-8 byte pre-filter before UTF-16 transcoding (pure-ASCII blocks check the full ASCII run; non-ASCII blocks split only on characters with non-ASCII case partners such as `s`/`ſ` or `k`/`K`; raw UTF-16 blocks, `< 3`-char runs, fuzzy searches, and literal-free regexes bypass the pre-filter). Live scans exist only for `tab:` surfaces, are capped at 4 per connection (closing the oldest), and end on the 30 s scan deadline, 10 s idle timeout between calls, Stop, tab close (including popouts) via `explorer.search.close`, `invalidated`, or disconnect.
- **Ctrl+Q and Object Explorer's search box** never scan disk so they stay instant. Whenever relevant parts are on disk, they show a note (*"Some definitions/columns/objects are on disk. Search Objects searches them."*) with a link that opens the full query (text, scope, types, Match Case, Whole Word, Regular Expression, Fuzzy Match, Ignore Object Declaration) in a Search Objects tab.

## The index

- **Lifetime.** Held in backend memory, one per connection; built on connect (`objectExplorer.search.indexOnConnect`) or by
  Rebuild Search Index, dropped on disconnect or backend exit. What a build reads is also saved to disk
  ([Saved index](#saved-index)); a BigQuery connection's first build reads its saved datasets back before anything else, and
  a SQL Server connection's first build reads back each database whose fingerprint still matches
  ([Reloading a SQL Server index](#reloading-a-sql-server-index)). While connected it is kept current by checks rather than
  rebuilt ([Freshness](#freshness)). With the setting off nothing else builds one: the search says "This server has no
  index yet." with **Build Index** (**Build Indexes** on All servers).
- **Progress.** The status bar shows "Indexing objects N / M" and Stop (a BigQuery build names its pass instead; see
  BigQuery below). A newer build of the same connection stops the older one.
- **Stopped builds.** What a stopped build read stays searchable: the index line reports it with "· build stopped" and
  offers **Build Index** until a full build finishes (the window reads the status with `explorer.indexStatus`). A new build
  lists everything again, so drops and additions are seen, but on BigQuery it reuses the details already held of objects
  whose creation and modification times are unchanged, so only the names are listed again for them; a dataset whose details
  were still being read when the build stopped is read again.
- **Reading.** First the server's objects, in one constant batch on the server's connection, then every online database
  the login can open (`HAS_DBACCESS`, not snapshots, `tempdb`, `AUTO_CLOSE` databases, or `SINGLE_USER` databases;
  `RESTRICTED_USER` stays included so DBAs still index it), two at a time; an unexpected failure stops the other
  read in flight. `AUTO_CLOSE` and `SINGLE_USER` databases are excluded from bulk listing without calling `HAS_DBACCESS`
  so they are neither woken nor contested, and are reported as skipped (`AUTO_CLOSE`, `SINGLE_USER`); Refresh on an
  individual database node in Object Explorer still indexes it directly. An `AUTO_CLOSE` database is `RECOVERING`
  while another session's use opens it again, and is listed then too, so a check never takes it for a dropped one. Each database is one constant batch of catalog
  views on the " - Object Search" pool (`READ UNCOMMITTED`, `LOCK_TIMEOUT 5000`, `DEADLOCK_PRIORITY LOW`) through
  `QUOTENAME(@db).sys.sp_executesql`; on Azure SQL Database each database gets its own connection. No metadata built-ins.
  Definitions come from `sys.sql_modules`, `sys.check_constraints`, `sys.default_constraints`, `sys.computed_columns`,
  `sys.plan_guides` and `sys.server_sql_modules`.
- **Definitions.** `objectExplorer.search.definitions` controls whether they are indexed; off, only names are.

### Objects indexed

Every kind Object Explorer lists except the server node, return values, the SSIS Catalog root node (`SSISDB`), and SQL Server Agent's node, Job Activity Monitor, proxy subsystems and error logs — plus searchable Agent job steps (and command text), schedules, categories, and SSIS Catalog parameters and environment variables.
Each hit carries its Object Explorer or catalog ref and folder, so it can be opened, revealed and (where scriptable) scripted.

| Level | Kinds |
| --- | --- |
| Server | Every database (under Databases, System Databases or Database Snapshots, any state); on box editions and Managed Instance also logins, server roles, credentials, cryptographic providers, audits, server audit specifications, backup devices, linked servers and server triggers. |
| Database | Users, database and application roles, schemas, assemblies, asymmetric and symmetric keys, certificates, column master and encryption keys, database audit specifications, database triggers, external data sources and file formats, full-text catalogs and stoplists, partition schemes and functions, search property lists, plan guides. |
| Schema | Tables (in Tables, FileTables, External Tables, Graph Tables or Dropped Ledger Tables), views, synonyms, procedures (T-SQL, CLR, extended, replication-filter), scalar, table-valued and aggregate functions, sequences, user-defined data and CLR types, table types, XML schema collections, rules, defaults, security policies. |
| Children | Columns, keys, constraints, DML triggers, indexes, statistics (not the ones SQL Server creates by itself, `_WA_Sys_...`) and parameters under their table, view, table type, procedure or function, only where Object Explorer lists such a folder. Label `schema.parent.name`; the hit names the parent's folder. Columns are those the Columns folder shows (no graph hidden or dropped ledger columns), and system functions' columns and parameters are left out. |
| SQL Server Agent | On SQL Server connections where Agent runs (permission-guarded in `msdb`): jobs (with category, owner and description), job steps (with subsystem and command text when definitions are indexed), schedules (decoded to human-readable sentences), alerts (Windows), operators, proxies (Windows and Linux) and job/alert/operator categories. They stay server-scoped (omitted under a single-database scope chip). Dedicated filter chips: **Agent Jobs**, **Job Steps**, **Schedules**, and **Alerts, Operators & More**. Double-click or Enter opens the Job (selecting the step for Job Steps), Schedules (selecting the schedule), Alert, Operator, or Proxy document directly, and the details pane displays live properties, steps/schedules/notifications/references grids, and highlighted step commands. |
| SSIS Catalog | On SQL Server connections where `SSISDB` is accessible (not Linux; includes Azure SQL Database SSIS-IR via per-database connection): folders, projects, packages (entry point and child), environments, project and package parameters, and environment variables. **Security:** sensitive parameter and environment variable values are never queried, indexed, saved to disk, or displayed (`CASE WHEN sensitive = 1 THEN NULL` in SQL and masked in the details pane). SSIS Catalog hits stay server-scoped. Dedicated filter chips: **SSIS Packages** and **SSIS Catalog**. Double-click or Enter opens the owning SSIS Properties document, and the details pane shows properties, packages/parameters/references/variables grids, and recent package runs. |
| History tables | A temporal or ledger history table and its columns, indexes and statistics name the table whose history row shows it, and Reveal walks there. A dropped ledger table's history is left out. |

Microsoft-shipped objects are indexed as Object Explorer lists them (master's `spt_` tables and msdb's procedures under
System Tables and System Stored Procedures, system functions under Functions). System objects rank after user objects
with the same kind of match; fixed roles, `public`, `guest`, `sys`, `INFORMATION_SCHEMA` and `##…##` logins count as
system. Server objects name no database, so a search limited to one database leaves them out.

**Resource database objects.** The `sys` and `INFORMATION_SCHEMA` views, procedures and functions every database shows
(with columns and parameters) are read once per build and shown once, as master's (or the database a search names).
Servers whose resource objects share a fingerprint (version, edition, and those objects' count, latest change and
summed SHA-256 hashes, folded to 32 bits) share one copy, charged once; a server whose objects differ reuses another's only if
that fold collides. A failed read is listed as
skipped as `mssqlsystemresource`.

### Editor metadata

Where a database's children are kept, its table also holds what the query editor needs about them (`ObjectDetails`,
column-wise beside the entries, found by binary search on the entry):

- Each column's, parameter's and scalar function's return type (the function's parameter 0) as a type id, max length,
  precision, scale and ordinal, with flags: nullable, identity, computed, has a default, output, read-only. Types are
  the database's own list (system, alias, CLR and table types) with their names pooled as names, so a type text such as
  `nvarchar(40)`, `decimal(18,2)`, `datetime2(7)`, `vector(3)` or an alias's own name is formatted on demand.
- A synonym's base object name is pooled with the other detail texts. The editor can use the target's indexed
  columns without querying the server as you type.
- SQL Server columns retain the existing Quick Fix hidden and column-set flags. An additional status byte records
  whether those values were actually present, along with sparse storage, nullable metadata availability and
  generation availability. The index keeps the raw `generated_always_type` code and pools column collation names.
  A verified SQL Server 2014 engine has no generated-always or hidden columns. If the probe fails or omits
  the engine edition, version 12 alone cannot establish either fact because Azure SQL can report that version
  on a newer engine. The shared
  system views on later versions leave visibility unknown because `sys.all_columns` does not guarantee the
  hidden field. Editor lookups, completion, hover and query hints keep a column's type when its nullability is unknown.
  Only an explicit non-nullable catalog value supports a `NOT NULL` label.
- Each index's key columns in key order (descending marked) and then its included columns (not a partitioning column SQL
  Server adds to an aligned index); a primary or unique key
  shares its index's list; each foreign key's column pairs and the table it references (none when that table is not
  indexed, as a hidden or left-out one). Each SQL Server index and its backing constraint share the unique,
  disabled and filtered flags. Foreign keys report disabled, untrusted and replication-exemption flags. Missing
  status stays unknown, even when column pairs are available. A declared relationship alone cannot establish
  join cardinality or whether an implicit INSERT target list is safe.
- The resource database's columns and parameters carry their types too. A database read without its children
  (`CHILDREN_LEFT_OUT`) has no metadata.

### Editor lookup

The query editor reads the index in process through `IndexLookup` (no IPC), a snapshot of a connection's build state and
the reads held when it is made:

- Objects by database, schema and name (any schema when none is given, optionally only some kinds), the database's own
  and the resource database's `sys` and `INFORMATION_SCHEMA` ones; then an object's columns and parameters by ordinal with
  their types, its indexes and primary and unique keys with their columns by name, and its foreign keys out (to the table
  they reference) and in (from the tables that reference it).
- Names compare as the database's catalog collation does for case: each database batch ends by comparing `a` with `A`,
  and `i` with `I`, under `CATALOG_DEFAULT`, which reads no catalog row. A Turkish or Azeri collation (`a` equals `A`
  but `i` does not equal `I`) pairs `i` with `İ` and `ı` with `I`. Where the rule is unknown (a batch that failed part
  way, or failed at that comparison, which costs none of the objects read before it) names compare without case. Only
  case (and the Turkish i) is followed: accent, kana and width insensitivity, and characters a collation ignores, are
  not. A database's own name matches exactly, else the one known name that differs from it only in case.
- A database's answer (and every object lookup, which carries it) gives its state: `Ready` (its last read was whole);
  `Partial` with its gaps (children left out, definitions left out by the build, definitions cut, or system objects
  unknown because the connection's resource database read failed); `Building` (a running build has not reached it yet;
  an earlier read, where there is one, still answers); `Skipped` with the skip of its last read (a read that failed part way, or an
  earlier one, still answers where there is one); `Absent`. Each database keeps its last outcome across builds: a
  stopped build, or one whose listing fails, leaves the databases it did not reach as they were; a later read (whole, or
  without its children) clears a skip, and so does a listing that no longer names the database. It also carries when the read it answers
  from finished, and the database's case rule. Columns, keys and foreign keys are asked of an object found that way.
- A lookup is a snapshot: make one per request. One kept across a rebuild or a disconnect keeps the reads it holds alive
  outside the memory budget.

A BigQuery connection's index answers through `LookupBigQuery` instead (`BigQueryLookup`), which the editor reaches over
`language.lookup` ([Completion from the index](language-services.md#completion-from-the-index)): the connection's
projects ordered **Billing → ★ Starred → Recently Queried → Discovered** (guaranteeing Billing and Starred projects are
never truncated behind the default 500-item page cap, with `tier`, `recent`, `namesOnly`, `indexing`, and `partial`
markers), a project's datasets, a dataset's objects (a sharded group as its newest shard, a routine with its signature,
and optional table summary facts `rows`, `bytes`, `partitioning`, `clustering`, and clipped `description` when detailed;
a dataset kept without its columns has no descriptions),
an object's facts and columns by field path in schema order, and a bounded cross-project fuzzy table jump
(`mode: 'jump'`, up to 50 hits across RAM-indexed datasets ranked **Default Dataset → Billing → ★ Starred → Recently
Queried → Discovered**). Referenced objects whose details are not yet in RAM (Wave 3 pending, memory-capped `namesOnly`,
or explicitly requested external/public tables) can be hydrated individually via `language.hydrate` using free REST
`tables.get` / `routines.get` calls, cached into `DatabaseIndex` under the shared memory budget (with a short negative
cache for 404/403 and per-connection rate limiting). Index builds, scoped refreshes, and DDL-stale updates
invalidate the editor's `LookupCache` immediately for the affected connection. Projects, datasets and objects match
exactly, else the one name that differs only in case; a wildcard (`events_*`, `events_2026*`) or a shard within a
date-sharded group's range answers with the group's newest shard; the prefix matches with case, a group the wildcard
covers whole wins over the tables and groups it only begins (`events_summary`, `events_intraday_`), and otherwise a
wildcard that begins two groups, or a group and a plain table, answers nothing. A dataset's state is `Ready`,
`Partial` (children left out, its project read by name only, its details skipped, or a later read failed with an earlier
one kept), `Building`, `Skipped` or `Absent`; a project is `Partial` when its dataset listing failed after earlier reads or
a listed dataset's read failed.
States come from the build's skip list, which keeps the first 255 skips and the latest.

### Failures and skipped databases

- A failing statement (a catalog view the login may not read, or an edition lacks) lists the server or database as
  skipped. A first build keeps what was read before the failure; a rebuild keeps the earlier build's objects whole.
- Skip reasons (the build carries on): `TIMEOUT`, `NO_DB_ACCESS`, `DATABASE_UNAVAILABLE`, `CATALOG_ERROR`, `TOO_LARGE`,
  `AUTO_CLOSE`, `SINGLE_USER`.
  The status lists the server and system objects first, then databases in listing order, up to 256. A failed SQL Server
  Agent read is listed as `msdb` flagged `agent: true`, and a failed SSIS Catalog read as `SSISDB` flagged `ssis: true`:
  the underlying database itself may still be indexed, so neither is counted as a skipped database.

### Memory

- All connections share one budget, Options › SQL Server Object Explorer › Commands › Index Memory Limit
  (`objectExplorer.search.memoryLimitMiB`, 512 MiB by default, 512 to 16,384; stored integers in the old 64–511 MiB range are
  clamped to 512 MiB before validation, while 0, negatives, fractions and non-numbers still follow the invalid-value salvage
  path). Each object is a packed 24-byte entry in
  its database's `ObjectTable`; names and definitions live in one reference-counted pool shared by every connection, so
  each distinct text (msdb's procedures, master's `spt_` objects, common column names) is held and charged once.
  The pool drops a string or compressed-text dictionary's backing arrays when that dictionary empties at a capacity
  of 4,096 slots or more. Smaller tables stay available for reuse. Other connections can still hold shared texts.
- A definition of 512 characters or more is held compressed (`PackedText`: one zstd frame of its UTF-8 text, level 3),
  about a seventh of the string on real module definitions, and charged at its compressed size. The same text always
  compresses to the same frame, so the pool still holds a definition shared by several databases or servers once. A
  search unpacks each definition into reusable buffers of its own (bytes and characters, which grow to as much as
  about ten times the longest definition it reads, so at most about 10 MB). For ASCII and ordinal literal searches, the
  scan matches directly on the zstd-decompressed UTF-8 scratch bytes (skipping UTF-8→UTF-16 transcoding on non-matching
  definitions, while case-insensitive non-ASCII, wildcard, and regular expression searches still decode to UTF-16); it
  checks its time limit and Stop after each million or so characters it unpacks, as well as every 64 objects. Packing a
  definition as it is read borrows pooled buffers of a few times its size while it compresses. Shorter definitions
  (defaults, most computed columns) stay strings, and so does a text with an unpaired surrogate, which UTF-8 cannot hold
  exactly.
- Once less than a quarter of the limit (the names' reserve, 128 MiB at the default) is free, definitions stop being
  kept: a build reads at most each one's first 256 characters, only to keep short texts already pooled (a default's
  `((0))`); others are counted as cut and as left out for memory. A rebuild may reuse its predecessor's memory (and reads
  definitions whole while that share is left), so a database that fitted still fits.
- **BigQuery leaves SQL Server its room.** What a BigQuery index takes must leave a floor of the budget free, each floor
  above the names' reserve, so however much BigQuery metadata is indexed, and whichever connection was built first, a
  SQL Server database still finds room for its definitions. The floors are parts of the limit, and BigQuery gives way
  in this order: discovered projects' columns and view and routine text keep half the limit free (256 MiB at the
  default), the billing and starred projects' 7/16 (224 MiB), and everything else BigQuery holds (names, records, its
  lookup arrays) 3/8 (192 MiB). So BigQuery uses at most 5/8 of the limit less what SQL Server holds, and SQL Server
  always has at least an eighth of the limit (64 MiB) for names and definitions before a definition is left out, in
  practice more, since details stop well before names do. A floor only refuses BigQuery: SQL Server's reads take
  whatever is free, which also means SQL Server's use counts against BigQuery's room: with SQL Server holding 5/8 of
  the limit or more (or the two engines together), a BigQuery index reads nothing new, and says why.
- **What a BigQuery dataset holds, it keeps.** A rebuild or refresh charges the share of the read it replaces, names
  (records, facts with their signatures and layout, their text slots) to the part its names held and details (columns,
  descriptions, view and routine text, their text slots) to the rest, so a new object's name
  does not push a held column out of that share; each part lends to the other only once the budget has refused, so a
  read no larger than the one it replaces always fits. Pass 1 goes on holding, by name (a date-sharded group by its
  prefix, since a new shard renames its entry; not across a table becoming a group or the reverse), the details of the
  objects pass 2 is about to read again (a forced read's, a table created again, one not read whole), marked so that a
  build stopped or a read that fails in between leaves nothing a later build reuses. A
  dataset that already holds details keeps one floor less free than its project's (7/16 for a discovered project, 3/8
  for the billing and starred projects) for whatever details it reads, so what it holds can grow, and
  discovered datasets that hold details are read before the half-free line is checked, whatever the names pass found.
  An object whose pass 2 read fails keeps the details it had, to be read again by the next build, unless it was
  created or changed since, whose carried details were another generation's and are dropped (a date-sharded group is
  the same table whatever its newest shard). When pass 2's read of the dataset does not fit even there, objects go back
  to what the dataset held of them (nothing, for a new one), in this order until the read fits: the new objects; those
  whose details grew; the one the read ran out of room at (a column renamed in place), up to 16 times; then every
  object. An object no larger than before keeps what pass 2 read (one created again keeps it only when its columns are
  the same). Either way the dataset keeps what it held, lists what is new by
  name, and reports details missing. In pass 1, when the names of what is new do not fit beside what it holds (a new
  name's text is always new memory), the dataset is left as it was read before (skipped as `TOO_LARGE`, its earlier
  read kept) until there is room. A new dataset of a discovered project that does not fit stops the names pass for new
  datasets only: datasets the index already holds are still listed and read; details carried from a build stopped
  between its passes stay until a build's pass 2 reads them again. A
  read never swaps a dataset that holds details for one without them: only a dataset that holds none is kept without
  its columns (`CHILDREN_LEFT_OUT`). A read of one project or dataset (Refresh, or a project a search hit reveals)
  uses the billing and starred floors, whatever the project.
- **When memory runs out, the index says so.** The status counts the definitions left out for memory (`leftOut`) and
  the databases or datasets they belong to (`leftOutIn`; the server's own and the system objects are in none), apart
  from definitions only cut at their length and from turning `objectExplorer.search.definitions` off. The index line
  adds "N definitions left out (not enough index memory)", which keeps the line in view in Object
  Explorer's band; below it in the tab, and in the band's Search and index details, a note says a search inside
  definitions misses them and names the option to raise. The same note shows when children were left out, a database or
  dataset did not fit, or BigQuery projects were read by name only. The system objects are shared between servers: a
  set whose definitions were left out is read again by the next build that finds room above the names' reserve.
- **Changing the limit.** Main sends `explorer.index.setMemoryLimit` (a main-only control method, mirroring
  `results.setMemoryLimit`) at backend start and whenever `objectExplorer.search.memoryLimitMiB` changes, so the backend
  updates its budget, shares and `explorer.index.memory` immediately (and `explorer.index` still carries `memoryLimitMiB`
  as well). Raising it lets subsequent builds and due-mark room checks use the new room right away.
  With saving on, lowering the limit evicts cold-backed tiers immediately (lower tiers first, then least recently used names to stubs), and the Memory panel reports the shrink right away. When saving is off or no key store exists (store-less), BigQuery's memory floors apply and lowering the limit drops nothing until a server disconnects (the Memory panel can show above 100 % meanwhile).
- **Building inside the limit (`IndexShares`, `IndexBuildCoordinator`).** The limit is partitioned without special-case floors
  (since the minimum is 512 MiB): build allowance `min(limit / 4, 256 MiB)` (128 MiB at 512 MiB, 256 MiB at 1 GiB) with 16 MiB
  held back up front for pending details (112 MiB net at 512 MiB, 240 MiB at 1 GiB), interactive reserve `min(32 MiB, limit / 8)`
  (32 MiB), cold-scan scratch `min(16 MiB, limit / 16)` (16 MiB), and names cap
  `min(limit / 2, limit − buildAllowance − interactiveReserve − coldScanScratch − stubs − forced)` (up to 256 MiB at 512 MiB,
  512 MiB at 1 GiB). Interactive reserve and cold-scan scratch are held back together so builds, background loads and queued
  writes never use them.
  - **Reader shares, lending & outgrowing:** Active build readers share the net build allowance and lend unused share to
    whichever reader needs it, waiting only between units (never while a `SqlDataReader` or BigQuery page is open, so the
    120 s `DatabaseBudget` never runs down while waiting). When the whole net allowance is in use and a reader needs more while
    global room remains, the normal reader holding the most is abandoned, its charge returned, and its unit queued to run alone.
  - **Read alone:** One read-alone unit runs at a time across the whole service (not per connection), after its connection's
    other reads finish, bounded by `min(limit / 2, limit − reserve − scratch − pendingDetailsHoldBack − stubs − forced −
    unevictable − buildsInFlight − queuedWrites)`. It reserves encoding scratch in the write queue when starting, moves its
    finished charge to the queue without double-charging into `QueuedWriteBytes`, and holds the read-alone slot until its write
    commits, is refused, or is abandoned (or once put for `pendingPass2` / no store). A read-alone BigQuery pass-1 dataset
    larger than the write-queue cap is flushed alone while its slot is still held rather than entering `pendingPass2`. A unit
    larger than `limit / 2` even alone falls back to today's rules (definitions left out, then children, then `TOO_LARGE`),
    records `NeededBytes` in its sealed header, and receives a freshness due mark only once free retry room grows past that.
  - **Write-queue bound & `pendingPass2` batched flushes:** Queued writes and `pendingPass2` (including `pendingPass2`'s names)
    share a cap of `(allowance − 16 MiB) / 2` (56 MiB at 512 MiB, 120 MiB at 1 GiB); past that cap, `pendingPass2` flushes
    oldest first before any new unit waits. `pendingPass2` holds at most 100 datasets (pass 2's next window); older pass-1
    datasets flush in batches of up to 100 via `IndexStore.SaveBatch` using shared block transactions and one shared swap
    transaction (datasets refused by disk/bounds or whose turn is taken are handled alone), and any remaining `pendingPass2`
    datasets flush when the build stops, ends, or its connection closes.
  - **Charged build structures & zero-copy listing merge:** `BigQueryBulkDataset` charges streaming rows to the build allowance;
    `IndexStore.Save` streams `ReadOnlyMemory<byte>` listings without copying; SQL Server selective re-reads load Listing blocks
    alone via `IndexStore.LoadListing` and merge the two sorted listings directly through `SqlListingView` (stopping early once
    `Units` passes `SqlReloadPlan.MostReread`, checking `Worth` before loading cold parts), and `DatabaseReader.Seed` uses flat
    parent-offset CSR arrays and sorted binary-search id arrays charged to the build.
- **Per-tier accounting, recency ledger, and single admission queue (`IndexLedger`, `IndexAdmissionQueue`, `IndexNamesCapTracker`).**
  - **Names text accounting (`StringPool.NamesRefs`, `NamesTextBytes`):** Each pooled entry tracks `NamesRefs` beside `Refs`, incremented only by Names tiers (never by Children, Definitions, or forced `ResourceCatalog` sets), maintaining exact `NamesTextBytes` in O(1) on every acquire and release across reads, `IndexStore` loads, and legacy `IndexFile` loads.
  - **Per-tier structural charges (`DatabaseIndex.TierCharges`):** Each `DatabaseIndex` tracks structural bytes by tier — Names (entries, Names `Pooled` slots, dense `BigQueryFacts`, shard groups), Children (detail child entries, Children `Pooled` slots, `ObjectDetails`, BigQuery descriptions, and lazy `TableLookup` arrays), Definitions (Definition `Pooled` slots), and Listing (`Extra`) — reconciling identically with `Bytes` and `Bytes + LookupBytes` across reads, loads, reloads, and `Extra` discard.
  - **Recency ledger (`IndexLedger`):** Tracks held units and tiers under its own independent leaf lock (never nested with any index gate, `StringPool.gate`, or admission queue lock). Searches, SQL Server/BigQuery lookups, and loads stamp recency with lock-free `Interlocked` writes on a shared `IndexRecencyStamp` per logical store scope unit so recency reflects the most recent use across windows; `PickVictims` orders `(unit, tier)` candidates in strict least-recently-used order.
  - **Single admission queue (`IndexAdmissionQueue`):** Serializes room reservations with interactive requests ahead of background ones (FIFO within each), a 2 s background anti-starvation threshold, priority demotion (`DemoteToBackground`), interactive fast-path (blocked for background while an interactive request is queued), and a head-only eviction hook wired to strict-LRU tier eviction. Every release (`IndexBudget.Release`, `StringPool.Release`, build lease end, and `IndexReservation.Dispose`) routes freed bytes directly into the head's reservation (respecting `keepFree`), and head timeout or cancellation hands accumulated partial bytes to the next waiter (or returns them to the budget if none). The admission queue lock sits strictly below `StringPool.gate` (`State.Gate` → `ConnectionIndex.gate` → `DatabaseIndex.gate` → `ResourceCatalog.gate` → `StringPool.gate` → `IndexAdmissionQueue.gate`).
  - **Up-front reservations without hold-and-wait:** SQL Server completion, hover (`TsqlLanguageService`), and `language.lookup` (`EditorLookup`, SQL Server and BigQuery) wait for any initial build first and then reserve all cold tiers plus `TableLookup.BytesFor(names, children, foreignKeys)` for touched units in one admission reservation before acquiring any index gate or document lock (`LanguageServiceBroker` runs `TsqlLanguageService.PrepassAsync` outside `binding.Serial`, `document.Serial`, and `binding.Foreground`), consuming from that reservation inside `DatabaseIndex.Lookup` without waiting; `TsqlDiagnosticService` and unreserved callers take a non-blocking `TryTake` and fall back to scanning (`TableLookup.Scan*`). `ResourceCatalog` reserves room for resource definitions before acquiring `ResourceCatalog.gate`, returning unused bytes outside the gate on dedup, error, or abandonment.
  - **Editor lookups while parts load (`ObjectSearchService.Lookups.cs`, `EditorLookup.cs`, `TsqlLanguageService.cs`):**
    - `language.lookup`, `language.complete`, and `language.hover` run on the slotless `Lookup` lane (`language.hydrate` and `language.diagnostics` remain on `Metadata`) under bounded waiter caps: waiters coalesce onto an in-flight cold load covering the same `(unit, tier)`, at most 1 distinct cold load is waited on per connection, and at most 8 concurrent waiting requests run across the backend (requests past either cap answer `loading` immediately; timeouts answer `loading`, never `partial`, while the load finishes demoted to background priority).
    - Waiting `language.lookup` (BigQuery/SQL Server preview drawers, BigQuery hover and Go To Definition), SQL Server `language.hover`, and SQL Server `language.complete` carry an optional UUID `requestId` cancellable via `varia:language-cancel` (`LanguageRequests`); `language.lookup` and `language.hover` wait up to 8 s (clamped to remaining protocol deadline minus 500 ms), while SQL Server `language.complete` waits up to 300 ms before answering from hot tiers with `isIncomplete = true` (and index-free completion/hover sites skip waiting on an initial index build). Two-part BigQuery lists and three-part SQL Server lookups with `details: true` load cold Children; jumps with `details: true` never load or wait (answering hot descriptions and marking cold hits `partial`); cross-database SQL Server fuzzy FROM jumps scan hot Names only and mark `isIncomplete = true` when skipping cold databases or truncating at the 50-hit cap.
    - In the renderer, waiting lookups use a dedicated 2-slot counter outside `indexCompletionLimits.inFlight` (4), never steal `batchedJump`, never cache `loading` in `LookupCache` or `jumpCaches` (checking `cacheEpoch` at both `keepJumpCache` call sites), skip `language.hydrate` while `loading` (and un-record `error`/`throttled` outcomes and whole-request hydrate failures), map `loading` to loading health in `IntelliSensePopover`, report dataset-loading on BigQuery Go To Definition, render loading notes in BigQuery/SQL Server preview drawers, and end SQL completion and hover foreground/pending state immediately on Monaco cancellation.
    - SQL Server diagnostics lease hot tiers lazily inside `Analyze` without waiting, treat cold Names/Children as not checkable (`CanCheckObjects`/`CanCheckColumns`), use stub collation flags (`LookupDatabase.DottedI`/`CaseSensitive`) before any tier loads, report bounded `coldDatabases` (≤ 16) + `coldTruncated` + `coldCount` + `attachSequence`, trigger background cold loads only when `active: true` (decided at send time), and re-run on `explorer.index.changed` (`attached`) only for tabs whose last pass reported a matching cold database past `attachSequence` (capped per version/database/activation or `coldCount` when truncated, plus once per tab activation, preserving markers) while clearing BigQuery and SQL Server lookup caches without un-recording hydrate attempts.
  - **Names cap overage recorded in `Put`:** `ConnectionIndex.Put` never enforces or evicts the names cap inline (since four BigQuery paths call `Put` under `State.Gate`); `IndexNamesCapTracker` records `max(0, NamesStructuralBytes + NamesTextBytes − NamesCap)` under a tiny leaf lock for background enforcement.
- **Cache core: immutable leased tiers, stubs, split lookups, strict-LRU eviction, part loads, resource sets and BigQuery floors (`IndexTierSet.cs`, `ObjectSearchService.Eviction.cs`, `ObjectSearchService.Parts.cs`, `IndexChangedNotifier.cs`).**
  - **Immutable, leased sibling tiers & split lookups:** Names, Children, Definitions, and Listing are immutable sibling holds (`IndexTierHold`) owned by each `DatabaseIndex` (Listing is outside "fully hot"). Readers (`IndexSearch`, `IndexLookup`, `BigQueryLookup`, `EditorLookup`, `IndexStore` writes) take an `IndexTierLease` on the tiers they read and dispose leases outside `IndexStore.gate`. Eviction swaps a tier out in place under `DatabaseIndex.gate` (never through `Put`, so `Sink.Held` never saves a slimmed copy); detached texts return to `StringPool` (feeding the admission queue's head) and structural charges return to `IndexBudget` only when the last lease ends. Top-level name lookup lives in Names (`TableLookup.BuildNames`, finding tables/routines without Children); children and foreign-key arrays live in Children, dropped on Children eviction and rebuilt on first use after Children attaches.
  - **Compact stubs (`IndexStub`):** Every held unit keeps a ~300-byte stub (sync, read time, listing digest/sequence, collation flags `CaseSensitive`/`DottedI`, per-provider 64-bit `KindMask` covering 52 SQL Server kinds and 12 BigQuery kinds/variants, `HasDefinitions`, `HasDetailChildren`, `DefinitionsLeftOut`, BigQuery `AllWhole` and `RoomGatedWhole`, `LeftOutCause` bitmask, `NeededBytes`, `LastBytes`, and per-tier counts for `TableLookup.BytesFor`). `BigQueryLookup`'s dataset, project-state, jump, wave-3, and has-object paths read stubs directly.
  - **Strict-LRU eviction:** `ObjectSearchService.EvictionEnabled` (on by default) wires strict-LRU `(unit, tier)` eviction across connections (lower tiers before Names, skipping leased tiers, pinned predecessors, `pendingPass2`, and non-evictable parts with no saved copy) into `IndexAdmissionQueue.Evict`, enforces the names cap on a background task once gates are released, and evicts immediately when `explorer.index.setMemoryLimit` lowers the limit. `HydratedOnlyDatasets` are evictable as whole units and emit `explorer.index.changed` (`evicted`) so the renderer un-records their targets.
  - **Disk-copy-gone, off-gate notices, 10-minute re-offer, part loads, and deleted-cold-part rule:** Sweep push-outs, refusals, damaged blocks/files, and BigQuery DDL marks deliver notices after `State.Gate` and `IndexStore.gate` are released. Units whose disk copy is gone keep what they hold hot, all evictable (recording `LeftOutCause` in the stub); fully hot units are announced once to a new file after Clear, key reset, mode change, or first damaged-file replacement; refused fully hot copies at their slot's current version (not number-0, `pendingPass2`, or save-lost) are re-offered at most once every 10 minutes (`reoffer: true`, preserving `used_at`) when page-aware admission fits without pushing out any held unit. Cold parts load by generation on `Interactive` or `Background` reader pools through the charged load path (`SaveWhenHeld = false`), adopting newer generations whole (or dropping to stub if the swap does not fit), marking DDL-marked units, dropping epoch-fenced loads as `partial` without marking, and routing missing/hint/corrupt rows to the deleted-cold-part rule (whole server read via SQL scoped index or BigQuery's per-connection single-unit read coordinator only when disk room is predicted — or memory-only for `too_large` / store-given-up — free retry room exceeds `NeededBytes`, and at most once per 10 minutes per unit; `names_too_large` never re-reads on use).
  - **Clear and `explorer.index.changed`:** Clear bumps the store epoch, replaces the file, drops units that had cold parts or were past the names cap (keeping and re-announcing fully hot units when saving is on), and publishes `explorer.index.changed` (`invalidated`) immediately (`attached` and `evicted` coalesce per connection at most once per 500 ms, capped at 64 items + `truncated`, retrying unsent state on the 1 s memory timer until `ProtocolHost.Publish` accepts). Clear Saved Search Indexes confirms before deleting.
  - **Resource sets and BigQuery floors:** Released `ResourceSet`s are saved and reloaded from `IndexStore` when saving is on; with saving off they stay charged in memory for 10 minutes after last release before retiring. When saving and eviction are both enabled, BigQuery's memory floors fold into the cache; otherwise today's floors remain and new objects in a held dataset use the project's floor (never the one-step-lower floor reserved for already-held details).
  - **Eviction and structure-memory baseline (`--index-cache-core-bench`, 24-core Windows, Release):** Over 5,000 stored BigQuery datasets (16 objects each, 61.96 MiB total), bulk `EvictBytes` frees 50% (7,097 tier evictions, 30.98 MiB) in 135.8 ms (26,141 units/s, 228.2 MiB/s) and all 15,000 tiers to stubs (60.53 MiB) in 204.8 ms (24,411 units/s, 295.5 MiB/s); `EnforceNamesCap` evicts 2,501 units (30.26 MiB) in 16.9 ms (147,947 units/s); 500 interactive 64 KiB admission-head evictions complete with p50 1.12 ms / p95 3.74 ms / p99 5.22 ms. For two connections to one store scope share `StringPool` texts (0.00 MiB added by connection 2) while per-connection structures add **29.0%–30.3%** of two-connection total on SQL Server (200 dbs × 35 objs) and **40.3%–40.6%** on BigQuery (2,000 datasets × 16 objs, where `BigQueryFacts` is 54% of per-connection structures). Cross-connection immutable-tier sharing stays deferred out of the first cache lane while recording the D17 figures.
- **Rebuilds with cold parts, off-request-path `Apply`, details digest, and whole-project `Relist` marks (`ObjectSearchService.BigQueryApply.cs`, `IndexStore.Coordinator.cs`, `BigQueryIndex.cs`, `ObjectSearchService.BigQueryRefresh.cs`).**
  - **No rebuild from a partial unit:** Merges (SQL Server selective re-read loading cold Listing first and checking `Worth` before cold Names/Children/Definitions; BigQuery changed listing and pass 2), `Apply` (including `language.hydrate` for indexed datasets), and the 4 h background re-read load every cold part first through `EnsureAllPartsHotForRebuildAsync` and assert `EnsureNotPartialForRebuild` before rebuilding; when cold parts cannot all be made hot (room or deleted disk copy), they fall back to a whole read (recording `NeededBytes` and incrementing `RebuildWholeFallbacks`).
  - **Pass 1 stub/Names decisions & details digest:** BigQuery pass 1 decides "unchanged" from hot Names facts or `IndexStub` (`AllWhole`, `RoomGatedWhole` gated by `NeededBytes` vs `FreeRetryRoomBytes()`, matching definitions setting, and `droppedAt == 0`) before calling `BigQueryEntries.Known` or loading cold parts. Each detailed BigQuery object stores an 8-byte SHA-256 details digest (`BigQueryEntries.DetailsDigest`, over `SameDetails` fields after `FactChars`/`DefinitionChars` clipping, remapping 0 → 1, definitions-setting-aware, excluding table description) alongside `DetailFetch` (taken per batch of 64 in pass 2, per call in `Apply`/hydrate/4 h re-read, 0 for listed-only objects, with pre-configure store-less fetch numbers zeroed on save) and `Unconfirmed` / `PutBack` flags persisted in `BigQueryFacts`.
  - **Off-request-path coalesced `Apply`, lookup overlay, and `language.hydrate`:** `TableRead`, `RoutineRead`, and `language.hydrate` (for tracked/stub-only/cut/indexed datasets; external unindexed datasets keep `HydratedOnlyDatasets`) queue details into a bounded per-dataset pending set (1,000 objects / 16 MiB service-wide held back up front outside the write-queue cap; hydrate's own 200 objects / 2 MiB cap), coalesced 2 s after last detail (10 s max) and executed off the request path under the unit's write turn (`IndexStore.AcquireUnitTurnAsync` / `SaveUnderTurnAsync`) after waiting out running builds and reserving room without self-evicting the unit. Dropped details raise `droppedAt` in the unit slot and per-copy handles (cleared only by a full pass 2 or 4 h pass numbered strictly above it). Pending details are exposed immediately as a lookup overlay read by `BigQueryLookup` / `EditorLookup` (including kept hydrate details on `ChildrenLeftOut` cut datasets and re-created tables, which mark `Relist`); Properties (`bigquery.properties`) does not read it, as it always gets the object. `Hold` merges held-copy moved details and pending details before reading and uses `ChangeStamp` to re-queue concurrent moves without blocking `Put`; slower BigQuery saves below `slot.Applied` merge newer details via `MergeBelowApplied`.
  - **4 h re-read and detail lookups:** The 4 h sweep reads hot Names and facts only (skipping cold Children/Definitions when digests match), gets `Unconfirmed`/`PutBack`/`TextLeftOut` objects without a room gate, and applies changed passes directly under the unit's write turn. Detail-carrying `language.lookup` requests load cold Children through the bounded async lookup path above (jumps with `details` never load or wait). `Ctrl+Shift+R` scoped refreshes work with cold parts across SQL Server and BigQuery (dataset and project-only scopes running `Spread`). Whole-project BigQuery DDL marks keep stored rows and cold parts, spreading into `State.Relist` instead of `State.Stale`. `ObjectSearchService.EvictionEnabled` is now `true` by default.
  - **Rebuild fallback baseline (`--index-rebuild-bench`, 512 MiB limit, Release):** Synthesized 300,000-entry SQL Server database (7.3 MiB, 112 MiB net build allowance): cold-part load from stub-only attaches in 99 ms (15.2 MiB budget used, 0 fallbacks) under open room and falls back cleanly (`Partial`, 61 ms, 1 fallback) when free room is pinned to 8 MiB. Largest fake BigQuery dataset (20,000 tables × 10 cols, 220,001 entries, 8.9 MiB): off-request-path `Apply` from stub-only loads cold parts, merges, and commits in 408 ms (0 fallbacks) under open room and records `droppedAt` + 1 fallback cleanly when pinned to 8 MiB free.
- The editor metadata costs 13 bytes per typed column, parameter or function, 14 per index or key,
  5 per key column and 16 per type. With the SQL Server extension a typed entry costs 19 bytes and a key
  costs 15, plus pooled collation strings and their text slots. The details belong to the
  [Children tier](search-index.md#tiers).
- A database's first editor lookup builds its lookup arrays (names, children by parent, and foreign keys by the table
  they reference, 4 bytes per entry and per such foreign key), charged until its read is replaced or dropped; where the
  budget cannot take them (for a BigQuery dataset, above its names floor), lookups scan the table instead. The Memory
  panel counts them with the records, walking the index again once they are built.
- A database that does not fit with its children is read again without columns, indexes, statistics and parameters
  (status: `CHILDREN_LEFT_OUT`); one that still does not fit is skipped as `TOO_LARGE`. A read that runs out of room
  cancels its batch at once.

### Index layout

Each unit's table (`ObjectTable`) is laid out by the tiers the saved index loads and drops apart
([search-index.md](search-index.md) has the design):

- **Names** (`[0, NamesCount)`): every entry but the detail children, so tables, views, routines, types, keys,
  constraints and DML triggers, with the dataset's own entry first for BigQuery. **Children**: the detail children after
  them (columns, indexes, statistics, parameters, a BigQuery table's columns, `IndexTiers.DetailChild`), with everything
  in `ObjectDetails` and BigQuery's descriptions. **Definitions**: every entry's definition. Each part keeps the order it
  was read in, and an owner is always a Names entry.
- The texts are in three ranges: those a Names entry or fact names, then those only Children names, then those only
  Definitions names. A text both lower tiers name, and no name does, is held once in each lower range, each slot with its
  own pool reference and a charged slot of its own (the pool holds the string once). A table loaded from the saved index has
  its texts in their tiers' ranges too, as a fresh read does (`TextsTiered`).
- **BigQuery's facts** are one 64-byte slot per Names entry (`BigQueryFactSlot`, nothing the collector follows): created,
  rows, bytes and listed (-1 for none), one flags byte (detailed, whole, columns cut, stale, text left out, unconfirmed,
  put back), a details digest, the last detail fetch, and partitioning, clustering and a routine's signature as ids
  into the table's texts. The array is charged at its real size (a 24-byte header and a slot for each Names entry, the
  dataset's own included) as names, and those three texts are pooled and charged as names, so values such as
  `DAY on _PARTITIONTIME` are held once. Table and column descriptions are the Children tier's: charged as details, and
  a dataset read without its columns keeps none.
- Each provider numbers its own kinds within one 64-bit mask (`IndexTiers.KindBit`): SQL Server's 62, and BigQuery's
  8 with its 4 subtype variants (`bqTable:snapshot` and the like) each a bit of their own. A check fails when either
  outgrows 64.
- What the Names tier costs, measured by `--index-names-bench` (records, text slots, pooled names and BigQuery's facts):
  about 173 bytes an object on a 300,000-object SQL Server database named as applications name objects, and 210 to
  225 bytes on fake BigQuery projects with every name distinct; a date-sharded group adds its prefix and first and last
  shard names (about 490 bytes an object where every table is one). Half of the default 512 MiB limit holds about 1.5M
  SQL Server objects, 1.2M BigQuery objects, or 0.55M date-sharded groups.
- The store's page size is 16 KiB, measured by `--index-page-size-bench` on Windows with Defender (a 1.67 GiB store of
  1 MiB sealed blocks with one scope's 125 MiB of child names spread through it): 238 MiB/s written, the child-name
  scan in 65 to 69 ms, whole-unit block reads at 1.5 GiB/s, and about 240 KiB of WAL for a 500-row `unit_use` batch.
  4 KiB writes 30% and reads 30% slower; 32 KiB gains 3 to 7%.
- What one large database read whole charges, measured by `--index-allowance-bench`: the 300,000-object bench
  database with all 230,001 definitions charges at most 171.7 MiB at the default 512 MiB limit.

### Limits

| Limit | Value |
|---|---|
| Memory across all connections (past it, a database is kept without its children, or skipped as `TOO_LARGE`) | 512 MiB by default, 512 to 16,384 MiB (`objectExplorer.search.memoryLimitMiB`) |
| Memory definitions leave free for names | 1/4 of the limit (128 MiB) |
| Memory a BigQuery index's names, records and lookup arrays leave free | 3/8 of the limit (192 MiB) |
| Memory the billing and starred projects' details leave free | 7/16 of the limit (224 MiB) |
| Memory discovered projects' details leave free | 1/2 of the limit (256 MiB) |
| Characters kept per definition (longer ones are cut and marked) | 1,000,000 |
| Databases read at once | 2 |
| Time per database | 120 s |
| Search text | 1,000 UTF-16 code units |
| Kinds one search may name | 64 |
| Hits per search (default 200) | 1,000 |
| Skipped databases reported | 256 |
| Time per search | 5 s |
| Regex time per match | 2 s |
| Words in a Fuzzy Match search (more match exactly only) | 8 |
| Characters per Fuzzy Match word (a longer word: exactly only) | 64 |
| Matches counted per definition | 999 |
| Preview length | 160 characters |

## Saved index

Every part of an index is saved to disk as soon as it has been read, so that an index need not be read from its server
again after a restart. A BigQuery connection reads its saved index back at once ([Reloading a BigQuery
index](#reloading-a-bigquery-index)); a SQL Server connection reads a saved database back only after a check against the
server says it is unchanged, or reads again only what changed ([Reloading a SQL Server
index](#reloading-a-sql-server-index)).

- **What is saved.** Units of an index: a SQL Server database's read, a server's own objects, SQL Server Agent's
  objects, SSIS Catalog's objects (`IndexUnitKind.Ssis`), a BigQuery dataset's read, or a shared set of system objects. Every unit is a row of one SQLite database,
  `index-<n>.db` in the per-machine cache `SearchIndex` folder (`%LOCALAPPDATA%\Varia\SearchIndex` on Windows,
  `~/Library/Caches/Varia/SearchIndex` on macOS, `$XDG_CACHE_HOME/varia/SearchIndex` or `~/.cache/varia/SearchIndex` on
  Linux when using the default profile, or `SearchIndex` inside the custom user-data directory when overridden;
  `search-index-key.json` stays in the user-data directory and any unlocked legacy `userData/SearchIndex` folder is
  cleaned up on first run), with its sections (names,
  the listing, children, definitions) in sealed blocks beside it. A save writes the unit's blocks under a new generation
  and then makes it current in one statement, so a crash or a stop leaves the earlier generation or none; what a crash
  leaves of an unfinished one is deleted when the store next opens. The whole index is saved, definitions included,
  compressed. One backend writes the store at a time, under `SearchIndex/store.lock`.
- **Platforms.** The store's SQLite engine ships with Varia. On Linux it needs glibc 2.34 or later: on older systems
  (RHEL and AlmaLinux 8, Debian 11, Ubuntu 20.04) the engine does not load, nothing is saved, and the Memory panel's
  Saved on disk line says so (Where it shows, below).
- **Encryption.** Every block and every unit's header is AES-256-GCM under keys derived from a 32-byte key that Varia makes on first use and keeps only in the operating
  system's key store form: the key's ciphertext (DPAPI on Windows, the Keychain on macOS, the Secret Service or KWallet
  on Linux) in `search-index-key.json` in the user data folder. Only the main process reads it and hands it to the
  backend in memory; the window never sees the key or the folder. Each unit's every save takes a new random salt, and a
  block's position (its unit, generation, section and number) is bound into its seal, so no block can be moved or cut
  short unnoticed. If the key store is reset so the ciphertext no longer opens, or the file no longer parses, that file
  is set aside, a new key is made, and the store written under the old key is deleted and started afresh. The index line and the Memory panel then say, for the rest of the run, that the saved indexes
  were reset because their key could no longer be read: a key store that refused to decrypt for a while looks the same,
  since the system does not say why. When the key store no longer opened it, the file set aside
  (`search-index-key.json.invalid-<id>.json`, beside it) can be restored by hand while Varia is closed: delete the new
  `search-index-key.json`, then rename the one set aside to that name. That brings back the key, for a key store that
  opens it again, but not the indexes already deleted, which the next builds save again. A file set aside because it did
  not parse cannot be restored: it would only be set aside again.
- **No key store.** Where no system keyring is detected (Linux without GNOME Keyring or KWallet, or a window manager
  Chromium does not auto-detect — start Varia with `--password-store=gnome-libsecret` or `--password-store=kwallet6`
  to select one), nothing is saved, and Options says so beside the settings. A keyring that is there but not reachable yet (locked, or a prompt nobody has answered)
  is not taken for none: nothing is saved or deleted meanwhile, and Varia asks it again a little later. Nor does
  anything happen to the saved index before Varia has read its settings, or while one of the three was reset because
  `settings.json` could not be read. **Save index unencrypted when there is no key
  store** opts in to saving in clear text there: the names of your servers' objects and the text of their procedures,
  functions and views are then readable by any program or person that can read your files. Passwords, connection
  strings and tokens are never part of an index. Unencrypted blocks carry a SHA-256 against damage only. Turning the
  option off again, or a key store coming back, deletes the unencrypted store. With the option off, an encrypted store
  found while there is no key store is kept, for when the key store is back. With it on, an encrypted store found then
  is deleted and the index is saved again in clear text, so a key store that answers only on some launches means a
  rebuild at each change.
- **Whose unit it is.** A unit's row id and its scope are keyed hashes, never a server's, database's, project's,
  dataset's, login's or principal's name, so the database's clear columns (how many units, their sizes, their block
  counts, and when each was saved and used) say nothing about your servers.
  - SQL Server: the server as it names itself (`SERVERPROPERTY('ServerName')`) and the account that signed in (its
    SID, or an Entra account's tenant and object ids). Two connection profiles that reach one server as one login share
    its saved units; another login, whose view of the catalog is its own, never does. A contained database user, and any
    connection to Azure SQL Database (where a connection sees the catalog from one database), also counts the database
    it opened. A connection whose server name or account the connect probe could not establish saves nothing.
  - BigQuery: the verified principal alone. A dataset's saved unit is shared by every connection of that principal,
    whatever its billing project.
  - The shared system objects: their own fingerprint (version, edition, and what the login sees of them).
  - Two servers that report the same name and are signed in to with the same SID (`sa` on two containers with one host
    name, say) count as one: each one's build overwrites the other's saved units.
- **What is saved, and what is not.**

  | Read | Saved |
  |---|---|
  | A database, the server's objects, Agent's objects or SSIS Catalog's objects, read whole | Yes, replacing the unit's earlier save |
  | A database kept without its children (`CHILDREN_LEFT_OUT`), or read with definitions off | Yes; the unit's header says what it lacks, so it is never taken for a whole read |
  | A read with definitions left out for memory | Yes, with the count of what was left out |
  | A read that failed part way (kept because nothing was held before) | No; an earlier save of the unit stays as it is |
  | A database skipped (`TOO_LARGE`, `TIMEOUT`, an error) | Nothing new; an earlier save stays |
  | A database the server no longer lists, while its index holds it | Its saved unit is deleted (one not held this session stays saved) |
  | A BigQuery dataset after its names are listed (pass 1) | Yes; its header says how many objects' details are still to read |
  | The same dataset once its details are read (pass 2) | Yes, in its place; it counts details that failed or were left out for memory, and whether the listing was cut. Each object's own facts say whether its details are whole |
  | A dataset DDL marked stale | Its saved unit is deleted at once, and saved again by the build that reads it afterwards. A read begun before the DDL is not saved by any connection of the principal, whichever of them ran it and whether or not it indexes the project; DDL that may have touched any dataset of a project keeps the project's stored rows and cold parts, re-lists its datasets via `Relist`, and re-reads only datasets whose listing changed |
  | A dataset its project no longer lists | Its saved unit is deleted, whether the index holds it or it was not loaded |
  | A dataset a listing finds as it was saved, with nothing left to read | Nothing new; the unit is marked used |
  | A project that left what this connection indexes (no longer starred, or filtered) | Its saved units stay for the principal's other connections |

- **Saving never waits on anything else.** One writer thread writes the store, a unit's blocks in short batches at
  low priority, so a search or a load never waits behind a large save. A unit read
  again while its save is queued is written once, as the newest read, and a newer read stops an older write of the same
  unit. A disconnect frees the index's memory at once: the write in progress finishes, and what was still queued is not
  written, since the queue never keeps alive what the index memory limit no longer counts (the next build saves it). A
  read the index replaces or drops is withdrawn from the queue the same way. A deletion (a database the server stopped
  listing, DDL) goes ahead of any queued save. A backend stop cancels the write in progress and writes nothing more, but
  still does the deletions queued. What an index already holds when saving starts
  (a connection restored at startup may build before the app has told the backend where the saved index lives; saving
  turned on again; a new key) is saved then, without a rebuild.
- **Bounds and the disk cache.** **Saved Index Disk Limit** (`objectExplorer.search.diskLimitMiB`, 2,048 MiB by default,
  64 to 262,144) bounds both the sealed payload (stored bytes of current generations plus writes in flight and blocks
  waiting for deferred delete) and the database's pages in use (`(page_count − freelist_count) × page_size`, which
  includes B-tree slack and fragmentation from random 32-byte unit ids; the `-wal` file sits outside the limit and is
  truncated to 32 MiB on idle checkpoints).
  - **Use tracking.** A part load, a search hit, or a lookup marks its unit used; the backend batches used unit ids and
    writes their `used_at` timestamps into `unit_use` in one transaction at most every 30 seconds (only when something was
    used, and only for units that have a row) and flushes them on shutdown inside the 1-second close bound. A save sets
    `used_at` to its own time so a just-written unit counts as used (re-offers preserve recorded `used_at`).
  - **The sweep.** When a save would exceed the limit, admission first deletes the blocks already waiting for deletion (in
    the deferred path's bounded steps) and measures again; admission and the sweep apply the same test. If it still does not
    fit, one short transaction on the writer thread decides what leaves (joining connected sources' held unit ids from an
    in-memory temp table, never SQL parameters, and holding write turns until commit):
    1. unheld units unused for 30 days (by the later of `used_at` and `saved_at`, including hint rows) are removed
       outright with their `unit_use` rows (also run at open, after the orphan pass, where use rows no unit row has are
       pruned too);
    2. unheld live units are pushed out to hint rows (keeping `last_bytes`, flags, and numbers), least recently used first;
    3. held live units unused for 10 minutes are pushed out to hint rows, least recently used first (re-offers never push
       out held units).
    Blocks of removed generations go to the deferred batched delete path (admission deletes them before its next try),
    `PRAGMA incremental_vacuum(128)` returns freed pages in small steps on the background lane, and an idle
    `PRAGMA wal_checkpoint(TRUNCATE)` shrinks the `.db` and `-wal` files once no reader slice is in flight.
  - **Refused saves and flags.** If everything on disk was used in the last 10 minutes, the save is refused for disk space
    without pushing out live units; its row turns into a hint row in the same transaction (for number-0 reads, only where
    no row exists), and its hot parts become evictable (recording `DiskSpace` in its stub). A unit larger than the disk limit by
    itself is flagged `too_large` on its first refused write; a unit whose `names_bytes` exceeds half the largest **Index
    memory limit** (8 GiB) is refused with its own `names_too_large` flag. While either flag stands, ordinary saves and
    age-based freshness checks skip the unit and the index line counts it as unverified; only `Ctrl+Shift+R` (or Object
    Explorer's Refresh) or a DDL mark's one read retries it (clearing the mark when refused, while keeping the flag); an
    automatic scoped BigQuery read, such as a project just starred, does not (an explicit refresh's `explorer.index` request
    carries `refresh`). Both flags clear on a successful
    save, 30-day removal, or a new file (Clear, key reset, mode change, damaged-file replacement); `too_large` also clears
    when **Saved Index Disk Limit** grows, while `names_too_large` does not. Lowering the limit deletes nothing already
    saved until the next save sweeps.
  - **Measured cache behavior (`--index-cache-bench`, 16 KiB pages):** On a 2 GiB store (`512` random 32-byte units,
    `2,056.06 MiB` stored, `2,062.25 MiB` pages in use / file size, `128` held units), removing `128` expired and `128`
    unheld LRU units (~1 GiB) took `5.32 ms` for the sweep transaction, `59.68 ms` total (`0.19 ms` p50, `0.30 ms` p95)
    across `256` deferred delete batches, `3.09 s` total (`3.23 ms` p50, `27.86 ms` p95) across `516`
    `incremental_vacuum(128)` steps, and `11.30 ms` for idle `TRUNCATE` (shrinking the file from `2,062.25 MiB` to
    `1,031.91 MiB`, `0` freelist pages, `0 MiB` WAL). Over a simulated 24-hour day of churn (~`576 MiB` turnover against a
    `128 MiB` limit: `265` saves, `72` push-outs, `0` refusals, `117` vacuum steps, `94` truncates), peak pages in use stayed
    at `127.48 MiB` (peak `.db` `129.16 MiB` while freelist awaited vacuum, peak WAL `11.25 MiB`), and final pages in use
    and `.db` file size settled at `127.47 MiB` (`99.6%` of the limit, `0 MiB` WAL).
- **Files in the folder.** Only `index-<n>.db` with its `-wal`, `-shm` and `-journal`, `store.lock`, and
  `damaged-index.db` (below) with its `-wal`, `-shm` and `-journal` are the store's. The store itself makes one `-journal`:
  an empty `index-<n+1>.db-journal` when a store file it deletes stays (another program holds it), so the next open starts
  above it. Each is checked to be a regular file, never a link, before it is opened or deleted, and nothing else
  in the folder is touched, except development builds' files: their `.vidx` units, the `.vidx.<hex>.tmp` files their
  saves wrote first, and the `RF<hex>.TMP` files those saves could leave, each a regular file, are deleted once, when the
  store first opens in a session. The store opens the highest `n`.
- **Two Varias on one profile.** Only one backend holds the store. Another (a second Varia, or a restarted backend
  while its predecessor still closes) waits up to 15 seconds and otherwise runs without saving, trying again every 30
  seconds; the Memory panel's Saved on disk line says the saved index is paused meanwhile. A build or reload that
  starts while it waits waits too (within its own budget), so it loads what was saved rather than reading it again.
- **Damage.** A store file that fails its checks at open, or that the database engine reports as damaged while it is
  used, is moved aside as `damaged-index.db` (replacing an earlier one) and a new store is made; the indexes in memory
  stay and are saved again. A block that fails authentication while it is read drops only its unit's saved copy, which
  that unit's next build saves again. A second damaged file in one session leaves saving off until Varia restarts:
  neither a Clear nor a change in Options turns it back on, and Varia keeps the folder's lock until it exits. So does a
  write the store must not lose that still fails after a few tries (a number reservation, a BigQuery DDL mark's hint), and a
  Clear, a key reset or a change between encrypted and unencrypted whose old file can't be closed within a second. A Clear,
  a key reset, a change between encrypted and unencrypted and turning saving off each delete `damaged-index.db` too.
- **Turning it off.** **Save index between sessions** (`objectExplorer.search.saveIndex`, on by default) off stops
  saving and deletes the store file, and any store files left behind are deleted again at the next start and when Varia
  exits. All three settings apply at once, without a restart.
- **Clear Saved Search Indexes** (the command palette) first asks: "Saved indexes are deleted. Indexes in memory are
  rebuilt from the server, as on a first connect; a large BigQuery project makes many calls." (Cancel is the default.) It
  then deletes the store file (rather than its rows, so freed pages keep
  nothing) and starts an empty one under the next number, reporting how many units it held. Units with cold parts or
  past the names cap are dropped from memory; fully hot units stay and are announced to the new file, and connected
  indexed sources clear their lookup/jump caches and rebuild from the server (`explorer.index.changed` `invalidated`).
  A file another program holds open (a scanner, a backup tool) is deleted once it is let go
  (tried again about once a minute) or at the next open; the new store is made anyway. Before the backend has been told where the saved index lives (Varia is
  waiting for its settings or for the key store), or while another Varia holds the store, it says so and deletes nothing.
  A key reset and a change between encrypted and unencrypted start the store over the same way.
- **Deletions while nothing is saved.** A database the server stops listing, or BigQuery DDL, while the store does not
  save (just after start, while the key store has not answered, without a key store) is remembered, and its unit
  deleted once the store saves again in that session.
- **Where it shows.** The Memory panel's Search Indexer row has a **Saved on disk** line: the saved units and their
  size against the limit, its state (Encrypted, Not encrypted (your choice in Options), Off in Options, Off: this system has no
  key store, Unavailable when the folder cannot be used, Paused while another process uses it, Off until restart
  after a second damaged file, a write that kept failing or an old file that could not be closed (Damage, above), or Off when the database engine did not load (Platforms, above)),
  a second line showing stored bytes, pages in use, and the database file's size while saving ([status-bar-memory.md](status-bar-memory.md)),
  and below it that the saved indexes were reset when a new key was made
  this run (Encryption, above).

### Reloading a BigQuery index

A BigQuery project can hold thousands of datasets and hundreds of thousands of objects, whose details cost one
`tables.get` or `routines.get` each. So a BigQuery connection's first full build loads what its principal saved before it
makes any call, and its listings then check it:

- **Searchable at once.** The saved datasets of the billing project, then of the starred projects, then (with all
  accessible projects indexed) of every other project are loaded one by one and searchable as each lands, before the
  first listing. Discovery then drops the projects it no longer finds, as it drops ones read this session (their saved
  units stay). While the build checks them, the index line, in the Search Objects tab and in Object Explorer's band, ends with
  "Index saved 2 h ago, checking." (the oldest dataset loaded that no listing has checked yet). A build that ends
  without checking some of them (a project whose listing failed) says "saved 2 h ago, not checked", and the line stays
  in view.
- **What a listing costs.** Each dataset is listed again (`tables.list`, `routines.list`, `models.list`), as every build
  lists it. Only an object that is new, created again (its creation time changed), or a routine or model whose last
  change moved, has its details read; the rest keep the details the saved unit held. A dataset whose saved unit says details were
  still to read, failed or were left out for memory reads those objects' details alone. A listing that finds the dataset
  as its unit was saved (the same objects, creation times and changes, and nothing left to read) leaves the loaded read
  as it is and only marks the unit used, so an unchanged dataset is never written again; a changed one is saved in its
  place. A dataset its project no longer lists has its saved unit deleted, loaded or not.
- **Tiered startup and memory.** On connect (when eviction is enabled, the default), startup loads only the **Names** tier
  (leaving **Children** and **Definitions** cold on disk for on-demand editor lookups and cold search), using the store's
  two-step startup protocol: when the scope's total `names_bytes` fits the global Names cap's remaining room, inline
  `unit_names` blocks load under one startup reservation; when the scope exceeds remaining Names cap room, headers load first,
  units are ordered by **billing project → starred projects → discovered projects**, then recency (`used_at` desc),
  `unit_names` blocks are fetched in batches of 256 only for the fitting prefix (re-reading a unit's row if its generation
  was replaced mid-startup), and units past the prefix stay lightweight **stubs** (192 B, never decrypted or unpacked). Pass 1
  decides unchanged datasets directly from hot Names facts or compact stubs without loading cold parts and without the
  pre-tiering discovered-dataset reload cliff. Pass 2 shares the global build allowance through `IndexBuildCoordinator`,
  loading any cold parts strictly before entering the coordinator (no hold-and-wait on admission), reserving a fair share
  above the dataset's details floor, accounting transient fetched details so concurrent readers lend share or outgrow to the
  single read-alone slot, and never violating the interactive reserve or cold-scan scratch. With eviction disabled, startup
  falls back to whole-unit loads under BigQuery's memory floors.
- **Stale marks win.** A dataset DDL from any of the principal's connections marked stale is never loaded: its saved unit
  is replaced by a mark, and the build reads it whole. Nor is one whose newer save or deletion is still queued. A held dataset
  (loaded or read) that DDL from any of the principal's connections marks stale afterwards is read whole by its next
  listing.
- **Failures are values.** A saved unit that does not open (damaged, another key, another version's format), or does not
  load (memory), is counted and its dataset read from BigQuery as if nothing were saved; the build never fails for one.
- **In-place changes.** A change that keeps an object's creation time, such as `ALTER TABLE ... ADD COLUMN` run outside
  Varia or a view's text patched in place, is not seen by a listing. It is seen when the object's details are read
  anyway or by the background re-read ([Freshness](#freshness)), or at once with Object Explorer's Refresh. DDL run from
  Varia's query tabs marks the dataset stale and is seen.
- **When.** Once per connection, at its first full build while the saved index can be read. A build that starts before
  the app has told the backend where the saved index lives (just after start) loads nothing, and a build stopped while
  it loads leaves the rest; the connection's next full build loads them.

### Reloading a SQL Server index

A saved SQL Server database is never searchable before the server has confirmed it. A connection's first build checks each
database it would read, before reading it, in up to three steps of constant catalog SQL that a login able to read the
database's catalog can run:

- **Fingerprint.** One row: the database's identity (its id, creation time, Service Broker GUID, collation and
  containment) and the count, latest change and summed SHA-256 hashes of its objects (each with its name, schema, type,
  owner, the `microsoft_database_tools_support` property and its statistics), users, roles, schemas and their owners,
  keys and the rest of what the index names, user types (a type created again under its name counts as changed), DDL
  triggers and plan guides; and a hash of the login's permissions there: the principals of its token (its user,
  `public`, its Windows and Entra groups and every nested role), what is granted or denied to them, its effective
  database permissions, and its effective server permissions where the server's own objects are read in master (not for
  a contained database user or on Azure SQL Database). Another database under the same name (dropped and created again,
  restored over it, or its containment changed) is read whole, as is a unit saved with another **Index module
  definitions** or children setting, or one with no fingerprint this version reads. Permissions that changed read the
  database whole too, on sessions that sign in again. The fingerprint reads committed catalog rows (it waits on DDL still
  open). It counts only what the login may see, so DDL on objects hidden from it re-reads nothing; a login that reads
  through db_datareader alone sees tables, views and synonyms but no procedure, function or sequence, and no definition,
  and a database-wide DENY VIEW DEFINITION hides every object of the database (the shared system objects stay). The live checks hold this on SQL Server 2017, 2019, 2022
  and 2025 ([testing.md](testing.md#version-matrix)).
- **Post-read check.** A read is saved with its fingerprint only when one taken after it is the same and the read
  matches the committed catalog: the summed hashes of the objects it holds (kept and read again) are the fingerprint's,
  and the rows it read of plan guides, columns, indexes, parameters, index and foreign key columns and definitions number
  what the catalog holds now, with the same text lengths on a selective re-read (a whole read compares counts only; see
  [Cost of the checks](#cost-of-the-checks)). Otherwise it is saved with none, and the next build reads it whole. So DDL
  that another session ran in a transaction while the database was read, on objects, columns, indexes, parameters, keys,
  plan guides or definitions, and rolled back before the check, is not saved as verified. A module's definition under such DDL is locked against the read, which waits and then reads the database
  whole; tables, columns and indexes are not locked, so the check is what keeps their uncommitted rows out.
- **Unchanged (tiered startup).** A full build pre-lists the scope's saved units once under the two-step startup protocol:
  when the scope's `names_bytes` exceeds the global Names cap's remaining room, headers load alone, databases are ordered by
  **open query tabs' active databases (and home database) first, then recency (`used_at` desc)**, and `unit_names` blocks
  are fetched only for the fitting prefix (re-reading a unit's row if its generation was replaced mid-startup). After each
  database's fingerprint matches, it is held with **Names** hot (or **stub-only** past the cap, never opening or decrypting
  blocks), leaving **Children**, **Definitions**, and **Listing** cold on disk for on-demand editor lookups and cold search;
  nothing else is read from the server and its unit is not written again, only marked used. A database or shared resource set
  saved with definitions left out for memory is evaluated from its sealed header and `NeededBytes` under the admission rule
  (`FreeRetryRoomBytes(NamesReserveBytes)` counting evictable tiers) and read whole once room above the reserve covers it.
- **Changed.** Otherwise the build lists the database's objects (each id, parent, last change and the same 8-byte hash
  the fingerprint sums) and compares them with the list saved with the unit. Only new and changed objects, a changed
  child's parent, the tables whose foreign keys reference a table read again, the history table of a current table read
  again, and their children and definitions are read again; dropped ones are dropped, and the rest keep what the unit
  held. The unit is then saved in place. A database is read whole instead when the objects to read again (the changed
  ones with their children) number more than 20,000, or more than 256 and more than a quarter of its objects; when its
  saved unit left definitions or children out for memory; or when its compatibility level is below 130 (the selective read
  needs `OPENJSON`), or when it has more objects than a listing holds (about 1.2 million). Table types are always read
  again whole.
- **Failures are values.** A fingerprint, listing or selective read that fails, is denied or takes too long (15 seconds
  for the fingerprint, a third of the database's read budget for the listing and selective read) reads the database whole as if nothing were saved; a saved unit that does not open or does not load
  is read whole too. Each is counted, and the build never fails for one.
- **When.** At a connection's first build of a database, while the index holds nothing for it. A database already held
  (read or loaded this session) is checked the same way, from the read held in memory, when DDL marks it or a search
  finds it due ([Freshness](#freshness)). The server's own objects and SQL Server Agent's jobs are each one cheap read,
  so they are always read from the server.
- **Token age.** A grant or an owner changed outside Varia is seen at the database's next check. A role membership
  change is seen at the next check where the read enters the database from another (on SQL Server and Managed Instance,
  every database but master and a contained user's own), which reads the login's roles as they are; on Azure SQL
  Database, in master and in a contained user's own database it is seen as a group change is. The Windows or Microsoft Entra groups a session signed in with are fixed for its life, so the index's pooled sessions are closed when they come back to the pool more than 15
  minutes old: a group change is seen within about two checks, about 30 minutes, and Refresh, Ctrl+Shift+R and Rebuild
  Search Index sign in again first, so they see it at once (a database a running full build has already read is seen at its next check). Both
  wait for the client's own sign-in to know the change: a renewed Kerberos ticket or Windows logon, or a new Entra token.
  A full build signs in again before it reads; a check that finds a permissions change clears the server's pools once
  (on Azure SQL Database, that database's own).
- **What the fingerprint misses.** A rolled-back change that keeps every count and length the post-read check compares
  (a whole read compares counts only), or one to what it does not count: a schema, principal, type, assembly,
  certificate, asymmetric or symmetric key or other named object, or a database DDL trigger read without definitions; server permissions of a contained database user or on Azure SQL Database, which
  are not hashed; and a change whose hashes collide (each row's hash is the first 8 bytes of its SHA-256). Since a check
  uses the same fingerprint, each is seen only when the database is read whole: Rebuild Search Index, which signs in
  again first. Checked live on SQL Server 2017 to 2025 ([testing.md](testing.md#version-matrix)) and by hand on 2016
  before a release.

| Limit | Value |
|---|---|
| Disk space (bounds SQLite pages in use; `-wal` outside limit; default kept at 2 GiB after measurement: holds 2,132 SQL Server DBs / 852,800 defs scanned in ~7–8 s or 5,000 BigQuery datasets in ~57 MiB scanned in ~0.1 s, with 1 GiB sweep in ~65 ms) | 2,048 MiB by default, 64 to 262,144 MiB (`objectExplorer.search.diskLimitMiB`) |
| One unit's names (a save past it is refused) | 8 GiB, half the largest index memory limit |
| One block | about 256 KiB of names, at most 4 MiB of anything else |

### Cost of the checks

Measured with `dotnet run --project backend/Varia.Backend.Tests -c Release -- --index-verify-bench <server>
<database> [runs]` on a database of 300,000 indexed objects (210,000 modules, 1.2 GB of definitions) on SQL Server 2025, warm,
each against the 15-second fingerprint budget:

| Statement | Time |
|---|---|
| Fingerprint | 1.3 s |
| Listing | 0.8 s |
| Post-read counts of a whole read | 1.0 s (1.6 s with the fingerprint after the read) |
| Post-read counts and lengths of a whole read | 7.5 s |
| Post-read counts and lengths of a selective re-read of 1,000 objects | 0.1 s |
| Shared system objects' fingerprint | 16 ms |

Summing the lengths of a whole read's texts too would add about 6.5 s (reading each off-row definition's first page), past
the 1-second bar the check is held to, so a whole read compares counts only. Counting definitions does not test them for NULL:
testing a definition reads it, so the batch and the check both count every module row, and the reader skips NULL ones.

## Freshness

An index is kept current while connected by checks, each of a unit (a database, the server's own objects, a dataset)
and each far cheaper than reading it again. Nothing runs on a timer in the window: checks happen when the index is used,
and BigQuery's background re-read is scheduled by the backend.

- **DDL from Varia (SQL Server).** A query tab's script that may change objects (a word such as `CREATE`, `ALTER`,
  `DROP`, `EXEC`, `GRANT`, `RENAME`, `COMMIT` or a system procedure, or `SELECT ... INTO` a table, outside strings,
  quoted names and comments) marks, once it has run, each database current when it ran DDL (where it started, then each
  `USE`'s; a `USE` alone marks nothing), each database a three-part name in such a statement names (`OtherDb.dbo.T`,
  `OtherDb..T`; never a four-part linked-server name), and each a procedure call names (`OtherDb.dbo.sp_rename`, the
  extended-property procedures, and `OtherDb.sys.sp_executesql`, whose text runs there whatever it says). Database DDL
  (`CREATE`, `ALTER`, `DROP`, `RESTORE DATABASE`) marks the database it names and the
  server's own objects, so the next check lists the databases again (`sp_rename` with `'DATABASE'` and `sp_renamedb` mark the server's own objects, and the list finds the new name); one whose database is not in the text
  (`RESTORE DATABASE @name`, `sp_attach_db`) marks every database. DDL of the server's own objects (logins, server roles
  and audits, endpoints, credentials, server triggers) and the procedures for linked servers, logins and Agent mark the
  server's own objects and Agent's. Bracketed and quoted names are names (`[My.Db].dbo.T` names `My.Db`, `[a]]b]` is
  `a]b`), and a name the index holds or listed only in another case is matched without case (both, if two differ only
  by case). A procedure named first in a batch runs as `EXEC` would, and counts as a call.
  Where the scan may not follow the session (after `IF`, `ELSE`, `WHILE`, `GOTO`, `RETURN`, a block or `SET NOEXEC` (or `PARSEONLY`, `FMTONLY`, `SHOWPLAN_*`), and in a
  later batch than a `USE`, since a `USE` that fails ends only its own batch), DDL marks every database the script has
  been in; a loop or a repeated batch (`GO 2`) marks them all once anything changed. Only a line's own `GO` separates
  batches. The database the session ended in is marked too when the scan did not follow it there, and a script over a
  million characters marks where it started and ended and the server's own objects. Object actions and Table Designer mark their object's database; an
  action on a database marks it and the server's own objects. A mark is free: nothing is read until the index is next
  used. A script that only reads or writes rows marks nothing.
- **Two connections with one SQL Server login.** When a Search Objects tab finds a newer copy of a database
  on disk, it reports the change and requests a check of that database even if it was checked recently.
  The check verifies the new copy against SQL Server before using it. The tab then repeats your search.
  In **All servers**, only the affected connection searches again.
- **Check on use.** A search that uses a unit last checked more than 15 minutes ago (SQL Server) or an hour ago
  (BigQuery) marks it due. On SQL Server whole-server searches, due-by-age databases are prioritized — databases with
  search hits first, then databases open in active query tabs, then those checked longest ago — and capped at 20
  due-by-age databases per check cycle so large multi-database servers bound background fingerprint load and advance
  fairly across subsequent searches; single-database searches, DDL marks, and explicit Refresh are never capped, and
  excluded `AUTO_CLOSE` / `SINGLE_USER` databases are never marked due by age. The search answers from what is held, and
  the window asks one check for each new mark (a query's result, a search's status and a build's status name the
  newest), so marks set while no window searched are checked at the next search, run or build.
- **What a check does.** On SQL Server it lists the databases again (new ones since the last full build are read whole,
  dropped ones leave) and verifies each marked or due database by its fingerprint: unchanged, the read is kept; changed,
  only what changed is read again, as a reload does ([Reloading a SQL Server index](#reloading-a-sql-server-index)); a
  read with no fingerprint (saved with none, or the saved index is off, so none was taken) is read whole. A marked
  server reads its own objects, Agent's and SSIS Catalog's again. On BigQuery each due dataset is listed again (three free list calls)
  and only objects new, created again or changed get their details read; a dataset DDL marked is read whole.
- **Refresh.** On SQL Server, Object Explorer's Refresh checks its node's database whatever its age, and Refresh on the
  server node checks the server, Agent, SSIS Catalog and every database. Each signs in again first (on Azure SQL Database, only to the
  refreshed database), so a role just granted is seen. Rebuild Search Index signs in again and reads everything whole. BigQuery's
  Refresh re-reads its project or dataset ([BigQuery](#bigquery)).
- **Failures are values.** A fingerprint that fails, is denied or takes too long keeps the held read searchable and its
  mark. That mark is not asked again at once: the database is checked at its next mark, Refresh, or the first search
  15 minutes after the mark (or the failed check), which renumbers it so the window asks again. A database or dataset
  found gone takes its marks with it. A full build stops a running check; a check never stops a full build. The window that runs a
  build asks its checks after it; a check asked while a build runs answers at once, and what it was asked for is checked
  by that build, or asked again 15 minutes on. DDL that lands while a check reads keeps its mark for the next check.
- **Details read anyway (BigQuery).** An object's details read for Properties, Peek or the details pane replace what
  the index holds of it when they differ (its columns, text, partitioning, clustering or signature; never only its
  size), and its dataset is saved again.
- **Background re-read (BigQuery).** After a connection's first full build, the backend gets each held object's details
  again, the dataset whose details are oldest first, once they are 4 hours old: one call at a time, 2 seconds apart (at
  most 1,800 an hour), each under the principal's rate limiter like any metadata call, at most 1,000 objects of a
  dataset a pass (a larger dataset's passes go on from where the last stopped, and its details count as re-read once
  they reach its end), giving up a pass after 3 failed calls in a row. It pauses while any build or check of the connection
  runs, and stops when the connection closes. A dataset whose objects changed is held and saved again; an object gone
  (expired or dropped since the listing) is no failed call: it marks its dataset due, whose next search lists it again,
  and the pass goes on past it. Gone objects between failed calls neither count toward the 3 nor break the run, and 3
  gone in a row also stop the pass (the dataset itself may be gone).
- **What is missed until a check.** DDL run outside Varia (another tool, a job, a deployment) is seen at the next due
  search (one of every database, for the server's own objects and Agent's) or Refresh; so is DDL a Varia script runs
  where its scan cannot see it (inside dynamic SQL's text, or a procedure that changes another database). On BigQuery an in-place change is seen at the next background pass over its dataset, or when its
  details are read. What the fingerprint misses ([Reloading a SQL Server index](#reloading-a-sql-server-index)) is seen
  only by Rebuild Search Index.
- **Where it shows.** The index line, in the Search Objects tab and in Object Explorer's band, shows stub-only units past
  the names cap ("N databases/datasets searched on disk"), units whose disk copy was lost or refused and that have parts
  left out with their causes (disk space, larger than saved index disk limit, saved index damaged, names too large),
  store-level states ("saved index is in use elsewhere", "saved index is damaged", "saved index folder cannot hold it"),
  and how fresh the index is: "saved 2 h ago" or "read 5 min ago" (the oldest unit; saved when it came from the saved
  index), then "checked just now" (the unit checked longest ago), "checking", or "2 databases may have changed" (marked
  or due and not yet checked; the server's own objects are checked with them but not counted; a BigQuery dataset counts
  once however it is marked, and a project marked whole counts once for all its datasets), and "1 database/dataset not
  verified" (a SQL Server read with no fingerprint while the saved index is on, or a unit flagged `too_large` /
  `names_too_large` on disk on either SQL Server or BigQuery; BigQuery datasets loaded from disk and not yet listed still
  say "saved … ago, not checked"). When any unit hit the disk limit (`diskSpace` or `diskLimit`), a note below the line
  (and in the band's Search and index details popover) suggests raising **Saved Index Disk Limit** with a link straight
  to that setting in Options. The line's tooltip gives the times on your clock. Ages are worked out when the line is
  drawn. The band keeps the line in view while checking, while something may have changed, while something is not
  verified, when any unit has parts left out or was refused for disk space, when the store is in a problem state, and,
  for the rest of the run, once the saved indexes were reset (Encryption, under Saved index). An All servers search's
  line says shared store states and key resets once, after the servers.

| Limit | Value |
|---|---|
| SQL Server database checked on use after | 15 minutes |
| SQL Server due-by-age databases per whole-server check cycle | 20 (hit and active-tab databases first) |
| BigQuery dataset checked on use after | 1 hour |
| BigQuery details re-read after | 4 hours |
| Background re-read pace | 1 call at a time, 2 s apart |
| Objects a background pass gets | 1,000 a dataset |
| Script length scanned for DDL | 1,000,000 characters |

## Searching

- **Match Case.** Off by default; matching is ordinal and ignores case.
- **Wildcards.** Without regex, `*` is any characters on one line and `?` one character; the rest is literal. A search
  matches anywhere in a name, so `Cust*` and `Cust` find the same; under Match Whole Word an outer `*` matches the rest of
  the identifier (`Cust*` finds `Customers`). An internal star can stretch to the word boundary, so `Order*Id` finds `OrderIdArchiveId`.
- **Dots.** A name search with a dot matches the qualified name `database.schema.name` (a child's
  `database.schema.parent.name`) with a dot at each end. `.Sales` and `Sales.` find schema `Sales` and its contents
  (`.Sales` also finds names starting `Sales`, such as `dbo.SalesOrders`); `AppData.dbo.Orders` finds that table in
  AppData only; `PartialSchema*.Orders` finds `Orders` in every schema starting `PartialSchema`. Only the
  schema-qualified part is marked. A regex matches the bare name first and then `schema.name` (or `schema.parent.name`),
  whether or not the pattern contains a literal `.`.
- **Match Whole Word.** No identifier character (letter, digit, `_`, `@`, `#`, `$`) on either side. A regex may stretch
  to the word's end to get there (`Order.*?Id` finds `OrderIdArchiveId`).
- **Use Regular Expression.** .NET's `NonBacktracking` engine (linear time). Lookarounds and backreferences are refused
  with a message.
- **Ignore Object Declaration.** On by default when searching definitions (`ignoreDeclaration: true`; disabled in Names
  scope while preserving its setting). Skips only the declared object's own name span in a T-SQL module's leading
  `CREATE [OR ALTER] | ALTER <kind> <name>` header (views, procedures, functions, triggers, rules, defaults and security
  policies) across both hot and cold searches, match counts and previews, so searching for `[vw].[Sales]` in definitions
  finds callers instead of matching `CREATE VIEW [vw].[Sales]` itself. Leading comments, self-recursive body calls,
  trigger `ON [table]` targets, parameter types, `WITH SCHEMABINDING` / `EXECUTE AS` clauses, non-module expressions
  (constraints, computed columns, plan guides), and explicit DDL queries starting before the name (such as `CREATE VIEW
  [vw].[Sales]`) all remain searchable. Turn it off to include the declaration header name in definition matches.
- **Scope.** All (names and definitions), Names or Definitions.
- **Object types.** SQL Server chips: Tables, Views, Columns, Procedures, Functions, Parameters, Triggers, Keys and Indexes,
  Schemas, Types, Security, Agent Jobs, Job Steps, Schedules, Alerts, Operators & More, SSIS Packages, SSIS Catalog, Other.
  Several can be on; All Types turns them off. Each indexed kind is under exactly one
  chip (`searchTypes` in `src/shared/explorer/search.ts`); the search sends the chosen kinds as `kinds`.
- **Narrow panes.** Chips that do not fit one line wait behind "+n more" (outlined when a hidden chip is on); when even
  the scope does not fit, Scope and chips become one Filters button ("Filters: Names, Columns").
- **Ranking.** Exact name matches, then name prefixes, other name matches, Fuzzy Match's approximate ones (every word
  found but not together, then within edits, then by sound, each by fewest edits), then definition-only matches. A dotted
  search counts the schema-qualified name (`dbo.Orders` matches `dbo.Orders` exactly, `dbo.Orders.id` by prefix). Within
  a group, by database then name.
- **Definition hits** show the line, a preview with the visible portion of the match marked, and how many more matches the definition has.
  Where the line is too long, the text after the match gives way first, then the start of the text before it, so the match stays in view.
- **During a build** a search answers from what the index holds so far and runs again when the build ends, keeping the
  selected hit (so Enter in Object Explorer's box continues from it) and the scroll position.

### Fuzzy Match

The toggle after Use Regular Expression (`match: 'fuzzy'`). Names also match approximately, below every exact hit:
`custmer adress` finds `Sales.CustomerAddress`, `fone` finds `PhoneNumber`.

- The search and each name split into words at punctuation, camelCase (`orderLines`), the end of a capital run
  (`XMLParser`: `XML`, `Parser`) and digits, so prefixes such as `usp_` are words. Searches containing `*` or `?` match
  strictly as wildcards (keeping wildcard ordering and anchoring) rather than approximately.
- Every search word must find a name word, in any order (two search words may share one), that:
  - equals it or starts with it;
  - is within one edit (3 to 5 letters) or two (6 or more), a neighbour swap counting one; 1 to 2 letter words must be
    exact, 3 to 5 letter words need the right first letter, and only a word of 4 or more letters may be a typo of a
    longer word's start;
  - or, for 4 or more letters, sounds like it (as a longer word's start only when its key has 4 or more codes, so
    `store` does not find `String`).
- Numbers match only exactly or as a prefix (`Sales2019` does not find `Sales2018`).
- A single word is also compared with the whole name run together (`custmeraddres`).
- Match Case applies to approximate matches too (wrong-case words and phonetic fallbacks are skipped when Match Case is
  on). Definitions always match exactly.
- Under Match Whole Word a word must match a whole word, never a prefix (it may be a typo of one: `order` finds
  `Orders`).
- With a dot, words before the last dot match the schema's (and a child's parent's) words, the rest the name's; with two
  or more dots (such as `database.schema.name` or `project.dataset.table`), the database or project is included too.
- An approximate hit marks the span from its first to last matched word with a dotted underline.
- Not with Use Regular Expression: the toggle is disabled while Regex is on (keeping its setting), and a request asking
  for both is refused.
- **Sound key** (`FuzzyName.Phonetic`, Metaphone-style): silent initial letters dropped, a leading vowel kept and later
  vowels dropped, alike letters share a code (`c`/`k`/`q`, `ph`/`f`/`v`, `z`/soft `c`, soft `g` as `j`, `sh`/`ch`/`tio`,
  `th`, `d` as `t`), so `Kustomer` and `Customer` share `KSTMR`.
- **Cost.** Computed per search, so no index memory; bounded by the 5 s budget and Stop. A search sorts at most 20,000
  candidates; past that a better hit replaces the worst (approximate hits never push out exact ones) and the rest are only
  counted. Once the budget passes, a definition hit shows the matches counted so far (`uncounted`: "+N+ more", or "more
  not counted") and an unbuilt name hit shows no definition match; only such hits make the result partial.

## Using a hit

- **Reveal.** Clicking a hit in Object Explorer's box, double-clicking one in the tab, or Enter on either, reveals it in
  Object Explorer: the tree walks down from the server, expanding each node (database, nested folders such as
  Programmability › Functions, a trigger's table or view) and loading a folder's later pages until the row arrives, past
  the node budget, then selects and scrolls to it. A database is looked for under Databases, then System Databases (the
  other way round for master, model and msdb).
- **When a reveal fails** the status says why: the listing failed, a filter hides the row, the folder stopped at its
  100,000-item cap (filter it by name), or the object is gone. Stop in Object Explorer, another reveal, collapsing a node
  on the path (or Collapse All past the server node) or losing the server ends it, so a folder you collapse stays
  collapsed.

### A hit's menu

`search.hit.context` is Object Explorer's menu for the hit's object, loaded in the tree or not: Reveal in Object
Explorer; Select Top N Rows on a table or view; Modify on a T-SQL module; Script … as, titled and greyed per kind as in
the tree; and Copy. Its commands read the hit's own selection keys (`CommandArgs.state`, from `selectionContextOf`),
never the tree's. Rename, Delete and Properties need the tree's row: reveal the hit first.

**Copy** has four forms:

| Form | Result |
| --- | --- |
| Name (Ctrl+C on a hit) | The name as stored. |
| Schema-Qualified Name | Schema, a child's parent and name joined with dots, bracketing only parts that are not regular identifiers or are reserved keywords (`dbo.[Order Details].UnitPrice`). Only for objects in a schema. |
| Fully Qualified Name (Ctrl+Shift+C) | The same with the database first (`AppData.dbo.[Order Details].UnitPrice`). Only for objects in a schema. |
| Bracketed Name | Every part bracketed, `]` doubled as QUOTENAME does (`[AppData].[dbo].[Orders]`); a login, database or database user is its name alone, bracketed. |

### The details pane

`SearchDetails` and `SearchDetailsService` show the tab's selected hit. Name, type and place (database, schema, a
child's parent) show at once; reads start once the selection has rested 80 ms.

- Tables, views, procedures and functions are read as Peek reads them (`PeekService.read`): properties (`explorer.peek`)
  in a strip, and the definition (module text from `sys.sql_modules`, or a table's Script As CREATE script from Peek's
  cache, so an unchanged table starts no SMO job). Other kinds Script As can write (a trigger, an index, a login…) show
  their CREATE script; others say they have no definition.
- A definition hit's matched line is marked and scrolled a third of the way into view: the index's line for a module's
  text, else the script line holding the match's preview nearest that line. Tabs in the SQL match the spaces shown in the preview.
- Tables and views also show Columns: Peek's Columns list, which comes with the properties (no read of its own), as a card
  grid with Peek's columns (Name, Type, Nullable, Key, Identity, Computed, Default, Definition) that selects, sorts and
  copies as a results grid does. Up to 1,024 columns are listed; a note says when there are more.
- BigQuery hits read only `bigquery.properties` (`tables.get`, or `routines.get` for a routine), which is free: the facts in
  the strip (location, description, labels, rows, sizes, partitioning, clustering, created and changed), a view's or
  materialized view's text or a routine's body as the definition, and a table's Columns (Name, Type, Description: up to
  1,000 columns and nested fields by path, descriptions cut at 1,024 characters). A table's CREATE statement comes from
  a billed `INFORMATION_SCHEMA.TABLES` query, so selecting a table never reads it: Show CREATE Statement runs its free
  estimate, then the cost prompts, then the read under the cap they set (as Script As does). Models, datasets and columns
  show their place only.
- Header: Script to New Query, Refresh (never takes a kept script) and Hide. The Details pane button beside the result
  count hides and shows it in every tab. A hidden pane reads nothing; a new hit, closed tab, hidden pane or lost server
  cancels the reads. Object Explorer's own search has no details pane.

## All servers

- **Where.** Only the tab's server picker offers *All servers*. Search Objects from the palette, View or the toolbar
  opens on All servers when more than one server is connected; from a server's or database's menu, on that server. On
  All servers, Rebuild Search Index rebuilds every server's index.
- **The picker** (`ServerPicker`, a WAI-ARIA select-only combobox themed like the menus) shows each server's connection
  colour (or `connection.default`), environment tag and result count ("…" while searching), and *All servers* the total,
  from answers the tab already has. Keys: ↓, ↑, Enter, Space, Alt+↓ open; Home/End open at the first/last option;
  letters type ahead (repeat to cycle); Enter, Space, Alt+↑ choose; Tab chooses and moves on; Escape or a click outside
  closes unchosen.
- **How.** The renderer sends one `explorer.search` per connected server at once (`ObjectSearchService`, `searchAll`)
  and shows each server's group as it lands, in Object Explorer's order; a slow server holds back only its own group
  ("searching…"), and the selection stays on its server's hit. Each server has its own hit limit. Every server gets an
  index if it has none while indexing on connect is on. When a server's build ends or a server connects, only that
  server is asked again and merged in (its group keeps its previous answer meanwhile). A server that disconnects drops
  out, named in the summary.
- **Results.** Each server's hits are a list "Results on *server*" under a collapsible header: colour, name,
  environment tag (red PROD for Production) and its results or why it has none (indexing, an error, a regular
  expression that took too long there), with "… *n* more" when the cap cut it short. Every hit starts with its kind's badge (T tables, V views,
  P procedures and triggers, F functions, C columns; `searchKind.*` theme keys; "?" for an unknown kind, shown as an
  Object in details and not revealable) and ends with its path. A pattern that is not valid is the same on every server:
  the summary says so once, the box is marked invalid, and no headers show.
- **Keys.** The list is one tab stop, roving to a header while focused, walked as a tree grid: ↑ and ↓ move through
  headers and shown hits (↑ on a group's first hit reaches its header); ← on a hit goes to its header; ← and → on a
  header collapse and expand (→ on an expanded header goes to its first hit); Page keys, Home and End walk the hits. A
  group collapsing on the selected hit passes the selection to the next shown hit. A hit's Reveal, menu, Copy and
  details act on its own server.
- **Summary.** Servers, total results, slowest server's time, and servers still searching or indexing, unsearchable or
  disconnected. The index line counts every server's index and names each that leaves objects out (skipped databases,
  server objects or SQL Server Agent objects skipped, names only, definitions left out for memory, no index, a failed
  build), with the [memory note](#memory) below it when any server's index ran short.

## BigQuery

A BigQuery connection has an index of its own, searched in every way above (the box, the tab, the header's Search and All
servers, which spans SQL Server and BigQuery connections together). It lives under the same budget, of which it may use
only a part so that SQL Server's definitions keep their room ([Memory](#memory)), and is built and
dropped the same way, from BigQuery's free metadata calls only: no job runs and nothing is billed.

- **Three prioritized waves.** Every build reads free REST metadata through the principal's shared limiter (each method
  paced at BigQuery's per-user rate; docs/bigquery.md, Rate limiter), so the billing project finishes first and
  interactive Object Explorer / Properties calls stay responsive:
  1. **Billing project (names + details).** Lists the billing project's datasets (`datasets.list`), then its objects
     (`tables.list`, `routines.list`, `models.list`, 32 datasets at a time), then reads details (`tables.get` for
     columns, nested STRUCT fields by path such as `address.city`, descriptions, partitioning, clustering, rows, size and
     view text, and `routines.get` for routine bodies and signatures, 64 at a time; or the opt-in billed bulk path).
  2. **Starred and discovered projects (names).** When Options › SQL Server Object Explorer › Commands › Index all
     accessible BigQuery projects (`objectExplorer.search.bigQueryAccessibleProjects`, on by default) is on, a full build calls
     `projects.list` (up to `objectExplorer.search.bigQueryMaxProjects`, default 500, configurable 1–5,000, sorted
     deterministically) and combines the user's starred projects with all
     discovered accessible projects. It lists their datasets (16 projects at a time) and objects (32 datasets at a
     time), swapping each dataset into the index immediately so every table, view, routine, model and dataset across all
     accessible projects becomes searchable within seconds.
  3. **Starred, then discovered projects (details).** Reads `tables.get` and `routines.get` (64 at a time) for starred
     projects first, then discovered projects, swapping each dataset as it finishes. Once less than half the memory
     limit is free (discovered projects' floor, [Memory](#memory)), pass 2 stops early for the remaining discovered
     projects (recording them as names only) while keeping Wave 1 and Wave 2 intact; the billing and starred projects'
     details go on until 7/16 is free (3/8 for a dataset that already holds details), after which a dataset that holds
     no details keeps its names without its columns and one that does keeps what it held.
  The status says "Discovering accessible BigQuery projects…", then "Indexing N of M datasets", then "Reading details of
  N of M objects"; the finished index line reports the project count when more than one project is indexed. The status
  bar names the pass the same way ("Listing BigQuery datasets N / M", "Reading BigQuery object details N / M"). While wave
  2 is still listing projects, more datasets can join the total, so it reads "~M" (Search Objects says "about M"). While
  BigQuery is refusing calls for its rate limit, the status bar adds "(rate limited)" and Search Objects adds a sentence
  saying so. Refused calls wait and retry, so the build slows down. A call still has its own 30 s, so only a long throttle
  turns into skipped datasets or missing details. Builds that count different things (SQL Server databases and BigQuery objects, say) are not added
  together; the status bar then shows "Indexing objects on N servers…".
- **Projects.** Starred projects (managed per verified BigQuery principal in Object Explorer) are always indexed with
  details — including public or dataset-ACL projects such as `bigquery-public-data` that `projects.list` does not return.
  Turning off `objectExplorer.search.bigQueryAccessibleProjects` limits indexing to the billing project and starred
  projects.
- **Short-lived tables.** A table `tables.list` says was made to expire less than 24 hours after it was created (a driver's
  result table, a dbt temporary table; any kind, views and snapshots too) is left out of Search Objects and GoogleSQL
  completion while Options › SQL Server Object Explorer › Commands › Leave out short-lived BigQuery tables
  (`objectExplorer.search.bigQuerySkipShortLived`) is on, as it is by default. The rule reads only the listing's creation and
  expiration times, never the clock and never partition expiration, so such tables coming and going leave their dataset's
  listing unchanged and it is not read again. Object Explorer still lists them, Refresh does not bring them back while the
  setting is on, and their details read by Properties or a completion's fetch are not added to an indexed dataset either.
  Such a read of a table held in memory with its dataset's names (re-created or altered to be short-lived) marks the dataset
  to be listed again; when that dataset is held cold, only on disk, as a stub, cut or dropped, nothing is marked and the
  table stays until the dataset's next listing, like other DDL outside Varia ([Freshness](#freshness)). The index
  line counts them ("N short-lived tables left out", per dataset as each was last listed), and an empty search says such
  tables are left out. The setting is one value for the whole backend, sent with each build: a change applies to each
  dataset at its next listing.
  Tables you make with DDL run in a query tab (a successful `CREATE` or `ALTER` statement, a script's too, whose job names
  the table as its DDL target, outside a session's `_` dataset) still complete in that connection's editors: bare when their
  dataset is the default dataset, and after `dataset.` or `project.dataset.`. They complete by name only (no columns,
  preview, hover detail, definition or Search Objects hit), from the listings the index makes anyway, until they expire, a
  `DROP` in a query tab, a listing that no longer names them, a day and five minutes after the DDL, or the connection
  closing; they do not survive a restart. Copy Table, `LOAD DATA` (alone or in a script; its job names no DDL target) and
  DDL run anywhere else are not included, and another connection, even of the same account, does not see them. A
  connection keeps at most 256.
- **Sharded tables.** Tables whose names end in a valid date (`events_20260101`, `events_20260102`, …), two or more with
  the same prefix, are one entry, the newest shard, whose row names the shard count and date range (short-lived shards left
  out first). Its schema is read once.
- **Refresh.** A rebuild lists everything again, prunes projects no longer accessible (when discovery succeeded and was
  not cut), and reuses what an earlier read knew about an object whose creation time (and, for routines and models, last
  change) is unchanged, since `tables.list` reports no change time. Refresh on a project or dataset in Object Explorer
  re-reads that project or dataset whole (including starred, discovered and session projects), starring a project reads
  that project, Refresh on a node below a dataset reads that dataset, and Refresh on the connection's node rebuilds
  everything.
  DDL run from a query tab (CREATE, ALTER, DROP, UNDROP, and LOAD DATA, which can create a table or change its schema; not row
  access policies, search or vector indexes, reservations or project options, which change nothing the index lists)
  marks the datasets it changed stale, read from the job: a statement's target (its table, routine or dataset), and for a
  script each DDL statement's entry in the child listing the run reads anyway, so marking adds no call; a statement whose entry
  names no target (a script's LOAD DATA, whose destination the listing leaves out) is read with jobs.get in the background, up
  to 32 a script. DDL whose target cannot be read, and a script whose statements could not be listed, mark the default
  dataset; when there is none, or the listing was cut short, the
  whole billing project is marked, and its next stale read lists its datasets again and re-reads each. Temp tables and
  functions live in the session's or script's anonymous `_` dataset, which no index lists, so they mark nothing. A run that
  does not finish in its request (Stop, a lost connection, a tab closed or a run left attached) is followed in the background
  with jobs.get, every 5 s at first and backing off to once a minute, at most 64 jobs at a time, until BigQuery reports it done,
  then marked the same way (it gives up after 10 failed reads in a row); text with no word of such a statement (for a re-attached run, the job's own text) is not
  followed. Every mark is free REST metadata, never a query. Marks carry a number: a query's result (`indexStale`), a search's
  index status and a build's status (`staleMark`) name the newest, and the renderer asks one stale-only build for each new
  number, so a mark set after its tab closed is read at the next search, run or build; a dataset (or a project marked whole)
  whose read failed keeps its mark and is asked again by the first search an hour after the read was tried (once no build runs), as a SQL Server
  database's is 15 minutes on, whether or not the index holds it yet (a dataset just created does not). A stale-only build that failed, or was cancelled other than by Stop, is asked
  again at the next hint; one you Stop waits for a newer mark. Marked datasets are re-read whole, or by a build already running
  when it reaches them. A dataset DDL names in a starred or discovered project is marked like any other, and one in a project the index does
  not read is not marked; only the whole-project mark (targets unknown) is the billing project's alone. A refresh
  asked while a build runs waits for it; after a rebuild fails, only another rebuild runs.
- **Failures.** On the billing project and starred projects, any project or dataset listing failure is reported as a skip
  with BigQuery's reason (`PERMISSION_DENIED`, `NOT_FOUND`, `TIMEOUT`, `QUOTA`, `API_DISABLED`, …). On auto-discovered
  projects, `API_DISABLED`, `PERMISSION_DENIED` and `NOT_FOUND` on `datasets.list` are silently ignored so non-BigQuery
  GCP projects do not pollute the skip list, while operational failures (`TIMEOUT`, `QUOTA`, `AUTH_EXPIRED`,
  `CONNECTION_LOST`, `TOO_LARGE`) and a VPC Service Controls refusal (off the network: the project keeps what earlier
  builds read) still report. A dataset whose objects' details could not all be read keeps their names
  and is counted as "details missing". Each metadata call has 30 s. A dataset dropped since its last read leaves the index
  without a skip.
- **Limits** (`objectSearchLimits.bigQuery`, `BigQueryIndexLimits`): up to 500 discovered projects by default (configurable
  1–5,000 via `objectExplorer.search.bigQueryMaxProjects`), 16 projects and 32 datasets listed at once, 64 detail reads at
  once, 200 starred projects, 500 pages of 1,000 per listing, 10,000 columns per table, and 1,024 characters of each
  column description or routine signature. What a listing or a details pass has read stays outside the budget until its
  dataset is held, so it is bounded too. Only 4 listings across all builds go past their first page at once. Pass 2 admits
  datasets while the objects they read add up to at most 4,096; a larger dataset reads alone.

### Billed bulk index

Options › Text Editor › GoogleSQL › General › Read the search index's details with billed INFORMATION_SCHEMA queries
(`textEditor.googleSql.bulkIndex`, off by default) replaces most of pass 2's per-object calls for the billing project and
starred projects with three region-scoped queries per location, which is faster for projects with thousands of objects
(auto-discovered projects always use free REST calls so enabling bulk indexing never bills scans across an entire org):

- `INFORMATION_SCHEMA.COLUMN_FIELD_PATHS` joined with `COLUMNS` and `TABLES` (columns and nested fields with types,
  descriptions, order and nullability, and whether a table is a clone or snapshot), `VIEWS` (view text) and `ROUTINES`
  (routine bodies). With definitions off (`objectExplorer.search.definitions`), only the column query runs.
- **Cost.** BigQuery bills each query at least 10 MiB for every INFORMATION_SCHEMA view it reads (the column query reads
  three) and never answers them from cache. So a full build first asks `bigquery.indexEstimate`: the locations of the
  billing project's and starred projects' datasets, up to 64, each query dry-run free, each counted as every view's floor
  plus its bytes. The estimate then goes through the same cost prompts as
  Execute, which ask only above the cost threshold or when the estimate may be low. The estimate shown is the build's
  budget: a location's queries run one at a time, each capped at what is left of the budget less the later queries'
  floors (or at the connection's or Options' maximum bytes billed, Query Execution › BigQuery › Cost, when lower). The
  whole cap leaves the budget when the query starts, and only once it is done, finished or failed, does what it did not
  bill (its cap less BigQuery's billed bytes for the job) return; when that cannot be read, the whole cap stays charged.
  So the build never bills more than the estimate. A query over its cap fails without being billed, and a location the
  rest of the budget or the cap cannot cover is not started; either way its datasets are read with the free calls. The
  status says "Estimating the billed INFORMATION_SCHEMA read of the index's details…" meanwhile; Stop, a newer build or
  a disconnect ends it.
- **The same entries.** The rows fill exactly the entries pass 2's `tables.get` and `routines.get` would (the offline
  checks compare them), with the same limits. Objects the rows do not cover still use the free calls: materialized
  views' text, routines without a body, objects dropped or created again after the listing (or not yet in
  INFORMATION_SCHEMA), and every dataset in a location whose queries failed, and a dataset whose rows pass 8 million
  characters. Bulk-read objects carry no row count, size, partitioning, clustering, routine signature or last change in
  the index (a table's hit shows its creation date); the details pane reads those live.
- **When it runs.** Only full builds (indexing on connect, Rebuild Search Index, Refresh on the connection's node); a
  refresh of a project, dataset or DDL change uses the free calls. A declined prompt or a failed estimate builds with
  the free calls only. The next build reads bulk-read objects again rather than reuse them. The index line says
  how many locations were read with INFORMATION_SCHEMA, and when a location's read failed (with BigQuery's reason), that
  its details were read with free calls instead.
- **SQL.** The text is constant but for the region qualifier (`` `project`.`region-us` ``), which `BqNames.RegionPath`
  builds from a checked project and location; there are no other values. The offline lint renders every template.

Searching and hits:

- **Kinds.** Datasets, tables, views, materialized views, external tables, routines, models and columns. Tables,
  Views, Columns and Procedures are shared with SQL Server's chips; Materialized Views, External Tables, Snapshots,
  Clones, Routines, Table Functions, Models and Datasets show when a BigQuery connection is searched. Each server is sent
  only its own engine's kinds; a server none of the chosen types apply to answers no hits. A clone in a project read by
  name only is listed as a table (only its details say it is a clone).
- **Names and definitions.** Name search covers dataset, object and column names (a column by its field path); definition
  search covers view and materialized view text and routine bodies. Opening Search Objects from a BigQuery project or
  dataset node scopes the tab to that project or dataset with a removable chip; switching servers or choosing All servers
  clears the scope so mixed SQL Server and BigQuery searches work together.
- **A hit's row** shows its name without the dataset, and the project, dataset and folder, then a column's type or a
  sharded table's shards. Reveal walks project › dataset › folder › object (a column through its table and the record
  columns above it); if the hit's project is not yet in Object Explorer, Reveal adds it for the current session (unstarred)
  before walking to the object.
- **Its menu** has New Query (a GoogleSQL query tab on the hit's connection, in its dataset when that is in the billing
  project), Preview Rows (tables), Script As and Copy (Name, and Fully Qualified Name: the backtick-quoted path). The
  details pane shows its free facts, a view's text or a routine's body, and a table's columns ([The details
  pane](#the-details-pane)).

## Protocol

`explorer.index` (no deadline, cancellable, droppable `explorer.index.progress` EVENTs with `{ done, total, objects }`, and
BigQuery's `phase` — `projects`, `names` or `details` — and, from a full build (`full`), `savedAt` while datasets loaded from
the saved index are unchecked,
relayed only to the requesting window, at most 4 a second) and `explorer.search` (15 s) run on the explorer lane and are
cancelled with `explorerCancel` by `requestId`; docs/ipc.md has the details. Failures are values: an invalid pattern
answers `problem`; a valid one that took too long on one definition answers `problem` with `timedOut`, which is that
server's own and not the pattern's; and skipped databases are listed in the status. Both methods serve BigQuery connections too: `explorer.index`
takes BigQuery's `starredProjects`, `allProjects`, `maxProjects`, `scope` (a project, or a project's dataset), `bulk` and `skipShortLived` (SQL Server refuses them), `stale`
(a check) on either engine, and on SQL Server with `stale` either `database` (a database to check whatever its age, at most
128 UTF-16 units) or `checkAll` (every database and the server; BigQuery refuses both), and
`explorer.search` its `project` and `dataset` (SQL Server's `database` is refused for BigQuery, and theirs for SQL Server).
On either engine `explorer.index` takes `memoryLimitMiB` (512 to 16,384, checked in zod and in C#), and main sends
`explorer.index.setMemoryLimit` (main-only, control lane) at backend start and on every change of
`objectExplorer.search.memoryLimitMiB`, updating the shared limit immediately; a status carries `leftOut` and `leftOutIn` when definitions were left out
for memory, `onDiskUnits` for stub-only units searched on disk, `leftOutUnits` and `leftOutCauses` (`diskSpace`, `diskLimit`, `damage`, `namesBound`) when disk-refused or damaged units have parts left out or could not be saved, `storeState` (`heldElsewhere`, `damaged`, `unavailable`) for shared store problems, a BigQuery status `shortLivedLeftOut` for the short-lived tables its datasets' listings left out, and `savedAt` (UTC, to the second) while some of what it holds was loaded from the saved index and
not yet checked. Every status carries its freshness: `readAt` (UTC, the oldest unit's read), `saved` (it came from the
saved index), `checkedAt`, `checking`, `stale` (units marked or due) and `unverified` (SQL Server reads without a fingerprint, and `too_large` / `names_too_large` flagged units on either engine). The saved index has two methods of its own that only main sends, `explorer.indexStore.configure` and
`explorer.indexStore.clear` ([ipc.md](ipc.md#methods)); its figures reach the window on `explorer.index.memory`.
