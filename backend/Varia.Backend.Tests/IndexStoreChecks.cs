using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Microsoft.Data.Sqlite;
using Varia.Backend.BigQuery;
using Varia.Backend.Protocol;
using Varia.Backend.Search;
using World = Varia.Backend.Tests.IndexFileChecks.World;

namespace Varia.Backend.Tests;

/// <summary>
/// The saved Search Objects index on its SQLite store (docs/object-search.md, Saved index) in a temporary folder: keys and
/// sealing, the unit coordinator's rules, configuration, what a build on the fakes saves, loads and must not, generations and
/// their deferred deletes, the disk limit and the names bound, DDL marks, damage, the modes (encrypted, clear text, no key
/// store, off), Clear, the held-elsewhere and damaged statuses (a file damaged mid-session, and the store given up after a second),
/// a folder lost at configure, a deferred delete the disk refuses, the orphan pass, development builds' files, the use batches,
/// and the K18 points that carry over from the file code. No check sleeps: each waits for the store's own idle signal.
/// </summary>
internal static class IndexStoreChecks
{
    private static readonly byte[] Key = [.. Enumerable.Range(0, 32).Select(at => (byte)(at * 5 + 11))];
    private static readonly byte[] OtherKey = [.. Enumerable.Range(0, 32).Select(at => (byte)(at * 3 + 7))];
    private const string Server = "PRODSQL-DISTINCTIVE\\INST1", Login = "sid:0105000000000005150000004c6f67696e", Database = "Sales";
    private const int MiB = 1024 * 1024;

    public static async Task RunAsync(Action<bool, string> check)
    {
        NoSharedSettings(check);
        Keys(check);
        Names(check);
        Coordinator(check);
        Headers(check);
        Mapping(check);
        Configuration(check);
        await Statuses(check);
        await SqlServerBuild(check);
        await NotSaved(check);
        await Queue(check);
        await Opened(check);
        await Generations(check);
        await Limits(check);
        await Marks(check);
        await Damage(check);
        await DamagedMidSession(check);
        await ClearDuringDamage(check);
        await HeldReads(check);
        await DeleteFailure(check);
        await FolderLost(check);
        await Modes(check);
        await Clear(check);
        await Drops(check);
        foreach (var order in Enum.GetValues<CarriedOrder>()) await CarriedMarks(check, order);
        foreach (var basis in Enum.GetValues<PassBasis>())
        {
            await UnsavedPass(check, basis, secondFirst: false);
            await UnsavedPass(check, basis, secondFirst: true);
        }
        await TrimCarriedHints(check, clearAgain: false);
        await TrimCarriedHints(check, clearAgain: true);
        await LoadedAnnounce(check);
        await StuckClose(check);
        await MarkFailures(check);
        await Opening(check);
        await Uses(check);
        await LoadPoints(check);
        await Mistyped(check);
        await Oversized(check);
        await Replacements(check);
        await SlotBound(check);
        await Paging(check);
        await NamesShare(check);
        await CommitMarks(check);
        await MarkedRows(check);
        await SeedFailures(check);
        await EpochNames(check);
        await HeaderAdmission(check);
        await NamesBlocks(check);
        await LowerLimit(check);
        await Dispatch(check);
        await UseTracking(check);
        await SweepOrderAndHeld(check);
        await SweepTurnsAndRollback(check);
        await PageLimitAndVacuum(check);
        await FlagsAndFreshness(check);
        await CacheRegressions(check);
    }

    // ---- Helpers ----

    private sealed class Folder : IDisposable
    {
        public Folder()
        {
            Root = Directory.CreateTempSubdirectory("varia-index-store-").FullName;
            Path = System.IO.Path.Combine(Root, IndexStoreLimits.FolderName);
        }

        public string Root { get; }
        public string Path { get; }
        public string[] Files => Directory.Exists(Path) ? [.. Directory.GetFiles(Path).Select(System.IO.Path.GetFileName).OfType<string>().Order(StringComparer.Ordinal)] : [];
        public string[] Databases => [.. Files.Where(name => name.StartsWith("index-", StringComparison.Ordinal) && name.EndsWith(".db", StringComparison.Ordinal))];
        public string File(string name) => System.IO.Path.Combine(Path, name);

        /// <summary>The highest store file, read on a connection of the check's own (read-only, never pooled).</summary>
        public T Query<T>(Func<SqliteConnection, T> read)
        {
            var highest = Databases.OrderBy(name => int.Parse(name[6..^3], System.Globalization.CultureInfo.InvariantCulture)).LastOrDefault()
                ?? throw new InvalidOperationException("no store file");
            using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = File(highest), Mode = SqliteOpenMode.ReadOnly, Pooling = false }.ToString());
            connection.Open();
            return read(connection);
        }

        public long Scalar(string sql) => Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = sql;
            return Convert.ToInt64(command.ExecuteScalar() ?? 0L, System.Globalization.CultureInfo.InvariantCulture);
        });

        /// <summary>Units with a current generation.</summary>
        public long Units => Databases.Length == 0 ? 0 : Scalar("SELECT COUNT(*) FROM units WHERE generation IS NOT NULL");
        public long Hints => Databases.Length == 0 ? 0 : Scalar("SELECT COUNT(*) FROM units WHERE generation IS NULL");
        public string[] UnitNames => Databases.Length == 0 ? [] : Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT id FROM units WHERE generation IS NOT NULL";
            using var reader = command.ExecuteReader();
            var names = new List<string>();
            while (reader.Read()) names.Add(Convert.ToHexStringLower((byte[])reader.GetValue(0)));
            return names.ToArray();
        });
        public long Blocks => Databases.Length == 0 ? 0 : Scalar("SELECT (SELECT COUNT(*) FROM parts) + (SELECT COUNT(*) FROM unit_names) + (SELECT COUNT(*) FROM unit_child_names)");

        /// <summary>Every byte the store's files hold now (the database and its sidecars).</summary>
        public byte[] Bytes()
        {
            var all = new List<byte>();
            foreach (var name in Files.Where(name => name.Contains("index-", StringComparison.Ordinal)))
                using (var stream = new FileStream(File(name), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) { var bytes = new byte[stream.Length]; stream.ReadExactly(bytes); all.AddRange(bytes); }
            return [.. all];
        }

        public void Dispose()
        {
            SqliteConnection.ClearAllPools();
            try { Directory.Delete(Root, recursive: true); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        }
    }

    private static IndexStoreConfigureArgs Args(Folder folder, string mode = "encrypted", byte[]? key = null, int limitMiB = IndexStoreLimits.DefaultDiskMiB) =>
        new(mode, folder.Path, limitMiB, mode is "encrypted" or "clearText" ? Convert.ToBase64String(key ?? Key) : null);

    private static async Task<IndexStore> Open(Folder folder, string mode = "encrypted", byte[]? key = null, int limitMiB = IndexStoreLimits.DefaultDiskMiB)
    {
        var store = new IndexStore();
        store.Configure(Args(folder, mode, key, limitMiB));
        await store.Idle();
        return store;
    }

    private static IndexStoreScope Scope(string server = Server, string login = Login) => IndexStoreScope.SqlServer(server, login)!;

    /// <summary>A unit's id as the store makes it under the checks' key (to name its row in the file).</summary>
    private static byte[] UnitIdOf(string database, IndexStoreScope? scope = null, IndexUnitKind kind = IndexUnitKind.Database, string? dataset = null)
    {
        var keys = IndexStoreKeys.From(Key, encrypted: true);
        var scopeId = IndexStoreNames.ScopeId(keys.Names, scope ?? Scope());
        return IndexStoreNames.UnitId(keys.Names, scopeId, kind, database, dataset);
    }

    private static World Connected(IndexStore store, IndexStoreScope? scope = null)
    {
        var world = new World();
        world.Connection.Sink = store.Sink(scope ?? Scope());
        return world;
    }

    /// <summary>A database read numbered as the service numbers one as it begins.</summary>
    private static async Task<DatabaseIndex> Read(IndexStore store, World world, DatabaseIndex? credit = null, int extraTables = 0, string name = Database)
    {
        var number = store.ReadNumber();
        var read = await IndexFileChecks.Database(world, credit: credit, extraTables: extraTables, name: name);
        read.Number = number;
        return read;
    }

    private static bool Holds(byte[] content, string text) =>
        content.AsSpan().IndexOf(Encoding.UTF8.GetBytes(text)) >= 0 || content.AsSpan().IndexOf(Encoding.Unicode.GetBytes(text)) >= 0;

    private static bool Refused(Action configure)
    {
        try { configure(); return false; }
        catch (RequestException error) { return error.Code == "INVALID_PARAMS"; }
    }

    private sealed class Held : IDisposable
    {
        private readonly ManualResetEventSlim entered = new(false), release = new(false);
        private readonly IndexStore store;
        private int armed = 1;

        public Held(IndexStore store)
        {
            this.store = store;
            store.Saving = _ =>
            {
                if (Interlocked.Exchange(ref armed, 0) == 0) return;
                entered.Set();
                release.Wait();
            };
        }

        public void WaitEntered() => entered.Wait();
        public void Release() => release.Set();
        public void Dispose() { release.Set(); store.Saving = null; }
    }

    // ---- Keys and sealing ----

    private static void Keys(Action<bool, string> check)
    {
        var storeId = Enumerable.Range(0, 16).Select(at => (byte)at).ToArray();
        var unit = Enumerable.Range(0, 32).Select(at => (byte)(at + 100)).ToArray();
        var salt = IndexStoreKeys.NewSalt();
        var keys = IndexStoreKeys.From(Key, encrypted: true);
        var other = IndexStoreKeys.From(OtherKey, encrypted: true);
        var payload = Encoding.UTF8.GetBytes("Orders usp_long Nightly");
        var seal = keys.For(storeId, unit, 7, salt);
        var block = seal.SealBlock(IndexSection.Definitions, 3, payload);
        check(block.Length == payload.Length + IndexStoreKeys.TagBytes && !Holds(block, "Orders") && seal.OpenBlock(IndexSection.Definitions, 3, block) is { } opened && opened.SequenceEqual(payload),
            "a block seals under AES-256-GCM (tag only, no clear text) and opens back");
        var moved = new[]
        {
            keys.For(storeId, unit, 7, salt).OpenBlock(IndexSection.Definitions, 4, block),
            keys.For(storeId, unit, 7, salt).OpenBlock(IndexSection.Children, 3, block),
            keys.For(storeId, unit, 8, salt).OpenBlock(IndexSection.Definitions, 3, block),
            keys.For(storeId, [.. unit.Reverse()], 7, salt).OpenBlock(IndexSection.Definitions, 3, block),
            keys.For([.. storeId.Reverse()], unit, 7, salt).OpenBlock(IndexSection.Definitions, 3, block),
            keys.For(storeId, unit, 7, IndexStoreKeys.NewSalt()).OpenBlock(IndexSection.Definitions, 3, block),
            other.For(storeId, unit, 7, salt).OpenBlock(IndexSection.Definitions, 3, block),
            seal.OpenBlock(IndexSection.Definitions, 3, block[..^1]),
            seal.OpenBlock(IndexSection.Definitions, 3, [.. block[..5], (byte)(block[5] ^ 1), .. block[6..]])
        };
        check(moved.All(result => result is null),
            "a block opens only at its own block number, section, generation, unit, store, salt and key, and never cut short or changed");
        var header = seal.SealHeader(payload);
        check(seal.OpenHeader(header) is { } back && back.SequenceEqual(payload) && seal.OpenBlock(IndexSection.Names, 0, header) is null && seal.OpenHeader(seal.SealBlock(IndexSection.Names, 0, payload)) is null,
            "the header seals under its own key and position: it never opens as a block, nor a block as a header");
        check(!keys.KeyCheck(storeId).SequenceEqual(other.KeyCheck(storeId)) && !keys.KeyCheck(storeId).SequenceEqual(keys.KeyCheck([.. storeId.Reverse()]))
            && keys.KeyCheck(storeId).SequenceEqual(IndexStoreKeys.From(Key, encrypted: false).KeyCheck(storeId))
            && keys.Names.SequenceEqual(IndexStoreNames.NameKey(Key)) && !keys.Names.SequenceEqual(keys.Filters),
            "the key check is the store id's HMAC under the key's own subkey, and the names key is the one units were named under before");
        var clear = IndexStoreKeys.From(Key, encrypted: false).For(storeId, unit, 7, salt);
        var plain = clear.SealBlock(IndexSection.Names, 0, payload);
        check(plain.Length == payload.Length + IndexStoreKeys.HashBytes && plain.AsSpan(0, payload.Length).SequenceEqual(payload) && clear.OpenBlock(IndexSection.Names, 0, plain) is not null
            && clear.OpenBlock(IndexSection.Names, 1, plain) is null && clear.OpenBlock(IndexSection.Names, 0, [.. plain[..3], (byte)(plain[3] ^ 1), .. plain[4..]]) is null,
            "unencrypted mode keeps the payload with a SHA-256 of its place and bytes: damage and a moved block are told");
    }

    // ---- The coordinator ----

    private static void Coordinator(Action<bool, string> check)
    {
        // (row, listing, applied, lastMark, droppedAt, version, number, builtOn, bigQuery) -> (accept, insertOnly)
        var cases = new (string What, bool Row, long Listing, long Applied, long Mark, long Dropped, int Version, long Number, int BuiltOn, bool BigQuery, bool Accept, bool InsertOnly)[]
        {
            ("a newer whole read", true, 10, 10, 0, 0, 3, 11, -1, false, true, false),
            ("an older read finishing later", true, 10, 10, 0, 0, 3, 9, -1, false, false, false),
            ("a read at or below the last mark", true, 5, 5, 20, 0, 3, 20, -1, true, false, false),
            ("a read at or below droppedAt", false, 0, 0, 0, 15, 1, 12, -1, false, false, false),
            ("a number-0 read where no row is", false, 0, 0, 0, 0, 0, 0, -1, false, true, true),
            ("a number-0 read over a row", true, 0, 0, 0, 0, 0, 0, -1, false, false, true),
            ("a number-0 read where a mark stands", false, 0, 0, 4, 0, 0, 0, -1, false, false, false),
            ("a number-0 read after a version moved", false, 0, 0, 0, 0, 1, 0, -1, false, false, true),
            ("pass 2 on its pass 1 (same number, current version)", true, 30, 30, 0, 0, 4, 30, 4, true, true, false),
            ("a build on a version that moved", true, 30, 30, 0, 0, 5, 30, 4, false, false, false),
            ("a build whose applied is behind the slot's", true, 30, 40, 0, 0, 4, 35, 4, false, false, false),
            ("a BigQuery read above the listing but not applied", true, 30, 40, 0, 0, 4, 35, -1, true, true, false),
            ("a SQL Server read above the listing but not applied", true, 30, 40, 0, 0, 4, 35, -1, false, false, false)
        };
        foreach (var c in cases)
            check(IndexStore.Accept(c.Row, c.Listing, c.Applied, c.Mark, c.Dropped, c.Version, c.Number, c.BuiltOn, c.BigQuery) == (c.Accept, c.InsertOnly),
                "the coordinator " + (c.Accept ? "accepts " : "refuses ") + c.What);
        check(IndexStore.Accept(false, 9, 9, 0, 0, 3, 0, -1, false, versionHere: 0) == (true, true) && IndexStore.Accept(false, 9, 9, 0, 0, 3, 0, -1, false, versionHere: 1) == (false, true),
            "the coordinator accepts a number-0 read where the slot's versions were all made before its new file, and refuses one after a version moved in it");
        // In a new file every earlier read counts as 0, but a mark or drop carried from the old file is compared with the read's
        // number as taken: one begun after it is saved, one begun before is not.
        check(IndexStore.Accept(false, 9, 9, 5, 0, 3, 0, -1, true, versionHere: 0, begun: 7) == (true, true) && IndexStore.Accept(false, 9, 9, 5, 0, 3, 0, -1, true, versionHere: 0, begun: 5) == (false, false)
            && IndexStore.Accept(false, 9, 9, 0, 5, 3, 0, -1, false, versionHere: 0, begun: 7) == (true, true) && IndexStore.Accept(false, 9, 9, 0, 5, 3, 0, -1, false, versionHere: 0, begun: 4) == (false, false)
            && IndexStore.Accept(false, 9, 9, 5, 0, 3, 0, -1, true, versionHere: 0) == (false, false),
            "the coordinator compares a carried mark or droppedAt with the read's number as taken: a read begun after it is saved into the new file, one begun before (or with no number) is not");
    }

    private static void Headers(Action<bool, string> check)
    {
        var summary = new IndexUnitSummary { Kind = IndexUnitKind.Dataset, Provider = IndexProvider.BigQuery, Objects = 3, NamesEntries = 2, ChildEntries = 1, NamesBytes = 77, ReadAt = new DateTime(2026, 1, 2, 0, 0, 0, DateTimeKind.Utc) };
        var sync = IndexStoreNames.Sync("proj", "ds", [1, 2, 3]);
        var payload = IndexStore.HeaderPayload(summary, sync);
        check(IndexStore.ReadHeaderPayload(payload) is { } read && read.Summary == summary with { Blocks = read.Summary.Blocks, RawBytes = read.Summary.RawBytes } && read.Sync.SequenceEqual(sync)
            && IndexStore.ReadHeaderPayload([2, .. payload[1..]]) is null && IndexStore.ReadHeaderPayload(payload[..10]) is null,
            "a unit's header holds its summary and sync bytes, and one of another version or cut short is not read");
    }

    private static void Mapping(Action<bool, string> check)
    {
        check(IndexStore.LoadProblem(new IndexFileRefused(IndexFileProblem.Budget)) == IndexFileProblem.Budget && IndexStore.LoadProblem(new OperationCanceledException()) == IndexFileProblem.Cancelled
            && IndexStore.LoadProblem(new OutOfMemoryException()) == IndexFileProblem.Limits && IndexStore.LoadProblem(new IndexDbException(IndexDbFailure.Closed, "closed")) == IndexFileProblem.Io
            && IndexStore.LoadProblem(new InvalidCastException()) == IndexFileProblem.Corrupt && IndexStore.LoadProblem(new IndexOutOfRangeException()) == IndexFileProblem.Corrupt,
            "K18 error mapping: a load's failure is a value: a refusal keeps its problem, a stop is Cancelled, memory is Limits, a closed store is I/O, anything else in the content is Corrupt");
    }

    // ---- Configuration ----

    private static void Configuration(Action<bool, string> check)
    {
        using var folder = new Folder();
        var store = new IndexStore();
        var key = Convert.ToBase64String(Key);
        check(store.Status is null && store.Mode is null, "a store main has not configured has no status and saves nothing");
        var hostile = new (string What, IndexStoreConfigureArgs Args)[]
        {
            ("an unknown mode", new("plain", folder.Path, 2048, key)), ("the mode unavailable, which only the store answers", new("unavailable", folder.Path, 2048)),
            ("a relative folder", new("encrypted", IndexStoreLimits.FolderName, 2048, key)), ("a folder of another name", new("encrypted", folder.Root, 2048, key)),
            ("a folder reached through ..", new("encrypted", Path.Combine(folder.Root, "x", "..", IndexStoreLimits.FolderName), 2048, key)),
            ("a folder with a trailing separator", new("encrypted", folder.Path + Path.DirectorySeparatorChar, 2048, key)),
            ("a folder holding a NUL", new("encrypted", folder.Path.Insert(3, "\0"), 2048, key)), ("an empty folder", new("encrypted", "", 2048, key)),
            ("a folder past the limit", new("encrypted", Path.Combine(folder.Root, new string('d', IndexStoreLimits.FolderChars), IndexStoreLimits.FolderName), 2048, key)),
            ("no key for a mode that saves", new("encrypted", folder.Path, 2048)), ("no key for clear text", new("clearText", folder.Path, 2048)),
            ("a key with saving off", new("disabled", folder.Path, 2048, key)), ("a key without a key store", new("noKeyStore", folder.Path, 2048, key)),
            ("a short key", new("encrypted", folder.Path, 2048, Convert.ToBase64String(Key[..31]))), ("a long key", new("encrypted", folder.Path, 2048, Convert.ToBase64String([.. Key, 1]))),
            ("a key that is not base64", new("encrypted", folder.Path, 2048, new string('!', IndexStoreLimits.KeyChars))),
            ("a limit below the least", new("encrypted", folder.Path, IndexStoreLimits.MinDiskMiB - 1, key)), ("a limit above the most", new("encrypted", folder.Path, IndexStoreLimits.MaxDiskMiB + 1, key)),
            ("no limit", new("encrypted", folder.Path, null, key)), ("a negative limit", new("encrypted", folder.Path, -2048, key)),
            ("a key reset with clear text", new("clearText", folder.Path, 2048, key, KeyReset: true)), ("a key reset with saving off", new("disabled", folder.Path, 2048, KeyReset: true)),
            ("a key reset that says false", new("encrypted", folder.Path, 2048, key, KeyReset: false))
        };
        foreach (var (what, args) in hostile)
            check(Refused(() => store.Configure(args)) && store.Status is null && !Directory.Exists(folder.Path), "the store refuses " + what + " before it touches anything");
        var least = store.Configure(new("encrypted", folder.Path, IndexStoreLimits.MinDiskMiB, key));
        check(least is { Mode: "encrypted", Files: 0, Bytes: 0 } && least.LimitBytes == (long)IndexStoreLimits.MinDiskMiB * MiB && folder.Databases.Length == 1
            && store.Configure(new("encrypted", folder.Path, IndexStoreLimits.MaxDiskMiB, key)).LimitBytes == (long)IndexStoreLimits.MaxDiskMiB * MiB && folder.Databases.Length == 1,
            "the store takes its least and its most limit, makes its folder and one database, and a new limit alone opens nothing new");
        check(folder.Scalar("SELECT mode FROM meta") == IndexDb.EncryptedMode && folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT store_id, key_check FROM meta";
            using var row = command.ExecuteReader();
            row.Read();
            return IndexStoreKeys.From(Key, true).KeyCheck((byte[])row.GetValue(0)).SequenceEqual((byte[])row.GetValue(1));
        }), "the file records its mode and the key check of its store id under the key");
        if (!OperatingSystem.IsWindows())
            check(File.GetUnixFileMode(folder.Path) == (UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute), "the store's folder is the user's alone");
        store.Dispose();

        using (var service = new ObjectSearchService(new FreshnessChecks.ProfileHost()))
        {
            var plain = service.Store.Configure(new("encrypted", folder.Path, 2048, key));
            var changes = service.Store.Changes;
            var reset = service.Store.Configure(new("encrypted", folder.Path, 2048, key, KeyReset: true));
            var (id, sql, bigQuery) = (Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), Guid.NewGuid().ToString());
            service.Held(sql).Put(new DatabaseIndex("Sales", ObjectTable.Of([new IndexedObject("table", "dbo", "Orders", "")]), 0, 0, 0));
            service.TrackBigQuery(bigQuery);
            bool?[] Resets() => [service.IndexStatus(new(id)).Status.KeyReset, service.IndexStatus(new(id), bigQuery: true).Status.KeyReset,
                service.IndexStatus(new(sql)).Status.KeyReset, service.IndexStatus(new(bigQuery), bigQuery: true).Status.KeyReset];
            check(plain.KeyReset is null && reset.KeyReset == true && service.Store.Status?.KeyReset == true && service.Store.Changes > changes && Resets().All(value => value == true),
                "a key reset shows in the store's status, moves the memory report, and shows in every index's status");
            service.Store.Configure(new("disabled", folder.Path, 2048));
            check(service.Store.Status?.KeyReset is null && Resets().All(value => value is null), "and says nothing once the store no longer saves under that key");
        }

        using var blocked = new Folder();
        File.WriteAllText(blocked.Path, "a file where the folder should be");
        var onFile = new IndexStore();
        check(onFile.Configure(Args(blocked)).Mode == "unavailable" && onFile.Sink(Scope()) is not null && File.Exists(blocked.Path), "a store whose folder is a file is unavailable, and the file stays");
        onFile.Dispose();
    }

    // ---- Held elsewhere, damaged ----

    private static async Task Statuses(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var first = await Open(folder);
        var second = new IndexStore();
        second.Db.Tune = storeLock => storeLock.WaitLimit = TimeSpan.FromMilliseconds(200);
        var waiting = second.Configure(Args(folder));
        var refusedClear = false;
        try { await second.ClearAsync(); }
        // The holder may be a tool or a hung process, not a closing window: the refusal says only that another process has it.
        catch (RequestException error) { refusedClear = error.Code == "NOT_READY" && error.Message.Contains("another process is using them", StringComparison.Ordinal) && !error.Message.Contains("closing", StringComparison.Ordinal); }
        check(waiting.Mode == "heldElsewhere" && !second.Saves && refusedClear && first.Status is { Mode: "encrypted" },
            "a second process's store, while the first holds the lock, says heldElsewhere, saves nothing, and refuses Clear as a value saying another process is using it");
        var second2 = second.Db.WaitAsync();
        await second2;
        check(second.Status is { Mode: "heldElsewhere" }, "past the wait it is still held elsewhere, and store-less");
        first.EngineForChecks = false;
        check(first.Status is { Mode: "noEngine", Files: 0, Bytes: 0 }, "a saving mode whose SQLite native library did not load says noEngine, with nothing counted");
        first.EngineForChecks = null;
        first.Dispose();
        // The same configuration again (a new disk limit alone) tries the lock at once, not at the next 30 s retry.
        second.Configure(Args(folder, limitMiB: IndexStoreLimits.DefaultDiskMiB + 1));
        await second.WaitAsync(CancellationToken.None);
        await second.Idle();
        check(second.Saves && second.Status is { Mode: "encrypted" }, "a configure that changes only the limit tries the lock again, and opens the store another process let go of");
        second.Dispose();
    }

    // ---- A SQL Server-shaped build on the fakes ----

    private static async Task SqlServerBuild(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);
        var database = await Read(store, world);
        ObjectSearchService.Holding(world.Connection, children: true)(database);
        var server = await IndexFileChecks.Server(world);
        server.Number = store.ReadNumber();
        world.Connection.PutServer(server);
        var agent = await IndexFileChecks.Agent(world);
        agent.Number = store.ReadNumber();
        world.Connection.PutAgent(agent);
        var set = await world.Catalog.AcquireAsync(IndexFileChecks.ResourceKey, _ => IndexFileChecks.ResourceObjects(world));
        world.Connection.PutResource(set);
        await store.Idle();
        var listed = store.List(Scope());
        check(folder.Units == 4 && store.Counts is { Saved: 4, Failed: 0 } && store.Status is { Mode: "encrypted", Files: 4 } status
            && status.Bytes == folder.Scalar("SELECT SUM(stored_bytes) FROM units"),
            "a build's database, server objects, Agent objects and shared resource set are each a unit of their own, and the status counts them");
        check(listed.Count == 3 && listed.Select(unit => (unit.Kind, unit.Database, unit.Dataset)).Order().SequenceEqual(new (IndexUnitKind, string, string?)[]
            { (IndexUnitKind.Database, Database, null), (IndexUnitKind.Server, ObjectSearchService.ServerScope, null), (IndexUnitKind.Agent, "msdb", null) }.Order())
            && listed.All(unit => unit.Header is { Encrypted: true, Definitions: true, Children: true } && unit.Sync.Length == 0 && unit.FileBytes > 0)
            && listed.Single(unit => unit.Kind == IndexUnitKind.Database).Header.Objects == database.Table.Count,
            "a connection's saved units are listed by their sealed headers: kind, names, what each holds");
        var again = new World();
        var equal = true;
        foreach (var (kind, original) in new[] { (IndexUnitKind.Database, database), (IndexUnitKind.Server, server), (IndexUnitKind.Agent, agent) })
        {
            var loaded = store.Load(listed.Single(item => item.Kind == kind), again.Connection, again.Limits, again.Pool);
            equal &= loaded.Problem == IndexFileProblem.None && loaded.Value is { } read && IndexFileChecks.Dump(read) == IndexFileChecks.Dump(original) && read.Version == 1;
            if (loaded.Value is { } held) again.Hold(held, kind);
        }
        var resource = store.LoadResource(IndexFileChecks.ResourceKey, long.MaxValue);
        equal &= resource.Value is { } loadedSet && loadedSet.Key == IndexFileChecks.ResourceKey && IndexFileChecks.Dump(loadedSet.Read.Table) == IndexFileChecks.Dump(set.Table);
        check(equal, "each saved unit loads back whole and equal to the read that was saved, as the slot's current version");
        var savedSoFar = store.Counts.Saved;
        await store.Idle();
        check(store.Counts.Saved == savedSoFar && again.Connection.Held.All(read => !read.SaveWhenHeld), "holding a loaded unit does not save it again");
        check(store.Find(Scope(), IndexUnitKind.Database, Database) is { Kind: IndexUnitKind.Database } && store.Find(Scope(), IndexUnitKind.Database, "sales") is null
            && store.Find(Scope("OTHERSQL"), IndexUnitKind.Database, Database) is null && store.List(Scope(login: "sid:0199")).Count == 0
            && store.LoadResource(IndexFileChecks.ResourceKey with { Checksum = 7 }, long.MaxValue).Value is null,
            "another server or login finds none of it, and a unit is found by its own names only");
        var bytes = folder.Bytes();
        var distinctive = new[] { "usp_long", "trg_logon", "Nightly", "sp_who", "Orders", "PRODSQL", "DISTINCTIVE", "Sales", "msdb", "0105000000000005150000004c6f67696e" };
        check(bytes.Length > 0 && distinctive.All(text => !Holds(bytes, text)), "no store file holds an object's, a database's, the server's or the login's name in UTF-8 or UTF-16");

        // A rebuild saves a new generation and the old one's blocks go.
        var blocksBefore = folder.Blocks;
        var generationBefore = folder.Scalar("SELECT MAX(generation) FROM units");
        var rebuilt = await Read(store, world, credit: database);
        ObjectSearchService.Holding(world.Connection, children: true)(rebuilt);
        await store.Idle();
        check(folder.Units == 4 && folder.Scalar("SELECT MAX(generation) FROM units") > generationBefore && folder.Blocks == blocksBefore && rebuilt.Version == 2,
            "a rebuild saves a new generation in place, and the old generation's blocks are deleted after the swap");
        // An older read, finishing after the newer one, is not saved over it.
        var older = await IndexFileChecks.Database(world, credit: rebuilt);
        older.Number = rebuilt.Number - 1;
        var skipped = store.Counts.Skipped;
        store.Save(Scope(), IndexUnitKind.Database, older);
        await store.Idle();
        check(store.Counts.Skipped == skipped + 1 && store.Find(Scope(), IndexUnitKind.Database, Database) is { } still && still.Header.ReadAt == rebuilt.ReadAt,
            "a read begun before the one saved is not saved over it");
        // A database the listing no longer names is dropped; a disconnect keeps what was saved.
        world.Connection.Keep(new HashSet<string>(StringComparer.Ordinal));
        await store.Idle();
        check(folder.Units == 3 && store.Find(Scope(), IndexUnitKind.Database, Database) is null && store.Status is { Files: 3 }, "a database the server no longer lists has its row deleted");
        world.Connection.Dispose();
        await store.Idle();
        check(folder.Units == 3 && store.List(Scope()).Count == 2, "a disconnect deletes nothing that was saved");
        again.Connection.Dispose();
    }

    // ---- Generations, number-0 reads, the belt ----

    private static async Task Generations(Action<bool, string> check)
    {
        using var folder = new Folder();
        // A read taken before the store was configured counts as number 0: saved only where the unit has no row.
        var early = new IndexStore();
        var world = new World();
        var first = await IndexFileChecks.Database(world);
        first.Number = early.ReadNumber();
        early.Configure(Args(folder));
        await early.Idle();
        early.Save(Scope(), IndexUnitKind.Database, first);
        await early.Idle();
        var second = await IndexFileChecks.Database(world, credit: first, extraTables: 1);
        early.Save(Scope(), IndexUnitKind.Database, second);
        await early.Idle();
        check(folder.Units == 1 && early.Find(Scope(), IndexUnitKind.Database, Database)!.Header.Objects == first.Table.Count && early.Counts.Skipped == 1,
            "a number-0 read is saved where the unit has no row, and a second number-0 read is not saved over it");
        early.Dispose();

        // A BigQuery pass 2 on its pass 1: the same number, accepted because it is built on the version pass 1 was saved as
        // (read on the writer, so a pass 2 made before pass 1's save landed still counts); the same number on nothing is not.
        using var other = new Folder();
        using var store = await Open(other);
        var scope = IndexStoreScope.BigQuery("bigquery:user:passes@example.com")!;
        var bq = Connected(store, scope);
        var entries = IndexFileChecks.DatasetEntries();
        var seen = store.StaleSeq;
        DatabaseIndex Pass()
        {
            var read = IndexFileChecks.Dataset(bq, entries);
            return new DatabaseIndex("proj", read.Table, read.Bytes, read.Modules, read.Cut) { Dataset = "ds", Facts = read.Facts, StaleSeen = seen };
        }
        var pass1 = Pass();
        var pass2 = Pass();
        pass2.BuiltOn = pass1.VersionCell;
        store.Save(scope, IndexUnitKind.Dataset, pass1);
        await store.Idle();
        var saved = store.Counts.Saved;
        store.Save(scope, IndexUnitKind.Dataset, pass2);
        await store.Idle();
        check(pass1.Version == 1 && store.Counts.Saved == saved + 1 && pass2.Version == 2, "a pass 2 built on its pass 1 is saved over it at the same number");
        var stray = Pass();
        var skipped = store.Counts.Skipped;
        store.Save(scope, IndexUnitKind.Dataset, stray);
        await store.Idle();
        check(store.Counts.Skipped == skipped + 1 && stray.Version == -1, "a read of the same number built on no saved version is not saved over it");
        bq.Connection.Dispose();
    }

    // ---- The disk limit and the names bound ----

    private static async Task Limits(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder, limitMiB: IndexStoreLimits.MinDiskMiB);
        var world = Connected(store);
        var small = await Read(store, world);
        world.Connection.Put(small);
        await store.Idle();
        check(folder.Units == 1, "a unit inside the limit is saved");
        // Past the limit: the save is refused, the row becomes a hint row with the flag, and the unit stays in memory.
        store.LimitForChecks = folder.Scalar("SELECT SUM(stored_bytes) FROM units") * 3 / 2;
        // A smaller read begun before the refused one, finishing after it (rule 7 below).
        var older = await Read(store, world, credit: small);
        var huge = await Read(store, world, credit: small, extraTables: 2_000);
        world.Connection.Put(huge);
        await store.Idle();
        var hint = folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT generation IS NULL, too_large, last_bytes > 0 FROM units";
            using var row = command.ExecuteReader();
            return row.Read() ? (row.GetInt64(0), row.GetInt64(1), row.GetInt64(2)) : (0L, 0L, 0L);
        });
        check(store.Counts.Refused == 1 && hint == (1, 1, 1) && folder.Blocks == 0 && world.Connection.Get(Database) is not null && store.Find(Scope(), IndexUnitKind.Database, Database) is null
            && store.Admission == (0, 0),
            "a save past the disk limit is refused: its row becomes a too-large hint row, no older generation stays to load, its blocks go, and the unit stays whole in memory");
        // A refused save still moves the slot: a read begun before it is not saved over its hint row, and the row keeps the
        // refused read's numbers, so a restart seeds the slot from them.
        var skipped = store.Counts.Skipped;
        store.Save(Scope(), IndexUnitKind.Database, older);
        await store.Idle();
        var moved = folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT listing_seq, applied FROM units";
            using var row = command.ExecuteReader();
            return row.Read() ? (row.GetInt64(0), row.GetInt64(1)) : (0L, 0L);
        });
        check(older.Number < huge.Number && store.Counts.Skipped == skipped + 1 && folder.Units == 0 && moved == (huge.Number, huge.Number),
            $"a refused save moves the slot: an older read finishing after it is not saved, and the hint row keeps the refused read's numbers ({moved})");
        // While too_large stands, an ordinary save is skipped without rewriting the unit; growing the disk limit clears too_large.
        var skippedTooLarge = store.Counts.Skipped;
        var ordinary = await Read(store, world, credit: huge);
        world.Connection.Put(ordinary);
        await store.Idle();
        check(store.Counts.Skipped == skippedTooLarge + 1 && store.Counts.Refused == 1, "an ordinary save of a too_large-flagged unit is skipped without rewriting it");
        store.LimitForChecks = 1024 * 1024;
        await store.Idle();
        check(folder.Scalar("SELECT too_large FROM units") == 0, "growing the disk limit clears the too_large flag");
        // Names above startup's bound: refused with a flag of its own.
        var bound = store.NamesBound;
        store.NamesBound = 16;
        try
        {
            var next = await Read(store, world, credit: ordinary);
            world.Connection.Put(next);
            await store.Idle();
            check(folder.Scalar("SELECT names_too_large FROM units") == 1 && folder.Units == 0 && store.Counts.Refused == 2, "a unit whose names exceed startup's bound is refused with names_too_large");
        }
        finally { store.NamesBound = bound; }
        world.Connection.Dispose();
    }

    // ---- DDL marks ----

    private static async Task Marks(Action<bool, string> check)
    {
        using var folder = new Folder();
        const string Principal = "bigquery:user:indexer-distinctive@example.com";
        var scope = IndexStoreScope.BigQuery(Principal)!;
        using var store = await Open(folder);
        var world = Connected(store, scope);
        var entries = IndexFileChecks.DatasetEntries();
        DatabaseIndex Dataset(string project, string dataset)
        {
            var seen = store.StaleSeq;
            var read = IndexFileChecks.Dataset(world, entries);
            return new DatabaseIndex(project, read.Table, read.Bytes, read.Modules, read.Cut) { Dataset = dataset, Facts = read.Facts, StaleSeen = seen };
        }
        var begun = Dataset("proj", "ds");
        store.Save(scope, IndexUnitKind.Dataset, Dataset("proj", "other"));
        store.Save(scope, IndexUnitKind.Dataset, Dataset("proj2", "ds"));
        await store.Idle();
        store.MarkStale(scope, "proj", "ds");
        store.Save(scope, IndexUnitKind.Dataset, begun);
        await store.Idle();
        check(folder.Units == 2 && folder.Hints == 1 && folder.Scalar("SELECT MAX(last_mark) FROM units") > 0 && store.Find(scope, IndexUnitKind.Dataset, "proj", "ds") is null,
            "a DDL mark leaves a hint row with its number, and a read begun before it is not saved");
        // D13: whole-project marks keep stored rows and cold parts (Spread re-lists datasets in Relist instead of dropping them).
        store.MarkStale(scope, "proj", null);
        await store.Idle();
        check(folder.Units == 2 && store.Find(scope, IndexUnitKind.Dataset, "proj", "other") is not null && store.Find(scope, IndexUnitKind.Dataset, "proj2", "ds") is not null,
            "a whole project's mark keeps its datasets' stored rows and cold parts (D13)");
        var after = Dataset("proj", "ds");
        store.Save(scope, IndexUnitKind.Dataset, after);
        await store.Idle();
        check(store.Find(scope, IndexUnitKind.Dataset, "proj", "ds") is not null, "a read begun after the mark is saved");
        store.Dispose();

        // A mark made before the store opened is remembered and written once it opens.
        var later = new IndexStore();
        later.MarkStale(scope, "proj2", "ds");
        later.Configure(Args(folder));
        await later.Idle();
        check(later.Find(scope, IndexUnitKind.Dataset, "proj2", "ds") is null && later.Find(scope, IndexUnitKind.Dataset, "proj", "ds") is not null,
            "a mark made before the store was configured is written when it opens");
        later.Dispose();

        // A dataset mark still queued at shutdown (the writer busy) is written by the closing store.
        using (var closing = await Open(folder))
        {
            DatabaseIndex Begun(string project, string dataset)
            {
                var seen = closing.StaleSeq;
                var read = IndexFileChecks.Dataset(world, entries);
                return new DatabaseIndex(project, read.Table, read.Bytes, read.Modules, read.Cut) { Dataset = dataset, Facts = read.Facts, StaleSeen = seen };
            }
            using var held = new Held(closing);
            closing.Save(scope, IndexUnitKind.Dataset, Begun("proj3", "busy"));
            held.WaitEntered();
            closing.MarkStale(scope, "proj", "ds");
            closing.BeginShutdown();
            held.Release();
        }
        using (var reopened = await Open(folder))
            check(reopened.Find(scope, IndexUnitKind.Dataset, "proj", "ds") is null && folder.Hints >= 2,
                "a dataset mark still queued at shutdown is written before the store closes, so the next session does not load it");
        world.Connection.Dispose();
    }

    // ---- Damage ----

    private static async Task Damage(Action<bool, string> check)
    {
        using var folder = new Folder();
        using (var store = await Open(folder))
        {
            var world = Connected(store);
            world.Connection.Put(await Read(store, world));
            await store.Idle();
            world.Connection.Dispose();
        }
        // A block changed on disk fails its tag: the load answers Corrupt, and the row becomes a hint row.
        var path = folder.File(folder.Databases.Single());
        using (var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString()))
        {
            connection.Open();
            using var command = connection.CreateCommand();
            command.CommandText = "UPDATE parts SET block = zeroblob(length(block)) WHERE rowid = (SELECT MIN(rowid) FROM parts); UPDATE unit_names SET block = zeroblob(length(block))";
            command.ExecuteNonQuery();
        }
        using (var store = await Open(folder))
        {
            var again = new World();
            var unit = store.Find(Scope(), IndexUnitKind.Database, Database);
            var loaded = unit is null ? default : store.Load(unit, again.Connection, again.Limits, again.Pool);
            await store.Idle();
            check(unit is not null && loaded.Value is null && loaded.Problem == IndexFileProblem.Corrupt && folder.Hints == 1 && folder.Units == 0 && store.Counts.Damaged == 1 && again.Empty,
                "a block failing authentication fails the load as Corrupt, gives back everything it took, and turns the row into a hint row");
        }

        // The damage's hint row still queued at shutdown (the writer busy) is written by the closing store, so the next session
        // neither lists nor loads the damaged generation again.
        using var queued = new Folder();
        using (var store = await Open(queued))
        {
            var world = Connected(store);
            world.Connection.Put(await Read(store, world));
            await store.Idle();
            world.Connection.Dispose();
        }
        using (var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = queued.File(queued.Databases.Single()), Pooling = false }.ToString()))
        {
            connection.Open();
            using var command = connection.CreateCommand();
            command.CommandText = "UPDATE parts SET block = zeroblob(length(block)) WHERE rowid = (SELECT MIN(rowid) FROM parts); UPDATE unit_names SET block = zeroblob(length(block))";
            command.ExecuteNonQuery();
        }
        using (var closing = await Open(queued))
        {
            var world = new World();
            using var held = new Held(closing);
            closing.Save(Scope(), IndexUnitKind.Database, Numbered(closing, await IndexFileChecks.Database(world, name: "Busy")));
            held.WaitEntered();
            var unit = closing.Find(Scope(), IndexUnitKind.Database, Database);
            var loaded = unit is null ? default : closing.Load(unit, world.Connection, world.Limits, world.Pool);
            check(unit is not null && loaded.Problem == IndexFileProblem.Corrupt && queued.Hints == 0, "the damage's hint row waits behind the busy writer");
            closing.BeginShutdown();
            held.Release();
        }
        check(queued.Hints == 1 && queued.Units == 0, "a damage hint row still queued at shutdown is written before the store closes");
    }

    // ---- Modes ----

    private static async Task Modes(Action<bool, string> check)
    {
        using var folder = new Folder();
        using (var store = await Open(folder, "clearText"))
        {
            var world = Connected(store);
            world.Connection.Put(await Read(store, world));
            await store.Idle();
            check(folder.Scalar("SELECT mode FROM meta") == IndexDb.ClearTextMode && folder.Units == 1 && store.Status is { Mode: "clearText", Files: 1 },
                "clear text by choice saves into a clear-text file");
            // Switching to encrypted is a mode change: the clear-text file goes and a new one is made.
            store.Configure(Args(folder));
            await store.Idle();
            check(folder.Databases.SequenceEqual(["index-1.db"]) && folder.Scalar("SELECT mode FROM meta") == IndexDb.EncryptedMode && folder.Units == 0,
                "turning encryption on deletes the clear-text file and makes the next one");
            world.Connection.Put(await Read(store, world, credit: world.Connection.Get(Database)));
            await store.Idle();
            // No key store keeps the encrypted file as it is.
            store.Configure(Args(folder, "noKeyStore"));
            await store.Idle();
            check(store.Status is { Mode: "noKeyStore" } && !store.Saves && folder.Databases.SequenceEqual(["index-1.db"]) && folder.Units == 1,
                "without a key store an encrypted file is kept untouched, and nothing saves");
            store.Configure(Args(folder));
            await store.Idle();
            check(store.Saves && folder.Units == 1 && store.Find(Scope(), IndexUnitKind.Database, Database) is not null, "the key store back, the same key opens the kept file again");
            // Another key: the file does not open under it (its key check differs), and the store starts over.
            File.WriteAllBytes(folder.File(IndexDbFiles.Damaged), [1, 2, 3]);
            store.Configure(Args(folder, key: OtherKey));
            await store.Idle();
            check(folder.Databases.SequenceEqual(["index-2.db"]) && folder.Units == 0 && store.Find(Scope(), IndexUnitKind.Database, Database) is null && !File.Exists(folder.File(IndexDbFiles.Damaged)),
                "a new key starts the store over in the next file, and the old file and the damaged copy are deleted");
            world.Connection.Dispose();
        }
        // A key or mode that differs found at open (a key reset at launch) starts over, and deletes the damaged copy too.
        File.WriteAllBytes(folder.File(IndexDbFiles.Damaged), [1, 2, 3]);
        using (var store = await Open(folder))
            check(store.Saves && folder.Databases.SequenceEqual(["index-3.db"]) && !File.Exists(folder.File(IndexDbFiles.Damaged)),
                "a file under another key met at open starts the store over in the next file, and the damaged copy is deleted with it");
        // A clear-text file under no key store is deleted.
        using (var store = await Open(folder, "clearText"))
        {
            var world = Connected(store);
            world.Connection.Put(await Read(store, world));
            await store.Idle();
            world.Connection.Dispose();
        }
        using (var store = await Open(folder, "noKeyStore"))
            check(folder.Databases.Length == 0, "without a key store a clear-text file is deleted");
        // Saving off deletes every store file and the damaged copy, at the turn-off and again at Dispose.
        using (var store = await Open(folder))
        {
            File.WriteAllBytes(folder.File(IndexDbFiles.Damaged), [1, 2, 3]);
            store.Configure(Args(folder, "disabled"));
            await store.Idle();
            check(folder.Databases.Length == 0 && !File.Exists(folder.File(IndexDbFiles.Damaged)) && store.Status is { Mode: "disabled" }, "turning saving off deletes the store's files and the damaged copy");
            File.WriteAllBytes(folder.File("index-9.db"), [1, 2, 3]);
        }
        check(!File.Exists(folder.File("index-9.db")), "with saving off, Dispose sweeps a store file left behind");
    }

    // ---- Clear ----

    private static async Task Clear(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);
        world.Connection.Put(await Read(store, world));
        await store.Idle();
        var reannounced = 0;
        store.Opened = () => Interlocked.Increment(ref reannounced);
        File.WriteAllBytes(folder.File(IndexDbFiles.Damaged), [1, 2, 3]);
        File.WriteAllBytes(folder.File(IndexDbFiles.Damaged + "-wal"), [1, 2, 3]);
        var cleared = await store.ClearAsync();
        await store.Idle();
        check(cleared is { Files: 1, Kept: 0 } && cleared.Bytes > 0 && folder.Databases.SequenceEqual(["index-1.db"]) && folder.Units == 0 && store.Status is { Files: 0, Bytes: 0 } && reannounced == 0
            && world.Connection.Get(Database) is not null && !folder.Files.Any(name => name.StartsWith(IndexDbFiles.Damaged, StringComparison.Ordinal)),
            "Clear deletes the file and the damaged copy and makes the next one, keeps what is in memory, and announces nothing again");
        world.Connection.Put(await Read(store, world, credit: world.Connection.Get(Database)));
        await store.Idle();
        check(folder.Units == 1, "the next build saves again");

        // A configuration that comes in after a Clear left the gate but before its host call is the latest word: the Clear's
        // earlier options never reach the host after it.
        store.Clearing = () => store.Configure(Args(folder, key: OtherKey));
        await store.ClearAsync();
        store.Clearing = null;
        await store.Idle();
        // That configuration's open is its own, not the Clear's quiet reopen: it announces the held reads.
        check(Until(() => Volatile.Read(ref reannounced) == 1, 10_000), "the open of a configuration that superseded a Clear announces the held reads");
        world.Connection.Put(await Read(store, world, credit: world.Connection.Get(Database)));
        await store.Idle();
        check(store.Saves && folder.Units == 1 && folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT store_id, key_check FROM meta";
            using var row = command.ExecuteReader();
            row.Read();
            return IndexStoreKeys.From(OtherKey, true).KeyCheck((byte[])row.GetValue(0)).SequenceEqual((byte[])row.GetValue(1));
        }), "a new key that comes in during a Clear leaves the store open under the new key, never the Clear's old one");
        store.Clearing = () => store.Configure(Args(folder, "disabled"));
        await store.ClearAsync();
        store.Clearing = null;
        await store.Idle();
        using (var other = new IndexDbLock(folder.Path))
            check(store.Status is { Mode: "disabled" } && folder.Databases.Length == 0 && other.TryAcquire(),
                "saving turned off during a Clear leaves no store file and no lock held");
        world.Connection.Dispose();
    }

    // ---- A mark whose write fails ----

    private static async Task MarkFailures(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var scope = IndexStoreScope.BigQuery("bigquery:user:failing@example.com")!;
        var world = Connected(store, scope);
        var entries = IndexFileChecks.DatasetEntries();
        void Save(string dataset)
        {
            var seen = store.StaleSeq;
            var read = IndexFileChecks.Dataset(world, entries);
            store.Save(scope, IndexUnitKind.Dataset, new DatabaseIndex("proj", read.Table, read.Bytes, read.Modules, read.Cut) { Dataset = dataset, Facts = read.Facts, StaleSeen = seen });
        }
        Save("once");
        Save("always");
        await store.Idle();
        // One failed write (an I/O error, a full disk, busy past its retries) is written again.
        var failures = 1;
        store.Marking = _ => { if (Interlocked.Decrement(ref failures) >= 0) throw new IndexDbException(IndexDbFailure.Io, "failing for the check"); };
        store.MarkStale(scope, "proj", "once");
        await store.Idle();
        check(store.Counts.Failed == 1 && folder.Hints == 1 && store.Find(scope, IndexUnitKind.Dataset, "proj", "once") is null && store.Status is { Mode: "encrypted" },
            "a mark whose write fails once is queued again and written: its hint row stands");
        // One that keeps failing gives the store up for the session, as a failed counter reservation does.
        store.Marking = _ => throw new IndexDbException(IndexDbFailure.Io, "failing for the check");
        store.MarkStale(scope, "proj", "always");
        await store.Idle();
        var gaveUp = Until(() => store.Status is { Mode: "damaged" }, 10_000);
        store.Marking = null;
        check(gaveUp && store.Db.State == IndexDbHostState.GivenUp && store.Counts.Failed == 1 + 1 + IndexStore.MarkAttempts,
            "a mark that fails its retries gives the store up for the session, and the status says damaged (off until a restart), not a folder problem");
        // Its database is still open, but the store is store-less now: the generation the lost mark marks is neither found nor listed.
        check(gaveUp && folder.Units == 1 && !store.Saves && store.Find(scope, IndexUnitKind.Dataset, "proj", "always") is null
            && store.List(scope, out _).Count == 0,
            "a store given up for a mark it could not write stops serving reads: the unit the mark marks is neither found nor listed");
        world.Connection.Dispose();
    }

    // ---- Drops and marks across a new file ----

    private static async Task Drops(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);
        var first = await Read(store, world);
        world.Connection.Put(first);
        await store.Idle();
        // A read begun before its database left the listing, finishing after the drop was written, is not saved over the drop.
        var slow = await Read(store, world, credit: first);
        world.Connection.Keep(new HashSet<string>(StringComparer.Ordinal));
        await store.Idle();
        var skipped = store.Counts.Skipped;
        store.Save(Scope(), IndexUnitKind.Database, slow);
        await store.Idle();
        check(store.Counts.Skipped == skipped + 1 && folder.Units == 0 && folder.Hints == 0 && store.Find(Scope(), IndexUnitKind.Database, Database) is null,
            "a read begun before its unit was dropped is not saved after the drop, so a dropped database never comes back");
        var laterRead = await Read(store, world);
        // The slots outlive a new file: after a Clear the same read is still not saved into it.
        await store.ClearAsync();
        await store.Idle();
        store.Save(Scope(), IndexUnitKind.Database, slow);
        await store.Idle();
        check(store.Counts.Skipped == skipped + 2 && folder.Units == 0 && store.Find(Scope(), IndexUnitKind.Database, Database) is null,
            "a slot keeps its droppedAt across a Clear: a read begun before the drop is not saved into the new file");
        // A read begun after the drop and before the Clear counts as number 0 in the new file, but the drop is compared with its
        // number as taken: it is saved.
        store.Save(Scope(), IndexUnitKind.Database, laterRead);
        await store.Idle();
        check(store.Find(Scope(), IndexUnitKind.Database, Database) is not null,
            "a read begun after a drop is saved into a new file: the carried droppedAt is compared with the read's number as taken");
        world.Connection.Dispose();

        // A read begun before a drop whose save comes while the deletion still waits for the writer never takes the deletion's
        // place: the deletion is written and the read is not saved.
        var busy = Connected(store);
        var queuedGone = await Read(store, busy, name: "QueuedGone");
        busy.Connection.Put(queuedGone);
        await store.Idle();
        var beforeDrop = await Read(store, busy, credit: queuedGone, name: "QueuedGone");
        using (var held = new Held(store))
        {
            store.Save(Scope(), IndexUnitKind.Database, Numbered(store, await IndexFileChecks.Database(busy, name: "Busy")));
            held.WaitEntered();
            store.Drop(Scope(), IndexUnitKind.Database, "QueuedGone", null);
            store.Save(Scope(), IndexUnitKind.Database, beforeDrop);
            held.Release();
            await store.Idle();
        }
        check(store.Find(Scope(), IndexUnitKind.Database, "QueuedGone") is null && store.Find(Scope(), IndexUnitKind.Database, "Busy") is not null,
            "a read begun before a drop, saved while the deletion waits behind the writer, does not replace the deletion: the unit's row goes and the read is not saved");
        // A drop still waiting for the writer when a new file is made is in the slot already: a read begun before it is not saved there.
        var pendingGone = await Read(store, busy, name: "PendingGone");
        busy.Connection.Put(pendingGone);
        await store.Idle();
        var beforePending = await Read(store, busy, credit: pendingGone, name: "PendingGone");
        using (var held = new Held(store))
        {
            store.Save(Scope(), IndexUnitKind.Database, Numbered(store, await IndexFileChecks.Database(busy, name: "Busy", extraTables: 1)));
            held.WaitEntered();
            store.Drop(Scope(), IndexUnitKind.Database, "PendingGone", null);
            await store.ClearAsync();
            held.Release();
            await store.Idle();
        }
        store.Save(Scope(), IndexUnitKind.Database, beforePending);
        await store.Idle();
        check(store.Find(Scope(), IndexUnitKind.Database, "PendingGone") is null,
            "a drop still queued when a Clear makes a new file keeps its number in the slot: a read begun before it is not saved into the new file");
        busy.Connection.Dispose();

        // A BigQuery mark outlives a new file: the new file gets a hint row for it.
        var scope = IndexStoreScope.BigQuery("bigquery:user:carried@example.com")!;
        var bq = Connected(store, scope);
        var entries = IndexFileChecks.DatasetEntries();
        var seen = store.StaleSeq;
        var read = IndexFileChecks.Dataset(bq, entries);
        store.Save(scope, IndexUnitKind.Dataset, new DatabaseIndex("proj", read.Table, read.Bytes, read.Modules, read.Cut) { Dataset = "ds", Facts = read.Facts, StaleSeen = seen });
        await store.Idle();
        store.MarkStale(scope, "proj", "ds");
        await store.Idle();
        var marked = folder.Scalar("SELECT MAX(last_mark) FROM units");
        await store.ClearAsync();
        await store.Idle();
        check(marked > 0 && folder.Hints == 1 && folder.Scalar("SELECT MAX(last_mark) FROM units") == marked,
            "a Clear's new file gets a hint row for each slot's DDL mark, with its number");
        bq.Connection.Dispose();
    }

    private static async Task<ApplySaveOutcome> Announce(IndexStore store, IndexStoreScope scope, DatabaseIndex read)
    {
        var outcome = new TaskCompletionSource<ApplySaveOutcome>(TaskCreationOptions.RunContinuationsAsynchronously);
        store.Save(scope, IndexUnitKind.Dataset, read, announced: true, outcome: outcome);
        await store.Idle();
        return await outcome.Task.WaitAsync(TimeSpan.FromSeconds(20));
    }

    // The open's sweep precedes every carried hint. Holding it lets both announcements reach the queue
    // before the writer takes either one. Without a callback, wait for the hints to commit instead.
    private static async Task ReplaceDamaged(IndexStore store, Action? duringSweep = null)
    {
        var opened = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var sweeping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var release = new ManualResetEventSlim(false);
        store.Opened = () => opened.TrySetResult();
        if (duringSweep is not null) store.Sweeping = () => { sweeping.TrySetResult(); release.Wait(); };
        try
        {
            await Corrupt(store.Db.Db!);
            await opened.Task.WaitAsync(TimeSpan.FromSeconds(20));
            if (duringSweep is not null)
            {
                await sweeping.Task.WaitAsync(TimeSpan.FromSeconds(20));
                duringSweep();
            }
        }
        finally
        {
            release.Set();
            store.Sweeping = null;
            store.Opened = null;
        }
        await store.Idle();
    }

    private enum CarriedOrder { AfterHint, BeforeHint, CurrentThenOlder, OlderThenCurrent, DroppedDetails, SourceDrop, PendingDrop, DropAtReopen, StaleKey, MarkAtCommit, DropAtCommit }

    private static async Task CarriedMarks(Action<bool, string> check, CarriedOrder order)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var scope = IndexStoreScope.BigQuery("bigquery:user:carried-damage@example.com")!;
        var world = Connected(store, scope);
        var entries = IndexFileChecks.DatasetEntries();
        DatabaseIndex Read() => Dataset(store, world, entries, "proj", "ds");
        var beforeMark = Read();
        store.Save(scope, IndexUnitKind.Dataset, Read());
        await store.Idle();
        store.MarkStale(scope, "proj", "ds");
        await store.Idle();
        var firstPass = Read();
        store.Save(scope, IndexUnitKind.Dataset, firstPass);
        await store.Idle();
        var current = Read();
        current.StaleSeen = firstPass.StaleSeen;
        current.BuiltOn = firstPass.VersionCell;
        var dropped = order == CarriedOrder.DroppedDetails ? store.StaleSeq : 0;
        if (dropped > 0) store.SetCopyDroppedAt(current, dropped);
        store.Save(scope, IndexUnitKind.Dataset, current);
        await store.Idle();
        var mark = folder.Scalar("SELECT MAX(last_mark) FROM units");
        check(firstPass.Version >= 0 && current.Version > firstPass.Version && mark > 0 && current.StaleSeen > mark
            && store.Find(scope, IndexUnitKind.Dataset, "proj", "ds") is not null,
            "both passes of the listing begun after the mark were saved over its hint");
        var saved = store.Counts.Saved;
        Task<ApplySaveOutcome>? older = null, latest = null;
        if (order is CarriedOrder.BeforeHint or CarriedOrder.CurrentThenOlder or CarriedOrder.OlderThenCurrent)
        {
            await ReplaceDamaged(store, () =>
            {
                if (order == CarriedOrder.CurrentThenOlder) latest = Announce(store, scope, current);
                older = Announce(store, scope, firstPass);
                if (order == CarriedOrder.OlderThenCurrent) latest = Announce(store, scope, current);
            });
        }
        else if (order is CarriedOrder.PendingDrop or CarriedOrder.DropAtReopen)
        {
            // The new file can open before Remove runs and changes the slot's version.
            using var held = new Held(store);
            store.Save(scope, IndexUnitKind.Dataset, Dataset(store, world, entries, "proj", "busy"));
            held.WaitEntered();
            if (order == CarriedOrder.PendingDrop)
            {
                store.Drop(scope, IndexUnitKind.Dataset, "proj", "ds");
                await store.ClearAsync();
                held.Release();
                await store.Idle();
            }
            else
            {
                // A pending deletion forces a whole-store mark. It visits no rows in the new file.
                store.Drop(scope, IndexUnitKind.Dataset, "proj", "unrelated");
                store.Replacing = () =>
                {
                    store.Drop(scope, IndexUnitKind.Dataset, "proj", "ds");
                    held.Release();
                };
                await ReplaceDamaged(store);
                store.Replacing = null;
            }
        }
        else await ReplaceDamaged(store);

        if (order is CarriedOrder.MarkAtCommit or CarriedOrder.DropAtCommit)
        {
            var drop = order == CarriedOrder.DropAtCommit;
            store.Committing = _ =>
            {
                if (drop) store.Drop(scope, IndexUnitKind.Dataset, "proj", "ds");
                else store.MarkStale(scope, "proj", "ds");
            };
            var result = await Announce(store, scope, current);
            store.Committing = null;
            check(result == (drop ? ApplySaveOutcome.VersionMoved : ApplySaveOutcome.Marked)
                && store.Counts.Saved == saved && folder.Units == 0 && folder.Blocks == 0
                && (drop ? folder.Hints == 0 : folder.Hints == 1 && folder.Scalar("SELECT MAX(last_mark) FROM units") > current.StaleSeen),
                $"a source change after encoding prevents a carried hint from being filled ({order}, outcome {result})");
            world.Connection.Dispose();
            return;
        }

        if (order is CarriedOrder.SourceDrop or CarriedOrder.PendingDrop or CarriedOrder.DropAtReopen or CarriedOrder.StaleKey)
        {
            if (order == CarriedOrder.SourceDrop)
            {
                store.Drop(scope, IndexUnitKind.Dataset, "proj", "ds");
                await store.Idle();
            }
            else if (order == CarriedOrder.StaleKey) store.SetCopyKeyGen(current, -1);
            check(!store.MarkedSince(scope, current) && await Announce(store, scope, current) == ApplySaveOutcome.VersionMoved
                && store.Counts.Saved == saved && folder.Hints == (order == CarriedOrder.SourceDrop ? 0 : 1)
                && store.Find(scope, IndexUnitKind.Dataset, "proj", "ds") is null,
                $"the writer refuses an otherwise current copy after {order}");
            world.Connection.Dispose();
            return;
        }

        older ??= Announce(store, scope, firstPass);
        var expected = order == CarriedOrder.CurrentThenOlder ? ApplySaveOutcome.Skipped : ApplySaveOutcome.VersionMoved;
        check(await older == expected, $"the older saved version of the same listing cannot displace the held copy ({order})");
        if (latest is null)
        {
            check(store.Db.Db is { Number: 1 } && folder.Hints == 1 && folder.Scalar("SELECT MAX(last_mark) FROM units") == mark
                && store.Counts.Saved == saved && firstPass.Version < current.Version,
                "an older version with the same listing cannot displace or fill the carried hint");
            check(await Announce(store, scope, beforeMark) == ApplySaveOutcome.Marked && folder.Hints == 1 && store.Counts.Saved == saved,
                "a pre-mark announcement cannot fill the carried hint");
            if (dropped > 0) check(dropped > current.StaleSeen && folder.Scalar("SELECT MAX(dropped_at) FROM units") == dropped,
                "the carried hint retains the dropped-details number after the listing");
            latest = Announce(store, scope, current);
        }
        check(await latest == ApplySaveOutcome.Committed && store.Counts.Saved == saved + 1 && folder.Databases.SequenceEqual(["index-1.db"])
            && store.Find(scope, IndexUnitKind.Dataset, "proj", "ds") is { } found && found.Header.ReadAt == current.ReadAt
            && folder.Scalar("SELECT MAX(last_mark) FROM units") == mark && folder.Scalar("SELECT MAX(dropped_at) FROM units") == dropped,
            $"the current dataset fills its carried hint with its mark and dropped-details number intact ({order})");
        store.Save(scope, IndexUnitKind.Dataset, beforeMark);
        await store.Idle();
        check(store.Find(scope, IndexUnitKind.Dataset, "proj", "ds") is { } still && still.Header.ReadAt == current.ReadAt && store.Counts.Saved == saved + 1,
            "and a read begun before the mark is still not saved into the new file");
        var newer = Read();
        store.Save(scope, IndexUnitKind.Dataset, newer);
        await store.Idle();
        check(await Announce(store, scope, current) == ApplySaveOutcome.Skipped && store.Counts.Saved == saved + 2
            && folder.Scalar("SELECT MAX(listing_seq) FROM units") == newer.StaleSeen,
            "a late announcement cannot replace the new file's newer listing");
        store.MarkStale(scope, "proj", "ds");
        await store.Idle();
        check(await Announce(store, scope, newer) == ApplySaveOutcome.Marked && store.Counts.Saved == saved + 2
            && folder.Hints == 1 && folder.Scalar("SELECT MAX(last_mark) FROM units") > newer.StaleSeen,
            "a new DDL mark rejects the previously current copy");
        world.Connection.Dispose();
    }

    private enum PassBasis { First, OtherConnection, Outdated, CarriedMark }

    private static async Task UnsavedPass(Action<bool, string> check, PassBasis basis, bool secondFirst)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var scope = IndexStoreScope.BigQuery("bigquery:user:unsaved-pass@example.com")!;
        var world = Connected(store, scope);
        var entries = IndexFileChecks.DatasetEntries();
        DatabaseIndex Read() => Dataset(store, world, entries, "proj", "ds");
        if (basis == PassBasis.CarriedMark)
        {
            store.MarkStale(scope, "proj", "ds");
            await store.Idle();
        }
        var first = Read();
        store.Save(scope, IndexUnitKind.Dataset, first);
        await store.Idle();
        var second = Read();
        second.StaleSeen = first.StaleSeen;
        // Each connection has its own version cell, even for the same saved pass.
        second.BuiltOn = basis == PassBasis.OtherConnection ? new SavedVersion { Value = first.Version } : first.VersionCell;
        var saved = first;
        if (basis == PassBasis.Outdated)
        {
            saved = Read();
            saved.StaleSeen = first.StaleSeen;
            saved.BuiltOn = first.VersionCell;
            store.Save(scope, IndexUnitKind.Dataset, saved);
            await store.Idle();
            check(saved.Version > first.Version, "another save advanced the version without changing the listing");
        }
        var version = saved.Version;
        Task<ApplySaveOutcome>? savedPass = null, unsavedPass = null;
        await ReplaceDamaged(store, () =>
        {
            if (secondFirst) unsavedPass = Announce(store, scope, second);
            savedPass = Announce(store, scope, saved);
            if (!secondFirst) unsavedPass = Announce(store, scope, second);
        });
        var secondWins = basis is PassBasis.First or PassBasis.OtherConnection;
        var winner = secondWins ? second : saved;
        var expectedLoss = secondFirst == secondWins ? ApplySaveOutcome.Skipped : ApplySaveOutcome.VersionMoved;
        check(await (secondWins ? unsavedPass! : savedPass!) == ApplySaveOutcome.Committed
            && await (secondWins ? savedPass! : unsavedPass!) == expectedLoss
            && version >= 0 && winner.Version > version && (secondWins ? saved.Version == version : second.Version == -1)
            && store.Find(scope, IndexUnitKind.Dataset, "proj", "ds") is { } found && found.Header.ReadAt == winner.ReadAt,
            $"an unsaved second pass wins only on the current unmarked version ({basis}, second pass queued first = {secondFirst})");
        world.Connection.Dispose();
    }

    private static async Task TrimCarriedHints(Action<bool, string> check, bool clearAgain)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var scope = IndexStoreScope.BigQuery("bigquery:user:carried-trim@example.com")!;
        var world = Connected(store, scope);
        var entries = IndexFileChecks.DatasetEntries();
        string[] names = ["one", "two", "three"];
        foreach (var name in names) store.MarkStale(scope, "proj", name);
        await store.Idle();
        var copies = names.Select(name => Dataset(store, world, entries, "proj", name)).ToArray();
        foreach (var copy in copies) store.Save(scope, IndexUnitKind.Dataset, copy);
        await store.Idle();
        check(folder.Units == copies.Length, "all marked datasets are saved before file damage");
        store.MaxSlots = 1;
        await ReplaceDamaged(store);
        check(folder.Hints == copies.Length, "all carried hints were written under a one-slot limit");
        if (clearAgain)
        {
            await store.ClearAsync();
            await store.Idle();
            check(folder.Hints == copies.Length, "the second file keeps every dataset's mark even after its slot is released");
        }
        else
        {
            foreach (var copy in copies)
                check(await Announce(store, scope, copy) == ApplySaveOutcome.Committed
                    && store.Find(scope, IndexUnitKind.Dataset, "proj", copy.Dataset) is not null,
                    $"a trim between the hint and the announcement preserves {copy.Dataset}");
        }
        store.Save(scope, IndexUnitKind.Dataset, Dataset(store, world, entries, "proj", "extra"));
        await store.Idle();
        check(folder.Units == (clearAgain ? 1 : copies.Length + 1) && store.SlotCount <= store.MaxSlots,
            clearAgain ? "a new epoch releases unfilled hints whose predecessor was only a mark" : "slots for filled hints can be trimmed again");
        world.Connection.Dispose();
    }

    /// <summary>Units loaded from the store at startup are announced to the file that replaces a damaged one, as the units built in
    /// the session are: the docs' "the indexes in memory stay and are saved again".</summary>
    private static async Task LoadedAnnounce(Action<bool, string> check)
    {
        using var folder = new Folder();
        using (var first = await Open(folder))
        {
            var built = Connected(first);
            built.Connection.Put(await Read(first, built));
            await first.Idle();
            built.Connection.Dispose();
        }
        using var store = await Open(folder);
        var world = Connected(store);
        store.Opened = () => world.Connection.Announce(_ => true);
        var unit = store.Find(Scope(), IndexUnitKind.Database, Database);
        var loaded = unit is null ? default : store.Load(unit, world.Connection, world.Limits, world.Pool);
        if (loaded.Value is { } read) world.Connection.Put(read);
        await store.Idle();
        check(loaded.Value is not null && store.Counts.Saved == 0, "a unit loaded from the store is held without being saved again");
        await Corrupt(store.Db.Db!);
        var saved = Until(() => store.Db.Db is { Number: 1 } && store.Counts.Saved == 1);
        await store.Idle();
        check(saved && folder.Databases.SequenceEqual(["index-1.db"]) && folder.Units == 1 && store.Find(Scope(), IndexUnitKind.Database, Database) is { } found
            && found.Header.Objects == unit!.Header.Objects,
            "a unit loaded from the store is announced to the file that replaces a damaged one, and saved there");
        world.Connection.Dispose();
    }

    /// <summary>A Clear whose old file can't be closed within its limit (a writer item still running) gives the store up for the
    /// session: the status says damaged (off until a restart) and nothing saves.</summary>
    private static async Task StuckClose(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        // The product's limit, which the held writer item outlasts (the checks lengthen every host's, Program.cs).
        store.Db.CloseLimit = IndexDb.ShutdownLimit;
        var heldLock = store.Db.Lock;
        using var hold = new ManualResetEventSlim();
        using var running = new ManualResetEventSlim();
        var stuck = store.Db.Db!.WriteAsync(IndexDbWork.Swap, _ => { running.Set(); hold.Wait(TimeSpan.FromSeconds(30)); return true; });
        running.Wait(TimeSpan.FromSeconds(10));
        await store.ClearAsync();
        var world = Connected(store);
        world.Connection.Put(await Read(store, world));
        await store.Idle();
        check(store.Status is { Mode: "damaged" } && store.Db.State == IndexDbHostState.GivenUp && !store.Saves && store.Counts.Saved == 0,
            "a Clear whose old file is not closed within its limit gives the store up: the status says damaged and nothing saves");
        hold.Set();
        await stuck;
        heldLock?.Release();
        world.Connection.Dispose();
    }

    // ---- Damage mid-session, a store given up ----

    private static bool Until(Func<bool> condition, int milliseconds = 20_000) => SpinWait.SpinUntil(condition, milliseconds);

    /// <summary>The open store's writer meets SQLite damage, as a statement answering SQLITE_CORRUPT does.</summary>
    private static async Task Corrupt(IndexDb db)
    {
        try { await db.WriteAsync<bool>(IndexDbWork.Swap, _ => throw new IndexDbException(IndexDbFailure.Damaged, "damaged for the check")); }
        catch (IndexDbException) { }
    }

    private static async Task DamagedMidSession(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);
        world.Connection.Put(await Read(store, world));
        await store.Idle();
        var reannounced = 0;
        store.Opened = () => Interlocked.Increment(ref reannounced);
        await Corrupt(store.Db.Db!);
        var replaced = Until(() => store.Db.Db is { Number: 1 } && Volatile.Read(ref reannounced) == 1);
        await store.Idle();
        check(replaced && File.Exists(folder.File(IndexDbFiles.Damaged)) && folder.Databases.SequenceEqual(["index-1.db"]) && store.Counts.Damaged == 1
            && store.Status is { Mode: "encrypted", Files: 0, Bytes: 0 } && store.Saves,
            "a file damaged mid-session ends the epoch, is moved aside as the damaged copy, the next number opens, and the held reads are announced again");
        world.Connection.Put(await Read(store, world, credit: world.Connection.Get(Database)));
        await store.Idle();
        check(folder.Units == 1, "and the store saves into the new file");
        // A second damaged file gives the store up for the backend's life.
        await Corrupt(store.Db.Db!);
        var gaveUp = Until(() => store.Status is { Mode: "damaged" });
        using var other = new IndexDbLock(folder.Path);
        check(gaveUp && store.Db.Db is null && !store.Saves && store.Counts.Damaged == 2 && folder.Databases.Length == 0 && File.Exists(folder.File(IndexDbFiles.Damaged)) && !other.TryAcquire(),
            "a second damaged file gives the store up: the status says damaged, nothing saves, and the backend keeps the lock");
        // Neither a Clear nor a configure revives it: the Clear deletes the damaged copy and makes no new file.
        await store.ClearAsync();
        await store.Idle();
        var clearedCopy = !File.Exists(folder.File(IndexDbFiles.Damaged));
        store.Configure(Args(folder, key: OtherKey));
        await store.Idle();
        store.Configure(Args(folder, "clearText"));
        await store.Idle();
        world.Connection.Put(await Read(store, world, credit: world.Connection.Get(Database)));
        await store.Idle();
        check(clearedCopy && store.Status is { Mode: "damaged" } && !store.Saves && folder.Databases.Length == 0 && !other.TryAcquire(),
            "after that a Clear deletes the damaged copy and makes no file, a configure (a new key, a mode change) opens nothing, and the lock stays held");
        world.Connection.Dispose();
        store.Dispose();
        check(other.TryAcquire(), "the lock goes only when the backend lets go");
    }

    /// <summary>A Clear that comes between a damaged file's end of the epoch and its replacement: the replacement's file and the
    /// Clear's own one both open quietly, so nothing held is announced (and saved) into the cleared store.</summary>
    private static async Task ClearDuringDamage(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);
        world.Connection.Put(await Read(store, world));
        await store.Idle();
        var announced = 0;
        store.Opened = () =>
        {
            Interlocked.Increment(ref announced);
            world.Connection.Announce(_ => true);
        };
        Task<IndexStoreClearResult>? clear = null;
        store.Replacing = () =>
        {
            store.Replacing = null;
            clear = store.ClearAsync();
        };
        var saved = store.Counts.Saved;
        await Corrupt(store.Db.Db!);
        var cleared = Until(() => Volatile.Read(ref clear) is { IsCompleted: true });
        if (clear is not null) await clear;
        await store.Idle();
        check(cleared && store.Db.Db is { Number: 2 } && folder.Databases.SequenceEqual(["index-2.db"]) && Volatile.Read(ref announced) == 0
            && store.Counts.Saved == saved && folder.Units == 0 && store.Status is { Files: 0, Bytes: 0 } && store.Saves,
            $"a Clear between a damaged file's end of the epoch and its replacement announces nothing into the cleared store ({announced} announced)");
        // The store saves again at the next build.
        world.Connection.Put(await Read(store, world, credit: world.Connection.Get(Database)));
        await store.Idle();
        check(folder.Units == 1, "and the next build saves into the Clear's file");
        world.Connection.Dispose();
    }

    // ---- What the store holds of a queued save ----

    private static async Task HeldReads(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = new World();
        DatabaseIndex replacing;
        // A save that replaced a queued deletion is taken from the deletions queue; the store lets go of its read either way.
        using (var held = new Held(store))
        {
            store.Save(Scope(), IndexUnitKind.Database, Numbered(store, await IndexFileChecks.Database(world, name: "Writing")));
            held.WaitEntered();
            store.Drop(Scope(), IndexUnitKind.Database, Database, null);
            replacing = Numbered(store, await IndexFileChecks.Database(world));
            store.Save(Scope(), IndexUnitKind.Database, replacing);
            held.Release();
            await store.Idle();
        }
        check(store.QueuedReads == 0 && store.Find(Scope(), IndexUnitKind.Database, Database)?.Header.Objects == replacing.Table.Count,
            "a save that replaced a queued deletion is written, and the store holds its read no longer");
        // A release of that read later (the index dropped it) never withdraws a newer save of the unit.
        using (var held = new Held(store))
        {
            store.Save(Scope(), IndexUnitKind.Database, Numbered(store, await IndexFileChecks.Database(world, name: "Writing", extraTables: 1)));
            held.WaitEntered();
            var newer = Numbered(store, await IndexFileChecks.Database(world, extraTables: 2));
            store.Save(Scope(), IndexUnitKind.Database, newer);
            store.Released(replacing);
            held.Release();
            await store.Idle();
            check(store.QueuedReads == 0 && store.Find(Scope(), IndexUnitKind.Database, Database)?.Header.Objects == newer.Table.Count,
                "and releasing the older read later leaves the newer save queued, which is written");
        }
    }

    // ---- A deferred delete the disk refuses ----

    private static async Task DeleteFailure(Action<bool, string> check)
    {
        using var folder = new Folder();
        using (var store = await Open(folder))
        {
            var world = Connected(store);
            world.Connection.Put(await Read(store, world));
            await store.Idle();
            store.Deleting = () => throw new IndexDbException(IndexDbFailure.Full, "full for the check");
            world.Connection.Put(await Read(store, world, credit: world.Connection.Get(Database), extraTables: 1));
            await store.Idle();
            store.Deleting = null;
            check(store.Counts.Failed == 1 && store.Admission.PendingDelete == 0 && folder.Units == 1 && folder.Scalar("SELECT COUNT(DISTINCT generation) FROM parts") == 2,
                "a deferred delete the disk refuses is a failure that stops counting against the disk limit, its blocks left in place");
            world.Connection.Dispose();
        }
        using (var reopened = await Open(folder))
            check(folder.Scalar("SELECT COUNT(DISTINCT generation) FROM parts") == 1 && reopened.Find(Scope(), IndexUnitKind.Database, Database) is not null,
                "and the next open's orphan pass deletes them");
    }

    // ---- A folder lost at configure ----

    private static async Task FolderLost(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);
        world.Connection.Put(await Read(store, world));
        await store.Idle();
        store.FolderFails = true;
        var lost = store.Configure(Args(folder));
        using (var other = new IndexDbLock(folder.Path))
            check(lost.Mode == "unavailable" && !store.Saves && store.Db.Db is null && other.TryAcquire() && folder.Databases.SequenceEqual(["index-0.db"]) && folder.Units == 1,
                "a folder that can't be used at configure closes the store keeping its file, and lets go of the lock");
        store.FolderFails = false;
        store.Configure(Args(folder));
        await store.Idle();
        check(store.Saves && folder.Databases.SequenceEqual(["index-0.db"]) && folder.Units == 1 && store.Find(Scope(), IndexUnitKind.Database, Database) is not null,
            "the folder back, the same key opens the same file again with what it held, rather than deleting it");
        world.Connection.Dispose();

        // The folder lost while another process holds the store: the lock retry stops, so no store opens later under the earlier
        // options, which the configure that finds the folder again would then delete as a mode change.
        using var waited = new Folder();
        using (var saving = await Open(waited))
        {
            var savingWorld = Connected(saving);
            savingWorld.Connection.Put(await Read(saving, savingWorld));
            await saving.Idle();
            savingWorld.Connection.Dispose();
        }
        var holder = new IndexDbLock(waited.Path);
        holder.TryAcquire();
        using var late = new IndexStore();
        late.Db.Tune = storeLock => (storeLock.FirstBackoff, storeLock.MostBackoff) = (TimeSpan.FromMilliseconds(5), TimeSpan.FromMilliseconds(10));
        var heldAway = late.Configure(Args(waited));
        late.FolderFails = true;
        late.Configure(Args(waited));
        holder.Dispose();
        // Settled: the retry stopped (the lock is free), or it took the lock and opened the store.
        var settled = Until(() => late.Db.Lock is { } storeLock && storeLock.State != IndexDbLockState.Waiting && (storeLock.State != IndexDbLockState.Held || late.Db.Db is not null), 10_000);
        late.FolderFails = false;
        late.Configure(Args(waited));
        await late.Idle();
        check(heldAway.Mode == "heldElsewhere" && settled && late.Saves && waited.Databases.SequenceEqual(["index-0.db"]) && waited.Units == 1,
            "a folder lost while the store waits for another process's lock stops the wait, and the folder back opens the same file with what it held");
    }

    // ---- At open: orphans, legacy files ----

    private static async Task Opening(Action<bool, string> check)
    {
        using var folder = new Folder();
        using (var store = await Open(folder))
        {
            var world = Connected(store);
            world.Connection.Put(await Read(store, world));
            await store.Idle();
            world.Connection.Dispose();
        }
        // What a crash leaves: blocks of a generation no row holds.
        using (var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = folder.File(folder.Databases.Single()), Pooling = false }.ToString()))
        {
            connection.Open();
            using var command = connection.CreateCommand();
            command.CommandText = "INSERT INTO parts (unit, generation, section, block_no, block) VALUES (x'01', 1, 4, 0, x'00'); INSERT INTO unit_names (unit, generation, block) VALUES (x'01', 1, x'00')";
            command.ExecuteNonQuery();
        }
        var unitName = new string('a', 32) + "-" + new string('b', 32) + ".vidx";
        string[] legacy = [folder.File(unitName), folder.File(unitName + "." + new string('c', 16) + ".tmp"), folder.File("RF1a2B3c.TMP"), folder.File("rf00.tmp")];
        // Near misses and other files stay: a short id, a temporary file of another length, an RF name past 16 digits, another name.
        string[] kept = [folder.File(new string('a', 31) + "-" + new string('b', 32) + ".vidx"), folder.File(unitName + ".ccc.tmp"),
            folder.File("RF" + new string('0', 17) + ".TMP"), folder.File("notes.txt")];
        foreach (var path in legacy.Concat(kept)) File.WriteAllBytes(path, new byte[100]);
        // A link named like a development build's file is never followed nor deleted (where the system lets the check make one).
        var target = Path.Combine(folder.Root, "target.bin");
        File.WriteAllBytes(target, [1, 2, 3]);
        string? link = folder.File(new string('c', 32) + "-" + new string('d', 32) + ".vidx");
        try { File.CreateSymbolicLink(link, target); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or PlatformNotSupportedException) { link = null; }
        var blocks = folder.Blocks;
        using (var store = await Open(folder))
            check(folder.Blocks == blocks - 2 && store.Find(Scope(), IndexUnitKind.Database, Database) is not null && legacy.All(path => !File.Exists(path)) && kept.All(File.Exists)
                && (link is null || new FileInfo(link).LinkTarget is not null) && File.Exists(target) && store.Counts.Sweeps == 1,
                "the orphan pass at open deletes blocks of generations no row holds, the current ones stay, and development builds' files go (.vidx units, their temporary files, RF*.TMP), while near misses, other files and links stay");

        // A block whose generation is not an integer (a flipped type, a crafted file) is no generation of the store: it never
        // reads as the current one's number (whose blocks would then go), and it never stops the pass moving on.
        using (var mistyped = new Folder())
        {
            using (var store = await Open(mistyped))
            {
                var world = Connected(store);
                world.Connection.Put(await Read(store, world));
                await store.Idle();
                world.Connection.Dispose();
            }
            Exec(mistyped, "INSERT INTO parts (unit, generation, section, block_no, block) SELECT id, generation + 0.5, 4, 999, x'00' FROM units WHERE generation IS NOT NULL");
            var before = mistyped.Blocks;
            using (var store = await Open(mistyped))
            {
                var again = new World();
                var unit = store.Find(Scope(), IndexUnitKind.Database, Database);
                var loaded = unit is null ? default : store.Load(unit, again.Connection, again.Limits, again.Pool);
                if (loaded.Value is { } read) again.Connection.Abandon(read);
                check(loaded.Problem == IndexFileProblem.None && mistyped.Blocks == before && store.Counts.Sweeps == 1,
                    "a block whose generation is a fraction of the current one's is not read as it: the orphan pass leaves the unit's blocks, and it loads");
            }
        }
        using (var looping = new Folder())
        {
            using (await Open(looping)) { }
            // More than a batch of one unit's fractional generations that all truncate to the same integer.
            Exec(looping, "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) INSERT INTO parts (unit, generation, section, block_no, block) SELECT @unit, 1 + i / 1000.0, 4, i, x'00' FROM n",
                ("@unit", Enumerable.Repeat((byte)2, IndexStore.IdBytes).ToArray()));
            var store = new IndexStore();
            store.Configure(Args(looping));
            var idle = await Task.WhenAny(Task.Delay(TimeSpan.FromSeconds(20)), WhenIdle(store)) is Task<bool>;
            check(idle && store.Counts.Sweeps == 1, "the orphan pass over more than a batch of fractional generations ends, and the writer goes idle");
            store.Dispose();
        }
        // A block whose unit is longer than an id names no unit of the store: the pass leaves it out, so it never ends the pass
        // where it would be a batch's last row, and the orphans after it go.
        using (var oversized = new Folder())
        {
            using (var store = await Open(oversized))
            {
                var world = Connected(store);
                world.Connection.Put(await Read(store, world));
                await store.Idle();
                world.Connection.Dispose();
            }
            // 255 orphans sorting before it (a batch is 256 rows), the oversized unit, and 10 orphans after it, all below the counter.
            Exec(oversized, """
                WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 255)
                INSERT INTO parts (unit, generation, section, block_no, block) SELECT unhex(printf('00%062x', i)), 1, 4, 0, x'00' FROM n;
                INSERT INTO parts (unit, generation, section, block_no, block) VALUES (CAST(x'01' || zeroblob(@length) AS BLOB), 1, 4, 0, x'00');
                WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10)
                INSERT INTO parts (unit, generation, section, block_no, block) SELECT unhex(printf('02%062x', i)), 1, 4, 0, x'00' FROM n;
                """, ("@length", MiB));
            var planted = oversized.Scalar("SELECT COUNT(*) FROM parts WHERE octet_length(unit) = 32 AND substr(unit, 1, 1) IN (x'00', x'02')");
            using (var store = await Open(oversized))
            {
                var left = oversized.Scalar("SELECT COUNT(*) FROM parts WHERE octet_length(unit) = 32 AND substr(unit, 1, 1) IN (x'00', x'02')");
                var stays = oversized.Scalar("SELECT COUNT(*) FROM parts WHERE typeof(unit) = 'blob' AND octet_length(unit) > 32");
                check(planted == 265 && left == 0 && stays == 1 && store.Counts.Sweeps == 1 && store.Find(Scope(), IndexUnitKind.Database, Database) is not null,
                    $"a block whose unit is longer than an id is left out of the orphan pass, which goes on past it and deletes every orphan ({left} of {planted} left)");
            }
        }

        // What a crash left counts against the disk limit as a pending delete does, until it is gone. Admission deletes blocks
        // already waiting for deletion before it sweeps or refuses (Size: it measures again once those deletes finish), so a save
        // that fits only without them is saved once they are gone: neither refused for blocks about to go, nor making room by
        // pushing out a unit (Keep, which no connection holds) that the deletes would have spared.
        using (var crashed = new Folder())
        {
            long stored, keepBytes;
            using (var store = await Open(crashed))
            {
                var world = Connected(store);
                world.Connection.Put(await Read(store, world));
                await store.Idle();
                stored = store.Status!.Bytes;
                world.Connection.Put(await Read(store, world, name: "Keep"));
                await store.Idle();
                keepBytes = store.Status!.Bytes - stored;
                world.Connection.Dispose();
            }
            // Sales's row is gone (as if the backend died before the swap), so its blocks are orphans, and one large block more.
            Exec(crashed, "DELETE FROM units WHERE id = @id", ("@id", UnitIdOf(Database)));
            Exec(crashed, "INSERT INTO parts (unit, generation, section, block_no, block) VALUES (@unit, 1, 4, 0, zeroblob(@length))",
                ("@unit", Enumerable.Repeat((byte)3, IndexStore.IdBytes).ToArray()), ("@length", MiB));
            var orphans = crashed.Scalar("SELECT (SELECT TOTAL(length(block)) FROM parts) + (SELECT TOTAL(length(block)) FROM unit_names) + (SELECT TOTAL(length(block)) FROM unit_child_names)") - keepBytes;
            var world2 = new World();
            var read2 = await IndexFileChecks.Database(world2);
            using var queued = new ManualResetEventSlim();
            var store2 = new IndexStore { LimitForChecks = orphans + keepBytes + stored / 2 };
            // Saved as the open announces it, ahead of the orphans' deletes, which wait until it is queued.
            store2.Opened = () => { store2.Save(Scope(), IndexUnitKind.Database, read2); queued.Set(); };
            store2.Deleting = () => queued.Wait(TimeSpan.FromSeconds(10));
            var pendingAtSave = -1L;
            store2.Saving = _ => pendingAtSave = store2.Admission.PendingDelete;
            store2.Configure(Args(crashed));
            await store2.Idle();
            check(pendingAtSave >= orphans && store2.Counts.Refused == 0 && store2.Counts.Saved == 1 && crashed.Units == 2 && store2.Counts.PushedOut == 0
                && store2.Find(Scope(), IndexUnitKind.Database, "Keep") is not null
                && crashed.Scalar("SELECT COUNT(*) FROM parts WHERE unit = x'" + string.Concat(Enumerable.Repeat("03", IndexStore.IdBytes)) + "'") == 0
                && store2.Admission.PendingDelete == 0,
                $"blocks a crash left count as pending deletes until they are gone, and admission deletes them before it sweeps or refuses: the save fits, nothing pushed out ({store2.Counts.Refused}, {store2.Counts.Saved}, {store2.Counts.PushedOut})");
            store2.Dispose();
        }
    }

    /// <summary>Completes (true) once the store has nothing queued or being written.</summary>
    private static async Task<bool> WhenIdle(IndexStore store)
    {
        await store.Idle();
        return true;
    }

    // ---- The use batches ----

    private static async Task Uses(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);
        world.Connection.Put(await Read(store, world));
        await store.Idle();
        var before = folder.Scalar("SELECT used_at FROM unit_use");
        var clock = DateTime.UtcNow.AddDays(3);
        store.Clock = () => clock;
        var unit = store.Find(Scope(), IndexUnitKind.Database, Database)!;
        var marked = store.MarkUsed(unit);
        check(marked && folder.Scalar("SELECT used_at FROM unit_use") == before, "marking a unit used writes nothing at once");
        store.FlushUses();
        await store.Idle();
        check(folder.Scalar("SELECT used_at FROM unit_use") == clock.Ticks, "the use batch writes the unit's last use");
        world.Connection.Dispose();
    }

    // ---- K18: the points that carry over from the file code ----

    private static async Task LoadPoints(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);
        var database = await Read(store, world);
        world.Connection.Put(database);
        await store.Idle();
        var unit = store.Find(Scope(), IndexUnitKind.Database, Database)!;
        // Slot accounting: a load given back leaves the budget and the pool as they were.
        var again = new World();
        var loaded = store.Load(unit, again.Connection, again.Limits, again.Pool);
        if (loaded.Value is { } read) again.Connection.Abandon(read);
        check(loaded.Problem == IndexFileProblem.None && again.Empty, "K18 slot accounting: a loaded unit given back leaves nothing charged or pooled");
        // The children fallback: a BigQuery dataset whose columns would dip below the details' floor at one and a half times what
        // it needs (IndexFileChecks' sizing) answers Budget whole, and with the fallback loads without its columns, saying so.
        var bqScope = IndexStoreScope.BigQuery("bigquery:user:fallback@example.com")!;
        var source = Connected(store, bqScope);
        var seen = store.StaleSeq;
        var dataset = IndexFileChecks.Dataset(source, IndexFileChecks.DatasetEntries());
        var cost = source.Budget.Used;
        store.Save(bqScope, IndexUnitKind.Dataset, new DatabaseIndex("proj", dataset.Table, dataset.Bytes, dataset.Modules, dataset.Cut) { Dataset = "ds", Facts = dataset.Facts, StaleSeen = seen });
        await store.Idle();
        var savedDataset = store.Find(bqScope, IndexUnitKind.Dataset, "proj", "ds")!;
        var tight = new World(new ObjectIndexLimits { DefinitionChars = 2000, MemoryBytes = cost * 3 / 2, NamesReserveBytes = cost * 3 / 8 });
        var strict = store.Load(savedDataset, tight.Connection, tight.Limits, tight.Pool, discovered: false);
        var fallback = store.Load(savedDataset, tight.Connection, tight.Limits, tight.Pool, discovered: false, childrenFallback: true);
        check(strict.Problem == IndexFileProblem.Budget && fallback.Value is { ChildrenLeftOut: true },
            $"K18 children fallback: a unit that fits only without its children answers Budget whole, and with the fallback loads without them: {strict.Problem}, {fallback.Problem}");
        if (fallback.Value is { } partial) tight.Connection.Abandon(partial);
        check(tight.Empty, "and a fallback given back leaves nothing charged");
        source.Connection.Dispose();
        // The leaked reference: a memory failure between the account answering a text and the load holding it still gives back
        // every reference the load took, and the failure is Limits, not damage (the row stays).
        var failing = new World();
        IndexUnitCodec.HoldHook.Value = count => { if (count == 3) throw new OutOfMemoryException(); };
        IndexLoad<DatabaseIndex> failed;
        try { failed = store.Load(unit, failing.Connection, failing.Limits, failing.Pool); }
        finally { IndexUnitCodec.HoldHook.Value = null; }
        await store.Idle();
        check(failed.Value is null && failed.Problem == IndexFileProblem.Limits && failing.Empty && store.Find(Scope(), IndexUnitKind.Database, Database) is not null && store.Counts.Damaged == 0,
            "K18 leaked reference: a load that fails for memory part way gives back every reference it took, answers Limits and leaves the row");
        // The names reservation: startup reserves the scope's names and each load gives its share back.
        store.Budget = again.Budget;
        var listed = store.List(Scope());
        var reserved = again.Budget.Used;
        using (IndexStore.Holding(listed)) { }
        check(listed.Count == 1 && reserved > 0 && again.Budget.Used == 0, "startup reserves its names in the budget, and gives what no load took back");
        // Two listings of one scope (two connections of one principal): the second never gives back the first's reservations.
        var firstListing = store.List(Scope());
        var secondListing = store.List(Scope());
        var bothHeld = firstListing.Single().Hold is { Bytes: > 0 } && again.Budget.Used == 2 * reserved;
        using (IndexStore.Holding(firstListing)) { }
        using (IndexStore.Holding(secondListing)) { }
        check(bothHeld && again.Budget.Used == 0, "a second listing of the same scope leaves the first's names reservations to its own loads, and each gives its own back");
        // A blob column holding another storage class (a flipped serial type, a crafted file: the tables are not STRICT) is a
        // damaged row, never an exception that keeps the reservation.
        using (var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = folder.File(folder.Databases.Single()), Pooling = false, DefaultTimeout = 10 }.ToString()))
        {
            connection.Open();
            using var command = connection.CreateCommand();
            command.CommandText = "UPDATE units SET salt = CAST(salt AS TEXT) WHERE generation IS NOT NULL";
            command.ExecuteNonQuery();
        }
        var mistyped = store.List(Scope(), out var unreadable);
        await store.Idle();
        check(mistyped.Count == 0 && unreadable == 1 && again.Budget.Used == 0 && folder.Hints == 1,
            "a row whose blob holds another type is counted unreadable and becomes a hint row, and startup's names reservation all goes back");
        world.Connection.Dispose();
    }

    /// <summary>Runs <paramref name="sql"/> on a connection of the check's own against the store's highest file.</summary>
    private static void Exec(Folder folder, string sql, params (string Name, object Value)[] values)
    {
        var highest = folder.Databases.OrderBy(name => int.Parse(name[6..^3], System.Globalization.CultureInfo.InvariantCulture)).Last();
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = folder.File(highest), Pooling = false, DefaultTimeout = 10 }.ToString());
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        foreach (var (name, value) in values) command.Parameters.AddWithValue(name, value);
        command.ExecuteNonQuery();
    }

    // ---- Rows of another type, read by every path ----

    private static async Task Mistyped(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);
        world.Connection.Put(await Read(store, world));
        world.Connection.PutResource(await world.Catalog.AcquireAsync(IndexFileChecks.ResourceKey, _ => IndexFileChecks.ResourceObjects(world)));
        await store.Idle();
        var listed = store.List(Scope()).Single();
        // A header or salt holding another storage class (a flipped serial type, a crafted file: the tables are not STRICT).
        Exec(folder, "UPDATE units SET header = CAST(header AS TEXT), salt = CAST(salt AS TEXT) WHERE generation IS NOT NULL");
        bool used = true, threw = false;
        SavedUnit? found = null;
        IndexLoad<SavedResourceSet> resource = default;
        try
        {
            used = store.MarkUsed(listed);
            found = store.Find(Scope(), IndexUnitKind.Database, Database);
            resource = store.LoadResource(IndexFileChecks.ResourceKey, long.MaxValue);
        }
        catch (Exception) { threw = true; }
        await store.Idle();
        check(!threw && !used && found is null && resource.Value is null && folder.Hints == 2 && folder.Units == 0,
            "a row of another type answers MarkUsed, Find and LoadResource as values, never an exception, and becomes a hint row");
        world.Connection.Dispose();

        // A whole project's mark still queued at shutdown over a row whose id is of another type: the closing store still lets go.
        var scope = IndexStoreScope.BigQuery("bigquery:user:mistyped@example.com")!;
        var bq = Connected(store, scope);
        var entries = IndexFileChecks.DatasetEntries();
        DatabaseIndex Dataset(string dataset)
        {
            var seen = store.StaleSeq;
            var read = IndexFileChecks.Dataset(bq, entries);
            return new DatabaseIndex("proj", read.Table, read.Bytes, read.Modules, read.Cut) { Dataset = dataset, Facts = read.Facts, StaleSeen = seen };
        }
        store.Save(scope, IndexUnitKind.Dataset, Dataset("ds"));
        await store.Idle();
        Exec(folder, "UPDATE units SET id = CAST(id AS TEXT) WHERE generation IS NOT NULL");
        var stopped = false;
        using (var held = new Held(store))
        {
            store.Save(scope, IndexUnitKind.Dataset, Dataset("busy"));
            held.WaitEntered();
            store.MarkStale(scope, "proj", "ds");
            try { store.BeginShutdown(); stopped = true; }
            catch (Exception) { }
            held.Release();
        }
        using var other = new IndexDbLock(folder.Path);
        check(stopped && Until(other.TryAcquire, 5_000), "a shutdown whose queued project mark meets a row of another type still closes the store and lets go of the lock");
        bq.Connection.Dispose();
    }

    // ---- Blobs past a legitimate seal, and clear figures out of range ----

    private static async Task Oversized(Action<bool, string> check)
    {
        using var folder = new Folder();
        var store = await Open(folder, "clearText");
        var world = Connected(store);
        var database = await Read(store, world);
        world.Connection.Put(database);
        await store.Idle();
        // A block longer than its section's seal can be is damage, refused before it is loaded or opened.
        Exec(folder, "UPDATE parts SET block = zeroblob(@length) WHERE rowid = (SELECT MIN(rowid) FROM parts)", ("@length", IndexStore.MostSealedBlock + 1));
        var longest = 0;
        store.BlockOpening = length => longest = Math.Max(longest, length);
        IndexLoad<DatabaseIndex> loaded;
        var again = new World();
        try
        {
            var unit = store.Find(Scope(), IndexUnitKind.Database, Database)!;
            loaded = store.Load(unit, again.Connection, again.Limits, again.Pool);
        }
        finally { store.BlockOpening = null; }
        await store.Idle();
        check(loaded.Problem == IndexFileProblem.Corrupt && longest <= IndexStore.MostSealedBlock && folder.Hints == 1 && again.Empty,
            "a stored block longer than a legitimate seal is damage: never loaded or opened, the load answers Corrupt and the row becomes a hint row");

        // A clear-text header whose sync bytes pass their bound (its hash is anyone's to compute) is damage.
        world.Connection.Put(await Read(store, world, credit: database));
        await store.Idle();
        var (id, generation, salt, header) = folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT id, generation, salt, header FROM units WHERE generation IS NOT NULL";
            using var row = command.ExecuteReader();
            row.Read();
            return ((byte[])row.GetValue(0), row.GetInt64(1), (byte[])row.GetValue(2), (byte[])row.GetValue(3));
        });
        var storeId = folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT store_id FROM meta";
            return (byte[])command.ExecuteScalar()!;
        });
        var seal = IndexStoreKeys.From(Key, encrypted: false).For(storeId, id, generation, salt);
        var (summary, sync) = IndexStore.ReadHeaderPayload(seal.OpenHeader(header)!)!.Value;
        Exec(folder, "UPDATE units SET header = @header WHERE id = @id",
            ("@header", seal.SealHeader(IndexStore.HeaderPayload(summary, [.. sync, .. new byte[IndexStoreLimits.SyncBytes + 1]]))), ("@id", id));
        var listed = store.List(Scope(), out var unreadable);
        await store.Idle();
        check(listed.Count == 0 && unreadable == 1 && folder.Hints == 1 && folder.Units == 0,
            "a header whose sync bytes pass their bound is counted unreadable and becomes a hint row, as the save path would refuse it");
        world.Connection.Dispose();

        // A clear stored_bytes out of range (damage, a crafted file) never skews the tally or admission.
        var third = Connected(store);
        third.Connection.Put(await Read(store, third, name: "Third"));
        await store.Idle();
        third.Connection.Dispose();
        store.Dispose();
        Exec(folder, "UPDATE units SET stored_bytes = -1099511627776 WHERE generation IS NOT NULL");
        using var reopened = await Open(folder, "clearText");
        check(reopened.Status is { Files: 1, Bytes: 0 }, "a row's negative stored_bytes counts as none: the store's tally and admission never go below what is stored");
    }

    /// <summary>This class's scenarios whose bounds read SQLite's process-wide statistics (<see cref="SqlitePeak"/>): they run alone, before
    /// the offline lanes start (the SqliteMemory suite, in <see cref="OfflineSuites.Alone"/>), since another suite's SQLite work (a
    /// large write, say) raises the high-water mark they read.</summary>
    internal static async Task NativeBoundsAsync(Action<bool, string> check)
    {
        await OversizedReads(check);
        await OversizedRows(check);
    }

    /// <summary>The size of the oversized values the native bounds are checked with: far past every value a row may hold (a sealed
    /// block's 4 MiB included). The bounds, half of it, are twice what one read's own connections take (a reader's 1 MiB cache, the
    /// writer's 2 MiB for damage work queued meanwhile, statements); the checks' units are small, so no legitimate block is read in
    /// a measured window. No larger, since the alone suite's writes add straight to the run's wall time.</summary>
    internal const int OversizedValue = 16 * MiB;

    /// <summary>The most SQLite allocated at once during the read, above what it held as the read began: the high-water mark is reset
    /// to the memory in use, which (page caches, earlier statements) is several MiB on its own and differs by runner. The statistics
    /// are process-wide, so only a suite that runs alone may read them (<see cref="NativeBoundsAsync"/> and IndexDbChecks.DamagedMeta's
    /// oversized rows, in the SqliteMemory suite); the store is idle as each read begins, and the bounds the checks use (half the
    /// oversized value) leave room for the damage work a read queues.</summary>
    internal static long SqlitePeak(Action read)
    {
        if (OfflineSuites.LanesRunning) throw new InvalidOperationException("SQLite's memory statistics are process-wide: read them only in a suite that runs alone (OfflineSuites.Alone).");
        SQLitePCL.raw.sqlite3_memory_highwater(1);
        var start = SQLitePCL.raw.sqlite3_memory_used();
        read();
        return SQLitePCL.raw.sqlite3_memory_highwater(1) - start;
    }

    /// <summary>What a read allocates: managed bytes on this thread (the store's reads run on the caller's thread; the process-wide
    /// count takes in other threads' work), and SQLite's peak (<see cref="SqlitePeak"/>), which sees a value the query reads even
    /// when the C# side never loads it.</summary>
    internal static (long Managed, long Native) Allocated(Action read)
    {
        long managed = 0;
        var native = SqlitePeak(() => managed = ManagedAllocated(read));
        return (managed, native);
    }

    /// <summary>The managed bytes a read allocates on this thread, which other lanes' work never adds to.</summary>
    internal static long ManagedAllocated(Action read)
    {
        var before = GC.GetAllocatedBytesForCurrentThread();
        read();
        return GC.GetAllocatedBytesForCurrentThread() - before;
    }

    /// <summary>A blob past its bound is never read by SQLite either: the queries select it only within the bound, so stepping its
    /// row does not load it (SQLite's own allocations, which the index budget does not count, stay small).</summary>
    private static async Task OversizedReads(Action<bool, string> check)
    {
        const long Huge = OversizedValue;
        using var folder = new Folder();
        using var store = await Open(folder, "clearText");
        var world = Connected(store);
        world.Connection.Put(await Read(store, world));
        await store.Idle();
        Exec(folder, "UPDATE parts SET block = zeroblob(@length) WHERE rowid = (SELECT MIN(rowid) FROM parts)", ("@length", Huge));
        Exec(folder, "UPDATE units SET header = zeroblob(@length) WHERE generation IS NOT NULL", ("@length", Huge));
        // The measure sees a read of the blob itself.
        var direct = SqlitePeak(() => folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT header FROM units WHERE generation IS NOT NULL";
            return command.ExecuteScalar();
        }));
        var listed = 0;
        var listing = SqlitePeak(() => listed = store.List(Scope()).Count);
        await store.Idle();
        SavedUnit? found = null;
        var finding = SqlitePeak(() => found = store.Find(Scope(), IndexUnitKind.Database, Database));
        await store.Idle();
        check(direct >= Huge && listed == 0 && found is null && listing < Huge / 2 && finding < Huge / 2,
            $"a header past its bound is not read by SQLite as its row is listed or found ({listing / 1024} KiB, {finding / 1024} KiB at most; reading it takes {direct / 1024} KiB)");
        // A block past its bound, under a header that opens: the load answers Corrupt without SQLite reading it.
        world.Connection.Put(await Read(store, world, credit: world.Connection.Get(Database)));
        await store.Idle();
        Exec(folder, "UPDATE parts SET block = zeroblob(@length) WHERE rowid = (SELECT MIN(rowid) FROM parts WHERE generation = (SELECT generation FROM units WHERE generation IS NOT NULL))",
            ("@length", Huge));
        var unit = store.Find(Scope(), IndexUnitKind.Database, Database);
        await store.Idle();
        var again = new World();
        IndexLoad<DatabaseIndex> loaded = default;
        var loading = SqlitePeak(() => loaded = unit is null ? default : store.Load(unit, again.Connection, again.Limits, again.Pool));
        await store.Idle();
        check(unit is not null && loaded.Problem == IndexFileProblem.Corrupt && loading < Huge / 2 && again.Empty,
            $"a block past its bound is not read by SQLite as the load steps its row ({loading / 1024} KiB at most): the load answers Corrupt");
        world.Connection.Dispose();
    }

    /// <summary>A salt far longer than a seal's, or a header stored as text from a NUL (which length() counts as empty), is never
    /// loaded, by startup or by a lookup: the row is damage. Reading one takes its whole size, in SQLite or in managed memory; a
    /// read that does neither stays far below half of that. Its bounds read SQLite's process-wide peak, so it runs alone
    /// (<see cref="NativeBoundsAsync"/>).</summary>
    private static async Task OversizedRows(Action<bool, string> check)
    {
        const int Count = 8;
        using var folder = new Folder();
        using var store = await Open(folder, "clearText");
        var world = new World();
        for (var at = 0; at < Count; at++)
            store.Save(Scope(), IndexUnitKind.Database, Numbered(store, await IndexFileChecks.Database(world, name: "Db" + at.ToString(System.Globalization.CultureInfo.InvariantCulture))));
        await store.Idle();
        static bool Under((long Managed, long Native) allocated) => allocated.Managed < OversizedValue / 2 && allocated.Native < OversizedValue / 2;
        static string Shown((long Managed, long Native) allocated) => $"{allocated.Managed / 1024} KiB managed, {allocated.Native / 1024} KiB in SQLite";
        store.Budget = new IndexBudget(16);
        Exec(folder, "UPDATE units SET salt = zeroblob(@length) WHERE rowid IN (SELECT rowid FROM units WHERE generation IS NOT NULL ORDER BY rowid DESC LIMIT 2)", ("@length", OversizedValue));
        var unreadable = 0;
        List<SavedUnit> listed = [];
        var listing = Allocated(() => listed = store.List(Scope(), out unreadable));
        await store.Idle();
        var (lookup, lookupId) = folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT rowid, id FROM units WHERE generation IS NOT NULL ORDER BY rowid DESC LIMIT 1";
            using var row = command.ExecuteReader();
            row.Read();
            return (row.GetInt64(0), (byte[])row.GetValue(1));
        });
        var name = listed.Single(unit => unit.Identity.AsSpan().SequenceEqual(lookupId)).Database;
        Exec(folder, "UPDATE units SET salt = zeroblob(@length) WHERE rowid = @rowid", ("@length", OversizedValue), ("@rowid", lookup));
        SavedUnit? found = null;
        var finding = Allocated(() => found = store.Find(Scope(), IndexUnitKind.Database, name));
        await store.Idle();
        check(Under(listing) && unreadable == 2 && listed.Count == Count - 2 && Under(finding) && found is null,
            $"a salt longer than a seal's is damage, never loaded or read by SQLite, by startup or by a lookup ({Shown(listing)}, {Shown(finding)})");

        // A header stored as text from a NUL (which length() counts as empty) is bounded by its bytes: never loaded either.
        var texts = Live(folder, store, 3);
        var listedBefore = store.List(Scope()).Count;
        await store.Idle();
        Exec(folder, "UPDATE units SET header = CAST(zeroblob(@length) AS TEXT) WHERE rowid IN (@a, @b)", ("@length", OversizedValue), ("@a", texts[0].RowId), ("@b", texts[1].RowId));
        listing = Allocated(() => listed = store.List(Scope(), out unreadable));
        await store.Idle();
        Exec(folder, "UPDATE units SET header = CAST(zeroblob(@length) AS TEXT) WHERE rowid = @rowid", ("@length", OversizedValue), ("@rowid", texts[2].RowId));
        finding = Allocated(() => found = store.Find(Scope(), IndexUnitKind.Database, texts[2].Name));
        await store.Idle();
        check(Under(listing) && unreadable == 2 && listed.Count == listedBefore - 2 && Under(finding) && found is null,
            $"a header stored as text from a NUL past a seal's length is damage, never loaded or read by SQLite, by startup or by a lookup ({Shown(listing)}, {Shown(finding)}, {unreadable}, {listed.Count} of {listedBefore}, {found is null})");
    }

    /// <summary>The first <paramref name="count"/> live rows whose clear names figure is an integer: row id and database name.</summary>
    private static List<(long RowId, string Name)> Live(Folder folder, IndexStore store, int count)
    {
        var ids = folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT rowid, id FROM units WHERE generation IS NOT NULL AND typeof(names_bytes) = 'integer' ORDER BY rowid LIMIT " + count;
            using var row = command.ExecuteReader();
            var rows = new List<(long, string)>();
            while (row.Read()) rows.Add((row.GetInt64(0), Convert.ToHexStringLower((byte[])row.GetValue(1))));
            return rows;
        });
        var names = store.List(Scope());
        using (IndexStore.Holding(names)) { }
        return [.. ids.Select(row => (row.Item1, names.Single(unit => unit.Name == row.Item2).Database))];
    }

    // ---- An epoch before its file opens, the host's own replacement, a wait for the lock ----

    private static async Task Replacements(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = new World();
        store.Save(Scope(), IndexUnitKind.Database, Numbered(store, await IndexFileChecks.Database(world)));
        await store.Idle();
        // A save that comes in after a Clear ended the epoch but before the new file opens is never written into the file the
        // Clear deletes: the epoch writes only to its own database, so nothing of it is counted or seeded from the old file.
        var early = Numbered(store, await IndexFileChecks.Database(world, name: "Early"));
        store.Clearing = () =>
        {
            store.Save(Scope(), IndexUnitKind.Database, early);
            store.Idle().GetAwaiter().GetResult();
        };
        await store.ClearAsync();
        store.Clearing = null;
        await store.Idle();
        store.Save(Scope(), IndexUnitKind.Database, Numbered(store, await IndexFileChecks.Database(world, name: "Early", extraTables: 1)));
        await store.Idle();
        var status = store.Status;
        check(status is { Files: 1 } && status.Bytes == folder.Scalar("SELECT SUM(stored_bytes) FROM units WHERE generation IS NOT NULL") && folder.Units == 1
            && store.Find(Scope(), IndexUnitKind.Database, "Early") is not null,
            $"a save between a Clear's end of the epoch and its new file is not written into the file being deleted: the next save counts and lands in the new one ({status?.Files})");

        // The host's own replacement in flight (a Clear's reopen) is not another process holding the store: the status keeps its
        // mode, and a second Clear meanwhile is taken, not refused as held elsewhere.
        string? during = null;
        var refused = false;
        Task<IndexStoreClearResult>? second = null;
        var armed = 1;
        store.Db.WalAnswer = journal =>
        {
            if (Interlocked.Exchange(ref armed, 0) == 1)
            {
                during = store.Status?.Mode;
                try { second = store.ClearAsync(); }
                catch (RequestException) { refused = true; }
            }
            return journal;
        };
        await store.ClearAsync();
        var secondDone = second is not null && await second is not null;
        store.Db.WalAnswer = null;
        await store.Idle();
        check(armed == 0 && during == "encrypted" && !refused && secondDone && store.Saves && folder.Databases.Length == 1,
            $"during the host's own replacement the status reads its mode, not heldElsewhere, and a second Clear is taken, not refused ({during}, {refused})");

        // A lookup made while a restarted backend's predecessor still holds the lock waits for it (at most the lock's limit), so
        // what was saved is found rather than read again from the server.
        store.Save(Scope(), IndexUnitKind.Database, Numbered(store, await IndexFileChecks.Database(world)));
        await store.Idle();
        store.Dispose();
        var holder = new IndexDbLock(folder.Path);
        holder.TryAcquire();
        using var late = new IndexStore();
        late.Db.Tune = storeLock => (storeLock.FirstBackoff, storeLock.MostBackoff) = (TimeSpan.FromMilliseconds(5), TimeSpan.FromMilliseconds(10));
        var waiting = late.Configure(Args(folder));
        var finding = late.FindAsync(Scope(), IndexUnitKind.Database, Database, CancellationToken.None);
        var stillWaiting = !finding.IsCompleted;
        holder.Dispose();
        check(waiting.Mode == "heldElsewhere" && stillWaiting && await finding is { } found && found.Database == Database,
            "a lookup while another process still holds the lock waits for it and finds the saved unit once the store opens");
        late.Dispose();

        // A lookup while the configure's own open is in flight (the host's state still Off until it settles, the restart's usual
        // case once the predecessor has let go) waits for that open too.
        using (var restarted = new IndexStore())
        {
            Task<SavedUnit?>? inOpen = null;
            restarted.Db.WalAnswer = journal =>
            {
                inOpen ??= restarted.FindAsync(Scope(), IndexUnitKind.Database, Database, CancellationToken.None);
                return journal;
            };
            restarted.Configure(Args(folder));
            restarted.Db.WalAnswer = null;
            check(inOpen is not null && await inOpen is { } inFlight && inFlight.Database == Database,
                "a lookup made while the configure's own open is in flight waits for it and finds the saved unit");
        }

        // The lock retry's open whose callback is held until a Clear has replaced its file: the late callback leaves the store
        // with the Clear's file, still saving, never with the closed one.
        var holding = new IndexDbLock(folder.Path);
        holding.TryAcquire();
        using (var retried = new IndexStore())
        {
            retried.Db.Tune = storeLock => (storeLock.FirstBackoff, storeLock.MostBackoff) = (TimeSpan.FromMilliseconds(5), TimeSpan.FromMilliseconds(10));
            var opened = retried.Db.Opened!;
            using var entered = new ManualResetEventSlim();
            using var release = new ManualResetEventSlim();
            using var lateDone = new ManualResetEventSlim();
            var first = 1;
            retried.Db.Opened = db =>
            {
                if (Interlocked.Exchange(ref first, 0) == 0)
                {
                    opened(db);
                    return;
                }
                entered.Set();
                release.Wait();
                opened(db);
                lateDone.Set();
            };
            retried.Configure(Args(folder));
            holding.Dispose();
            var callback = entered.Wait(20_000);
            await retried.ClearAsync();
            release.Set();
            check(callback && lateDone.Wait(20_000) && retried.Saves, "the retry's open held past a Clear's replacement leaves the store saving");
            retried.Save(Scope(), IndexUnitKind.Database, Numbered(retried, await IndexFileChecks.Database(world, name: "AfterRetry")));
            await retried.Idle();
            check(retried.Saves && retried.Find(Scope(), IndexUnitKind.Database, "AfterRetry") is not null && folder.Databases.Length == 1,
                $"a lock retry's late open callback after a Clear's replacement leaves the store saving into the Clear's file ({string.Join(' ', folder.Databases)})");
        }

        // The same late callback arriving after a new key ended the epoch, while its file is still the host's: it was opened under
        // the old key, so the new epoch never takes it (and announces once, for the new key's file).
        var announces = 0;
        await HeldRetry(folder, async (keyed, release, lateDone) =>
        {
            keyed.Opened = () => Interlocked.Increment(ref announces);
            var armed = 1;
            keyed.Applying = replace =>
            {
                if (!replace || Interlocked.Exchange(ref armed, 0) == 0) return;
                release.Set();
                lateDone.Wait(20_000);
            };
            keyed.Configure(Args(folder, key: OtherKey));
            keyed.Applying = null;
            await keyed.Idle();
            check(armed == 0 && announces == 1 && keyed.Saves, $"a lock retry's late open callback after a new key is never the new key's store: it announces once, for the new file ({announces})");
        });

        // The retry's open settling between a new key's look at the host and its configure: that store, made under the old key, is
        // replaced in the same turn, so what is saved next is the new key's.
        var raced = false;
        await HeldRetry(folder, async (keyed, release, lateDone) =>
        {
            keyed.Configure(Args(folder, key: OtherKey));
            release.Set();
            raced = lateDone.Wait(20_000);
            keyed.Save(Scope(), IndexUnitKind.Database, Numbered(keyed, await IndexFileChecks.Database(world, name: "AfterRace")));
            await keyed.Idle();
        }, releaseFirst: true);
        using (var reopened = await Open(folder, key: OtherKey))
            check(raced && reopened.Find(Scope(), IndexUnitKind.Database, "AfterRace") is not null,
                "a lock retry's open that settles inside a new key's configure is replaced in its turn: the next save is the new key's and opens with it");
        // Past the lock's wait limit it answers store-less (null), never an exception.
        var keeper = new IndexDbLock(folder.Path);
        keeper.TryAcquire();
        using var held = new IndexStore();
        held.Db.Tune = storeLock => storeLock.WaitLimit = TimeSpan.FromMilliseconds(200);
        held.Configure(Args(folder));
        var timed = System.Diagnostics.Stopwatch.StartNew();
        var none = await held.FindAsync(Scope(), IndexUnitKind.Database, Database, CancellationToken.None);
        check(none is null && timed.Elapsed < TimeSpan.FromSeconds(10), "and past the lock's wait limit it answers store-less, without an exception");
        keeper.Dispose();
    }

    /// <summary>A store configured while another holder has the lock, whose lock retry's open callback is held until the body sets
    /// its release (the second event is set once that callback has run). With <paramref name="releaseFirst"/> the lock is let go
    /// only inside the body's next configuration, once it has looked at the host and seen no store, and that configuration goes on
    /// once the retry's open has settled.</summary>
    private static async Task HeldRetry(Folder folder, Func<IndexStore, ManualResetEventSlim, ManualResetEventSlim, Task> body, bool releaseFirst = false)
    {
        var holding = new IndexDbLock(folder.Path);
        holding.TryAcquire();
        using var store = new IndexStore();
        store.Db.Tune = storeLock => (storeLock.FirstBackoff, storeLock.MostBackoff) = (TimeSpan.FromMilliseconds(5), TimeSpan.FromMilliseconds(10));
        var opened = store.Db.Opened!;
        using var entered = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        using var lateDone = new ManualResetEventSlim();
        var first = 1;
        store.Db.Opened = db =>
        {
            if (Interlocked.Exchange(ref first, 0) == 0)
            {
                opened(db);
                return;
            }
            entered.Set();
            release.Wait();
            opened(db);
            lateDone.Set();
        };
        store.Configure(Args(folder));
        if (releaseFirst)
        {
            var armed = 1;
            store.Applying = replace =>
            {
                if (replace || Interlocked.Exchange(ref armed, 0) == 0) return;
                holding.Dispose();
                entered.Wait(20_000);
            };
        }
        else
        {
            holding.Dispose();
            entered.Wait(20_000);
        }
        try { await body(store, release, lateDone); }
        finally
        {
            store.Applying = null;
            release.Set();
            holding.Dispose();
        }
    }

    // ---- Settings the checks change ----

    // The offline suites run in concurrent lanes (OfflineSuites), so a process-wide setting a check lowered (a names bound, a
    // slot bound, a timer) changed every other suite's store with it, and their saved units read back as refused or gone.
    // The checks tune the store, file or host under check instead.
    private static void NoSharedSettings(Action<bool, string> check)
    {
        const System.Reflection.BindingFlags statics = System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.DeclaredOnly;
        // Process-wide by design: the counter every store's numbers come from, the shape table, and the close limit new hosts
        // start with, which Program.cs lengthens once before any suite runs. The checks' hooks are AsyncLocal, so per flow.
        string[] shared = ["Varia.Backend.Search.IndexClock.now", "Varia.Backend.Search.ObjectShapes.shapes", "Varia.Backend.Search.IndexDbHost.defaultCloseLimit"];
        var root = typeof(IndexStore).Namespace!;
        var types = typeof(IndexStore).Assembly.GetTypes()
            .Where(type => type.Namespace is { } ns && (ns == root || ns.StartsWith(root + ".", StringComparison.Ordinal))).ToArray();
        static string Name(System.Reflection.MemberInfo member) => member.DeclaringType!.FullName + "." + member.Name;
        // A static readonly StrongBox is a setting under another name. Other mutable statics (tables, caches) are not scanned.
        static bool Holder(Type type) => type.IsGenericType && type.GetGenericTypeDefinition() == typeof(System.Runtime.CompilerServices.StrongBox<>);
        var settable = types.SelectMany(type => type.GetProperties(statics)).Where(property => property.SetMethod is not null || Holder(property.PropertyType)).Select(Name)
            .Concat(types.SelectMany(type => type.GetEvents(statics)).Select(Name))
            .Concat(types.SelectMany(type => type.GetFields(statics))
                .Where(field => !field.IsLiteral && !field.Name.StartsWith('<') && !field.IsDefined(typeof(System.Runtime.CompilerServices.CompilerGeneratedAttribute), false)
                    && (!field.IsInitOnly || Holder(field.FieldType)))
                .Select(Name))
            .Except(shared)
            .Order(StringComparer.Ordinal)
            .ToArray();
        check(settable.Length == 0, "the saved index has no settable process-wide property, field, event or StrongBox a check could change under another suite's store: " + string.Join(", ", settable));
    }

    // ---- The slot table's bound ----

    private static async Task SlotBound(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        store.MaxSlots = 8;
        var world = new World();
        async Task<DatabaseIndex> Save(string name, int extraTables = 0)
        {
            var read = Numbered(store, await IndexFileChecks.Database(world, name: name, extraTables: extraTables));
            store.Save(Scope(), IndexUnitKind.Database, read);
            await store.Idle();
            return read;
        }
        async Task Churn(string prefix)
        {
            for (var at = 0; at < 3 * store.MaxSlots; at++) await Save(prefix + at.ToString(System.Globalization.CultureInfo.InvariantCulture));
        }
        var first = await Save("Kept");
        var firstVersion = first.Version;
        var gone = await Save("Gone");
        var slow = Numbered(store, await IndexFileChecks.Database(world, name: "Gone", credit: gone));
        store.Drop(Scope(), IndexUnitKind.Database, "Gone", null);
        await store.Idle();
        await Churn("Churn");
        check(store.SlotCount <= store.MaxSlots, $"idle slots past the bound go: the table stays at most its bound ({store.SlotCount})");
        // A read begun before a drop whose slot went is still not saved: the drop's number stays as a floor.
        var skipped = store.Counts.Skipped;
        store.Save(Scope(), IndexUnitKind.Database, slow);
        await store.Idle();
        check(store.Counts.Skipped == skipped + 1 && store.Find(Scope(), IndexUnitKind.Database, "Gone") is null,
            "a read begun before its unit was dropped is not saved after the dropped slot went, so the database never comes back");
        // A unit whose slot went starts above every version made before: no copy passes as built on the version it had.
        var again = await Save("Kept", extraTables: 1);
        check(again.Version > firstVersion && store.Find(Scope(), IndexUnitKind.Database, "Kept") is not null,
            $"a unit saved again after its slot went gets a version above any made before ({firstVersion}, {again.Version})");
        // A new file (a key change): reads taken before it count as number 0. The floor stands only for reads begun before
        // the drop it holds, so one begun after it is saved insert-only, while the read begun before the drop is still not.
        var after = Numbered(store, await IndexFileChecks.Database(world, name: "Fresh"));
        store.Configure(Args(folder, key: OtherKey));
        await store.Idle();
        check(Until(() => store.Saves, 10_000), "the store opens a new file under the new key");
        skipped = store.Counts.Skipped;
        store.Save(Scope(), IndexUnitKind.Database, after);
        store.Save(Scope(), IndexUnitKind.Database, slow);
        await store.Idle();
        check(store.Find(Scope(), IndexUnitKind.Database, "Fresh") is not null && store.Find(Scope(), IndexUnitKind.Database, "Gone") is null
            && store.Counts.Skipped == skipped + 1,
            "in a new file, a dropped slot's floor refuses only reads begun before its drop: a number-0 read begun after it is saved");
    }

    // ---- Startup past one batch ----

    private static async Task Paging(Action<bool, string> check)
    {
        const int Count = 300;
        using var folder = new Folder();
        using var store = await Open(folder, "clearText");
        var world = new World();
        static string NameAt(int at) => "Db" + at.ToString("D3", System.Globalization.CultureInfo.InvariantCulture);
        for (var at = 0; at < Count; at++)
            store.Save(Scope(), IndexUnitKind.Database, Numbered(store, await IndexFileChecks.Database(world, name: NameAt(at), extraTables: at == Count - 1 ? 3 : 2)));
        await store.Idle();
        Dictionary<string, long> Rows() => folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT id, generation FROM units WHERE generation IS NOT NULL";
            using var row = command.ExecuteReader();
            var rows = new Dictionary<string, long>(StringComparer.Ordinal);
            while (row.Read()) rows[Convert.ToHexStringLower((byte[])row.GetValue(0))] = row.GetInt64(1);
            return rows;
        });
        bool Matches(List<SavedUnit> listed, int count)
        {
            var rows = Rows();
            return listed.Count == count && listed.Select(unit => unit.Database).Distinct(StringComparer.Ordinal).Count() == count
                && listed.All(unit => rows.TryGetValue(Convert.ToHexStringLower(unit.Identity), out var generation) && generation == unit.Generation);
        }

        // With room for the names: every row once, each with its names held, given back by Holding.
        var roomy = new World();
        store.Budget = roomy.Budget;
        var listed = store.List(Scope(), out var unreadable);
        var held = listed.All(unit => unit.Hold is { Bytes: > 0 } && unit.NamesBlock is not null);
        using (IndexStore.Holding(listed)) { }
        check(Matches(listed, Count) && unreadable == 0 && held && roomy.Budget.Used == 0 && listed.All(unit => unit.NamesBlock is null),
            "startup lists a scope past one batch, every unit once with its names held, and Holding gives back the reservations and the inline blocks");
        // Without room for the names (headers first): every row once, none held.
        store.Budget = new IndexBudget(16);
        listed = store.List(Scope());
        check(Matches(listed, Count) && listed.All(unit => unit.Hold is null && unit.NamesBlock is null) && store.Budget.Used == 0,
            "when the scope's names exceed the free room, startup lists the headers alone, every unit once");

        // Saves that commit between two batches (another connection of the principal): a unit already read moves past the cursor,
        // one not yet read moves before it. Each is listed once, under its new generation.
        store.Budget = roomy.Budget;
        store.Listed = batch =>
        {
            if (batch != 1) return;
            store.Save(Scope(), IndexUnitKind.Database, Numbered(store, IndexFileChecks.Database(world, name: NameAt(0), extraTables: 5).GetAwaiter().GetResult()));
            store.Save(Scope(), IndexUnitKind.Database, Numbered(store, IndexFileChecks.Database(world, name: NameAt(Count - 1)).GetAwaiter().GetResult()));
            store.Idle().GetAwaiter().GetResult();
        };
        try { listed = store.List(Scope()); }
        finally { store.Listed = null; }
        using (IndexStore.Holding(listed)) { }
        check(Matches(listed, Count) && roomy.Budget.Used == 0,
            "a unit saved again between two batches is listed once under its new generation, whether its row moved past the cursor or before it");

        // A swap that has committed but is not yet counted when the pass ends (its row moved before the cursor) is read again too.
        using (var entered = new ManualResetEventSlim())
        using (var release = new ManualResetEventSlim())
        {
            var armed = 1;
            store.Swapped = _ =>
            {
                if (Interlocked.Exchange(ref armed, 0) == 0) return;
                entered.Set();
                release.Wait();
            };
            store.Listed = batch =>
            {
                if (batch != 1) return;
                store.Save(Scope(), IndexUnitKind.Database, Numbered(store, IndexFileChecks.Database(world, name: NameAt(Count - 1), extraTables: 1).GetAwaiter().GetResult()));
                entered.Wait();
            };
            try { listed = store.List(Scope()); }
            finally
            {
                store.Listed = null;
                release.Set();
                store.Swapped = null;
            }
            await store.Idle();
            using (IndexStore.Holding(listed)) { }
            check(Matches(listed, Count) && roomy.Budget.Used == 0,
                "a unit whose swap committed during a pass but was not yet counted when the pass ended is still listed, under its new generation");
        }

        // A load takes the inline block: nothing of it stays with the listed unit.
        listed = store.List(Scope());
        var loading = new World();
        var loaded = store.Load(listed[0], loading.Connection, loading.Limits, loading.Pool);
        var taken = listed[0].NamesBlock is null && listed[0].Hold is { Bytes: 0 };
        if (loaded.Value is { } read) loading.Connection.Abandon(read);
        using (IndexStore.Holding(listed)) { }
        check(loaded.Problem == IndexFileProblem.None && taken && roomy.Budget.Used == 0, "a load takes the listed unit's inline names block, which the unit no longer holds");

        // Clear figures that are not integers (the tables are not STRICT) never move the keyset: those rows are not read, and the
        // rest are listed once each.
        Exec(folder, "UPDATE units SET names_bytes = '' WHERE rowid IN (SELECT rowid FROM units WHERE generation IS NOT NULL ORDER BY rowid LIMIT 45)");
        listed = store.List(Scope(), out unreadable);
        using (IndexStore.Holding(listed)) { }
        await store.Idle();
        check(Matches(listed, Count - 45) && unreadable == 0 && folder.Units == Count && roomy.Budget.Used == 0,
            "rows whose clear figures are not integers are passed over, never repeating the batches, and the others are each listed once");

        // A negative clear names figure contradicts any header: startup counts the row unreadable (a figure below -1 included,
        // which the keyset still reaches), and a lookup finds no unit.
        store.Budget = new IndexBudget(16);
        var negative = Live(folder, store, 3);
        var baseline = store.List(Scope()).Count;
        Exec(folder, "UPDATE units SET names_bytes = -1 WHERE rowid = @rowid", ("@rowid", negative[0].RowId));
        Exec(folder, "UPDATE units SET names_bytes = -5 WHERE rowid = @rowid", ("@rowid", negative[1].RowId));
        var hints = folder.Hints;
        var negativeListed = store.List(Scope(), out unreadable);
        await store.Idle();
        check(unreadable == 2 && negativeListed.Count == baseline - 2 && folder.Hints == hints + 2,
            $"rows whose clear names figure is negative (-1, -5) are counted unreadable and become hint rows, never listed as units ({unreadable})");
        Exec(folder, "UPDATE units SET names_bytes = -1 WHERE rowid = @rowid", ("@rowid", negative[2].RowId));
        var found = store.Find(Scope(), IndexUnitKind.Database, negative[2].Name);
        await store.Idle();
        check(found is null, "a lookup of a row whose clear names figure is negative finds no unit");
    }

    /// <summary>A unit's names share is never less than its inline block, whatever its clear figure says.</summary>
    private static async Task NamesShare(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder, "clearText");
        var world = Connected(store);
        world.Connection.Put(await Read(store, world));
        await store.Idle();
        // A clear-text header is anyone's to seal: one that understates its names, with the row's figure to match.
        var (id, generation, salt, header, block) = folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT u.id, u.generation, u.salt, u.header, n.block FROM units u JOIN unit_names n ON n.unit = u.id AND n.generation = u.generation WHERE u.generation IS NOT NULL";
            using var row = command.ExecuteReader();
            row.Read();
            return ((byte[])row.GetValue(0), row.GetInt64(1), (byte[])row.GetValue(2), (byte[])row.GetValue(3), (byte[])row.GetValue(4));
        });
        var storeId = folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT store_id FROM meta";
            return (byte[])command.ExecuteScalar()!;
        });
        var seal = IndexStoreKeys.From(Key, encrypted: false).For(storeId, id, generation, salt);
        var (summary, sync) = IndexStore.ReadHeaderPayload(seal.OpenHeader(header)!)!.Value;
        Exec(folder, "UPDATE units SET header = @header, names_bytes = 1 WHERE id = @id",
            ("@header", seal.SealHeader(IndexStore.HeaderPayload(summary with { NamesBytes = 1 }, sync))), ("@id", id));
        var budget = new World().Budget;
        store.Budget = budget;
        var listed = store.List(Scope());
        var share = listed.SingleOrDefault()?.Hold?.Bytes ?? 0;
        var inline = listed.SingleOrDefault()?.NamesBlock;
        using (IndexStore.Holding(listed)) { }
        // The reservation (the figures' sum) can't cover the block, so it is not read: the load reads it later, charged then.
        check(listed.Count == 1 && (inline is null || share >= inline.Length) && budget.Used == 0,
            $"a unit whose clear names figure understates its inline block never holds the block for less than it is ({share} of {block.Length}, {inline?.Length})");
        world.Connection.Dispose();
    }

    // ---- Marks at the swap's commit, marked rows, failed seeds ----

    private static DatabaseIndex Dataset(IndexStore store, World world, List<BigQueryEntry> entries, string project, string dataset)
    {
        var seen = store.StaleSeq;
        var read = IndexFileChecks.Dataset(world, entries);
        return new DatabaseIndex(project, read.Table, read.Bytes, read.Modules, read.Cut) { Dataset = dataset, Facts = read.Facts, StaleSeen = seen };
    }

    /// <summary>A DDL mark that lands after a save's encode, while its swap waits to commit, drops the save there (Generations,
    /// Checked again at the commit): a dataset's own mark and its project's.</summary>
    private static async Task CommitMarks(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var scope = IndexStoreScope.BigQuery("bigquery:user:committing@example.com")!;
        var world = Connected(store, scope);
        var entries = IndexFileChecks.DatasetEntries();
        var swaps = 0;
        store.Swapped = _ => Interlocked.Increment(ref swaps);
        void MarkAtCommit(string? dataset)
        {
            var armed = 1;
            store.Committing = _ => { if (Interlocked.Exchange(ref armed, 0) == 1) store.MarkStale(scope, "proj", dataset); };
        }
        MarkAtCommit("ds");
        var (saved, skipped) = (store.Counts.Saved, store.Counts.Skipped);
        store.Save(scope, IndexUnitKind.Dataset, Dataset(store, world, entries, "proj", "ds"));
        await store.Idle();
        check(swaps == 0 && store.Counts.Saved == saved && store.Counts.Skipped == skipped + 1 && folder.Units == 0 && folder.Hints == 1 && folder.Blocks == 0
            && store.Admission == (0, 0), "a dataset's mark that lands after its save's encode drops the save at the swap's commit: nothing pre-DDL is ever current, and its blocks go");
        store.Committing = null;
        store.Save(scope, IndexUnitKind.Dataset, Dataset(store, world, entries, "proj", "other"));
        await store.Idle();
        var before = Volatile.Read(ref swaps);
        MarkAtCommit(null);
        (saved, skipped) = (store.Counts.Saved, store.Counts.Skipped);
        store.Save(scope, IndexUnitKind.Dataset, Dataset(store, world, entries, "proj", "other"));
        await store.Idle();
        store.Committing = null;
        store.Swapped = null;
        check(before == 1 && swaps == 2 && store.Counts.Saved == saved + 1 && store.Counts.Skipped == skipped && folder.Units == 1
            && store.Find(scope, IndexUnitKind.Dataset, "proj", "other") is not null,
            "a whole project's mark that lands as a dataset's swap waits keeps its stored row and lets the save commit (D13)");
        world.Connection.Dispose();
    }

    /// <summary>A generation at or below its row's last mark is marked (Generations): never listed or found, and its row becomes a hint row.</summary>
    private static async Task MarkedRows(Action<bool, string> check)
    {
        using var folder = new Folder();
        var scope = IndexStoreScope.BigQuery("bigquery:user:marked-rows@example.com")!;
        using (var store = await Open(folder))
        {
            var world = Connected(store, scope);
            var entries = IndexFileChecks.DatasetEntries();
            store.Save(scope, IndexUnitKind.Dataset, Dataset(store, world, entries, "proj", "ds"));
            store.Save(scope, IndexUnitKind.Dataset, Dataset(store, world, entries, "proj", "kept"));
            await store.Idle();
            world.Connection.Dispose();
        }
        var listing = folder.Scalar("SELECT MIN(listing_seq) FROM units");
        var marked = Convert.ToHexStringLower(folder.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT id FROM units WHERE rowid = (SELECT MIN(rowid) FROM units)";
            return (byte[])command.ExecuteScalar()!;
        }));
        Exec(folder, "UPDATE units SET last_mark = listing_seq WHERE rowid = (SELECT MIN(rowid) FROM units)");
        using var reopened = await Open(folder);
        var listed = reopened.List(scope);
        var found = reopened.Find(scope, IndexUnitKind.Dataset, "proj", "ds") is not null || reopened.Find(scope, IndexUnitKind.Dataset, "proj", "kept") is not null;
        await reopened.Idle();
        check(listing > 0 && listed.Count == 1 && listed[0].Name != marked && found && folder.Units == 1 && folder.Hints == 1 && !folder.UnitNames.Contains(marked),
            "a generation at or below its row's last mark is never listed or found as current, and its row becomes the hint row the mark should have left");
    }

    /// <summary>A mark whose slot's seed read fails is queued again like one whose write fails: neither a dataset's mark nor the
    /// rest of a project's is lost.</summary>
    private static async Task SeedFailures(Action<bool, string> check)
    {
        using var folder = new Folder();
        var scope = IndexStoreScope.BigQuery("bigquery:user:seeding@example.com")!;
        var entries = IndexFileChecks.DatasetEntries();
        using (var first = await Open(folder))
        {
            var world = Connected(first, scope);
            foreach (var dataset in new[] { "one", "two", "three" }) first.Save(scope, IndexUnitKind.Dataset, Dataset(first, world, entries, "proj", dataset));
            await first.Idle();
            world.Connection.Dispose();
        }
        // A new session: no slot is seeded, so each mark reads its row first.
        using var store = await Open(folder);
        var failures = 1;
        store.Seeding = _ => { if (Interlocked.Decrement(ref failures) >= 0) throw new IndexDbException(IndexDbFailure.Io, "failing for the check"); };
        store.MarkStale(scope, "proj", "one");
        await store.Idle();
        check(store.Counts.Failed == 1 && folder.Hints == 1 && store.Find(scope, IndexUnitKind.Dataset, "proj", "one") is null && store.Status is { Mode: "encrypted" },
            "a dataset's mark whose seed read fails once is queued again and written");
        Interlocked.Exchange(ref failures, 1);
        store.MarkStale(scope, "proj", "two");
        await store.Idle();
        store.Seeding = null;
        check(store.Counts.Failed == 2 && folder.Units == 1 && folder.Hints == 2 && store.Status is { Mode: "encrypted" },
            "a second dataset mark whose seed read fails once is queued again and written");
        store.MarkStale(scope, "proj", null);
        await store.Idle();
        check(folder.Units == 1 && store.Find(scope, IndexUnitKind.Dataset, "proj", "three") is not null,
            "a whole project's mark keeps remaining stored dataset rows (D13)");
    }

    /// <summary>An epoch that ends gives back startup's names reservations and drops the sealed Names blocks they paid for.</summary>
    private static async Task EpochNames(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);
        world.Connection.Put(await Read(store, world));
        await store.Idle();
        var budget = new World().Budget;
        store.Budget = budget;
        var listed = store.List(Scope());
        var held = listed.SingleOrDefault() is { NamesBlock: not null, Hold.Bytes: > 0 } && budget.Used > 0;
        await store.ClearAsync();
        await store.Idle();
        check(held && listed.Single().NamesBlock is null && listed.Single().Hold is { Bytes: 0 } && budget.Used == 0,
            "a Clear while listed units hold startup's names reservations gives each back and drops its sealed Names block with it");
        world.Connection.Dispose();
    }

    /// <summary>A Names section past one block goes to <c>parts</c>, block 0 included (held back until block 1 comes), never inline,
    /// and loads back whole.</summary>
    private static async Task NamesBlocks(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = new World();
        var read = await Read(store, world, extraTables: 12_000);
        store.Save(Scope(), IndexUnitKind.Database, read);
        await store.Idle();
        var listed = store.List(Scope());
        var unit = listed.SingleOrDefault();
        var blocks = unit?.Summary.Blocks[(int)IndexSection.Names] ?? 0;
        var inline = folder.Scalar("SELECT COUNT(*) FROM unit_names");
        var parted = folder.Scalar($"SELECT COUNT(*) FROM parts WHERE section = {(int)IndexSection.Names}");
        var numbered = folder.Scalar($"SELECT COUNT(DISTINCT block_no) FROM parts WHERE section = {(int)IndexSection.Names} AND block_no BETWEEN 0 AND {blocks - 1}");
        check(unit is not null && blocks > 1 && inline == 0 && parted == blocks && numbered == blocks && unit.NamesBlock is null,
            $"a Names section past one block is saved to parts, every block of it, none inline, and startup lists it without one ({blocks} blocks, {parted} in parts, {inline} inline)");
        var again = new World();
        var loaded = unit is null ? default : store.Load(unit, again.Connection, again.Limits, again.Pool);
        check(loaded.Problem == IndexFileProblem.None && loaded.Value is { } back && IndexFileChecks.Dump(back) == IndexFileChecks.Dump(read),
            "a unit whose Names are in parts loads back whole and equal to the read that was saved: " + loaded.Problem);
    }

    /// <summary>A save's sealed header counts against the disk limit: blocks that just fit and a header past it are refused.</summary>
    private static async Task HeaderAdmission(Action<bool, string> check)
    {
        long stored, header;
        using (var measured = new Folder())
        using (var store = await Open(measured))
        {
            var world = Connected(store);
            world.Connection.Put(await Read(store, world));
            await store.Idle();
            (stored, header) = (measured.Scalar("SELECT stored_bytes FROM units"), measured.Scalar("SELECT octet_length(header) FROM units"));
            world.Connection.Dispose();
        }
        using var folder = new Folder();
        using var limited = await Open(folder);
        limited.LimitForChecks = stored - header;
        var again = Connected(limited);
        again.Connection.Put(await Read(limited, again));
        await limited.Idle();
        check(header > 0 && limited.Counts is { Refused: 1, Saved: 0 } && folder.Units == 0 && folder.Scalar("SELECT too_large FROM units") == 1
            && folder.Scalar("SELECT last_bytes FROM units") == stored && folder.Blocks == 0 && limited.Status is { Bytes: 0 } && limited.Admission == (0, 0),
            "a save whose blocks just fit the disk limit and whose header does not is refused, so the store never passes the limit");
        again.Connection.Dispose();
    }

    /// <summary>Lowering the disk limit (the same folder, mode and key) deletes nothing already saved: only later saves meet it.</summary>
    private static async Task LowerLimit(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);
        var sales = await Read(store, world);
        world.Connection.Put(sales);
        world.Connection.Put(await Read(store, world, name: "Other"));
        await store.Idle();
        var (files, units, bytes) = (folder.Databases, folder.Units, store.Status!.Bytes);
        var replaced = 0;
        store.Applying = _ => Interlocked.Increment(ref replaced);
        var lowered = store.Configure(Args(folder, limitMiB: IndexStoreLimits.MinDiskMiB));
        await store.Idle();
        store.Applying = null;
        check(replaced == 0 && units == 2 && folder.Databases.SequenceEqual(files) && folder.Units == 2 && lowered is { Files: 2 } && lowered.Bytes == bytes
            && lowered.LimitBytes == IndexStoreLimits.MinDiskMiB * 1024L * 1024 && store.Find(Scope(), IndexUnitKind.Database, Database) is not null
            && store.Find(Scope(), IndexUnitKind.Database, "Other") is not null,
            "lowering the disk limit keeps the store's file and every unit saved in it, and still finds them");
        // Below what is stored: nothing saved goes, and the next larger save is refused with a too-large hint row.
        store.LimitForChecks = bytes - 1;
        world.Connection.Put(await Read(store, world, credit: sales, extraTables: 200));
        await store.Idle();
        check(store.Counts.Refused == 1 && folder.Units == 1 && store.Find(Scope(), IndexUnitKind.Database, "Other") is not null
            && folder.Scalar("SELECT COUNT(*) FROM units WHERE too_large = 1 AND generation IS NULL") == 1,
            "past a lowered limit the units saved stay, and a larger save is refused with a too-large hint row");
        world.Connection.Dispose();
    }

    // ---- Names ----

    private static void Names(Action<bool, string> check)
    {
        var nameKey = IndexStoreNames.NameKey(Key);
        string Name(IndexStoreScope scope, IndexUnitKind kind, string database, string? dataset = null, byte[]? under = null)
        {
            var scopeId = IndexStoreNames.ScopeId(under ?? nameKey, scope);
            return Convert.ToHexStringLower(scopeId) + Convert.ToHexStringLower(IndexStoreNames.UnitId(under ?? nameKey, scopeId, kind, database, dataset));
        }
        var name = Name(Scope(), IndexUnitKind.Database, Database);
        check(new[] { "prodsql", "distinctive", "inst1", "sales", "0105", "6c6f67696e" }.All(part => !name.Contains(part, StringComparison.OrdinalIgnoreCase)),
            "a unit's id and its scope's are HMACs, with nothing of the server's, login's or database's name in them");
        check(Name(Scope(), IndexUnitKind.Database, Database) == name && Name(Scope("  prodsql-distinctive\\inst1 "), IndexUnitKind.Database, Database) == name,
            "the same server and login name the same unit, however the server's own name was cased or padded (two profiles share it)");
        var others = new[]
        {
            Name(Scope("OTHERSQL\\INST1"), IndexUnitKind.Database, Database), Name(Scope(login: "sid:0106"), IndexUnitKind.Database, Database),
            Name(Scope(), IndexUnitKind.Database, "sales"), Name(Scope(), IndexUnitKind.Server, Database), Name(Scope(), IndexUnitKind.Agent, Database),
            Name(IndexStoreScope.SqlServer(Server, Login, ownDatabase: true, database: "AppDb")!, IndexUnitKind.Database, Database),
            Name(IndexStoreScope.SqlServer(Server, Login, ownDatabase: true, database: "OtherDb")!, IndexUnitKind.Database, Database),
            Name(IndexStoreScope.BigQuery("bigquery:user:a@example.com")!, IndexUnitKind.Dataset, Database, "ds"),
            Name(IndexStoreScope.BigQuery("bigquery:user:b@example.com")!, IndexUnitKind.Dataset, Database, "ds"),
            Name(IndexStoreScope.BigQuery("bigquery:user:a@example.com")!, IndexUnitKind.Dataset, Database, "other"),
            Name(IndexStoreScope.BigQuery("bigquery:user:a@example.com")!, IndexUnitKind.Dataset, "Other", "ds"),
            Name(Scope(), IndexUnitKind.Database, Database, under: IndexStoreNames.NameKey(OtherKey))
        };
        check(others.All(other => other != name) && others.Distinct(StringComparer.Ordinal).Count() == others.Length,
            "another server, login, contained user's database, principal, kind, database, project or dataset, and another store's key, each name another unit");
        check(Name(Scope(), IndexUnitKind.Database, "a", null) != Name(Scope(), IndexUnitKind.Database, "", "a")
            && IndexStoreNames.ScopeTag(IndexStoreNames.ScopeId(nameKey, IndexStoreScope.SqlServer("A", "BC")!)) != IndexStoreNames.ScopeTag(IndexStoreNames.ScopeId(nameKey, IndexStoreScope.SqlServer("AB", "C")!)),
            "names are length-prefixed before they are hashed, so no two lists of names run together into one");
        var resourceScope = IndexStoreNames.ScopeId(nameKey, IndexStoreScope.Resource);
        var resource = Convert.ToHexStringLower(IndexStoreNames.UnitId(nameKey, resourceScope, IndexFileChecks.ResourceKey));
        check(new[] { IndexFileChecks.ResourceKey with { Version = "17.0.1000.8" }, IndexFileChecks.ResourceKey with { Edition = 5 }, IndexFileChecks.ResourceKey with { Count = 5 },
                IndexFileChecks.ResourceKey with { Latest = null }, IndexFileChecks.ResourceKey with { Checksum = 43 }, IndexFileChecks.ResourceKey with { Definitions = false } }
                .All(key => Convert.ToHexStringLower(IndexStoreNames.UnitId(nameKey, resourceScope, key)) != resource),
            "the shared resource set is named by its key alone, every field of it");
        check(IndexStoreScope.SqlServer(null, Login) is null && IndexStoreScope.SqlServer(" ", Login) is null && IndexStoreScope.SqlServer(Server, null) is null
            && IndexStoreScope.SqlServer(Server, "") is null && IndexStoreScope.SqlServer(Server, Login, ownDatabase: true) is null && IndexStoreScope.BigQuery(null) is null
            && IndexStoreScope.BigQuery("") is null && new IndexStore().Sink(null) is null,
            "a connection whose server or account was not established, or a contained user whose database is unknown, has no scope, and nothing of it is saved");
        var surrogate = "sales_\uD83D";
        var own = new byte[] { 1, 2, 3 };
        check(IndexStoreNames.TryReadSync(IndexStoreNames.Sync(surrogate, null, own), out var database, out var dataset, out var read) && database == surrogate && dataset is null && read.SequenceEqual(own)
            && IndexStoreNames.TryReadSync(IndexStoreNames.Sync("proj", "ds_İ", []), out database, out dataset, out read) && database == "proj" && dataset == "ds_İ" && read.Length == 0
            && !IndexStoreNames.TryReadSync([], out _, out _, out _) && !IndexStoreNames.TryReadSync([2, 0, 0, 0], out _, out _, out _) && !IndexStoreNames.TryReadSync([1, 9, 0, 65, 0, 0], out _, out _, out _)
            && !IndexStoreNames.TryReadSync(IndexStoreNames.Sync("proj", "ds", [])[..^1], out _, out _, out _),
            "a header's sync state carries the unit's names (an unpaired surrogate as it was) before the builder's bytes, and anything else is refused");
        var sync = new BigQuerySync(true, 7, 2, 3);
        check(BigQuerySync.From(sync.ToBytes()) == sync && BigQuerySync.From(new BigQuerySync(false, 0, 0, 0).ToBytes()) == new BigQuerySync(false, 0, 0, 0)
            && BigQuerySync.From([]) is null && BigQuerySync.From([.. sync.ToBytes(), 0]) is null && BigQuerySync.From([1, .. sync.ToBytes()[1..]]) is null && BigQuerySync.From([3, .. sync.ToBytes()[1..]]) is null
            && BigQuerySync.From((sync with { Listing = "00112233445566778899aabbccddeeff" }).ToBytes()) is { Listing: "00112233445566778899aabbccddeeff" },
            "a BigQuery dataset's sync state round-trips, and bytes another version wrote read as none");
    }

    // ---- What must not be saved, and what is saved as what it is ----

    private static DatabaseIndex Numbered(IndexStore store, DatabaseIndex read)
    {
        read.Number = store.ReadNumber();
        return read;
    }

    private static async Task NotSaved(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);

        // A read that failed part way is held when nothing was held before, and never saved.
        var partial = new DatabaseReader(Database, world.Limits, world.Pool) { Number = store.ReadNumber() };
        var broken = IndexFileChecks.DatabaseBatch(children: true, definitions: true);
        broken.FailAtResult = 1;
        try { await partial.ReadAsync(broken, true, CancellationToken.None); }
        catch (InvalidOperationException) { }
        ObjectSearchService.KeepPartial(partial, held: false, ObjectSearchService.Holding(world.Connection, children: true));
        await store.Idle();
        check(world.Connection.Get(Database) is { FailedPart: true } && folder.Units == 0 && store.Counts.Saved == 0, "a read that failed part way is held and not saved");

        // A read its builder marks as not to be saved, a BigQuery project's own entry, and a read with too large a sync state.
        var unsaved = Numbered(store, await IndexFileChecks.Database(world, name: "Unsaved"));
        unsaved.SaveWhenHeld = false;
        world.Connection.Put(unsaved);
        var heavy = Numbered(store, await IndexFileChecks.Database(world, name: "Heavy"));
        heavy.Sync = new byte[IndexStoreLimits.SyncBytes + 1];
        world.Connection.Put(heavy);
        var bigQuery = Connected(store, IndexStoreScope.BigQuery("bigquery:user:a@example.com"));
        bigQuery.Connection.Put(Numbered(store, await IndexFileChecks.Database(bigQuery, name: "a-project")));
        var mixed = IndexFileChecks.Dataset(world, IndexFileChecks.DatasetEntries());
        world.Connection.Put(mixed);
        await store.Idle();
        check(folder.Units == 0 && store.Counts.Saved == 0, "a read marked as not to be saved, one whose sync state is past the limit, a BigQuery project's own entry, and a dataset on a SQL Server connection are not saved");

        // A read without children and a read without definitions are saved, and their headers say so.
        var bare = Numbered(store, await IndexFileChecks.Database(world, children: false, name: "Bare"));
        ObjectSearchService.Holding(world.Connection, children: false)(bare);
        var names = Numbered(store, await IndexFileChecks.Database(world, definitions: false, name: "NamesOnly"));
        ObjectSearchService.Holding(world.Connection, children: true)(names);
        var withSync = Numbered(store, await IndexFileChecks.Database(world, name: "Fingerprinted"));
        withSync.Sync = new byte[] { 9, 8, 7 };
        withSync.Extra = new byte[] { 1, 2, 3, 4 };
        world.Connection.Put(withSync);
        await store.Idle();
        var saved = store.List(Scope());
        var again = new World();
        var loadedExtra = store.Load(saved.Single(unit => unit.Database == "Fingerprinted"), again.Connection, again.Limits, again.Pool);
        check(saved.Count == 3 && saved.Single(unit => unit.Database == "Bare").Header is { Children: false, Definitions: true }
            && saved.Single(unit => unit.Database == "NamesOnly").Header is { Children: true, Definitions: false }
            && saved.Single(unit => unit.Database == "Fingerprinted").Sync.SequenceEqual(new byte[] { 9, 8, 7 }) && loadedExtra.Extra is { } extra && extra.SequenceEqual(new byte[] { 1, 2, 3, 4 }),
            "a read without children and a read without definitions are saved as such in their headers, and a builder's sync state and extra bytes come back with the unit");
        if (loadedExtra.Value is { } value) again.Connection.Abandon(value);

        // A connection with no scope, a disconnected index, and a store that is not configured or does not save.
        var before = store.Counts.Saved;
        var scopeless = new World();
        scopeless.Connection.Sink = store.Sink(IndexStoreScope.SqlServer(null, Login));
        scopeless.Connection.Put(Numbered(store, await IndexFileChecks.Database(scopeless)));
        var gone = Connected(store, Scope("GONE"));
        gone.Connection.Dispose();
        gone.Connection.Put(Numbered(store, await IndexFileChecks.Database(gone)));
        await store.Idle();
        check(store.Counts.Saved == before && store.List(Scope("GONE")).Count == 0, "a connection without a scope and a disconnected index save nothing");
        using var unconfigured = new IndexStore();
        var silent = Connected(unconfigured);
        silent.Connection.Put(await IndexFileChecks.Database(silent));
        await unconfigured.Idle();
        check(unconfigured.Counts.Saved == 0 && unconfigured.List(Scope()).Count == 0 && unconfigured.Find(Scope(), IndexUnitKind.Database, Database) is null
            && (await unconfigured.ClearAsync()) is { Files: 0, Bytes: 0, Kept: 0 }, "a store main has not configured saves, lists and clears nothing");
        world.Connection.Dispose();
        bigQuery.Connection.Dispose();
    }

    // ---- The queue ----

    private static async Task Queue(Action<bool, string> check)
    {
        // One entry per unit: reads of a unit queued behind a save in flight are written once, the newest.
        {
            using var folder = new Folder();
            using var store = await Open(folder);
            var world = Connected(store);
            using var held = new Held(store);
            world.Connection.Put(Numbered(store, await IndexFileChecks.Database(world, name: "First")));
            held.WaitEntered();
            DatabaseIndex? last = null;
            for (var round = 0; round < 3; round++)
            {
                last = Numbered(store, await IndexFileChecks.Database(world, credit: last, extraTables: round, name: "Busy"));
                world.Connection.Put(last);
            }
            held.Release();
            await store.Idle();
            var saved = store.Find(Scope(), IndexUnitKind.Database, "Busy");
            check(store.Counts.Saved == 2 && folder.Units == 2 && saved?.Header.ReadAt == last!.ReadAt && saved.Header.Objects == last.Table.Count,
                "three reads of a database queued behind a save are written once, as the newest");
            world.Connection.Dispose();
        }
        // A newer read of the unit being written stops that write and takes its place; the stopped write's blocks go.
        {
            using var folder = new Folder();
            using var store = await Open(folder);
            var world = Connected(store);
            using var held = new Held(store);
            var first = Numbered(store, await IndexFileChecks.Database(world));
            world.Connection.Put(first);
            held.WaitEntered();
            var second = Numbered(store, await IndexFileChecks.Database(world, credit: first, extraTables: 2));
            world.Connection.Put(second);
            held.Release();
            await store.Idle();
            var saved = store.Find(Scope(), IndexUnitKind.Database, Database);
            check(store.Counts is { Saved: 1, Failed: 0 } && folder.Units == 1 && saved?.Header.Objects == second.Table.Count && saved.Header.ReadAt == second.ReadAt
                && folder.Scalar("SELECT COUNT(DISTINCT generation) FROM parts") == 1,
                "a newer read of the unit being written stops that write (no failure, none of its blocks left) and is the one saved");
            world.Connection.Dispose();
        }
        // A unit dropped as gone while its save is queued, or being written, is not saved.
        {
            using var folder = new Folder();
            using var store = await Open(folder);
            var world = Connected(store);
            using var held = new Held(store);
            world.Connection.Put(Numbered(store, await IndexFileChecks.Database(world, name: "Writing")));
            held.WaitEntered();
            world.Connection.Put(Numbered(store, await IndexFileChecks.Database(world, name: "Queued")));
            world.Connection.Keep(new HashSet<string>(StringComparer.Ordinal));
            held.Release();
            await store.Idle();
            check(folder.Units == 0 && store.Counts.Failed == 0 && store.Status is { Files: 0, Bytes: 0 },
                "a database dropped as gone while its save is queued or being written leaves no unit");
            world.Connection.Dispose();
        }
        // A disconnect during a save withdraws the queued save and gives its memory back at once; the read being written keeps
        // its leased texts until its write finishes whole (it loads back), then drains to zero.
        {
            using var folder = new Folder();
            using var store = await Open(folder);
            var world = Connected(store);
            using var held = new Held(store);
            var writing = Numbered(store, await IndexFileChecks.Database(world, name: "Writing"));
            var writingDump = IndexFileChecks.Dump(writing);
            world.Connection.Put(writing);
            held.WaitEntered();
            var queued = Numbered(store, await IndexFileChecks.Database(world, name: "Queued", extraTables: 1));
            world.Connection.Put(queued);
            var beforeDispose = world.Budget.Used;
            world.Connection.Dispose();
            var whileWriting = world.Budget.Used;
            held.Release();
            await store.Idle();
            var afterWrite = world.Budget.Used;
            var again = new World();
            var loaded = store.List(Scope()).ToDictionary(unit => unit.Database, unit => store.Load(unit, again.Connection, again.Limits, again.Pool));
            check(whileWriting < beforeDispose && afterWrite == 0 && store.Counts is { Saved: 1, Failed: 0 } && loaded.Count == 1 && loaded["Writing"].Value is { } one && IndexFileChecks.Dump(one) == writingDump && !loaded.ContainsKey("Queued"),
                "a disconnect during a save withdraws the queued save, finishes the leased write in progress whole, and drains to zero once the write ends");
            foreach (var load in loaded.Values) if (load.Value is { } value) again.Connection.Abandon(value);
        }
        // K5: the shared set's save, queued when its last connection releases it, is withdrawn.
        {
            using var folder = new Folder();
            using var store = await Open(folder);
            var world = Connected(store);
            world.Catalog.Dropped = store.ReleasedResource;
            using var held = new Held(store);
            world.Connection.Put(Numbered(store, await IndexFileChecks.Database(world, name: "Writing")));
            held.WaitEntered();
            world.Connection.PutResource(await world.Catalog.AcquireAsync(IndexFileChecks.ResourceKey, _ => IndexFileChecks.ResourceObjects(world)));
            var beforeDispose = world.Budget.Used;
            world.Connection.Dispose();
            var whileWriting = world.Budget.Used;
            held.Release();
            await store.Idle();
            var afterWrite = world.Budget.Used;
            check(whileWriting < beforeDispose && afterWrite == 0 && store.Counts is { Saved: 1, Failed: 0 } && folder.Units == 1 && store.LoadResource(IndexFileChecks.ResourceKey, long.MaxValue).Value is null,
                "a shared set released by its last connection while its save is queued has that save withdrawn: nothing of it is written");
            using var search = new ObjectSearchService(new BigQueryIndexChecks.UnusedHost());
            check(search.Resources.Dropped == (Action<ResourceSet>)search.Store.ReleasedResource, "the service's catalog tells its store of each set it drops");
        }
        // A stop during a save leaves the earlier generation, and writes nothing queued.
        {
            using var folder = new Folder();
            var store = await Open(folder);
            var world = Connected(store);
            var first = Numbered(store, await IndexFileChecks.Database(world));
            world.Connection.Put(first);
            await store.Idle();
            var before = folder.Scalar("SELECT generation FROM units");
            using var held = new Held(store);
            world.Connection.Put(Numbered(store, await IndexFileChecks.Database(world, credit: first, extraTables: 3)));
            world.Connection.Put(Numbered(store, await IndexFileChecks.Database(world, name: "Never")));
            held.WaitEntered();
            var stopping = Task.Run(store.Dispose);
            while (!store.Stopped) await Task.Yield();
            held.Release();
            await stopping;
            await store.Idle();
            check(folder.Units == 1 && folder.Scalar("SELECT generation FROM units") == before && store.Counts.Saved == 1,
                "a stop during a save leaves the earlier generation as it was and writes nothing queued");
            world.Connection.Put(Numbered(store, await IndexFileChecks.Database(world, name: "AfterStop")));
            await store.Idle();
            check(folder.Units == 1 && store.Configure(Args(folder)).Mode == "unavailable", "a stopped store queues nothing more, and cannot be configured again");
        }
        // A BigQuery connection with no verified principal saves nothing.
        {
            using var anonymous = new Folder();
            using var unnamed = new ObjectSearchService(new BigQueryIndexChecks.UnusedHost());
            unnamed.Store.Configure(Args(anonymous));
            await unnamed.IndexBigQueryAsync(new ObjectIndexArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), AllProjects: false),
                new BigQueryIndexChecks.FakeBudgetSource(discoveredProjects: [], tablesPerDiscovered: 1, columnsPerTable: 1), CancellationToken.None);
            await unnamed.Store.Idle();
            check(anonymous.Units == 0 && anonymous.Hints == 0, "a BigQuery connection without a verified principal saves nothing");
        }
    }

    // ---- What was held before the store was told where it is, or under another key ----

    private static async Task Opened(Action<bool, string> check)
    {
        // A connection's index: reads held while the store is not configured are saved when it is, and again under a new key.
        {
            using var folder = new Folder();
            using var store = new IndexStore();
            var world = Connected(store);
            store.Opened = () => world.Connection.Announce(_ => true);
            world.Connection.Put(await IndexFileChecks.Database(world));
            world.Connection.PutServer(await IndexFileChecks.Server(world));
            world.Connection.PutResource(await world.Catalog.AcquireAsync(IndexFileChecks.ResourceKey, _ => IndexFileChecks.ResourceObjects(world)));
            var partial = await IndexFileChecks.Database(world, name: "Partial");
            partial.FailedPart = true;
            world.Connection.Put(partial);
            await store.Idle();
            var before = folder.Databases.Length;
            store.Configure(Args(folder));
            await store.Idle();
            check(before == 0 && folder.Units == 3 && store.List(Scope()).Select(unit => unit.Database).Order().SequenceEqual(new[] { ObjectSearchService.ServerScope, Database }.Order())
                && store.LoadResource(IndexFileChecks.ResourceKey, long.MaxValue).Value is not null,
                "reads an index held before the store was configured are saved once it is, but for the one that failed part way");
            var earlier = folder.UnitNames;
            store.Configure(Args(folder, key: OtherKey));
            await store.Idle();
            check(folder.Units == 3 && !folder.UnitNames.Intersect(earlier).Any() && store.List(Scope()).Count == 2, "after a new key the file under the old one is deleted and what is held is saved under the new one");
            store.Configure(Args(folder, "disabled"));
            await store.Idle();
            store.Configure(Args(folder, key: OtherKey));
            await store.Idle();
            check(folder.Units == 3, "turning saving off deletes the files, and turning it on again saves what is held without a rebuild");
            world.Connection.Dispose();
            store.Configure(Args(folder));
            await store.Idle();
            check(folder.Units == 0, "a disconnected index announces nothing");
        }
        // The service wires it: a BigQuery index built before main configured the store is saved when it does, but for a dataset
        // DDL marked stale since its read.
        {
            using var folder = new Folder();
            const string Principal = "bigquery:user:early@example.com";
            var scope = IndexStoreScope.BigQuery(Principal)!;
            var source = new BigQueryIndexChecks.FakeBudgetSource(discoveredProjects: ["disc-01", "disc-02"], tablesPerDiscovered: 2, columnsPerTable: 2) { PrincipalId = Principal };
            using var search = new ObjectSearchService(new BigQueryIndexChecks.UnusedHost());
            var id = Guid.NewGuid().ToString();
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            search.MarkStale(id, "disc-02", "ds");
            await search.Store.Idle();
            var before = folder.Databases.Length;
            search.Store.Configure(Args(folder));
            await search.Store.Idle();
            var saved = search.Store.List(scope);
            check(before == 0 && search.HeldOf(id).Count(read => read.Dataset is not null) == 3 && saved.Count == 2 && saved.All(unit => unit.Database != "disc-02")
                && saved.All(unit => BigQuerySync.From(unit.Sync) is { Pending: 0 }),
                "a BigQuery index built before the store was configured is saved once it is, but for a dataset marked stale since its read");
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
            await search.Store.Idle();
            check(search.Store.List(scope).Count == 3, "the stale dataset is saved by the build that reads it again");
        }
    }

    // ---- The service's two methods ----

    private static async Task Dispatch(Action<bool, string> check)
    {
        using var folder = new Folder();
        var json = new JsonSerializerOptions(JsonSerializerDefaults.Web)
        {
            DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
            UnmappedMemberHandling = System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow
        };
        var events = new List<object>();
        using var service = new SqlService(publish: value => { lock (events) events.Add(value); return true; });
        check(SqlService.MethodNames.Contains("explorer.indexStore.configure") && SqlService.MethodNames.Contains("explorer.indexStore.clear")
            && service.Sensitive("explorer.indexStore.configure") && !service.Sensitive("explorer.indexStore.clear")
            && service.LaneOf("explorer.indexStore.configure") == RequestLane.Control && service.LaneOf("explorer.indexStore.clear") == RequestLane.Control,
            "the store's two methods are announced, served on the control lane, and the one that carries the key is sensitive");
        async Task<string?> Code(string method, string body)
        {
            try { await service.DispatchAsync(method, JsonDocument.Parse(body).RootElement, json); return null; }
            catch (RequestException error) { return error.Code; }
            catch (JsonException) { return "JSON"; }
        }
        var folderJson = JsonSerializer.Serialize(folder.Path);
        var key = Convert.ToBase64String(Key);
        check(await Code("explorer.indexStore.configure", "{}") is not null
            && await Code("explorer.indexStore.configure", $$"""{"mode":"encrypted","folder":{{folderJson}},"limitMiB":2048,"key":"{{key}}","path":"x"}""") is not null
            && await Code("explorer.indexStore.clear", """{"all":true}""") is not null && service.Search.Store.Status is null,
            "the service refuses a configuration with missing or unknown members, and a clear with any member");
        check(await Code("explorer.indexStore.clear", "{}") == "NOT_READY", "a clear before main has configured the store is refused, not answered as nothing to clear");
        var configured = (IndexStoreStatus)await service.DispatchAsync("explorer.indexStore.configure",
            JsonDocument.Parse($$"""{"mode":"encrypted","folder":{{folderJson}},"limitMiB":2048,"key":"{{key}}"}""").RootElement, json);
        await service.Search.Store.Idle();
        service.ReportIndexMemory();
        IndexMemoryEvent? sent;
        lock (events) sent = events.OfType<IndexMemoryEvent>().LastOrDefault();
        var wire = sent is null ? "" : JsonSerializer.Serialize(sent, json);
        check(configured is { Mode: "encrypted", Files: 0 } && wire.Contains("\"store\":{\"mode\":\"encrypted\",\"files\":0,\"bytes\":0,\"limitBytes\":2147483648,\"pagesBytes\":", StringComparison.Ordinal)
            && wire.Contains("\"fileBytes\":", StringComparison.Ordinal)
            && sent?.Store is { PagesBytes: > 0, FileBytes: > 0 }
            && !wire.Contains(key, StringComparison.Ordinal) && !wire.Contains(IndexStoreLimits.FolderName, StringComparison.Ordinal),
            "once configured, the index's memory event carries the store's mode, files, bytes, limit, pagesBytes and fileBytes, and neither the key nor the folder");
        var world = Connected(service.Search.Store);
        world.Connection.Put(await Read(service.Search.Store, world));
        await service.Search.Store.Idle();
        service.ReportIndexMemory();
        lock (events) sent = events.OfType<IndexMemoryEvent>().LastOrDefault();
        check(sent?.Store is { Files: 1, Bytes: > 0, PagesBytes: > 0, FileBytes: > 0 }, "a save sends the event again with the store's new figures");
        var cleared = (IndexStoreClearResult)await service.DispatchAsync("explorer.indexStore.clear", JsonDocument.Parse("{}").RootElement, json);
        service.ReportIndexMemory();
        lock (events) sent = events.OfType<IndexMemoryEvent>().LastOrDefault();
        check(cleared is { Files: 1, Kept: 0 } && folder.Units == 0 && sent?.Store is { Files: 0, Bytes: 0 }, "the clear answers what it deleted, and the event follows");
        world.Connection.Dispose();
    }

    // ---- T-1c: Use tracking, sweep, page limit, vacuum, and flags ----

    private static async Task UseTracking(Action<bool, string> check)
    {
        using var folder = new Folder();
        var now = new DateTime(2026, 6, 1, 12, 0, 0, DateTimeKind.Utc);
        using var store = await Open(folder);
        store.Clock = () => now;
        var world = Connected(store);
        var sales = await Read(store, world, name: "Sales");
        var hr = await Read(store, world, name: "HR");
        var billing = await Read(store, world, name: "Billing");
        world.Connection.Put(sales);
        world.Connection.Put(hr);
        world.Connection.Put(billing);
        await store.Idle();
        var t0 = now.Ticks;

        long UsedAt(string dbName, IndexUnitKind kind = IndexUnitKind.Database, IndexStoreScope? scope = null, string? dataset = null)
        {
            var keys = IndexStoreKeys.From(Key, encrypted: true);
            var scopeId = IndexStoreNames.ScopeId(keys.Names, scope ?? Scope());
            var unitId = IndexStoreNames.UnitId(keys.Names, scopeId, kind, dbName, dataset);
            return folder.Query(connection =>
            {
                using var cmd = connection.CreateCommand();
                cmd.CommandText = "SELECT used_at FROM unit_use WHERE unit = @id";
                cmd.Parameters.AddWithValue("@id", unitId);
                return cmd.ExecuteScalar() is long v ? v : -1L;
            });
        }

        check(UsedAt("Sales") == t0 && UsedAt("HR") == t0 && UsedAt("Billing") == t0, "a save sets used_at to its own time so a just-written unit counts as used");

        // Search hit marks only the hit unit used, batched until FlushUses.
        now = now.AddMinutes(5);
        var (matcher, _) = SearchMatcher.Create("Orders", false, false, false, TimeSpan.FromSeconds(2));
        var query = new SearchQuery("Orders", false, false, false, true, false, null, "Sales", 50);
        var status = new ObjectIndexStatus("ready", 3, 3, world.Connection.Objects, 0, 0, [], true);
        var result = IndexSearch.Run(world.Connection, query, matcher!, world.Limits, status, CancellationToken.None);
        check(result.Hits.Count > 0 && UsedAt("Sales") == t0, "search hits are batched in memory before the 30 s flush");
        store.FlushUses();
        await store.Idle();
        check(UsedAt("Sales") == now.Ticks && UsedAt("HR") == t0, "flushing writes search-hit use into unit_use without touching unhit units");

        // SQL lookup marks looked-up database used.
        now = now.AddMinutes(5);
        var lookup = new IndexLookup(world.Connection, world.Budget, false, new LookupLedger.View(null, new HashSet<string>(), new Dictionary<string, (ObjectIndexSkip, long)>()));
        _ = lookup.Database("HR");
        store.FlushUses();
        await store.Idle();
        check(UsedAt("HR") == now.Ticks && UsedAt("Billing") == t0, "SQL IndexLookup marks the looked-up database used");

        // BigQuery lookup marks looked-up dataset used.
        var bqScope = IndexStoreScope.BigQuery("bigquery:user:use-test@example.com")!;
        var bqWorld = Connected(store, bqScope);
        var dsRead = IndexFileChecks.Dataset(bqWorld, IndexFileChecks.DatasetEntries());
        var ds = new DatabaseIndex("proj", dsRead.Table, dsRead.Bytes, dsRead.Modules, dsRead.Cut) { Dataset = "analytics", Facts = dsRead.Facts, StaleSeen = store.StaleSeq };
        bqWorld.Connection.Put(ds);
        await store.Idle();
        var tBqSave = now.Ticks;
        now = now.AddMinutes(5);
        var bqLookup = new BigQueryLookup("proj", [], [ds], null, [], false, true, bqWorld.Budget, onUsed: bqWorld.Connection.Sink!.Used);
        _ = bqLookup.Dataset("proj", "analytics");
        store.FlushUses();
        await store.Idle();
        check(UsedAt("proj", IndexUnitKind.Dataset, bqScope, "analytics") == now.Ticks && now.Ticks > tBqSave, "BigQueryLookup marks the looked-up dataset used");

        // Re-offer preserves recorded used_at (does not overwrite with current clock).
        now = now.AddMinutes(20);
        var reoffer = await Read(store, world, name: "Billing", credit: billing);
        store.Save(Scope(), IndexUnitKind.Database, reoffer, reoffer: true);
        await store.Idle();
        check(UsedAt("Billing") == t0, $"a re-offer save preserves recorded used_at ({UsedAt("Billing")} vs {t0})");

        // A use of a unit that has no row (never saved, or its row gone before the batch is written) leaves no unit_use row,
        // which nothing driven by units would ever remove.
        var usesBefore = folder.Scalar("SELECT COUNT(*) FROM unit_use");
        store.MarkUsed(Scope(), IndexUnitKind.Database, "NeverSaved");
        store.FlushUses();
        await store.Idle();
        check(folder.Scalar("SELECT COUNT(*) FROM unit_use") == usesBefore && UsedAt("NeverSaved") == -1L,
            "a batched use of a unit with no row writes no unit_use row");

        // Shutdown flushes batched uses (excluding deleted units) as marks shutdown still commits, within its close.
        now = now.AddMinutes(5);
        var tShutdown = now.Ticks;
        store.MarkUsed(Scope(), IndexUnitKind.Database, "Billing");
        store.MarkUsed(Scope(), IndexUnitKind.Database, "HR");
        store.Drop(Scope(), IndexUnitKind.Database, "HR", null);
        store.BeginShutdown();
        using var reopened = new IndexStore { Clock = () => now };
        reopened.Configure(Args(folder));
        await reopened.Idle();
        var billingUse = UsedAt("Billing");
        var hrUse = UsedAt("HR");
        check(billingUse == tShutdown && hrUse == -1L
            && reopened.Find(Scope(), IndexUnitKind.Database, "Billing")?.UsedAt.Ticks == tShutdown
            && reopened.Find(Scope(), IndexUnitKind.Database, "HR") is null,
            $"shutdown flushes pending uses without resurrecting deleted units' unit_use rows (billing={billingUse} expected={tShutdown}, hr={hrUse})");

        world.Connection.Dispose();
        bqWorld.Connection.Dispose();
    }

    private static async Task SweepOrderAndHeld(Action<bool, string> check)
    {
        using var folder = new Folder();
        var now = new DateTime(2026, 6, 1, 12, 0, 0, DateTimeKind.Utc);
        using var store = await Open(folder);
        store.Clock = () => now;

        // Held tracking across Put / Keep / Dispose.
        var world = Connected(store);
        check(store.HeldCount == 0, "new store starts with zero held units");
        var dbA = await Read(store, world, name: "DbA");
        var dbB = await Read(store, world, name: "DbB");
        var dbC = await Read(store, world, name: "DbC");
        world.Connection.Put(dbA);
        world.Connection.Put(dbB);
        world.Connection.Put(dbC);
        await store.Idle();
        check(store.HeldCount == 3, $"HeldCount tracks held databases ({store.HeldCount})");

        // Drop DbB from memory without deleting from disk (simulate disconnected connection by detaching Sink or KeepWhere(gone: false)).
        world.Connection.KeepWhere(d => d.Database != "DbB", gone: false);
        check(store.HeldCount == 2, "unholding a unit decrements HeldCount without deleting its disk row");

        // Pass (a): 30-day removal removes unheld units (live + hint rows) AND their unit_use rows, while keeping held units!
        // Create a hint row for an unheld unit DbHintOld at t0, and another hint row DbHintFresh at t0 + 29d.
        var hintWorld = Connected(store);
        store.LimitForChecks = 256;
        var hintOld = await Read(store, hintWorld, name: "DbHintOld");
        hintWorld.Connection.Put(hintOld);
        await store.Idle();
        store.LimitForChecks = long.MaxValue;
        hintWorld.Connection.Dispose();

        now = now.AddDays(29);
        var hintWorld2 = Connected(store);
        store.LimitForChecks = 256;
        var hintFresh = await Read(store, hintWorld2, name: "DbHintFresh");
        hintWorld2.Connection.Put(hintFresh);
        await store.Idle();
        store.LimitForChecks = long.MaxValue;
        hintWorld2.Connection.Dispose();

        // Advance past 30 days from t0: DbB (unheld live) and DbHintOld (unheld hint) are >30d old;
        // DbA & DbC are held (>30d old, MUST stay); DbHintFresh is 2 days old (MUST stay).
        now = now.AddDays(2);
        store.TriggerSweep();
        await store.Idle();
        check(store.Find(Scope(), IndexUnitKind.Database, "DbB") is null
            && store.Find(Scope(), IndexUnitKind.Database, "DbA") is not null
            && store.Find(Scope(), IndexUnitKind.Database, "DbC") is not null
            && folder.Scalar("SELECT COUNT(*) FROM units") == 3
            && folder.Scalar("SELECT COUNT(*) FROM unit_use") == 2
            && store.Counts.Expired == 2,
            $"30-day sweep removes unheld live + old hint rows with their unit_use rows, keeps held units and fresh hint rows (units={folder.Scalar("SELECT COUNT(*) FROM units")}, uses={folder.Scalar("SELECT COUNT(*) FROM unit_use")}, expired={store.Counts.Expired})");

        // Verify temp.sweep_held handles >1,050 held units without hitting SQLite's 999 variable limit!
        var bigWorld = Connected(store, IndexStoreScope.BigQuery("bigquery:user:many-held@example.com")!);
        var sampleEntries = IndexFileChecks.DatasetEntries();
        var sampleDs = IndexFileChecks.Dataset(bigWorld, sampleEntries);
        for (var i = 0; i < 1050; i++)
            bigWorld.Connection.Sink!.Hold(IndexUnitKind.Dataset, new DatabaseIndex("proj", sampleDs.Table, 0, 0, 0) { Dataset = "ds_" + i });
        store.TriggerSweep();
        await store.Idle();
        check(store.Counts.Failed == 0 && store.HeldCount >= 1050, $"sweep handles {store.HeldCount} held units via temp.sweep_held without SQLite variable-limit errors");
        for (var i = 0; i < 1050; i++)
            bigWorld.Connection.Sink!.Unhold(IndexUnitKind.Dataset, new DatabaseIndex("proj", sampleDs.Table, 0, 0, 0) { Dataset = "ds_" + i });
        bigWorld.Connection.Dispose();

        // Now test Pass (b) (unheld LRU) -> Pass (c) (held unused >= 10 min LRU) -> refuse when all < 10 min!
        world.Connection.Dispose();
        using var folder2 = new Folder();
        var clock = new DateTime(2026, 7, 1, 10, 0, 0, DateTimeKind.Utc);
        using var s2 = await Open(folder2);
        s2.Clock = () => clock;
        var w2 = Connected(s2);
        var u1 = await Read(s2, w2, name: "U1");
        var u2 = await Read(s2, w2, name: "U2");
        var u3 = await Read(s2, w2, name: "U3");
        var u4 = await Read(s2, w2, name: "U4");
        w2.Connection.Put(u1); await s2.Idle();
        clock = clock.AddMinutes(1);
        w2.Connection.Put(u2); await s2.Idle();
        clock = clock.AddMinutes(1);
        w2.Connection.Put(u3); await s2.Idle();
        clock = clock.AddMinutes(1);
        w2.Connection.Put(u4); await s2.Idle();
        var oneSize = s2.Status!.Bytes / 4;
        // Unhold U2 and U3 (U2 is older than U3); U1 and U4 remain held.
        w2.Connection.KeepWhere(d => d.Database is "U1" or "U4", gone: false);
        // Set limit so 4 units fit, 5th requires pushing out 1 unit -> must push out U2 (unheld LRU)!
        s2.LimitForChecks = s2.Status.Bytes + oneSize / 2;
        clock = clock.AddMinutes(1);
        var u5 = await Read(s2, w2, name: "U5");
        w2.Connection.Put(u5);
        await s2.Idle();
        check(s2.Find(Scope(), IndexUnitKind.Database, "U2") is null
            && s2.Find(Scope(), IndexUnitKind.Database, "U3") is not null
            && s2.Find(Scope(), IndexUnitKind.Database, "U5") is not null
            && folder2.Hints == 1 && s2.Counts.PushedOut == 1,
            "Pass (b) pushes out unheld LRU unit first (U2), leaving a hint row and keeping U3 and held units");

        // Next save pushes out U3 (remaining unheld unit).
        clock = clock.AddMinutes(1);
        var u6 = await Read(s2, w2, name: "U6");
        w2.Connection.Put(u6);
        await s2.Idle();
        check(s2.Find(Scope(), IndexUnitKind.Database, "U3") is null
            && s2.Find(Scope(), IndexUnitKind.Database, "U6") is not null
            && s2.Counts.PushedOut == 2,
            "Pass (b) pushes out the remaining unheld unit (U3) before touching held units");

        // Now all 4 live units (U1, U4, U5, U6) are held AND used within the last 10 minutes -> save U7 MUST be refused without pushing any out, and too_large = 0!
        var liveBeforeRefuse = folder2.Units;
        var pushedBeforeRefuse = s2.Counts.PushedOut;
        var u7 = await Read(s2, w2, name: "U7");
        w2.Connection.Put(u7);
        await s2.Idle();
        check(s2.Find(Scope(), IndexUnitKind.Database, "U7") is null
            && folder2.Units == liveBeforeRefuse
            && s2.Counts.PushedOut == pushedBeforeRefuse
            && s2.Counts.Refused == 1
            && folder2.Scalar("SELECT COUNT(*) FROM units WHERE too_large <> 0") == 0,
            "when everything on disk was used within 10 minutes, the save is refused for disk space without evicting live units or setting too_large");

        // Advance 12 minutes: U1 is oldest held (>10 min idle). Re-offer MUST NOT push out held units!
        clock = clock.AddMinutes(12);
        var u7Reoffer = await Read(s2, w2, name: "U7", credit: u7);
        s2.Save(Scope(), IndexUnitKind.Database, u7Reoffer, reoffer: true);
        await s2.Idle();
        check(s2.Find(Scope(), IndexUnitKind.Database, "U7") is null && s2.Counts.PushedOut == pushedBeforeRefuse,
            "a re-offer never pushes out held units even when they are past the 10-minute grace window");

        // Ordinary save of U8 pushes out U1 (Pass (c): held LRU unused >= 10 minutes), leaving a hint row!
        var u8 = await Read(s2, w2, name: "U8");
        w2.Connection.Put(u8);
        await s2.Idle();
        check(s2.Find(Scope(), IndexUnitKind.Database, "U1") is null
            && s2.Find(Scope(), IndexUnitKind.Database, "U8") is not null
            && s2.Find(Scope(), IndexUnitKind.Database, "U4") is not null
            && s2.Counts.PushedOut == pushedBeforeRefuse + 1,
            "Pass (c) pushes out the least recently used held unit unused for 10 minutes (U1) and saves U8");

        // A save of a unit that already has a generation, refused in the sweep's own transaction (every unit on disk is held and was
        // used just now, and the new generation needs room beside the old one): the row becomes a hint row in that transaction,
        // replacing the generation it held, whose blocks go by the deferred path, and the unit stays whole in memory.
        foreach (var name in new[] { "U4", "U5", "U6", "U8" }) s2.MarkUsed(Scope(), IndexUnitKind.Database, name);
        var (unitsBeforeRewrite, filesBeforeRewrite, refusedBeforeRewrite, pushedBeforeRewrite) = (folder2.Units, s2.Status!.Files, s2.Counts.Refused, s2.Counts.PushedOut);
        var u5Again = await Read(s2, w2, name: "U5", credit: u5);
        w2.Connection.Put(u5Again);
        await s2.Idle();
        check(s2.Find(Scope(), IndexUnitKind.Database, "U5") is null && folder2.Units == unitsBeforeRewrite - 1 && s2.Status!.Files == filesBeforeRewrite - 1
            && s2.Counts.Refused == refusedBeforeRewrite + 1 && s2.Counts.PushedOut == pushedBeforeRewrite && s2.Admission == (0, 0)
            && folder2.Scalar("SELECT COUNT(*) FROM units WHERE too_large <> 0") == 0 && w2.Connection.Get("U5") is not null,
            "a rewrite refused in the sweep's transaction turns the unit's row into a hint row there, its old generation's blocks deleted, nothing pushed out, and the unit kept in memory");

        w2.Connection.Dispose();
    }

    private static async Task SweepTurnsAndRollback(Action<bool, string> check)
    {
        using var folder = new Folder();
        var clock = new DateTime(2026, 8, 1, 10, 0, 0, DateTimeKind.Utc);
        using var store = await Open(folder);
        store.Clock = () => clock;
        var world = Connected(store);
        var a = await Read(store, world, name: "TurnA");
        var b = await Read(store, world, name: "TurnB");
        world.Connection.Put(a); await store.Idle();
        clock = clock.AddMinutes(1);
        world.Connection.Put(b); await store.Idle();
        var oneSize = store.Status!.Bytes / 2;
        world.Connection.KeepWhere(_ => false, gone: false);

        // Hold TurnA's write turn: sweep must skip TurnA (even though TurnA is older LRU) and push out TurnB instead!
        var keys = IndexStoreKeys.From(Key, encrypted: true);
        var scopeId = IndexStoreNames.ScopeId(keys.Names, Scope());
        var nameA = Convert.ToHexStringLower(IndexStoreNames.UnitId(keys.Names, scopeId, IndexUnitKind.Database, "TurnA", null));
        store.LimitForChecks = store.Status.Bytes + oneSize / 2;
        using (var turn = store.TryTakeTurnForChecks(nameA))
        {
            check(turn is not null, "TryTakeTurnForChecks acquires a unit's write turn");
            var c = await Read(store, world, name: "TurnC");
            world.Connection.Put(c);
            await store.Idle();
            check(store.Find(Scope(), IndexUnitKind.Database, "TurnA") is not null
                && store.Find(Scope(), IndexUnitKind.Database, "TurnB") is null
                && store.Find(Scope(), IndexUnitKind.Database, "TurnC") is not null,
                "sweep skips a unit whose write turn is held (TurnA) and pushes out the next candidate (TurnB)");
        }

        // Failed sweep transaction (SQLITE_FULL injected before commit) leaves all slots, rows and counts unchanged!
        clock = clock.AddDays(35);
        var filesBefore = store.Status!.Files;
        var bytesBefore = store.Status.Bytes;
        var unitsBefore = folder.Units;
        var expiredBefore = store.Counts.Expired;
        store.Sweeping = () => throw new SqliteException("disk full", 13);
        store.TriggerSweep();
        await store.Idle();
        store.Sweeping = null;
        check(store.Status.Files == filesBefore && store.Status.Bytes == bytesBefore && folder.Units == unitsBefore && store.Counts.Expired == expiredBefore
            && store.Find(Scope(), IndexUnitKind.Database, "TurnA") is not null && store.Find(Scope(), IndexUnitKind.Database, "TurnC") is not null,
            "a failed sweep transaction rolls back cleanly and changes no slot, count, or row");

        world.Connection.Dispose();
    }

    private static async Task PageLimitAndVacuum(Action<bool, string> check)
    {
        using var folder = new Folder();
        var clock = new DateTime(2026, 9, 1, 10, 0, 0, DateTimeKind.Utc);
        using var store = await Open(folder);
        store.Clock = () => clock;
        var world = Connected(store);

        // Build units with ~300 KiB of high-entropy definitions each so multiple pages are allocated, pushed out, and vacuumed.
        DatabaseIndex BigDb(string name, int seed)
        {
            var objs = Enumerable.Range(0, 48).Select(i =>
            {
                var rng = new Random(seed * 1000 + i);
                var chars = new char[8192];
                for (var c = 0; c < chars.Length; c++) chars[c] = (char)rng.Next(33, 126);
                return new IndexedObject("procedure", "Stored Procedures", "dbo", $"Proc_{seed}_{i}", Definition: new string(chars));
            }).ToArray();
            var table = ObjectTable.Of(objs);
            var charge = table.Count * IndexMemory.RecordBytes + table.Texts.Count * IndexMemory.SlotBytes;
            return new DatabaseIndex(name, table, charge, objs.Length, 0) { Number = store.ReadNumber() };
        }

        // Limit = 1 MiB (>= 16 * 16 KiB = 256 KiB -> page-in-use enforcement is active!).
        const long Limit = 1 * MiB;
        store.LimitForChecks = Limit;
        var vacuumHookHits = 0;
        store.Vacuuming = () => Interlocked.Increment(ref vacuumHookHits);

        for (var i = 0; i < 8; i++)
        {
            clock = clock.AddMinutes(1);
            var db = BigDb($"Big_{i}", i + 1);
            world.Connection.Put(db);
            await store.Idle();
            // Unhold older ones so the sweep evicts them and exercises incremental_vacuum.
            world.Connection.KeepWhere(d => d.Database == $"Big_{i}", gone: false);
        }
        await store.Idle();
        // The file's size is the database file's alone, which lags the -wal file until a checkpoint: measured after one.
        var dbFile = store.Db.Db!;
        var truncatesAtStart = dbFile.Truncates;
        dbFile.RequestTruncate();
        var settled = Until(() => dbFile.Truncates > truncatesAtStart && store.Status!.FileBytes == new FileInfo(dbFile.Path).Length);
        var stBefore = store.Status!;
        check(settled && stBefore.PagesBytes is > 0 and <= Limit && stBefore.FileBytes is > 0 && store.Counts.PushedOut > 0,
            $"page-aware limit holds pages in use ({stBefore.PagesBytes} <= {Limit}), pushes out ({store.Counts.PushedOut}), and reports the database file's size ({stBefore.FileBytes})");

        // Now drop the remaining live units without writing over their freed pages: incremental_vacuum returns the freelist
        // pages in steps and idle wal_checkpoint(TRUNCATE) shrinks the database file on disk.
        var truncatesBeforeDrop = dbFile.Truncates;
        world.Connection.Keep(new HashSet<string>(StringComparer.Ordinal));
        store.Drop(Scope(), IndexUnitKind.Database, "Big_6", null);
        store.Drop(Scope(), IndexUnitKind.Database, "Big_7", null);
        await store.Idle();
        var shrank = Until(() => dbFile.Truncates > truncatesBeforeDrop && (store.Status?.FileBytes ?? long.MaxValue) < stBefore.FileBytes);
        var stAfter = store.Status!;
        check(shrank && store.Counts.Vacuums > 0 && vacuumHookHits > 0 && stAfter.FileBytes < stBefore.FileBytes,
            $"incremental_vacuum ({store.Counts.Vacuums} steps) and idle TRUNCATE ({dbFile.Truncates}) shrink the database file ({stBefore.FileBytes} -> {stAfter.FileBytes})");
        world.Connection.Dispose();
    }

    private static async Task FlagsAndFreshness(Action<bool, string> check)
    {
        using var folder = new Folder();
        using var store = await Open(folder);
        var world = Connected(store);

        // 1. Number-0 refusal leaves a hint row ONLY where no row exists (HintFirst).
        var savedFirst = await Read(store, world, name: "KeepMe");
        world.Connection.Put(savedFirst);
        await store.Idle();
        var genBefore = folder.Scalar("SELECT generation FROM units");
        store.LimitForChecks = 256;
        // Number 0 against existing row: accepted? No, Accept returns (false, true) when row exists; test number 0 against absent row!
        var numZeroAbsent = new DatabaseIndex("ZeroOnly", savedFirst.Table, savedFirst.Bytes, savedFirst.Modules, savedFirst.Cut) { Number = 0 };
        store.Save(Scope(), IndexUnitKind.Database, numZeroAbsent);
        await store.Idle();
        check(folder.Units == 1 && folder.Hints == 1 && folder.Scalar("SELECT generation FROM units WHERE generation IS NOT NULL") == genBefore
            && folder.Scalar("SELECT COUNT(*) FROM units WHERE too_large = 1") == 1,
            "a refused number-0 save writes a hint row where no row existed without disturbing other units");

        // 2. ForceSave retries a too_large unit; DDL mark keeps the flag; Clear clears flags; limit growth clears too_large but NEVER names_too_large!
        var retrySkipBefore = store.Counts.Skipped;
        var ordinaryRetry = await Read(store, world, name: "ZeroOnly");
        store.Save(Scope(), IndexUnitKind.Database, ordinaryRetry);
        await store.Idle();
        check(store.Counts.Skipped == retrySkipBefore + 1, "ordinary save skips a too_large unit");

        var forcedRetry = await Read(store, world, name: "ZeroOnly");
        forcedRetry.ForceSave = true;
        var refusedBefore = store.Counts.Refused;
        store.Save(Scope(), IndexUnitKind.Database, forcedRetry);
        await store.Idle();
        check(store.Counts.Refused == refusedBefore + 1 && store.IsFlagged(Scope(), IndexUnitKind.Database, "ZeroOnly"),
            "ForceSave (Ctrl+Shift+R / DDL mark) retries a flagged unit and keeps the flag if refused again");

        // names_too_large is NOT cleared when disk limit grows!
        store.LimitForChecks = 1024 * 1024;
        await store.Idle();
        check(!store.IsFlagged(Scope(), IndexUnitKind.Database, "ZeroOnly") && folder.Scalar("SELECT COUNT(*) FROM units WHERE too_large <> 0") == 0,
            "growing disk limit clears too_large in memory and on disk");

        var savedBound = store.NamesBound;
        store.NamesBound = 16;
        try
        {
            var tooManyNames = await Read(store, world, name: "BigNames");
            world.Connection.Put(tooManyNames);
            await store.Idle();
            check(store.IsFlagged(Scope(), IndexUnitKind.Database, "BigNames")
                && folder.Scalar("SELECT COUNT(*) FROM units WHERE names_too_large = 1") == 1,
                "names_bytes past bound sets names_too_large and marks unit flagged");
            // Grow limit: names_too_large MUST survive!
            store.LimitForChecks = 4 * MiB;
            await store.Idle();
            check(store.IsFlagged(Scope(), IndexUnitKind.Database, "BigNames")
                && folder.Scalar("SELECT COUNT(*) FROM units WHERE names_too_large = 1") == 1,
                "growing disk limit never clears names_too_large");

            // BigQuery DDL mark preserves names_too_large flag on disk.
            var bqScope = IndexStoreScope.BigQuery("bigquery:user:flag-bq@example.com")!;
            var bqWorld = Connected(store, bqScope);
            var dsRead = IndexFileChecks.Dataset(bqWorld, IndexFileChecks.DatasetEntries());
            var ds = new DatabaseIndex("proj", dsRead.Table, dsRead.Bytes, dsRead.Modules, dsRead.Cut) { Dataset = "big_ds", Facts = dsRead.Facts, StaleSeen = store.StaleSeq };
            bqWorld.Connection.Put(ds);
            await store.Idle();
            check(store.IsFlagged(bqScope, IndexUnitKind.Dataset, "proj", "big_ds"), "BigQuery dataset past names bound is flagged");
            store.MarkStale(bqScope, "proj", "big_ds");
            await store.Idle();
            check(store.IsFlagged(bqScope, IndexUnitKind.Dataset, "proj", "big_ds")
                && folder.Scalar("SELECT COUNT(*) FROM units WHERE names_too_large = 1 AND last_mark > 0") == 1,
                "a DDL mark preserves the unit's names_too_large flag");
            bqWorld.Connection.Dispose();
        }
        finally { store.NamesBound = savedBound; }

        // 3. Freshness: flagged units count as Unverified (never CheckedAt) and DueOnUseLocked skips them!
        world.Connection.Dispose();
        store.Dispose();

        using var freshFolder = new Folder();
        var freshClock = new DateTime(2026, 10, 1, 12, 0, 0, DateTimeKind.Utc);
        using var freshSql = new SqlService();
        var freshSvc = freshSql.Search;
        freshSvc.UtcNow = () => freshClock;
        freshSvc.Store.Configure(new("encrypted", freshFolder.Path, 2048, Convert.ToBase64String(Key)));
        await freshSvc.Store.Idle();
        freshSvc.Store.LimitForChecks = 64;
        var bqCid = Guid.NewGuid().ToString();
        freshSvc.TrackBigQuery(bqCid);
        var bqIdx = freshSvc.Held(bqCid);
        var bqFreshScope = IndexStoreScope.BigQuery("bigquery:user:fresh-flag@example.com")!;
        bqIdx.Sink = freshSvc.Store.Sink(bqFreshScope);
        var bqFreshWorld = new World();
        var bqRaw = IndexFileChecks.Dataset(bqFreshWorld, IndexFileChecks.DatasetEntries());
        var bqFlagged = new DatabaseIndex("proj", bqRaw.Table, bqRaw.Bytes, bqRaw.Modules, bqRaw.Cut)
        {
            Dataset = "ds",
            Facts = bqRaw.Facts,
            StaleSeen = freshSvc.Store.StaleSeq
        };
        bqIdx.Put(bqFlagged);
        await freshSvc.Store.Idle();
        var bqStatus = freshSvc.IndexStatus(new(bqCid), bigQuery: true).Status;
        // Advance past BigQueryCheckAfter (1 h) and run Search: flagged unit must NOT become Due and MUST stay Unverified!
        freshClock = freshClock.AddHours(2);
        var searchRes = freshSvc.Search(new(bqCid, Guid.NewGuid().ToString(), "events"), CancellationToken.None, bigQuery: true);
        check(freshSvc.Store.IsFlagged(bqFreshScope, IndexUnitKind.Dataset, "proj", "ds")
            && bqStatus.Unverified == 1 && bqStatus.CheckedAt is null && freshSvc.DueOf(bqCid).Count == 0 && searchRes.Index.Unverified == 1
            && bqStatus.LeftOutCauses is ["diskLimit"] && bqStatus.LeftOutUnits is null && bqStatus.StoreState is null
            && freshSvc.Store.NativeMemoryBytes == IndexDb.PinnedNativeMemoryBytes,
            $"flagged unit counts as unverified (unverified={bqStatus.Unverified}, checkedAt={bqStatus.CheckedAt}), reports diskLimit cause while hot, and reports SQLite native memory ({freshSvc.Store.NativeMemoryBytes})");
        // Evicting a tier of the disk-refused unit raises LeftOutUnits = 1; a saved stub-only unit counts in OnDiskUnits.
        bqFlagged.Evict(IndexLedgerTier.Names, freshSvc.Pool, freshSvc.Budget, null, skipLeased: false, requireEvictable: false);
        var afterEvict = freshSvc.IndexStatus(new(bqCid), bigQuery: true).Status;
        check(afterEvict.LeftOutUnits == 1 && afterEvict.LeftOutCauses is ["diskLimit"] && afterEvict.OnDiskUnits is null,
            $"evicting a disk-refused unit reports LeftOutUnits=1 (got {afterEvict.LeftOutUnits}) and does not count it in OnDiskUnits ({afterEvict.OnDiskUnits})");
        bqFlagged.MarkStored(1);
        var asSavedStub = freshSvc.IndexStatus(new(bqCid), bigQuery: true).Status;
        check(asSavedStub.OnDiskUnits == 1, $"a saved stub-only unit counts in OnDiskUnits (got {asSavedStub.OnDiskUnits})");
        // A partial unit whose disk copy is swept/gone (even with Stub.LeftOutCause == None) counts in LeftOutUnits and folds both DiskSpace and Stub causes.
        var sweptCid = Guid.NewGuid().ToString();
        freshSvc.TrackBigQuery(sweptCid);
        var sweptIdx = freshSvc.Held(sweptCid);
        var sweptRaw = IndexFileChecks.Dataset(bqFreshWorld, IndexFileChecks.DatasetEntries());
        var sweptUnit = new DatabaseIndex("proj", sweptRaw.Table, sweptRaw.Bytes, sweptRaw.Modules, sweptRaw.Cut) { Dataset = "swept_ds", Facts = sweptRaw.Facts };
        sweptIdx.Put(sweptUnit);
        sweptUnit.MarkStored(1);
        sweptUnit.Evict(IndexLedgerTier.Names, freshSvc.Pool, freshSvc.Budget, null, skipLeased: false, requireEvictable: false);
        sweptUnit.MarkDiskGone(IndexLeftOutCause.DiskSpace);
        var afterGone = freshSvc.IndexStatus(new(sweptCid), bigQuery: true).Status;
        check(afterGone.LeftOutUnits == 1 && afterGone.LeftOutCauses is ["diskSpace"] && afterGone.OnDiskUnits is null,
            $"a partial unit whose disk copy is gone reports LeftOutUnits=1 and diskSpace cause (units={afterGone.LeftOutUnits}, causes={string.Join(",", afterGone.LeftOutCauses ?? [])})");
        sweptUnit.Stub.Raise(IndexLeftOutCause.Damage);
        var afterBothCauses = freshSvc.IndexStatus(new(sweptCid), bigQuery: true).Status;
        check(afterBothCauses.LeftOutUnits == 1 && afterBothCauses.LeftOutCauses is ["diskSpace", "damage"],
            $"a partial unit with both DiskGone(DiskSpace) and Stub(Damage) surfaces both causes (causes={string.Join(",", afterBothCauses.LeftOutCauses ?? [])})");
        // Turning the store unavailable sets StoreState = "unavailable" and NativeMemoryBytes = 0.
        freshSvc.Store.FolderFails = true;
        freshSvc.Store.Configure(new("encrypted", freshFolder.Path, 2048, Convert.ToBase64String(Key)));
        var unavailableStatus = freshSvc.IndexStatus(new(bqCid), bigQuery: true).Status;
        check(unavailableStatus.StoreState == "unavailable" && freshSvc.Store.NativeMemoryBytes == 0,
            $"an unavailable store reports StoreState=unavailable (got {unavailableStatus.StoreState}) and NativeMemoryBytes=0 ({freshSvc.Store.NativeMemoryBytes})");
        bqFreshWorld.Connection.Dispose();
    }

    /// <summary>The disk cache's edges review found: hold counts over connections and a sink swap, the open's 30-day removal (its
    /// deletes counted once, the orphan pass kept when it fails, its slots bounded, orphan use rows pruned), a limit that grows
    /// before the file opens, and which BigQuery reads may write a flagged dataset again.</summary>
    private static async Task CacheRegressions(Action<bool, string> check)
    {
        // Holds are counted per unit across connections, and follow a sink swap.
        using (var folder = new Folder())
        using (var store = await Open(folder))
        {
            var (a, b) = (Connected(store), Connected(store));
            var ra = await Read(store, a, name: "Shared");
            var rb = await Read(store, b, name: "Shared");
            a.Connection.Put(ra);
            b.Connection.Put(rb);
            await store.Idle();
            var both = store.HeldCount;
            a.Connection.Dispose();
            var one = store.HeldCount;
            var sink = b.Connection.Sink;
            b.Connection.Sink = null;
            var detached = store.HeldCount;
            b.Connection.Sink = sink;
            var attached = store.HeldCount;
            b.Connection.Put(await Read(store, b, name: "Shared", credit: rb));
            var replaced = store.HeldCount;
            b.Connection.Dispose();
            check(both == 1 && one == 1 && detached == 0 && attached == 1 && replaced == 1 && store.HeldCount == 0,
                $"a unit two connections hold is held until the last lets go, a sink swap unholds and holds again, and a read put over the same unit holds it once ({both}, {one}, {detached}, {attached}, {replaced}, {store.HeldCount})");
        }

        // The open's 30-day removal runs after the orphan pass: what it removes is pending once (not again as orphans), its slots are
        // seeded and trimmed, and use rows no unit row has are pruned.
        var t0 = new DateTime(2026, 3, 1, 9, 0, 0, DateTimeKind.Utc);
        using (var folder = new Folder())
        {
            long storedTotal;
            using (var store = new IndexStore { Clock = () => t0 })
            {
                store.Configure(Args(folder));
                await store.Idle();
                var world = Connected(store);
                for (var at = 0; at < 10; at++) world.Connection.Put(await Read(store, world, name: "Old" + at));
                await store.Idle();
                storedTotal = store.Status!.Bytes;
                world.Connection.Dispose();
            }
            Exec(folder, "INSERT INTO unit_use (unit, used_at) VALUES (@unit, 1)", ("@unit", Enumerable.Repeat((byte)7, IndexStore.IdBytes).ToArray()));
            using var reopened = new IndexStore { Clock = () => t0.AddDays(31), MaxSlots = 4 };
            var pendingAtFirstDelete = -1L;
            reopened.Deleting = () => Interlocked.CompareExchange(ref pendingAtFirstDelete, reopened.Admission.PendingDelete, -1L);
            reopened.Configure(Args(folder));
            await reopened.Idle();
            check(reopened.Counts.Expired == 10 && reopened.Counts.Sweeps == 1 && pendingAtFirstDelete == storedTotal && folder.Units == 0
                && folder.Scalar("SELECT COUNT(*) FROM units") == 0 && folder.Scalar("SELECT COUNT(*) FROM unit_use") == 0 && folder.Blocks == 0
                && reopened.SlotCount <= reopened.MaxSlots && reopened.Admission == (0, 0),
                $"the open's 30-day removal counts its blocks pending once ({pendingAtFirstDelete} of {storedTotal}), removes the rows with their use rows and orphan use rows, and leaves its slots trimmable ({reopened.SlotCount})");
        }

        // A 30-day removal the disk refuses never costs the open its orphan pass, which has already run.
        using (var folder = new Folder())
        {
            using (var store = new IndexStore { Clock = () => t0 })
            {
                store.Configure(Args(folder));
                await store.Idle();
                var world = Connected(store);
                world.Connection.Put(await Read(store, world));
                await store.Idle();
                world.Connection.Dispose();
            }
            Exec(folder, "INSERT INTO parts (unit, generation, section, block_no, block) VALUES (@unit, 1, 4, 0, x'00')", ("@unit", Enumerable.Repeat((byte)9, IndexStore.IdBytes).ToArray()));
            var reopened = new IndexStore { Clock = () => t0.AddDays(31), Sweeping = () => throw new SqliteException("disk full", 13) };
            reopened.Configure(Args(folder));
            await reopened.Idle();
            var orphanLeft = folder.Scalar("SELECT COUNT(*) FROM parts WHERE unit = x'" + string.Concat(Enumerable.Repeat("09", IndexStore.IdBytes)) + "'");
            check(orphanLeft == 0 && folder.Units == 1 && reopened.Counts.Expired == 0 && reopened.Counts.Failed >= 1 && reopened.Counts.Sweeps == 1,
                $"a failed 30-day removal at open leaves its rows as they were and the orphan pass still deletes what a crash left ({orphanLeft})");
            reopened.Dispose();
        }

        // The disk limit grows before the file opens: the open reloads too_large from the rows, so it clears them itself.
        using (var folder = new Folder())
        {
            using (var store = await Open(folder))
            {
                store.LimitForChecks = 256;
                var world = Connected(store);
                world.Connection.Put(await Read(store, world, name: "Huge"));
                await store.Idle();
                check(store.IsFlagged(Scope(), IndexUnitKind.Database, "Huge"), "a unit past a tiny disk limit is flagged too_large");
                world.Connection.Dispose();
            }
            var reopened = new IndexStore { LimitForChecks = 256 };
            reopened.Applying = _ => reopened.LimitForChecks = 4 * MiB;
            reopened.Configure(Args(folder));
            await reopened.Idle();
            check(!reopened.IsFlagged(Scope(), IndexUnitKind.Database, "Huge") && folder.Scalar("SELECT COUNT(*) FROM units WHERE too_large <> 0") == 0,
                "a disk limit that grows before the file opens clears too_large on the rows and in memory once it does");
            reopened.Dispose();
        }

        // Only a refresh the user asked for (or a DDL mark's read) may write again a BigQuery dataset flagged too large to save.
        var id = Guid.NewGuid().ToString();
        check(ObjectSearchService.ExplicitRefresh(new ObjectIndexArgs(id, id, Scope: new("varia-alpha"), Refresh: true))
            && !ObjectSearchService.ExplicitRefresh(new ObjectIndexArgs(id, id, Scope: new("varia-alpha")))
            && !ObjectSearchService.ExplicitRefresh(new ObjectIndexArgs(id, id, Scope: new("varia-alpha"), MissingOnly: true, Refresh: true))
            && !ObjectSearchService.ExplicitRefresh(new ObjectIndexArgs(id, id, Refresh: true)),
            "an automatic scoped read (a project just starred, missingOnly) is not an explicit refresh; Ctrl+Shift+R's and Object Explorer's are");

        // Finding #1 (Round 2): Fits never subtracts pending deletes from live pagesInUse (Admit must drain deferred first).
        check(!IndexStore.Fits(100L * MiB, stored: 30L * MiB, pending: 60L * MiB, inFlight: 0, pages: 110L * MiB, enforcePages: true, removed: 0, more: 4L * MiB)
            && IndexStore.Fits(100L * MiB, stored: 30L * MiB, pending: 0, inFlight: 0, pages: 110L * MiB, enforcePages: true, removed: 14L * MiB, more: 4L * MiB),
            "Fits holds actual pagesInUse to the disk limit without subtracting pending deletes, so Admit drains deferred blocks first");

        // Finding #2 (Round 2): Sparse fragmented B-tree pages (pagesInUse - storedBytes + incoming > limit) still evict all
        // unheld live units and drain their blocks so the incoming save fits once the sparse B-tree collapses.
        using (var folder = new Folder())
        using (var store = await Open(folder))
        {
            var world = Connected(store);
            // 60 unheld units with ~11 KiB incompressible payload each: two rows cannot share a 16 KiB B-tree leaf page,
            // so each unit occupies a full 16 KiB page (~5 KiB slack per unit -> pagesInUse - storedBytes > 450 KiB).
            for (var i = 0; i < 60; i++)
            {
                var unitRng = new Random(1000 + i);
                var chars = new char[14000];
                for (var c = 0; c < chars.Length; c++) chars[c] = (char)unitRng.Next(33, 126);
                var table = ObjectTable.Of([new IndexedObject("procedure", "Stored Procedures", "dbo", $"Sparse_{i}", Definition: new string(chars))]);
                var charge = table.Count * IndexMemory.RecordBytes + table.Texts.Count * IndexMemory.SlotBytes;
                world.Connection.Put(new DatabaseIndex("Frag_" + i.ToString("D3", System.Globalization.CultureInfo.InvariantCulture), table, charge, 1, 0) { Number = store.ReadNumber() });
            }
            await store.Idle();
            world.Connection.Dispose();
            var preStored = store.Status!.Bytes;
            var prePages = store.Status!.PagesBytes ?? 0L;
            // Build an incompressible ~150 KiB unit so its sealed payload is ~150 KiB (fits cleanly beside 256 KiB schema).
            var rng = new Random(42);
            var bigObjs = Enumerable.Range(0, 20).Select(i =>
            {
                var chars = new char[8192];
                for (var c = 0; c < chars.Length; c++) chars[c] = (char)rng.Next(33, 126);
                return new IndexedObject("procedure", "Stored Procedures", "dbo", $"FragProc_{i}", Definition: new string(chars));
            }).ToArray();
            var bigTable = ObjectTable.Of(bigObjs);
            var bigCharge = bigTable.Count * IndexMemory.RecordBytes + bigTable.Texts.Count * IndexMemory.SlotBytes;
            var world2 = Connected(store);
            var incoming = new DatabaseIndex("IncomingBig", bigTable, bigCharge, bigObjs.Length, 0) { Number = store.ReadNumber() };
            // Limit above schema (256 KiB) + incoming (~150 KiB), yet below prePages - preStored + incoming (~150 KiB),
            // so Fits(curBytes) is false while clearing all 60 unheld live units collapses their B-tree pages and fits.
            var tightLimit = prePages - preStored + 64L * 1024;
            store.LimitForChecks = tightLimit;
            var sparseTriggersTrap = tightLimit >= 16L * 16 * 1024 && prePages - preStored + 140L * 1024 > tightLimit && preStored < prePages;
            world2.Connection.Put(incoming);
            await store.Idle();
            check(sparseTriggersTrap && store.Status!.Files == 1 && store.Counts.PushedOut >= 60 && store.Counts.Refused == 0
                && (store.Status!.PagesBytes ?? 0L) <= tightLimit,
                $"sparse B-tree pages (stored={preStored}, pages={prePages}, limit={tightLimit}) evict all unheld live units and collapse pages so the incoming save succeeds (files={store.Status!.Files}, pushed={store.Counts.PushedOut}, refused={store.Counts.Refused}, postPages={store.Status!.PagesBytes})");
            world2.Connection.Dispose();
        }

        // Finding #4 (Round 2): A limit growth while Write(B) is already in flight must clear older A's too_large without
        // wiping out B's too_large written against the new higher limit.
        using (var folder = new Folder())
        using (var store = await Open(folder))
        {
            store.LimitForChecks = 64;
            var world = Connected(store);
            world.Connection.Put(await Read(store, world, name: "OldTooLarge"));
            await store.Idle();
            check(store.IsFlagged(Scope(), IndexUnitKind.Database, "OldTooLarge"), "OldTooLarge starts flagged under 64-byte limit");
            var grew = 0;
            store.Saving = _ =>
            {
                if (Interlocked.Exchange(ref grew, 1) == 0) store.LimitForChecks = 128;
            };
            world.Connection.Put(await Read(store, world, name: "StillTooLarge"));
            await store.Idle();
            var keys = IndexStoreKeys.From(Key, true);
            var scopeId = IndexStoreNames.ScopeId(keys.Names, Scope());
            var oldId = Convert.ToHexString(IndexStoreNames.UnitId(keys.Names, scopeId, IndexUnitKind.Database, "OldTooLarge", null));
            var newId = Convert.ToHexString(IndexStoreNames.UnitId(keys.Names, scopeId, IndexUnitKind.Database, "StillTooLarge", null));
            var oldDbFlag = folder.Scalar("SELECT too_large FROM units WHERE id = x'" + oldId + "'");
            var newDbFlag = folder.Scalar("SELECT too_large FROM units WHERE id = x'" + newId + "'");
            check(grew == 1 && !store.IsFlagged(Scope(), IndexUnitKind.Database, "OldTooLarge") && oldDbFlag == 0
                && store.IsFlagged(Scope(), IndexUnitKind.Database, "StillTooLarge") && newDbFlag == 1,
                $"a limit growth racing an in-flight refusal clears OldTooLarge (disk={oldDbFlag}) while preserving StillTooLarge recorded under the new limit (disk={newDbFlag})");
            world.Connection.Dispose();
        }

        // Findings #3 & #5 (Round 2): Backend explorer.index refresh validation, end-to-end BigQuery flagged retry with vs without
        // refresh: true, and cross-connection BigQuery DDL mark preserving ForceSave through Pass 2 (DetailAsync).
        using (var folder = new Folder())
        using (var rsa = System.Security.Cryptography.RSA.Create(2048))
        {
            var wire = new JsonSerializerOptions(JsonSerializerDefaults.Web)
            {
                DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
                UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
            };
            const string Alpha = @"https://bigquery\.googleapis\.com/bigquery/v2/projects/varia-alpha";
            const string Sales = Alpha + "/datasets/sales";
            var bigSales = true;
            var descRng = new Random(77);
            var bigViewChars = new char[20000];
            for (var c = 0; c < bigViewChars.Length; c++) bigViewChars[c] = (char)descRng.Next(65, 91);
            var bigTableJson = "{\"tableReference\":{\"projectId\":\"varia-alpha\",\"datasetId\":\"sales\",\"tableId\":\"orders\"},\"type\":\"VIEW\",\"creationTime\":\"1700000000000\",\"view\":{\"query\":\"SELECT '" + new string(bigViewChars) + "'\"},\"schema\":{\"fields\":[{\"name\":\"id\",\"type\":\"INT64\"}]}}";
            var fake = BigQueryFake.Google()
                .On("GET", Alpha + "/datasets$", new BigQueryFake.Reply(200, "{\"datasets\":[{\"datasetReference\":{\"projectId\":\"varia-alpha\",\"datasetId\":\"sales\"},\"location\":\"US\"}]}"))
                .On("GET", Alpha + "/datasets/[^/]+/(routines|models)", BigQueryFake.Fixture("index-empty"))
                .On("GET", Sales + "/tables$", _ => bigSales
                    ? new BigQueryFake.Reply(200, "{\"tables\":[{\"tableReference\":{\"projectId\":\"varia-alpha\",\"datasetId\":\"sales\",\"tableId\":\"orders\"},\"type\":\"VIEW\",\"creationTime\":\"1700000000000\"}]}")
                    : new BigQueryFake.Reply(200, "{\"tables\":[{\"tableReference\":{\"projectId\":\"varia-alpha\",\"datasetId\":\"sales\",\"tableId\":\"tiny\"},\"type\":\"TABLE\",\"creationTime\":\"1700000001000\"}]}"))
                .On("GET", Sales + "/tables/[^/]+", new BigQueryFake.Reply(200, bigTableJson))
                .On("GET", Sales + "/tables/tiny", new BigQueryFake.Reply(200, "{\"tableReference\":{\"projectId\":\"varia-alpha\",\"datasetId\":\"sales\",\"tableId\":\"tiny\"},\"type\":\"TABLE\",\"creationTime\":\"1700000001000\",\"schema\":{\"fields\":[{\"name\":\"id\",\"type\":\"INT64\"}]}}"));
            using var service = new SqlService(CheckStores.Unprobed(), bigQuery: new BigQueryEnvironment(null, fake.Factory, new SubjectTokens([])));
            service.BigQuery.RetryDelay = TimeSpan.FromMilliseconds(1);
            service.Search.Store.Configure(Args(folder));
            await service.Search.Store.Idle();

            async Task<(string Code, object? Result)> Dispatch(string method, JsonNode body)
            {
                using var doc = JsonDocument.Parse(body.ToJsonString());
                try { return ("ok", await service.DispatchAsync(method, doc.RootElement.Clone(), wire)); }
                catch (RequestException error) { return (error.Code, null); }
            }

            var saKey = BigQueryCredentialChecks.Key(rsa.ExportPkcs8PrivateKeyPem());
            async Task<string> ConnectBq()
            {
                var (code, res) = await Dispatch("connections.connect", new JsonObject
                {
                    ["provider"] = "bigquery", ["project"] = "varia-alpha", ["authentication"] = "serviceAccountKey", ["dataset"] = "sales", ["location"] = "US",
                    ["credential"] = new JsonObject { ["source"] = "file", ["json"] = saKey.ToJsonString() }, ["keyFile"] = Guid.NewGuid().ToString()
                });
                if (code != "ok") throw new InvalidOperationException("connect bq failed: " + code);
                return ((ConnectionInfo)res!).Id;
            }

            var connA = await ConnectBq();
            var connB = await ConnectBq();

            // Invalid refresh combinations rejected by SqlService (SQL Server) and IndexBigQueryAsync (BigQuery).
            var (sqlRefreshCode, _) = await Dispatch("explorer.index", new JsonObject
            {
                ["connectionId"] = Guid.NewGuid().ToString(), ["requestId"] = Guid.NewGuid().ToString(), ["refresh"] = true
            });
            var (bqFalseCode, _) = await Dispatch("explorer.index", new JsonObject
            {
                ["connectionId"] = connA, ["requestId"] = Guid.NewGuid().ToString(), ["scope"] = new JsonObject { ["project"] = "varia-alpha", ["dataset"] = "sales" }, ["refresh"] = false
            });
            var (bqNoScopeCode, _) = await Dispatch("explorer.index", new JsonObject
            {
                ["connectionId"] = connA, ["requestId"] = Guid.NewGuid().ToString(), ["refresh"] = true
            });
            var (bqMissingCode, _) = await Dispatch("explorer.index", new JsonObject
            {
                ["connectionId"] = connA, ["requestId"] = Guid.NewGuid().ToString(), ["scope"] = new JsonObject { ["project"] = "varia-alpha", ["dataset"] = "sales" }, ["missingOnly"] = true, ["refresh"] = true
            });
            check(sqlRefreshCode == "INVALID_PARAMS" && bqFalseCode == "INVALID_PARAMS" && bqNoScopeCode == "INVALID_PARAMS" && bqMissingCode == "INVALID_PARAMS",
                $"backend rejects invalid refresh args (sql={sqlRefreshCode}, false={bqFalseCode}, noScope={bqNoScopeCode}, missingOnly={bqMissingCode})");

            // Build big sales dataset (~8 KiB+ sealed) under a 4 KiB limit that refuses it while fitting shrunk tiny sales (~1 KiB).
            service.Search.Store.LimitForChecks = 4096;
            var (buildCode, _) = await Dispatch("explorer.index", new JsonObject
            {
                ["connectionId"] = connA, ["requestId"] = Guid.NewGuid().ToString(), ["allProjects"] = false
            });
            await service.Search.Store.Idle();
            var flaggedBefore = folder.Scalar("SELECT COUNT(*) FROM units WHERE too_large = 1");
            check(buildCode == "ok" && flaggedBefore == 1 && service.Search.Store.Status!.Files == 0,
                $"big BigQuery dataset refused and flagged too_large (build={buildCode}, flagged={flaggedBefore}, files={service.Search.Store.Status!.Files})");

            // Shrink sales dataset (without raising disk limit): automatic scoped read (no refresh) must skip saving!
            bigSales = false;
            var refusedBefore = service.Search.Store.Counts.Refused;
            var (autoCode, _) = await Dispatch("explorer.index", new JsonObject
            {
                ["connectionId"] = connA, ["requestId"] = Guid.NewGuid().ToString(),
                ["scope"] = new JsonObject { ["project"] = "varia-alpha", ["dataset"] = "sales" }
            });
            await service.Search.Store.Idle();
            var flaggedAfterAuto = folder.Scalar("SELECT COUNT(*) FROM units WHERE too_large = 1");
            check(autoCode == "ok" && flaggedAfterAuto == 1 && service.Search.Store.Status!.Files == 0 && service.Search.Store.Counts.Refused == refusedBefore,
                $"automatic scoped read skips flagged BigQuery dataset (flagged={flaggedAfterAuto}, files={service.Search.Store.Status!.Files})");

            // Explicit refresh: true retries and saves the shrunk dataset, clearing too_large!
            var (refreshCode, _) = await Dispatch("explorer.index", new JsonObject
            {
                ["connectionId"] = connA, ["requestId"] = Guid.NewGuid().ToString(),
                ["scope"] = new JsonObject { ["project"] = "varia-alpha", ["dataset"] = "sales" }, ["refresh"] = true
            });
            await service.Search.Store.Idle();
            var flaggedAfterRefresh = folder.Scalar("SELECT COUNT(*) FROM units WHERE too_large = 1");
            check(refreshCode == "ok" && flaggedAfterRefresh == 0 && service.Search.Store.Status!.Files == 1,
                $"explicit refresh: true retries flagged BigQuery dataset and clears too_large (flagged={flaggedAfterRefresh}, files={service.Search.Store.Status!.Files})");

            // Finding #3: Re-flag sales by growing it back and explicitly refreshing under 4 KiB, then shrink it again and
            // mark it stale from connB (cross-connection DDL mark: connA's state.Stale does NOT have it).
            // Park the store writer on an unrelated save while connA's build runs so Pass 2 (DetailAsync) deterministically
            // supersedes Pass 1 in the store queue: without Fix #3, Pass 2 would queue ForceSave=false and be skipped!
            bigSales = true;
            await Dispatch("explorer.index", new JsonObject
            {
                ["connectionId"] = connA, ["requestId"] = Guid.NewGuid().ToString(),
                ["scope"] = new JsonObject { ["project"] = "varia-alpha", ["dataset"] = "sales" }, ["refresh"] = true
            });
            await service.Search.Store.Idle();
            var reflagged = folder.Scalar("SELECT COUNT(*) FROM units WHERE too_large = 1");
            bigSales = false;
            var bqScope = service.Search.Held(connA).Sink!.Scope;
            service.Search.Store.MarkStale(bqScope, "varia-alpha", "sales");
            await service.Search.Store.Idle();
            using var blockerEntered = new ManualResetEventSlim();
            using var releaseBlocker = new ManualResetEventSlim();
            var blockerWorld = Connected(service.Search.Store);
            service.Search.Store.Saving = _ =>
            {
                if (!blockerEntered.IsSet)
                {
                    blockerEntered.Set();
                    releaseBlocker.Wait(TimeSpan.FromSeconds(10));
                }
            };
            var blockerTable = ObjectTable.Of([new IndexedObject("table", "Tables", "dbo", "T")]);
            var blockerCharge = blockerTable.Count * IndexMemory.RecordBytes + blockerTable.Texts.Count * IndexMemory.SlotBytes;
            blockerWorld.Connection.Put(new DatabaseIndex("QueueBlocker", blockerTable, blockerCharge, 0, 0) { Number = service.Search.Store.ReadNumber() });
            check(blockerEntered.Wait(TimeSpan.FromSeconds(10)), "queue blocker entered store writer");
            var (ddlBuildCode, _) = await Dispatch("explorer.index", new JsonObject
            {
                ["connectionId"] = connA, ["requestId"] = Guid.NewGuid().ToString(), ["allProjects"] = false
            });
            service.Search.Store.Saving = null;
            releaseBlocker.Set();
            await service.Search.Store.Idle();
            blockerWorld.Connection.Dispose();
            var flaggedAfterCrossConnDdl = folder.Scalar("SELECT COUNT(*) FROM units WHERE too_large = 1");
            check(reflagged == 1 && ddlBuildCode == "ok" && flaggedAfterCrossConnDdl == 0 && service.Search.Store.Status!.Files >= 1
                && !service.Search.Store.IsFlagged(bqScope, IndexUnitKind.Dataset, "varia-alpha", "sales"),
                $"cross-connection BigQuery DDL mark preserves ForceSave when Pass 2 supersedes Pass 1 (reflagged={reflagged}, flaggedAfter={flaggedAfterCrossConnDdl}, files={service.Search.Store.Status!.Files})");
        }

        // Round 3 Low #1: Flagged Server and Agent units are skipped without ForceSave and retried/cleared with ForceSave = true.
        using (var folder = new Folder())
        using (var store = await Open(folder))
        {
            var rng = new Random(91);
            var bigDef = new char[12000];
            for (var c = 0; c < bigDef.Length; c++) bigDef[c] = (char)rng.Next(33, 126);
            var bigServerTable = ObjectTable.Of([new IndexedObject("login", "Logins", "", "sa", Definition: new string(bigDef))]);
            var bigAgentTable = ObjectTable.Of([new IndexedObject("job", "Jobs", "", "Nightly", Definition: new string(bigDef))]);
            var smallServerTable = ObjectTable.Of([new IndexedObject("login", "Logins", "", "sa")]);
            var smallAgentTable = ObjectTable.Of([new IndexedObject("job", "Jobs", "", "Nightly")]);
            static long ChargeOf(ObjectTable t) => t.Count * IndexMemory.RecordBytes + t.Texts.Count * IndexMemory.SlotBytes;

            store.LimitForChecks = 4096;
            var world = Connected(store);
            world.Connection.PutServer(new DatabaseIndex("", bigServerTable, ChargeOf(bigServerTable), 1, 0) { Number = store.ReadNumber() });
            world.Connection.PutAgent(new DatabaseIndex("msdb", bigAgentTable, ChargeOf(bigAgentTable), 1, 0) { Number = store.ReadNumber() });
            await store.Idle();
            var flaggedBoth = store.IsFlagged(Scope(), IndexUnitKind.Server, "") && store.IsFlagged(Scope(), IndexUnitKind.Agent, "msdb");

            // Non-forced shrunk reads are skipped while flagged.
            world.Connection.PutServer(new DatabaseIndex("", smallServerTable, ChargeOf(smallServerTable), 0, 0) { Number = store.ReadNumber() });
            world.Connection.PutAgent(new DatabaseIndex("msdb", smallAgentTable, ChargeOf(smallAgentTable), 0, 0) { Number = store.ReadNumber() });
            await store.Idle();
            var stillFlagged = store.IsFlagged(Scope(), IndexUnitKind.Server, "") && store.IsFlagged(Scope(), IndexUnitKind.Agent, "msdb") && store.Status!.Files == 0;

            // Forced reads (CheckAll or ServerScope DDL mark) retry and clear too_large on both Server and Agent.
            world.Connection.PutServer(new DatabaseIndex("", smallServerTable, ChargeOf(smallServerTable), 0, 0) { Number = store.ReadNumber(), ForceSave = true });
            world.Connection.PutAgent(new DatabaseIndex("msdb", smallAgentTable, ChargeOf(smallAgentTable), 0, 0) { Number = store.ReadNumber(), ForceSave = true });
            await store.Idle();
            check(flaggedBoth && stillFlagged
                && !store.IsFlagged(Scope(), IndexUnitKind.Server, "") && !store.IsFlagged(Scope(), IndexUnitKind.Agent, "msdb")
                && store.Status!.Files == 2,
                $"flagged Server and Agent units skip non-forced saves and clear too_large when ForceSave is set (flaggedBoth={flaggedBoth}, stillFlagged={stillFlagged}, files={store.Status!.Files})");
            world.Connection.Dispose();
        }
    }
}

/// <summary>What the live checks read of a store folder, on connections of their own (read-only, never pooled).</summary>
internal static class IndexStoreFolder
{
    private static string? Highest(string folder) => !Directory.Exists(folder) ? null : Directory.GetFiles(folder, "index-*.db").Select(Path.GetFileName).OfType<string>()
        .Select(name => (Name: name, Number: int.TryParse(name[6..^3], System.Globalization.CultureInfo.InvariantCulture, out var number) ? number : -1))
        .Where(file => file.Number >= 0).OrderBy(file => file.Number).Select(file => file.Name).LastOrDefault();

    /// <summary>Sorted <c>index-&lt;n&gt;.db</c> file numbers currently present in <paramref name="folder"/>.</summary>
    public static int[] DatabaseNumbers(string folder) => !Directory.Exists(folder) ? [] : [.. Directory.GetFiles(folder, "index-*.db").Select(Path.GetFileName).OfType<string>()
        .Select(name => int.TryParse(name[6..^3], System.Globalization.CultureInfo.InvariantCulture, out var number) ? number : -1)
        .Where(number => number >= 0).Order()];

    private static T? Query<T>(string folder, Func<SqliteConnection, T> read)
    {
        if (Highest(folder) is not { } name) return default;
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Path.Combine(folder, name), Mode = SqliteOpenMode.ReadOnly, Pooling = false }.ToString());
        connection.Open();
        return read(connection);
    }

    /// <summary>Units with a saved generation.</summary>
    public static long Units(string folder) => Query(folder, connection =>
    {
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT COUNT(*) FROM units WHERE generation IS NOT NULL";
        return (long)command.ExecuteScalar()!;
    });

    /// <summary>A unit's generation and sealed header: equal while it is not written again.</summary>
    public static byte[] Row(string folder, string unitName) => Query<byte[]>(folder, connection =>
    {
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT generation, header FROM units WHERE id = @id AND generation IS NOT NULL";
        command.Parameters.AddWithValue("@id", Convert.FromHexString(unitName));
        using var row = command.ExecuteReader();
        return row.Read() ? [.. BitConverter.GetBytes(row.GetInt64(0)), .. (byte[])row.GetValue(1)] : [];
    }) ?? [];

    /// <summary>Every byte of the store's files (databases and sidecars), each read as it is now.</summary>
    public static byte[][] Files(string folder) => !Directory.Exists(folder) ? [] : [.. Directory.GetFiles(folder, "index-*").Select(path =>
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var bytes = new byte[stream.Length];
        stream.ReadExactly(bytes);
        return bytes;
    })];
}
