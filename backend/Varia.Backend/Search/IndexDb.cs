using System.Diagnostics;
using System.Security.Cryptography;
using Microsoft.Data.Sqlite;

namespace Varia.Backend.Search;

/// <summary>The three reader pools. Background loads never take an interactive reader.</summary>
internal enum IndexDbPool
{
    /// <summary>Cold scans (Search Objects' on-disk phase).</summary>
    Scan,
    /// <summary>Hover, Go To Definition, completion, Properties, Peek, the details pane.</summary>
    Interactive,
    /// <summary>Merges, the <c>Apply</c> job, the 4 h re-read, pass 1 of changed datasets, adopting newer generations.</summary>
    Background
}

/// <summary>A writer-queue item's kind, in priority order: swaps and counter reservations run ahead of block writes, deferred deletes, sweeps and vacuum.</summary>
internal enum IndexDbWork
{
    Counter,
    Swap,
    /// <summary>Hint rows, DDL marks, <c>droppedAt</c> and slot seeds: the only items a closing store still commits.</summary>
    Mark,
    /// <summary>A passive checkpoint, queued by the writer itself once its transactions pass 1,000 pages since the last.</summary>
    Checkpoint,
    Blocks,
    Use,
    Delete,
    Sweep,
    Vacuum
}

internal enum IndexDbFailure
{
    /// <summary>SQLITE_BUSY or SQLITE_LOCKED past the bounded retries.</summary>
    Busy,
    /// <summary>SQLITE_CORRUPT or SQLITE_NOTADB: the file is damaged (T-1b makes a new one).</summary>
    Damaged,
    /// <summary>SQLITE_FULL: the disk refused the write.</summary>
    Full,
    /// <summary>Any other I/O or SQLite error.</summary>
    Io,
    /// <summary>The store is closing or closed.</summary>
    Closed,
    /// <summary>The statement was interrupted (shutdown).</summary>
    Interrupted
}

/// <summary>A store failure, always caught and turned into a value by the store's callers.</summary>
internal sealed class IndexDbException(IndexDbFailure failure, string message, Exception? inner = null) : Exception(message, inner)
{
    public IndexDbFailure Failure { get; } = failure;
}

internal enum IndexDbOpenProblem
{
    None,
    /// <summary>The folder can't hold the store: a new file refused WAL (a network share or a file system without shared memory), or a file could not be made. Not damage: the backend runs store-less until the next configure.</summary>
    Unavailable,
    /// <summary>The file failed init or its integrity check, or its page size or auto-vacuum read back wrong.</summary>
    Damaged,
    /// <summary>The file has another schema version (development builds delete it).</summary>
    Incompatible,
    /// <summary>The file was made under another mode or key (<see cref="IndexDbOptions.Mode"/>, <see cref="IndexDbOptions.KeyCheckFor"/>):
    /// main has a new key, or the mode changed. Nothing was written to it; the store starts over in a new file.</summary>
    Mismatch,
    /// <summary>This backend does not hold the store lock.</summary>
    NotHolder,
    /// <summary>A store file, or the folder, is a link or not a regular file.</summary>
    Refused
}

/// <summary>How a store opens. Mode and key check are the store's protocol (<see cref="IndexStore"/>); the engine stores them in
/// <c>meta</c> when it makes a file and compares them when it opens one.</summary>
internal sealed record IndexDbOptions
{
    /// <summary>How long an idle TRUNCATE that failed or a reader blocked waits before the next try (the checks shorten it for their own file).</summary>
    internal TimeSpan TruncateBackoff { get; init; } = TimeSpan.FromSeconds(30);
    /// <summary>How often lower-numbered files whose delete was refused are tried again while the store is open (the checks shorten it for their own file).</summary>
    internal TimeSpan LeftoversEvery { get; init; } = TimeSpan.FromMinutes(1);
    /// <summary>One of 4, 8, 16 or 32 KiB. Fixed when a file is made; 16 KiB ships (`--index-page-size-bench`: 4 and 8 KiB write and read slower, 32 KiB gains a few percent, and `unit_use` batches write the same at each).</summary>
    public int PageSize { get; init; } = DefaultPageSize;
    public int Mode { get; init; }
    /// <summary>The key check for a store id (an HMAC of it under the store's "key-check" subkey), or null for none: a file whose
    /// mode or key check differs opens as <see cref="IndexDbOpenProblem.Mismatch"/>.</summary>
    public Func<byte[], byte[]>? KeyCheckFor { get; init; }
    /// <summary>The lowest number a new file may take: a replacement's (a Clear, a key reset, a mode change, a damaged file) is
    /// above the file it replaces even when that file's delete has gone through and nothing of it is left to number past.</summary>
    public int MinNumber { get; init; }
    /// <summary>What the open is for: the store itself, or only the cleanup a store-less mode does under the lock.</summary>
    public IndexDbPurpose Purpose { get; init; }
    public const int DefaultPageSize = 16384;
}

/// <summary>What a host's open does once it holds the lock.</summary>
internal enum IndexDbPurpose
{
    /// <summary>Opens the store.</summary>
    Open,
    /// <summary>Saving is off: every store file, its sidecars and the damaged copy are deleted, and nothing is opened.</summary>
    DeleteAll,
    /// <summary>No key store: a clear-text file is deleted with its sidecars and the damaged copy; an encrypted one is left as it is.</summary>
    DeleteClearText,
    /// <summary>The folder can't be used now: nothing is opened or deleted, and the lock is let go (the file opens again once it can).</summary>
    Release
}

/// <summary>What <see cref="IndexDb.Open"/> made of the folder.</summary>
internal sealed record IndexDbOpenResult(IndexDb? Db, IndexDbOpenProblem Problem, int Number, bool Created);

/// <summary>
/// The saved index's SQLite engine (docs/object-search.md, Saved index; decision D16): one database file per store, written by
/// one backend at a time under <see cref="IndexDbLock"/> (D18). It owns a fixed set of connections, never pooled
/// (<c>Pooling=False</c>, so no hidden connection keeps the file open after a close, which would block deleting it on
/// Windows): one writer on its own thread, whose queue runs items in <see cref="IndexDbWork"/> order, and three reader pools of
/// two connections each that WAL never blocks behind the writer. Every statement comes from <see cref="IndexDbSql"/>.
/// <para>
/// No snapshot outlives a slice: a read is one synchronous callback inside one read transaction, so nothing can hold a reader
/// across an IPC round trip, and the writer's checkpoints are never pinned for long. Every write transaction is
/// <c>BEGIN IMMEDIATE</c> on the writer, retried a bounded number of times on <c>SQLITE_BUSY</c>/<c>SQLITE_LOCKED</c> and then
/// failed as a value. The writer counts the pages its transactions write and queues one passive checkpoint (coalesced) past
/// 1,000, SQLite's own default (SQLitePCLRaw exposes no <c>sqlite3_wal_hook</c>), and resets the <c>-wal</c> file with
/// <c>wal_checkpoint(TRUNCATE)</c> once the store is idle.
/// </para>
/// </summary>
internal sealed class IndexDb : IDisposable
{
    public const int ReadersPerPool = 2;
    /// <summary>Pinned SQLite native memory outside the index budget: 1 writer (2 MiB cache) + 3 reader pools × 2 (1 MiB each) + ~1 MiB overhead (9 MiB).</summary>
    public const long PinnedNativeMemoryBytes = (2L + 3 * ReadersPerPool + 1) * 1024 * 1024;
    public const int StoreIdBytes = 16;
    public const int CheckpointPages = 1000;
    /// <summary>How long an idle TRUNCATE that failed or a reader blocked waits before the next try, so the writer never spins on it.</summary>
    internal TimeSpan TruncateBackoff { get; private init; } = TimeSpan.FromSeconds(30);
    /// <summary>The idle TRUNCATE's busy wait (ms): it is opportunistic, and a shutdown can't interrupt a busy wait.</summary>
    private const int TruncateBusyMs = 100;
    public const int BusyRetries = 3;
    /// <summary>A read slice's budget: callers page by key and end the slice once <see cref="IndexDbSlice.Expired"/>.</summary>
    public static readonly TimeSpan SliceBudget = TimeSpan.FromMilliseconds(100);
    public static readonly TimeSpan ShutdownLimit = TimeSpan.FromSeconds(1);
    public static readonly TimeSpan WriterGrace = TimeSpan.FromMilliseconds(250);
    private const int SqliteDbConfigNoCheckpointOnClose = 1006;

    private readonly IndexDbLock storeLock;
    private readonly IndexCounter counter;
    private readonly SqliteConnection writer;
    private readonly Reader[][] readers;
    private readonly SemaphoreSlim[] readerSlots;
    private readonly object writeGate = new();
    private readonly Queue<Item>[] queues = [.. Enumerable.Range(0, Enum.GetValues<IndexDbWork>().Length).Select(_ => new Queue<Item>())];
    private readonly Thread writerThread;
    private readonly object writerGuard = new();
    private readonly object shutdownGate = new();
    private int readersInFlight;
    private volatile bool closing;
    private bool stopping, writerClosed, shutdownDone, released, givenUp;
    private Item? current;
    private bool inTransaction;
    private long pagesSinceCheckpoint, pagesSinceTruncate;
    // When the last idle TRUNCATE failed or was blocked (a Stopwatch timestamp), or 0.
    private long truncateFailedAt;
    private long truncateTries;
    /// <summary>Idle TRUNCATEs tried, done or not (for the checks).</summary>
    internal long TruncateTries => Interlocked.Read(ref truncateTries);
    private bool checkpointQueued;
    private long checkpoints, truncates;
    private int damaged, damageReported, gaveUpReported;
    private volatile Action? damagedHandler, gaveUpHandler, truncatedHandler;

    /// <summary>The counter's reservation for this store, one delegate so the counter can tell which store is attached.</summary>
    private readonly Func<long, Task<bool>> reservation;

    private IndexDb(string folder, int number, IndexDbLock storeLock, IndexCounter counter, SqliteConnection writer, Reader[][] readers, int pageSize, byte[] storeId)
    {
        Folder = folder;
        Number = number;
        this.storeLock = storeLock;
        this.counter = counter;
        this.writer = writer;
        this.readers = readers;
        PageSize = pageSize;
        StoreId = storeId;
        readerSlots = [.. readers.Select(pool => new SemaphoreSlim(pool.Length, pool.Length))];
        writerThread = new Thread(WriterLoop) { Name = "varia-index-writer", IsBackground = true };
        reservation = ReserveAsync;
    }

    public string Folder { get; }
    public int Number { get; }
    public string Path => System.IO.Path.Combine(Folder, IndexDbFiles.Database(Number));
    public int PageSize { get; }
    public byte[] StoreId { get; }
    /// <summary>The file's <c>meta.mode</c> and key check, as it opened: the store takes a database only for the mode and key it
    /// was opened under (one opened for an earlier configuration is never another's).</summary>
    public long Mode { get; private init; }
    public byte[] KeyCheck { get; private init; } = [];
    /// <summary>The longest key check <c>meta</c> may hold (the store's is a 32-byte HMAC): a longer one is damage, never loaded.</summary>
    public const int KeyCheckMostBytes = 64;
    public bool Closing => closing;
    /// <summary>The store gave up for the session (a counter reservation failed its retries).</summary>
    public bool GivenUp { get { lock (writeGate) return givenUp; } }
    public long Checkpoints => Interlocked.Read(ref checkpoints);
    public long Truncates => Interlocked.Read(ref truncates);
    public int ReadersInFlight => Volatile.Read(ref readersInFlight);
    /// <summary>Every reader connection, for the checks' pragma read-back (only while no slice runs).</summary>
    /// <summary>The writer's connection string, for the checks.</summary>
    internal string WriterConnectionString => writer.ConnectionString;
    /// <summary>The kind of the writer's item now, for the checks.</summary>
    internal IndexDbWork? CurrentKind { get { lock (writeGate) return current?.Kind; } }
    internal IEnumerable<(IndexDbPool Pool, SqliteConnection Connection)> ReaderConnections => readers.SelectMany(pool => pool.Select(reader => (reader.Pool, reader.Connection)));

    /// <summary>
    /// Runs once, on the thread pool, when a statement reports SQLITE_CORRUPT or SQLITE_NOTADB (T-1b replaces the file). Damage met
    /// before a handler is set (the writer starts inside <see cref="Open"/>) is reported when one is.
    /// </summary>
    public Action? Damaged { get => damagedHandler; set { damagedHandler = value; FlushDamage(); } }
    /// <summary>Runs once when the store gives up for the session, or at once when set after it did.</summary>
    public Action? GaveUp { get => gaveUpHandler; set { gaveUpHandler = value; FlushGaveUp(); } }
    /// <summary>Runs on the thread pool after an idle <c>wal_checkpoint(TRUNCATE)</c> completes, so the store refreshes its file size.</summary>
    public Action? Truncated { get => truncatedHandler; set => truncatedHandler = value; }
    /// <summary>Set before <see cref="Shutdown"/> to delete the file once every connection has closed (a Clear pending at exit).</summary>
    public bool DeleteOnClose { get; set; }

    /// <summary>Marks an idle <c>wal_checkpoint(TRUNCATE)</c> due (after heavy deletes or <c>incremental_vacuum</c> steps) so the
    /// database and <c>-wal</c> files shrink once no reader slice is in flight.</summary>
    public void RequestTruncate()
    {
        lock (writeGate)
        {
            if (closing || stopping) return;
            if (pagesSinceTruncate < CheckpointPages) pagesSinceTruncate = CheckpointPages;
            Monitor.PulseAll(writeGate);
        }
    }

    // ---- Opening ----

    /// <summary>
    /// Opens the folder's highest-numbered database, or makes a new one, under the lock (which the caller already holds): link
    /// checks, then the pragmas outside any transaction (on a new file <c>page_size</c> and <c>auto_vacuum</c> before WAL and the
    /// first table, then <c>journal_mode=WAL</c>, which must answer <c>wal</c>), the schema and <c>meta</c> transaction, the read
    /// back of <c>page_size</c> and <c>auto_vacuum</c>, <c>integrity_check</c> of <c>meta</c>, <c>units</c> and <c>unit_use</c>,
    /// the schema version, and the counter's first ceiling, committed before this returns. Lower-numbered files are deleted.
    /// </summary>
    public static IndexDbOpenResult Open(string folder, IndexDbLock storeLock, IndexCounter counter, IndexDbOptions options, Func<string, string>? walAnswer = null)
    {
        if (options.Purpose != IndexDbPurpose.Open) return Cleanup(folder, storeLock, options.Purpose, IndexDbNative.Ready);
        if (!storeLock.Held) return new(null, IndexDbOpenProblem.NotHolder, -1, false);
        if (!IndexDbNative.Ready) return new(null, IndexDbOpenProblem.Unavailable, -1, false);
        if (PageSizeText(options.PageSize) is not { } pageSizeText) throw new ArgumentOutOfRangeException(nameof(options), "page size");
        IndexDbFiles.Survey survey;
        try
        {
            if (!IndexStore.RealFolder(folder)) return new(null, IndexDbOpenProblem.Refused, -1, false);
            survey = IndexDbFiles.Scan(folder);
        }
        catch (Exception error) when (IndexDbFiles.IsIo(error)) { return new(null, IndexDbOpenProblem.Unavailable, -1, false); }
        var (number, created) = survey.Choose();
        if (number < options.MinNumber) (number, created) = (options.MinNumber, true);
        if (number > IndexDbFiles.MaxNumber) return new(null, IndexDbOpenProblem.Unavailable, number, false);
        if (!IndexDbFiles.FamilyPlain(folder, number)) return new(null, IndexDbOpenProblem.Refused, number, created);
        var path = System.IO.Path.Combine(folder, IndexDbFiles.Database(number));
        if (created && !IndexDbFiles.CreateEmpty(path)) return new(null, IndexDbOpenProblem.Unavailable, number, true);
        // Opened by name after the check: check again what is there now.
        if (!IndexDbFiles.FamilyPlain(folder, number)) return new(null, IndexDbOpenProblem.Refused, number, created);

        SqliteConnection? writer = null;
        var readers = new List<Reader[]>();
        var partial = new List<SqliteConnection>();
        var attached = false;
        IndexDb? made = null;
        // Read before the open writes its own frames.
        var walLeft = !created && new FileInfo(path + "-wal") is { Exists: true, Length: > 0 };
        try
        {
            writer = Connect(path);
            var problem = Init(writer, created, pageSizeText, options, walAnswer);
            if (problem != IndexDbOpenProblem.None)
            {
                Close(writer);
                writer = null;
                // A new file that refused WAL holds nothing: leave no empty file behind (the next configure tries again).
                if (created && problem == IndexDbOpenProblem.Unavailable) IndexDbFiles.DeleteFamily(folder, number);
                return new(null, problem, number, created);
            }
            Pragmas(writer, IndexDbSql.WriterCacheSize);
            Exec(writer, IndexDbSql.NoAutoCheckpoint);
            byte[] storeId, keyCheck;
            long mode;
            using (var read = MetaRead(writer))
            using (var row = read.ExecuteReader())
            {
                if (!row.Read() || row.GetInt64(0) != IndexDbSql.SchemaVersion) { Close(writer); writer = null; return new(null, IndexDbOpenProblem.Incompatible, number, created); }
                // A store id or key check that is not a blob of its size (a flipped type, a crafted file) is damage: the file is
                // moved aside once and replaced, rather than failing every open the same way. Their bytes are read first, and
                // each is selected only within its bound, so one longer than it can be is never loaded, by SQLite or here.
                var id = BoundedBlob(row, 1, 5, StoreIdBytes);
                var check = BoundedBlob(row, 3, 6, KeyCheckMostBytes);
                if (id is not { Length: StoreIdBytes } || options.KeyCheckFor is not null && check is null)
                {
                    Close(writer);
                    writer = null;
                    return new(null, IndexDbOpenProblem.Damaged, number, created);
                }
                (storeId, keyCheck, mode) = (id, check ?? [], row.GetInt64(2));
                // Another key or mode: the file is left as it was, and the store starts over in a new one.
                if (options.KeyCheckFor is { } keyCheckFor && (mode != options.Mode || !CryptographicOperations.FixedTimeEquals(keyCheck, keyCheckFor(storeId))))
                {
                    Close(writer);
                    writer = null;
                    return new(null, IndexDbOpenProblem.Mismatch, number, created);
                }
            }
            foreach (var pool in Enum.GetValues<IndexDbPool>())
            {
                var set = new Reader[ReadersPerPool];
                for (var at = 0; at < set.Length; at++)
                {
                    var connection = Connect(path);
                    // Closed by the catch below if anything after this fails, pool finished or not.
                    partial.Add(connection);
                    Pragmas(connection, IndexDbSql.ReaderCacheSize);
                    Exec(connection, IndexDbSql.QueryOnly);
                    set[at] = new Reader(connection, pool);
                }
                readers.Add(set);
            }
            var db = made = new IndexDb(folder, number, storeLock, counter, writer, [.. readers], options.PageSize, storeId) { Mode = mode, KeyCheck = keyCheck, TruncateBackoff = options.TruncateBackoff };
            // The counter becomes the highest of the store's numbers and its own, and that range's ceiling is committed now,
            // so a file made after a Clear never starts below the numbers of units announced to it again.
            var floor = CounterFloor(writer);
            var ceiling = counter.Attach(floor, db.reservation);
            attached = true;
            Transaction(writer, () => { ReserveCommand(writer, ceiling); return true; }, closingCheck: null);
            counter.Committed(ceiling);
            // Every close leaves its -wal (checkpoint on close off), and sessions that each write less than 1,000 pages would
            // never checkpoint it: one left behind makes both checkpoints due, so the idle TRUNCATE resets it soon after open.
            if (walLeft) db.pagesSinceCheckpoint = db.pagesSinceTruncate = CheckpointPages;
            db.writerThread.Start();
            // Leftovers (a file another program held through a Clear) are tried again about once a minute while this store is open,
            // and at the next open; a folder error here must not close a writer that already runs.
            int leftovers;
            try { leftovers = IndexDbFiles.DeleteBelow(folder, number); } catch (Exception error) when (IndexDbFiles.IsIo(error)) { leftovers = 1; }
            if (leftovers > 0) db.leftoverRetry = new Timer(_ => db.SweepLeftovers(), null, options.LeftoversEvery, options.LeftoversEvery);
            return new(db, IndexDbOpenProblem.None, number, created);
        }
        // Anything else a bad file can throw (a meta value of the wrong type) closes what was opened too.
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            // Numbers past the first ceiling may have queued a reservation on the writer that never started: detach first, so
            // its failure can't give the counter up, then fail it.
            if (attached) counter.Detach(made!.reservation);
            made?.AbandonQueued();
            foreach (var connection in partial) Close(connection);
            if (writer is not null) Close(writer);
            // A file this open made holds nothing: leave none behind (a WAL that fails as an error, not as another answer).
            if (created) IndexDbFiles.DeleteFamily(folder, number);
            var failure = error is IndexDbException known ? known.Failure : error is SqliteException sqlite ? Classify(sqlite) : IndexDbFailure.Io;
            return new(null, failure == IndexDbFailure.Damaged ? IndexDbOpenProblem.Damaged : IndexDbOpenProblem.Unavailable, number, created);
        }
    }

    /// <summary>
    /// A store-less mode's cleanup under the lock (the caller holds it), opening nothing: saving off deletes every store file, its
    /// sidecars and the damaged copy; no key store deletes the highest file only when its <c>meta</c> says clear text (with
    /// every lower one, the damaged copy and the sidecars), and leaves an encrypted one, which may open again once the key
    /// store is back. A native library that did not load (<paramref name="nativeReady"/> false) can't read <c>meta</c>, so under no
    /// key store the file is kept then too. Each file is link-checked; what can't be deleted is left to the next start or
    /// <c>Dispose</c>. <see cref="IndexDbPurpose.Release"/> touches nothing.
    /// </summary>
    internal static IndexDbOpenResult Cleanup(string folder, IndexDbLock storeLock, IndexDbPurpose purpose, bool nativeReady)
    {
        if (!storeLock.Held) return new(null, IndexDbOpenProblem.NotHolder, -1, false);
        if (purpose == IndexDbPurpose.Release) return new(null, IndexDbOpenProblem.None, -1, false);
        try
        {
            if (!IndexStore.RealFolder(folder)) return new(null, IndexDbOpenProblem.Refused, -1, false);
            var survey = IndexDbFiles.Scan(folder);
            // A file not known to be clear text is kept: an encrypted store must never go for a read that failed or could not run.
            if (purpose == IndexDbPurpose.DeleteClearText && survey.HighestHasDatabase && (!nativeReady || !ClearTextFile(folder, survey.Highest)))
                return new(null, IndexDbOpenProblem.None, survey.Highest, false);
            // A database that stays (another program holds it without delete sharing) must never be the highest number left: the
            // next open would adopt the file this cleanup was to delete. An empty sidecar above it makes that open start a new file.
            if (IndexDbFiles.DeleteBelow(folder, int.MaxValue) > 0 && IndexDbFiles.Scan(folder) is { HighestHasDatabase: true, Highest: var stuck } && stuck < IndexDbFiles.MaxNumber)
                IndexDbFiles.CreateEmpty(System.IO.Path.Combine(folder, IndexDbFiles.Database(stuck + 1) + "-journal"));
            IndexDbFiles.DeleteDamaged(folder);
            return new(null, IndexDbOpenProblem.None, -1, false);
        }
        catch (Exception error) when (IndexDbFiles.IsIo(error)) { return new(null, IndexDbOpenProblem.Unavailable, -1, false); }
    }

    /// <summary>Whether the file's <c>meta</c> says clear text. A file that can't be read, or has no such row, is not known to be
    /// clear text, so it is kept: an encrypted store must never go for a read that failed.</summary>
    private static bool ClearTextFile(string folder, int number)
    {
        if (!IndexDbFiles.FamilyPlain(folder, number)) return false;
        SqliteConnection? connection = null;
        try
        {
            connection = Connect(System.IO.Path.Combine(folder, IndexDbFiles.Database(number)));
            Exec(connection, IndexDbSql.QueryOnly);
            using var command = Command(connection, IndexDbSql.ReadMode);
            return command.ExecuteScalar() is long mode && mode == ClearTextMode;
        }
        catch (Exception error) when (error is SqliteException or InvalidOperationException || IndexDbFiles.IsIo(error)) { return false; }
        finally { if (connection is not null) Close(connection); }
    }

    /// <summary><c>meta.mode</c> of a clear-text store (<see cref="IndexStore"/>'s modes: 0 encrypted, 1 clear text).</summary>
    public const int EncryptedMode = 0, ClearTextMode = 1;

    private static string? PageSizeText(int pageSize) => pageSize switch
    {
        4096 => IndexDbSql.PageSize4K,
        8192 => IndexDbSql.PageSize8K,
        16384 => IndexDbSql.PageSize16K,
        32768 => IndexDbSql.PageSize32K,
        _ => null
    };

    private static SqliteConnection Connect(string path)
    {
        // ReadWrite, never ReadWriteCreate: the store makes the file itself (0600 on Unix) before SQLite opens it.
        var text = new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = SqliteOpenMode.ReadWrite,
            Cache = SqliteCacheMode.Private,
            Pooling = false,
            // Microsoft.Data.Sqlite retries BUSY itself until this many seconds; busy_timeout already waits inside SQLite.
            DefaultTimeout = 1
        }.ToString();
        var connection = new SqliteConnection(text);
        connection.Open();
        return connection;
    }

    /// <summary>Pragmas outside any transaction, then the schema; the problem, or None.</summary>
    private static IndexDbOpenProblem Init(SqliteConnection connection, bool created, string pageSizeText, IndexDbOptions options, Func<string, string>? walAnswer)
    {
        Exec(connection, IndexDbSql.BusyTimeout);
        var fresh = Scalar(connection, IndexDbSql.ReadPageCount) == 0;
        if (fresh)
        {
            Exec(connection, pageSizeText);
            Exec(connection, IndexDbSql.AutoVacuumIncremental);
        }
        var journal = Text(connection, IndexDbSql.JournalWal);
        if (walAnswer is not null) journal = walAnswer(journal);
        if (!string.Equals(journal, "wal", StringComparison.OrdinalIgnoreCase))
            // A new file that can't be in WAL is the folder's limit, not damage: a new file would fail the same way.
            return fresh || created ? IndexDbOpenProblem.Unavailable : IndexDbOpenProblem.Damaged;
        Exec(connection, IndexDbSql.SynchronousNormal);
        Exec(connection, IndexDbSql.TempStoreMemory);
        Exec(connection, IndexDbSql.ForeignKeysOff);
        Exec(connection, IndexDbSql.JournalSizeLimit);
        Exec(connection, IndexDbSql.NoMmap);
        var storeId = RandomNumberGenerator.GetBytes(StoreIdBytes);
        // Another schema's file is read, not written: its version is checked before any DDL or meta row touches it.
        var compatible = Transaction(connection, () =>
        {
            if (HasMeta(connection) && !SameSchema(connection)) return false;
            Exec(connection, IndexDbSql.Schema);
            using var insert = Command(connection, IndexDbSql.InsertMeta);
            insert.Parameters.AddWithValue("@version", IndexDbSql.SchemaVersion);
            insert.Parameters.AddWithValue("@storeId", storeId);
            insert.Parameters.AddWithValue("@mode", options.Mode);
            insert.Parameters.AddWithValue("@keyCheck", options.KeyCheckFor?.Invoke(storeId) ?? []);
            insert.ExecuteNonQuery();
            return true;
        }, closingCheck: null);
        if (!compatible) return IndexDbOpenProblem.Incompatible;
        // page_size can't change once the file is in WAL, and auto_vacuum set after the first table silently stays off.
        if (Scalar(connection, IndexDbSql.ReadPageSize) != options.PageSize || Scalar(connection, IndexDbSql.ReadAutoVacuum) != 2) return IndexDbOpenProblem.Damaged;
        if (!string.Equals(Text(connection, IndexDbSql.ReadJournalMode), "wal", StringComparison.OrdinalIgnoreCase)) return IndexDbOpenProblem.Damaged;
        foreach (var check in new[] { IndexDbSql.IntegrityMeta, IndexDbSql.IntegrityUnits, IndexDbSql.IntegrityUnitUse })
        {
            using var command = Command(connection, check);
            using var rows = command.ExecuteReader();
            if (!rows.Read() || rows.GetString(0) != "ok" || rows.Read()) return IndexDbOpenProblem.Damaged;
        }
        return IndexDbOpenProblem.None;
    }

    private static bool HasMeta(SqliteConnection connection)
    {
        using var command = Command(connection, IndexDbSql.MetaColumns);
        using var rows = command.ExecuteReader();
        return rows.Read();
    }

    private static bool SameSchema(SqliteConnection connection)
    {
        try
        {
            using var command = Command(connection, IndexDbSql.ReadSchemaVersion);
            return command.ExecuteScalar() is long version && version == IndexDbSql.SchemaVersion;
        }
        // A meta table without the column is another schema's too.
        catch (SqliteException error) when (error.SqliteErrorCode == 1) { return false; }
    }

    // Every connection pins its cache and maps nothing (docs/object-search.md, What the limit covers).
    private static void Pragmas(SqliteConnection connection, string cacheSize)
    {
        Exec(connection, IndexDbSql.BusyTimeout);
        Exec(connection, IndexDbSql.SynchronousNormal);
        Exec(connection, IndexDbSql.TempStoreMemory);
        Exec(connection, IndexDbSql.ForeignKeysOff);
        Exec(connection, IndexDbSql.JournalSizeLimit);
        Exec(connection, cacheSize);
        Exec(connection, IndexDbSql.NoMmap);
    }

    // ---- Statements ----

    internal static SqliteCommand Command(SqliteConnection connection, string text)
    {
        var command = connection.CreateCommand();
        command.CommandText = text;
        return command;
    }

    private static void Exec(SqliteConnection connection, string text)
    {
        using var command = Command(connection, text);
        command.ExecuteNonQuery();
    }

    /// <summary>The open's read of <c>meta</c>, its two blobs selected only within their bounds (<see cref="IndexDbSql.ReadMeta"/>).</summary>
    private static SqliteCommand MetaRead(SqliteConnection connection)
    {
        var command = Command(connection, IndexDbSql.ReadMeta);
        command.Parameters.AddWithValue("@mostStoreId", (long)StoreIdBytes);
        command.Parameters.AddWithValue("@mostKeyCheck", (long)KeyCheckMostBytes);
        return command;
    }

    /// <summary>A blob column whose bytes (SQLite's <c>octet_length()</c>, selected beside it at <paramref name="bytesColumn"/>) are at
    /// most <paramref name="most"/>, or null: NULL, longer, or another storage class (never loaded then).</summary>
    private static byte[]? BoundedBlob(SqliteDataReader row, int column, int bytesColumn, long most) =>
        row.IsDBNull(column) || row.IsDBNull(bytesColumn) || row.GetInt64(bytesColumn) > most || row.GetFieldType(column) != typeof(byte[]) ? null : (byte[])row.GetValue(column);

    /// <summary>A number no real store reaches (a billion numbers a second for over a century): one above it is damage, and keeps
    /// the counter's ceilings (<see cref="IndexCounter.Range"/> past it) from wrapping negative.</summary>
    internal const long MostCounter = long.MaxValue / 2;

    /// <summary>The store's counter floor (<see cref="IndexDbSql.CounterFloor"/>). A counter or a units number that is not an
    /// integer, or one past <see cref="MostCounter"/>, is damage: the file is moved aside once and replaced, rather than every
    /// open failing the same way.</summary>
    private static long CounterFloor(SqliteConnection connection)
    {
        using var command = Command(connection, IndexDbSql.CounterFloor);
        command.Parameters.AddWithValue("@integer", "integer");
        using var row = command.ExecuteReader();
        if (!row.Read() || row.GetInt64(1) != 1 || row.GetInt64(3) != 0 || row.GetFieldType(2) != typeof(long))
            throw new IndexDbException(IndexDbFailure.Damaged, "The store's counter is not an integer.");
        var floor = Math.Max(row.GetInt64(0), row.GetInt64(2));
        if (floor > MostCounter) throw new IndexDbException(IndexDbFailure.Damaged, "The store's counter is past its bound.");
        return floor;
    }

    private static long Scalar(SqliteConnection connection, string text)
    {
        using var command = Command(connection, text);
        return Convert.ToInt64(command.ExecuteScalar() ?? 0L, System.Globalization.CultureInfo.InvariantCulture);
    }

    private static string Text(SqliteConnection connection, string text)
    {
        using var command = Command(connection, text);
        return command.ExecuteScalar() as string ?? "";
    }

    internal static IndexDbFailure Classify(SqliteException error) => (error.SqliteErrorCode & 0xff) switch
    {
        5 or 6 => IndexDbFailure.Busy,
        9 => IndexDbFailure.Interrupted,
        11 or 26 => IndexDbFailure.Damaged,
        13 => IndexDbFailure.Full,
        _ => IndexDbFailure.Io
    };

    /// <summary>
    /// One write transaction: <c>BEGIN IMMEDIATE</c>, retried <see cref="BusyRetries"/> times with backoff when SQLite is busy
    /// (a checkpoint or recovery lock, or a tool outside Varia writing the file, met at BEGIN, never part way through), then
    /// the body and <c>COMMIT</c>; anything that fails rolls back and is thrown as an <see cref="IndexDbException"/>.
    /// </summary>
    private static T Transaction<T>(SqliteConnection connection, Func<T> body, Func<bool>? closingCheck)
    {
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                Exec(connection, IndexDbSql.BeginImmediate);
                break;
            }
            catch (SqliteException error) when (Classify(error) == IndexDbFailure.Busy && attempt < BusyRetries && closingCheck?.Invoke() != true)
            {
                Thread.Sleep(25 << attempt);
            }
            catch (SqliteException error) { throw new IndexDbException(Classify(error), "The saved index could not start a write.", error); }
        }
        try
        {
            var result = body();
            Exec(connection, IndexDbSql.Commit);
            return result;
        }
        catch (Exception error)
        {
            try { Exec(connection, IndexDbSql.Rollback); }
            catch (SqliteException) { /* SQLite already rolled back (an interrupt or a full disk). */ }
            if (error is IndexDbException) throw;
            if (error is SqliteException sqlite) throw new IndexDbException(Classify(sqlite), "The saved index could not write.", error);
            throw;
        }
    }

    private static void ReserveCommand(SqliteConnection connection, long ceiling)
    {
        using var command = Command(connection, IndexDbSql.ReserveCounter);
        command.Parameters.AddWithValue("@ceiling", ceiling);
        if (command.ExecuteNonQuery() != 1) throw new IndexDbException(IndexDbFailure.Damaged, "The saved index has no meta row.");
    }

    // ---- The writer ----

    private sealed class Item(IndexDbWork kind, Action<IndexDbWriter> run, Action<Exception> fail)
    {
        public IndexDbWork Kind { get; } = kind;
        public Action<IndexDbWriter> Run { get; } = run;
        public Action<Exception> Fail { get; } = fail;
    }

    /// <summary>
    /// Queues <paramref name="work"/> on the writer thread, in <paramref name="kind"/>'s priority. A closing store takes only
    /// <see cref="IndexDbWork.Mark"/> items (hint rows and marks shutdown still commits); everything else fails as Closed.
    /// </summary>
    public Task<T> WriteAsync<T>(IndexDbWork kind, Func<IndexDbWriter, T> work)
    {
        var done = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        var item = new Item(kind, writer => done.TrySetResult(work(writer)), error => done.TrySetException(error));
        lock (writeGate)
        {
            if (stopping || givenUp || (closing && kind != IndexDbWork.Mark)) return Task.FromException<T>(new IndexDbException(IndexDbFailure.Closed, "The saved index is closing."));
            queues[(int)kind].Enqueue(item);
            Monitor.PulseAll(writeGate);
        }
        return done.Task;
    }

    private void WriterLoop()
    {
        var facade = new IndexDbWriter(this);
        while (true)
        {
            Item? next = null;
            var truncate = false;
            lock (writeGate)
            {
                while (true)
                {
                    foreach (var queue in queues)
                    {
                        while (queue.Count > 0)
                        {
                            var candidate = queue.Dequeue();
                            if (closing && candidate.Kind != IndexDbWork.Mark) { candidate.Fail(new IndexDbException(IndexDbFailure.Closed, "The saved index is closing.")); continue; }
                            next = candidate;
                            break;
                        }
                        if (next is not null) break;
                    }
                    if (next is not null) break;
                    if (stopping) return;
                    // Idle: nothing queued and no reader slice in flight, so a TRUNCATE checkpoint can reset the -wal file.
                    if (!closing && pagesSinceTruncate >= CheckpointPages && Volatile.Read(ref readersInFlight) == 0)
                    {
                        // One that failed or was blocked waits out its backoff (new items still wake the writer meanwhile).
                        var wait = Stopwatch.GetElapsedTime(truncateFailedAt) - TruncateBackoff;
                        if (truncateFailedAt == 0 || wait >= TimeSpan.Zero) { truncate = true; break; }
                        Monitor.Wait(writeGate, -wait);
                        continue;
                    }
                    Monitor.Wait(writeGate);
                }
                current = next;
            }
            if (truncate) { RunCheckpoint(truncate: true); continue; }
            try
            {
                if (closing) SetShortBusyTimeout();
                next!.Run(facade);
            }
            catch (IndexDbException error)
            {
                if (error.Failure == IndexDbFailure.Damaged) ReportDamage();
                next!.Fail(error);
            }
            catch (SqliteException error)
            {
                var failure = Classify(error);
                if (failure == IndexDbFailure.Damaged) ReportDamage();
                next!.Fail(new IndexDbException(failure, "The saved index could not write.", error));
            }
            catch (Exception error) when (error is not OutOfMemoryException) { next!.Fail(error); }
            finally
            {
                lock (writeGate)
                {
                    current = null;
                    Monitor.PulseAll(writeGate);
                }
            }
        }
    }

    private bool shortBusy;
    private void SetShortBusyTimeout()
    {
        if (shortBusy) return;
        shortBusy = true;
        // At shutdown a busy file gets 50 ms, not 5 s: what doesn't finish is left to the next open, as after a crash.
        if (writer.Handle is { } handle) SQLitePCL.raw.sqlite3_busy_timeout(handle, 50);
    }

    /// <summary>The writer's view for one queued item.</summary>
    internal sealed class IndexDbWriter(IndexDb db)
    {
        public SqliteConnection Connection => db.writer;
        public SqliteCommand Command(string text) => IndexDb.Command(db.writer, text);

        /// <summary>One <c>BEGIN IMMEDIATE</c> transaction around <paramref name="body"/> (see <see cref="IndexDb"/>).</summary>
        public T Transaction<T>(Func<T> body)
        {
            lock (db.writeGate) db.inTransaction = true;
            try { return IndexDb.Transaction(db.writer, body, () => db.closing); }
            finally { lock (db.writeGate) { db.inTransaction = false; Monitor.PulseAll(db.writeGate); } }
        }

        /// <summary>Counts what a transaction wrote, in bytes of blocks and rows (counted in C#, with no native call).</summary>
        public void Wrote(long bytes) => db.CountPages(bytes <= 0 ? 0 : (bytes + db.PageSize - 1) / db.PageSize * 5 / 4 + 1);

        /// <summary>Counts an <c>incremental_vacuum</c> step's pages, which the step bounds.</summary>
        public void VacuumPages(long pages) => db.CountPages(Math.Max(0, pages));

        /// <summary>Reads <c>page_count</c> and <c>freelist_count</c> from the database header.</summary>
        public (long PageCount, long FreelistCount) PageStats() => (Scalar(db.writer, IndexDbSql.ReadPageCount), Scalar(db.writer, IndexDbSql.ReadFreelistCount));
    }

    private void CountPages(long pages)
    {
        lock (writeGate)
        {
            pagesSinceCheckpoint += pages;
            pagesSinceTruncate += pages;
            if (pagesSinceCheckpoint < CheckpointPages || checkpointQueued || closing || stopping) return;
            checkpointQueued = true;
            queues[(int)IndexDbWork.Checkpoint].Enqueue(new Item(IndexDbWork.Checkpoint, _ => RunCheckpoint(truncate: false), _ => { lock (writeGate) checkpointQueued = false; }));
            Monitor.PulseAll(writeGate);
        }
    }

    // Between transactions, outside any slot lock, so a swap's commit never runs a checkpoint.
    private void RunCheckpoint(bool truncate)
    {
        var done = false;
        lock (writeGate)
        {
            // The idle TRUNCATE was chosen before the gate was let go; a shutdown that began since must not wait for it.
            if (truncate && closing) return;
            current = new Item(IndexDbWork.Checkpoint, _ => { }, _ => { });
        }
        try
        {
            // A checkpoint a reader blocks (another process's, or a slice past the busy timeout) says so in its row, not as an
            // error: it isn't counted, and the next one retries.
            if (truncate) { Interlocked.Increment(ref truncateTries); SQLitePCL.raw.sqlite3_busy_timeout(writer.Handle, TruncateBusyMs); }
            try
            {
                using var command = Command(writer, truncate ? IndexDbSql.CheckpointTruncate : IndexDbSql.CheckpointPassive);
                using var rows = command.ExecuteReader();
                done = rows.Read() && rows.GetInt64(0) == 0;
            }
            finally { if (truncate) Exec(writer, IndexDbSql.BusyTimeout); }
            if (done)
            {
                Interlocked.Increment(ref truncate ? ref truncates : ref checkpoints);
                if (truncate && truncatedHandler is { } onTruncated) ThreadPool.QueueUserWorkItem(_ => onTruncated());
            }
        }
        catch (SqliteException error)
        {
            // A busy or interrupted checkpoint is retried by the next one; only damage is reported.
            if (Classify(error) == IndexDbFailure.Damaged) ReportDamage();
        }
        finally
        {
            lock (writeGate)
            {
                current = null;
                // A TRUNCATE a reader blocked stays due for the next idle moment (it waited its busy timeout first).
                if (truncate)
                {
                    if (done) { pagesSinceTruncate = 0; truncateFailedAt = 0; }
                    else truncateFailedAt = Stopwatch.GetTimestamp();
                }
                else { pagesSinceCheckpoint = 0; checkpointQueued = false; }
                // A passive checkpoint can't reset the file while reader slices run; the idle TRUNCATE does.
                Monitor.PulseAll(writeGate);
            }
        }
    }

    private void ReportDamage()
    {
        // Off this thread: it is inside a slice or a writer item, and a handler that closes the store would wait on itself.
        Interlocked.Exchange(ref damaged, 1);
        FlushDamage();
    }

    private void FlushDamage()
    {
        if (Volatile.Read(ref damaged) == 1 && damagedHandler is { } report && Interlocked.Exchange(ref damageReported, 1) == 0)
            ThreadPool.QueueUserWorkItem(_ => report());
    }

    private void FlushGaveUp()
    {
        if (GivenUp && gaveUpHandler is { } report && Interlocked.Exchange(ref gaveUpReported, 1) == 0) report();
    }

    private async Task<bool> ReserveAsync(long ceiling)
    {
        // Ahead of anything else; retried as a unit a bounded number of times, then the store gives up for the session.
        for (var attempt = 0; attempt < BusyRetries; attempt++)
        {
            try
            {
                await WriteAsync(IndexDbWork.Counter, facade => facade.Transaction(() => { ReserveCommand(writer, ceiling); return true; })).ConfigureAwait(false);
                return true;
            }
            catch (IndexDbException error) when (error.Failure is IndexDbFailure.Busy or IndexDbFailure.Io or IndexDbFailure.Full) { }
            catch (IndexDbException) { break; }
        }
        // A store closing refuses the item; that is not a failed reservation, so the store isn't given up for it.
        bool stopped;
        lock (writeGate) stopped = stopping;
        if (closing || stopped) return false;
        GiveUp();
        return false;
    }

    /// <summary>An open that failed after the counter attached: nothing queued will run.</summary>
    private void AbandonQueued()
    {
        lock (writeGate)
        {
            stopping = true;
            foreach (var queue in queues) while (queue.TryDequeue(out var item)) item.Fail(new IndexDbException(IndexDbFailure.Closed, "The saved index did not open."));
        }
    }

    /// <summary>Gives the store up for the session (a counter reservation, or a mark the store could not write after its retries):
    /// nothing more is written, and the host's <see cref="GaveUp"/> makes it terminal until a restart.</summary>
    internal void GiveUp()
    {
        lock (writeGate)
        {
            if (givenUp) return;
            givenUp = true;
        }
        counter.Detach(reservation, gaveUp: true);
        FlushGaveUp();
    }

    // ---- Readers ----

    private sealed class Reader(SqliteConnection connection, IndexDbPool pool)
    {
        public SqliteConnection Connection { get; } = connection;
        public IndexDbPool Pool { get; } = pool;
        /// <summary>The handle guard: interrupt and close both take it, since interrupting a handle that may be closing is unsafe.</summary>
        public object Guard { get; } = new();
        public bool Busy;
        public bool Closed;
    }

    /// <summary>A read slice's view: commands on its reader, incremental blob reads, and whether its budget is spent.</summary>
    internal sealed class IndexDbSlice(SqliteConnection connection, long started)
    {
        public SqliteCommand Command(string text) => IndexDb.Command(connection, text);
        public (long PageCount, long FreelistCount) PageStats() => (Scalar(connection, IndexDbSql.ReadPageCount), Scalar(connection, IndexDbSql.ReadFreelistCount));
        public bool Expired => Elapsed >= SliceBudget;
        internal TimeSpan Elapsed => Stopwatch.GetElapsedTime(started);

        /// <summary>Streams a blob directly from SQLite into <paramref name="destination"/> via <see cref="SqliteBlob"/> with zero managed <c>byte[]</c> allocation.</summary>
        public int ReadBlob(string table, string column, long rowid, int expectedLength, Span<byte> destination)
        {
            if (expectedLength <= 0 || expectedLength > destination.Length) return -1;
            try
            {
                using var blob = new SqliteBlob(connection, table, column, rowid, readOnly: true);
                if (blob.Length != expectedLength) return -1;
                var read = 0;
                while (read < expectedLength)
                {
                    var n = blob.Read(destination[read..expectedLength]);
                    if (n <= 0) return -1;
                    read += n;
                }
                return read;
            }
            catch (SqliteException error) when (error.SqliteErrorCode == SQLitePCL.raw.SQLITE_ERROR)
            {
                return -1;
            }
        }
    }

    /// <summary>
    /// One read slice on a reader of <paramref name="pool"/>: waits for a reader of that pool only, then runs
    /// <paramref name="slice"/> synchronously inside one read transaction, so no snapshot outlives the slice. A closing store
    /// refuses new slices.
    /// </summary>
    public async Task<T> ReadAsync<T>(IndexDbPool pool, Func<IndexDbSlice, T> slice, CancellationToken token = default)
    {
        if (closing) throw new IndexDbException(IndexDbFailure.Closed, "The saved index is closing.");
        var slots = readerSlots[(int)pool];
        await slots.WaitAsync(token).ConfigureAwait(false);
        return Slice(pool, slots, slice);
    }

    // Runs one slice on a reader of the pool, whose slot the caller has taken (and this gives back).
    private T Slice<T>(IndexDbPool pool, SemaphoreSlim slots, Func<IndexDbSlice, T> slice)
    {
        Reader? reader = null;
        try
        {
            lock (writeGate)
            {
                if (closing) throw new IndexDbException(IndexDbFailure.Closed, "The saved index is closing.");
                reader = readers[(int)pool].First(candidate => !candidate.Busy && !candidate.Closed);
                reader.Busy = true;
                readersInFlight++;
            }
            var began = false;
            try
            {
                Exec(reader.Connection, IndexDbSql.BeginRead);
                began = true;
                var result = slice(new IndexDbSlice(reader.Connection, Stopwatch.GetTimestamp()));
                Exec(reader.Connection, IndexDbSql.Commit);
                began = false;
                return result;
            }
            catch (SqliteException error)
            {
                var failure = Classify(error);
                if (failure == IndexDbFailure.Damaged) ReportDamage();
                throw new IndexDbException(closing && failure == IndexDbFailure.Interrupted ? IndexDbFailure.Closed : failure, "The saved index could not read.", error);
            }
            finally
            {
                if (began)
                {
                    try { Exec(reader.Connection, IndexDbSql.Rollback); }
                    catch (SqliteException) { /* Already rolled back. */ }
                }
            }
        }
        finally
        {
            if (reader is not null)
            {
                lock (writeGate)
                {
                    reader.Busy = false;
                    readersInFlight--;
                    // The writer may be waiting for idle (TRUNCATE), and shutdown for the last slice.
                    Monitor.PulseAll(writeGate);
                }
            }
            slots.Release();
        }
    }

    /// <summary>
    /// <see cref="ReadAsync"/> for a caller that is synchronous already (a whole unit's decode, which pulls its blocks as it goes on
    /// a thread of its own): waits for a reader of <paramref name="pool"/> on this thread, then runs one slice the same way.
    /// </summary>
    public T Read<T>(IndexDbPool pool, Func<IndexDbSlice, T> slice, CancellationToken token = default)
    {
        if (closing) throw new IndexDbException(IndexDbFailure.Closed, "The saved index is closing.");
        var slots = readerSlots[(int)pool];
        slots.Wait(token);
        return Slice(pool, slots, slice);
    }

    // ---- Shutdown ----

    /// <summary>
    /// The old backend lets go first (D18), called from <c>SqlService.BeginShutdown</c> before requests are cancelled and before
    /// anything else drains. It sets the closing flag (no new reader slice, block batch, swap, sweep or vacuum; the epoch is not
    /// bumped, so queued hint rows and marks still commit), then in order: interrupts reader statements under each handle's
    /// guard every 10 ms until every slice has ended, and the writer once if its item is a checkpoint or vacuum step; lets the
    /// writer's transaction finish, interrupting it past a 250 ms grace; commits queued <see cref="IndexDbWork.Mark"/> items
    /// unless a delete is pending; closes every connection with checkpoint-on-close off; deletes the file if
    /// <see cref="DeleteOnClose"/>; and releases the lock. Idempotent, and bounded by 1 s, commits included: past that it
    /// keeps the lock (the OS releases it at exit) and leaves the rest to the next open, as after a crash. True when it
    /// released the lock.
    /// </summary>
    public bool Shutdown() => Shutdown(ShutdownLimit);

    /// <summary>
    /// Closes the store as <see cref="Shutdown()"/> does but keeps the lock, for a replacement (a Clear, a key reset, a mode
    /// change, a damaged file) or a close for saving off, after which the same backend makes or opens a file under the lock it
    /// still holds. With <see cref="MoveAsideOnClose"/> the file is moved aside as the damaged copy instead of being deleted.
    /// True when every connection closed within the limit (the files were then deleted or moved).
    /// </summary>
    public bool Close() => Shutdown(ShutdownLimit, keepLock: true);

    /// <summary>Set with <see cref="DeleteOnClose"/>: the file and its sidecars become the damaged copy rather than being deleted.</summary>
    public bool MoveAsideOnClose { get; set; }

    private volatile Timer? leftoverRetry;

    /// <summary>The retry of refused deletes: every store file below this one, each link-checked, under the shutdown gate so no close
    /// or the next file's open runs meanwhile (a close in progress skips it). Stops once nothing is left.</summary>
    private void SweepLeftovers()
    {
        if (!Monitor.TryEnter(shutdownGate)) return;
        try
        {
            if (shutdownDone) return;
            int left;
            try { left = IndexDbFiles.DeleteBelow(Folder, Number); }
            catch (Exception error) when (IndexDbFiles.IsIo(error)) { return; }
            if (left == 0) leftoverRetry?.Dispose();
        }
        finally { Monitor.Exit(shutdownGate); }
    }

    internal bool Shutdown(TimeSpan limit, bool keepLock = false)
    {
        lock (shutdownGate)
        {
            if (shutdownDone) return released;
            shutdownDone = true;
            leftoverRetry?.Dispose();
            var started = Stopwatch.GetTimestamp();
            TimeSpan Left() => limit - Stopwatch.GetElapsedTime(started);
            var dropMarks = DeleteOnClose;
            lock (writeGate)
            {
                // Under the gate, so the writer never takes a mark between the flag and the drop below.
                closing = true;
                // A pending delete: the marks belong to the file being deleted.
                if (dropMarks) while (queues[(int)IndexDbWork.Mark].TryDequeue(out var skipped)) skipped.Fail(new IndexDbException(IndexDbFailure.Closed, "The saved index is being cleared."));
                Monitor.PulseAll(writeGate);
            }
            // 1. Reader statements in flight. An interrupt landing between a slice's closing check and its first step does
            // nothing, so it repeats every 10 ms until every reader slice has ended. The writer is interrupted only while its
            // item is a checkpoint or a vacuum step, the same way (InterruptWriterLocked).
            var graceEnd = Stopwatch.GetTimestamp() + (long)(WriterGrace.TotalSeconds * Stopwatch.Frequency);
            Item? running;
            lock (writeGate) running = current;
            while (Volatile.Read(ref readersInFlight) > 0 && Left() > TimeSpan.Zero)
            {
                foreach (var pool in readers) foreach (var reader in pool) Interrupt(reader);
                lock (writeGate)
                {
                    InterruptWriterLocked(running, graceEnd);
                    if (readersInFlight > 0) Monitor.Wait(writeGate, TimeSpan.FromMilliseconds(10));
                }
            }
            // 2. The writer's current transaction finishes (each is a short slice); past the grace it is interrupted, rolls
            // back and is left to the next open. 3. The queued marks commit as the writer drains them, then it stops.
            lock (writeGate)
            {
                stopping = true;
                Monitor.PulseAll(writeGate);
                while ((current is not null || queues[(int)IndexDbWork.Mark].Count > 0) && Left() > TimeSpan.Zero)
                {
                    InterruptWriterLocked(running, graceEnd);
                    Monitor.Wait(writeGate, TimeSpan.FromMilliseconds(10));
                }
            }
            var writerDone = writerThread.ThreadState == System.Threading.ThreadState.Unstarted || writerThread.Join(Max(Left(), TimeSpan.Zero));
            if (!writerDone || Volatile.Read(ref readersInFlight) > 0)
            {
                // Something is stuck past the limit: keep the lock, which the OS releases at exit; the next open recovers.
                counter.Detach(reservation);
                // A Clear can't delete a file still open, but its marker needs no connection closed: the next open starts above.
                if (DeleteOnClose) IndexDbFiles.CreateEmpty(System.IO.Path.Combine(Folder, IndexDbFiles.Database(Number + 1) + "-journal"));
                // Nothing has the damaged copy open: it goes even when this file can't.
                if (DeleteOnClose && !MoveAsideOnClose) DeleteDamagedCopy();
                return released = false;
            }
            // 4. Every connection closes with SQLite's checkpoint on close off, so a full -wal never holds up the close.
            CloseAll();
            counter.Detach(reservation);
            // 5. Only now, since Windows refuses the delete while any connection has the file open.
            // Lower numbers DeleteBelow could not remove go too, or one would be the highest left and reopen as the store. If
            // anything stays, an empty sidecar past this number makes the next open start a new file above them all.
            if (DeleteOnClose && MoveAsideOnClose) IndexDbFiles.MoveDamaged(Folder, Number);
            // A Clear, a key reset or a mode change: no old text outlives it, the damaged copy's included.
            else if (DeleteOnClose) DeleteDamagedCopy();
            if (DeleteOnClose && DeleteForClear() > 0)
                IndexDbFiles.CreateEmpty(System.IO.Path.Combine(Folder, IndexDbFiles.Database(Number + 1) + "-journal"));
            if (keepLock) return released = true;
            if (Left() < TimeSpan.Zero) return released = false;
            // 6. The lock last.
            storeLock.Release();
            return released = true;
        }
    }

    private static TimeSpan Max(TimeSpan a, TimeSpan b) => a > b ? a : b;

    private void DeleteDamagedCopy()
    {
        try { IndexDbFiles.DeleteDamaged(Folder); }
        catch (Exception error) when (IndexDbFiles.IsIo(error)) { }
    }

    // A folder that can't be listed counts as a delete that failed: the marker still goes down and the lock is still let go.
    private int DeleteForClear()
    {
        try { return IndexDbFiles.DeleteBelow(Folder, Number + 1); }
        catch (Exception error) when (IndexDbFiles.IsIo(error)) { return 1; }
    }

    private static void Interrupt(Reader reader)
    {
        lock (reader.Guard)
        {
            if (reader.Closed || !reader.Busy || reader.Connection.Handle is not { } handle) return;
            SQLitePCL.raw.sqlite3_interrupt(handle);
        }
    }

    /// <summary>Why shutdown last interrupted the writer (for the checks), or null.</summary>
    internal string? WriterInterrupted { get; private set; }

    /// <summary>
    /// Under <see cref="writeGate"/>, so the writer can't move on to its next item meanwhile: a checkpoint or vacuum item is
    /// interrupted, and so is the transaction that was running when shutdown began once it passes the grace. Repeated every
    /// 10 ms while the item runs, since one landing before its first step does nothing; SQLite clears the
    /// flag when a statement starts with none active, so a repeat never reaches the next item. Marks drained after are short
    /// items and are never interrupted.
    /// </summary>
    private void InterruptWriterLocked(Item? running, long graceEnd)
    {
        if (current is null) return;
        if (current.Kind is IndexDbWork.Checkpoint or IndexDbWork.Vacuum) InterruptWriter("checkpoint or vacuum");
        else if (ReferenceEquals(current, running) && inTransaction && Stopwatch.GetTimestamp() > graceEnd) InterruptWriter("past the grace");
    }

    private void InterruptWriter(string reason)
    {
        WriterInterrupted = reason;
        lock (writerGuard)
        {
            if (writerClosed || writer.Handle is not { } handle) return;
            SQLitePCL.raw.sqlite3_interrupt(handle);
        }
    }

    private void CloseAll()
    {
        foreach (var pool in readers)
            foreach (var reader in pool)
                lock (reader.Guard)
                {
                    if (reader.Closed) continue;
                    reader.Closed = true;
                    Close(reader.Connection);
                }
        lock (writerGuard)
        {
            if (writerClosed) return;
            writerClosed = true;
            Close(writer);
        }
    }

    private static void Close(SqliteConnection connection)
    {
        try
        {
            if (connection.Handle is { } handle) SQLitePCL.raw.sqlite3_db_config(handle, SqliteDbConfigNoCheckpointOnClose, 1, out _);
        }
        catch (Exception error) when (error is SqliteException or ObjectDisposedException or InvalidOperationException) { }
        try { connection.Dispose(); }
        catch (Exception error) when (error is SqliteException or InvalidOperationException) { }
    }

    public void Dispose() => Shutdown();
}
