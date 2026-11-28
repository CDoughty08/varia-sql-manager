# Search index tiering plan

Status: **proposed on 2026-11-27 and revised after nine owner reviews. Not yet agreed.** Every lane ships in 0.10.0,
so the release is one whole change. Three decisions are already the owner's: the saved index moves into one SQLite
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
  (`ObjectSearchService.cs:1862`). Keys, constraints and DML triggers are child entries too, but `CHILDREN_LEFT_OUT`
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
  header, then AES-256-GCM chunks of 256 KiB with zstd per 1 MiB block (`IndexFileContainer.Version = 2`, HKDF labels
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
    (detailed, stale, whole, columns cut, text left out), shards, rows, bytes, partitioning, clustering, a routine's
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
    and not `Stale` (`Whole` is false for `Bulk`, `Carried` and `TextLeftOut`), in a unit whose read's definitions
    setting (`!DefinitionsLeftOut`) equals today's. Any other object counts as changed, as `Known` re-applies such
    details today, so a dataset read with definitions off gains them once they are on. It also re-applies, once, a
    dataset read with definitions on after they are turned off, which `SameDetails` skips today.
  - **Names' facts are charged as names.** `BigQueryReader` charges partitioning, clustering and signatures through
    `ChargeDetail` today. They stay in Names, so T-0 charges them to the names charge, and pools partitioning and
    clustering through `StringPool`, since values such as `DAY(_PARTITIONTIME)` repeat across most tables. The
    background re-read, `Apply` and pass 1 use it to tell whether details changed without loading cold parts.
  - **Facts are dense.** Today `BigQueryFacts` holds a `Dictionary<int, BigQueryObjectFacts>`, and each value has
    three `long?`, four `string?` and five flags: well over 100 bytes an object with the dictionary's slot, and four GC
    references, while `BigQueryFacts.ObjectBytes` charges 64. T-0 partitions Names entries into `[0, namesCount)`, so
    the facts become one array indexed by entry: `Created`, `long` with a -1 sentinel for rows, bytes and listed, one flags byte,
    `int` text ids into the unit's pooled texts for partitioning, clustering and signature, the digest and
    `detailFetch`. About 64 bytes an object and no GC references, and the charge is the array's real size. The
    description leaves the struct for Children. The readers of the dictionary (`BigQueryFacts.Of`, `BigQueryLookup`,
    `IndexFileUnit`) move to the array with it. The array's length counts the dataset's own entry 0, so a count of
    objects replaces `Objects.Count` in `BigQueryLookup` (`:168`, `:326`, `:414`). Until T-1b replaces the file code,
    `IndexFileUnit.Uses` counts the facts' text ids, so a pooled partitioning or clustering text that no entry names is
    not read as damage (`IndexFileUnit.cs:338`).
  - T-0's measurement of bytes per object (D1) is taken with this split.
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
  not stale (`AllWhole`), why any part is left out (`LeftOutCause`), for BigQuery the
  number of its last whole details attempt, the room a cut read needed (both also in its sealed header), its last
  stored or attempted bytes (kept after a tombstone or a refused first save, so admission can predict a whole read's
  disk room), and its entry counts per tier (names and children) and foreign-key count, from which an overload of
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
  an edge must never go through the memory event's keep-latest replay. `webContents.send` drops an event only while the main window loads, and a page load restarts or stops the
  backend (`src/main/index.ts:462`), so an event is lost only across a backend restart. Those don't matter, since a new backend generation re-runs diagnostics and clears hydrate's records anyway. Each event carries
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
  gone is handled the same way: refused for space, pushed out, any cause-2 tombstone, or the file it was in found
  damaged. The exceptions are a fully hot unit held at a Clear, a key reset or a mode change, and one held when a
  damaged file is first replaced by a new one (Damage), which are announced to the new file once, at the change; a cause-2 tombstone in a working file, whether from
  a refusal, a push-out or a block failing authentication, never announces a unit again, so the sweep and a re-save
  can't push each other out in turn. Such a unit keeps what it holds hot, all of it evictable: its names under the
  cap, and its children and definitions while memory has room, so IntelliSense stays whole while memory allows.
  An evicted part is marked left out, with the cause in the stub beside the mark (disk space, damage, larger than the
  disk limit, names above startup's bound) so the index line says why. Evicting its names leaves its stub, marked
  the same way, and a later use of anything left out reads the unit whole from the server under the deleted-cold-part
  rule. Refused units therefore never pin memory, and lowering the limit frees them like any other. A refused unit still
  fully hot is offered to the store again, as an ordinary admitted save (not an announce), at most once every 10
  minutes, once admission predicts room for its last attempted bytes in free room or by pushing out only units no
  connected source holds, never another held unit, so two refused units can't push each other out in turn. Its
  `@carried` is the `applied` of the generation the copy holds, which the stub records whenever the copy saves or
  adopts a generation, and at a refusal as the `applied` the refusal wrote, so a tombstone whose `applied` covers details the copy lacks fails the row check and the copy
  waits for a new read. Every cause-2 unit (a refusal, a push-out, a damaged block) is re-offered the same way. A re-offer keeps the
  unit's recorded `used_at` instead of taking its own time, so a background save never makes an idle unit look
  used. A unit pushed out after a re-offer is not re-offered again until it is used, so a re-offer and the sweep
  never push each other out in turn.
  Admission for a re-offer counts pages in use, as the sweep does, and a space pass a re-offer starts never reaches
  held units; if it would need to, the re-offer is refused. The store checks the row before it
  writes any block, and the swap checks it again; a re-offer that fails the swap sends its blocks to the deferred
  delete, as an old generation's are. A copy read before the store was configured (sequence 0), which can only
  insert into an empty row, and a unit held as `pendingPass2`, whose pass 2 saves it, are never re-offered; until then it stays unsaved, with `Apply`, hydrate and the 4 h re-read merging
  into it in memory, until a read that takes a new number or a pass 2 saves it, an adoption's queued `Apply` saves its merges, a part
  is evicted and later used, or the backend restarts, so a full disk never turns into a loop of retries. A unit with a part left out is read again at its next use of it once space frees (Storage, Use and the sweep).

### Work that needs a cold part

Everything that rebuilds a unit from what is held loads every cold part of that unit first, inside the build allowance,
one unit at a time.

- **The rebuilds.**
  - a merge: a selective re-read (SQL Server) or a changed listing (BigQuery);
  - BigQuery's `Apply`, which leaves the `bigquery.properties` response (below);
  - `language.hydrate` (`MergeHydratedEntry`), which calls `BigQueryEntries.Known(old)` and rebuilds the dataset;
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
- **`Known` only where it carries something.**
  - **Pass 1** decides whether a dataset is unchanged from the hot Names facts, or for a stub-only dataset from the
    stub's listing digest and `AllWhole`, before anything else. `AllWhole` ignores objects left out for memory
    (`LeftOutCause`), which are retried only once the free room has grown past the recorded need (kept in the stub and its sealed header, so it
    survives a restart or an eviction to the stub), as merges are, so
    a dataset cut at the minimum limit isn't re-detailed at every pass 1. A dataset read through `BigQueryBulk` or with
    definitions cut for memory has a sync that says whole (`BigQueryIndex.cs:352`), so without `AllWhole` it would
    never be detailed again. `Known` runs only for a dataset that changed, after its cold parts
    load. Checking 5,000 unchanged datasets at connect therefore loads nothing.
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
      store-less read also records 0). An older detail never overwrites a newer one, whichever commits first;
    - **a re-created object**: every fetched detail records the creation time its get returned (`BigQueryDetail`
      gains it), and a detail whose creation time differs from the newer listing's `Created` is dropped, whichever
      was fetched later. This rule itself never compares fetch numbers with listing sequences, which a slow
      pass 1 numbered before a later re-creation; only the mismatch retry and Dropped once saved do, to tell which
      listing is newer, and what slips past them is healed by the 4 h digest check.
  - **Queued per unit, not per connection.** Pending details live in `ObjectSearchService`, not in `IndexStore`, keyed
    by store scope (the scope seed's hex, as `IndexStore.StaleKey` keys its marks, since `IndexStoreScope` has no value
    equality: two connections of one principal share a set, and two signed in as different Google principals never do),
    unit and object, a newer fetch replacing an older one. Two connections of one process applying details to
    different tables of one dataset add to one set, and neither overwrites the other. `ObjectSearchService` does the
    rebuild under its own reservations; the store only swaps.
  - **Bounded.** At most 1,000 pending objects and 16 MiB across the service. The 16 MiB is held back from the build
    allowance up front, as the reserve is, outside the queued-writes cap (Building inside the limit), so `TableRead`
    always finds room for a detail even while builds hold the rest, and no build waits for them; builds wait only for
    queued writes, which the writer drains, and then fall back, so the two never wait on each other. At the minimum
    limit that is an eighth of the allowance, which cuts units, never stalls. Past either bound, the oldest dataset's
    details are dropped (below).
  - **Dropped details.** Wherever details are dropped unapplied (the bound, a failed or abandoned merge), their
    objects keep the details they held, and the objects are recorded in a set per scope beside the pending details,
    under the same leaf lock. Every digest check consults it, so no digest match counts them as unchanged. An entry
    clears when a detail for that object with a higher `detailFetch` than the dropped one is put into a held copy,
    saved or not, so store-less and refused units clear too, and when a pass's get of the object returns (found or not found), or the pass leaves it out for memory, which
    hands it to the left-out rules; a failed or throttled get clears nothing. The set holds at most 10,000 objects; past that a
    dataset's entries collapse into one entry for the whole dataset, under which every object counts as changed until a
    pass 2 or a 4 h pass attempts the whole dataset, and past 10,000 datasets with entries they collapse into one
    entry per project, which records the counter's number at the collapse and raises it at every drop it absorbs
    later: a dataset whose last whole details
    attempt (a number the stub keeps) is above it is exempt, so the project entry clears dataset by dataset and no
    object loses the guard. The 4 h re-read supplies them at its normal pace, which is documented as BigQuery's
    in-place staleness (Kept as they are). Each entry carries whether hydrate fetched it and which connections
    hydrated it; those connections get an `explorer.index.changed` (`evicted`) event naming the targets, sent after
    every gate is released, so the renderer un-records them and a fresh hover hydrates again. Nothing else re-reads
    them, and nothing touches another connection's state under a gate, so a drop never loops or starves the sweep.
  - **During a build** the job waits instead of being refused (`Apply` is refused today while `state.Building`). It runs
    once the build ends, and is dropped only if the build re-read those details itself.
  - **Saved over the generation it was built on.** The rebuild applies every pending detail to the newest held copy
    and saves it only if the unit's stored generation is still the one that copy came from (Storage, Generations).
  - **Retried on a mismatch.** On a mismatch it adopts the stored generation and keeps only the pending details whose
    fetch number is above that object's stored one and, where the stored listing's sequence is above the detail's
    `detailFetch`, whose creation time still matches it; the rest are dropped, as the store already has them or newer. If
    any are left it retries.
  - **A held `pendingPass2` dataset comes first.** Whatever the stored row's state, the details merge into it in
    memory as hydrate's do, before any swap is tried, and pass 2 saves them. A unit with any write queued or in flight,
    from any connection (all are in this one process, D18, so the store looks them up by unit id), waits for that
    write's swap to commit before the stored row is read. The store never merges into a queued write, so it stays
    swap-only. Only then does the missing-row case apply, so it never refuses a save under way.
  - **`Hold` merges again before it reads.** `DetailAsync` snapshots the held dataset (`Known`, `:500`) and gets
    details for minutes, and `Hold` builds from that snapshot. Its cold parts load first, before any gate is taken. Just before `BigQueryReader.Read`, under `State.Gate`,
    on entries already loaded and by the newer-wins rule, `Hold` merges in the current held copy's details and the dataset's pending details.
    The read runs outside the gate and its `Put` takes the gate again later (`ObjectSearchService.BigQuery.cs:1600`,
    `:1673`), so the held copy carries a change stamp that records which entries moved. Under the `Put`'s own gate hold,
    a stamp that moved since the merge never stops the `Put`: the read is put as it is, and the held copy's details
    of the entries that moved, only those whose `detailFetch` is above the read's, are queued as pending `Apply`
    details, which the `Apply` job applies over the new generation once the build ends; hydrated targets among
    them get an `evicted` event meanwhile, so a hover can hydrate them again before then; nothing is rebuilt under a gate and nothing is retried. An
    `Apply`, a hydrate or a merge into `pendingPass2` that landed meanwhile is therefore never overwritten, which closes today's hydrate race too.  A check runs a hydrate and an `Apply` during a slow pass 2.
  - **Otherwise, by the stored row.** A DDL tombstone drops the details and the unit is treated as marked. A cause-2
    tombstone over a unit that any connection of the scope holds fully hot (refused while hot) merges them into
    every such copy in memory by the newer-wins rule, unsaved and evictable with it, taking each connection's
    `State.Gate` in turn, never nested, with each copy's reservation taken before its gate. The details leave the
    queue either way; if one copy's merge fails or it is evicted meanwhile, its details count as dropped (Dropped details), and if no copy took
    them the branch for any other unit applies instead, raising `applied`;
    a connection whose copy has parts left out reads the unit whole at its next use, as for any refused unit; hydrate and the 4 h re-read do
    the same. The row's `applied` is not raised, so a later read's swap is never refused for details it carries. A copy
    holding such merges adopts a newer stored generation by the per-object rule, never by replacing (Copies follow
    the store), so an older same-sequence save from another read never overwrites them, and the merged details whose held
    `detailFetch` is above the stored one are queued again as an `Apply` against the adopted generation, which saves
    them. The copy's unsaved-merges mark clears when that `Apply` or the copy's own re-offer commits, when that `Apply` is dropped, or at an adoption that queues
    nothing. Eviction or a restart reads the unit whole under the deleted-cold-part rule. Over
    any other unit a cause-2 tombstone drops them, since the unit's cold parts are already gone and a partial unit is
    never saved, and raises the row's `applied` with `SET applied = MAX(applied, @highest) WHERE tombstone = 2`, so a pass 2 or other
    read at the same sequence that began before them fails the swap, as for an `Apply` saved after the read began. A
    missing row (no pass-1 flush) drops them and writes a cause-2
    tombstone carrying that `applied`, with sequence 0, `last_bytes` from the stub's last stored or attempted bytes, or, for a unit never stored, an estimate from its
    in-memory charge clamped to the disk limit (a bound that can be off either way, since memory charges are not
    stored bytes; the 10-minute limit bounds what a wrong estimate costs),
    and its saved time now; it brings back no unit (Storage, What inserts a row). A pass 2 begun before those details then fails the swap, as `applied` is above
    its sequence. Either way the unit
    gets no due mark and stays under the deleted-cold-part rule, whose whole read at the next use, under admission,
    fetches the details again.
  - **Dropped once saved.** A detail leaves the queue when a save that includes it commits, or when a commit stores
    that object with a `detailFetch` at or above it, or with a different creation time under a listing whose
    sequence is above the detail's `detailFetch`. Nothing
    re-applies it afterwards, so no two connections trade re-applies. When a scope's last connection closes, the
    `Apply` job runs for its pending details within its own deadline and then drops what is left; a Clear, a key
    reset or a sign-out drops them at once.
  - **What a merge-retry commits.** It sets `sequence = @mine` and `applied` to the highest fetch number in the merged
    generation. It retries at most 3 times while other saves keep changing the generation, then gives up, and its details count as dropped (Dropped details). A check covers: pass 1 refused for space, then an `Apply`, then pass 2.
  - **A slower read can't undo it.** The unit's row keeps `applied`: the highest per-object fetch number in its current
    generation, from every path that writes details (pass 2, `DetailAsync`, `Apply`, hydrate, the 4 h re-read). A read
    whose sequence is below it began before some stored detail was fetched, so its swap fails (Storage, The swap is
    atomic). If the stored row is live and its sequence is at most the read's, the read adopts the stored generation,
    merges by the per-object rule, and retries with the generation check, carrying its own listing. If the stored
    sequence is higher, or the row is a DDL tombstone, the read is not saved and the stored state is adopted. If the
    row is a cause-2 tombstone whose `applied` is above the read's number (`@carried` for a same-number read; a refused read
    fetched later), the read is
    held as refused: it keeps what it holds, evictable, and is not saved until a read numbered above that `applied`;
    the details behind that `applied` that it lacks count as dropped (Dropped details).
  - **Without a store** (unconfigured, saving off, or the store held by another process) the fetch numbers come from the
    same in-memory counter (Storage, The counter), which orders details within the backend the same way. Numbers taken
    before the counter first adopted a store's ceiling in this backend's life are never saved: a unit saved later records 0 for them, as a pre-configure read
    records sequence 0, so they can't sit above the store's counter.
- **The 4 h background re-read** (`SweepDatasetAsync`) chooses what to get from the hot names and facts only
  (`Facts.Detailed`), not from `EntriesOf`, which today it calls before a pass of about 33 minutes. It compares each
  fetched object's digest with the one in Names. Only at the end of the pass, and only if a digest differs, does it
  load the dataset's cold parts and apply the changes as `Apply` does, directly, never through the bounded queue,
  so a due re-read can't push out another dataset and make it due in turn.
- **`language.hydrate`.**
  - It loads the dataset's cold parts before its 15 s network budget starts, bounded by 8 s as hover's wait is; its
    per-method deadline (15 s today, `src/shared/ipc/methods.ts:215`) rises by that bound in all five places, so the
    load never eats the network budget. It then
    merges, and answers with its existing statuses. No new status is added, so main's response validation works
    as today.
  - It moves to the slotless `Lookup` lane with `language.lookup`, so a cold load never holds a metadata slot.
  - The renderer records targets as attempted before the answer (`recordBounded(attempted, …)`, `IndexCompletionService.ts:724–734`) and clears them only through
    `clearConnectionCaches`, on reconnect. A target whose outcome is `error` or `throttled` is now un-recorded, and so is every target of a request
    that fails as a whole (a timeout, `TOO_MANY_REQUESTS`, a transport error), which returns no outcomes
    (`IndexCompletionService.ts:742`), so a timeout is retried later instead of never.
  - A stub-only dataset loads its names first. The object is merged into the real dataset, never into a one-object
    unit added to `HydratedOnlyDatasets`, which would make `EditorLookup` answer `absent` for every other object.
  - A dataset still held as `pendingPass2` has no saved row yet, so the update-only swap would match nothing. Hydrate
    merges into it in memory instead and leaves the store alone; pass 2's save carries the hydrated object, and the
    per-object rule keeps whichever detail is newer. A dataset held fully hot over a cause-2 tombstone is merged in
    memory only, as `Apply`'s details are there.
  - The hydrated dataset is now rebuilt from every part, so it is saved like `Apply`'s result and becomes evictable.
- **DDL marks and cold parts.**
  - A BigQuery mark of one dataset replaces that dataset's stored rows with a tombstone (Storage, Generations) and
    drops its cold parts, as not saved. K3's retry makes sure the next check reads it whole.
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
      at the rate limiter's normal pace. A dataset whose listing changed is re-read as today. The newer-listing rule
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
parts with no saved copy, texts other units share), a build waits for queued writes, and then falls back to today's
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
what it replaces, given back when the new read is dropped); and, after the limit is lowered, parts with no saved copy,
leased tiers and shared texts until writes finish and leases end. Nothing new is admitted meanwhile. Every other
credit move goes through the admission rule. The Memory panel shows each part.

### Storage: one SQLite database

The saved index moves from one file per unit into one SQLite database per store (decision D16), written by one
backend at a time (decision D18). The folder, the key in main, the no-key-store rule and the unencrypted
setting stay, and so does the 30-day rule, now by the later of last use and last save, and skipping held units (Generations, Tombstones).

- **The dependency.** `Microsoft.Data.Sqlite.Core` with `SQLitePCLRaw.bundle_e_sqlite3`, which ships a native
  `e_sqlite3`. SQLite is public domain and the Microsoft packages are MIT and Apache-2.0; the project's own no-license
  rule is untouched. T-1a's packaging checklist:
  - the backend's `RuntimeIdentifiers` are win-x64, linux-x64, osx-arm64 and osx-x64, and only those natives ship;
  - `tests/backend-restore.test.ts`' lockfile parity and its rule of no runtime-pack downloads on a plain restore
    still pass with the new packages;
  - `SQLitePCL.Batteries_V2.Init()` runs once at backend start, before the store opens, and `health` reports
    `sqlite3_libversion()` from a native call, which `packaged-smoke.mjs` asserts: the packaged smoke runs without a
    key store, so it never opens the store, and would otherwise never load the native library;
  - `backend/package-licenses.json` is regenerated (`node scripts/package-licenses.mjs`), and the native library's
    licence passes `tests/backend-licenses.test.ts`;
  - `build/backend-check.cjs` asserts `e_sqlite3.dll`, `libe_sqlite3.so` or `libe_sqlite3.dylib` is present for the
    target RID, at the path the RID publish actually uses (the publish root, not `runtimes/<rid>/native/`, which T-1a
    confirms per RID);
  - on macOS, `electron-builder.yml` sets `mac.identity: null` today, so builds are unsigned. T-1a checks that
    `libe_sqlite3.dylib` loads on osx-arm64 with ad-hoc signing (Apple silicon refuses unsigned native code), and that
    `extraResources` natives get signed once an identity is configured;
  - the CI lanes and the WSL smoke run against the RID-published backend (today they use `dotnet build`, and only the
    bench lane publishes), with the cost recorded in docs/ci.md; osx-x64 packages only on tags, manual runs and the
    weekly schedule, so the weekly release run is its check.
- **One writer, by lock** (D18). Main already allows one instance per profile, so the store needs no protocol between
  processes. When the store is configured, the backend opens `SearchIndex/store.lock` with `FileShare.None` and keeps
  it open while it uses the store. The OS releases it when the process exits or is killed (.NET takes an advisory
  `flock` on Linux and macOS). Only the holder opens the database:
  - **the old backend lets go first.** In `SqlService.BeginShutdown`, which `ProtocolHost` calls at stdin's end
    before it cancels requests in flight and before anything else drains (BigQuery sessions, SSIS or object actions
    can drain for up to two minutes), a backend cancels the store's own lifetime token, bumps its epoch, commits its queued tombstones and Clear within 1 s, as
    `IndexStore.Dispose` performs queued deletions today, closes its connections and releases the lock;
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
  Clear. The concurrency left is between connections and builds of one backend, which the swap rule and the store's
  gate handle.
- **The file.** `index-<n>.db` (Clear, key reset and mode says how n moves), with its `-wal` and `-shm` files, in the
  existing `SearchIndex` folder. The store uses the highest n and deletes every lower one when it opens. A new file takes 1 more than the highest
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
  `-wal` doesn't stay at its high-water mark after a heavy build), and `Pooling=False` in the connection string, since
  the store owns its fixed connections and a pooled one would keep the file open after `Dispose` (and block deleting
  it on Windows). Every connection pins `cache_size` and `mmap_size = 0` (What the limit covers). `page_size` and
  `auto_vacuum` are set on a new file before `journal_mode=WAL` and before the first table: `page_size` can't change
  once the file is in WAL, and `auto_vacuum` set later silently stays off, so it is read back after creation and a
  mismatch counts as damage. `cache_size` is set in negative KiB. T-1a picks the page size from its bench.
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
  changed datasets, adopting newer generations, hydrate). Background loads never take an interactive reader.
- **The counter.** Listing sequences, fetch numbers and generations come from one Interlocked counter in memory, one
  for the whole backend, with or without a store. The store reserves numbers 4,096 at a time: when the counter reaches
  its ceiling, the writer runs `UPDATE meta SET counter = MAX(counter, @ceiling)` with an absolute ceiling, ahead of
  anything else. When the backend opens a store, a new one after a Clear included, the counter becomes
  `max(meta.counter, its value in memory)` and that ceiling is written at once, so a file made after a Clear never
  starts below the sequences of units announced to it again. A number is never handed out twice, even after a crash,
  which skips at most the rest of a range, and 32 BigQuery readers' fetch numbers cost no transactions of their own. A
  check covers a Clear, a reopen, then a read's swap.
- **Constant SQL.** The store's statements are constant text with values as parameters, in one class (`IndexDbSql`)
  with its own offline lint, like `ObjectSearchSql`'s. architecture.md's list of SQL paths gains it.

**The schema** (schema version 1, frozen when 0.10.0 ships; decision D7). Until then a lane may bump it, since
development builds already delete an incompatible store.

| Table | Holds |
| --- | --- |
| `meta` | One row (id 1): the schema version, a random store id, the mode (encrypted or unencrypted), a key check (an HMAC of the store id under the "key-check" subkey, so a wrong key is told at open without any GCM nonce), and the counter's reserved ceiling |
| `units` | One row per unit: its id (an HMAC of scope and unit under the names key, 32 bytes), its scope's HMAC (in a partial covering index `units(scope_hmac, names_bytes) WHERE tombstone = 0`, so startup's sum reads the index alone), the current generation, the listing sequence it carries, the highest fetch number applied (`applied`), the generation's salt (in clear), its sealed header (stub, sync, listing identity and digest, tiers, kind mask, sizes), its stored bytes, `last_bytes` (kept on a tombstone) and its Names' bytes (`names_bytes`: an upper bound on the Names tier's memory charge, counting every text in full whatever `StringPool` shares, not its sealed size, in clear like stored bytes), when it was saved, a tombstone cause (0 live, 1 DDL mark, 2 removed: pushed out, refused or damaged), the too-large flag (larger than the disk limit) and the names-too-large flag (`names_bytes` above startup's bound). Small (no names or use time in it), so sweeps read small rows |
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
- **What the database reveals** is what the folder reveals today: how many units, their sizes, and when each was saved
  and used. In encrypted mode, freed pages may hold old ciphertext until reused or vacuumed, never plaintext. In
  unencrypted mode they may hold old compressed text. So switching from unencrypted to encrypted or off, a key reset,
  and every Clear delete the file instead of its rows (Clear, key reset and mode).

**Clear, key reset and mode.** One backend holds the store, so each of these is a few steps in that backend:

- it bumps the store's in-memory epoch, so writes and part loads in flight abandon at their next slice, and cancels
  live cold scans;
- it closes every connection to the store once their slices end, then deletes `index-<n>.db`, `-wal` and `-shm`
  (each link-checked first) and creates `index-<n+1>.db`, in a few milliseconds whatever the file's size. Turning
  saving off deletes and creates nothing new;
- **if a file can't be deleted** (on Windows another program, such as a backup tool or a scanner, can hold it open
  without delete sharing), the new store is made anyway, and the old files are deleted at the next open, or within a
  minute meanwhile. Numbering is what makes this safe: the store only ever opens the highest n;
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
  format only if a 300k-object database's Definitions load within 2× the time.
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

**Generations and the newer-listing rule.**

- **Writes in two steps.** A save takes its new generation number from the counter. It writes the generation's blocks
  in several short transactions; they are invisible while `units` still points at the old generation. A last short
  transaction makes it current with one statement, `INSERT INTO units … ON CONFLICT(id) DO UPDATE SET … WHERE <the
  swap rule>`, so it takes well under a millisecond. Then the old generation's `parts`, `unit_names`,
  `unit_child_names` and `filters` rows are deleted in short batched transactions on the writer thread, so a large SQL
  Server database's hundreds of blocks never hold the writer lock. A save whose swap fails, or that is abandoned,
  deletes the blocks it wrote the same way.
- **Orphans.** Only this backend writes, so a block is an orphan exactly when its (unit, generation) is no `units`
  row's current generation and no write of this backend is in flight for it. What a crash left is deleted by one
  background pass at open, over generations below the counter's value at open, so it never touches a write begun
  since.
- **The epoch fences every write.** Each block batch and swap checks the store's in-memory epoch (Clear, key reset and
  mode), so no write straddling a Clear brings a unit back. Part loads and scans check it at every slice.
- **Reads begun before the store is configured.** `explorer.indexStore.configure` can arrive after a build has
  started (the OS key store may be slow), and a restarted backend may wait for the lock. Such a read has no sequence,
  so it is saved with sequence 0 and only if the unit has no row at all, through `INSERT … ON CONFLICT DO NOTHING`
  rather than the swap, so a sequence-0 tombstone never passes the swap's same-number case. If a row or tombstone
  exists it is not saved,
  and the next check's fingerprint or listing decides: a stored live generation whose listing digest matches the
  held copy, with the same `DefinitionsLeftOut` and no `LeftOutCause`, is adopted for either provider; BigQuery also
  requires whole details in both the held copy and the stored generation (Tiers, A matching digest means unchanged
  only for a whole detail). It is adopted (Copies follow the store), freeing the copy; any other keeps the
  copy until the check's read. A tombstone is handled by its cause: under a cause-2 tombstone the copy is handled as
  refused for disk space (Tiers), keeping what it holds, so a fresh copy is never released only because a tombstone
  exists.
- **Marks before the store is configured.** DDL marks and drops that arrive before configure (today's `LaterDrop`,
  `IndexStore.cs:101`) are queued, and written at open, each with a number taken then, once the counter has adopted the store's ceiling, before
  startup loads anything or a pre-configure read is adopted: as cause-1 tombstones, or as row deletions for a dropped
  database.
- **One sequence.** When a read or a re-listing starts, it takes the next number from the counter. Listings compare by
  number: the higher wins. There are no clocks and no ties, and a clock stepped back changes nothing.
- **Which saves take a new number.** A whole read and a re-listing take a new number when they start. Everything else
  carries the number of the listing it was built on: BigQuery's pass 2 carries its pass 1's, a changed-listing merge
  carries that listing's, a SQL selective re-read carries its fingerprint check's, and `Apply` and `language.hydrate`,
  which list nothing, carry their predecessor's.
- **The swap is atomic.** A read's save makes itself current only
  `WHERE (sequence < @mine AND applied < @mine) OR (sequence = @mine AND ((tombstone = 0 AND generation = @expected) OR (tombstone = 2 AND applied <= @carried)))`,
  where `@carried` is the `applied` the read's stored predecessor had when the read began (for pass 2, as its pass 1
  saved it, or as the refusal wrote it after a refused pass 1; 0 for a unit with no row, and for SQL Server, where nothing sets `applied`). A comparison with the read's
  own fetch numbers would not do: pass 2 fetching object Y at 18 would pass over an `Apply` of object X at 15. Or,
  after merging applied details, `WHERE generation = @expected AND tombstone = 0 AND sequence <= @mine`. A removed
  tombstone at the same number (pass 1 saved, then pushed out, then pass 2) is replaced; a DDL tombstone never is, and
  `generation = @expected` is never compared with a tombstone's empty generation. An older read never replaces a newer
  one, whichever connection made either, and a save carrying the stored listing's number (pass 2 after a saved pass 1,
  a SQL re-read) replaces only the generation it was built on. `Apply` and hydrate are an
  `UPDATE … WHERE generation = @expected AND tombstone = 0` only, keeping the stored sequence. Their only other writes are
  `Apply`'s raising of a cause-2 tombstone's `applied`, over a unit not held fully hot, and its tombstone for
  a missing row (Apply, Otherwise, by the
  stored row). They never insert a live row, so they can't bring back a unit whose row is gone.
- **What inserts a row.** Live rows: a read's save, through the swap; a pre-configure read, through
  `ON CONFLICT DO NOTHING`; and a fully hot unit announced to a new file after a Clear, a key reset, a mode change or
  the first damaged-file replacement, through the swap with the sequence it holds (or, for a unit read before the store was configured, whose sequence
  is 0, through `ON CONFLICT DO NOTHING`, as a pre-configure read is), which an empty file accepts unless the rebuild's higher-numbered save landed first; then the re-announce fails
  the swap and is dropped. Tombstones: a DDL mark's upsert, a refused save (including a refused first save, which keeps its flag and
  attempted bytes), and `Apply`'s tombstone for a missing row. Nothing else inserts.
- **Tombstones.** A tombstone is a `units` row with no generation and no stored blocks. It keeps, in a clear column (`last_bytes`),
  the bytes its unit last stored or attempted. A tombstone has no header, so no stub is restored from it; a unit
  a build lists (at the connect for SQL Server, in pass 1 for BigQuery) is matched to it by id, and admission predicts the unit's whole read from `last_bytes`. It keeps the row's `applied` (0
  for a unit that had no row), so a read older than a detail already applied still fails the swap once the unit is
  pushed out. A check covers it: a slow read begun at 12, an `Apply` at 15, the unit pushed out, then the read's swap.
  Its sequence depends on why:
  - **a DDL mark** (cause 1) upserts one whether or not the unit has a row (a just-created dataset has none), with the
    sequence `max(the old one, a number taken at the mark)`. A read begun before the mark carries a lower number and
    fails the swap;
  - **pushed out for space, a damaged block** (cause 2) keep the unit's old sequence, since no newer information came
    with them; **a refused save** takes `MAX(sequence, @mine)`, since its read carried a newer listing, so an older
    read in flight can't then store an older listing. Either way pass 2 after a refused pass 1, at the same number, still passes the swap,
    while an in-flight read older than what was stored still fails it. If any `Apply` saved details after the read
    began and before the unit was pushed out, `applied` moved past `@carried`, so the same-number read is not saved, and
    the unit falls under the deleted-cold-part rule, or, held fully hot, keeps what it holds as a refused unit does
    and the details it lacks count as dropped (Dropped details). Checks cover both orders of pass 2 and such an `Apply`;
  - **the 30-day removal**, the sweep's first step, removes rows outright, live or tombstone, except the row of any unit a
    connected source holds, since no read runs that
    long, with their `unit_use` rows in the same transaction (there are no foreign keys, so every row removal deletes
    its `unit_use` row). Its test is the later of `used_at` and the row's own saved time, which every tombstone write also sets,
    so a fresh DDL tombstone for a unit with no `unit_use` row is never removed as unused.

  Tombstones free no space, so the disk sweep's space pass never removes them. They expire after 24 hours, longer than
  any read can run, except a cause-2 tombstone whose unit a connected source holds, which stays while it is held,
  and a flagged one (too large for the disk limit, or names above startup's bound), which keeps
  its flag until one of the clearing paths that flag's bullet lists (Use and the sweep). A DDL mark keeps it.
- **Copies follow tombstones.** The store makes every tombstone itself, so when it writes a DDL tombstone (cause 1) it
  queues a notice for each connection holding a copy of that unit, delivered once the caller's `State.Gate` and the
  store's gate are released (`Sink.Stale` runs under `State.Gate`, `ObjectSearchService.BigQuery.cs:97`, so telling
  another connection inline would take its gate under this one's): the copy's cold parts and pending details are dropped and it is
  read whole at the next check, as K3 retries a marked dataset. A held copy is never saved again without a new read. A cause-2 tombstone only means
  the disk copy is gone: the unit is handled as refused for disk space (Tiers), and cold parts fall under the
  deleted-cold-part rule.
- **The stale check stays.** The store's existing stale marks (`StaleSeen`, `StoreSeen`) still refuse a read begun
  before a DDL mark of its dataset.
- **Copies follow the store.** When another connection makes a newer generation current, the index adopts it at the
  next quiet moment: names swap whole, so entry numbering always matches, and cold parts point at the new generation.
  The exception is a copy holding unsaved in-memory merges (Apply, Otherwise, by the stored row), which keeps the
  newer of each object's details and queues those above the stored `detailFetch` as an `Apply`; an adoption that
  queues nothing clears the copy's unsaved-merges mark.
  If the swap does not fit, the copy's unsaved merges are queued as an `Apply` first, then it drops to its stub and
  is adopted when room frees.
- **Part loads name their generation.** A cold part loads only from the generation its names came from. If that
  generation is gone, the load reads the `units` row again: a newer live generation is adopted (its names loaded,
  then the part), as Copies follow the store says, and only a cause-2 tombstone or a missing row applies the
  deleted-cold-part rule; a DDL tombstone marks the unit (Copies follow tombstones). A save by another connection never costs a hover a server re-read.

**Startup.** A connect reads its scope's `units` rows, with `unit_use`, through the scope index, in three steps:

- **the size first.** `SELECT COALESCE(SUM(MAX(0, MIN(names_bytes, @bound))), 0)` over the scope's live rows, from the scope index
  alone, in well under a millisecond, so each row counts between 0 and the bound: half the limit's maximum, the most a
  unit read alone may hold, never the current limit, in the same units as the full-text `names_bytes`. Each row's figure is checked against the sealed
  header once that is opened, in either path below, and a header figure above the bound counts as damage too. Whatever the sum said, names load only while each unit's header
  figure still fits the remaining room, so a figure stored too low never loads names past the cap; the rest stay
  stubs: a row whose clear figure disagrees with its header is treated
  as a damaged block (a cause-2 tombstone), so a damaged clear column can never skew startup or a reservation;
- **when the sum fits the names cap's remaining room** (the cap less the names every other connected source already
  holds), one query joins each row to its current generation's `unit_names` block, in one read transaction, so no row
  is paired with another generation's names or with a write in progress. The headers are opened first and the names
  unpacked in the names cap's order, so a figure stored too low can only leave the last units as stubs;
- **when it doesn't,** a first query reads only the rows and their sealed headers. The process opens the headers and
  orders the units as the names cap does (SQL Server: the tabs' databases, then recency; BigQuery: the billing project,
  then starred projects, then recency, from the projects the connect names), since project names are sealed and the
  billing and starred lists are the renderer's settings. A second query reads `unit_names` only for the prefix that
  fits the remaining room, by (unit, generation) in batches. A row whose generation was replaced between the two reads
  its `units` row again, as a part load does. The rest stay stubs, never decrypted, unpacked and pooled only to be
  evicted.

Most units' Names fit one block, so 5,000 small datasets are one scan of the scope's index joined to `unit_names`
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
- **The sweep's order.** One short transaction decides, removes and tombstones; the blocks of what it removed are deleted
  afterwards by the deferred batched path, like an old generation's. The order: units no connected source holds that are
  unused for 30 days, whose rows are removed outright (Generations, Tombstones); then units
  no connected source holds, least recently used first; then held units unused for 10 minutes, least recently used
  first.
- **If everything on disk was used in the last 10 minutes,** a save is refused for disk space. The unit keeps what
  it holds, evictable, as Refused for disk space says (Tiers), and the index line suggests raising **Saved index disk
  limit**. A unit with a part evicted is never saved as it is (No rebuild from a partial unit): once space frees or
  units age past 10 minutes, it is read whole at its next use of a part left out, and saved then.
- **Units pushed out for space** become tombstones (Generations), never bare deletions.
- **The deleted-cold-part rule.** A cold part whose rows are gone (any cause-2 tombstone, a missing row such as the 30-day removal leaves, a failed load, a damaged file) is
  left out until used. No background build, check or re-read reads it again. A use of it, or any save of its unit,
  reads the unit whole from the server first, but only when admission predicts room on disk for it, and at most once
  every 10 minutes per unit, so a full disk never turns each hover into a whole read that is refused again; until
  then the use answers from what is hot, as `partial`. Room is predicted from `last_bytes` (Generations, Tombstones), or from the stub's figure while the unit is held.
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
  - the `-wal` file is outside the limit, bounded by `journal_size_limit` (32 MiB) after each checkpoint, which is
    documented. The Memory panel shows stored bytes, pages in use and the file's size.
- **A refused save never leaves a stale unit.** In the same transaction that refuses it, the store turns the unit's
  current generation into a cause-2 tombstone only where the read's swap would have succeeded, with the swap's whole
  `WHERE` (`@expected` and `@carried` included); a sequence-0 read writes one only if the unit has no row. The
  tombstone's `applied` becomes `MAX(applied, the highest fetch number the refused read took itself)`, leaving out
  details it merged from elsewhere, so an older
  same-sequence pass 2 can't then store details older than the refused ones. A newer
  generation, or one an `Apply` moved past the read, is never removed, and an older one is never left to load.
- **A unit whose `names_bytes` exceeds startup's bound** (half the limit's maximum) is refused at save with a
  flag of its own, so startup never meets a legitimate figure above the bound. The refusal is like any other: its
  row becomes a cause-2 tombstone with no generation and `names_bytes` 0, so startup's sum never counts it, and the
  unit is handled as refused (Tiers), keeping what it holds, all evictable. While the flag stands, admission
  predicts no room for it, so the deleted-cold-part rule never re-reads it to be refused again, and no check re-reads
  it either, apart from a DDL mark's one read. The bound is a constant, so no setting change clears the flag. It is cleared only by the clearing paths both
  flags share: a save that succeeds, the 30-day removal of a row no connected source holds, and anything that makes
  a new file (a Clear, a key reset, a mode change, a damaged-file replacement); the disk-limit flag also clears when
  the limit grows. While either flag stands only two reads can make that save: Ctrl+Shift+R's whole
  read of the unit, and the one whole read a DDL mark brings at the next check (K3), once per mark: a read whose save is refused
  clears the mark as it ends, so neither K3's retry nor `SqlStale` (`ObjectSearchService.Freshness.cs`) repeats it until a new DDL mark. A DDL mark's
  upsert keeps the flag, so a read refused again leaves it standing. Since no check verifies it while flagged, the index line counts flagged units,
  this flag's and the disk-limit flag's, as unverified, never as checked. T-1c owns it.
- **A unit larger than the disk limit by itself** is flagged after its first refused write. It is not written again,
  except by the two reads above, until one of the clearing paths both flags share clears it, and like every refused unit it keeps what it holds, evictable.

**Damage.** At open the pragmas run outside any transaction (`PRAGMA journal_mode=WAL` must return `wal`), the
`CREATE TABLE IF NOT EXISTS` and `INSERT OR IGNORE INTO meta` transaction runs, and then `PRAGMA quick_check` runs on
`meta`, `units` and `unit_use` on the background lane, which takes milliseconds. A whole-database check would read
every page of a 2 GiB file at each start, `unit_names` alone can be hundreds of MiB at 50,000 units, and the `parts`,
`unit_names` and `unit_child_names` blocks are already guarded by each block's authentication tag and by
`SQLITE_CORRUPT` on access. A failed check, or `SQLITE_CORRUPT` or `SQLITE_NOTADB` from any statement, makes a new file
as a Clear does (Clear, key reset and mode), closing every connection before the file is touched, since Windows can't
move an open file. Unlike a Clear, nothing is dropped from memory and the renderer rebuilds nothing: fully hot units are
announced to the new file again, other units are handled as refused for disk space (Tiers), and every cold part falls
under the deleted-cold-part rule, so damage found mid-session never starts a whole project's reads. That happens only
at the first replacement in a backend's life, so a failing disk never rewrites the hot set again and again. A second
damaged file in the same life gives the store up:
- the backend runs store-less as when the store is held elsewhere (D18): from then on only the no-saved-copy rules
  apply (Tiers, No key store), so no part is dropped, except that a unit whose disk copy was already gone keeps
  its parts evictable. Units with parts already left out stay so until a use reads them
  whole, an exception to the deleted-cold-part rule, which needs a disk; a use's read is admitted on memory alone, at most once every 10 minutes per unit, answers `partial`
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
fails authentication turns only its unit into a cause-2 tombstone.

**What goes away.** The file format, the 2 s ties and their re-listings, salt compare-and-swap between files, use
journals, the hourly touch, `DELETE_PENDING` and `File.Replace` windows, temp files, and the three opens per file at
connect. With one writer (D18), nothing in the store is shared between processes.

### Building inside the limit

- **The build allowance** is shared by all reads in flight. Each reader in flight has a share of
  `allowance / readers`, and unused share is lent to whichever reader needs it.
- **Queued writes take at most half the allowance.** Queued writes and `pendingPass2` count toward the cap together, `pendingPass2`'s names included (one
  charge, bounded by both this cap and the names cap), since they have no saved copy and can't be evicted until
  flushed (`Apply`'s pending details are charged beside it, never in it, so nothing a build waits on drains only after that build);
  a read-alone unit's handed-over charge counts against its own bound until its slot is released, and then as held
  charge, never in this cap. Past `allowance / 2`, a new unit waits before opening its reader
  (builds wait only between units), so queued writes never crowd out readers already streaming, and no active read is
  abandoned when waiting for a write would have done.
- **A reader outgrows its share** only when the whole allowance is in use and it still needs more. Then the reader
  holding the most is abandoned and its charge given back, and its unit is queued to run alone. That costs a second
  read from the server, once. BigQuery's 32 readers at once therefore don't abort each other at 4 MiB apiece.
- **Alone**, one unit at a time across the whole service, not per connection, so two connections never both borrow.
  It runs after the other reads of its connection finish and may borrow up to
  `min(limit / 2, limit − reserve − scratch − the pending-details hold-back − stubs − forced − names and parts it
  can't evict − other connections' builds in flight and queued writes)`, since those go on beside it. To make that room it evicts hot
  children, definitions and listings first, then the least recent hot names, which go cold as a unit past the cap
  would. At 512 MiB that is up to 256 MiB once everything evictable is cold. The read-alone slot is held until its
  unit's write ends (committed, refused or abandoned), or, for a unit with no write to wait for (`pendingPass2`, or
  no store), once it is put: a `pendingPass2` unit's charge then counts in the queued-writes cap, and with no store it becomes
  the unit's held, unsaved charge. A second unit is therefore never read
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
  for the blocks, one for the swaps), reads back each row's swap result
  (`changes()` per statement) so a refused dataset is handled alone, and takes a few milliseconds per transaction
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
  loads before its whole read.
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
  `ResourceCatalog.gate`, then `StringPool.gate`, with the store's gate last. The budget is Interlocked. Under that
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
- **Lowering the limit** evicts down to the new limit at once, where saved copies exist.
- **Loading.** A part loads through the charged load path and pools its texts again. It is never saved again
  (`SaveWhenHeld` false). It attaches only if the unit's read stamp is still the one it was loaded for. A load that
  fails is handled as Part loads name their generation says: a newer live generation is adopted, a DDL tombstone
  marks the unit, and only a cause-2 tombstone, a missing row or a failed block leaves the part out, answering the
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
  - **a cancelled hover stops waiting.** `language.hover` and a waiting `language.lookup` join `cancellableRequests`;
    the renderer cancels them on Monaco's token, and ends `beginForeground` and the document's pending hover at the
    cancel, not at the answer. Otherwise moving off a cold symbol leaves an 8 s wait that the next hover awaits
    (`pending.previous`, `SqlLanguageService.ts:174`) and that pauses diagnostics.
- **Its own lane.** `language.lookup` (and SQL Server's `language.complete` and `language.hover`, below) moves to a new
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
    broker's binding as well, which the broker's `CloseAsync` and `RefreshAsync` cancel. Under T-3c, in this order:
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
  - first the backend sends `explorer.index.changed` (`invalidated`) for every connection with an index, and bumps the
    store's epoch, so part loads already in flight fail cleanly;
  - then the store deletes its file and makes the next one (Storage, Clear, key reset and mode), in a few
    milliseconds whatever its size, well within `explorer.indexStore.clear`'s deadline;
  - every unit that had a cold part, or was past the names cap, is dropped from memory. Fully hot units stay, and are
    announced to the store again;
  - the renderer clears its `LookupCache`s (BigQuery and SQL Server) and `IndexCompletionService`'s jump cache, and
    closes its live cold scans;
  - the renderer answers the event by running `explorer.index` for each connected source that had an index (not one
    left unindexed with **Index on connect** off), once per connection, from the one renderer that popouts and dialog windows
    share, so no two builds compete. It runs as on a first connect, so units held fully hot are read again too; the swap orders their re-announce and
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
  - **Main caps** live searches at 4 per connection, closing the oldest. Popouts share the main window's renderer and
    have no IPC of their own (`popout-windows.ts`), so main can't see one close: a Search Objects tab closing, in the
    main window or a popout, closes its search through the renderer's `ObjectSearchService` and
    `explorer.search.close`. Main drops every live search on backend loss or a reload of the main window.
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
  goes by the later of last use and last save, and skips held units (Generations, Tombstones).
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
| K8 | A permission change (VIEW DEFINITION, a column grant, a role or group membership, a server permission, ownership) changes what the login sees without changing a hashed row | Permissions are not hashed. GRANT, REVOKE and DENY run from Varia are marked (`TsqlChanges.cs:15`); changes made elsewhere are missed | A permissions hash in the sync over `sys.user_token`'s `principal_id`, `sid` and `usage` (the login's principals: user, `public`, Windows and Entra groups, and every nested role, readable with `public` alone, so a low-privilege login's nested roles are seen), the `sys.database_permissions` rows whose grantee is in it, `sys.fn_my_permissions(NULL, 'DATABASE')`, and `sys.fn_my_permissions(NULL, 'SERVER')` only where the session has a server scope (not Azure SQL Database, and not a contained user: `ServerProfile.ServerScopeInMaster`). No `INSERT`, so `ObjectSearchSql.Lint()` passes. **Ownership** joins the object's own hash: `COALESCE(o.principal_id, s.principal_id)` in `ob`, the listing and the batch, and the schema's owner in `NamedObjects`' `'SC'` row, as a sixth column in every branch of that UNION ALL (NULL except on `'SC'`), in its alias in the fingerprint, in `RowHash` and in the batch reader. `ALTER AUTHORIZATION` therefore shows as a changed object and is re-read. **Token age:** `sys.user_token` is fixed when a session logs in, and SqlClient retires an expired pooled connection only when it is returned. So `SearchPool`, which both the check (`Freshness.cs:325`) and the read (`ObjectSearchService.cs:782`) open, gets a 15-minute connection lifetime. A pool of the check's own would not do: it would see a new role while the read, on an older `SearchPool` connection, saved the old token's hash as verified, and every check would mismatch again. A membership change is seen within two checks, up to about 30 minutes, which is documented. An explicit refresh (Ctrl+Shift+R through `RefreshLanguageIndexAsync`, Object Explorer's Refresh) first calls `SqlConnection.ClearPool` on every `SearchPool` connection string of the connection (one per database on Azure SQL Database), as `ClearPoolsFor` does, so a user just granted a role sees it at once. No pool suffix is added, so `OwnSuffixes` and `VariaSuffixes` stay as they are. A permissions mismatch calls `ClearPool` on those same strings before it reads the database whole, so the read and the next check open connections of one age. The new literals join `FingerprintLiterals`. A live check grants and revokes a nested role | G-2 |
| K9 | Adding the `microsoft_database_tools_support` extended property hides an object but changes no hashed row | `ObjectSearchSql.cs:124` joins `sys.extended_properties` unhashed | Hash the property (class 1, `minor_id = 0`, that name) into the object's own row hash in `ob`, the listing and the batch, so a selective re-read sees which object it hid | G-2 |
| K10 | A selective re-read misses foreign keys and history tables whose visibility follows an object it re-reads | `SqlReloadPlan` re-reads only changed ids, and a key whose referenced table was hidden was stored with `Referenced` -1 (`ObjectDetails.cs:149`) | One constant query on its own path adds to `plan.Units` and `plan.Reread`: the parent tables of keys whose `referenced_object_id` is re-read (the batch reads key columns by `fk.parent_object_id`, `ObjectSearchSql.cs:147`), and the history tables of re-read current tables (the batch joins `cur.history_table_id = o.object_id`, `:123`), guarded by `r.Band >= 13` as that join is. Memory's links (`loaded.Table.Via`) add history tables that were dropped or swapped, which the server no longer reports. `plan.Reread` is derived again after the additions, so an added table's children are re-read too, and `plan.Worth` is checked again. `DatabaseReader.Seed` keeps a kept current table's id mapping, so a history table that becomes visible links up. Checks for each case | G-2 |
| K11 | Uncommitted DDL rolled back during a read is saved as verified | The read runs READ UNCOMMITTED and the fingerprints READ COMMITTED, so before and after match | **Objects:** the batch's first result sets return the server-side row hash (K7), and the read is verified only when the sums of its rows (kept rows' stored hashes plus re-read rows', over distinct object ids as `KeptListing` dedups them, since `Batch(only)` also streams table types' keys and constraints that the kept rows hold, `ObjectSearchSql.cs:126`) equal the committed aggregates (bumping `BatchShape` and `SqlSync.Version`). **Children and definitions:** `DatabaseReader` counts the raw rows each result set streams, before any of its own filtering, with each definition's byte length capped at 2,000,000 per row (`ReadText`'s 1,000,000-character cap). The length comes from a column the batch returns beside each text (`DATALENGTH`, capped the same way), read even for rows `DatabaseReader` skips without reading their text (`byId`, `parent < 0`) or cuts (`Repeated`), so its own filtering and truncation never skew the sums. The post-read check takes committed counts and capped lengths with exactly the batch's `FROM` and `WHERE`, built from the same constants, so filters never cause a mismatch. **A selective re-read** (`only: true`) streams rows only for its ids (`Only`, `TableTypeIds`, `DdlTriggerIds`), and kept objects keep no raw counts, so its check is scoped by the same ids the batch used. **Computed columns** are counted on the batch's own `sys.columns LEFT JOIN sys.computed_columns … WHERE <ColumnVisibility(r)>`, and only when the batch reads definitions, as that join is added only then, not on `sys.computed_columns` alone, which differs on graph and ledger tables. It covers `sys.columns`, `sys.indexes`, `sys.index_columns`, `sys.foreign_key_columns` (so `CREATE INDEX … WITH (DROP_EXISTING = ON)` with an unchanged index count is still seen), `sys.parameters`, and the definitions of `sys.sql_modules` (database DDL triggers included), `sys.check_constraints`, `sys.default_constraints`, `sys.computed_columns` and `sys.plan_guides`, with empty strings counted as the batch reads them. `sys.stats` and `sys.key_constraints` need no count: statistics fold into each object's `ob` hash (K7), and keys are objects that `ob` hashes. A read with parts left out verifies only what it read, and its sync is marked so the next mismatch reads it whole. **Residue, documented:** a rolled-back change that keeps every count and length can still be saved until the next fingerprint. Checks run on a database with heaps, graph and ledger tables, Query Store and DDL triggers, and on master and msdb. **Cost, measured first:** G-2's first commit benches the post-read counts and `DATALENGTH` sums on the 300k database with realistic module bodies against the 15 s `FingerprintBudget`, before any of K11's plumbing. `DATALENGTH` under READ COMMITTED reads the LOB root page of every off-row module, and summing only what the read streamed still touches all of them on a whole read. The race it closes is narrow (DDL begun after the first fingerprint, seen by the read, and rolled back before the second, which blocks on open DDL), so the bar is low: if the counts and lengths add more than 1 s to the post-read check on the 300k database, whole reads verify counts only and lengths are summed only on selective re-reads, which is documented | G-2 |
| K12 | `SET CONTAINMENT = PARTIAL` changes the catalog collation without changing the identity | The identity lacks containment | Add `containment` to the identity | G-2 |
| K13 | DDL that names another database, runs after an intermediate `USE`, or is server-level, is missed until a due search | `MarkIndexStale` (`SqlService.cs:655`) marks only the start and end databases, and nothing for server-level DDL | `TsqlChanges` scans the whole script, outside comments and strings: every `USE`; three-part names (`OtherDb.dbo.Obj`) and `OtherDb..Obj`, never four-part linked-server names; `CREATE`, `ALTER`, `DROP` and `RESTORE DATABASE <db>`, which mark that database and the server's own objects; other server-level DDL (logins, server roles, endpoints, linked servers, server triggers), which marks the server's own objects through `MarkSqlStale(connectionId, null)`; and Agent's procedures (`sp_add_job` and the rest), which mark Agent. Procedure calls are attributed the same way: `OtherDb.dbo.sp_rename`, `OtherDb.sys.sp_addextendedproperty`, `sp_updateextendedproperty` and `sp_dropextendedproperty` (K9's property) mark `OtherDb`, and so does `USE OtherDb; EXEC sp_rename …`. **Dynamic SQL in another database:** `EXEC OtherDb.sys.sp_executesql` and `OtherDb..sp_executesql` run their text in `OtherDb`, which the scan can't read, so they mark `OtherDb` whatever the text. **Quoted names are names:** today the scan skips bracketed and quoted identifiers whole, so it reads each as one name part, undoubling `]]` and `""`, and a dot inside brackets is part of the name: `[My.Db].dbo.T` names `My.Db`, and `[a]]b].dbo.T` names `a]b`. Database DDL also makes the next check list databases again (`Listed`). A `USE` alone marks nothing: a database is marked only when DDL runs while it is current, so `USE OtherDb; SELECT 1;` leaves `OtherDb` as it is. **Names match without case** where an exact match misses, in `MarkSqlStale` (`Freshness.cs:65`) and `CheckSqlAsync` (`:199`, `:242`); if two listed names differ only by case, both are marked | G-3 |
| K14 | Ctrl+Shift+R on a SQL Server tab never checked the index | Closed on `main`: `RefreshLanguageIndexAsync` marks the tab's database stale and runs a scoped `explorer.index` (`Stale`, `Database`), or `CheckAll`; BigQuery's `IndexCompletionService.refreshCache` was already scoped | Nothing in G-3. T-3b checks both refreshes with cold parts: SQL Server's scoped re-read, and BigQuery's dataset and project-only scopes, which read every dataset and run `Spread` | T-3b |
| K15 | SQL Server 2016–2022 and low-privilege logins are not tested live | Only SQL Server 2025 as an administrator | Live suites on 2017, 2019 and 2022 containers inside WSL, and a low-privilege fixture (db_datareader, no VIEW DEFINITION, nested roles). 2016 has no Linux image (decision D9) | G-4 |
| K16 | `scripts/offline-stress.mjs` cannot finish within its 300 s default | The offline suite grew | Set the default from a measured run (at least 1,500 s), or split the suite | G-5 |
| K17 | The "not verified" state has no screenshot, and the Windows explorer smoke's clipboard step hasn't run unlocked | Needs a failing fingerprint check | A capture hook that fails the check, and a rerun with the screen unlocked | G-5 |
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

Every lane ships in 0.10.0 (decision D12), and the release waits until every row below is Done. The G lanes are
independent of each other and can start at once, beside T-1a. G-1, G-2 and G-3 land before the T lanes that build on
them: T-2 and T-3a-1 rely on G-1's credit and `Extra` fixes (K20, K21), T-2 on G-2's listing rows (K7, K10), since both
rewrite `SqlListing.From` and `Seed`, and T-3b on G-1's marks (K1, K3), G-2's sync
and listing shape (K7, K11) and G-3's marks (K13). The T lanes are stacked, one PR each, each
in its own session. The store is four PRs: T-0 (the in-memory layout, no SQLite), T-1a (engine and packaging), T-1b (protocol and cutover), then T-1c (the disk as a cache), so packaging risk is reviewed apart from the codec, and D1's bytes per object are measured before the store is written. The cache is four PRs so each stays reviewable: T-3a-1 (accounting and admission), T-3a-2 (the core), then T-3b (rebuilds) and T-3c
(editor lookups) side by side. Every lane gets adversarial review rounds until one finds nothing above low. UI changes
come with screenshots for the owner, and T-5 and T-6 update a mock first.

| Lane | Scope | Depends on | State |
| --- | --- | --- | --- |
| G-1 | Freshness, store and charge fixes: K1–K5, K20, K21 | — | Proposed |
| G-2 | Fingerprint hardening: K6–K12, with live checks on 2025; K11's aggregates benched on the 300k database first, before their plumbing, and the fingerprint's cost with them, with lengths cut from whole reads past 1 s; K8's `SearchPool` lifetime, and its pools cleared on an explicit refresh | — | Proposed |
| G-3 | Script marks: K13, including procedure calls and `sp_executesql` in other databases, and quoted names with dots or `]]` (K14 is closed on `main`) | — | Proposed |
| G-4 | Live version matrix: K15 | G-2 | Proposed |
| G-5 | Test tooling: K16, K17 | — | Proposed |
| T-0 | The in-memory layout, independent of SQLite: `Builder.Build`'s stable partition of entries and texts by tier, `BigQueryReader`'s `BuiltAt` remapping of facts, descriptions and shards, the per-tier text classifiers, and names' facts charged and pooled as names, in a dense array indexed by entry with `BigQueryFacts.ObjectBytes` replaced by the array's real size, an object count beside it, and `IndexFileUnit.Uses` counting fact text ids; each duplicated text slot with its own pool reference; the per-provider kind numbering; with checks for the ranges and the remapping. Bench: names-tier bytes per object for D1, on the 300k database and fake BigQuery projects | — | Proposed |
| T-1a | The SQLite engine and packaging (D16), with no caller yet: the dependency and its packaging checklist (RIDs, publish layout, restore parity, `Batteries_V2.Init`, `sqlite3_libversion()` in `health` asserted by the packaged smoke, `backend-check.cjs`, loading under ad-hoc signing on macOS, `package-licenses.json`), CI and the WSL smoke on the published backend; `IndexDbSql` and its lint; the schema; the store lock (D18), released in `BeginShutdown`, with configure trying it without blocking, its retry over a backend restart, and the store-less state when another process holds it; connections and the three reader pools with `Pooling=False`; pragmas set before WAL and the first table, `auto_vacuum` read back, `synchronous=NORMAL` (D14), `cache_size` and `mmap_size = 0` on every connection; file numbering over sidecars and 0600 files on Unix; init before `quick_check`, with `journal_mode` verified; `BEGIN IMMEDIATE` with bounded retry; the writer queue; the counter's reserved ranges; no snapshot across a slice; `quick_check` of `meta`, `units` and `unit_use`; link checks; architecture.md's SQL paths | — | Proposed |
| T-1b | The store protocol and cutover (D7), with a whole-unit adapter so today's callers read and write whole units through the new store until T-3a-2 brings tiers, keeping `main` green: keys, salts, fixed-width nonces, associated data and the key check; the unencrypted mode; an existing file under `noKeyStore` and `clearText`; the store status's held-elsewhere and damaged modes, and Clear refused while another process holds the lock; sections and blocks (Names inline in `unit_names` or in `parts`, Listing, Children's two ranges with block-local strings and BigQuery column types, range 1 in `unit_child_names`, Definitions as one zstd frame per block with per-block ownership, oversized and raw texts, empty sections), with the bench of a Definitions part load against stored `PackedText` frames; generations from the counter, two-step writes, the in-memory epoch fencing every block batch and swap, deferred deletes of old generations and the orphan pass at open; the sequence, the `INSERT … ON CONFLICT` swap for reads and update-only swaps for `Apply` and hydrate; tombstones by cause, keeping `applied`: DDL marks (cause 1), with copies told of them, and cause 2 for a block failing authentication; pre-configure reads and marks, and reads made while a restarted backend waits for the lock; startup's size query, `names_bytes` clamped and checked against the header, then one query, or two steps when the scope's names exceed the cap's remaining room; Clear, key reset, mode change and saving off deleting the file, with the numbered fallback when a delete fails; damage at open or mid-session, which keeps hot parts and rebuilds nothing, with the once-per-life replacement and the store given up after a second damaged file, and a block failing authentication; deleting development builds' files; writing T-0's layout. Until T-1c, a save past the disk limit is refused and its unit stays whole in memory. Benches: 5,000 small datasets' startup, and the child-name scan inside a populated store (1–2 GiB of other sections in `parts`), on Windows with Defender, at page sizes of 4, 8, 16 and 32 KiB against block throughput and `unit_use` write volume, the 300k database in memory for D4, saves per second; K18 | T-0, T-1a | Proposed |
| T-1c | The disk as a cache (D3): use batched into `unit_use`; held units known in memory; the sweep in SQL with its order, its tombstones and deferred deletes; the disk limit over stored, in-flight and pending-delete bytes, and over the pages in use, with `incremental_vacuum` in small steps; refused saves and push-outs as cause-2 tombstones, under the swap's own predicate, never removing a newer generation; the 30-day removal by the later of use and save, skipping held units, whose ids the sweep joins from a temp table rather than parameters; held units' cause-2 tombstones exempt from the 24-hour expiry; the too-large flag, and the `names_bytes` refusal with its own flag; until T-3a-2 brings tiers, a pushed-out or refused unit stays whole in memory as with saving off, and refused units become evictable once eviction turns on (whichever of T-3b and T-3c lands second), with the names cap recorded but not enforced until then; the Memory panel's stored bytes, pages in use and file size. Benches: the sweep and vacuum on a 2 GiB store with random unit ids, and the file's size against the limit after a day of churn | T-1b | Proposed |
| T-2 | Building inside the limit: one read-alone unit across the service, with its encoding scratch reserved; the 512 MiB minimum in `objectSearchLimits` and `ObjectIndexLimits`, with the settings parser clamping a stored value below it to 512 MiB before validation (today an out-of-range value is dropped to the default). The clamp applies only to integers in [64, 511], the old valid range below it, so 0, negatives, fractions and other bad values still go through today's invalid-value path and its salvage tests stay as they are. Tests for both, and the settings catalogue regenerated; `explorer.index.setMemoryLimit` from main at start and on change; the shares table and names-cap formula; reader shares and outgrowing; read alone with its own bound, less other connections' builds and queued writes, its write-queue reservation, and its slot held until its write commits; builds waiting only between units; due marks only once room has grown; the write-queue bound; scratch held back like the reserve; `pendingPass2` bounded to 100 datasets with its names in the write-queue cap, and batched pass-1 flushes (D14); the selective re-read's listing merge in place of `SqlListing.From`'s dictionary and `SqlReloadPlan.Current`, its Listing loaded and `Worth` checked before cold parts, and `Seed`'s children as flat arrays; K22 | T-1b, G-1, G-2 | Proposed |
| T-3a-1 | Accounting and admission, before any tier is evicted: `StringPool`'s `NamesRefs` and the names-cap total; per-tier structural charges; the ledger with its own lock and Interlocked recency stamps; the one admission queue (interactive first, only the head takes what is freed, every release waking it, background never starved), with `StringPool`'s release into the head's reservation, and its lock below `StringPool.gate`; `TableLookup.BytesFor` in the requests' up-front reservations and a non-blocking take for diagnostics; resource definitions reserved before any gate; the names cap's overage recorded in `Put` (enforcing it needs tiers, so T-3a-2 does) | T-2, G-1 | Proposed |
| T-3a-2 | The cache core: immutable, leased sibling tiers; split lookups; stubs with the kind mask, in `BigQueryLookup` and its jump, wave and has-object paths; eviction in strict least-recently-used order with recency across connections, leased tiers skipped, through T-3a-1's queue; leases released outside the store's gate; eviction behind an internal flag, off by default and on in this lane's tests, until T-3b and T-3c land; the names cap enforced after the gates are released; DDL-tombstone notices delivered off the gates; lowering the limit evicts; every unit whose disk copy is gone keeping what it holds, all evictable, a fully hot one announced once to a file made by a Clear, a key reset, a mode change or the first damaged-file replacement; the deleted-cold-part rule with its disk-room prediction, 10-minute limit and BigQuery's single-unit read coordinator; the 10-minute re-offer of refused fully hot units, with its recorded `@carried`, page-aware admission that never pushes out a held unit, and row check; part loads by generation; adopting newer generations; the listing outside "fully hot"; hydrated-only datasets evictable; `explorer.index.changed` in the five places, with its coalescing, bound and truncation, and the renderer un-recording evicted hydrated targets; Clear and epochs, with Clear's new confirmation dialog; resource sets kept across rebuilds and floors folded into the cache (K19), since both need eviction; the eviction bench over 5,000 small units, and the structure memory of two connections to one store scope for D17 | T-3a-1, T-1c | Proposed |
| T-3b | Rebuilds with cold parts: merges, `Apply`, `language.hydrate` and the 4 h re-read loading every cold part first; the partial-unit check; whole reads when parts can't all be made hot; pass 1 deciding "unchanged" from Names facts or the stub with `AllWhole`; `Known` only where it carries; `Apply` off the request path, queued per unit with its bound held back up front and dropped details recorded so no digest match passes them, waiting out builds and writes in flight, never merging into a queued write; `Hold` merging the held copy and pending details before it reads; with `detailFetch` taken before each get (per batch of 64 in pass 2, 0 for objects only listed), pending details held in `ObjectSearchService`, saved over its generation, newer-wins merging per object, with re-created objects told by the detail's creation time, dropped once saved, and a slower read's swap failing below `applied`; the details digest; the measurement of rebuilds that fall back to a whole read for room; requests with details loading Children; Ctrl+Shift+R's scoped refreshes with cold parts, SQL Server's and BigQuery's (K14); hydrate merging in memory into a `pendingPass2` dataset; whole-project marks (D13) with their own re-list set; whichever of T-3b and T-3c lands second turns eviction on | T-3a-2, G-1, G-2, G-3 | Proposed |
| T-3c | Editor lookups: the slotless `Lookup` lane, for `language.lookup` and `language.hydrate`; hydrate un-recording `error` and `throttled` targets, and every target of a request that fails whole; `loading` and `wait` in all five places; the async lookup path; the renderer's waiting counter; `batchedJump`, `keepJumpCache`, `classifyLookupTargets` (checking `loading` first), `definition.ts`, BigQuery's preview drawer and `classifyQuerySourceHealth` handling `loading`; waiting hovers and lookups cancellable, ending foreground and pending at the cancel; jumps with details never waiting; SQL Server's preview drawers (`EditorLookup.OneSql`, `SqlLanguageService.resolveSuggestion`, `IntelliSensePopover`) loading Children and not caching `loading`; SQL Server completion, hover and diagnostics: the scope pre-pass naming databases and tiers, leases held while `Complete` and `Hover` run, hover's 8 s wait, completion's 300 ms wait then `incomplete`, one reservation for all cold tiers before any lease; waits outside `document.Serial` and the broker's `binding.Serial`, in a pre-pass the broker calls first, under a per-document token that close and refresh cancel in both, with leases taken only inside `Serial` after the version check; diagnostics leasing hot tiers lazily inside `Analyze`, treating cold tiers as not checkable, reporting `coldDatabases`, `coldCount` and the attach sequence, bounded in zod and C#, with `language.diagnostics`' own request type carrying `active`; the renderer clearing the connection's BigQuery and SQL Server `LookupCache`s and jump cache on `attached`, with `keepJumpCache` checking `cacheEpoch` at both call sites, loading only for the active tab, and re-running on `explorer.index.changed` only for a database they reported cold; `LookupDatabase` taking the collation flags from the stub, for all six `DottedI` readers; cross-database fuzzy jump over hot Names only; and `language.complete` and `language.hover` on the `Lookup` lane; hydrate waiting for cold loads within its budget | T-3a-2 | Proposed |
| T-4 | Reload by tier, BigQuery and SQL Server: every saved unit's names at connect under the cap, the rest when used (through T-3c), pass 2 sharing the allowance, and SQL Server's re-read of left-out definitions under the admission rule instead of `budget.Free >= NamesReserveBytes + loaded.Bytes` (`ObjectSearchService.SqlReload.cs:72`, `Freshness.cs:366`, `ObjectSearchService.cs:976`) | T-3b, T-3c | Proposed |
| T-5 | Cold search: `explorer.search.more`, `explorer.search.close` and `surface` in all five places, `BothMethods` and `cancellableRequests`; live searches only for Search Objects tabs, capped, and closed by their tab through `explorer.search.close`; `explorer.search.more`'s 15 s deadline and the idle timer running only between calls; leases dropped after the hot phase; at most 2 scans; stub skips; short keyset slices pinned to the hot phase's generations; no hit twice, by the hot phase's whole rule; hits in stub-only units resolving their names from the unit's Names blocks in scratch, and column hits keeping their type from Children range 1; whole-block reads decrypted in place; the UTF-8 pre-filter on dot-free runs, with Children range 1 answering "maybe" for its parents' names, the whole run checked in pure-ASCII blocks and the case-partner split only elsewhere, `boundedInput` in scratch, and raw blocks bypassing it; the On disk group, its cap and All servers subgroups with scroll anchoring; hits that never move; patches; Ctrl+Q and the explorer box with their note and a full-query `open()` (D15); the 2 GiB and 5,000-unit benches; the results mock | T-3a-2 | Proposed |
| T-6 | The disk as a use-driven cache in the product: the index line's left-out, disk-limit, store-held-elsewhere and store-damaged states; the Memory panel (`SqlService.ReportIndexMemory` reporting when memory shrinks, and `IndexMemoryReport` naming stubs, hot listings, leased evicted tiers, scratch and pending writes); Options wording; docs, CHANGELOG, guide impact, screenshots | T-3c, T-4, T-5 | Proposed |
| T-7 | Per-block trigram filters for the cold scan, only if T-5's bench says it is too slow: sealed in the `filters` table, bypassed for short, fuzzy and literal-free searches | T-5 | Proposed |

## Decisions for the owner

| # | Question | Recommendation |
| --- | --- | --- |
| D1 | Object names (not columns) always in memory with BigQuery's lean facts, capped at `min(limit / 2, what the other shares leave)` across all connections by recency, units past the cap searched on disk, SQL Server's listing as its own cold tier, and only table descriptions moved to Children? | Yes. Instant object search is the feature, `StringPool`'s `NamesRefs` makes the cap count names' texts exactly, and keeping the listing (up to 32 MiB a database) and descriptions out keeps 300k–500k objects inside the cap at the default limit. BigQuery's facts become a dense array in T-0, about 64 bytes an object instead of well over 100 with no GC references. T-0 measures bytes per object on the 300k database and on fake BigQuery projects before the cap is fixed. When a scope's names exceed the cap, startup orders its units before reading any names, so the cap's order holds without opening names only to evict them |
| D2 | Cold names, children and definitions searched on disk, with hits streaming in under their own deadline (30 s by default, with Stop)? | Yes. Keeping all definitions in memory would leave little to tier, and the byte pre-filter keeps a 2 GiB scan inside the deadline without T-7's filters |
| D3 | The disk limit stays hard, counted over stored, in-flight and pending-delete bytes and over the database's pages in use (B-tree slack and fragmentation included, the `-wal` file outside it and bounded at 32 MiB), with use kept in its own small table and removals left as tombstones with a cause, and the disk working as a cache driven by use: after units no connected source holds that are unused for 30 days, and other units no connected source holds, a save may push out a held unit unused for 10 minutes. A just-saved unit counts as used (a re-offer keeps its old `used_at`), so when everything was used in the last 10 minutes a save is refused and the index line suggests a larger limit. Pushed-out parts are read again only when used, and a refused unit keeps what it holds, all evictable? | Yes. Counting pages as well as payload keeps a 2 GiB limit near 2 GiB on disk, where payload alone can let random-key fragmentation and pending deletes take the file well past it. The disk never wedges, and churn follows use with no loop. A refused or pushed-out unit keeps what it holds, all evictable, and leaves a tombstone, so IntelliSense stays whole while memory allows, and a full disk never pins memory or lets an older read back in. Keep 2 GiB until T-0 gives bytes per object, then revisit in T-6 |
| D4 | A build allowance of `min(limit / 4, 256 MiB)`, one read-alone unit at a time across the service, lookup arrays sized up front in the requests' own reservations (a non-blocking take otherwise), shared by readers that lend unused share, an interactive reserve of `min(32 MiB, limit / 8)`, scratch of `min(16 MiB, limit / 16)`, a unit that outgrows the allowance read alone with up to `min(limit / 2, limit` less the reserve, scratch, the pending-details hold-back, stubs, forced, unevictable memory, other connections' builds and queued writes`)`, its write reserved and its slot held until its write ends, and no streaming builder? | Yes, if T-1b's measurement of the 300k database fits; otherwise revisit before T-2. Lending share stops BigQuery's 32 readers aborting each other. Reservations that must evict wait in one queue, interactive first, and the scan scratch is held back like the reserve |
| D5 | Hits found on disk shown as an **On disk** group below the hot hits (a subgroup per server under All servers), with an exact name match moved to the top only before the user has interacted? | Yes. Hits already shown never move, and selection follows `serverHitKey` |
| D6 | Clear (and a new key, a mode change, or saving off) starts over: the backend sends `explorer.index.changed` (`invalidated`) before deleting anything, units that had cold parts, or were past the names cap, are dropped while fully hot ones stay searchable and are announced to the new file where one is made (not for saving off), and the renderer rebuilds each connected source as on a first connect, costing a first build's BigQuery calls, with the dialog saying so? | Yes. Clear is rare and deliberate. A key store that answers only on some launches, for a user who opted into clear text, flips the mode and rebuilds each time. The event is needed because only the renderer knows which projects to read |
| D7 | The store's schema version 1 is the only saved format 0.10.0 ships, frozen at release rather than at T-1b: T-1b aims to hold everything the later lanes read (tiers, both Children ranges with block-local strings, per-block ownership, oversized and raw texts, generations, the sequence, tombstones, the kind mask, the details digest, the `filters` table), and a later pre-release lane may still bump it? | Yes. T-1b's review checks the schema against T-1c's, T-3a-2's, T-3b's and T-5's sections, but a column T-3b or T-5 finds it needs costs nothing before release, since development builds delete an incompatible store |
| D8 | Ctrl+Shift+R on SQL Server also checks the tab's database in the index, and BigQuery keeps `main`'s scoped refresh unchanged? | **Settled on `main`.** `RefreshLanguageIndexAsync` already does this for SQL Server (K14); T-3b only checks it with cold parts |
| D9 | SQL Server 2016: test it on your machine, or accept it as untested beside containers for 2017–2022? | Containers for 2017–2022 now, and 2016 once on your machine before release |
| D10 | **Index memory limit** keeps its name and 512 MiB default, with its minimum raised from 64 MiB to that default? | **Decided by the owner.** A saved value below 512 MiB is clamped to 512 MiB when read, not dropped to the default, and the description says the rest of the index stays on disk. At the minimum a build leaves hot lower tiers about 80 MiB beside a full names cap |
| D11 | K8's server-scope permissions only where the session has a server scope: not on Azure SQL Database and not for contained users, with Azure SQL Database checked live once against one you provide? | Yes. Until then, Azure SQL Database and contained users are documented as checked at database scope only |
| D12 | Every lane ships in 0.10.0, and the release waits for the last one? | Yes, as you asked, with G-1, G-2 and G-3 landed first, since T-2, T-3a-1 and T-3b build on their fixes. T-7 may turn out empty. G-4 and G-5 change no format or behaviour, so they are the only lanes that could slip to a patch release without harm, if you ever choose to. T-0 takes the layout out of T-1b, and T-3c covers SQL Server completion, hover and diagnostics. G-1, G-2 and G-3 change no saved format and fix freshness and correctness on their own, so they could also ship early in a 0.9 patch release; the target stays 0.10.0 unless you choose that |
| D13 | A BigQuery whole-project DDL mark stops deleting the project's saved datasets and reading every dataset whole, and re-lists each dataset instead, leaving what a listing can't see (`ALTER VIEW`, in-place `ALTER TABLE`, older date shards) to the background re-read's pace? | Yes. Today one unresolved script costs a whole project's details calls, hundreds of thousands on your project. It stays in T-3b, since it relies on the shared sequence and re-list marks |
| D14 | SQLite with `synchronous=NORMAL` in WAL (no device flush on every commit), the counter reserved in ranges, and BigQuery's pass 1 kept out of the write queue only for pass 2's next window, with older pass-1 datasets flushed in batches? | Yes. The store is a cache that can be rebuilt: WAL with `NORMAL` never corrupts, and a power loss loses at most the last commits, which are read again once. T-2 records saves per second and how many datasets were written twice |
| D15 | Only Search Objects tabs scan the disk. Ctrl+Q searches names in memory, and Object Explorer's box everything in memory under its filters, both with a note and a link carrying the full query whenever something relevant is on disk? | Yes. Those surfaces must stay instant, and the note says why a definition or column hit is only found in Search Objects |
| D16 | The saved index as one SQLite database (WAL, sealed blocks, keyed row ids) instead of one file per unit? | **Decided by the owner.** It replaces the file protocol with transactions, and a connect's three opens per file with one query |
| D17 | Immutable tiers shared across connections of the same store scope, unit and generation, as `ResourceCatalog` shares resource sets, instead of one copy per connection? | Not in 0.10.0's lanes unless T-3a-2's bench says otherwise. Texts are already shared once through `StringPool`, so sharing would save only structures, while it would make eviction, recency and leases cross-connection in the first cache PR. In the one renderer it matters only for two connections to one server and principal, so T-3a-2 measures that and adds sharing if structures are a large share |
| D18 | One backend writes the store at a time, under an exclusive OS lock on `SearchIndex/store.lock`, instead of a protocol for several Varia processes writing at once? | **Decided by the owner.** Main already allows one instance per profile (`requestSingleInstanceLock`), so in practice only a backend restart's overlap meets the lock, and the old backend lets go first. The store then shares nothing between processes, Clear and a key or mode change are a delete and a new file, and there is no settings or key state to reconcile between processes. Removing the single-instance lock later would need a protocol between writers |
