# Search index tiering plan

Status: **proposed on 2026-11-27 and revised after eleven owner reviews. Not yet agreed.** 0.10.0 ships with the lanes
marked Done below, and the rest follow in 0.10.x patch releases (D12). Four decisions are already the owner's: the remaining lanes in 0.10.x (D12), the saved index moves into one SQLite
database (D16), **Index memory limit**'s minimum rises to 512 MiB, its default (D10), and one backend at a time writes the store,
under an OS lock (D18). The open questions are in [Decisions for
the owner](#decisions-for-the-owner), each with a recommendation. Once they are agreed, this page is the plan of record
for the lanes below. Each lane's PR updates [object-search.md](object-search.md) and moves its row here to Done. When
the last lane ships, anything still relevant moves into object-search.md and this page is deleted.

## Why

The saved index ([object-search.md › Saved index](object-search.md#saved-index)) is a copy of what memory held. Memory
decides what gets read in the first place, so for one large source the disk never holds more than the memory limit
lets in:

- **What memory leaves out, the file leaves out.** A definition left out for memory is saved as left out. A BigQuery
  dataset read by name only is saved by name only.
- **Reload is capped the same way.** A saved BigQuery dataset that does not fit in memory at reload is read again as if
  nothing were saved. After the first discovered dataset that does not fit, no other discovered dataset is loaded.
- **Compression is not the difference.** Long definitions are zstd frames in memory as well (`PackedText`), and the file
  stores those same frames. The bench target is a file at 0.35 of memory, and most of that saving comes from records
  and names.
- **Nothing in memory is ever evicted.** Lowering **Index memory limit** drops nothing, and the Memory panel can show
  more than 100%.
- **One file per unit doesn't scale to thousands of datasets.** With 5,000 BigQuery datasets, every connect opens every
  file three times (the opening sweep, `Store.List`, then the load) and writes 5,000 modified times, on Windows with
  Defender scanning each open. Sharing files across processes needs a timing protocol of its own (ties, salt checks,
  use journals, hourly touches), and Windows adds `DELETE_PENDING` and the `File.Replace` gap.

This fails for the owner's production BigQuery project, which has thousands of datasets and hundreds of thousands of
objects. Whatever does not fit in 512 MiB is listed again on every start, and its details are never read.

## Goal

The disk holds the complete index, and memory holds the part in use:

- **Every read is saved whole,** whatever the memory limit, up to **Saved index disk limit**.
- **Index memory limit stays a hard ceiling** on what the index holds in memory, reads in progress included. Within it,
  memory works as a cache.
- **Object names stay in memory, up to the names cap,** so object search stays instant. Children, details and
  definitions load per unit (a database or a dataset) when needed, and the least recently used are dropped.
- **The saved index is one SQLite database** (D16), written by one backend at a time (D18). Transactions and one lock
  replace the multi-process file protocol, and a connect reads its saved names with a size check and one query, or two
  when its names don't fit.
- **Without a key store, or with saving off, nothing changes.** Memory is the whole index, and today's budget rules
  apply, BigQuery's floors included.
- **Security does not change:** the same key in main, the same AES-256-GCM, keyed hashes for every name, and nothing
  written in clear unless the existing unencrypted setting is on.

## Today's design, in short

The detail is in object-search.md. These are the facts the lanes depend on.

- **Units.** A unit is a SQL Server database, a server's own objects, Agent, a BigQuery dataset, or the shared resource
  set. Each is a `DatabaseIndex`: 24-byte entries, a texts array, optional `ObjectDetails`, BigQuery facts, lookup
  arrays built when first used, and for SQL Server the catalog listing in `Extra` (up to 32 MiB). A read charges
  `Extra` (`DatabaseReader.KeptListing`); a load from disk (`Store.Load`) does not.
- **Children are entries.** Columns, indexes, statistics, parameters and BigQuery columns (`DetailChild`) are entries
  in the same table as their parents, and they are searched by name. Statistics are indexed only for tables and views
  (`ObjectSearchService.cs:1989`). Keys, constraints and DML triggers are child entries too, but `CHILDREN_LEFT_OUT`
  keeps them.
- **Shared texts.** Every name and definition is held once in the global `StringPool`, reference counted and charged
  once across all units and connections. One `Pooled` array per read holds that read's references. A resource set's
  records, names and details are charged with `Force`.
- **Budget.** `IndexBudget` charges against the limit (64 MiB to the maximum today, default 512 MiB), with a names
  reserve of a quarter of it (`ObjectIndexLimits`). BigQuery adds floors: 3/8 for names, 7/16 for billing and starred
  projects' details, and 1/2 for discovered projects' details. A read that does not fit loses its definitions first,
  then its children (`CHILDREN_LEFT_OUT`), and then the whole unit (`TOO_LARGE`).
- **Searches.** Name and definition search scan every unit of the connection linearly, with a 5 s budget, and return a
  ranked, capped result.
- **SQL Server editor lookups.** SQL Tools Service is retired. Completion, hover and diagnostics run in the backend
  (`TsqlCompletionService`, `TsqlHoverService` and `TsqlDiagnosticService`, over `TsqlScopeReader`'s ScriptDom parse)
  and read `IndexLookup` synchronously:
  - completion and hover take it through `ObjectSearchService.WaitForLookupAsync`, which waits up to 15 s only while
    an initial build is reading the resource set or the tab's database. Diagnostics take `Lookup` and never wait;
  - they read object names across databases (`OtherDb.dbo.T`, `USE OtherDb`), columns, parameters, keys (JOIN ON
    suggestions), `SELECT *` expansion and `ObjectDetails`, and each database's collation flags (`CaseSensitive`,
    `Held.DottedI`);
  - `language.complete`, `language.hover` and `language.diagnostics` are on the `Metadata` lane;
  - Ctrl+Shift+R runs `RefreshLanguageIndexAsync`, which marks the tab's database stale and runs a scoped
    `explorer.index` (`Stale`, `Database`), or `CheckAll` when the tab's database is empty or not an identifier, or a
    first build when the connection has no index yet;
  - the lazy preview drawers read the index too: `SqlLanguageService.resolveSuggestion` calls `language.lookup` through
    `LookupCache` with `details` on three-part paths, `EditorLookup.OneSql` answers with columns, parameters, keys and
    `ObjectDetails`, and `IntelliSensePopover` shows the source as the index in memory.
- **BigQuery editor lookups.** Completion and hover are `language.lookup`, with a 10 s deadline, over the projects,
  datasets and objects a path names.
  - It runs on the backend's `Metadata` lane (`SqlService.LaneOf`), although it makes no network call. That lane's 8
    slots are global and shared with SQL Server completion, hover and definition, `connections.connect`,
    `connections.databases` and `bigquery.properties`. Object Explorer is on the `Explorer` lane, which has no slots.
  - In the renderer, `IndexCompletionService` has one in-flight cap of 4 for completion, hover and Go To Definition.
  - Answers carry a `State` (ready, partial, building, skipped, absent). `lookup-cache.ts` keeps an answer for 15 s
    when the index is ready and the answer is neither `building` nor cut short, so `partial`, `skipped` and `absent`
    are kept.
  - `language.hydrate` fetches one object's details on demand and merges it into the held dataset
    (`MergeHydratedEntry`). Its statuses are a fixed list (`languageHydrateStatuses`).
- **Freshness.** These read held data:
  - the checks and due marks iterate the held units and their sync;
  - BigQuery's in-place refresh (`Apply`, used by Properties, Peek, the details pane and the 4 h re-read) compares a
    held dataset's columns and definitions. It runs synchronously inside `bigquery.properties` (`TableRead`,
    `RoutineRead`), rebuilds the whole dataset from what is held (`EntriesOf`), and puts it, which queues a save;
  - BigQuery's pass 1 calls `BigQueryEntries.Known` on the earlier read, which walks every column and unpacks every
    definition, before it checks whether the dataset is unchanged (`ReadPass1Async`);
  - a BigQuery DDL mark deletes the dataset's file at once (`Sink.Stale`), for every connection of the principal. A
    SQL Server mark leaves the file alone, and a BigQuery whole-project mark (DDL whose targets are unknown) marks
    every dataset of the project.
- **Files.** One file per unit, readable only whole and in order: a 52-byte clear prefix with a per-file salt, a sealed
  header, then AES-256-GCM chunks of 256 KiB with zstd per 1 MiB block (`IndexFileContainer.Version = 3`, HKDF labels
  "v1"). Writes go through a temp file and `File.Replace`, one at a time on one BelowNormal thread, each flushed to the
  device. A BigQuery dataset is written twice, after pass 1 and after pass 2. The opening sweep and `Store.List` each
  open every file's header, and a load touches each file's modified time.
- **Sharing.** All connections of one principal share the same files. The file protocol also lets several processes
  share the folder, but main allows one instance per profile (`requestSingleInstanceLock`, `src/main/index.ts`), so in
  practice only a backend restart uses it: `BackendSupervisor.restart` launches the next backend before the old one
  has closed.
- **Index state reaches the renderer only in answers.** `ObjectIndexStatus` comes back from `explorer.index`,
  `explorer.search` and `explorer.indexStatus`. The only pushed events are `explorer.index.memory` (budget figures) and
  `explorer.index.progress` (one build's progress, to the window that started it).

## Design

### Tiers

| Tier | Holds | In memory |
| --- | --- | --- |
| Names | Every entry except the detail children: tables, views, routines, types, and the keys, constraints and DML triggers that `CHILDREN_LEFT_OUT` keeps today; their names and schemas; BigQuery's lean object facts | For every unit of a connected source, up to the names cap |
| Children | The detail children (`IndexFileUnit.DetailChild`: columns, indexes, statistics, parameters, BigQuery columns), the same set `CHILDREN_LEFT_OUT` leaves out today; all of `ObjectDetails`, including the details of names-tier entries (keys' columns, functions' returns); BigQuery's table and column descriptions; the children's lookup arrays | Loaded per unit when used; least recently used dropped |
| Definitions | Module, view and routine text, computed column and constraint expressions, and a per-block ownership map: for each definition, the entries that use it, and for an owner that is a detail child, that child's name, kind and parent entry | Kept while there is room; otherwise cold on disk and searched there |
| Listing | SQL Server's catalog listing (`Extra`, `SqlListing`, up to 32 MiB per database) | Cold once written. Only a selective re-read uses it, after a fingerprint mismatch |

- **The three tiers below Names are siblings.** Each depends only on Names, never on another, so each can be hot or
  cold, loaded or evicted while the others stay as they are. A cold definitions scan builds a computed column's hit
  from the ownership map and the hot names, without reading Children.
- **Names stays lean.**
  - SQL Server's listing is its own tier, so it never counts against the names cap. The 15-minute check compares only
    the fingerprint digest in the stub.
  - BigQuery keeps in Names what listings, object lists and the freshness checks read: created, listed, the flags
    (detailed, stale, whole, unconfirmed, put back, columns cut, text left out), shards, rows, bytes, partitioning, clustering, a routine's
    signature, and a details digest. Only table descriptions (up to 1,024 characters) move to Children: object lists
    return them only when the request asks for details (`EditorLookup.cs:395` for a jump, `:442` for a two-part list), and a request with
    details loads Children first. A three-part lookup returns the table's description whatever `details` says
    (`:464`), so it loads Children too, as it does for the columns.
  - **The details digest** is 8 bytes per object over what `SameDetails` compares: clone or not, columns (with their
    clipped descriptions, which `BigQueryColumn`'s equality includes), partitioning, clustering, signature, columns
    cut and definition. An object only listed, never detailed, has digest 0, and a detail whose hash is 0 is remapped to 1, so no detail produces it; `Detailed` stays the
    source of truth, and 0 only keeps a digest comparison from matching an undetailed object. One pure
    static helper computes it, under the definitions setting the read used (as `SameDetails` compares the definition
    only when definitions are on), called by
    `BigQueryReader`, `Apply` and `SweepDatasetAsync` alike after the same `FactChars` and `DefinitionChars` clipping,
    so a digest compares like `SameDetails`. Table descriptions stay out of the digest, as they are out of `SameDetails` today, so a
    description change waits for a changed digest or the next whole read, which is documented.
  - **A matching digest means unchanged only for a whole detail.** Wherever a digest decides that nothing changed
    (pass 1, `Apply`'s drop, the 4 h re-read), it counts only for a held object whose facts say `Detailed` and `Whole`
    and not `Stale` or `Unconfirmed` (`Whole` is false for `Bulk`, `Carried` and `TextLeftOut`), in a unit whose read's definitions
    setting (`!DefinitionsLeftOut`) equals today's. A BigQuery read leaves children out only for memory (`Hold`'s
    fallback), and such a read still marks each object `Detailed` and `Whole` (`BigQueryIndex.cs:343`, `:392`), but
    `Known` holds nothing for it (`BigQueryIndex.cs:583`). So a unit with `ChildrenLeftOut` is never rebuilt by
    `Apply` or hydrate, as today's `Apply` refuses it (`ObjectSearchService.BigQueryRefresh.cs:115`), and the 4 h
    re-read skips it, as `NextSweep` does (`:203`). The `Apply` job checks `ChildrenLeftOut` (from the stub) before it
    reserves anything, and does nothing for a cut unit until a read that isn't cut replaces it. Hydrate's details
    for a cut unit stay in the overlay as kept details (Hydrate's details are kept), which completion and hover
    read, and other `Apply` details count as dropped. T-3b checks that a hover on a cut dataset shows its
    columns and leaves the other objects' facts unchanged. Pass 1 sends a unit cut for memory, hot or stub, to the
    recorded-need gate below rather than counting it as changed. Any other object counts as changed, as `Known` re-applies such
    details today, so a dataset read with definitions off gains them once they are on. It also re-applies, once, a
    dataset read with definitions on after they are turned off, which `SameDetails` skips today.
  - **Names' facts are charged as names.** `BigQueryReader` charges partitioning, clustering and signatures through
    `ChargeDetail` today. They stay in Names, so T-0 charges them to the names charge, and pools partitioning and
    clustering through `StringPool`, since values such as `DAY(_PARTITIONTIME)` repeat across most tables. The
    background re-read, `Apply` and pass 1 use it to tell whether details changed without loading cold parts.
  - **Facts are dense.** Today `BigQueryFacts` holds a `Dictionary<int, BigQueryObjectFacts>`, and each value has
    three `long?`, four `string?` and five flags: well over 100 bytes an object with the dictionary's slot, and four GC
    references, while `BigQueryFacts.ObjectBytes` charges 64. T-0 partitions Names entries into `[0, namesCount)`, so
    the facts become one array indexed by entry: `Created`, `long` with a -1 sentinel for rows, bytes and listed, one flags byte (`Unconfirmed` and `PutBack` among them, so it is saved with the facts and survives a restart),
    `int` text ids into the unit's pooled texts for partitioning, clustering and signature, the digest and
    `detailFetch`. About 64 bytes an object and no GC references, and the charge is the array's real size. The
    description leaves the struct for Children. The readers of the dictionary (`BigQueryFacts.Of`, `BigQueryLookup`,
    `IndexFileUnit`) move to the array with it. The array's length counts the dataset's own entry 0, so a count of
    objects replaces `Objects.Count` in `BigQueryLookup` (`:168`, `:326`, `:414`). Until T-1b replaces the file code,
    `IndexFileUnit.Uses` counts the facts' text ids, so a pooled partitioning or clustering text that no entry names is
    not read as damage (`IndexFileUnit.cs:338`).
  - T-0's measurement of bytes per object (D1) is taken with this split: the Names tier costs about 173 bytes an object
    on the 300k database's shape with application-length names (the bench script's `t_1` names would cost less) and 210
    to 225 on fake BigQuery projects with every name distinct (about 490 where every table is a date-sharded group, whose
    prefix and shard names are names too), so half of the default 512 MiB limit holds about 1.5M SQL Server objects,
    1.2M BigQuery objects or 0.55M sharded groups (`--index-names-bench`, [object-search.md](object-search.md#index-layout)).
    A table loaded from the saved index has its texts in tier order too.
- **"Fully hot" leaves out the listing.** Every saved SQL Server unit has a cold listing, so a unit whose names,
  children and definitions are hot counts as fully hot for Clear, re-announcing and the cold-part tests. Such a unit
  announced to the store again after a Clear is saved without a listing, and the next fingerprint mismatch reads it
  whole, as for a unit without `Extra` today.
- **Tiers are immutable and leased.** Today `ObjectTable` is immutable and read without locks by search,
  `BigQueryLookup` and store writes. Each tier keeps that:
  - each tier is its own immutable object, owning its arrays, its `Pooled` references and its charge, and a
    `DatabaseIndex` points at its current tiers;
  - a reader (a search, a lookup, a write) takes a lease on the tiers it reads;
  - eviction only detaches a tier. Its texts go back to `StringPool`, and its charge to the budget, when the last lease
    ends, never while a reader still uses them;
  - a search drops its leases on Children and Definitions when its hot phase answers. A live `explorer.search.more`
    keeps only Names and stubs, so a 30 s disk scan never pins hot parts.
- **Every unit keeps a stub.** Hot or cold, a unit keeps a stub in memory: its key, sync, read time, freshness marks,
  listing digest and sequence, its collation flags (case sensitive, dotted I), which completion, hover and diagnostics
  read before any tier loads, a 64-bit mask of its kinds, whether it has definitions and detail children, whether its
  read left definitions out (`DefinitionsLeftOut`), for a BigQuery unit whether every object is detailed, whole and
  not stale or unconfirmed (`AllWhole`), and the room-gated predicate (whole except objects left out for memory or `PutBack`, both recomputed whenever any flag either reads changes on a held copy, and at eviction to the stub), why any part is left out (`LeftOutCause`), for BigQuery the
  number of its last whole details attempt, for either provider the room a cut read needed (both also in its
  sealed header; for a cut unit the recorded-need gate decides before `droppedAt`, which forces a re-detail only
  once that gate opens), its last
  stored or attempted bytes (kept on a hint row, so admission can predict a whole read's disk room), and its entry counts per tier (names and children) and foreign-key count, from which an overload of
  `TableLookup.BytesFor` that takes counts sizes a request's lookup reservation before
  any tier loads. About 300 bytes. The 15-minute and 1-hour checks, due marks and counts work on stubs and names, so
  they never load cold parts. A check that finds a cold-whole unit changed loads its names, then re-reads it as today.
  - **The kind mask is per provider.** Today's catalogue (`search.ts`) has 52 SQL Server kinds, and 8 BigQuery kinds
    with 4 subtype variants. A unit's mask numbers bits by its own provider: 52 for SQL Server, and 12 for BigQuery
    with the variants, so a BigQuery scan also skips datasets by a subtype chip. A check fails if either provider's
    bits outgrow 64.
- **Lookups are split by tier.** The name index of top-level objects lives in Names, so `BigQueryLookup.Object` finds
  a table or routine without its children. The children and foreign-key index lives in Children, dropped when it is
  evicted and built on first use after it attaches.
- **Stubs count as datasets.** `BigQueryLookup.Datasets`, `ProjectState`, `JumpObjects`, `Wave3Pending`,
  `HasAnyHeldObject` and `TierHasAnyObject` treat a stub-only dataset by its stub: it is listed, and counts as having
  objects when its stub's object count says so (today they test `read.Table.Count > 1`).
- **Names cap.** Names are capped at `min(limit / 2, limit − allowance − reserve − scratch − stubs − forced)` (decision
  D1), global across connections and ordered by recency. Within a newly connected source:
  - SQL Server: the database each query tab uses first, then by recency;
  - BigQuery: the billing project, then starred projects, then the rest.

  A unit past the cap stays cold whole, keeping only its stub. Lowering the limit makes the least recent units cold
  first. The index line says how many units are searched on disk.
- **Child-name search.** A search that matches child names answers from hot units at once, then scans cold units'
  first Children range, on the same path as cold definitions.
- **Index changes are pushed** (T-3a-2). A new `explorer.index.changed` event carries a connection id, a reason
  (`attached`, `evicted`, `invalidated`) and what changed: the databases, or the datasets with their projects, whose
  tier attached, or the hydrated targets evicted. The backend coalesces `attached` and `evicted` per connection, at
  most one every 500 ms; `invalidated` goes at once. It is a global backend event like `explorer.index.memory`, not a
  request's progress frame: main validates it in `onGlobalEvent` and sends it to the main window, whose renderer
  popouts and dialog windows share, with `webContents.send` on a channel of its own and a preload listener, as
  `varia:backend-state` is, gated on the backend generation as memory events are. It is not a results-port message:
  that port belongs to the results worker (`worker-core.ts`, `ResultClient.ts`), whose restart could lose an edge, and
  an edge must never go through the memory event's keep-latest replay. Two places can drop it. The backend's
  `ProtocolHost.Publish` sends every global event as droppable (`ProtocolHost.cs:405`), refused while the control
  lane holds 1,000 frames or 8 MiB (`Outbound.cs:47`), so the backend keeps each connection's unsent state (a
  sticky `invalidated` flag and the pending `attached` and `evicted` sets, truncated past 64), checks `Publish`'s
  result as `ReportIndexMemory` does, and sends what is unsent again on the 1 s memory timer until it is accepted;
  an edge is cleared only once its frame is queued. And `webContents.send` drops an event while the main window
  loads, but a page load restarts or stops the backend (`src/main/index.ts:462`), so that loses one only across a
  backend restart, which doesn't matter, since a new backend generation re-runs diagnostics and clears hydrate's
  records anyway. Each event carries
  the connection's attach sequence, which `language.diagnostics` also returns, read before its pass decides which
  tiers are cold, so the renderer can tell an attach that
  came before an answer from one after it, whichever IPC path is faster. It names at most 64 units or targets, and
  past that it is marked truncated: a truncated `attached` re-runs every tab of the connection that reported cold
  databases, and a truncated `evicted` un-records all of the connection's hydrate targets. It is added in the contract, the C# record, a strict zod schema that main's `onGlobalEvent` branch parses,
  and the preload listener, and it is the only event the plan adds.
- **Hydrated-only datasets** (`HydratedOnlyDatasets`: datasets outside the index, such as public datasets a script
  names) are never saved, since hydrate only updates. They are one of three exceptions to "a part with no saved copy is
  never dropped", with Refused for disk space and the parts a use reads back in a store given up (Damage): they are evictable as whole units, since they sit outside the index with no stub to leave behind, and an eviction sends `explorer.index.changed` (`evicted`),
  on which the renderer un-records their targets in `attempted`, so they never pin memory; the next hover hydrates
  again.
- **No key store, or saving off.** A part with no saved copy is never dropped. This covers no key store, saving off,
  a store held by another process (D18), a store given up after a second damaged file (Damage), and a write still
  queued. When such a part does not fit, today's rules leave
  it out.
- **Refused for disk space** is another exception: there is a disk, it is just full. Every unit whose disk copy is
  gone is handled the same way: refused for space, pushed out, a block failing authentication, or the file it was in
  found damaged. The exceptions are a fully hot unit held at a Clear, a key reset or a mode change, and one held when a
  damaged file is first replaced by a new one (Damage), which are announced to the new file once, at the change. Such
  a unit keeps what it holds hot, all of it evictable: its names under the cap, and its children and definitions
  while memory has room, so IntelliSense stays whole while memory allows. An evicted part is marked left out, with the
  cause in the stub beside the mark (disk space, damage, larger than the disk limit, names above startup's bound) so
  the index line says why. Evicting its names leaves its stub, marked the same way, and a later use of anything left
  out reads the unit whole from the server under the deleted-cold-part rule. Refused units therefore never pin
  memory, and lowering the limit frees them like any other.
  - **Re-offered, never announced again.** A copy still fully hot and at its slot's current version (Storage, The unit
    coordinator) is offered to the store again as an ordinary save, at most once every 10 minutes, once admission
    predicts room for its last attempted bytes in free disk room or by pushing out only units no connected source holds,
    never another held unit, so two refused units can't push each other out in turn. Admission counts pages in use,
    as the sweep does, and a re-offer that would need to reach held units is refused. A re-offer keeps the unit's
    recorded `used_at`, so a background save never makes an idle unit look used, and a unit pushed out after a
    re-offer is not re-offered until it is used, so a re-offer and the sweep never push each other out in turn.
  - **Which copy.** Of several copies at the version, the re-offer takes one whose own `droppedAt` is unset when
    there is one.
  - **What a re-offer needs.** A copy behind its slot's version (another connection's save or refusal came after
    it) adopts or waits for a new read instead; details an `Apply` couldn't merge into it are guarded by
    `droppedAt`. A copy read before the store was configured (number 0) and a unit held as
    `pendingPass2`, whose pass 2 saves it, are never re-offered. Until a save succeeds the unit stays unsaved, with
    `Apply`, hydrate and the 4 h re-read merging into it in memory, and a unit with a part left out is read again at
    its next use of it once space frees (Storage, Use and the sweep), so a full disk never turns into a loop of
    retries.

### Work that needs a cold part

Everything that rebuilds a unit from what is held loads every cold part of that unit first, inside the build allowance,
one unit at a time.

- **The rebuilds.**
  - a merge: a selective re-read (SQL Server) or a changed listing (BigQuery);
  - BigQuery's `Apply`, which leaves the `bigquery.properties` response (below);
  - `language.hydrate` (`MergeHydratedEntry`, which calls `BigQueryEntries.Known(old)` and rebuilds the dataset
    today), whose details now go to the `Apply` job (below);
  - the 4 h background re-read, when a digest differs.
- **Measured before anything is carried.** A rebuild could keep a cold section's stored blocks instead of loading and
  rewriting them, but only where every text-derived fact, digest, owner number and left-out flag is proven unchanged,
  which is a large surface for the room it saves: a BigQuery dataset's definitions are view and routine texts, and a
  SQL Server selective re-read renumbers entries (`DatabaseReader.Seed` copies kept objects into a new table), so its
  sections could never carry. T-3b measures how often a rebuild at 512 MiB falls back to a whole read because its cold
  parts don't fit beside the merged copy: a 1-view selective re-read on the 300k database, and `Apply` on the largest
  fake BigQuery dataset. Only if either does would a pre-release lane add carrying, which D7 lets it do.
- **No rebuild from a partial unit.** Each of these checks that every part the unit is meant to have is hot.
  A part that is cold, or marked not saved (a failed load, a lost row), counts as missing. A check fails if any rebuild runs
  with a part missing, since it would save the unit without its definitions or children, and that save, with its new
  sequence, would win.
- **When the parts can't all be made hot**, the merge is not retried as a merge:
  - a unit with a part marked not saved is read whole from the server before anything of it is saved. SQL Server has
    no read of one part;
  - a unit whose cold parts don't fit beside its hot ones, even read alone, is read whole under the read-alone and
    left-out rules, so its sync advances and the next check doesn't repeat the work;
  - the unit records how much room it needed, and is not tried as a merge again until the free room has grown past it.
    `Hold` putting details back records the same way: the weight of the fresh details it couldn't fit becomes the
    unit's need, with the memory bit of `LeftOutCause`, in the stub and its sealed header, so the room gate stays shut for it.
    `LeftOutCause` keeps one bit per cause (memory, disk space, damage, larger than the disk limit, names above the
    bound), so one cause never overwrites another; the memory bit is recomputed from the flags and clears only once
    no object has `PutBack` and nothing is left out for memory. The recorded need resets when that bit clears, and
    at any read that isn't cut. Free room, wherever a memory retry waits for
    it, is the smaller of the read-alone bound (Building inside the limit, which subtracts stubs and the pending
    details' hold-back) and the limit less everything eviction can't reach (forced, leased tiers, parts with no saved
    copy that can't be evicted (no key store, saving off, held elsewhere, a store given up, queued writes), the reserve, scratch and
    builds in flight): the room admission could make by evicting, not
    the budget's unused bytes, which a cache keeps near zero. A need above `limit / 2` waits for the limit to rise.
- **`Known` only where it carries something.**
  - **Pass 1** decides whether a dataset is unchanged from the hot Names facts, or for a stub-only dataset from the
    stub's listing digest and the room-gated predicate below, before anything else. The stub keeps two
    predicates: `AllWhole` (strict) and whole except objects left out for memory (`LeftOutCause`) or with `PutBack`,
    with the recorded need. Pass 1 uses the second, so those objects, which no digest match passes, are
    retried only once the free room has grown past the recorded need (kept in the stub and its sealed header, so it
    survives a restart or an eviction to the stub), as merges are, so
    a dataset cut at the minimum limit isn't re-detailed at every pass 1. A dataset read through `BigQueryBulk` or with
    definitions cut for memory has a sync that says whole while its facts say not whole (`BigQueryIndex.cs:352`), so without `AllWhole` it would
    never be detailed again. `Known` runs only for a dataset that changed, after its cold parts
    load. Checking 5,000 unchanged datasets at connect therefore loads nothing. A dataset with an `Unconfirmed` table whose get keeps failing counts as changed and is re-detailed at each
    check, which is documented; it costs that dataset's gets, as a failing get does today. A put-back one waits for
    room instead (above).
  - **`DetailAsync` (`:493`) and `Hold` (`:1613`) carry details on purpose.** `DetailAsync` keeps held details for
    objects it didn't fetch and for failed gets, and `Hold` puts held details back when a read doesn't fit. Both load the
    dataset's cold parts first, like the rebuilds, and keep calling `Known`.
  - T-3b's checks cover each call site of `Known` and `EntriesOf`.
- **`Apply` off the request path.** `TableRead` and `RoutineRead` only queue the fresh details, and
  `bigquery.properties` answers at once. A background job drops details whose digest says they are unchanged (Tiers,
  A matching digest means unchanged only for a whole detail). Then it loads the dataset's cold parts and rebuilds.
  - **Every object knows when its details were fetched.** Every `tables.get` and `routines.get` takes a fetch number
    from the store's counter before it runs (Storage, Generations), whichever path asks: `Apply`, pass 2,
    `DetailAsync`, hydrate or the 4 h re-read. Pass 2 takes one number per batch of at most 64 objects, immediately
    before that batch's gets. The residual window is one batch: an `Apply` of an object in a batch already numbered can
    win over pass 2's slightly fresher read, until the next digest check. During a running build of its own
    connection, `Apply` waits for the build to end under this plan, so this only arises between two connections of one
    principal. `Apply`, hydrate and the 4 h re-read take one per call. The
    number is kept per object in its Names facts (8 bytes, `detailFetch`). An object only listed, never detailed, has
    `detailFetch = 0`, so a names-only listing never outranks real details.
  - **Newer wins per object.** Any save that combines details (an `Apply`, a merge, a re-apply) decides per object:
    - **the same object** (a table's `Created` unchanged, a routine's `Listed` unchanged): keep whichever side has
      details with the higher `detailFetch`, and on equal numbers the side that has details (a real detail saved by a
      store-less read also records 0). `Unconfirmed` comes from the winning side only, a side with it wins a tie on
      equal nonzero numbers (a failed get keeps the carried detail's number), and a get whose detail is kept clears
      it and `PutBack`; a put-back (`Hold` keeping an older held detail after a successful get) sets or keeps both,
      and on a tie at any number both flags are kept if either side has them. A failed get keeps `PutBack` as it
      was. Clearing on a kept get is what stops one transient failure keeping a dataset changed. The 4 h re-read
      gets `PutBack` objects and objects left out for memory too (in a unit without `ChildrenLeftOut`), with no room gate, and may cut or put them back
      again, once per 4 h, which is documented; T-3b checks a get that fails, then succeeds. An older detail never overwrites a newer one, whichever commits first;
    - **a re-created object**: every fetched detail records the creation time its get returned (`BigQueryDetail`
      gains it), and a detail whose creation time differs from the newer listing's `Created` is dropped, whichever
      was fetched later. This rule itself never compares fetch numbers with listing sequences, which a slow
      pass 1 numbered before a later re-creation; only a read's merge (Storage, The unit coordinator), the missing-object rule (Applied under
      the unit's turn, and the overlay) and Dropped once saved do, to tell which listing is newer, and what slips past them is healed by the 4 h digest check. A
      hydrated detail whose creation time is later than the held entry's `Created` (the table was re-created after
      the listing, by another tool) answers lookups from the overlay, sends no `evicted`, and gives its dataset a
      re-list mark (D13's set), and the job keeps it pending until that listing confirms it; a detail kept for a re-list never schedules the
      job, which runs for it only after the re-list commits or a new detail is queued.
  - **Queued per unit, not per connection.** Pending details live in `ObjectSearchService`, not in `IndexStore`, keyed
    by store scope (the scope seed's hex, as `IndexStore.StaleKey` keys its marks, since `IndexStoreScope` has no value
    equality: two connections of one principal share a set, and two signed in as different Google principals never do),
    unit and object, a newer fetch replacing an older one. Two connections of one process applying details to
    different tables of one dataset add to one set, and neither overwrites the other. `ObjectSearchService` does the
    rebuild under its own reservations; the store only writes what its coordinator accepts.
  - **Bounded.** At most 1,000 pending objects and 16 MiB across the service. The 16 MiB is held back from the build
    allowance up front, as the reserve is, outside the queued-writes cap (Building inside the limit), so `TableRead`
    always finds room for a detail even while builds hold the rest, and no build waits for them; builds wait only for
    queued writes, which the writer drains, and then fall back, so the two never wait on each other. At the minimum
    limit that is an eighth of the allowance, which cuts units, never stalls. Past either bound, the oldest dataset's
    details are dropped (below).
  - **Dropped details.** Wherever details are dropped unapplied (the bound, a failed or abandoned merge), their
    objects keep the details they held, and the dataset's slot (Storage, The unit coordinator) records `droppedAt`,
    the highest `detailFetch` among them: 8 bytes, raised by later drops and never lowered by one. A held copy that missed details another copy at the version took keeps a `droppedAt` of its own, the same
    kind of number, and a copy's save or re-offer writes the higher of the two into the slot, except that a save of the pass that
    clears the slot's value writes its copy's own value only when it is at or above the pass's lowest number. Each copy records its built-by number (The unit coordinator). While either is set,
    every digest check of that copy counts the whole dataset as changed, so no digest match passes a dropped detail.
    A copy's own value clears when that copy is replaced by a pass that clears the slot's under the rule below,
    and only when that pass's lowest number is above it; the
    slot's never clears for another connection's copy, only for the pass's own: just before it clears, under
    the slot's lock, it raises the own `droppedAt` of every other held copy of the unit not built by a pass numbered above it
    to the slot's value (never lowering one), and a copy that adopts the clearing save's generation clears its own
    value if the clearing pass's lowest number is above it, so the value never
    bounces between connections. It clears
    when a pass 2 or a 4 h pass (which answers every object only when every listed object is detailed or left out for memory; an object left
    out for memory counts as answered, and one that
    `Hold` put an older held detail back for counts as answered too, being marked `Unconfirmed` and `PutBack` (a per-object bit of the facts flags, saved with them), so no
    digest match passes it, and pass 1 re-details it only once the free room has grown past the recorded need, as
    for any left-out object) whose lowest number (its built-by number, The unit coordinator) is above it has had an answer for every object of the
    dataset, at the commit of the save that carries the pass (or, with no disk copy, when the pass's copy becomes the
    slot's current version through its own accepted save or refusal, never when it loses and is handled as
    refused; with no store, when the pass's copy is put as the held copy at the slot's version, which clears that copy's
    own value and the slot's), under the slot's lock, so a pass whose save is dropped or adopts instead clears nothing. An object whose get failed or
    was throttled keeps its carried detail, marked with a new `Unconfirmed` flag that `AllWhole` excludes. `Carried` can't serve: `Known` marks a carried
    detail `Carried` only when it wasn't whole (`BigQueryIndex.cs:609`). It is not the carry's
    `Stale` flag (`ObjectSearchService.BigQuery.cs:696`), which marks a detail of another generation of the object.
    A failed get nulls a `Stale` detail (`:543`), and the reader ignores its subtype and last change
    (`BigQueryIndex.cs:334`); neither of those reads `Unconfirmed`, and T-3b checks a get that fails twice running. A failed or throttled get counts as an answer for clearing,
    since the `Unconfirmed` flag guards that object, so one failing table never keeps the whole dataset changed; objects the pass left out for memory go to the left-out rules. A
    drop therefore costs the dataset's next pass a get of every table, not only the dropped ones, which is
    documented; drops are rare. Hydrated targets among the dropped details (except a mark's drop and hydrate's own bound, below) get an `explorer.index.changed`
    (`evicted`) event naming them, built at the drop and sent after every gate is released, so the renderer
    un-records them and a fresh hover hydrates again. Nothing else re-reads them, and nothing touches another
    connection's state under a gate, so a drop never loops or starves the sweep.
  - **During a build** the job waits instead of being refused (`Apply` is refused today while `state.Building`). It runs
    once the build ends, and is dropped only if the build re-read those details itself.
  - **Applied under the unit's turn.** The `Apply` job reserves room for the dataset's cold parts, takes the unit's
    write turn (Storage, The unit coordinator), and applies every pending detail by the newer-wins rule to a copy at
    the slot's current version: a held one if any connection has it, otherwise the stored generation, whose cold
    parts it loads within that reservation. It leases the held copy's tiers only after it takes the turn, and checks
    then that the copy is still at the version and charge it sized for; a copy evicted or moved meanwhile counts as
    a version move under the same 3 tries. It saves that copy built on the current version. A detail that every target copy already supersedes by the
    newer-wins rule leaves the queue and the overlay at once, moving no version and never counted as dropped (for
    hydrate, superseded counts as having it), and a job whose whole merge changes nothing releases the turn without
    saving, in both this path and the one for a unit with no disk copy. If the version moved
    between its reservation and the turn, it gives the turn back and tries again, at most 3 times, after which its
    details count as dropped (Dropped details), except hydrate's (Hydrate's details are kept, below). An object missing from the listing is added, as `MergeHydratedEntry`
    adds one today (`ObjectSearchService.BigQuery.cs:2005`), but only while the slot's listing sequence is below the
    detail's `detailFetch`; a committed listing numbered above it that lacks the object drops the detail, so a
    dropped table never comes back. The overlay answers such an object alone under the same rule. The job's own
    unit is never among its reservation's eviction victims, so it doesn't evict the copy it sized for. Saves of one unit run one at a time, so
    nothing moves the unit while the job holds the turn, and the save is never retried as a merge.
  - **Coalesced per dataset.** The job runs for a dataset 2 s after its last queued detail, and at most 10 s after
    its first, so browsing 10 tables of a large dataset in Properties, or hovering 10 of them, costs one cold load and
    one rewrite, not ten. Until then the pending details are an overlay that `EditorLookup` and `bigquery.properties`
    read first (in a copy with `ChildrenLeftOut` the held entry counts as having no details, so a kept detail with
    a matching creation time answers), by the newer-wins rule against the held entry (a higher `detailFetch` and a matching creation time), alone
    for an object the held copy doesn't list, or by a creation time later than the held entry's (a re-created
    table),
    so completion, hover and Properties see a fetched detail at once and never an older one; search sees it after
    the save. The
    overlay is the pending set itself, under its bounds above.
  - **A held `pendingPass2` dataset comes first.** Its details merge into it in memory and pass 2's save carries
    them, so nothing is saved over a dataset whose first save is still to come.
  - **`Hold` merges again before it reads.** `DetailAsync` snapshots the held dataset (`Known`, `:500`) and gets
    details for minutes, and `Hold` builds from that snapshot. Its cold parts load first, before any gate is taken, within room reserved before `DetailAsync` opens its reader
    and sized from the stub's tier sizes, so the loads never wait while fetched entries are held.
    Just before `BigQueryReader.Read`, under `State.Gate`, on entries already loaded and by the newer-wins rule,
    `Hold` merges in the current held copy's details and the dataset's pending details. The read runs outside the
    gate and its `Put` takes the gate again later (`ObjectSearchService.BigQuery.cs:1600`, `:1673`), so the held copy
    carries a change stamp that records which entries moved. A stamp that moved since the merge never stops the
    `Put`: the read is put as it is, and the held copy's details of the entries that moved, only those whose
    `detailFetch` is above the read's, are queued as pending `Apply` details (and the read's build `applied` is
    raised to cover them, since they are pending, not lost), which the job applies over the new
    generation once the build ends; hydrated targets among them get an `evicted` event meanwhile, so a hover can
    hydrate them again before then. Nothing is rebuilt under a gate, and an `Apply`, a hydrate or a merge into
    `pendingPass2` that landed meanwhile is never overwritten, which closes today's hydrate race too. A check runs a
    hydrate and an `Apply` during a slow pass 2.
  - **A unit with no disk copy** (refused, pushed out, a damaged block) takes the details into every copy a
    connection of the scope holds fully hot at the slot's version, by the newer-wins rule, unsaved and evictable with it, taking each
    connection's `State.Gate` in turn, never nested. Each copy's reservation is taken before the turn, never under
    it. A copy whose reservation can't be had at once, or that can't take them (evicted meanwhile, or its merge
    failed), records them in its own `droppedAt` (Dropped details) and, once the job has visited every copy, has its
    recorded `applied` raised to the highest `detailFetch` of the job's details,
    since its `droppedAt` covers the gap. Hydrate's are the exception: they stay pending and send no `evicted`
    (Hydrate's details are kept, below), and the copy's `applied` is not raised for them. A save of that copy can
    still go ahead; what guards the details meanwhile is the overlay, and the job running again when a save of the
    unit commits. When kept hydrate details leave the overlay unmerged, what they raise is stated once in Hydrate's details
    are kept, so it can still be re-offered. No version moves: these merges are memory only, and a copy at
    the slot's version stays there, so its re-offer carries them. Copies at older versions take nothing and record the details in their own `droppedAt`; if no copy is fully hot at the version the details are dropped (hydrate's
    kept),
    since a partial unit is never saved, and the unit stays under the deleted-cold-part rule, whose whole read at the
    next use, under admission, fetches them again.
  - **A marked unit** (a DDL mark since the dataset was read) drops the details fetched at or below the mark's
    number, hydrate's included, sending no `evicted` (their targets stay recorded until that read), and is read
    whole at its next check. Details fetched after the mark stay pending: an `Apply` refused because of the mark
    uses no try, and when the slot's listing sequence rises above the mark (the save of a read numbered above it, refused or not)
    the job is scheduled for what is left.
  - **Hydrate's details are kept, not dropped**, wherever the job can't apply them (no fully hot copy, a reservation
    not had at once, its 3 tries running out, on any unit): they stay in the overlay until they leave it, and send no `evicted`. Besides Dropped once saved and a mark's
    drop (both below), they leave unmerged at: hydrate's own bound (below), a close of the connection that hydrated
    them, a reconnect, a sign-out, the unit read whole by a read numbered above the detail's `detailFetch` whose own get of the object failed
    (one that answered falls under Dropped once saved; a read numbered below re-queues it as `Hold` does), a Clear, a key reset or a mode change. Each of those exits except
    the last three raises the slot's `droppedAt` to the detail's `detailFetch`, and the own `droppedAt` of each
    copy that lacks it, whose `applied` is then raised to it, since a stored generation or a held copy can lack it;
    the last three raise nothing, since the file and its pending details start over, so a completion that asks for columns never hydrates the same
    table again in a loop. They have a bound of their own (200 objects and 2 MiB, inside the pending bounds, oldest
    first); the service-wide bound never drops them, a detail dropped past their own bound sends no `evicted`
    either, and its target stays recorded until the connection reconnects, so the bound can't restart the loop. In a
    `ChildrenLeftOut` unit, where the overlay is the only place columns live, the next commit of the unit's cut
    read (or, with no store or no disk copy, its put) sends one `evicted` for the targets whose kept details left
    since its last commit by any exit but a reconnect, a sign-out, a Clear, a key reset or a mode change (past 64,
    truncated), so a hover can hydrate
    them again; those reads are room-gated, so this can't loop. They never push out other entries, and the job runs for them again only when a copy
    they are missing from becomes fully hot, a new copy appears, the admission queue releases room for one, or a
    save of the unit commits, at most once a minute per dataset; a trigger inside that minute is deferred to its
    end, not dropped.
  - **Dropped once saved.** A commit that stores a unit with `ChildrenLeftOut` doesn't count as including a kept
    hydrate detail or as storing it at or above its number, so it stays in the overlay; the listing drops below (a
    different creation time, an object the listing lacks) still apply. If that read answered the object above the
    kept detail's number with a whole detail (`Detailed`, `Whole`, not `Unconfirmed`) whose digest differs from the
    kept detail's, computed by the same pure helper under the read's definitions setting, the kept detail is older than the server's: it leaves as an exit
    (raising `droppedAt`) and sends one `evicted`, so a hover fetches it again, and the overlay never answers with
    an older detail; in every other case the kept detail stays. A detail leaves the queue when a save that includes it commits, or when a commit stores
    that object with a `detailFetch` at or above it, or with a different creation time under a listing whose
    sequence is above the detail's `detailFetch`, or when such a listing lacks the object. A detail the job merged only into held copies (a unit
    with no disk copy, or no store) leaves once every fully hot copy at the slot's version has it, a copy that counted it as dropped
    excepted; a hydrated one leaves only once
    every hydrating connection's copy has it, and otherwise stays in the overlay.
    Nothing re-applies it afterwards, so no two connections trade
    re-applies. When a scope's last connection closes, the job runs for its pending details within its own deadline
    and then drops what is left, as Dropped details (raising `droppedAt`); a sign-out's drop counts the same way,
    and a Clear, a key reset or a mode change drops them at once, raising nothing (for kept
    hydrate details, the exits in Hydrate's details are kept).
  - **A slower read can't undo it.** The unit's slot keeps `applied`: the highest per-object fetch number its current
    version holds, from every path that writes details (pass 2, `DetailAsync`, `Apply`, hydrate, the 4 h re-read). A
    read whose number is below it began before some held detail was fetched, so it merges those details before it is
    saved (Storage, The unit coordinator).
  - **Without a store** (unconfigured, saving off, or the store held by another process) the fetch numbers come from the
    same in-memory counter (Storage, The counter), which orders details within the backend the same way. Numbers taken
    before the counter first adopted a store's ceiling in this backend's life are never saved: a unit saved later records 0 for them, as a pre-configure read
    records sequence 0, so they can't sit above the store's counter.
- **The 4 h background re-read** (`SweepDatasetAsync`) chooses what to get from the hot names and facts only
  (`Facts.Detailed`), not from `EntriesOf`, which today it calls before a pass of about 33 minutes. It compares each
  fetched object's digest with the one in Names. Only at the end of the pass, and only if a digest differs (counting `Unconfirmed` and `PutBack` objects as
  changed, as the whole-detail rule says), does it
  load the dataset's cold parts and apply the changes as `Apply` does, directly, never through the bounded queue,
  so a due re-read can't push out another dataset and make it due in turn.
- **`language.hydrate`.**
  - Its fetched details go into the pending set as `Apply`'s do, and it answers once they are there, with its
    existing statuses, so the overlay answers the next lookup and the `Apply` job saves them. It loads no cold part
    itself, so it stays on the `Metadata` lane with its 15 s deadline, and no new status is added.
  - The renderer records targets as attempted before the answer (`recordBounded(attempted, …)`, `IndexCompletionService.ts:742`) and clears them only through
    `clearConnectionCaches`, on reconnect. A target whose outcome is `error` or `throttled` is now un-recorded, and so is every target of a request
    that fails as a whole (a timeout, `TOO_MANY_REQUESTS`, a transport error), which returns no outcomes
    (`IndexCompletionService.ts:746`), so a timeout is retried later instead of never.
  - A dataset outside the index keeps today's direct path: hydrate builds or updates its `HydratedOnlyDatasets` unit
    in memory at once, never saved (`ObjectSearchService.BigQuery.cs:2023`), so a public dataset's fetched schema
    answers straight away and is never dropped by the job.
  - A detail for a stub-only dataset is applied by the job after the dataset's names load. It is merged into the real
    dataset, never into a one-object unit added to `HydratedOnlyDatasets`, which would make `EditorLookup` answer
    `absent` for every other object.
  - A `pendingPass2` dataset, and one with no disk copy, take hydrate's details as `Apply`'s rules above say.
- **DDL marks and cold parts.**
  - A BigQuery mark of one dataset records the mark in its slot, turns its row into a hint row (Storage, The unit
    coordinator) and drops its cold parts, as not saved. K3's retry makes sure the next check reads it whole.
  - **A whole-project mark** (decision D13) changes from today. Today it deletes every held dataset's file
    (`MarkProjectStale`); it sets `StaleProjects`, which forces whole reads, refuses saves and `Apply`, and keeps saved
    datasets from loading; and the store-level mark deletes every file of the project for the whole principal
    (`DropProjectWork`) and records a project-wide stale key. Under this plan, in T-3b:
    - the mark keeps the stored rows and cold parts. There is no `DropProjectWork` and no key refusing saves;
    - `StaleProjects` means "list this project's datasets again" and refuses nothing. `Spread`
      (`ObjectSearchService.BigQuery.cs:478`) gives each dataset a re-list mark in a set of its own (not `Stale`, which
      forces a whole read, `:649`, and not `Due`), cleared only once that dataset's own
      listing has finished. K1 counts it as one project;
    - the connection that ran the script re-lists at its next search or run, other connections at their next check,
      at the rate limiter's normal pace. A dataset whose listing changed is re-read as today. The unit coordinator
      (Storage) keeps an older read from winning;
    - one script whose targets are unknown therefore no longer throws away thousands of datasets;
    - T-3b checks each call site (including `Freshness.cs:135` and `IsScopeCoveredLocked`) and updates the two
      documented guarantees that a read begun before the DDL is never saved (object-search.md's Saved index, and
      architecture.md). They still hold for a mark of one dataset.
  - **What a listing can't see.** A listing catches `CREATE OR REPLACE` of a table (a new creation time) and `ALTER` of
    routines and models (a moved last change). It does not catch `ALTER VIEW`, `ALTER MATERIALIZED VIEW`, an in-place
    `ALTER TABLE`, or `CREATE OR REPLACE` of a date shard that isn't the newest (`tables.list` has no last-change time).
    Such DDL still marks its own dataset when its target is known. With unknown targets it is caught at the
    background re-read's pace, which is documented.
  - A SQL Server mark keeps the cold parts and the stored rows. The next check's fingerprint decides, and a selective
    re-read loads what it merges.

### What the limit covers

**Index memory limit** runs from 512 MiB, its default (decision D10), to its maximum of 16 GiB. Everything the index holds
in memory is charged to the one budget:

- stubs, names, and hot children, definitions and listings;
- resource sets: still forced, since every connection needs them, and they are a few MiB;
- builds in flight, `pendingPass2` datasets' non-name charge, and queued unwritten units;
- tiers a lease still holds after eviction, until the last lease ends;
- the cold scans' scratch.

**The shares at the minimum, which is the default, and at 1 GiB:**

| Share | Formula | 512 MiB | 1 GiB |
| --- | --- | --- | --- |
| Build allowance | `min(limit / 4, 256 MiB)` | 128 MiB | 256 MiB |
| Interactive reserve | `min(32 MiB, limit / 8)` | 32 MiB | 32 MiB |
| Cold-scan scratch | `min(16 MiB, limit / 16)` | 16 MiB | 16 MiB |
| Names cap | `min(limit / 2, limit − the three above − stubs − forced)` | up to 256 MiB | up to 512 MiB |

There is no cliff. The 512 MiB minimum leaves every share positive, so the special cases a 64 MiB limit needed (an
allowance floor, no reserve below 128 MiB) are gone. At the minimum, with names at the cap and a build holding its
whole allowance, hot children, definitions and listings still have about 80 MiB less stubs and forced, or none
if those pass 80 MiB.

**Scratch is held back like the reserve.** Builds, background loads and queued writes never use the interactive reserve
or the scan scratch, whether or not a scan runs, so a 100 ms scan slice never evicts against a build.

**SQLite's own memory is pinned, not charged.** Every connection sets `cache_size` (2 MiB on the writer, 1 MiB on each
reader) and `mmap_size = 0`, so a 2 GiB scan never grows the native heap or the resident set, and no mapping keeps the
file open on Windows past a Clear. The seven connections cost about 9 MiB outside the budget, which the Memory
panel shows.

**One admission rule.** Anything new is admitted only if what is held stays within the limit, with the forced resource
sets already counted. When something does not fit, eviction frees what it can. If that is not enough (leased tiers,
parts with no saved copy that can't be evicted, texts other units share), a build waits for queued writes, and then falls back to today's
left-out rules. Builds in flight plus queued writes stay within the allowance. Three things sit outside that bound and
are still within the limit: a unit read alone (Building inside the limit), which has its own bound; and two kinds of
unit that are already charged and counted once, as held: fully hot units announced to the store again, which are
written first, and what units refused for disk space keep.

**Charges per tier.** A tier's own structures (entries, `Pooled` slots, `ObjectDetails`, facts, lookup arrays,
ownership maps) are charged to that tier, and eviction gives back exactly that. Pooled texts can't be split that way:
`StringPool` charges a text once, to whoever acquires it first, and frees it when its last reference goes. So:

- eviction counts what `StringPool.Release` actually gave back, as it does today;
- **the names cap counts texts exactly.** `StringPool.Entry` gains a `NamesRefs` count beside `Refs`, incremented by
  Names tiers only (never by resource sets, which are counted as forced), and the pool keeps the total bytes of entries with `NamesRefs > 0`. The cap compares Names'
  structures plus that total, so 300k unique object names never escape it, at O(1) per acquire and release.

**The limit reaches the backend at once.** Today `objectExplorer.search.memoryLimitMiB` is sent only inside
`explorer.index` when a build starts, so a change in Tools › Options does nothing until the next build. A main-only
control method, `explorer.index.setMemoryLimit`, mirrors `results.setMemoryLimit`: main sends it at backend start and
on every change. It is added in the five places with no renderer schema, on the control lane in `SqlService.LaneOf` and in
`Providers.BothMethods`, as `results.setMemoryLimit` is, and lowering it evicts at once.

**Rebuild credit.** A rebuild may reuse its predecessor's hot charge as credit, never a tier already evicted. The
predecessor is pinned while the build runs. Pinning is atomic with the lookup (`GetAndPin` under
`ConnectionIndex.gate`), and a predecessor already dropped gives no credit. K20 fixes the two places where credit is
wrong today.

What can take the index past the limit: the resource sets' forced charge; a rebuild's forced credit (never more than
what it replaces, given back when the new read is dropped); and, after the limit is lowered, parts with no saved copy
that can't be evicted, leased tiers and shared texts until writes finish and leases end. Nothing new is admitted meanwhile. Every other
credit move goes through the admission rule. The Memory panel shows each part.

### Storage: one SQLite database

The saved index moves from one file per unit into one SQLite database per store (decision D16), written by one
backend at a time (decision D18). The folder, the key in main, the no-key-store rule and the unencrypted
setting stay, and so does the 30-day rule, now by the later of last use and last save, and skipping held units (Use and the sweep).

- **The dependency.** `Microsoft.Data.Sqlite.Core` with `SQLitePCLRaw.bundle_e_sqlite3`, which ships a native
  `e_sqlite3`. SQLite is public domain and the Microsoft packages are MIT and Apache-2.0; the project's own no-license
  rule is untouched. T-1a's packaging checklist:
  - the backend's `RuntimeIdentifiers` are win-x64, linux-x64 and osx-arm64, and only those natives ship;
  - `tests/backend-restore.test.ts`' lockfile parity and its rule of no runtime-pack downloads on a plain restore
    still pass with the new packages;
  - `SQLitePCL.Batteries_V2.Init()` runs once at backend start, before the store opens, and `health` reports
    `sqlite3_libversion()` from a native call, which `packaged-smoke.mjs` asserts: the packaged smoke runs without a
    key store, so it never opens the store, and would otherwise never load the native library;
  - Linux's floor for the saved index is glibc 2.34 (agreed with the owner): the bundled `libe_sqlite3.so` needs it,
    while Electron needs 2.25 and .NET 2.27, so RHEL 8, Debian 11 and Ubuntu 20.04 run store-less (the native doesn't
    load, `health` has no `sqliteVersion`, nothing fails). `build/backend-check.cjs` refuses a native that needs more;
    T-1b's cutover states the floor in README.md's Linux row and object-search.md, and shows the store-less reason
    (the native didn't load) on the Memory panel's Saved on disk line (the index line's store states are T-6's); a
    SQLite native built for an older glibc is a separate lane if wanted;
  - `backend/package-licenses.json` is regenerated (`node scripts/package-licenses.mjs`), and the native library's
    licence passes `tests/backend-licenses.test.ts`;
  - `build/backend-check.cjs` asserts `e_sqlite3.dll`, `libe_sqlite3.so` or `libe_sqlite3.dylib` is present for the
    target RID, at the path the RID publish actually uses (the publish root, not `runtimes/<rid>/native/`, which T-1a
    confirms per RID);
  - on macOS, `electron-builder.yml` sets `mac.identity: null` today, so builds are unsigned. T-1a checks that
    `libe_sqlite3.dylib` loads on osx-arm64 with ad-hoc signing (Apple silicon refuses unsigned native code), and that
    `extraResources` natives get signed once an identity is configured;
  - the CI lanes and the WSL smoke stay on `dotnet build`: a framework-dependent build resolves the native library
    from `runtimes/<rid>/native/` through its `deps.json`, and a RID-specific publish turns on ReadyToRun and the
    runtime-pack downloads that `tests/backend-restore.test.ts` keeps out of a plain restore. The published layout is
    checked where a publish already runs: the bench lane (`dotnet publish -r linux-x64`) loads the store and reads
    `health`'s `sqlite3_libversion()`, and the packaged smoke asserts it per RID.
- **One writer, by lock** (D18). Main already allows one instance per profile, so the store needs no protocol between
  processes. When the store is configured, the backend opens `SearchIndex/store.lock` with `FileShare.None` and keeps
  it open while it uses the store. The OS releases it when the process exits or is killed (.NET takes an advisory
  `flock` on Linux and macOS). Only the holder opens the database:
  - **the old backend lets go first.** In `SqlService.BeginShutdown`, which `ProtocolHost` calls at stdin's end
    before it cancels requests in flight and before anything else drains (BigQuery sessions, SSIS or object actions
    can drain for up to two minutes), a backend sets the store's closing flag, which stops new block batches, swaps, part loads and every other reader
    slice, cold scans included (it doesn't bump the epoch, which would fence the hint rows and marks shutdown still
    commits). Then, in this order:
    - it interrupts the reader connections' statements in flight (`sqlite3_interrupt`), each under that
      connection's handle guard, which its close also takes, since interrupting a handle that may be closing is
      unsafe and an `SqliteConnection` can't be disposed while another thread runs a command on it. An interrupt that
      lands between a slice's closing-flag check and its first step does nothing, so it repeats every 10 ms, on
      reader handles only, until every reader slice has ended. The writer is interrupted only while its current item
      is a checkpoint or an `incremental_vacuum` step, every 10 ms like the readers for the same reason (SQLite clears
      the flag when a statement starts with none active, so a repeat never reaches the next item); the writer queue
      checks the closing flag between items and starts no further checkpoint or vacuum step;
    - it lets the writer's current transaction finish, since each is a short slice, and interrupts it only past a
      250 ms grace, repeating every 10 ms until it ends; an interrupted transaction rolls back and is left to the next open, as after a crash, and nothing
      is queued again;
    - if no Clear is pending, it turns every pending `Apply` detail into a raise of its slot's `droppedAt` (Dropped
      details), then commits its queued hint rows, marks and `droppedAt` items, as `IndexStore.Dispose` performs
      queued deletions today; if one is, it skips them, since they belong to the file being deleted. A check quits
      inside the coalescing window;
    - it closes every connection with SQLite's checkpoint on close turned off (`SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE`),
      so a full `-wal` never holds up the close; the next open recovers from it;
    - only then does a pending Clear delete `index-<n>.db`, `-wal` and `-shm`, since Windows refuses the delete while
      any connection has the file open, with any lower number left; it makes no next file, which the next open does. A
      database it can't delete keeps its `-wal`, and an empty `index-<n+1>.db-journal` then makes the next open start a
      new file above it rather than reopen the cleared store;
    - it releases the lock.

    The whole sequence is idempotent (`SqlService.Dispose` calls `BeginShutdown` again) and bounded by 1 s, commits
    included, with a short busy timeout at shutdown; what doesn't finish is left to the next open, as after a crash.
    If closing takes more than that, it keeps the lock, which the OS releases when the process exits or main kills
    it, and the new backend's retry covers the gap;
  - **a backend restart** overlaps the old backend while it closes (`BackendSupervisor.restart` launches the next one,
    then ends the old one's stdin). The new backend tries the lock with backoff (100 ms up to 1 s). `explorer.indexStore.configure`
    never waits for it: it has a 10 s deadline and main doesn't resend it, so it tries the lock once without
    blocking, starts the retry in the background, and returns. A build or connect
    that needs saved units waits for the lock, at most 15 s as `WaitForLookupAsync` waits for an initial build, so a
    restart doesn't read thousands of datasets from the server again. A read that started without the store is saved
    like a read begun before the store is configured (Generations);
  - **a lock still held after 15 s** belongs to a predecessor that hung, which main kills after its grace, or to a
    process outside this app's single-instance lock (a test or a tool started on the same folder). This backend goes on
    without a store: the index line says the saved index is in use elsewhere, and the backend tries the lock again
    every 30 s and at each configure. Clear answers a value error saying the saved index is in use elsewhere, and
    touches no file and drops nothing. The store status's `mode`, a strict enum in `port-messages.ts` that main drops
    a status outside of, gains the held-elsewhere and damaged states in T-1b, in the contract, C# and zod;
  - the lock file is link-checked like the database files and never deleted.

  Everything the store coordinates is therefore in one process: the counter, writes in flight, held copies, use and
  Clear. The concurrency left is between connections and builds of one backend, which the unit coordinator
  (Generations) decides in memory.
- **The file.** `index-<n>.db` (Clear, key reset and mode says how n moves), with its `-wal` and `-shm` files, in the
  existing `SearchIndex` folder. Numbers start at 0 (`index-0.db`). The store uses the highest n and deletes every lower one when it opens. A new file takes 1 more than the highest
  n among `.db`, `-wal`, `-shm` and `-journal` files, so a `-wal` left behind when a delete was refused never sits
  beside a new database. On Unix the store creates `index-<n>.db` with mode 0600 before SQLite opens it, as today's
  files are (`IndexFile.cs:123`), since SQLite creates files under the umask and its `-wal` and `-shm` copy the
  database's mode. Development
  builds' `.vidx` files and their temp files (including `RF*.TMP` left by `File.Replace`) are deleted once when the
  store first opens. The folder's name check (`IndexStoreLimits.FolderName`) still guards it, and the store refuses to
  open any of the files if it is a link.
- **Settings.** `journal_mode=WAL`, `synchronous=NORMAL` (decision D14), `busy_timeout=5000`,
  `auto_vacuum=INCREMENTAL`, `temp_store=MEMORY`, no foreign keys (blocks are written before their unit's row exists
  and deleted in batches after it, so no table carries a foreign key or cascade), `journal_size_limit` of 32 MiB (so
  `-wal` doesn't stay at its high-water mark after a heavy build), `wal_autocheckpoint=0` on the writer (SQLitePCLRaw exposes no
  `sqlite3_wal_hook`, and neither does Microsoft.Data.Sqlite): checkpoints run as writer-queue items of their own,
  between transactions and outside any slot lock, so a swap's commit never runs one. The writer adds up the bytes its
  transactions write (blocks and rows, counted in C# with no native call, converted to pages with a margin for
  B-tree pages, plus each `incremental_vacuum` step's page count, which the step bounds; T-1a confirms the hook's
  absence) and queues one passive checkpoint, coalesced, once that passes 1,000 pages since the last,
  SQLite's own default, and the idle `TRUNCATE` below resets the file; a `-wal` an earlier session left (every close leaves it) makes both due at open, so sessions that each write little never let it grow; a check covers a build queuing checkpoints, and `Pooling=False` in the connection string, since
  the store owns its fixed connections and a pooled one would keep the file open after `Dispose` (and block deleting
  it on Windows). Every connection pins `cache_size` and `mmap_size = 0` (What the limit covers). `page_size` and
  `auto_vacuum` are set on a new file before `journal_mode=WAL` and before the first table: `page_size` can't change
  once the file is in WAL, and `auto_vacuum` set later silently stays off, so both are read back after creation and a
  mismatch counts as damage. A new file that refuses WAL (a network share, a file system without shared memory) is
  reported unavailable, not damaged, and removed; an existing file that doesn't come back in WAL is damage.
  `cache_size` is set in negative KiB. The page size is a store option: 16 KiB, which T-1b's
  `--index-page-size-bench` (4 to 32 KiB) picked ([object-search.md](object-search.md#index-layout) has the measurements).
- **Transactions.** Every write transaction is `BEGIN IMMEDIATE` on the one writer connection. It never waits on
  another writer; WAL readers never block it, but a checkpoint or recovery lock, or a tool outside Varia writing the
  file, can still make SQLite busy, and an immediate transaction meets that at `BEGIN`, never part way through. `SQLITE_BUSY` and `SQLITE_LOCKED` are retried a bounded number of
  times with backoff, then fail as a value.
- **No snapshot outlives a slice.** No reader or transaction is held across an IPC round trip or longer than one
  slice of about 100 ms, so WAL checkpoints are never pinned and the `-wal` file stays small. Scans page by key
  (Searching cold parts).
- **Connections.** One writer connection on the store's thread, whose queue puts swaps and counter reservations ahead
  of block writes, deferred deletes, sweeps and `incremental_vacuum`. Reader connections that WAL never blocks behind
  the writer, in three pools: 2 for cold scans, 2 for interactive loads (hover, Go To Definition, completion,
  Properties, Peek, the details pane), and 2 for background loads (merges, the `Apply` job, the 4 h re-read, pass 1 of
  changed datasets, adopting newer generations). Background loads never take an interactive reader.
- **The counter.** Listing sequences, fetch numbers and generations come from one Interlocked counter in memory, one
  for the whole backend, with or without a store. The store reserves numbers 4,096 at a time: when the counter reaches
  its ceiling, the writer runs `UPDATE meta SET counter = MAX(counter, @ceiling)` with an absolute ceiling, ahead of
  anything else. When the backend opens a store, a new one after a Clear included, the counter becomes
  the highest of `meta.counter`, the numbers in the `units` rows' clear columns, and its value in memory, and that ceiling is written at once, so a file made after a Clear never
  starts below the sequences of units announced to it again. No number past a ceiling not yet committed is used for a generation: a reservation that fails its bounded retries
  gives the store up for the session, as a second damaged file does (Damage). A number is never handed out twice, even after a crash,
  which skips at most the rest of a range, and 32 BigQuery readers' fetch numbers cost no transactions of their own. A
  check covers a Clear, a reopen, then a read's save.
- **Constant SQL.** The store's statements are constant text with values as parameters, in one class (`IndexDbSql`)
  with its own offline lint, like `ObjectSearchSql`'s. architecture.md's list of SQL paths gains it.

**The schema** (schema version 1, shipped in 0.10.0; decision D7). A later lane may still bump it: every build starts a
store of another version over, so a bump costs each user one full read of their indexes after updating.

| Table | Holds |
| --- | --- |
| `meta` | One row (id 1): the schema version, a random store id, the mode (encrypted or unencrypted), a key check (an HMAC of the store id under the "key-check" subkey, so a wrong key is told at open without any GCM nonce), and the counter's reserved ceiling |
| `units` | One row per unit: its id (an HMAC of scope and unit under the names key, 32 bytes), its scope's HMAC (in a partial covering index `units(scope_hmac, names_bytes, generation) WHERE generation IS NOT NULL`, so startup's sum reads the index alone (`generation` is a column of it because SQLite counts a partial index as covering only when the column its WHERE term reads is in the index); SQLite matches a partial index only against the query's own literal terms, so every query meant to use it repeats `generation IS NOT NULL` as text, never as a parameter, and `IndexDbSql`'s check runs `EXPLAIN QUERY PLAN` on each), the current generation (NULL on a hint row), the generation's salt (in clear), its sealed header (stub, sync, listing identity and digest, tiers, kind mask, sizes), its stored bytes, `last_bytes` (kept on a hint row) and its Names' bytes (`names_bytes`: an upper bound on the Names tier's memory charge, counting every text in full whatever `StringPool` shares, not its sealed size, in clear like stored bytes), when it was saved, the too-large flag (larger than the disk limit) and the names-too-large flag (`names_bytes` above startup's bound). The listing sequence, `applied`, the last mark's number and `droppedAt`, in clear, from which the unit coordinator seeds its slots (Generations); no tombstone cause or predicate. Small (no names or use time in it), so sweeps read small rows |
| `unit_names` | The Names section inline when it fits one block: unit id, generation and the sealed block, keyed by (unit, generation) so a new generation never overwrites the current one. A connect joins its scope's live `units` rows to this key, without touching `parts`, so no second scope index is written |
| `unit_child_names` | Children range 1's blocks: unit id, generation, scope HMAC, block number and the sealed block, keyed by (unit, generation, block) and indexed by (scope, unit, generation, block), so a child-name scan over 5,000 datasets is one sequential scan of a compact table, as Names' is, never thousands of seeks in `parts` between 1 MiB definition and listing blocks |
| `unit_use` | `used_at` per unit id, so the use batches rewrite about 40 bytes a row, never a row holding names |
| `parts` | One row per stored block of the other sections, and of Names when it needs more than one block: unit id, generation, section, block number, and the sealed block. An ordinary rowid table (SQLite advises against `WITHOUT ROWID` for large rows), with a unique index on (unit, generation, section, block) |
| `filters` | T-7's filters, if T-7 is needed: unit id, generation, section, block number and the sealed filter, keyed by all four, so a unit's cold-names digest never shares a key with Definitions block 0. Sealed under a "filters" HKDF subkey and the generation's salt, with the same 12-byte nonce layout and associated data as blocks. Written, swapped, swept and cleared with their generation |

**Keys and sealing.**

- The data key stays in main. The backend derives five subkeys with HKDF, labelled "Varia index store v1 " and then
  "names" (the HMAC key for row ids and scope ids, used in both modes), "header", "blocks", "filters" and "key-check".
- Each generation of a unit has a random 32-byte salt, stored in clear in its `units` row (as today's clear prefix
  holds the file's salt). Two keys are derived from it: a header key, HKDF of the "header" subkey and the salt, used
  once with a zero nonce, as today's header key is; and a block key from the "blocks" subkey and the salt, under which
  a block's nonce is 12 bytes: its section (32 bits) then its block number (64 bits). No nonce repeats under a key, because every save takes a new salt.
- Each header and block is AES-256-GCM. Its associated data is the store id, unit id, generation,
  section, block number and length (the header binds the store id, unit id and generation), so no block can be moved
  to another unit, generation or position, or cut short.
- **Unencrypted mode** stores blocks zstd-compressed with a plain SHA-256 of the same associated data and the block
  beside it, for integrity against damage only, so it adds nothing a reader of the file could not compute. Row ids are
  still HMACs under the names key derived from main's store key, as file names are today (`IndexStore.cs:240`).
- **What the database reveals** is about what the folder reveals today: how many units, their sizes, and when each was
  saved and used, plus each unit's block count per section and its `names_bytes` (still no object names or SQL
  text). In encrypted mode, freed pages may hold old ciphertext until reused or vacuumed, never plaintext. In
  unencrypted mode they may hold old compressed text. So switching from unencrypted to encrypted or off, a key reset,
  and every Clear delete the file instead of its rows (Clear, key reset and mode).

**Clear, key reset and mode.** One backend holds the store, so each of these is a few steps in that backend:

- it bumps the store's in-memory epoch, so writes and part loads in flight abandon at their next slice, and cancels
  live cold scans. The new epoch belongs to the file that opens for it: until that open, nothing of it is queued, read
  or written, so none of its work lands in the file being deleted;
- it closes every connection to the store once their slices end, then deletes `index-<n>.db`, `-wal` and `-shm`
  (each link-checked first) and creates `index-<n+1>.db`, in a few milliseconds whatever the file's size. Turning
  saving off deletes and creates nothing new. With saving off, the store's start and `Dispose` delete any
  `index-*.db` files, their sidecars and `damaged-index.db` left behind (a scanner can hold one open past the turn-off
  and the app may exit before a next open), each link-checked;
- **if a file can't be deleted** (on Windows another program, such as a backup tool or a scanner, can hold it open
  without delete sharing), the new store is made anyway, and the old files are deleted at the next open, or within a
  minute meanwhile. Numbering is what makes this safe: the store only ever opens the highest n, and a saving-off cleanup
  that can't delete a file leaves an empty `index-<n+1>.db-journal` above it, so turning saving on again starts a new file;
- **a key-check or mode mismatch at open** means main has a new key (it reset or regenerated one, K4) or the mode
  changed in Tools › Options, since main configures the one backend with what it holds. The store starts over the
  same way. Only the lock holder opens the store, so no reload or retry is needed;
- **under `noKeyStore`** an encrypted file is kept, as today's encrypted files are (`IndexStore.cs:685`, `:694`).
  Under `noKeyStore`, holding the lock, the store reads `meta.mode`: a clear-text file is deleted with its sidecars
  and `damaged-index.db`, and an encrypted one is left untouched. Under `clearText` (which main sends only without a
  key store, after the user opts in) an encrypted file is a mode change (D6): the store starts over in clear text,
  as for any mode mismatch, so no stale encrypted copy can come back later without the clear-text period's DDL
  marks. A user who opted in and whose key store answers only on some launches therefore rebuilds at each flip,
  which D6 and the setting's description say.

**Sections and blocks.** A unit's sections are Names, Listing, Children range 1, Children range 2 and Definitions. Each
is stored as blocks, one row each, so any section, range or block is read on its own.

- **Names:** blocks of about 256 KiB of plain data, with the entries of names-tier objects and BigQuery's lean facts.
  The encoder learns the block count only at the end (the summary carries none), so the store holds the first block back
  and writes it to `unit_names` only if it is the only one; otherwise every Names block goes to `parts`.
- **Listing:** blocks of about 1 MiB, the rows in object id order, as `SqlListing.ToBytes` writes them.
- **Children range 1:** blocks of about 256 KiB. Each holds the child entries of a run of parents (name, shape, parent
  entry, and for a BigQuery column its type's text id) with a block-local string table, so a cold child-name scan
  resolves a block within its scratch without the rest of the unit and keeps a column hit's type (`ObjectSearchHit`'s
  `type`, read from `ObjectDetails` today). Types repeat, so the string table holds each once. This is all a
  child-name scan reads, and it has its own table (`unit_child_names`).
- **Children range 2:** blocks with `ObjectDetails` (SQL Server's type names and keys), table descriptions and column
  descriptions, often more than half the section. Part loads read both ranges.
- **Definitions:** blocks of up to 1 MiB of UTF-8 text before compression, compressed as one zstd frame per block, each
  with its own ownership map, so a scan or a T-7 filter can skip a block by itself, and a scan unpacks a block with one
  decompress and one `SearchValues` pass. Across a block, module texts compress much better than as separate frames.
  Memory keeps `PackedText`'s per-definition frames, which the pool shares by content, so a part load packs each long
  definition again; T-1b benches that against a load of `PackedText` frames stored as they are, and keeps the block
  format only if a 300k-object database's Definitions load within 2× the time. **Measured in T-1b** (`--index-codec-bench`,
  300,002 objects, 30,000 packed texts): the block format's Definitions part loads in 216 ms against 61 ms (3.5×), for
  1.44 MB on disk against 8.84 MB, so Definitions blocks store each text's `PackedText` frame as it is (form 3), still up
  to 1 MiB a block with its ownership map, and a scan unpacks frame by frame as memory's scan does.
- **Oversized texts.** A definition larger than a block, up to `ObjectIndexLimits.DefinitionChars` (1,000,000
  characters, up to 3 MB of UTF-8), gets a block of its own. That includes a raw UTF-16 string that `PackedText` can't
  pack (an unpaired surrogate), stored raw at up to 2 MB and flagged. A block is always read, authenticated and
  unpacked whole: GCM output can't be trusted before its tag is checked. It is decrypted in place (`AesGcm.Decrypt`
  with one buffer for ciphertext and plaintext), decompressed, and transcoded to UTF-16 into the freed ciphertext
  buffer only if the byte pre-filter passes it (Searching cold parts), so an oversized block peaks at about 6 MiB
  (3 MB of UTF-8 beside a buffer reused for 3 MB in and 2 MB out), leaving room in each scan's 8 MiB share for the
  Names blocks a stub-only unit's hits read.
- **Empty sections** have no rows. The header lists the blocks each section has, so a missing block is told from an
  empty section.

**Generations and the unit coordinator.**

- **Writes in two steps.** A save takes its new generation number from the counter. It writes the generation's blocks
  in several short transactions; they are invisible while `units` still points at the old generation. A last short
  transaction makes it current with one statement, `INSERT INTO units … ON CONFLICT(id) DO UPDATE SET … WHERE
  units.generation IS @expected`, so it takes well under a millisecond. The coordinator decided the save before its
  blocks were written and checks again at the commit (below), so only a bug fails that condition: a check fails if
  one does, and the save is dropped. Then the old
  generation's `parts`, `unit_names`, `unit_child_names` and `filters` rows are deleted in short batched transactions
  on the writer thread, so a large SQL Server database's hundreds of blocks never hold the writer lock. A save that
  is refused or abandoned deletes the blocks it wrote the same way.
- **The unit coordinator.** Every read, write, mark and merge runs in this one backend (D18), so the store decides
  between them in memory, never in SQL. `IndexStore` keeps a slot per (scope, unit) that a connected source holds or
  that has a read or write in flight, dropped when it has neither. A slot holds the current stored generation (none
  for a hint row or no row), whether that has blocks, the listing sequence the unit's current version carries, the
  number of its last DDL mark, `applied` (the highest fetch number its current version holds), and a version that
  moves only under the unit's turn, at a save's commit or disk refusal (merges into held copies never move it,
  though they raise `applied`), with
  a count of the held copies at that version and `droppedAt` (Dropped details). Each held copy records the version
  it reflects, and the count, of fully hot copies only, changes under the slot's lock once when a copy becomes fully hot at the
  version (put so, its last cold part loaded, or a commit or refusal making an already fully hot copy
  the current version) and once when it leaves (moved, released, or any tier evicted), so a copy that can no longer be re-offered
  or take merges never keeps a version alive. A copy handled as refused because its save lost is never re-offered, whether or not it is counted. A slot is about
  80 bytes, charged with stubs, plus a small list of handles to the held copies of the unit, one per connection
  that holds it (about 32 bytes each, charged the same way), whose `droppedAt`, built-by number, `applied` and two
  flags (counted, and refused because its save lost) are interlocked fields of the handle, not of the connection's
  state, so the slot's lock writes them without any `State.Gate`. A handle lives as long as its copy: added when
  the copy is put, removed only when it is released or replaced, under the slot's lock; the count is the handles
  whose counted flag is set, which changes as the count rule says, and a tier evicted clears that flag, never the
  handle. The copy reads its fields from the handle. A copy's built-by number is the one definition of a pass's lowest
  number: for a pass 2, its first batch's; for a 4 h pass, its first call's; for a pass-1 flush or a SQL Server
  read, its listing's; a merge, an `Apply` save, an adoption or an announce keeps the number of the copy it came from. The row keeps the listing sequence, `applied`, the last mark's number and `droppedAt` in clear
  columns, written with every save and hint row (and `droppedAt` by a small writer item of its own when it rises or
  clears), with no store a slot whose `droppedAt` is set is kept pinned until its scope's last connection closes (a later
  connect reads the unit whole anyway), and a new slot starts from its row's, so a slot dropped while
  another connection's read was still listing loses nothing: that read meets the same numbers when it reaches the
  unit. The row's numbers only seed slots; every decision is made in memory, never by a SQL predicate, apart from the number-0 rule's absent-row test
  (`ON CONFLICT DO NOTHING`), since a slot can't tell a hint row from no row. A slot can be
  created in memory as a placeholder (by `Sink.Stale`, which runs no SQL, or by a read reaching the unit), but only a
  writer-queue item seeds it, at swap priority and ordered with every commit, so a seed never reads a row the sweep
  or a hint row has since changed. A mark recorded in a placeholder is combined with the seeded mark by the higher
  number, and no turn is granted and no acceptance rule evaluated until the seed has landed. With no store open
  (unconfigured, saving off, no key store, held elsewhere, given up) a placeholder is seeded at once as "no row" with
  zero numbers, and seeds still queued when the store is given up complete the same way; when a store opens, every
  existing slot is re-seeded by a writer item that takes the higher of the row's numbers and its own, except that
  numbers and versions made before the counter adopted the store's ceiling count as 0, so a store-less number
  taken before configure never outranks the store's own; a set store-less `droppedAt` becomes 1 instead, never 0 (the slot's is written to the row; a copy's stays the
  copy's), so it stays set until a pass begun after configure clears it. A slot with a
  mark is kept, pinned, while any read numbered below that mark is in flight, so a Clear, a damaged-file
  replacement or the 30-day removal taking the row never forgets the mark before that read reaches the unit.
  - **A save moves the slot only when it ends**: its version, listing and `applied` move at its commit or its disk
    refusal, never at the decision, so a fenced save leaves the slot as it was and is re-decided against that. An
    in-memory merge into a held copy at the slot's version (an `Apply` into a unit with no disk copy, a merge into
    `pendingPass2`) raises the slot's `applied` alone, under the slot's lock as it lands (a commit sets `applied` to the higher of
    the slot's and the save's), so a slower read numbered
    below the merged details never passes the whole-read rule and the gone-version rule compares with them too.
  - **Every version move takes the unit's turn**: only saves move it, the `Apply` job's included. A merge into held
    copies, a `pendingPass2` dataset's among them (pass 2's save carries it), moves none, so the commit's version
    check fails only for a bug.
  - **One write per unit at a time.** A save, the `Apply` job and a re-offer take the unit's write turn, a queue per
    slot. Waiting for it holds no gate, lease or reader, and a turn holder never waits for memory: what a save needs
    is reserved before it takes the turn. A pass-1 batch takes each dataset's turn without waiting, and a dataset
    whose turn is taken is flushed alone after the batch. The sweep decides on the writer thread inside its own transaction:
    for each unit it would push out or remove it try-takes the turn (skipping a unit whose turn is held), creating
    and pinning a slot for a unit that has none, and holds those turns and pins until the transaction ends. Only
    after it commits does it set those slots to no generation and no blocks, under their locks; a transaction that
    fails (`SQLITE_FULL` on a full disk, an I/O error) changes no slot. So no save or slot seed meets a row the
    sweep is about to change, and no slot says a row is gone that is still there.
  - **Checked again at the commit.** Marks and damaged-block hint rows don't wait for the turn, so the swap's
    transaction checks, under the slot's lock, that the slot's last mark is still below the save's number; if not,
    the save is dropped and its blocks go to the deferred delete, so a mark during a long write of a large BigQuery
    dataset still stops it. A damaged-block hint row never drops a save. Every hint-row write (a mark, a damaged
    block, a refusal, the sweep) is conditional on the generation it replaces (`WHERE generation IS @replaced`, or
    an insert where the unit has no row), and only its commit sets the slot to no generation and no blocks, under
    the slot's lock, and queues the replaced generation for the deferred delete; one that matches nothing (a newer
    save committed first) is a no-op, and one that fails changes no slot. A mark's write that fails keeps its slot
    pinned with the mark and is queued again, a bounded number of times, after which the store is given up as for a
    failed counter reservation, so a mark is never lost. A write the epoch fences (a Clear or a file replacement came first) is a no-op, never a failure that is retried:
    the new file gets the slot's marks as Slots across a new file says. Each epoch bump records its cause. A write fenced by a
    damaged-file replacement is not lost, as Damage says: a fenced `Apply` puts its details back as pending, using
    no try, and a fenced read's save is re-decided there, except a 4 h apply, whose details count as Dropped details (Damage). A write fenced by a Clear, a key
    reset or a mode change is dropped with its details, which those drop anyway. A mark's number goes into the slot at once,
    since the commit recheck reads it. The swap reads `@expected` from the slot under its lock at the commit, so
    whichever of a save and a hint row commits first, the other still finds the row it expects or does nothing.
    Damage is recorded only if the slot's generation is still the one the failed load read, so a load that met an
    old generation's deferred delete adopts the newer one instead. A SQL Server read begun before DDL is saved as today, and the
    next check's fingerprint or `SqlStale` re-reads it.
  - **SQL Server's fingerprint re-run** gives back the turn first, and runs at most 3 times;
    after that the copy adopts the current version.
  - **Number-0 saves** (Reads begun before the store is configured) take the turn and are exempt from the number
    rules: one is saved, through `INSERT … ON CONFLICT DO NOTHING`, only while the slot records no mark and no accepted
    version (its listing is 0 and no accepted or refused save's version exists; `applied` is not tested, since a merge
    into the number-0 copy itself raises it and that copy's pass 2 carries the merge, but a save whose own `applied`
    is below the slot's raises `droppedAt` to the slot's, as the gone-version rule does) and the row is absent, and it updates
    the slot only if the insert happened, so a later read sees it; otherwise it is handled as a copy behind the
    current version. At its commit, under the slot's lock, it checks both conditions again, and is dropped if a mark
    or a version landed meanwhile.
  - **The slot's lock is a leaf**, below the store's gate in the lock order (Evicting and loading parts, Locks), held
    only to read or write the slot's numbers, at the decision, and across the swap's one statement and `COMMIT`,
    which take well under a millisecond on the writer thread. So a mark is recorded either before a swap's commit
    (which then drops the save) or after it (and its hint row is conditional on the new generation), never in
    between, and a save numbered below a mark can't commit and leave the row without it; number-0 saves are checked
    the same way. The store's epoch is checked under the same lock just before the swap's statement and every
    hint-row commit, and a Clear or a damaged-file replacement resets each slot under its lock after bumping the
    epoch, so no swap commits into a file being replaced. Nothing else runs under the slot's lock but the copy handles' interlocked fields (The unit coordinator): merges hold the
    turn, part loads and `State.Gate` sections take neither the turn nor the slot's lock beyond recording a number,
    and the commit checks the version again, so recording a mark from `Sink.Stale` under `State.Gate` never waits
    behind a merge. The swap's `generation IS @expected` belt covers only the update branch of its upsert; an
    absent row is covered by the epoch check.
  - **A generation at or below a mark is marked.** Startup, adoption and part loads treat a generation whose listing
    number is at or below its slot's last mark as marked, even while the mark's hint row is still being retried:
    it drops to its stub and is read whole at the next check.
  - **What the coordinator accepts.** Until fetch numbers and held-copy handles arrive, T-1b's whole-unit coordinator
    (`IndexStore.Accept`) keeps a short form of the rules below: a number at or below the slot's last mark or
    `droppedAt` is dropped; a number-0 read is saved insert-only where the unit has no row, mark or version; a save built
    on the slot's current version with `applied` at or below its number is accepted; so is one numbered above both the
    listing and `applied`; otherwise BigQuery accepts above the listing and SQL Server does not save (its copy stays
    held). An accepted save raises the listing and `applied` and moves the version, and one the disk limit or the
    names bound then refuses still moves the slot. The full rules, with the turn held:
    - a save whose number is at or below the last DDL mark is never saved, whatever kind it is (a read, a
      re-offer, an announce), since the mark came after its data was read; a mark also ends a held copy's re-offer
      eligibility until a new read. Marks
      are BigQuery dataset marks only: a SQL Server mark records nothing in the slot, and its next check's
      fingerprint decides (DDL marks and cold parts);
    - a whole read numbered above both the slot's listing and `applied` is saved as it is, since every detail it
      holds was fetched under its own number. That is a SQL Server whole read, or a fresh BigQuery pass 2: one
      whose every object with details was fetched by this read, none carried from an earlier one, failed,
      throttled, left out or cut, a predicate of the read itself, not the stub's `AllWhole`, which stays set when
      details are carried. A BigQuery pass-1 flush, whose details are carried, and a pass 2 with any carried, failed
      or left-out detail take the rules below;
    - any other save (pass 2 after its pass 1, a changed-listing merge, a SQL selective re-read, `Apply`, a
      re-offer) is saved as it is only if it was built on the slot's current version: every held copy and every
      save records the version and the `applied` it was built on, which includes whatever was merged into that copy
      itself, and the save counts as built on the current version only if the version matches and the slot's
      `applied` is not above the build's, so a save built from a snapshot taken before an in-memory merge takes the
      merge rules below;
    - an announce to a new file is saved only if it was built on the slot's current version and the slot has no
      generation in the new file yet; otherwise it is dropped, never merged, re-run or adopted, since the save that
      came first is newer;
    - otherwise the unit moved since the save was built. A SQL Server read, whose objects carry no fetch numbers,
      is never saved as it is then: if its number is above the slot's listing it re-runs its fingerprint check
      against the current version (below), and otherwise its copy adopts the current version (Copies follow the
      store);
      A BigQuery read merges the current version's newer details into its own copy by the per-object rule, keeps the newer of the
      two listings, and saves that. It checks before taking the turn whether it will merge and tries to reserve room for
      the current version's cold parts then, without waiting, since its own copy is already charged as a queued write;
      a refused reservation takes the after-3-tries path below at once; if the version moved between that check and the turn, it gives the turn
      back and tries again, at most 3 times. After that it adopts the current version instead, queues its own details
      above the adopted ones' `detailFetch` as an `Apply` as far as the pending bounds allow, records the rest as
      dropped (Dropped details), and gives the dataset a re-list mark (D13's set), so its newer listing is read again
      at the next check rather than lost;
    - a current version with no stored generation (a save the disk refused) has nothing to adopt or load. While a
      connection still holds a copy at it (the slot's count), a BigQuery save that loses to it merges the newer details of one copy at it (one without its own
      `droppedAt` when there is one, and the save writes the higher of that copy's `droppedAt` and the slot's into
      the slot) into its own by the
      per-object rule, as against a stored version, as the `Apply` job reaches copies: room reserved without waiting
      before the turn, off the writer thread, holding no `State.Gate` of its own (never nested), the copy leased and
      checked again to be at the version and fully hot, and then it is saved as built on the current version; a
      failed check takes the refused path below. A SQL Server save, or one whose reservation fails, is
      handled as refused (Tiers, Refused for disk space): its copy stays held and evictable, is never re-offered, and
      is read whole at its next use, and a BigQuery read's own newer details go to the `Apply` job, which merges them
      into the copies at the version. Once no copy holds it, that version is gone: a save numbered above the slot's listing is saved as it
      is, and if the slot's `applied` is above the save's own, `droppedAt` rises to it, so no digest match passes the
      details only the gone version had; one numbered at or below it is handled as refused.
  - **A refused save still moves the slot.** A save the coordinator accepted but the disk refused leaves its copy as
    the unit's current version in memory (Refused for disk space), raising the slot's listing and `applied`, so an
    older read in flight never replaces it (the last rule above).
- **Nothing to fence across a restart.** Every read in flight ends with its backend, and after a restart the counter
  starts above every number handed out (The counter), so the row's numbers never need to fence anything across one,
  and a missing generation simply means a fresh read. A BigQuery DDL mark therefore removes the generation instead
  of fencing it. A crash
  before a queued mark commits can leave the old generation, which the next check's fingerprint or listing, or the
  4 h re-read, catches, as a crash before today's deletion does.
- **Reads begun before the store is configured.** `explorer.indexStore.configure` can arrive after a build has
  started (the OS key store may be slow), and a restarted backend may wait for the lock. Such a read has number 0, so
  it is saved only under the number-0 rule above (no row, no mark, no accepted version). Otherwise
  the next check's fingerprint or listing decides: a stored generation whose listing digest matches the held copy,
  with the same `DefinitionsLeftOut` and no `LeftOutCause`, is adopted for either provider; BigQuery also requires
  whole details in both the held copy and the stored generation (Tiers, A matching digest means unchanged only for a
  whole detail). It is adopted (Copies follow the store), freeing the copy; any other keeps the copy until the check's
  read. Under a hint row the copy is handled as refused for disk space (Tiers), keeping what it holds.
- **Marks before the store is configured.** DDL marks and drops that arrive before configure stay queued as today's
  `LaterDrop` is (`IndexStore.cs:101`), and are written at open, each with a number taken then, once the counter has
  adopted the store's ceiling, before startup loads anything or a pre-configure read is adopted: a mark writes a hint
  row carrying its number, and a dropped database's rows are removed, with their `unit_use` rows.
- **Orphans.** Only this backend writes, so a block is an orphan exactly when its (unit, generation) is no `units`
  row's current generation and no write of this backend is in flight for it. What a crash left is deleted by one
  background pass at open, over generations below the counter's value at open, so it never touches a write begun
  since.
- **The epoch fences every write.** Each block batch and swap checks the store's in-memory epoch (Clear, key reset and
  mode), so no write straddling a Clear brings a unit back. Part loads and scans check it at every slice.
- **Slots across a new file.** When a Clear, a key reset, a mode change or a damaged-file replacement makes a new
  file, every slot keeps its listing, `applied`, last mark, version and `droppedAt` and is set to no generation and no blocks, and
  the new file gets a hint row for each slot's mark, as pre-configure marks are written at open, so a read begun
  before a mark still can't be saved into the new file.
- **One sequence.** When a read or a re-listing starts, it takes the next number from the counter. Listings compare by
  number: the higher wins. There are no clocks and no ties, and a clock stepped back changes nothing.
- **Which saves take a new number.** A whole read and a re-listing take a new number when they start. Everything else
  carries the number of the listing it was built on: BigQuery's pass 2 carries its pass 1's, a changed-listing merge
  carries that listing's, a SQL selective re-read carries its fingerprint check's, and `Apply` and `language.hydrate`,
  which list nothing, carry their predecessor's. Such a save is accepted through the built-on rule: pass 2's number is
  no longer above the listing once pass 1 is saved, so it names pass 1's version cell (`BuiltOn`), which the writer
  reads as it writes pass 2, when pass 1's save has set it; a SQL selective re-read is built on its held copy's version.
- **What inserts a row.** Rows with a generation: a read's save; a pre-configure read, through `ON CONFLICT DO
  NOTHING`; and a fully hot unit announced to a new file after a Clear, a key reset, a mode change or the first
  damaged-file replacement, which the coordinator drops if the rebuild's newer save came first. Hint rows: a BigQuery
  DDL mark, whether or not the unit has a row (a just-created dataset has none), so its number survives the slot, a refused save (a refused first save included, keeping its flag and attempted bytes), a push-out
  and a damaged block. `Apply` and hydrate only replace a generation, so they never bring back a unit whose row is
  gone.
- **Hint rows.** A hint row is a `units` row with no generation and no blocks. It keeps, in clear columns, the bytes
  its unit last stored or attempted (`last_bytes`) and the two flags, so admission predicts a unit's whole read and a
  unit too large to save isn't read again to be refused again. It has no header, so no stub is restored from it; a
  unit a build lists (at the connect for SQL Server, in pass 1 for BigQuery) is matched to it by id. A DDL mark keeps
  a row's flags. Hint rows free no space, so the space pass never removes them; the 30-day removal does, and a save
  replaces one.
- **Copies follow marks.** When a BigQuery DDL mark lands, the store queues a notice for each connection holding a copy of that
  unit, delivered once the caller's `State.Gate` and the store's gate are released (`Sink.Stale` runs under
  `State.Gate`, `ObjectSearchService.BigQuery.cs:97`, so telling another connection inline would take its gate under
  this one's): the copy's cold parts and the pending details fetched at or below the mark's number are dropped and it is read whole at the next check, as K3
  retries a marked dataset. A held copy is never saved again without a new read. A hint row a refusal, a push-out or a
  damaged block leaves only means the disk copy is gone: the unit is handled as refused for disk space (Tiers), and
  cold parts fall under the deleted-cold-part rule.
- **The stale check stays.** The store's existing stale marks (`StaleSeen`, `StoreSeen`) still refuse a read begun
  before a DDL mark of its dataset.
- **Copies follow the store.** When another connection's save is accepted, the index adopts it at the next quiet
  moment: names swap whole, so entry numbering always matches, and cold parts point at the new generation. A copy
  holding unsaved in-memory merges (Apply, A unit with no disk copy) keeps the newer of each object's details and
  queues those above the new version's `detailFetch` as an `Apply`. If the swap does not fit, the copy's unsaved
  merges are queued as an `Apply` first, then it drops to its stub and is adopted when room frees.
- **Part loads name their generation.** A cold part loads only from the generation its names came from. If the slot
  has moved past it, the load adopts the newer generation (its names loaded, then the part), as Copies follow the
  store says; a mark marks the unit, and only a hint row, a missing row or a failed block applies the
  deleted-cold-part rule. A save by another connection never costs a hover a server re-read. Until tiers (T-3a-2), a
  whole-unit load checks the row's generation first: a unit saved again or deleted since it was listed answers as an I/O
  miss, never as damage (no hint row), since its blocks may already be gone.

**Startup.** A connect reads its scope's `units` rows, with `unit_use`, through the scope index, in three steps:

- **the size first.** `SELECT COALESCE(SUM(MAX(0, MIN(names_bytes, @bound))), 0)` over the scope's rows with a generation, from the scope index
  alone, in well under a millisecond, so each row counts between 0 and the bound: half the limit's maximum, the most a
  unit read alone may hold, never the current limit, in the same units as the full-text `names_bytes`. Each row's figure is checked against the sealed
  header once that is opened, in either path below, and a header figure above the bound counts as damage too. Whatever the sum said, names load only while each unit's header
  figure still fits the remaining room, so a figure stored too low never loads names past the cap; the rest stay
  stubs: a row whose clear figure disagrees with its header is treated
  as a damaged block (a hint row), so a damaged clear column can never skew startup or a reservation;
- **when the sum fits the names cap's remaining room** (the cap less the names every other connected source already
  holds), it reserves the sum in the names cap at once, so a concurrent connect can't take that room meanwhile, and
  reads the rows in keyset-paged batches of 256, each its own read transaction well inside a slice, joined to its
  current generation's `unit_names` block and to `unit_use` with `LEFT JOIN`, since a unit whose Names need several
  blocks has them in `parts` and no `unit_names` row. Each batch is unpacked as it arrives, with a megabyte or two
  of scratch, so no ciphertext waits uncharged. The order doesn't matter on this path: a row whose clear figure
  disagrees with its header is damage, so every unit the size query counted fits the reserved sum, and what the batches don't use is
  given back. A row replaced between batches (another connection's save, D17) is read under its new generation, as a
  part load does, and its figure is checked against what is left of the reservation: a difference is taken from
  the cap without waiting, or the unit stays a stub;
- **when it doesn't,** a first query reads only the rows and their sealed headers. The process opens the headers and
  orders the units as the names cap does (SQL Server: the tabs' databases, then recency; BigQuery: the billing project,
  then starred projects, then recency, from the projects the connect names), since project names are sealed and the
  billing and starred lists are the renderer's settings. A second query reads `unit_names` only for the prefix that
  fits the remaining room, by (unit, generation) in batches. A row whose generation was replaced between the two reads
  its `units` row again, as a part load does. The rest stay stubs, never decrypted, unpacked and pooled only to be
  evicted.

Most units' Names fit one block, so 5,000 small datasets are a few keyset-paged scans of the scope's index joined to `unit_names`
by key, which never touches the large `parts` tree. Only units whose Names need several blocks read `parts`. Nothing is touched. The opening sweep is SQL over
`units` and reads no blocks. T-1b benches this with 5,000 small datasets on Windows with Defender on, against today's
three opens per file.

**Use and the sweep** (decision D3).

- **Use** means a part load, a search hit or a lookup. The backend batches the units it used and writes their
  `used_at` rows in `unit_use` in one transaction at most every 30 s, and only when something was used. A save sets
  `used_at` to its own time, so a unit just written counts as used; the one exception is a re-offer (Tiers,
  Refused for disk space), which keeps the unit's recorded `used_at`.
- **Held** means a connected source of this backend holds the unit, which the backend knows without a table. A
  sweep that skips held units writes their ids into a temp table it joins, never as parameters, which thousands of
  datasets would push past SQLite's variable limit.
- **The sweep's order.** One short transaction decides, removes and leaves hint rows; the blocks of what it removed are deleted
  afterwards by the deferred batched path, like an old generation's. The order: units no connected source holds that are
  unused for 30 days, whose rows are removed outright, with their `unit_use` rows (there are no foreign
  keys, so every row removal, a dropped database or dataset included, deletes its `unit_use` row), by the later of `used_at` and the row's own saved time,
  which every hint row write also sets; then units
  no connected source holds, least recently used first; then held units unused for 10 minutes, least recently used
  first.
- **If everything on disk was used in the last 10 minutes,** a save is refused for disk space. The unit keeps what
  it holds, evictable, as Refused for disk space says (Tiers), and the index line suggests raising **Saved index disk
  limit**. A unit with a part evicted is never saved as it is (No rebuild from a partial unit): once space frees or
  units age past 10 minutes, it is read whole at its next use of a part left out, and saved then.
- **Units pushed out for space** become hint rows (Generations), so admission still predicts their whole read.
- **The deleted-cold-part rule.** A cold part whose rows are gone (a hint row, a missing row such as the 30-day removal leaves, a failed load, a damaged file) is
  left out until used. No background build, check or re-read reads it again. A use of it, or any save of its unit,
  reads the unit whole from the server first, but only when admission predicts room on disk for it, once free room
  has grown past any recorded memory need (Work that needs a cold part), and at most once every 10 minutes per unit, so a full disk never turns each hover into a whole read that is refused again; until
  then the use answers from what is hot, as `partial`. Room is predicted from `last_bytes` (Generations, Hint rows), or from the stub's figure while the unit is held.
  SQL Server reads the unit as a scoped `explorer.index` does. BigQuery has no index source outside a build
  (`ObjectSearchService` gets `IBigQueryIndexSource` per call), so each connection gets a single-unit read
  coordinator holding the source captured at `IndexBigQueryAsync`, as the background sweep's `StartSweep` does;
  before a build has run, a use answers `partial`. A check covers repeated hovers on a refused unit with the disk
  full. The index line says how many units are left out, and why. Disk churn therefore follows what the user does, never a loop between background saves.
- **Size.** **Saved index disk limit** bounds the database file's pages in use, not only the payload:
  - admission counts the stored bytes of current generations, plus writes in flight and blocks waiting for a deferred
    delete. A save adds its new generation's bytes; what it replaces counts until its deferred delete finishes;
  - the sweep also reads `(page_count − freelist_count) × page_size` when it runs, which includes B-tree slack and
    the fragmentation that random 32-byte unit ids cause. Its blocks are deleted later, so within one pass it counts
    the pages less the stored bytes it has removed and the deletes already pending, and pushes out units until that
    fits the limit; it measures pages again only after those deletes finish;
  - freed pages are given back with `PRAGMA incremental_vacuum` in small steps on the background lane;
  - the `-wal` file is outside the limit. `journal_size_limit` (32 MiB) truncates it only when a checkpoint resets it,
    and a passive checkpoint can't while reader slices run, so after a heavy batch of deletes or vacuum steps the
    writer runs `PRAGMA wal_checkpoint(TRUNCATE)` once the store is idle (no slice in flight), which is documented. The Memory panel shows stored bytes, pages in use and the file's size.
- **A refused save never leaves a stale unit.** In the same transaction that refuses it, the store turns the unit's
  row into a hint row, which it does for every save the coordinator accepted, merged ones included, so a newer
  generation is never removed and an older one is never left to load. A number-0 read leaves a hint only where the unit has no row.
- **A unit whose `names_bytes` exceeds startup's bound** (half the limit's maximum) is refused at save with a
  flag of its own, so startup never meets a legitimate figure above the bound. The refusal is like any other: its
  row becomes a hint row, which startup's sum never counts, and the
  unit is handled as refused (Tiers), keeping what it holds, all evictable. While the flag stands, admission
  predicts no room for it, so the deleted-cold-part rule never re-reads it to be refused again, and no check re-reads
  it either, apart from a DDL mark's one read. The bound is a constant, so no setting change clears the flag. It is cleared only by the clearing paths both
  flags share: a save that succeeds, the 30-day removal of a row no connected source holds, and anything that makes
  a new file (a Clear, a key reset, a mode change, a damaged-file replacement); the disk-limit flag also clears when
  the limit grows. While either flag stands only two reads can make that save: Ctrl+Shift+R's whole
  read of the unit, and the one whole read a DDL mark brings at the next check (K3), once per mark: a read whose save is refused
  clears the mark as it ends, so neither K3's retry nor `SqlStale` (`ObjectSearchService.Freshness.cs`) repeats it until a new DDL mark. A DDL mark
  keeps the flag, so a read refused again leaves it standing. Since no check verifies it while flagged, the index line counts flagged units,
  this flag's and the disk-limit flag's, as unverified, never as checked. T-1c owns it.
- **A unit larger than the disk limit by itself** is flagged after its first refused write. It is not written again,
  except by the two reads above, until one of the clearing paths both flags share clears it, and like every refused unit it keeps what it holds, evictable. Once a part of a flagged unit is evicted, its
  next use reads it whole for memory only, as for a store given up (Damage): under the same gates, evictable, never saved, so it never stays partial for good. The disk-limit flag also clears when the limit grows.

**Damage.** At open the pragmas run outside any transaction (`PRAGMA journal_mode=WAL` must return `wal`), the
`CREATE TABLE IF NOT EXISTS` and `INSERT OR IGNORE INTO meta` transaction runs, and then `PRAGMA integrity_check` runs
on `meta`, `units` and `unit_use` (one table each) on the background lane, which takes milliseconds on tables that
small and, unlike `quick_check`, checks that the covering index on `units` matches its rows. A brand-new file whose
`journal_mode=WAL` doesn't return `wal` (a network share or a file system without shared memory) is not damage: a
new file would fail the same way, so the store is unavailable, the index line says the folder can't hold it, and the
backend runs store-less until the next configure. A whole-database check would read
every page of a 2 GiB file at each start, `unit_names` alone can be hundreds of MiB at 50,000 units, and the `parts`,
`unit_names` and `unit_child_names` blocks are already guarded by each block's authentication tag and by
`SQLITE_CORRUPT` on access. A failed check, or `SQLITE_CORRUPT` or `SQLITE_NOTADB` from any statement, makes a new file
as a Clear does (Clear, key reset and mode), closing every connection before the file is touched, since Windows can't
move an open file. Unlike a Clear, nothing is dropped from memory and the renderer rebuilds nothing: fully hot units are
announced to the new file again, except a unit with a read's save in flight. That save is re-decided under its turn by the whole acceptance list
(Generations, What the coordinator accepts), and one it accepts keeps its own kind's rule and is written to the new file
borrowing only an announce's exemptions from the 10-minute and admission gates (sized by the copy itself), moving the slot even if the disk then refuses
it; one it doesn't accept is handled as refused for disk space. A pass-1 flush goes back to `pendingPass2` only if
its pass 2 is still scheduled in a running build, and otherwise is re-decided the same way; a number-0 save is
dropped and its copy falls under the refused rules. A fenced re-offer's unit is announced like any fully hot unit, and a fenced 4 h apply leaves its dataset to the next 4 h
pass rather than queuing its details, counting them as Dropped details. A fenced `Apply` is not re-decided: it puts its details back, which schedules the job as a fresh queue would once
the announce releases the turn,
and its unit is announced once the `Apply` releases the turn if a copy is held fully hot, and otherwise its details
follow A unit with no disk copy (Work that needs a cold part), other units are handled as refused for disk space (Tiers), and every cold part falls
under the deleted-cold-part rule, so damage found mid-session never starts a whole project's reads. That happens only
at the first replacement in a backend's life, so a failing disk never rewrites the hot set again and again. A second
damaged file in the same life gives the store up:
- the backend runs store-less as when the store is held elsewhere (D18): from then on only the no-saved-copy rules
  apply (Tiers, No key store), so no part is dropped, except that a unit whose disk copy was already gone keeps
  its parts evictable. Units with parts already left out stay so until a use reads them
  whole, an exception to the deleted-cold-part rule, which needs a disk; a use's read is admitted on memory alone, once free room has grown past any recorded need (Work that needs a cold part), at most once every 10 minutes per unit, answers `partial`
  meanwhile. The parts such a read brings back are evictable back to names-only, as unsaved hydrate details are
  (Tiers, Hydrated-only datasets), so hovered units never pin memory or squeeze the names cap; the 10-minute limit
  bounds how often one is read again;
- the index line says the saved index is damaged;
- neither a configure, the 30 s lock retry nor a Clear revives it, only a backend restart, which counts again from
  zero. The backend keeps the lock until it exits;
- a Clear in this state deletes the files and the damaged copy, as saving off does, makes no new file, and drops and
  rebuilds as any Clear does, under the no-saved-copy rules. The damaged file, with its `-wal` and `-shm`, is moved aside under a name outside the `index-<n>.db`
pattern (`damaged-index.db`, replacing any earlier one, whose `-wal` and `-shm` are deleted first, so one copy is kept for
diagnosis) instead of deleted. Clear,
a key reset, any mode change and turning saving off delete it too, so no old text outlives them. If it can't be moved,
no copy is kept: like any lower n, it is deleted at the next open. A block that
fails authentication turns only its unit into a hint row.

**What goes away.** The file format, the 2 s ties and their re-listings, salt compare-and-swap between files, use
journals, the hourly touch, `DELETE_PENDING` and `File.Replace` windows, temp files, and the three opens per file at
connect. With one writer (D18), nothing in the store is shared between processes.

### Building inside the limit

- **The build allowance** is shared by all reads in flight. Each reader in flight has a share of
  `allowance / readers`, and unused share is lent to whichever reader needs it. A reader reserves its share before
  it opens (waiting in the admission queue then, while it holds nothing), and while it streams it only borrows
  without waiting: lent share and free room, never a wait in the queue, so a streaming reader never stalls behind a
  hover that waits for that reader's bytes.
- **Queued writes take at most half the net allowance**, `(allowance − 16 MiB) / 2` after the pending details'
  hold-back, so streaming readers keep the other half. Queued writes and `pendingPass2` count toward the cap together, `pendingPass2`'s names included (one
  charge, bounded by both this cap and the names cap), since they have no saved copy and can't be evicted until
  flushed (`Apply`'s pending details are charged beside it, never in it, so nothing a build waits on drains only after that build);
  a read-alone unit's handed-over charge counts against its own bound until its slot is released, and then as held
  charge, never in this cap. Past that cap, a new unit waits before opening its reader
  (builds wait only between units), so queued writes never crowd out readers already streaming, and no active read is
  abandoned when waiting for a write would have done.
- **A reader outgrows its share** only when the whole allowance is in use and it still needs more. Then the reader
  holding the most is abandoned and its charge given back, and its unit is queued to run alone. That costs a second
  read from the server, once. BigQuery's 32 readers at once therefore don't abort each other at 4 MiB apiece.
- **Alone**, one unit at a time across the whole service, not per connection, so two connections never both borrow.
  It runs after the other reads of its connection finish and may borrow up to
  `min(limit / 2, limit − reserve − scratch − the pending-details hold-back − stubs − forced − names and parts it
  can't evict − every build in flight and every queued write, its own connection's included)`, since those go on beside it. To make that room it evicts hot
  children, definitions and listings first, then the least recent hot names, which go cold as a unit past the cap
  would. At 512 MiB that is up to 256 MiB once everything evictable is cold. The read-alone slot is held until its
  unit's write ends (committed, refused or abandoned), or, for a unit with no write to wait for (`pendingPass2`, or
  no store), once it is put: a `pendingPass2` unit's charge then counts in the queued-writes cap, and with no store it becomes
  the unit's held, unsaved charge. A read-alone BigQuery dataset whose pass-1 charge is above the queued-writes cap is
  flushed alone while its slot is still held, rather than handed to `pendingPass2`, so it never overflows that cap. A second unit is therefore never read
  alone while the first's memory is still unaccounted for, and pass 1 never waits on a slot only pass 2 frees. It never touches the interactive reserve. When it starts, it reserves room in the write queue for its encoding
  scratch; its finished unit's memory moves into the queue with the charge it already has, never charged twice. Other
  connections' writes go on in the rest of the allowance.
- **A unit larger than `limit / 2`**, even alone, falls back to today's rules: definitions left out, then children,
  then `TOO_LARGE`. Its stored header records this. A unit that comes out cut records the room it needed, and gets a
  due mark only once the free room has grown past that.
- **The interactive reserve** is kept for loads a person waits on: hover, Go To Definition, completion, Properties,
  Peek and the details pane. Builds, background re-reads and queued writes never use it.
- **A build waits only between units.** It waits for room only before it opens a reader, never while a `SqlDataReader`
  or a BigQuery page is open, so the 120 s `DatabaseBudget` never runs down while it waits.
- **Order.** The reader builds the unit and its names are admitted at once, so a new unit is searchable straight away.
  The store writes it. Once the write commits, children and definitions stay in memory if there is room, or are
  released as cold.
- **BigQuery's pass 1 is not queued while pass 2 will reach it.** A dataset whose pass 2 is scheduled in the same build
  is kept as `pendingPass2`. Its names are charged to Names. Anything else it holds has no saved copy, so that charge
  counts against the build allowance. `pendingPass2` is bounded to pass 2's next window, at most 100 datasets: older
  pass-1 datasets are flushed in batches of up to 100. A batch runs each dataset's two steps with shared transactions (a few
  for the blocks, one for the swaps), and a dataset the disk refuses or whose turn is taken is handled alone, and takes a few milliseconds per transaction
  under WAL with `NORMAL`. A disconnect or crash never leaves thousands unwritten. A pending write is also queued when the names cap needs to
  make it cold, when admission can't evict enough (oldest first), when `pendingPass2` reaches the queued-writes cap
  (oldest first, before any unit waits, so pass 2 never waits on memory only it frees), and when the build stops, ends or its connection
  closes. Otherwise pass 2's save is its only write.
- **What every build charges.** Memory that builds use today without charging it is charged to the build (K22):
  `BigQueryBulk`'s rows (up to 8M characters a dataset during `DetailAsync`), and the listing the store writes,
  streamed from memory instead of copied (`read.Extra.ToArray()` in `IndexStore.Save` today).
- **A selective re-read merges listings instead of indexing them.** `SqlListing.From` builds a
  `Dictionary<int, SqlListingRow>` of every saved row (about 64 MiB at 1.2M rows) for `SqlReloadPlan.Of` and
  `DatabaseReader.Seed`. Both listings are already in object id order: `SqlListing.ToBytes` sorts the saved one, and
  `ObjectSearchSql.Listing` ends `ORDER BY o.object_id`. So T-2 replaces the dictionary with a merge of the
  saved listing, read straight from its bytes or its Listing blocks, and the current one, then one pass over the held
  current rows that adds changed units' children to `Reread` (object ids are not in parent order, and a changed child
  can add a parent already passed). That removes more than the dictionary: `SqlReloadPlan.Current`, a set of every
  current id that only `Keeps` reads, becomes the merge itself, and `Seed`'s id maps become arrays (by entry, and in
  id order searched by binary search). The merge stops as soon as `Units`, a lower bound on `Reread`, passes
  `SqlReloadPlan.MostReread`, since `Worth` would refuse it anyway, so both stay small sets. What remains is charged
  to the build: the current listing as `ListingAsync` returns it (28 bytes a row after K7's 8-byte hash, 32 in memory
  with padding, about 37 MiB at 1.2M rows, kept because it becomes the merged read's listing), the id arrays, and
  `Seed`'s children by parent as flat parent-offset arrays instead of today's `Dictionary<int, List<int>>`
  (`ObjectSearchService.cs:1193`). At 512 MiB the listing then takes under a third of the 128 MiB allowance, so a
  large database's selective re-read isn't pushed to a whole server read. The saved Listing blocks load first, and
  `Worth` is checked before any cold Children or Definitions load, so a database with too much changed costs no part
  loads before its whole read. Those loads use room the build reserves with its share before `ListingAsync` opens its
  reader, sized from the stub and given back if `Worth` refuses, so they never wait in the admission queue while the
  current listing is held.
- **Loads don't queue behind writes.** Part loads and cold scans read on reader connections. Only writes go through the
  writer.
- **The allowance is measured first.** T-1b measures the 300k-object bench database in memory before the allowance is
  fixed. A streaming builder, which would write a unit as it reads it and remove the `limit / 2` bound, is not planned
  unless a real database or dataset needs it (decision D4).

### Evicting and loading parts

- **Stable indices.**
  - In T-0, `Builder.Build` does a stable partition, names-tier entries first and detail children after, and remaps `Owner`,
    details, dates, BigQuery facts, descriptions, shards and `BuiltAt`. `BigQueryReader.Read` gains the remapping of
    facts, descriptions and shards through `BuiltAt`, which it lacks today, with a check.
  - Texts are numbered in ranges: Names' texts first, then those only Children uses, then those only Definitions uses.
    The lower tiers point down into Names, never at each other. A text two siblings use and Names does not (a short
    definition such as `((0))` equal to a column's type) is stored in both ranges under two ids, each slot with its
    own `StringPool` reference, since `Pooled` lists slots and a release decrements once per slot (`ObjectIndex.cs:48`).
    The pool still holds the text once, the second acquire costs no bytes, and either tier is evicted alone.
  - Each text's tier comes from a classifier per tier, not from `NameTexts()`, which counts `ObjectDetails`' type
    names as names.
  - The store writes that same order, and a check asserts the ranges, so a cold part always attaches to a hot names
    table with matching numbers.
- **Eviction, in strict least-recently-used order of (unit, tier).** Every lower tier frees memory of its own even when
  all its texts are shared: entries, `Pooled` slots, `ObjectDetails`, lookup arrays, ownership map, descriptions. So
  eviction doesn't count freeable texts first:
  - a unit's recency is the most recent use by any connection holding it, so an idle window never evicts a unit
    another window is using;
  - it skips leased tiers. If only leased tiers are left, the reservation waits for leases to end, up to the request's
    deadline, then refuses as the budget does today;
  - **no hold and wait.** Nothing that holds a lease, a reader's memory or a unit's write turn ever waits in the
    queue below: a build reserves its share, and the cold parts it will load (sized from its stub), before it opens a reader (Building inside the limit), a request reserves
    every cold tier it needs before any lease, and diagnostics take only without waiting;
  - **one admission queue.** Reservations that must evict or wait join one queue, interactive ones ahead of background
    ones, first come first served within each. Only the head evicts, and what eviction, a last lease, or any other
    release (a build ending, scratch returned) frees goes to the head's reservation, not back to the shared budget, so a
    build can't take what was evicted for a hover; every release wakes the head. The head leaves the queue once it is
    met, and the next starts; a head that times out hands its partial bytes to the next.
    Two hovers needing 20 MiB each with 25 MiB evictable therefore run one after the other, never each holding part
    and both timing out. A request that fits in what is already free is admitted at once only if it is interactive or
    no interactive reservation is queued. Background work can't starve: a load whose request has already answered
    (completion's after 300 ms) is demoted to background, and a background reservation that has waited 2 s goes ahead
    of interactive ones that arrived after it. `StringPool.Release` today calls `budget.Release(cost)` directly, so it
    gains a path that returns its bytes to the head's reservation, used both by an eviction and by the last lease's
    release of a tier evicted earlier;
  - it counts what `Release` actually gave back, and goes on until the reservation is met or nothing is left;
  - it reads nothing from disk first. It trusts the generation the index holds, and the part-load rule catches a
    generation that went meanwhile.
- **Locks.** The code's lock order stays: `State.Gate`, then `ConnectionIndex.gate`, then `DatabaseIndex.gate`, then
  `ResourceCatalog.gate`, then `StringPool.gate`, with the store's gate last and the unit coordinator's slot locks
  below it as leaves. The budget is Interlocked. Under that
  order:
  - **Room is reserved before any gate is taken.** `TryAcquire`, `Put` and `Settle` only use up the reservation, so
    nothing evicts while it holds a gate.
  - **The admission queue's lock** sits below `StringPool.gate`, since `StringPool.Release` hands bytes to the head
    under it, and is never held while taking the ledger's lock or any index gate. The pending-details lock and
    today's local locks (`walkSeen`, `limitGate`, `progressGate`, `savedUnits`) stay leaf locks, with nothing taken
    under them.
  - **Lookup arrays never wait.** `DatabaseIndex.Lookup` runs after its caller's leases and, for SQL Server, inside
    `document.Serial`, so a wait there would be on leases the caller holds. So it never joins the queue: completion,
    hover and `EditorLookup` add `TableLookup.BytesFor` of the units they touch to the reservation they already make
    before any lease or `Serial`, and `Lookup` uses that; diagnostics and any caller without a reservation take a
    non-blocking `TryTake` and scan (`TableLookup.Scan*`) when it is refused, as today. Arrays are built on first use,
    not when a tier attaches, so the 5,000 datasets of a connect that no editor touches cost no lookup memory.
  - **Resource definitions reserve too.** `ResourceCatalog.Share` reserves before
    `ResourceCatalog.gate`. Otherwise a warm cache, always near full, would make every lookup scan and leave every
    newly connected server without resource definitions.
  - **The names cap is never enforced inside `Put`.** Four BigQuery paths call `Put` under `State.Gate` (`Hold`,
    `Apply`, `LoadSaved`, `MergeHydratedEntry`). `Put` only records the overage, and a background evictor enforces the
    cap after every gate is released. The overage is bounded by the reservation that admitted it.
  - **The ledger has its own lock.** Recency stamps are Interlocked writes on the stub. The ledger's lock is taken only
    to pick victims, never with another gate held, so stamps never wait behind the pool's builds.
  - **Leases are disposed outside the store's gate.** A lease's last release reaches `StringPool.gate`, so the store
    collects leases to release under its gate and releases them after leaving it. A check takes both orders under
    stress.
  - The ledger evicts each copy under its own connection's gate, one connection at a time, and the store sends its
    reports outside its gate.
- **In place, never through `Put`.** Eviction swaps a part out under the index's gate, so `Sink.Held` never saves a
  slimmed unit, and a check fails if an eviction queues a save.
- **Lowering the limit** evicts down to the new limit at once, except parts with no saved copy that can't be evicted.
- **Loading.** A part loads through the charged load path and pools its texts again. It is never saved again
  (`SaveWhenHeld` false). It attaches only if the unit's read stamp is still the one it was loaded for. A load that
  fails is handled as Part loads name their generation says: a newer generation is adopted, a mark
  marks the unit, and only a hint row, a missing row or a failed block leaves the part out, answering the
  use `partial` and putting the unit under the deleted-cold-part rule (Use and the sweep). A load the epoch fenced
  (Clear, key reset, mode change, a damaged file's replacement) is dropped and answers `partial` without marking anything.
- **Resource sets** (K19). A resource set is keyed by the server's identity and resource version. Today
  `ResourceCatalog` reuses a held set and retires it when the last connection releases it, so a reconnect reads it
  again. Under the plan a released set is saved where a store saves and loaded at the next connect, and with saving off
  it stays in memory, charged, for 10 minutes after its last release.

### Editor lookups while a part loads

- **`language.lookup`** starts loading a cold dataset's part and stamps recency. Until the part attaches it answers
  with a new `loading` state:
  - the renderer never caches or reuses `loading` (`lookup-cache.ts`, and `keepJumpCache`, which today excludes only
    `building`);
  - the list is marked incomplete (in `complete.ts`, `resolve.ts` and `IndexCompletionService`), so Monaco asks again
    as you type;
  - `classifyLookupTargets` treats `loading` as "not yet known", checked before its `detailed === false` branch
    (`IndexCompletionService.ts:1153`), so no `tables.get` hydration is fired while a part loads from disk, even for a
    loading answer that carries a names-only object;
  - BigQuery's preview drawer (`IndexCompletionService.ts:617`) sends `wait`, renders the loading note for a
    `loading` answer, and never caches it, as SQL Server's drawer does (below);
  - the status bar's `IntelliSensePopover.classifyQuerySourceHealth` maps `loading` to a loading health, never to "Not
    indexed";
  - Go To Definition (`definition.ts`) says the index is still loading this dataset, never "No definition found".
- **Hover and Go To Definition wait.** Their lookups send a new `wait` flag and wait for the load for at most 8 s, or
  the remaining deadline less a margin. A timed-out wait answers `loading`, never `partial`. `partial` stays for a load
  that can't be admitted, and is cached as today; on an `attached` event the renderer clears the connection's
  whole `LookupCache` (at most 256 entries with a 15 s lifetime; it has no per-unit removal, and its generation
  guards only a whole clear) and `IndexCompletionService`'s jump cache (64 entries, which keeps `partial` answers too), through
  `clearConnectionCaches(key, false)`, so hydrate's records are not un-recorded on each attach; that clears only
  BigQuery's caches, so `SqlLanguageService` clears its connection's entry in `lookupCaches` too, as it does today on
  a refresh. `keepJumpCache` has
  no guard today; T-3c checks the connection's existing `cacheEpoch` at both of its call sites, so a jump in flight
  across the clear is not kept,
  so hover, completion and jumps stop serving a `partial` the attach made stale.
- **Waiting is bounded:**
  - **waiters coalesce.** A wait joins the cold load already in flight for the same (unit, tier) instead of being
    refused, so a cancelled drawer's wait (Monaco cancels resolves as you arrow through suggestions, and the backend
    keeps the load) never blocks the next item on the same database, and costs no extra read;
  - at most one distinct cold load waited on per connection, and at most 8 waiters across the backend, as the other
    slotless lanes cap themselves (docs/ipc.md). A request past either cap gets `loading` at once;
  - a renderer counter of its own, at most 2, outside `indexCompletionLimits.inFlight`, so waiting hovers
    never take completion's 4 slots;
  - a waiting lookup never takes `batchedJump` in `ask()`, so a hover can't hold completion's batched jump for 8 s;
  - **a cancelled hover stops waiting.** `cancellableRequests` routes by method and needs a `requestId` in the
    params, and no `language.*` method has one today. So `language.hover` and `language.lookup` gain an optional
    `requestId` (bounded like the others) in the contract, zod and C#, main gains a `LanguageRequests` registry and a
    `varia:language-cancel` channel beside the existing ones, and `cancellableRequests` routes the two methods there
    only when the validated params carry a `requestId` (passed to it as an argument of its own: the connect branch's
    `connectRequestId` comes from `context.requestId` at its call site, `src/main/index.ts`), so a lookup without a
    wait never registers; a vitest case covers both. The renderer sends one with every waiting lookup and every hover, cancels them on Monaco's token, and ends `beginForeground` and the document's pending hover at the
    cancel, not at the answer. Otherwise moving off a cold symbol leaves an 8 s wait that the next hover awaits
    (`pending.previous`, `SqlLanguageService.ts:174`) and that pauses diagnostics.
- **Its own lane.** `language.lookup` (and SQL Server's `language.complete` and `language.hover`, below; hydrate loads
  nothing and stays on `Metadata`) moves to a new
  `Lookup` lane with no slots, as `Explorer` has none, so waiters
  never hold the 8 global metadata slots. The lane is added to `RequestLane`, `SqlService.LaneOf`, `MethodLane` and
  `methodPolicies`, and a check pins it.
- **The new state and flag** are added to the contract, zod and C#, and tested. `language.lookup` answers from one
  snapshot today, so a waiting lookup gets an async path that takes a new snapshot once the part attaches.
- **Requests with details.** A two-part list with `details` needs table descriptions, so it loads Children and
  answers `loading` meanwhile. A jump with `details` (up to 50 hits across datasets, which the renderer never sends
  today) never loads or waits: it answers descriptions from hot Children and marks the rest `partial`.
- **A unit past the names cap** answers `loading` the same way while its names load.
- **SQL Server's preview drawers** get the same handling. `EditorLookup.OneSql` reads columns, parameters, keys and
  `ObjectDetails`, which are all Children, so a three-part lookup with `details` on a database whose Children are cold
  loads them and answers `loading` meanwhile. `SqlLanguageService.resolveSuggestion` checks `answer.state === 'loading'` before its early return on a missing
  object (`SqlLanguageService.ts:807`), so a loading answer renders the loading note instead of a bare item, and never
  caches `loading` in its
  `LookupCache`. Monaco resolves an item once, so the drawer's lookup sends the `wait` flag, bounded like hover's, and
  if the wait times out the drawer's markdown (`sqlObjectMarkdown`) says the index is loading that database instead
  of showing an empty drawer, until the next suggest session asks again.
- **SQL Server completion, hover and diagnostics** read Names and Children of any database a script names, so T-3c
  gives them the same rules:
  - `TsqlScopeReader` parses first and names what the request touches: which databases (the active one, three-part
    names, `USE`), and whether each needs Names (object lists, database and schema hovers) or Children (columns,
    parameters, JOIN ON keys, `SELECT *`, `ObjectDetails`). The parse is passed on, never repeated;
  - the request reserves room for every cold tier it needs at once, as one reservation, and loads them (a stub-only
    database loads its names first). A request naming several cold databases counts as one waiter;
  - **waiting happens outside the document's lock, and is cancelled like the work inside it.** `CompleteAsync`,
    `HoverAsync` and `DiagnosticsAsync` take `document.Serial` before `waitForLookup` today, so a hover waiting 8 s
    would hold completion and diagnostics of the same tab behind it. But `CloseAsync` (tab close, disconnect) and
    `RefreshAsync` (Ctrl+Shift+R) cancel only `document.Active`, which `AcceptVersionLocked` sets inside `Serial`, so a
    wait moved outside it would outlive a close. The same holds one level up: `LanguageServiceBroker` takes its own
    per-document `binding.Serial` (`LanguageServiceBroker.cs:177`) and runs `CompleteAsync`, `HoverAsync` and
    `DiagnosticsAsync` inside it, and close and refresh cancel its `binding.Active`. So the wait below runs in a
    provider pre-pass that the broker calls before `binding.Serial.WaitAsync`, with its token registered in the
    broker's binding as well, which the broker's `CloseAsync` and `RefreshAsync` cancel. The pre-pass runs before
    the broker counts the request in `binding.Foreground` and cancels background analysis (`LanguageServiceBroker.cs:153`),
    so the backend never cancels the document's background analysis for the wait; the renderer still pauses that
    document's diagnostics while a hover is pending (`SqlLanguageService.ts:174`, `SqlDiagnosticsService.ts:129`), as
    it does today, until the hover answers or Monaco cancels it. The broker captures the binding's epoch before the pre-pass (today it captures it in the admission loop, which
    would see a refresh during the wait as current) and compares it after, with `binding.Closing` and `suspensions`
    checked as today, so a close, refresh or suspension during the wait ends the request as STALE or BUSY at the
    broker. The broker creates the document's binding before the pre-pass, so a first request has one to register
    in, and counts the request in a `Prepass` count of its own that the document-limit reclaim (`LanguageServiceBroker.cs:124`)
    treats as busy, so a binding whose only request is waiting is never reclaimed. The registration records the
    request's connection id, which the binding learns today only inside `Serial` (`LanguageServiceBroker.cs:186`), so
    `ForgetConnectionAsync` closes a document whose first request is still waiting; the broker's `Reset`, and so
    `Suspend`, cancels the pre-pass tokens beside `binding.Active`; and its `OperationCanceledException` handler,
    which today reads `admitted` (still unset during the pre-pass), checks the registered binding's `Closing` and
    epoch, `suspensions`, and a reset count that `Reset` raises (it is also called outside `Suspend`, by
    `SqlService.ClearPoolsFor` for a restore or a freed database), so a close, refresh, reset or suspension during
    the wait answers STALE or BUSY, never TIMEOUT. The pre-pass only warms index tiers, which no provider owns, so a provider switch meanwhile changes
    nothing it did. Synonyms need nothing more: completion and hover list a synonym as an object of its own database
    and never resolve `base_object_name` (`TsqlCompletionService.cs:856`), so a synonym into another database names no
    tier of it. Under T-3c, in this order:
    - the request registers its token in the document's pending set before it waits, under the service's `gate` and
      refused once `document.Closing` is set, and `CloseAsync`, `RefreshAsync`, `Dispose` and `Reset` cancel that set
      wherever they cancel `Active`. A newer completion doesn't cancel a waiting hover, as it doesn't today;
    - it checks its version without the lock first, so a request already stale answers STALE at once instead of
      after its wait;
    - it waits for the initial build (`WaitForLookupAsync`, up to 15 s, as today) and the cold loads, holding neither
      `Serial` nor a lease;
    - it enters `Serial` and checks the version, as today;
    - only then does it lease the tiers it needs, an in-memory step that never waits. If one was evicted in the gap,
      it loads nothing while it holds either lock: it queues a non-blocking load of the evicted tier, outside `Serial`
      and any lease, through the same single flight per (unit, tier) and per-connection cap as waited loads, and
      dropped when one is already in flight, and completion answers from what is hot with `isIncomplete`, while a hover answers with the
      text a timed-out hover gives, that the index is loading that database;
    - it takes a snapshot and runs `Complete` or `Hover` holding the leases until it answers.

    A request therefore never holds a lease while it waits for `Serial` (behind a refresh's 25 s) or for a load, so
    leases can't stall the admission queue, and two hovers over overlapping databases can't wait on each other.
    `IndexLookup` gains the leases;
  - **hover** waits like BigQuery's, at most 8 s, under the same caps, and a timed-out hover says the index is loading
    that database;
  - **completion** waits at most 300 ms, enough for a typical unit from a warm disk, then answers from what is hot with
    `incomplete = true`, so Monaco asks again as you type, and the load goes on;
  - **diagnostics** never wait, and parse on their own: `TsqlDiagnosticService.Analyze` splits batches and binds
    through its own `BindingVisitor`, not through `TsqlScopeReader`, and finds its databases (`USE`, three-part names)
    as it binds. So `IndexLookup` leases a database's hot tiers on first access during `Analyze`, without waiting, and
    releases them when it returns. A database whose needed tier is cold counts as not checkable (`CanCheckObjects`,
    `CanCheckColumns`), so no object or column is flagged missing because its tier is on disk;
  - **diagnostics re-run only where an attach changes their answer.** An attach counter in the connection's status
    would re-run every open tab on every attach, and two tabs whose databases don't fit together would load and evict
    each other's in turn. Instead:
    - `language.diagnostics`' result gains the databases it skipped as cold (`coldDatabases`, at most 16 names, marked truncated past that, when any `attached` event for the connection re-runs the tab), in
      all five places;
    - only the active tab's pass starts cold loads: `language.diagnostics` gets a request type of its own
      (`LanguageDiagnosticsRequest`; today it shares `LanguageRefreshRequest` with `language.refresh`) with an `active`
      flag, in all five places, and other tabs' passes report their cold databases and load nothing;
    - `SqlDiagnosticsService` re-runs a tab when an `attached` event's sequence is past its last answer's and the event
      names a
      database its last pass reported cold, at most once per document version, database and activation (an activation resets it; a truncated list or event,
      which names no database, allows as many re-runs per version and activation as the pass's `coldCount`, which the
      result returns beside the list), so a pass whose load was
      evicted again before it ran doesn't loop. A tab that becomes active while its last pass reported cold databases
      runs once more, through a trigger of its own (`reconcile`'s key has no active id), once per activation: tab
      switches are the user's, so two tabs whose databases don't fit together never load in a loop, and a tab whose
      database was evicted while it was in the background checks again when it is shown. Like every re-run here it
      keeps the current markers (`preserveMarkers`), and `active` is decided when the request is sent (`SqlLanguageService.ts:370`,
      after its four awaits), not when it is queued;
  - the collation flags are in the stub. `CollationComparer` and five more sites (`TsqlCompletionService.cs:820`,
    `TsqlHoverService.cs:111` and `:211`, `IndexLookup.cs:271` and `:346`) read `Held?.DottedI`, and `CanCheckObjects`
    needs `Held` today, so `LookupDatabase` gains the flags from the stub, all six read `LookupDatabase.DottedI`, and
    the comparer is right before any tier loads;
  - cross-database fuzzy FROM jump (`TsqlCompletionService.cs:456`) searches only databases whose Names are hot, with
    no load or wait, and marks its list incomplete when it skipped one;
  - `language.complete` and `language.hover` move to the `Lookup` lane. `language.diagnostics` never waits and stays
    on `Metadata`.

### Clear, key reset and saving off

- **Clear Saved Search Indexes starts over** (decision D6):
  - first the backend bumps the store's epoch, so writes and part loads already in flight fail cleanly;
  - then the store deletes its file and makes the next one (Storage, Clear, key reset and mode), in a few
    milliseconds whatever its size, well within `explorer.indexStore.clear`'s deadline;
  - every unit that had a cold part, or was past the names cap, is dropped from memory. Fully hot units stay, and are
    announced to the store again;
  - only then does it send `explorer.index.changed` (`invalidated`) for every connection with an index, so the
    rebuilds the renderer starts on it never race the file's replacement;
  - the renderer clears its `LookupCache`s (BigQuery and SQL Server) and `IndexCompletionService`'s jump cache, and
    closes its live cold scans;
  - the renderer answers the event by running `explorer.index` for each connected source that had an index (not one
    left unindexed with **Index on connect** off), once per connection, from the one renderer that popouts and dialog windows
    share, so no two builds compete. It runs as on a first connect, so units held fully hot are read again too; the coordinator orders their re-announce and
    the rebuild's save, so the double write is harmless. The
    backend can't start that itself: it has no BigQuery index source, and the projects to read are the renderer's
    settings. Units come back and are saved as each is read, and meanwhile the index line says the index is being
    rebuilt;
  - Clear gains a confirmation dialog (it runs without one today, `contributions/search.ts:99`), which says: "Saved indexes are deleted. Indexes in memory are rebuilt from the server, as on a first
    connect; a large BigQuery project makes many calls."
- **A new key**, and a mode change (encryption turned on or off, D6), start over the same way, each making a new file
  in its mode. **Save index between sessions turned off** deletes the store but creates no
  new one, since with saving off nothing is saved. The rebuilt units have nothing to evict to, so they come back under
  today's left-out rules. The setting's description says it rebuilds what was on disk.
- **The event** is `explorer.index.changed` (Tiers), so Clear adds no event of its own.

### Searching cold parts

- **Hot first.** A search answers from memory first, with today's ranking, caps and 5 s budget, and returns at once.
- **Then cold parts,** from reader connections, below the store's writes: Names past the cap, Children range 1, and
  Definitions, one unit at a time, each block unpacked into the search's `Scratch`.
  - The scan has its own deadline (decision D2) and Stop.
  - At most 2 cold scans read at once across all connections. A scan takes one of the 2 slots, with its 8 MiB of
    scratch, per slice, and gives both back at the slice's end (a block is always unpacked whole within a slice), so a
    live search holds no scratch between slices. Slots are taken per slice of about 100 ms, never for its whole life, so an All servers search over many servers interleaves
    instead of starving servers past the second. Slots are granted in arrival order, so no search waits past
    `explorer.search.more`'s deadline for one.
  - A unit whose stub rules out the search (no definitions, no detail children, none of the kinds filtered on) is
    skipped without a read. With a database, project or dataset filter chip active, the scan walks only the matching
    stubs, not the whole scope.
  - **Short slices.** The scan pages through a scope's blocks by key (unit, generation, section, block), a slice of
    about 100 ms or a byte budget at a time, and releases its reader between slices and between
    `explorer.search.more` calls. No snapshot is held across an IPC round trip, so an idle Search Objects tab never
    pins a WAL checkpoint or a reader connection.
  - **Pinned to the hot phase's generations.** The hot phase records each unit's generation. A slice reads only that
    generation; if it was replaced meanwhile, the unit is skipped and the search is marked partial.
  - T-5 benches a child-name scan over 5,000 datasets on Windows.
- **No hit twice.**
  - The hot phase records, per unit, which tiers it searched hot. The cold scan covers only the others, even if they
    were evicted meanwhile.
  - Before a cold definition hit is emitted, its object is matched against the hot Names with the hot phase's whole
    rule (`SearchMatcher`, the dotted label, and `FuzzyName.Match` for a fuzzy search), and a computed column's against
    its hot Children entry too. If it already matched, the hit was counted in the hot phase: it becomes a patch, or
    nothing, never a second row.
  - A unit the hot phase's 5 s budget never reached is not recorded as searched hot.
  - A computed column found in both cold Children and cold Definitions is emitted once, by its owner.
  - **Stub-only units** (past the names cap, Names and Definitions both cold) record the objects their cold Names
    matched in the search, so an object found again in their cold Definitions is a patch, never a second row.
  - No two rows share a `serverHitKey`.
- **Hits in stub-only units resolve their names on disk.** A cold Children or Definitions hit carries only entry
  numbers (a child's parent entry, an ownership map's owners), and an `ObjectSearchHit` needs the schema, the parent's
  name, the folder and `via`, which are Names. In a unit whose Names are hot they come from memory. In a stub-only
  unit the slice reads the Names block or blocks those entries fall in into the same scratch, once per unit per slice,
  whatever the search's scope or kinds (Scope: Definitions, Kinds: Columns), and never pools them. A unit whose Names
  need more blocks than the slice's share holds is finished in the next slice.
- **Whole blocks only.** Every block, oversized ones included, is authenticated and unpacked whole into the scan's
  scratch before it is searched (Storage, Sections and blocks). There are no windows or seams, so `SearchMatcher`
  works exactly as it does in memory, multi-line regex included.
- **A byte pre-filter before UTF-16.** Blocks hold UTF-8 (Storage, Sections and blocks), and transcoding gigabytes to UTF-16 alone
  would take seconds. Before transcoding, the scan checks the unpacked bytes for the search's literal (with
  `SearchValues` and an ASCII case-insensitive compare) or, for a regex, for a literal fragment every match must
  contain. A block without it is skipped; only a block that may match is transcoded and handed to `SearchMatcher`,
  which decides. The pre-filter only ever answers "maybe":
  - **names are matched on more than one string.** A dotted search matches `.database.schema.name.` (and a dotted regex
    the label), while a block holds schema and name apart and the database not at all. So for Names and Children the
    pre-filter uses only the longest run with no dot or wildcard, as `SearchMatcher`'s hint does, and a run that occurs
    in the unit's database name answers "maybe" for the whole unit. A Children range 1 block holds child names only,
    so there a run that occurs in the name or schema of any of the block's parent entries (from hot Names, or the
    Names block the slice reads) answers "maybe" for the block, and `Customers.Id` is never dropped. Names blocks
    carry their schemas in their block-local strings. Plain wildcards (`?`, `*`) split runs the same way;
  - **case.** A block with no byte at or above 0x80 (`ContainsAnyInRange`, a vectorised test) can't hold a non-ASCII
    case partner, so the whole run is checked there with an ASCII case-insensitive search. Only in a block with such
    bytes does a letter whose case partners include a non-ASCII character split the run, and only the ASCII runs
    between are checked; splitting everywhere would cut `Users` or `Task` below 3 characters, since `s` pairs with
    `ſ` under `OrdinalIgnoreCase`. The partners come from the comparison the search uses: `OrdinalIgnoreCase` for plain
    searches, the regex engine's own case table for `RegexOptions.IgnoreCase` (where `k` also matches the Kelvin sign);
  - **scratch.** `SearchMatcher.Prepare`'s `boundedInput` (`ObjectIndex.cs:640`, 2–4 MiB under Whole Word with a
    wildcard or regex) is taken from the scan's scratch, never grown beside it;
  - **raw blocks.** A block flagged raw (UTF-16 that `PackedText` couldn't pack) skips the pre-filter and goes to the
    matcher;
  - a search with no ASCII run of 3 or more characters, a fuzzy search, or a regex without such a fragment transcodes
    every block. Checks compare pre-filtered and full scans over dotted names, wildcards, raw blocks and text with
    those letters.
- **`explorer.search.more`** continues a search by a `searchId` field, the original `explorer.search`'s request id
  carried as a value, which names the search. It is stopped only through `explorer.search.close`, never by a
  cancel. It returns the next bounded batch,
  with progress. It is added in all five places and in `Providers.cs`' `BothMethods`, with string and size limits, a
  per-method deadline and the pending-request cap.
  - **Only Search Objects tabs keep a live search.** Ctrl+Q and Object Explorer's box never scan the disk (D15), so
    their searches end when they answer.
  - **One per tab.** `explorer.search` gets a `surface` parameter: `tab:<id>`, `quick` or `explorer`, at most 48
    characters in zod and C#. Only a `tab:` surface starts a live search, and the backend keys live searches by
    connection and surface.
  - **The backend caps** live searches at 4 per connection, closing the oldest, in its map by connection and surface,
    where their lifecycle already lives, so main tracks none. Popouts share the main window's renderer and
    have no IPC of their own (`popout-windows.ts`), so main can't see one close: a Search Objects tab closing, in the
    main window or a popout, closes its search through the renderer's `ObjectSearchService` and
    `explorer.search.close`. A backend loss ends them all, and a reload of the main window restarts or stops the backend.
  - **Lanes.** `SqlService.LaneOf` and `MethodLane` place `explorer.search.more` with `explorer.search` on the
    `Explorer` lane and `explorer.search.close` on the control lane, since a method missing from `LaneOf` falls to
    `Metadata`. A check pins both, as for `Lookup`.
  - **An explicit release.** A cancel does nothing once `explorer.search` has answered. So `explorer.search.close`, on
    the control lane, cancels the live search's token (so a slice in flight stops at once, for Stop or a new query) and
    releases it. `cancellableRequests` (which routes every `explorer.*` method to the explorer channel) gains it and
    `explorer.search.more` as exclusions, beside
    `explorer.indexStatus`, so main doesn't route it as a cancellable explorer request. A new search on the same tab
    also releases the old one.
  - **Deadlines.** `explorer.search.more` has a per-method deadline of 15 s, and answers with what it found by then
    and its progress; a call that waited for a scan slot that long answers with no new hits rather than failing. The
    10 s idle timer runs only between calls: it starts when a call returns and stops when the next arrives, so a call
    queued for one of the 2 slots under an All servers search never expires its own search.
  - A search ends at the scan deadline, 10 s after its last call returned, on disconnect, or when the backend is lost.
- **Which surfaces scan the disk** (decision D15):
  - Search Objects tabs stream cold hits;
  - Ctrl+Q searches names in memory, and stays instant;
  - Object Explorer's box searches everything in memory under its filters: with Scope: Definitions or Object types:
    Columns, the hot definitions or columns too;
  - both show a note whenever something relevant to the active filters is on disk: "Some definitions are on disk.
    Search Objects searches them." (or columns, or objects). The link opens the same search in a Search Objects tab.
    `ObjectSearchService.open()` takes a full query (text, scope, types, case, whole word, regex), so nothing is lost.
- **Ranking.**
  - The On disk group has its own top-N cap, equal to the hot one, so a cold hit never displaces a hit already shown.
    `total` and `partial` count every cold hit once.
  - The results add a group labelled **On disk** below the hot hits (decision D5). Under **All servers**, each server
    gets its own On disk subgroup, and the list keeps the row at the top of the view where it is while a subgroup above
    grows.
  - **Hits never move once the user has interacted.** Before that, an exact name match found on disk goes to the top.
    After it, the match goes to the top of its On disk group, and the status links to it.
  - Focus, `keptHit` and selection follow `serverHitKey`, as today, so selection survives a rebuild of the unit.
- **A hot hit whose definition is cold** gets its match count and preview when the scan reaches it, only for the rows
  the hot phase actually sent (up to the top-N cap; the search keeps their keys), never for name hits past the cap
  that the renderer never received. Batches carry
  patches keyed by an internal key (unit, read stamp and entry). The renderer updates those rows in place, a patch
  never adds to `total`, and a patch from a replaced read is dropped.
- **Filters, if needed** (T-7). T-5's bench measures the scan, with the pre-filter, over 2 GiB and over 5,000 small
  units. The pre-filter is expected to make T-7 unnecessary. If either is still too slow, T-7 adds per-block trigram filters, and one digest per unit for cold names:
  - stored as sealed blobs in the `filters` table under their own HKDF label, since plaintext trigrams would leak
    module text;
  - bypassed for searches under 3 characters, fuzzy searches, and regex without a literal of 3 or more characters;
  - the stub's kind mask already removes most BigQuery datasets from a definitions scan.

### What does not change

- **SQL paths.** SQL Server's SQL goes only through the existing paths (`ObjectSearchSql`, `CatalogSql`, `BigQuery`),
  and the T lanes add no SQL Server text. The store's SQLite statements are their own constant path (`IndexDbSql`).
- **Store rules.** The key in main and the no-key-store rule stay as they are. The 30-day rule stays in spirit, but
  goes by the later of last use and last save, and skips held units (Use and the sweep).
- **Freshness times.** 15 minutes, 1 hour, and the 4 h background re-read stay. The mark handling changes only as
  K1, K3 and D13 say.
- **BigQuery tests** run on fakes and the emulator only ([testing.md](testing.md)), and on the real project only when
  the owner asks.

## Known gaps to close

| # | Gap | Cause | Fix | Lane |
| --- | --- | --- | --- | --- |
| K1 | "N may have changed" counts a BigQuery dataset twice when it is both due and DDL-marked, and a project mark plus a dataset of that project | `Freshness.cs:163` sums `Stale`, `StaleProjects` and `Due`; `MarkStale`, `MarkStaleIfTracked`, `MarkProjectStale`, `Spread` and `SweepDatasetAsync` (`:247`) leave keys in `Due`, and `StaleProjects[P]` overlaps `Stale[(P, D)]` | Count distinct datasets, with a project mark counting once and covering its datasets' marks. Every one of those paths removes the key from `Due`, as SQL Server does (`Freshness.cs:68`) | G-1 |
| K2 | No check that object actions, Table Designer and Properties mark a database stale | Covered only through the methods they call | A wiring check per entry point | G-1 |
| K3 | A BigQuery DDL mark whose whole read failed waits for the next rebuild | `Freshness.cs:135`. `DueOnUseLocked` iterates only held units, so a mark on a dataset not yet held (just created) is never retried, and BigQuery never sets `state.Tried`, so removing the skip alone would retry at every search | `DueOnUseLocked` also iterates marked keys that aren't held, and BigQuery records `state.Tried` on each attempt, so retries wait the same threshold as SQL Server's. `PruneLocked` (`Freshness.cs:95`) keeps `Tried` for BigQuery `Stale` and `StaleProjects` keys as it does for `SqlStale` | G-1 |
| K4 | A key store that refuses to decrypt looks like a reset one, and a new key is made | `search-index-key.ts`; `safeStorage` exposes no OS error code, and `secret-cipher.ts` maps failures to one message on purpose | A refused decrypt can't be told apart, so G-1 makes the reset visible: the index line and the Memory panel say the saved indexes were reset because the key store no longer opened the key, and object-search.md says the quarantined key file can be restored by hand | G-1 |
| K5 | A queued resource-set save is not withdrawn when its set is dropped | `IndexStore` queue; the set is shared (`ResourceCatalog`) | Withdraw it when the last connection releases the set | G-1 |
| K6 | The resource set's fingerprint and the statistics checksums use `CHECKSUM_AGG(BINARY_CHECKSUM(...))` | `ObjectSearchSql.cs:266`, `:193` | Summed row hashes, as the database fingerprint uses | G-2 |
| K7 | Weak hashes: 32-bit row hashes are summed, and the listing's row checksum is `BINARY_CHECKSUM` | `ObjectSearchSql.cs:190`, `:225` | 64-bit row hashes summed as two 32-bit halves in bigint (safe below 2^31 rows). Each object's statistics hash (`sk`, now summed row hashes) folds into its `ob` row hash, and the separate aggregate `ss` goes: statistics are indexed only for tables and views, and `ss`, which has no `ObjectTypes` filter, also counts table types' and internal tables' (Query Store) statistics, which would make K11's sums never match. One 8-byte hash per object is then the same in the fingerprint, the listing (rows of 28 bytes, fitting the 32 MiB `Extra` limit up to about 1.2M rows) and the batch's first result set. `HASHBYTES` runs once per row through `CROSS APPLY`. Bench the cost on the 300k database | G-2 |
| K8 | A permission change (VIEW DEFINITION, a column grant, a role or group membership, a server permission, ownership) changes what the login sees without changing a hashed row | Permissions are not hashed. GRANT, REVOKE and DENY run from Varia are marked (`TsqlChanges.cs:15`); changes made elsewhere are missed | A permissions hash in the sync over `sys.user_token`'s `principal_id`, `sid` and `usage` (the login's principals: user, `public`, Windows and Entra groups, and every nested role, readable with `public` alone, so a low-privilege login's nested roles are seen), the `sys.database_permissions` rows whose grantee is in it, `sys.fn_my_permissions(NULL, 'DATABASE')`, and `sys.fn_my_permissions(NULL, 'SERVER')` only where the session has a server scope (not Azure SQL Database, and not a contained user: `ServerProfile.ServerScopeInMaster`). No `INSERT`, so `ObjectSearchSql.Lint()` passes. **Ownership** joins the object's own hash: `COALESCE(o.principal_id, s.principal_id)` in `ob`, the listing and the batch, and the schema's owner in `NamedObjects`' `'SC'` row, as a sixth column in every branch of that UNION ALL (NULL except on `'SC'`), in its alias in the fingerprint and in the batch reader. `ALTER AUTHORIZATION` therefore shows as a changed object and is re-read. **Token age:** `sys.user_token` is fixed when a session logs in, and SqlClient retires an expired pooled connection only when it is returned. So `SearchPool`, which both the check (`Freshness.cs:325`) and the read (`ObjectSearchService.cs:782`) open, gets a 15-minute connection lifetime. A pool of the check's own would not do: it would see a new role while the read, on an older `SearchPool` connection, saved the old token's hash as verified, and every check would mismatch again. A membership change is seen within two checks, up to about 30 minutes, which is documented. An explicit refresh (Ctrl+Shift+R through `RefreshLanguageIndexAsync`, Object Explorer's Refresh) first calls `SqlConnection.ClearPool` on the `SearchPool` connection strings it refreshes, as `ClearPoolsFor` does: on Azure SQL Database (one string per database) a refresh of one database, such as Ctrl+Shift+R's scoped refresh, clears only that database's pool, and only a refresh of the whole connection (`CheckAll`, Object Explorer's server Refresh) clears all of them, so a user just granted a role sees it at once. No pool suffix is added, so `OwnSuffixes` and `VariaSuffixes` stay as they are. A permissions mismatch calls `ClearPool` on those same strings before it reads the database whole, so the read and the next check open connections of one age. The new literals join `FingerprintLiterals`. A live check grants and revokes a nested role **As built:** SQL Server 2025 rebuilds `sys.user_token`, and a SQL login's server roles, whenever a session enters a database again, so a role membership change is seen at the next check where the read switches into the database (grants and owners at the next check everywhere) (every database but master and a contained user's own, and not on Azure SQL Database); what the lifetime and the clears bound is the Windows or Entra groups a session signed in with, which also wait for the client's own ticket or token to renew. Every full build (on connect, Rebuild Search Index) clears the index's pools before it reads, so a permissions mismatch its reloads find reads whole without clearing again; a check clears on a mismatch, once per pool per check (`ClearOnce`). The pool is closed on return past its lifetime rather than at it. | G-2 |
| K9 | Adding the `microsoft_database_tools_support` extended property hides an object but changes no hashed row | `ObjectSearchSql.cs:124` joins `sys.extended_properties` unhashed | Hash the property (class 1, `minor_id = 0`, that name) into the object's own row hash in `ob`, the listing and the batch, so a selective re-read sees which object it hid | G-2 |
| K10 | A selective re-read misses foreign keys and history tables whose visibility follows an object it re-reads | `SqlReloadPlan` re-reads only changed ids, and a key whose referenced table was hidden was stored with `Referenced` -1 (`ObjectDetails.cs:149`) | One constant query on its own path adds to `plan.Units` and `plan.Reread`: the parent tables of keys whose `referenced_object_id` is re-read (the batch reads key columns by `fk.parent_object_id`, `ObjectSearchSql.cs:147`), and the history tables of re-read current tables (the batch joins `cur.history_table_id = o.object_id`, `:123`), guarded by `r.Band >= 13` as that join is. Memory's links (`loaded.Table.Via`) add history tables that were dropped or swapped, which the server no longer reports. `plan.Reread` is derived again after the additions, so an added table's children are re-read too, and `plan.Worth` is checked again. `DatabaseReader.Seed` keeps a kept current table's id mapping, so a history table that becomes visible links up. Checks for each case | G-2 |
| K11 | Uncommitted DDL rolled back during a read is saved as verified | The read runs READ UNCOMMITTED and the fingerprints READ COMMITTED, so before and after match | **Objects:** the batch's first result sets return the server-side row hash (K7), and the read is verified only when the sums of its rows (kept rows' stored hashes plus re-read rows', over distinct object ids as `KeptListing` dedups them, since `Batch(only)` also streams table types' keys and constraints that the kept rows hold, `ObjectSearchSql.cs:126`) equal the committed aggregates (bumping `BatchShape` and `SqlSync.Version`). **Children and definitions:** `DatabaseReader` counts the raw rows each result set streams, before any of its own filtering, with each definition's byte length capped at 2,000,000 per row (`ReadText`'s 1,000,000-character cap). The length comes from a column the batch returns just before each text (`DATALENGTH`, capped the same way), since `DatabaseReader` reads with `SequentialAccess` and a length after its text would make it stream a skipped or cut text to reach it, read even for rows `DatabaseReader` skips without reading their text (`byId`, `parent < 0`) or cuts (`Repeated`), so its own filtering and truncation never skew the sums. The post-read check takes committed counts and capped lengths with exactly the batch's `FROM` and `WHERE`, built from the same constants, so filters never cause a mismatch. **A selective re-read** (`only: true`) streams rows only for its ids (`Only`, `TableTypeIds`, `DdlTriggerIds`), and kept objects keep no raw counts, so its check is scoped by the same ids the batch used. **Computed columns** are counted on the batch's own `sys.columns LEFT JOIN sys.computed_columns … WHERE <ColumnVisibility(r)>`, and only when the batch reads definitions, as that join is added only then, not on `sys.computed_columns` alone, which differs on graph and ledger tables. It covers `sys.columns`, `sys.indexes`, `sys.index_columns`, `sys.foreign_key_columns` (so `CREATE INDEX … WITH (DROP_EXISTING = ON)` with an unchanged index count is still seen), `sys.parameters`, and the definitions of `sys.sql_modules` (database DDL triggers included), `sys.check_constraints`, `sys.default_constraints`, `sys.computed_columns` and `sys.plan_guides`, with empty strings counted as the batch reads them. `sys.stats` and `sys.key_constraints` need no count: statistics fold into each object's `ob` hash (K7), and keys are objects that `ob` hashes. A read with parts left out verifies only what it read, and its sync is marked so the next mismatch reads it whole. **Residue, documented:** a rolled-back change that keeps every count and length can still be saved until the next fingerprint. Checks run on a database with heaps, graph and ledger tables, Query Store and DDL triggers, and on master and msdb. **Cost, measured first:** G-2's first commit benches the post-read counts and `DATALENGTH` sums on the 300k database with realistic module bodies against the 15 s `FingerprintBudget`, before any of K11's plumbing. `DATALENGTH` under READ COMMITTED reads the LOB root page of every off-row module, and summing only what the read streamed still touches all of them on a whole read. The race it closes is narrow (DDL begun after the first fingerprint, seen by the read, and rolled back before the second, which blocks on open DDL), so the bar is low: if the counts and lengths add more than 1 s to the post-read check on the 300k database, whole reads verify counts only and lengths are summed only on selective re-reads, which is documented. **Measured:** counts alone take 1.0 s in a whole read's check, and counts with lengths 7.5 s, so whole reads verify counts only; a selective re-read of 1,000 ids sums both in 0.1 s. The counts stay because the rule cuts only lengths and the check stays far inside its budget. The batch and the check count every module row with no `definition IS NOT NULL` filter (the reader skips NULL texts): testing a definition reads it, which alone took about 6 s over `sys.sql_modules`. Under `READ UNCOMMITTED` an uncommitted table, column or index row is seen, but a module's definition under open DDL is locked (the read waits and fails over to whole), so the race the check closes is a table's, column's or index's. Rolled-back DDL to what the check neither counts nor hashes per object (schemas, principals, types, assemblies and the other named objects, a DDL trigger read without definitions) is saved as verified and stays until a change there or a rebuild; documented under What the fingerprint misses | G-2 |
| K12 | `SET CONTAINMENT = PARTIAL` changes the catalog collation without changing the identity | The identity lacks containment | Add `containment` to the identity | G-2 |
| K13 | DDL that names another database, runs after an intermediate `USE`, or is server-level, is missed until a due search | `MarkIndexStale` (`SqlService.cs:726`) marked only the start and end databases, and nothing for server-level DDL | `TsqlChanges` scans the whole script, outside comments and strings: every `USE`; three-part names (`OtherDb.dbo.Obj`) and `OtherDb..Obj`, never four-part linked-server names; `CREATE`, `ALTER`, `DROP` and `RESTORE DATABASE <db>`, which mark that database and the server's own objects; other server-level DDL (logins, server roles, endpoints, linked servers, server triggers), which marks the server's own objects through `MarkSqlStale(connectionId, null)`; and Agent's procedures (`sp_add_job` and the rest), which mark Agent. Procedure calls are attributed the same way: `OtherDb.dbo.sp_rename`, `OtherDb.sys.sp_addextendedproperty`, `sp_updateextendedproperty` and `sp_dropextendedproperty` (K9's property) mark `OtherDb`, and so does `USE OtherDb; EXEC sp_rename …`. **Dynamic SQL in another database:** `EXEC OtherDb.sys.sp_executesql` and `OtherDb..sp_executesql` run their text in `OtherDb`, which the scan can't read, so they mark `OtherDb` whatever the text. **Quoted names are names:** today the scan skips bracketed and quoted identifiers whole, so it reads each as one name part, undoubling `]]` and `""`, and a dot inside brackets is part of the name: `[My.Db].dbo.T` names `My.Db`, and `[a]]b].dbo.T` names `a]b`. Database DDL also makes the next check list databases again (`Listed`). A `USE` alone marks nothing: a database is marked only when DDL runs while it is current, so `USE OtherDb; SELECT 1;` leaves `OtherDb` as it is. **Names match without case** where an exact match misses, in `MarkSqlStale` (`Freshness.cs:65`) and `CheckSqlAsync` (`:199`, `:242`); if two listed names differ only by case, both are marked | G-3 |
| K14 | Ctrl+Shift+R on a SQL Server tab never checked the index | Closed on `main`: `RefreshLanguageIndexAsync` marks the tab's database stale and runs a scoped `explorer.index` (`Stale`, `Database`), or `CheckAll`; BigQuery's `IndexCompletionService.refreshCache` was already scoped | Nothing in G-3. T-3b checks both refreshes with cold parts: SQL Server's scoped re-read, and BigQuery's dataset and project-only scopes, which read every dataset and run `Spread` | T-3b |
| K15 | SQL Server 2016–2022 and low-privilege logins are not tested live | Only SQL Server 2025 as an administrator | Live suites on 2017, 2019 and 2022 containers inside WSL, and a low-privilege fixture (db_datareader, no VIEW DEFINITION, nested roles). 2016 has no Linux image (decision D9) | G-4 |
| K16 | `scripts/offline-stress.mjs` cannot finish within its 300 s default | The offline suite grew: five copies on three CPUs take up to 400 s each, and IndexFile (about 40 s on CI, weighed 8 s) contended five ways outlasts the checks' own 3-minute suite watchdog | A 1,500 s default and a suite watchdog of half the deadline in stressed copies. IndexFile keeps its weight: at its measured 43 s the lanes start it beside the other CPU-heavy suites, and on CI's macOS runner it then ran past 3 minutes | G-5 |
| K17 | The "not verified" state has no screenshot, and the Windows explorer smoke's clipboard step hasn't run unlocked | Needs a failing fingerprint check | A capture hook that fails the check (`VARIA_TEST_FINGERPRINT_FAILS=1`, honoured only with the backend's test hooks; the explorer smoke's live slice screenshots the line), and a rerun with the screen unlocked | G-5 |
| K18 | The file code's known weak points (replace order, slot accounting, the unnamed-text reserve, the children fallback, the `File.Replace` window, unchecked padding, a pool reference leaked on out-of-memory, error mapping) | The per-unit file format | The store replaces that code. T-1b checks the points that carry over (slot accounting, the unnamed-text reserve, the children fallback, the leaked reference, error mapping) in the new code | T-1b |
| K19 | The one-step-lower BigQuery floor applies to new objects too, and a resource set is read again after its last connection releases it (a reconnect, or one window closing while another reconnects) | The budget floors; `ResourceCatalog`'s reference count retires the set at the last release (`ObjectSearchService.cs:847–850` reuses a held set) | T-3a-2 replaces the floors with the cache where a store saves (with saving off, today's floors stay and only the new-object fix applies), and keeps a released resource set for a while (and saves it, where a store saves) so a reconnect reuses it (Evicting and loading parts) | T-3a-2 |
| K20 | Rebuild credit is wrong in two places, and unpinned in eight more | `ReloadAsync` (`ObjectSearchService.SqlReload.cs`) passes a loaded read that was never put as credit, so `Settle(null, merged)` forces a charge while the loaded read is still charged, until `Abandon`; `ReadOnceAsync` reads its predecessor and pins it in two steps, and doesn't handle a predecessor `Keep` dropped meanwhile. Eight more sites pass an unpinned predecessor (`ObjectSearchService.cs:873`, `:918`, `Freshness.cs:377`, `ObjectSearchService.BigQuery.cs:1599`, `:1630`, `:1665`, `:2006`, `ObjectSearchService.BigQueryRefresh.cs:128`), which `Settle` meets with a transient forced charge | No credit from a read that was never put: `ReloadAsync` moves the loaded read's charge onto the reader as the reader's own charge, never released early (`Seed` copies its kept objects at `SqlReload.cs:113-114`), and the later `Abandon(loaded)` calls go, so nothing is released twice and nothing is uncharged, so a database above half the free room doesn't turn `CHILDREN_LEFT_OUT`. Every site takes its predecessor through `GetAndPin` under `ConnectionIndex.gate`, with no credit from a dropped predecessor. Checks for each | G-1 |
| K21 | `Extra` is charged inconsistently | `HoldVerifiedAsync` discards `Extra` without giving its charge back (`DatabaseIndex.Bytes` keeps it), and `IndexFileUnit.Load` charges `Extra` only when it loads children (`charge - whole`, `:1166`), so a load without children holds it uncharged | Give the charge back when `Extra` is discarded, and charge it at a load without children, never twice. Under the plan it becomes the Listing tier's charge | G-1 |
| K22 | Builds use memory they never charge | `BigQueryBulk` (up to 8M characters a dataset), `SqlListing.From`'s dictionary (about 64 MiB at 1.2M rows) and `SqlReloadPlan.Current`, `IndexStore.Save`'s `read.Extra.ToArray()` copy (32 MiB), and `Known`'s unpacking of every definition | Charge them to the build allowance; merge the two sorted listings instead of building the dictionary and `Current` (Building inside the limit); stream the listing instead of copying it; skip `Known` where the digest answers (Work that needs a cold part) | T-2 |

Kept as they are:

- **BigQuery in-place changes** stay stale until Refresh, Properties, Peek or the background re-read.
- **A re-created BigQuery table** shows its earlier columns between pass 1 and pass 2, by design
  ([object-search.md](object-search.md#bigquery)).
- **Two servers that report the same name to the same login share saved units.** The fingerprint stops one standing
  in for the other.
- **The server's own objects and Agent** are read again on every connect. Each is one cheap read.

## Lanes

0.10.0 ships with the lanes marked Done; the rest follow in 0.10.x patch releases (decision D12). The G lanes are
independent of each other and can start at once, beside T-1a. G-1, G-2 and G-3 land before the T lanes that build on
them: T-2 and T-3a-1 rely on G-1's credit and `Extra` fixes (K20, K21), T-2 on G-2's listing rows (K7, K10), since both
rewrite `SqlListing.From` and `Seed`, and T-3b on G-1's marks (K1, K3), G-2's sync
and listing shape (K7, K11) and G-3's marks (K13). The T lanes are stacked, one PR each, each
in its own session. The store is four PRs: T-0 (the in-memory layout, no SQLite), T-1a (engine and packaging), T-1b (protocol and cutover), then T-1c (the disk as a cache), so packaging risk is reviewed apart from the codec, and D1's bytes per object are measured before the store is written. The cache is four PRs so each stays reviewable: T-3a-1 (accounting and admission), T-3a-2 (the core), then T-3b (rebuilds) and T-3c
(editor lookups) side by side. Every lane gets adversarial review rounds until one finds nothing above low. UI changes
come with screenshots for the owner, and T-5 and T-6 update a mock first.

| Lane | Scope | Depends on | State |
| --- | --- | --- | --- |
| G-1 | Freshness, store and charge fixes: K1–K5, K20, K21 | — | Done |
| G-2 | Fingerprint hardening: K6–K12, with live checks on 2025; K11's aggregates benched on the 300k database first, before their plumbing, and the fingerprint's cost with them, with lengths cut from whole reads past 1 s; K8's `SearchPool` lifetime, and its pools cleared on an explicit refresh | — | Done |
| G-3 | Script marks: K13, including procedure calls and `sp_executesql` in other databases, and quoted names with dots or `]]` (K14 is closed on `main`) | — | Done |
| G-4 | Live version matrix: K15. `npm run test:live:matrix` runs live suites on SQL Server 2017, 2019 and 2022 containers (in WSL from Windows), an opt-in local and pre-release check rather than CI, which already runs 2022, beside the manual `sql-matrix.yml` workflow (2017 to 2025 on GitHub, which K15 did not count); the low-privilege index checks (db_datareader through nested roles, no VIEW DEFINITION, a denied schema) run in the Explorer suite, so CI runs them on every PR; 2016 is run by hand before release (D9) | G-2 | Done |
| G-5 | Test tooling: K16, K17 | — | Done |
| T-0 | The in-memory layout, independent of SQLite: `Builder.Build`'s stable partition of entries and texts by tier, `BigQueryReader`'s `BuiltAt` remapping of facts, descriptions and shards, the per-tier text classifiers, and names' facts charged and pooled as names, in a dense array indexed by entry with `BigQueryFacts.ObjectBytes` replaced by the array's real size, an object count beside it, and `IndexFileUnit.Uses` counting fact text ids; each duplicated text slot with its own pool reference; the per-provider kind numbering; with checks for the ranges and the remapping. Bench: names-tier bytes per object for D1, on the 300k database and fake BigQuery projects | — | Done: about 173 bytes an object for SQL Server and 210–225 for BigQuery (about 490 for date-sharded groups), so the names cap at the default limit holds 0.55M–1.5M objects |
| T-1a | The SQLite engine and packaging (D16), with no caller yet: the dependency and its packaging checklist (RIDs, publish layout, restore parity, `Batteries_V2.Init`, `sqlite3_libversion()` in `health` asserted by the packaged smoke, `backend-check.cjs`, loading under ad-hoc signing on macOS, `package-licenses.json`), CI and the WSL smoke kept on `dotnet build` with the published layout checked in the bench lane and the packaged smoke; `IndexDbSql` and its lint, with `EXPLAIN QUERY PLAN` checks of the partial index; the schema; the store lock (D18), released in `BeginShutdown` only after reader statements are interrupted under handle guards, the writer's transaction has finished, every connection has closed (checkpoint on close off) and a pending Clear's delete has run, and kept when that takes over 1 s, with configure trying it without blocking, its retry over a backend restart, and the store-less state when another process holds it; connections and the three reader pools with `Pooling=False`; pragmas set before WAL and the first table, `page_size` and `auto_vacuum` read back, a new file that refuses WAL reported as unavailable, not damaged, `synchronous=NORMAL` (D14), `cache_size` and `mmap_size = 0` on every connection; file numbering over sidecars and 0600 files on Unix; init before the integrity check, with `journal_mode` verified; `BEGIN IMMEDIATE` with bounded retry; the writer queue; the counter's reserved ranges; no snapshot across a slice; `integrity_check` of `meta`, `units` and `unit_use`; the idle `wal_checkpoint(TRUNCATE)`; link checks; architecture.md's SQL paths | — | Done |
| T-1b | The store protocol and cutover (D7), with a whole-unit adapter so today's callers read and write whole units through the new store until T-3a-2 brings tiers, keeping `main` green: keys, salts, fixed-width nonces, associated data and the key check; the unencrypted mode; an existing file under `noKeyStore` and `clearText`; the store status's held-elsewhere and damaged modes, and Clear refused while another process holds the lock; sections and blocks (Names inline in `unit_names` or in `parts`, Listing, Children's two ranges with block-local strings and BigQuery column types, range 1 in `unit_child_names`, Definitions blocks of stored `PackedText` frames with per-block ownership (Definitions, Measured in T-1b), oversized and raw texts, empty sections), with the bench of a Definitions part load against stored `PackedText` frames; generations from the counter, two-step writes, the in-memory epoch fencing every block batch and swap, deferred deletes of old generations and the orphan pass at open; the sequence; the unit coordinator (slots with generation, listing, last mark, `applied`, version, the count of fully hot copies at it, `droppedAt` and the copy handles with their own `droppedAt`, built-by number and `applied`, one write turn per unit, what it accepts, a refused save still moving the slot) and the swap's `generation IS @expected` belt; hint rows: DDL marks, with copies told of them, and a block failing authentication; pre-configure reads and marks, and reads made while a restarted backend waits for the lock; startup's size query, `names_bytes` clamped and checked against the header, then keyset-paged batches with `LEFT JOIN` under one names reservation, or two steps when the scope's names exceed the cap's remaining room; Clear, key reset, mode change and saving off deleting the file, with the numbered fallback when a delete fails and saving off sweeping leftovers at start and `Dispose`; damage at open or mid-session, which keeps hot parts and rebuilds nothing, with the once-per-life replacement and the store given up after a second damaged file, and a block failing authentication; deleting development builds' files; writing T-0's layout. Until T-1c, a save past the disk limit is refused and its unit stays whole in memory. Benches: 5,000 small units' startup, and the child-name scan inside a populated store (1–2 GiB of other sections in `parts`), on Windows with Defender, at page sizes of 4, 8, 16 and 32 KiB against block throughput and `unit_use` write volume, the 300k database in memory for D4, saves per second; K18 | T-0, T-1a | Done |
| T-1c | The disk as a cache (D3): use batched into `unit_use`; held units known in memory; the sweep in SQL with its order, its hint rows and deferred deletes; the disk limit over stored, in-flight and pending-delete bytes, and over the pages in use, with `incremental_vacuum` in small steps; refused saves and push-outs as hint rows, only for saves the coordinator accepted, never removing a newer generation; the 30-day removal by the later of use and save, skipping held units, whose ids the sweep joins from a temp table rather than parameters; the too-large flag, and the `names_bytes` refusal with its own flag; until T-3a-2 brings tiers, a pushed-out or refused unit stays whole in memory as with saving off, and refused units become evictable once eviction turns on (whichever of T-3b and T-3c lands second), with the names cap recorded but not enforced until then; the Memory panel's stored bytes, pages in use and file size. Benches: the sweep and vacuum on a 2 GiB store with random unit ids, and the file's size against the limit after a day of churn | T-1b | Done: `--index-cache-bench` (16 KiB pages): on a 2 GiB store (`512` random 32-byte units, `2,056.06 MiB` stored, `2,062.25 MiB` pages/file, `128` held), removing `128` expired + `128` unheld LRU units (~1 GiB) takes `5.32 ms` for the sweep tx, `59.68 ms` across `256` deferred delete batches (`0.19 ms` p50, `0.30 ms` p95), `3.09 s` across `516` `incremental_vacuum(128)` steps (`3.23 ms` p50, `27.86 ms` p95), and `11.30 ms` for idle `TRUNCATE` (`2,062.25 → 1,031.91 MiB`, `0` freelist, `0 MiB` WAL); after a simulated 24 h day of churn (~`576 MiB` turnover at a `128 MiB` limit: `265` saves, `72` push-outs, `0` refusals, `117` vacuums, `94` truncates), peak pages in use hold at `127.48 MiB` (peak `.db` `129.16 MiB`, peak WAL `11.25 MiB`) and final pages in use and `.db` file size settle at `127.47 MiB` (`99.6%` of limit, final WAL `0 MiB`) |
| T-2 | Building inside the limit: one read-alone unit across the service, with its encoding scratch reserved; the 512 MiB minimum in `objectSearchLimits` and `ObjectIndexLimits`, with the settings parser clamping a stored value below it to 512 MiB before validation (today an out-of-range value is dropped to the default). The clamp applies only to integers in [64, 511], the old valid range below it, so 0, negatives, fractions and other bad values still go through today's invalid-value path and its salvage tests stay as they are. Tests for both, and the settings catalogue regenerated; `explorer.index.setMemoryLimit` from main at start and on change; the shares table and names-cap formula; reader shares and outgrowing; read alone with its own bound, less every build in flight and queued write, a large pass-1 dataset flushed while it holds the slot, its write-queue reservation, and its slot held until its write commits; builds waiting only between units; due marks only once room has grown; the write-queue bound; scratch held back like the reserve; `pendingPass2` bounded to 100 datasets with its names in the write-queue cap, and batched pass-1 flushes (D14); the selective re-read's listing merge in place of `SqlListing.From`'s dictionary and `SqlReloadPlan.Current`, its Listing loaded and `Worth` checked before cold parts, and `Seed`'s children as flat arrays; K22 | T-1b, G-1, G-2 | Done (`--index-batch-bench`, encrypted SQLite WAL `NORMAL`, 16 KiB pages: batched `SaveBatch` of 500 datasets in batches of 100 runs at 7,629.5 saves/s in 5 swap transactions vs 2,453.2 saves/s individual; end-to-end builds write 0/100 datasets twice at 100 datasets and 400/500 twice in 4 pass-1 batch swap transactions at 500 datasets) |
| T-3a-1 | Accounting and admission, before any tier is evicted: `StringPool`'s `NamesRefs` and the names-cap total; per-tier structural charges; the ledger with its own lock and Interlocked recency stamps; the no-hold-and-wait rule and the one admission queue (interactive first, only the head takes what is freed, every release waking it, background never starved), with `StringPool`'s release into the head's reservation, and its lock below `StringPool.gate`; `TableLookup.BytesFor` in the requests' up-front reservations and a non-blocking take for diagnostics; resource definitions reserved before any gate; the names cap's overage recorded in `Put` (enforcing it needs tiers, so T-3a-2 does) | T-2, G-1 | Done |
| T-3a-2 | The cache core: immutable, leased sibling tiers; split lookups; stubs with the kind mask, in `BigQueryLookup` and its jump, wave and has-object paths; eviction in strict least-recently-used order with recency across connections, leased tiers skipped, through T-3a-1's queue; leases released outside the store's gate; eviction behind an internal flag, off by default and on in this lane's tests, until T-3b and T-3c land; the names cap enforced after the gates are released; mark notices delivered off the gates; lowering the limit evicts; every unit whose disk copy is gone keeping what it holds, all evictable, a fully hot one announced once to a file made by a Clear, a key reset, a mode change or the first damaged-file replacement; the deleted-cold-part rule with its disk-room prediction, 10-minute limit and BigQuery's single-unit read coordinator; the 10-minute re-offer of refused fully hot units at their slot's version, with page-aware admission that never pushes out a held unit; part loads by generation; adopting newer generations; the listing outside "fully hot"; hydrated-only datasets evictable; `explorer.index.changed` in the five places, with its coalescing, bound and truncation, its unsent state kept and sent again until `Publish` accepts it, and the renderer un-recording evicted hydrated targets; Clear and epochs, with Clear's new confirmation dialog; resource sets kept across rebuilds and floors folded into the cache (K19), since both need eviction; the eviction bench over 5,000 small units, and the structure memory of two connections to one store scope for D17 | T-3a-1, T-1c | Done (`--index-cache-core-bench`, 24-core Windows, Release: 5,000 stored BigQuery datasets / 61.96 MiB — bulk `EvictBytes` 50% in 135.8 ms / 26,141 units/s / 228.2 MiB/s, all 15,000 tiers to stubs in 204.8 ms / 24,411 units/s / 295.5 MiB/s, `EnforceNamesCap` 2,501 units in 16.9 ms / 147,947 units/s, 500 interactive 64 KiB admission-head evictions p50 1.12 ms / p95 3.74 ms / p99 5.22 ms; D17 2-connection same-scope structure memory: conn 2 adds 0.00 MiB texts and 29.0%–30.3% of total on SQL Server / 40.3%–40.6% on BigQuery, with `BigQueryFacts` 54% of per-connection structures — cross-connection sharing stays deferred out of the first cache PR) |
| T-3b | Rebuilds with cold parts: merges, `Apply` (hydrate's details included) and the 4 h re-read loading every cold part first; the partial-unit check; whole reads when parts can't all be made hot; pass 1 deciding "unchanged" from Names facts or the stub with its room-gated predicate; `Known` only where it carries; `Apply` off the request path, queued per unit with its bound held back up front and dropped details recorded as the dataset's `droppedAt`, and each held copy's own, so no digest match passes them, with the `Unconfirmed` flag for a failed get or a put-back and `PutBack` for the latter, checked on one dataset holding both through a rebuild and a reload from its stub, coalesced per dataset (2 s after the last detail, 10 s at most) with the pending set as an overlay `EditorLookup` and Properties read, run under the unit's write turn after its room is reserved, waiting out builds; `Hold` merging the held copy and pending details before it reads; with `detailFetch` taken before each get (per batch of 64 in pass 2, 0 for objects only listed), pending details held in `ObjectSearchService`, saved under the unit's turn on a copy at the slot's current version, newer-wins merging per object, with re-created objects told by the detail's creation time, dropped once saved, and a slower read merging below `applied`; the details digest; the measurement of rebuilds that fall back to a whole read for room; requests with details loading Children; Ctrl+Shift+R's scoped refreshes with cold parts, SQL Server's and BigQuery's (K14); hydrate's details going through the pending set and the `Apply` job; whole-project marks (D13) with their own re-list set; whichever of T-3b and T-3c lands second turns eviction on | T-3a-2, G-1, G-2, G-3 | Done (`--index-rebuild-bench` at 512 MiB, Release: 300k-entry SQL Server DB 7.3 MiB loads cold parts from stub in 99 ms / 0 fallbacks open, falls back cleanly at 8 MiB free; 20,000-table / 220,001-entry fake BigQuery dataset 8.9 MiB completes off-request-path `Apply` from stub in 408 ms / 0 fallbacks open, records `droppedAt` + 1 fallback at 8 MiB free; `EvictionEnabled` turned `true` by default now that both T-3b and T-3c have landed) |
| T-3c | Editor lookups: the slotless `Lookup` lane, for `language.lookup`; hydrate un-recording `error` and `throttled` targets, and every target of a request that fails whole; `loading` and `wait` in all five places; the async lookup path; the renderer's waiting counter; `batchedJump`, `keepJumpCache`, `classifyLookupTargets` (checking `loading` first), `definition.ts`, BigQuery's preview drawer and `classifyQuerySourceHealth` handling `loading`; waiting hovers and lookups cancellable through an optional `requestId`, a `LanguageRequests` registry and `varia:language-cancel`, ending foreground and pending at the cancel; jumps with details never waiting; SQL Server's preview drawers (`EditorLookup.OneSql`, `SqlLanguageService.resolveSuggestion`, `IntelliSensePopover`) loading Children and not caching `loading`; SQL Server completion, hover and diagnostics: the scope pre-pass naming databases and tiers, leases held while `Complete` and `Hover` run, hover's 8 s wait, completion's 300 ms wait then `incomplete`, one reservation for all cold tiers before any lease; waits outside `document.Serial` and the broker's `binding.Serial`, in a pre-pass the broker calls first, before `binding.Foreground` counts the request, recording the connection id, cancelled by the broker's `Reset` and mapped to STALE or BUSY by the registered binding, under a per-document token that close and refresh cancel in both, with leases taken only inside `Serial` after the version check; diagnostics leasing hot tiers lazily inside `Analyze`, treating cold tiers as not checkable, reporting `coldDatabases`, `coldCount` and the attach sequence, bounded in zod and C#, with `language.diagnostics`' own request type carrying `active`; the renderer clearing the connection's BigQuery and SQL Server `LookupCache`s and jump cache on `attached`, with `keepJumpCache` checking `cacheEpoch` at both call sites, loading only for the active tab, and re-running on `explorer.index.changed` only for a database they reported cold; `LookupDatabase` taking the collation flags from the stub, for all six `DottedI` readers; cross-database fuzzy jump over hot Names only; and `language.complete` and `language.hover` on the `Lookup` lane | T-3a-2 | Done |
| T-4 | Reload by tier, BigQuery and SQL Server: every saved unit's names at connect under the cap, the rest when used (through T-3c), pass 2 sharing the allowance, and SQL Server's re-read of left-out definitions under the admission rule instead of `budget.Free >= NamesReserveBytes + loaded.Bytes` (`ObjectSearchService.SqlReload.cs:72`, `Freshness.cs:366`, `ObjectSearchService.cs:976`) | T-3b, T-3c | Proposed |
| T-5 | Cold search: `explorer.search.more`, `explorer.search.close` and `surface` in all five places, `BothMethods` and `cancellableRequests`; live searches only for Search Objects tabs, capped by the backend per connection, and closed by their tab through `explorer.search.close`; `explorer.search.more`'s 15 s deadline and the idle timer running only between calls; leases dropped after the hot phase; at most 2 scans; stub skips; short keyset slices pinned to the hot phase's generations; no hit twice, by the hot phase's whole rule; hits in stub-only units resolving their names from the unit's Names blocks in scratch, and column hits keeping their type from Children range 1; whole-block reads decrypted in place; the UTF-8 pre-filter on dot-free runs, with Children range 1 answering "maybe" for its parents' names, the whole run checked in pure-ASCII blocks and the case-partner split only elsewhere, `boundedInput` in scratch, and raw blocks bypassing it; the On disk group, its cap and All servers subgroups with scroll anchoring; hits that never move; patches; Ctrl+Q and the explorer box with their note and a full-query `open()` (D15); the 2 GiB and 5,000-unit benches; the results mock | T-3a-2 | Done (`--cold-search-bench`, 24-core Windows, Release, encrypted SQLite WAL 16 KiB pages, AES-256-GCM + zstd PackedText: **2 GiB cold definitions store** — 2,132 DBs, 852,800 defs, 2,053.3 MiB on disk / 14.34 GiB raw UTF-8 — plain miss 7,126 ms / 288.1 MiB/s disk / 2,060.3 MiB/s raw UTF-8 [vs 9,195 ms bypassed], cold OS-cache warmup 6,956 ms, rare hit [533 hits] 7,892 ms, regex w/ literal [533 hits] 7,602 ms, all >3.8× inside the 30 s deadline; **5,000-unit BigQuery child-name cold scan** — 5,000 datasets, 240,000 cold columns, 56.8 MiB on disk — plain hit 102 ms / 48,902 units/s, plain miss 120 ms / 41,542 units/s, dotted `Table.Column` hit 105 ms / 47,437 units/s. **T-7 recommendation: not needed** — the SIMD UTF-8 pre-filter keeps a full 2 GiB store under 8 s and 5,000 units around 0.1 s without sealed trigram filter write/disk overhead) |
| T-6 | The disk as a use-driven cache in the product: the index line's left-out, disk-limit, store-held-elsewhere and store-damaged states; the Memory panel (`SqlService.ReportIndexMemory` reporting when memory shrinks, and `IndexMemoryReport` naming stubs, hot listings, leased evicted tiers, scratch and pending writes); Options wording; docs, CHANGELOG, guide impact, screenshots | T-3c, T-4, T-5 | Done (D3 disk limit revisited and kept at `2048 MiB` [2 GiB]: T-0/T-5 measurements show 2 GiB holds 2,132 SQL Server DBs / 852,800 defs scanned in 7.1–7.9 s and 5,000 BigQuery datasets in 56.8 MiB scanned in ~0.1 s, with T-1c sweeping 1 GiB in ~65 ms; UI mock in `prototypes/object-search/index-cache-product-ui.html`) |
| T-7 | Per-block trigram filters for the cold scan, only if T-5's bench says it is too slow: sealed in the `filters` table, bypassed for short, fuzzy and literal-free searches | T-5 | Proposed |

## Decisions for the owner

| # | Question | Recommendation |
| --- | --- | --- |
| D1 | Object names (not columns) always in memory with BigQuery's lean facts, capped at `min(limit / 2, what the other shares leave)` across all connections by recency, units past the cap searched on disk, SQL Server's listing as its own cold tier, and only table descriptions moved to Children? | Yes. Instant object search is the feature, `StringPool`'s `NamesRefs` makes the cap count names' texts exactly, and keeping the listing (up to 32 MiB a database) and descriptions out keeps 300k–500k objects inside the cap at the default limit. BigQuery's facts become a dense array in T-0, about 64 bytes an object instead of well over 100 with no GC references. T-0 measures bytes per object on the 300k database and on fake BigQuery projects before the cap is fixed. When a scope's names exceed the cap, startup orders its units before reading any names, so the cap's order holds without opening names only to evict them |
| D2 | Cold names, children and definitions searched on disk, with hits streaming in under their own deadline (30 s by default, with Stop)? | Yes. Keeping all definitions in memory would leave little to tier, and the byte pre-filter keeps a 2 GiB scan inside the deadline without T-7's filters |
| D3 | The disk limit stays hard, counted over stored, in-flight and pending-delete bytes and over the database's pages in use (B-tree slack and fragmentation included, the `-wal` file outside it, truncated to 32 MiB at idle checkpoints), with use kept in its own small table and removals left as hint rows, and the disk working as a cache driven by use: after units no connected source holds that are unused for 30 days, and other units no connected source holds, a save may push out a held unit unused for 10 minutes. A just-saved unit counts as used (a re-offer keeps its old `used_at`), so when everything was used in the last 10 minutes a save is refused and the index line suggests a larger limit. Pushed-out parts are read again only when used, and a refused unit keeps what it holds, all evictable? | Yes. Counting pages as well as payload keeps a 2 GiB limit near 2 GiB on disk, where payload alone can let random-key fragmentation and pending deletes take the file well past it. The disk never wedges, and churn follows use with no loop. A refused or pushed-out unit keeps what it holds, all evictable, and leaves a hint row, so IntelliSense stays whole while memory allows and a full disk never pins memory; the unit coordinator, in memory, keeps an older read from coming back in. **Revisited in T-6: 2 GiB (`2048 MiB`) default kept** based on T-0/T-1c/T-5 measurements |
| D4 | A build allowance of `min(limit / 4, 256 MiB)`, one read-alone unit at a time across the service, lookup arrays sized up front in the requests' own reservations (a non-blocking take otherwise), shared by readers that lend unused share, an interactive reserve of `min(32 MiB, limit / 8)`, scratch of `min(16 MiB, limit / 16)`, a unit that outgrows the allowance read alone with up to `min(limit / 2, limit` less the reserve, scratch, the pending-details hold-back, stubs, forced, unevictable memory, every build in flight and queued write`)`, its write reserved and its slot held until its write ends, and no streaming builder? | Yes: T-1b's measurement fits (`--index-allowance-bench`: the 300k database read whole, 230,001 modules and nothing cut, charges at most 171.7 MiB at the default 512 MiB limit, past the 128 MiB allowance and inside the 256 MiB read-alone ceiling, so it is read alone). Lending share stops BigQuery's 32 readers aborting each other. Reservations that must evict wait in one queue, interactive first, and the scan scratch is held back like the reserve |
| D5 | Hits found on disk shown as an **On disk** group below the hot hits (a subgroup per server under All servers), with an exact name match moved to the top only before the user has interacted? | Yes. Hits already shown never move, and selection follows `serverHitKey` |
| D6 | Clear (and a new key, a mode change, or saving off) starts over: the backend fences writes with its epoch, replaces the file, drops units that had cold parts or were past the names cap while fully hot ones stay searchable and are announced to the new file where one is made (not for saving off), and only then sends `explorer.index.changed` (`invalidated`), on which the renderer rebuilds each connected source as on a first connect, costing a first build's BigQuery calls, with the dialog saying so? | Yes. Clear is rare and deliberate. A key store that answers only on some launches, for a user who opted into clear text, flips the mode and rebuilds each time. The event is needed because only the renderer knows which projects to read |
| D7 | The store's schema version 1 is the only saved format 0.10.0 ships, frozen at release rather than at T-1b: T-1b aims to hold everything the later lanes read (tiers, both Children ranges with block-local strings, per-block ownership, oversized and raw texts, generations, hint rows, the kind mask, the details digest, the `filters` table), and a later pre-release lane may still bump it? | Yes, and since 0.10.0 shipped with T-1b's schema (D12), a 0.10.x lane may still bump it: every build starts a store of another version over, so a column T-3b or T-5 finds it needs costs each user one full read of their indexes after updating. T-1b's review checked the schema against T-1c's, T-3a-2's, T-3b's and T-5's sections |
| D8 | Ctrl+Shift+R on SQL Server also checks the tab's database in the index, and BigQuery keeps `main`'s scoped refresh unchanged? | **Settled on `main`.** `RefreshLanguageIndexAsync` already does this for SQL Server (K14); T-3b only checks it with cold parts |
| D9 | SQL Server 2016: test it on your machine, or accept it as untested beside containers for 2017–2022? | Containers for 2017–2022 now, and 2016 once on your machine before release |
| D10 | **Index memory limit** keeps its name and 512 MiB default, with its minimum raised from 64 MiB to that default? | **Decided by the owner.** A saved value below 512 MiB is clamped to 512 MiB when read, not dropped to the default, and the description says the rest of the index stays on disk. At the minimum a build leaves hot lower tiers about 80 MiB beside a full names cap |
| D11 | K8's server-scope permissions only where the session has a server scope: not on Azure SQL Database and not for contained users, with Azure SQL Database checked live once against one you provide? | Yes. Until then, Azure SQL Database and contained users are documented as checked at database scope only |
| D12 | Which lanes ship in 0.10.0? | **Decided by the owner**: 0.10.0 ships with G-1 to G-5, T-0, T-1a and T-1b, and T-1c to T-7 follow in 0.10.x patch releases. Until T-1c and T-3a-2 land, a save that would pass Saved index disk limit is refused and that index stays in memory only. T-0 takes the layout out of T-1b, and T-3c covers SQL Server completion, hover and diagnostics. |
| D13 | A BigQuery whole-project DDL mark stops deleting the project's saved datasets and reading every dataset whole, and re-lists each dataset instead, leaving what a listing can't see (`ALTER VIEW`, in-place `ALTER TABLE`, older date shards) to the background re-read's pace? | Yes. Today one unresolved script costs a whole project's details calls, hundreds of thousands on your project. It stays in T-3b, since it relies on the shared sequence and re-list marks |
| D14 | SQLite with `synchronous=NORMAL` in WAL (no device flush on every commit), the counter reserved in ranges, and BigQuery's pass 1 kept out of the write queue only for pass 2's next window, with older pass-1 datasets flushed in batches? | Yes. The store is a cache that can be rebuilt: WAL with `NORMAL` never corrupts, and a power loss loses at most the last commits, which are read again once. T-2 records saves per second and how many datasets were written twice |
| D15 | Only Search Objects tabs scan the disk. Ctrl+Q searches names in memory, and Object Explorer's box everything in memory under its filters, both with a note and a link carrying the full query whenever something relevant is on disk? | Yes. Those surfaces must stay instant, and the note says why a definition or column hit is only found in Search Objects |
| D16 | The saved index as one SQLite database (WAL, sealed blocks, keyed row ids) instead of one file per unit? | **Decided by the owner.** It replaces the file protocol with transactions, and a connect's three opens per file with one query |
| D17 | Immutable tiers shared across connections of the same store scope, unit and generation, as `ResourceCatalog` shares resource sets, instead of one copy per connection? | Not in 0.10.0's lanes unless T-3a-2's bench says otherwise. Texts are already shared once through `StringPool`, so sharing would save only structures, while it would make eviction, recency and leases cross-connection in the first cache PR. In the one renderer it matters only for two connections to one server and principal, so T-3a-2 measures that and adds sharing if structures are a large share |
| D18 | One backend writes the store at a time, under an exclusive OS lock on `SearchIndex/store.lock`, instead of a protocol for several Varia processes writing at once? | **Decided by the owner.** Main already allows one instance per profile (`requestSingleInstanceLock`), so in practice only a backend restart's overlap meets the lock, and the old backend lets go first. The store then shares nothing between processes, Clear and a key or mode change are a delete and a new file, and there is no settings or key state to reconcile between processes. Removing the single-instance lock later would need a protocol between writers |
