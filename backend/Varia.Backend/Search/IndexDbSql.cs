using System.Reflection;
using System.Text.RegularExpressions;

namespace Varia.Backend.Search;

/// <summary>
/// Every statement the saved index's SQLite store runs (docs/object-search.md, Saved index), as constant text with values only
/// as named parameters. Nothing else builds SQL for the store: <see cref="Lint"/> checks these texts offline, and
/// <c>IndexDbChecks</c> runs <c>EXPLAIN QUERY PLAN</c> on each query meant to use the partial scope index.
/// </summary>
internal static partial class IndexDbSql
{
    /// <summary>The schema version a store file carries in <c>meta</c> (shipped in 0.10.0; a bump makes every existing store start over once).</summary>
    public const int SchemaVersion = 1;

    // ---- Pragmas ----
    // Set on a new file before WAL and before the first table: page_size cannot change once the file is in WAL, and
    // auto_vacuum set after the first table silently stays off. Both are read back after creation.
    public const string PageSize4K = "PRAGMA page_size = 4096";
    public const string PageSize8K = "PRAGMA page_size = 8192";
    public const string PageSize16K = "PRAGMA page_size = 16384";
    public const string PageSize32K = "PRAGMA page_size = 32768";
    public const string AutoVacuumIncremental = "PRAGMA auto_vacuum = INCREMENTAL";
    public const string ReadPageSize = "PRAGMA page_size";
    public const string ReadAutoVacuum = "PRAGMA auto_vacuum";
    public const string ReadPageCount = "PRAGMA page_count";
    public const string ReadFreelistCount = "PRAGMA freelist_count";
    /// <summary>Returns up to 128 freed pages (2 MiB at 16 KiB pages) per background step, so the writer lock is never held long.</summary>
    public const string IncrementalVacuumStep = "PRAGMA incremental_vacuum(128)";
    public const string JournalWal = "PRAGMA journal_mode = WAL";
    public const string ReadJournalMode = "PRAGMA journal_mode";
    // D14: WAL with NORMAL never corrupts; a power loss loses at most the last commits, which are read again once.
    public const string SynchronousNormal = "PRAGMA synchronous = NORMAL";
    public const string ReadSynchronous = "PRAGMA synchronous";
    public const string BusyTimeout = "PRAGMA busy_timeout = 5000";
    public const string TempStoreMemory = "PRAGMA temp_store = MEMORY";
    public const string ForeignKeysOff = "PRAGMA foreign_keys = OFF";
    public const string JournalSizeLimit = "PRAGMA journal_size_limit = 33554432";
    // No wal_hook in SQLitePCLRaw or Microsoft.Data.Sqlite: the writer queues its own checkpoints, so a commit never runs one.
    public const string NoAutoCheckpoint = "PRAGMA wal_autocheckpoint = 0";
    // SQLite's own memory is pinned outside the index budget: cache_size in negative KiB, and no memory mapping (which would
    // grow the resident set on a 2 GiB scan and keep the file open on Windows past a Clear).
    public const string WriterCacheSize = "PRAGMA cache_size = -2048";
    public const string ReaderCacheSize = "PRAGMA cache_size = -1024";
    public const string ReadCacheSize = "PRAGMA cache_size";
    public const string NoMmap = "PRAGMA mmap_size = 0";
    public const string ReadMmap = "PRAGMA mmap_size";
    public const string QueryOnly = "PRAGMA query_only = 1";

    // ---- Transactions ----
    public const string BeginImmediate = "BEGIN IMMEDIATE";
    public const string BeginRead = "BEGIN DEFERRED";
    public const string Commit = "COMMIT";
    public const string Rollback = "ROLLBACK";

    // ---- Checkpoints ----
    public const string CheckpointPassive = "PRAGMA wal_checkpoint(PASSIVE)";
    // Only once the store is idle (no reader slice in flight): it resets the -wal file to zero bytes.
    public const string CheckpointTruncate = "PRAGMA wal_checkpoint(TRUNCATE)";

    // ---- Integrity ----
    // One table each, not the whole file: unlike quick_check it checks the covering index on units against its rows, in
    // milliseconds on tables this small, and never reads every page of a 2 GiB file. Blocks are guarded by their own tags.
    public const string IntegrityMeta = "PRAGMA integrity_check(meta)";
    public const string IntegrityUnits = "PRAGMA integrity_check(units)";
    public const string IntegrityUnitUse = "PRAGMA integrity_check(unit_use)";

    // ---- The schema ----
    // No foreign keys or cascades: blocks are written before their unit's row exists and deleted in batches after it.
    public const string Schema = """
        CREATE TABLE IF NOT EXISTS meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            schema_version INTEGER NOT NULL,
            store_id BLOB NOT NULL,
            mode INTEGER NOT NULL,
            key_check BLOB NOT NULL,
            counter INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS units (
            id BLOB PRIMARY KEY NOT NULL,
            scope_hmac BLOB NOT NULL,
            generation INTEGER,
            salt BLOB,
            header BLOB,
            stored_bytes INTEGER NOT NULL DEFAULT 0,
            last_bytes INTEGER NOT NULL DEFAULT 0,
            names_bytes INTEGER NOT NULL DEFAULT 0,
            saved_at INTEGER NOT NULL,
            too_large INTEGER NOT NULL DEFAULT 0,
            names_too_large INTEGER NOT NULL DEFAULT 0,
            listing_seq INTEGER NOT NULL DEFAULT 0,
            applied INTEGER NOT NULL DEFAULT 0,
            last_mark INTEGER NOT NULL DEFAULT 0,
            dropped_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS units_scope ON units (scope_hmac, names_bytes, generation) WHERE generation IS NOT NULL;
        CREATE TABLE IF NOT EXISTS unit_names (
            unit BLOB NOT NULL,
            generation INTEGER NOT NULL,
            block BLOB NOT NULL,
            UNIQUE (unit, generation)
        );
        CREATE TABLE IF NOT EXISTS unit_child_names (
            unit BLOB NOT NULL,
            generation INTEGER NOT NULL,
            scope_hmac BLOB NOT NULL,
            block_no INTEGER NOT NULL,
            block BLOB NOT NULL,
            UNIQUE (unit, generation, block_no)
        );
        CREATE INDEX IF NOT EXISTS unit_child_names_scope ON unit_child_names (scope_hmac, unit, generation, block_no);
        CREATE TABLE IF NOT EXISTS unit_use (
            unit BLOB PRIMARY KEY NOT NULL,
            used_at INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS parts (
            unit BLOB NOT NULL,
            generation INTEGER NOT NULL,
            section INTEGER NOT NULL,
            block_no INTEGER NOT NULL,
            block BLOB NOT NULL,
            UNIQUE (unit, generation, section, block_no)
        );
        CREATE TABLE IF NOT EXISTS filters (
            unit BLOB NOT NULL,
            generation INTEGER NOT NULL,
            section INTEGER NOT NULL,
            block_no INTEGER NOT NULL,
            filter BLOB NOT NULL,
            UNIQUE (unit, generation, section, block_no)
        );
        """;

    /// <summary>The tables <see cref="Schema"/> makes, in its order; the checks compare it with <c>sqlite_schema</c>.</summary>
    public static readonly string[] Tables = ["meta", "units", "unit_names", "unit_child_names", "unit_use", "parts", "filters"];

    public const string InsertMeta = "INSERT OR IGNORE INTO meta (id, schema_version, store_id, mode, key_check, counter) VALUES (1, @version, @storeId, @mode, @keyCheck, 0)";
    /// <summary>Whether the file has a <c>meta</c> table yet: its version is read before the schema runs on it.</summary>
    public const string MetaColumns = "PRAGMA table_info(meta)";
    public const string ReadSchemaVersion = "SELECT schema_version FROM meta WHERE id = 1";
    /// <summary>The open's read of <c>meta</c>, with the bytes of its two blobs, so one longer than it can be is never loaded (each
    /// is selected only within its bound: see <see cref="SelectUnit"/>).</summary>
    public const string ReadMeta = """
        SELECT schema_version, CASE WHEN octet_length(store_id) <= @mostStoreId THEN store_id END, mode, CASE WHEN octet_length(key_check) <= @mostKeyCheck THEN key_check END,
            counter, octet_length(store_id), octet_length(key_check)
        FROM meta WHERE id = 1
        """;
    /// <summary>A store-less cleanup's question of the highest file (no key store): clear text or not.</summary>
    public const string ReadMode = "SELECT mode FROM meta WHERE id = 1";

    // ---- The counter ----
    /// <summary>The highest number the store holds: its reserved ceiling, whether that is an integer, the highest number in the
    /// units rows' clear columns, and how many rows hold one that is not an integer (<c>@integer</c>: the type's name, a parameter
    /// as every value is). The tables are not STRICT and SQLite sorts text and blobs above every integer, so a mistyped value (a
    /// flipped type, a crafted file) would otherwise win the MAX.</summary>
    public const string CounterFloor = """
        SELECT m.counter, typeof(m.counter) = @integer, COALESCE(u.most, 0), COALESCE(u.mistyped, 0)
        FROM meta AS m, (
            SELECT MAX(MAX(COALESCE(generation, 0), listing_seq, applied, last_mark, dropped_at)) AS most,
                SUM(typeof(COALESCE(generation, 0)) <> @integer OR typeof(listing_seq) <> @integer OR typeof(applied) <> @integer
                    OR typeof(last_mark) <> @integer OR typeof(dropped_at) <> @integer) AS mistyped
            FROM units) AS u
        WHERE m.id = 1
        """;
    /// <summary>An absolute ceiling, never an increment, so a reservation retried after a failure never skips twice.</summary>
    public const string ReserveCounter = "UPDATE meta SET counter = MAX(counter, @ceiling) WHERE id = 1";

    // ---- Startup ----
    /// <summary>
    /// Startup's size: the scope's names in clear, each row clamped between 0 and <c>@bound</c>, from the partial covering index
    /// alone. SQLite matches a partial index only against the query's own literal terms, so <c>generation IS NOT NULL</c> is
    /// repeated here as text, never as a parameter; and it covers only columns the index holds, so the index holds
    /// <c>generation</c> too (8 bytes a row), which that term reads.
    /// </summary>
    /// <remarks>Startup reads only rows whose <c>names_bytes</c> and <c>generation</c> are integers (<c>@integer</c> is the text
    /// <c>integer</c>, since the tables are not STRICT): another storage class sorts apart from them in the index and reads as a
    /// wrong number, so such a row is damage that neither counts in the size nor moves a batch's keyset.</remarks>
    public const string ScopeNamesBytes = """
        SELECT COALESCE(SUM(MAX(0, MIN(names_bytes, @bound))), 0) FROM units
        WHERE scope_hmac = @scope AND generation IS NOT NULL AND typeof(names_bytes) = @integer AND typeof(generation) = @integer
        """;

    /// <summary>
    /// Startup's batches when the scope's names fit (keyset-paged by the scope index's own order, 256 rows at a time): each live
    /// row, its use, and its Names block when that is one block (<c>LEFT JOIN</c>: a unit whose Names need several blocks has
    /// them in <c>parts</c> and no <c>unit_names</c> row). Repeats the partial index's condition as text. A save that commits
    /// between two batches moves its row in this order, so a listing reads again the rows of generations at or above
    /// <c>@since</c> (<see cref="IndexStore.List(IndexStoreScope, out int, CancellationToken)"/>). Every blob comes with its <c>octet_length()</c>.
    /// </summary>
    public const string ScopeBatch = """
        SELECT u.rowid, CASE WHEN octet_length(u.id) <= @mostId THEN u.id END, u.generation, CASE WHEN octet_length(u.salt) <= @mostSalt THEN u.salt END,
            CASE WHEN octet_length(u.header) <= @mostHeader THEN u.header END, u.stored_bytes, u.names_bytes, u.listing_seq, u.applied, u.last_mark, u.dropped_at, s.used_at,
            CASE WHEN octet_length(n.block) <= @mostNames THEN n.block END, octet_length(u.header), octet_length(n.block), octet_length(u.id), octet_length(u.salt)
        FROM units AS u INDEXED BY units_scope
        LEFT JOIN unit_names AS n ON n.unit = u.id AND n.generation = u.generation
        LEFT JOIN unit_use AS s ON s.unit = u.id
        WHERE u.scope_hmac = @scope AND u.generation IS NOT NULL AND (u.names_bytes, u.generation, u.rowid) > (@namesBytes, @generation, @rowid)
            AND typeof(u.names_bytes) = @integer AND typeof(u.generation) = @integer AND u.generation >= @since
        ORDER BY u.names_bytes, u.generation, u.rowid LIMIT 256
        """;
    /// <summary>Startup's first step when they don't: the rows and their sealed headers alone, in the same batches.</summary>
    public const string ScopeHeaders = """
        SELECT u.rowid, CASE WHEN octet_length(u.id) <= @mostId THEN u.id END, u.generation, CASE WHEN octet_length(u.salt) <= @mostSalt THEN u.salt END,
            CASE WHEN octet_length(u.header) <= @mostHeader THEN u.header END, u.stored_bytes, u.names_bytes, u.listing_seq, u.applied, u.last_mark, u.dropped_at, s.used_at,
            octet_length(u.header), octet_length(u.id), octet_length(u.salt)
        FROM units AS u INDEXED BY units_scope
        LEFT JOIN unit_use AS s ON s.unit = u.id
        WHERE u.scope_hmac = @scope AND u.generation IS NOT NULL AND (u.names_bytes, u.generation, u.rowid) > (@namesBytes, @generation, @rowid)
            AND typeof(u.names_bytes) = @integer AND typeof(u.generation) = @integer AND u.generation >= @since
        ORDER BY u.names_bytes, u.generation, u.rowid LIMIT 256
        """;

    /// <summary>The text <c>typeof()</c> answers for an integer, bound as <c>@integer</c> (the lint allows no string literal). Not a
    /// statement, so not a <c>const</c> (<see cref="All"/> lists the constants).</summary>
    public static readonly string IntegerType = "integer";

    /// <summary>The queries meant to use the partial index <c>units_scope</c>; each must repeat its condition and show it in its plan.</summary>
    public static readonly string[] PartialIndexQueries = [ScopeNamesBytes, ScopeBatch, ScopeHeaders];

    // ---- One unit ----
    /// <summary>A slot's seed (and a lookup by id): the row's clear columns and its sealed header. SQLite computes every result
    /// column as it steps a row, reading a value that runs onto overflow pages whole, unless the column is only measured
    /// (<c>octet_length()</c> reads no content): so each blob a read loads is selected only within its bound (<c>CASE WHEN
    /// octet_length(...) &lt;= @most... THEN ... END</c>, whose value is read only when the test passes), beside its bytes, and one
    /// longer than a legitimate seal is never read, by SQLite or by the store.</summary>
    public const string SelectUnit = """
        SELECT u.generation, CASE WHEN octet_length(u.salt) <= @mostSalt THEN u.salt END, CASE WHEN octet_length(u.header) <= @mostHeader THEN u.header END, u.stored_bytes, u.last_bytes, u.names_bytes, u.too_large, u.names_too_large, u.listing_seq, u.applied, u.last_mark, u.dropped_at, s.used_at,
            octet_length(u.header), octet_length(u.salt)
        FROM units AS u LEFT JOIN unit_use AS s ON s.unit = u.id WHERE u.id = @id
        """;
    /// <summary>Lean probe for <see cref="IndexStore.PredictsDiskRoom"/>: reads only <c>generation</c>, <c>stored_bytes</c> and
    /// <c>used_at</c> by primary key without touching <c>salt</c> or <c>header</c> blobs.</summary>
    public const string SelectUnitUse = """
        SELECT u.generation, u.stored_bytes, s.used_at
        FROM units AS u LEFT JOIN unit_use AS s ON s.unit = u.id WHERE u.id = @id
        """;
    /// <summary>A Names section of one block. Every blob a read loads is selected with its bytes (<c>octet_length()</c>, which reads no content and, unlike <c>length()</c>, counts a text value past a NUL),
    /// and only within its bound, so one longer than a legitimate seal is refused before it is loaded.</summary>
    public const string SelectNamesBlock = "SELECT CASE WHEN octet_length(block) <= @most THEN block END, octet_length(block) FROM unit_names WHERE unit = @unit AND generation = @generation";
    /// <summary>Streaming metadata read for <see cref="ColdSearchSession"/>: selects rowid, byte length and type without materialising the blob into SQLite VDBE memory or a managed <c>byte[]</c>.</summary>
    public const string SelectNamesBlockStream = "SELECT rowid, octet_length(block), typeof(block) FROM unit_names WHERE unit = @unit AND generation = @generation";
    /// <summary>A section's blocks in <c>parts</c> from a block number on, a run at a time.</summary>
    public const string SelectParts = "SELECT block_no, CASE WHEN octet_length(block) <= @most THEN block END, octet_length(block) FROM parts WHERE unit = @unit AND generation = @generation AND section = @section AND block_no >= @from ORDER BY block_no LIMIT @count";
    /// <summary>Streaming metadata read for <see cref="ColdSearchSession"/> over <c>parts</c>.</summary>
    public const string SelectPartsStream = "SELECT block_no, rowid, octet_length(block), typeof(block) FROM parts WHERE unit = @unit AND generation = @generation AND section = @section AND block_no >= @from ORDER BY block_no LIMIT @count";
    /// <summary>Children range 1's blocks from a block number on.</summary>
    public const string SelectChildNames = "SELECT block_no, CASE WHEN octet_length(block) <= @most THEN block END, octet_length(block) FROM unit_child_names WHERE unit = @unit AND generation = @generation AND block_no >= @from ORDER BY block_no LIMIT @count";
    /// <summary>Streaming metadata read for <see cref="ColdSearchSession"/> over <c>unit_child_names</c>.</summary>
    public const string SelectChildNamesStream = "SELECT block_no, rowid, octet_length(block), typeof(block) FROM unit_child_names WHERE unit = @unit AND generation = @generation AND block_no >= @from ORDER BY block_no LIMIT @count";
    /// <summary>Children range 1's blocks across a whole scope in <c>unit_child_names_scope</c> order, keyset-paged by (unit, generation, block_no), streaming the blob by rowid.</summary>
    public const string SelectScopeChildNames = """
        SELECT CASE WHEN octet_length(unit) <= @mostId THEN unit END, generation, block_no, rowid, octet_length(block), octet_length(unit), typeof(block)
        FROM unit_child_names INDEXED BY unit_child_names_scope
        WHERE scope_hmac = @scope AND (unit, generation, block_no) > (@unit, @generation, @blockNo)
        ORDER BY unit, generation, block_no LIMIT @count
        """;

    // ---- Writing a generation ----
    public const string InsertNamesBlock = "INSERT INTO unit_names (unit, generation, block) VALUES (@unit, @generation, @block)";
    public const string InsertChildNames = "INSERT INTO unit_child_names (unit, generation, scope_hmac, block_no, block) VALUES (@unit, @generation, @scope, @number, @block)";
    public const string InsertPart = "INSERT INTO parts (unit, generation, section, block_no, block) VALUES (@unit, @generation, @section, @number, @block)";
    /// <summary>
    /// The swap: one statement makes a generation current. The update branch runs only while the row still holds the generation the
    /// coordinator expected (<c>IS</c>, so an expected hint row matches NULL); an absent row is covered by the epoch check before it.
    /// </summary>
    public const string Swap = """
        INSERT INTO units (id, scope_hmac, generation, salt, header, stored_bytes, last_bytes, names_bytes, saved_at, too_large, names_too_large, listing_seq, applied, last_mark, dropped_at)
        VALUES (@id, @scope, @generation, @salt, @header, @stored, @stored, @namesBytes, @now, 0, 0, @listing, @applied, @mark, @droppedAt)
        ON CONFLICT (id) DO UPDATE SET scope_hmac = excluded.scope_hmac, generation = excluded.generation, salt = excluded.salt, header = excluded.header,
            stored_bytes = excluded.stored_bytes, last_bytes = excluded.last_bytes, names_bytes = excluded.names_bytes, saved_at = excluded.saved_at, too_large = 0,
            names_too_large = 0, listing_seq = MAX(units.listing_seq, excluded.listing_seq), applied = MAX(units.applied, excluded.applied),
            last_mark = MAX(units.last_mark, excluded.last_mark), dropped_at = excluded.dropped_at
        WHERE units.generation IS @expected
        """;
    /// <summary>A save begun before the store was configured: made current only where the unit has no row at all.</summary>
    public const string InsertFirst = """
        INSERT INTO units (id, scope_hmac, generation, salt, header, stored_bytes, last_bytes, names_bytes, saved_at, too_large, names_too_large, listing_seq, applied, last_mark, dropped_at)
        VALUES (@id, @scope, @generation, @salt, @header, @stored, @stored, @namesBytes, @now, 0, 0, @listing, @applied, @mark, @droppedAt)
        ON CONFLICT (id) DO NOTHING
        """;
    /// <summary>A unit's use (a save's, or a batch's): a unit just written counts as used. Only a unit that has a row gets one, so a
    /// use recorded for a unit never saved, or one whose row went before the batch was written, leaves no <c>unit_use</c> row that
    /// no removal would ever reach (every sweep is driven by <c>units</c>).</summary>
    public const string Used = """
        INSERT INTO unit_use (unit, used_at) SELECT @unit, @at WHERE EXISTS (SELECT id FROM units WHERE id = @unit)
        ON CONFLICT (unit) DO UPDATE SET used_at = MAX(unit_use.used_at, excluded.used_at)
        """;

    // ---- Hint rows: no generation and no blocks ----
    /// <summary>A BigQuery DDL mark: the unit's number survives its slot, whether or not it had a row; the row's flags stay.</summary>
    public const string Mark = """
        INSERT INTO units (id, scope_hmac, generation, salt, header, stored_bytes, last_bytes, names_bytes, saved_at, listing_seq, applied, last_mark, dropped_at)
        VALUES (@id, @scope, NULL, NULL, NULL, 0, 0, 0, @now, @listing, @applied, @mark, @droppedAt)
        ON CONFLICT (id) DO UPDATE SET generation = NULL, salt = NULL, header = NULL, stored_bytes = 0, last_bytes = MAX(units.last_bytes, units.stored_bytes), names_bytes = 0,
            saved_at = excluded.saved_at, listing_seq = MAX(units.listing_seq, excluded.listing_seq), applied = MAX(units.applied, excluded.applied),
            last_mark = MAX(units.last_mark, excluded.last_mark), dropped_at = MAX(units.dropped_at, excluded.dropped_at)
        WHERE units.generation IS @replaced
        """;
    /// <summary>A save the disk refused, or a block that failed authentication: the row keeps what was attempted and its flags.</summary>
    public const string Hint = """
        INSERT INTO units (id, scope_hmac, generation, salt, header, stored_bytes, last_bytes, names_bytes, saved_at, too_large, names_too_large, listing_seq, applied, last_mark, dropped_at)
        VALUES (@id, @scope, NULL, NULL, NULL, 0, @lastBytes, 0, @now, @tooLarge, @namesTooLarge, @listing, @applied, @mark, @droppedAt)
        ON CONFLICT (id) DO UPDATE SET generation = NULL, salt = NULL, header = NULL, stored_bytes = 0, last_bytes = excluded.last_bytes, names_bytes = 0, saved_at = excluded.saved_at,
            too_large = MAX(units.too_large, excluded.too_large), names_too_large = MAX(units.names_too_large, excluded.names_too_large),
            listing_seq = MAX(units.listing_seq, excluded.listing_seq), applied = MAX(units.applied, excluded.applied), last_mark = MAX(units.last_mark, excluded.last_mark),
            dropped_at = MAX(units.dropped_at, excluded.dropped_at)
        WHERE units.generation IS @replaced
        """;
    /// <summary>A refused save begun before the store was configured (number 0): leaves a hint only where the unit has no row.</summary>
    public const string HintFirst = """
        INSERT INTO units (id, scope_hmac, generation, salt, header, stored_bytes, last_bytes, names_bytes, saved_at, too_large, names_too_large, listing_seq, applied, last_mark, dropped_at)
        VALUES (@id, @scope, NULL, NULL, NULL, 0, @lastBytes, 0, @now, @tooLarge, @namesTooLarge, @listing, @applied, @mark, @droppedAt)
        ON CONFLICT (id) DO NOTHING
        """;
    /// <summary>A slot's <c>droppedAt</c> as it rises or clears (its own small writer item).</summary>
    public const string DroppedAt = "UPDATE units SET dropped_at = @droppedAt WHERE id = @id";

    // ---- The sweep (D3) ----
    /// <summary>Held units the sweep joins against (never SQL parameters, which thousands of datasets would push past SQLite's variable limit).</summary>
    public const string CreateHeldTemp = "CREATE TEMP TABLE IF NOT EXISTS sweep_held (unit BLOB PRIMARY KEY NOT NULL) WITHOUT ROWID";
    public const string ClearHeldTemp = "DELETE FROM temp.sweep_held";
    public const string InsertHeldTemp = "INSERT OR IGNORE INTO temp.sweep_held (unit) VALUES (@unit)";
    /// <summary>Sweep pass 1: units no connected source holds that are unused for 30 days (live rows and hint rows alike), by the
    /// later of <c>used_at</c> and <c>saved_at</c>. Removed outright with their <c>unit_use</c> rows.</summary>
    public const string SweepExpired = """
        SELECT u.id, u.generation, u.stored_bytes, u.listing_seq, u.applied, u.last_mark, u.dropped_at
        FROM units AS u
        LEFT JOIN unit_use AS s ON s.unit = u.id
        LEFT JOIN temp.sweep_held AS h ON h.unit = u.id
        WHERE h.unit IS NULL
            AND MAX(COALESCE(s.used_at, 0), u.saved_at) <= @cutoff
            AND typeof(u.saved_at) = @integer
            AND (s.used_at IS NULL OR typeof(s.used_at) = @integer)
            AND octet_length(u.id) <= @mostId
        ORDER BY MAX(COALESCE(s.used_at, 0), u.saved_at), u.id
        """;
    /// <summary>Sweep pass 2: live units no connected source holds, least recently used first (pushed out to hint rows).</summary>
    public const string SweepUnheld = """
        SELECT u.id, u.generation, u.stored_bytes, u.last_bytes, u.listing_seq, u.applied, u.last_mark, u.dropped_at
        FROM units AS u
        LEFT JOIN unit_use AS s ON s.unit = u.id
        LEFT JOIN temp.sweep_held AS h ON h.unit = u.id
        WHERE u.generation IS NOT NULL
            AND h.unit IS NULL
            AND typeof(u.generation) = @integer
            AND (s.used_at IS NULL OR typeof(s.used_at) = @integer)
            AND octet_length(u.id) <= @mostId
        ORDER BY COALESCE(s.used_at, 0), u.id
        """;
    /// <summary>Sweep pass 3: held live units unused for 10 minutes, least recently used first (pushed out to hint rows).</summary>
    public const string SweepHeld = """
        SELECT u.id, u.generation, u.stored_bytes, u.last_bytes, u.listing_seq, u.applied, u.last_mark, u.dropped_at
        FROM units AS u
        LEFT JOIN unit_use AS s ON s.unit = u.id
        INNER JOIN temp.sweep_held AS h ON h.unit = u.id
        WHERE u.generation IS NOT NULL
            AND COALESCE(s.used_at, 0) <= @cutoff
            AND typeof(u.generation) = @integer
            AND (s.used_at IS NULL OR typeof(s.used_at) = @integer)
            AND octet_length(u.id) <= @mostId
        ORDER BY COALESCE(s.used_at, 0), u.id
        """;
    /// <summary>Turns a unit pushed out for space into a hint row, keeping <c>last_bytes</c>, flags and numbers, and stamping <c>saved_at</c>.</summary>
    public const string PushOutUnit = """
        UPDATE units
        SET generation = NULL, salt = NULL, header = NULL, stored_bytes = 0, last_bytes = MAX(last_bytes, stored_bytes), names_bytes = 0, saved_at = @now
        WHERE id = @id AND generation IS @replaced
        """;
    /// <summary>Removes a unit row conditional on the generation the sweep saw (NULL for a hint row).</summary>
    public const string DeleteUnitIf = "DELETE FROM units WHERE id = @id AND generation IS @replaced";
    /// <summary>Units flagged too_large or names_too_large at open, so the service knows them in memory without querying SQL on every check.</summary>
    public const string SelectFlagged = """
        SELECT CASE WHEN octet_length(id) <= @mostId THEN id END, too_large, names_too_large, octet_length(id)
        FROM units WHERE too_large <> 0 OR names_too_large <> 0
        """;
    /// <summary>Clears the disk-limit flag when the disk limit grows (never names_too_large, whose bound is constant).</summary>
    public const string ClearTooLarge = "UPDATE units SET too_large = 0 WHERE too_large <> 0";
    /// <summary>The open's sweep: <c>unit_use</c> rows whose unit has no row (left by an earlier build, whose use upsert was not
    /// guarded), which no other removal reaches. <c>unit_use</c> is small (a row a unit), and each probe is the units key.</summary>
    public const string DeleteOrphanUses = "DELETE FROM unit_use WHERE NOT EXISTS (SELECT id FROM units WHERE units.id = unit_use.unit)";

    // ---- Removing ----
    /// <summary>A unit gone from its source: its row and use go (no foreign keys, so every row removal removes its use too);
    /// its blocks follow by the deferred path.</summary>
    public const string DeleteUnit = "DELETE FROM units WHERE id = @id";
    public const string DeleteUse = "DELETE FROM unit_use WHERE unit = @id";
    /// <summary>The deferred delete of one generation's blocks, a batch at a time, so a large unit never holds the writer lock long.</summary>
    public const string DeleteParts = "DELETE FROM parts WHERE rowid IN (SELECT rowid FROM parts WHERE unit = @unit AND generation = @generation LIMIT @count)";
    public const string DeleteChildNames = "DELETE FROM unit_child_names WHERE rowid IN (SELECT rowid FROM unit_child_names WHERE unit = @unit AND generation = @generation LIMIT @count)";
    public const string DeleteNamesBlock = "DELETE FROM unit_names WHERE unit = @unit AND generation = @generation";
    public const string DeleteFilters = "DELETE FROM filters WHERE rowid IN (SELECT rowid FROM filters WHERE unit = @unit AND generation = @generation LIMIT @count)";

    // ---- At open ----
    /// <summary>What current generations store, for admission (the disk limit counts it with writes in flight and pending deletes).</summary>
    public const string StoredBytes = "SELECT COALESCE(SUM(MAX(0, MIN(stored_bytes, @most))), 0) FROM units";
    /// <summary>The scope's rows by id (a lookup of one unit's row needs no scope).</summary>
    public const string UnitCount = "SELECT COUNT(*) FROM units WHERE generation IS NOT NULL";
    /// <summary>
    /// The orphan pass: generations below the counter's value at open that are no row's current one, keyset-paged by
    /// (unit, generation), each with the bytes its blocks hold there (they count as pending deletes until they are gone). Only
    /// this backend writes, so such a block is exactly what a crash left. Only integer generations are read (<c>@integer</c>, as
    /// at startup): another storage class (a flipped type, a crafted file) would read as a wrong number, naming a generation it
    /// is not, and would stop the keyset moving. A unit longer than an id (<c>@mostId</c>) names no unit of this store and is
    /// left out: SQLite still reads it for the keyset's compare, the grouping and the row check, but it never reaches the results.
    /// </summary>
    public const string OrphanParts = """
        SELECT p.unit, p.generation, octet_length(p.unit), SUM(octet_length(p.block)) FROM parts AS p
        WHERE (p.unit, p.generation) > (@unit, @generation) AND p.generation < @below AND typeof(p.generation) = @integer AND octet_length(p.unit) <= @mostId
            AND NOT EXISTS (SELECT 1 FROM units AS u WHERE u.id = p.unit AND u.generation = p.generation)
        GROUP BY p.unit, p.generation ORDER BY p.unit, p.generation LIMIT 256
        """;
    public const string OrphanChildNames = """
        SELECT p.unit, p.generation, octet_length(p.unit), SUM(octet_length(p.block)) FROM unit_child_names AS p
        WHERE (p.unit, p.generation) > (@unit, @generation) AND p.generation < @below AND typeof(p.generation) = @integer AND octet_length(p.unit) <= @mostId
            AND NOT EXISTS (SELECT 1 FROM units AS u WHERE u.id = p.unit AND u.generation = p.generation)
        GROUP BY p.unit, p.generation ORDER BY p.unit, p.generation LIMIT 256
        """;
    public const string OrphanNames = """
        SELECT p.unit, p.generation, octet_length(p.unit), SUM(octet_length(p.block)) FROM unit_names AS p
        WHERE (p.unit, p.generation) > (@unit, @generation) AND p.generation < @below AND typeof(p.generation) = @integer AND octet_length(p.unit) <= @mostId
            AND NOT EXISTS (SELECT 1 FROM units AS u WHERE u.id = p.unit AND u.generation = p.generation)
        GROUP BY p.unit, p.generation ORDER BY p.unit, p.generation LIMIT 256
        """;
    public const string OrphanFilters = """
        SELECT p.unit, p.generation, octet_length(p.unit), SUM(octet_length(p.filter)) FROM filters AS p
        WHERE (p.unit, p.generation) > (@unit, @generation) AND p.generation < @below AND typeof(p.generation) = @integer AND octet_length(p.unit) <= @mostId
            AND NOT EXISTS (SELECT 1 FROM units AS u WHERE u.id = p.unit AND u.generation = p.generation)
        GROUP BY p.unit, p.generation ORDER BY p.unit, p.generation LIMIT 256
        """;
    /// <summary>Every row of the store with its header and scope, for a whole-store mark (more deletions were asked for while the
    /// store did not save than it remembers).</summary>
    public const string StoreRows = """
        SELECT u.rowid, CASE WHEN octet_length(u.id) <= @mostId THEN u.id END, u.generation, CASE WHEN octet_length(u.salt) <= @mostSalt THEN u.salt END,
            CASE WHEN octet_length(u.header) <= @mostHeader THEN u.header END, CASE WHEN octet_length(u.scope_hmac) <= @mostId THEN u.scope_hmac END,
            octet_length(u.header), octet_length(u.id), octet_length(u.salt), octet_length(u.scope_hmac)
        FROM units AS u WHERE u.rowid > @rowid ORDER BY u.rowid LIMIT 256
        """;
    /// <summary>A row's current generation (a mark handed to a closing store replaces whatever the row holds).</summary>
    public const string UnitGeneration = "SELECT generation FROM units WHERE id = @id";
    /// <summary>Every row of a scope, hint rows included, with its header (a whole-project mark reads which datasets are the project's).</summary>
    public const string ScopeRows = """
        SELECT u.rowid, CASE WHEN octet_length(u.id) <= @mostId THEN u.id END, u.generation, CASE WHEN octet_length(u.salt) <= @mostSalt THEN u.salt END,
            CASE WHEN octet_length(u.header) <= @mostHeader THEN u.header END, u.listing_seq, u.applied, u.last_mark, u.dropped_at, octet_length(u.header), octet_length(u.id), octet_length(u.salt)
        FROM units AS u WHERE u.scope_hmac = @scope AND u.rowid > @rowid ORDER BY u.rowid LIMIT 256
        """;

    /// <summary>The partial index's condition, which every query in <see cref="PartialIndexQueries"/> repeats literally.</summary>
    public const string PartialCondition = "generation IS NOT NULL";

    /// <summary>Every constant statement above, by name.</summary>
    public static IReadOnlyList<(string Name, string Text)> All() =>
        [.. typeof(IndexDbSql).GetFields(BindingFlags.Public | BindingFlags.Static)
            .Where(field => field.IsLiteral && field.FieldType == typeof(string) && field.Name != nameof(PartialCondition))
            .Select(field => (field.Name, (string)field.GetRawConstantValue()!))];

    private static readonly string[] Refused = ["ATTACH", "DETACH", "load_extension", "writable_schema", "VACUUM INTO", "readfile", "writefile", "fts3_tokenizer"];

    /// <summary>
    /// The offline lint: every statement is constant (a <c>const</c> of this class), takes values only as <c>@name</c>
    /// parameters (no positional <c>?</c>, no <c>$</c> or <c>:</c> names, no string literals), never attaches another file,
    /// loads an extension or edits the schema table, and each partial-index query repeats the index's condition as text.
    /// </summary>
    public static List<string> Lint() => Lint(All(), PartialIndexQueries, Schema);

    /// <summary>The lint over any texts (the checks feed it broken ones, so each rule is shown to catch what it names).</summary>
    internal static List<string> Lint(IReadOnlyList<(string Name, string Text)> all, IEnumerable<string> partialIndexQueries, string schema)
    {
        var problems = new List<string>();
        if (all.Count == 0) problems.Add("found no statements");
        foreach (var (name, text) in all)
        {
            if (text.Length == 0 || text.Trim() != text) problems.Add(name + " is empty or padded");
            if (text.Contains('\'') || text.Contains('"')) problems.Add(name + " has a literal or quoted name");
            if (text.Contains('?')) problems.Add(name + " has a positional parameter");
            if (OtherParameter().IsMatch(text)) problems.Add(name + " names a parameter other than @name");
            if (text.Contains("--", StringComparison.Ordinal) || text.Contains("/*", StringComparison.Ordinal)) problems.Add(name + " has a comment");
            foreach (var word in Refused) if (text.Contains(word, StringComparison.OrdinalIgnoreCase)) problems.Add(name + " contains " + word);
            if (!ReferenceEquals(text, schema) && text != schema && text.Contains(';')) problems.Add(name + " holds more than one statement");
        }
        foreach (var text in partialIndexQueries)
        {
            var name = all.FirstOrDefault(entry => ReferenceEquals(entry.Text, text) || entry.Text == text).Name;
            if (name is null) problems.Add("a partial-index query is not a constant of IndexDbSql");
            else if (!text.Contains(PartialCondition, StringComparison.Ordinal)) problems.Add(name + " does not repeat " + PartialCondition);
            else if (Regex.IsMatch(text, @"generation\s+IS\s+NOT\s+@", RegexOptions.IgnoreCase)) problems.Add(name + " passes the partial condition as a parameter");
        }
        if (!schema.Contains("ON units (scope_hmac, names_bytes, generation) WHERE " + PartialCondition, StringComparison.Ordinal)) problems.Add("the scope index's condition is not " + PartialCondition);
        foreach (var table in Tables) if (!schema.Contains("CREATE TABLE IF NOT EXISTS " + table + " (", StringComparison.Ordinal)) problems.Add("the schema does not make " + table);
        if (schema.Contains("REFERENCES", StringComparison.OrdinalIgnoreCase) || schema.Contains("CASCADE", StringComparison.OrdinalIgnoreCase)) problems.Add("the schema has a foreign key");
        return problems;
    }

    [GeneratedRegex(@"(?<![\w@])[$:][A-Za-z_]")]
    private static partial Regex OtherParameter();
}
