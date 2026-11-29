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
    /// <summary>The schema version a store file carries in <c>meta</c> (frozen when 0.10.0 ships; until then a lane may bump it).</summary>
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
    public const string ReadMeta = "SELECT schema_version, store_id, mode, key_check, counter FROM meta WHERE id = 1";

    // ---- The counter ----
    /// <summary>The highest number the store holds: its reserved ceiling and every number in the units rows' clear columns.</summary>
    public const string CounterFloor = """
        SELECT MAX(
            (SELECT counter FROM meta WHERE id = 1),
            COALESCE((SELECT MAX(MAX(COALESCE(generation, 0), listing_seq, applied, last_mark, dropped_at)) FROM units), 0))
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
    public const string ScopeNamesBytes = "SELECT COALESCE(SUM(MAX(0, MIN(names_bytes, @bound))), 0) FROM units WHERE scope_hmac = @scope AND generation IS NOT NULL";

    /// <summary>The queries meant to use the partial index <c>units_scope</c>; each must repeat its condition and show it in its plan.</summary>
    public static readonly string[] PartialIndexQueries = [ScopeNamesBytes];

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
