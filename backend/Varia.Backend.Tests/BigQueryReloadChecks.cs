using System.Collections.Concurrent;
using Google.Apis.Bigquery.v2.Data;
using Microsoft.Data.Sqlite;
using Varia.Backend.Protocol;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// A BigQuery index reloaded from the saved index (docs/object-search.md, Saved index) on a counting fake and a temporary
/// folder: each "start" is a new service on the same folder and key, as a new session is. A second start of an unchanged
/// project makes no tables.get or routines.get call and saves nothing, and its search answers before any listing; a table
/// created again, a routine changed, a dataset dropped and one added cost only their own calls; a file whose details were
/// pending resumes them; a dataset DDL marked stale is never loaded; a corrupt unit, a unit under another key and a unit that
/// does not fit fall back to the usual read. No check sleeps: each waits on the fake's own signals or the store's idle one.
/// </summary>
internal static class BigQueryReloadChecks
{
    private static readonly byte[] Key = [.. Enumerable.Range(0, 32).Select(at => (byte)(at * 7 + 3))];
    private static readonly byte[] OtherKey = [.. Enumerable.Range(0, 32).Select(at => (byte)(at * 11 + 5))];
    private const string Principal = "bigquery:user:reload-checks@example.com";
    internal const string Billing = "varia-alpha";

    public static async Task RunAsync(Action<bool, string> check)
    {
        await Sessions(check);
        await Restarted(check);
        await StaleMarked(check);
        await MarkedElsewhere(check);
        await MarkedElsewhereNoticeMidBuild(check);
        await StoppedWhileLoading(check);
        await Superseded(check);
        await Unchecked(check);
        await Rewritten(check);
        await Vanished(check);
        await Replaced(check);
        await Damaged(check);
        await Budget(check);
        await Pinned(check);
    }

    // ---- The fake ----

    /// <summary>An object of the fake; <c>Expires</c> is a table's expiration time, which tables.list and tables.get then answer.</summary>
    internal sealed record Item(string Kind, string Name, long Created, long? Modified = null, int Columns = 3, long? Expires = null);

    /// <summary>Projects, their datasets and objects; counts every call by kind. The billing project is varia-alpha; discovery
    /// answers every other project.</summary>
    internal sealed class Source : IBigQueryIndexSource
    {
        public ConcurrentDictionary<string, ConcurrentDictionary<string, List<Item>>> Projects { get; } = new(StringComparer.Ordinal);
        private int datasets, objects, tables, routines;
        public int DatasetCalls => Volatile.Read(ref datasets);
        public int ObjectCalls => Volatile.Read(ref objects);
        public int TableCalls => Volatile.Read(ref tables);
        public int RoutineCalls => Volatile.Read(ref routines);
        public readonly ConcurrentDictionary<string, int> TablesOf = new(StringComparer.Ordinal);
        public Func<string, CancellationToken, Task>? OnDatasets { get; set; }
        public Func<string, string, CancellationToken, Task>? OnObjects { get; set; }
        public Func<string, string, string, CancellationToken, Task>? OnTable { get; set; }
        /// <summary>The error a dataset's listing throws, or null to list it (the checks fail a read whole with it).</summary>
        public Func<string, string, Exception?>? FailObjects { get; set; }
        /// <summary>Whether a dataset's listing says it was cut short (null: never).</summary>
        public Func<string, string, bool>? CutObjects { get; set; }

        public void Reset()
        {
            (datasets, objects, tables, routines) = (0, 0, 0, 0);
            TablesOf.Clear();
        }
        public void Add(string project, string dataset, params Item[] items) => Projects.GetOrAdd(project, _ => new(StringComparer.Ordinal))[dataset] = [.. items];

        public string BillingProject(string connectionId) => Billing;
        public string? Principal(string connectionId) => BigQueryReloadChecks.Principal;
        public Task<BigQueryProjectDiscovery> AccessibleProjectsAsync(string connectionId, int maxProjects, CancellationToken token) =>
            Task.FromResult(new BigQueryProjectDiscovery([.. Projects.Keys.Where(project => project != Billing).Order(StringComparer.Ordinal)], false));
        public async Task<BigQueryDatasetList> DatasetsAsync(string connectionId, string project, CancellationToken token)
        {
            Interlocked.Increment(ref datasets);
            if (OnDatasets is not null) await OnDatasets(project, token);
            return new([.. (Projects.TryGetValue(project, out var sets) ? sets.Keys : []).Order(StringComparer.Ordinal)], false);
        }
        public async Task<BigQueryListing> ObjectsAsync(string connectionId, string project, string dataset, CancellationToken token)
        {
            Interlocked.Increment(ref objects);
            if (OnObjects is not null) await OnObjects(project, dataset, token);
            if (FailObjects?.Invoke(project, dataset) is { } failure) throw failure;
            if (!Projects.TryGetValue(project, out var sets) || !sets.TryGetValue(dataset, out var items)) throw new RequestException("NOT_FOUND", "Not found.");
            var listed = items.Where(item => item.Kind is not ("ROUTINE" or "MODEL")).Select(item => new TableList.TablesData
            {
                TableReference = new() { ProjectId = project, DatasetId = dataset, TableId = item.Name }, Type = item.Kind, CreationTime = item.Created, ExpirationTime = item.Expires
            }).ToList();
            var routinesListed = items.Where(item => item.Kind == "ROUTINE").Select(item => new Routine
            {
                RoutineReference = new() { ProjectId = project, DatasetId = dataset, RoutineId = item.Name }, RoutineType = "SCALAR_FUNCTION", CreationTime = item.Created, LastModifiedTime = item.Modified
            }).ToList();
            var models = items.Where(item => item.Kind == "MODEL").Select(item => new Model
            {
                ModelReference = new() { ProjectId = project, DatasetId = dataset, ModelId = item.Name }, CreationTime = item.Created, LastModifiedTime = item.Modified
            }).ToList();
            return new BigQueryListing(listed, routinesListed, models, CutObjects?.Invoke(project, dataset) == true);
        }
        public async Task<Table> TableAsync(string connectionId, string project, string dataset, string table, CancellationToken token)
        {
            if (OnTable is not null) await OnTable(project, dataset, table, token);
            Interlocked.Increment(ref tables);
            TablesOf.AddOrUpdate(project + "." + dataset, 1, (_, count) => count + 1);
            var item = Projects[project][dataset].Single(entry => entry.Name == table);
            var fields = Enumerable.Range(0, item.Columns).Select(at => new TableFieldSchema { Name = "col_" + at, Type = "STRING", Mode = "NULLABLE" }).ToList();
            var answer = new Table { Type = item.Kind, Schema = new() { Fields = fields }, View = item.Kind == "VIEW" ? new() { Query = "SELECT 1 AS reload_view_marker" } : null };
            if (item.Expires is { } expires) (answer.CreationTime, answer.ExpirationTime) = (item.Created, expires);
            return answer;
        }
        public Task<Routine> RoutineAsync(string connectionId, string project, string dataset, string routine, CancellationToken token)
        {
            Interlocked.Increment(ref routines);
            var item = Projects[project][dataset].Single(entry => entry.Name == routine);
            return Task.FromResult(new Routine { RoutineType = "SCALAR_FUNCTION", LastModifiedTime = item.Modified, DefinitionBody = "x + 1", Arguments = [] });
        }
        public IAsyncEnumerable<BigQueryBulkDataset> BulkAsync(string connectionId, string project, string location, bool definitions, long? cap, BigQueryBulkBudget budget,
            Func<string, string, bool> wanted, CancellationToken token) => throw new NotSupportedException();
        public Exception Map(Exception error, string project, string? permission, CancellationToken token) => error;
    }

    // ---- Helpers ----

    internal sealed class Folder : IDisposable
    {
        public Folder()
        {
            Root = Directory.CreateTempSubdirectory("varia-index-reload-").FullName;
            Path = System.IO.Path.Combine(Root, IndexStoreLimits.FolderName);
        }

        public string Root { get; }
        public string Path { get; }
        /// <summary>The names of the units with a saved generation in the store's current file (hint rows are not units).</summary>
        public string[] Units => Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT id FROM units WHERE generation IS NOT NULL ORDER BY id";
            using var reader = command.ExecuteReader();
            var names = new List<string>();
            while (reader.Read()) names.Add(Convert.ToHexStringLower((byte[])reader.GetValue(0)));
            return names.ToArray();
        }) ?? [];

        /// <summary>Runs <paramref name="act"/> on a connection of the check's own to the store's highest file (none: null).</summary>
        public T? Query<T>(Func<SqliteConnection, T> act, bool write = false)
        {
            if (!Directory.Exists(Path)) return default;
            var highest = Directory.GetFiles(Path, "index-*.db").Select(System.IO.Path.GetFileName).OfType<string>()
                .Select(name => (Name: name, Number: int.TryParse(name[6..^3], System.Globalization.CultureInfo.InvariantCulture, out var number) ? number : -1))
                .Where(file => file.Number >= 0).OrderBy(file => file.Number).LastOrDefault().Name;
            if (highest is null) return default;
            using var connection = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = System.IO.Path.Combine(Path, highest), Mode = write ? SqliteOpenMode.ReadWrite : SqliteOpenMode.ReadOnly, Pooling = false, DefaultTimeout = 30
            }.ToString());
            connection.Open();
            return act(connection);
        }

        public int Execute(string sql, params (string Name, object Value)[] values) => Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = sql;
            foreach (var (name, value) in values) command.Parameters.AddWithValue(name, value);
            return command.ExecuteNonQuery();
        }, write: true);

        public void Dispose()
        {
            SqliteConnection.ClearAllPools();
            try { Directory.Delete(Root, recursive: true); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        }
    }

    private static IndexStoreScope Scope => IndexStoreScope.BigQuery(Principal)!;

    /// <summary>A new session's service on the folder, saving and reading under <paramref name="key"/>.</summary>
    internal static ObjectSearchService Session(Folder folder, byte[]? key = null, ObjectIndexLimits? limits = null)
    {
        var search = new ObjectSearchService(new BigQueryIndexChecks.UnusedHost(), limits);
        search.Store.Configure(new("encrypted", folder.Path, IndexStoreLimits.DefaultDiskMiB, Convert.ToBase64String(key ?? Key)));
        return search;
    }

    internal static Task<ObjectIndexResult> Build(ObjectSearchService search, Source source, string connectionId, CancellationToken token = default, Action<object>? progress = null) =>
        search.IndexBigQueryAsync(new ObjectIndexArgs(connectionId, Guid.NewGuid().ToString()), source, token, progress);

    internal static int Hits(ObjectSearchService search, string connectionId, string text) =>
        search.Search(new ObjectSearchArgs(connectionId, Guid.NewGuid().ToString(), text, WholeWord: true, In: "names"), CancellationToken.None, bigQuery: true).Total;

    /// <summary>Whether a unit loads whole into an index of its own.</summary>
    private static bool Loads(ObjectSearchService search, SavedUnit unit)
    {
        var budget = new IndexBudget(search.Limits.MemoryBytes);
        var pool = new StringPool(budget);
        var index = new ConnectionIndex(budget, null, pool);
        var loaded = search.Store.Load(unit, index, search.Limits, pool);
        if (loaded.Value is { } read) index.Abandon(read);
        return loaded.Value is not null;
    }

    private static SavedUnit? Unit(ObjectSearchService search, string project, string dataset) => search.Store.Find(Scope, IndexUnitKind.Dataset, project, dataset);

    internal static Source World()
    {
        var source = new Source();
        source.Add(Billing, "sales", new Item("TABLE", "orders", 1_700_000_000_000), new Item("TABLE", "customers", 1_700_000_000_000), new Item("VIEW", "v_orders", 1_700_000_000_000),
            new Item("ROUTINE", "fn_total", 1_700_000_000_000, 1_700_000_100_000), new Item("MODEL", "churn", 1_700_000_000_000, 1_700_000_100_000));
        source.Add(Billing, "ops", new Item("TABLE", "events", 1_700_000_000_000), new Item("TABLE", "logs", 1_700_000_000_000));
        source.Add("proj-b", "ds1", new Item("TABLE", "t1", 1_700_000_000_000), new Item("TABLE", "t2", 1_700_000_000_000));
        source.Add("proj-b", "ds2", new Item("TABLE", "t3", 1_700_000_000_000));
        return source;
    }

    // ---- A restarted backend whose predecessor still holds the store ----

    private static async Task Restarted(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
        }
        source.Reset();
        // The predecessor lets go only once the build waits for it: a build that did not wait would read every dataset again.
        var holder = new IndexDbLock(folder.Path);
        holder.TryAcquire();
        using var search = new ObjectSearchService(new BigQueryIndexChecks.UnusedHost(), null);
        search.Store.Db.Tune = storeLock => (storeLock.FirstBackoff, storeLock.MostBackoff) = (TimeSpan.FromMilliseconds(5), TimeSpan.FromMilliseconds(10));
        search.Store.WaitingForStore = holder.Dispose;
        search.Store.Configure(new("encrypted", folder.Path, IndexStoreLimits.DefaultDiskMiB, Convert.ToBase64String(Key)));
        await Build(search, source, Guid.NewGuid().ToString());
        await search.Store.Idle();
        search.Store.WaitingForStore = null;
        holder.Dispose();
        check(search.SavedLoads.Loaded == 4 && source.TableCalls == 0 && source.RoutineCalls == 0,
            $"a build while the predecessor still holds the store waits for it and loads what was saved, not reading the datasets again ({search.SavedLoads.Loaded}, {source.TableCalls})");
    }

    // ---- Sessions: unchanged, changed, pending details ----

    private static async Task Sessions(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
            check(folder.Units.Length == 4 && source.TableCalls == 8 && source.RoutineCalls == 1 && first.SavedLoads.Loaded == 0,
                "a first session reads every object's details and saves each dataset");
        }

        // A second session of the same, unchanged project: searchable before any call, then zero details calls and no file written.
        source.Reset();
        using (var second = Session(folder))
        {
            var id = Guid.NewGuid().ToString();
            var listing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            source.OnDatasets = async (_, token) => { listing.TrySetResult(); await release.Task.WaitAsync(token); };
            var events = new ConcurrentQueue<object>();
            var build = Build(second, source, id, progress: events.Enqueue);
            await listing.Task;
            var during = second.IndexStatus(new(id), bigQuery: true).Status;
            check(Hits(second, id, "orders") >= 1 && Hits(second, id, "t3") == 1 && source.ObjectCalls == 0 && source.DatasetCalls == 1,
                "a saved BigQuery index is searchable before the build has listed anything");
            check(during is { State: "building", SavedAt: { Length: 20 } at } && at.EndsWith('Z') && DateTime.TryParse(at, System.Globalization.CultureInfo.InvariantCulture,
                System.Globalization.DateTimeStyles.AdjustToUniversal | System.Globalization.DateTimeStyles.AssumeUniversal, out var when) && DateTime.UtcNow - when < TimeSpan.FromHours(1)
                && events.OfType<BigQueryIndexProgress>().Any(item => item.SavedAt == at) && events.OfType<BigQueryIndexProgress>().All(item => item.Full == true),
                "while it checks, the status and the progress say when the saved index was read (UTC, invariant)");
            release.SetResult();
            source.OnDatasets = null;
            var done = await build;
            await second.Store.Idle();
            check(source.TableCalls == 0 && source.RoutineCalls == 0 && source.ObjectCalls == 4, "an unchanged project costs only its listings: no tables.get or routines.get");
            check(second.Store.Counts.Saved == 0 && second.SavedLoads is { Loaded: 4, Unchanged: 4, Refused: 0, Budget: 0, Stale: 0 } && folder.Units.Length == 4,
                "an unchanged dataset is not saved again: its file is only marked used");
            check(done.Status.SavedAt is null && done.Status.Indexed == 4 && Hits(second, id, "fn_total") == 1, "once every dataset is checked, the status says nothing of a saved age");
        }

        // One table created again, one routine changed, one dataset dropped and one added.
        source.Reset();
        var sales = source.Projects[Billing]["sales"];
        source.Projects[Billing]["sales"] = [.. sales.Select(item => item.Name switch
        {
            "orders" => item with { Created = item.Created + 1 },
            "fn_total" => item with { Modified = item.Modified + 1 },
            _ => item
        })];
        source.Projects[Billing].TryRemove("ops", out _);
        source.Add(Billing, "fresh", new Item("TABLE", "brand_new", 1_700_000_000_000));
        using (var third = Session(folder))
        {
            var id = Guid.NewGuid().ToString();
            await Build(third, source, id);
            await third.Store.Idle();
            check(source.TableCalls == 2 && source.TablesOf.GetValueOrDefault(Billing + ".sales") == 1 && source.TablesOf.GetValueOrDefault(Billing + ".fresh") == 1 && source.RoutineCalls == 1,
                "only a re-created table, a changed routine and a new dataset's objects cost details calls");
            check(Unit(third, Billing, "ops") is null && Unit(third, Billing, "fresh") is not null && folder.Units.Length == 4 && Hits(third, id, "events") == 0 && Hits(third, id, "brand_new") == 1,
                "a dataset its project no longer lists loses its file and leaves the index; a new one is read and saved");
            check(third.SavedLoads is { Loaded: 4, Unchanged: 2, Pruned: 0 } && Unit(third, Billing, "sales") is { } changed && BigQuerySync.From(changed.Sync) is { Whole: true, Listing: not null },
                "a changed dataset is saved in place, whole; the unchanged ones are not");
        }

        // Pass 2 stopped after pass 1 saved a dataset: the next session reads just the details still pending.
        source.Reset();
        source.Add("proj-b", "ds2", new Item("TABLE", "t3", 1_700_000_000_000), new Item("TABLE", "t4", 1_700_000_000_000), new Item("TABLE", "t5", 1_700_000_000_000), new Item("TABLE", "t6", 1_700_000_000_000));
        using (var fourth = Session(folder))
        {
            using var stop = new CancellationTokenSource();
            var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            source.OnTable = async (project, dataset, _, token) =>
            {
                if (dataset != "ds2") return;
                entered.TrySetResult();
                await Task.Delay(Timeout.Infinite, token);
            };
            var build = Build(fourth, source, Guid.NewGuid().ToString(), stop.Token);
            await entered.Task;
            await fourth.Store.Idle();
            stop.Cancel();
            try { await build; } catch (RequestException) { }
            await fourth.Store.Idle();
            source.OnTable = null;
            check(Unit(fourth, "proj-b", "ds2") is { } pending && BigQuerySync.From(pending.Sync) is { Pending: 3 }, "a build stopped in pass 2 leaves the file pass 1 saved, its details pending");
        }
        source.Reset();
        using (var fifth = Session(folder))
        {
            var id = Guid.NewGuid().ToString();
            await Build(fifth, source, id);
            await fifth.Store.Idle();
            check(source.TableCalls == 3 && source.TablesOf.GetValueOrDefault("proj-b.ds2") == 3 && source.RoutineCalls == 0 && Unit(fifth, "proj-b", "ds2") is { } resumed
                && BigQuerySync.From(resumed.Sync) is { Whole: true } && fifth.SavedLoads.Unchanged == 3,
                "the next session reads the pending objects' details alone, and saves the dataset whole");
        }
    }

    // ---- A dataset DDL marked stale is never served from disk ----

    private static async Task StaleMarked(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
        }
        using var search = Session(folder);
        await search.Store.Idle();
        // DDL marks sales stale; its mark is held on the writer, so the unit is still saved when the next build lists.
        var deleting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var deleted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        search.Store.Marking = _ =>
        {
            deleting.TrySetResult();
            deleted.Task.Wait();
        };
        search.MarkSavedStale(Principal, Billing, "sales");
        await deleting.Task;
        check(folder.Units.Length == 4, "the stale dataset's unit is still saved while its mark is being written");
        source.Reset();
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        deleted.SetResult();
        search.Store.Marking = null;
        await search.Store.Idle();
        check(search.SavedLoads is { Stale: 1, Loaded: 3 } && source.TablesOf.GetValueOrDefault(Billing + ".sales") == 3 && source.RoutineCalls == 1 && source.TableCalls == 3,
            "a dataset DDL marked stale is not loaded from its file: it is read again whole, and only it");
        check(Hits(search, id, "orders") >= 1 && Unit(search, Billing, "sales") is not null, "and the read after the mark is saved");
    }

    // ---- DDL from another connection of the principal, after a dataset loaded ----

    private static async Task MarkedElsewhere(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
        }
        source.Reset();
        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        var listing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        source.OnDatasets = async (_, token) => { listing.TrySetResult(); await release.Task.WaitAsync(token); };
        var build = Build(search, source, id);
        await listing.Task;
        // Another connection's DDL marks only the store (MarkSavedStale), never this connection's own marks.
        search.MarkSavedStale(Principal, Billing, "ops");
        release.SetResult();
        await build;
        source.OnDatasets = null;
        await search.Store.Idle();
        check(search.SavedLoads is { Loaded: 4, Unchanged: 3 } && source.TablesOf.GetValueOrDefault(Billing + ".ops") == 2 && source.TableCalls == 2,
            "a loaded dataset that another connection's DDL marks stale is read whole by its listing, and only it");
        check(Unit(search, Billing, "ops") is { } saved && BigQuerySync.From(saved.Sync) is { Whole: true }, "and the read after the mark is saved");
    }

    private static async Task MarkedElsewhereNoticeMidBuild(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
        }
        // Case A: remote store mark happens BEFORE Pass 1 begins, but OnUnitMarked runs asynchronously mid-build (after Seen, before Hold).
        // Because storeSeen > notice.Mark, Hold must still save the post-mark read and Clear must clear the already-covered stale mark.
        source.Reset();
        using (var search = Session(folder))
        {
            var id = Guid.NewGuid().ToString();
            var origUnitMarked = search.Store.UnitMarked!;
            var noticeEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var allowNotice = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var noticeDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            search.Store.UnitMarked = notice =>
            {
                if (notice.Project == Billing && notice.Dataset == "ops")
                {
                    noticeEntered.TrySetResult();
                    allowNotice.Task.GetAwaiter().GetResult();
                    origUnitMarked(notice);
                    noticeDone.TrySetResult();
                }
                else origUnitMarked(notice);
            };
            var listing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            source.OnDatasets = async (project, token) =>
            {
                if (project != Billing) return;
                listing.TrySetResult();
                await release.Task.WaitAsync(token);
            };
            source.OnObjects = async (project, dataset, token) =>
            {
                if (project != Billing || dataset != "ops") return;
                allowNotice.TrySetResult();
                await noticeDone.Task.WaitAsync(token);
            };
            try
            {
                var build = Build(search, source, id);
                await listing.Task;
                search.MarkSavedStale(Principal, Billing, "ops");
                await noticeEntered.Task;
                release.SetResult();
                await build;
            }
            finally
            {
                allowNotice.TrySetResult();
                source.OnDatasets = null;
                source.OnObjects = null;
            }
            await search.Store.Idle();
            check(Unit(search, Billing, "ops") is { } savedA && BigQuerySync.From(savedA.Sync) is { Whole: true }
                && !search.StaleOf(id).Contains((Billing, "ops")),
                "a delayed OnUnitMarked notice from a remote mark older than storeSeen never suppresses SaveWhenHeld or leaves a stale mark behind");
        }
        // Case B: remote store mark happens AFTER Pass 1 begins (notice.Mark > storeSeen) and OnUnitMarked runs mid-build.
        // Hold must still suppress SaveWhenHeld and keep the stale mark pending.
        source.Reset();
        using (var search = Session(folder))
        {
            var id = Guid.NewGuid().ToString();
            var origUnitMarked = search.Store.UnitMarked!;
            var noticeDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            search.Store.UnitMarked = notice =>
            {
                origUnitMarked(notice);
                if (notice.Project == Billing && notice.Dataset == "ops") noticeDone.TrySetResult();
            };
            source.OnObjects = async (project, dataset, token) =>
            {
                if (project != Billing || dataset != "ops") return;
                search.MarkSavedStale(Principal, Billing, "ops");
                await noticeDone.Task.WaitAsync(token);
            };
            try
            {
                await Build(search, source, id);
            }
            finally
            {
                source.OnObjects = null;
            }
            await search.Store.Idle();
            check(Unit(search, Billing, "ops") is null && search.StaleOf(id).Contains((Billing, "ops")),
                "a remote mark landing after Pass 1 begins still suppresses SaveWhenHeld and keeps the dataset marked stale");
        }
    }

    // ---- A build stopped while it loads leaves the rest to the next ----

    private static async Task StoppedWhileLoading(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
        }
        source.Reset();
        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        using var stop = new CancellationTokenSource();
        var loads = 0;
        search.SavedLoading = (_, _) => { if (++loads == 2) stop.Cancel(); };
        try { await Build(search, source, id, stop.Token); } catch (Exception error) when (error is OperationCanceledException or RequestException) { }
        search.SavedLoading = null;
        source.Reset();
        await Build(search, source, id);
        await search.Store.Idle();
        check(source.TableCalls == 0 && source.RoutineCalls == 0 && Hits(search, id, "t3") == 1 && search.SavedLoads.Stale == 0,
            "a build stopped while it loaded the saved index leaves the rest to the next full build, which loads it (what is held counts as nothing stale)");
    }

    // ---- A build that replaces the one loading loads in its place ----

    private static async Task Superseded(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
        }
        source.Reset();
        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new ManualResetEventSlim();
        var calls = 0;
        search.SavedLoading = (_, _) =>
        {
            if (Interlocked.Increment(ref calls) != 1) return;
            entered.TrySetResult();
            release.Wait(TimeSpan.FromSeconds(60));
        };
        var replaced = Build(search, source, id);
        await entered.Task;
        // A rebuild while the first build is still inside a load: it does not wait for that build to notice it was replaced.
        await Build(search, source, id);
        release.Set();
        try { await replaced; } catch (Exception error) when (error is OperationCanceledException or RequestException) { }
        search.SavedLoading = null;
        await search.Store.Idle();
        check(source.TableCalls == 0 && source.RoutineCalls == 0 && Hits(search, id, "t3") == 1,
            "a build that replaces one still loading the saved index loads it itself, rather than reading every dataset again");
    }

    // ---- What a build leaves unchecked: the status says so; a refresh does not claim to check it ----

    private static async Task Unchecked(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
        }
        source.Reset();
        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        source.OnDatasets = (project, _) => project == "proj-b" ? Task.FromException(new RequestException("BIGQUERY_ERROR", "unavailable")) : Task.CompletedTask;
        var done = await Build(search, source, id);
        check(done.Status.SavedAt is not null && Hits(search, id, "t3") == 1, "a build whose listing of a project failed leaves its loaded datasets unchecked, and its status says when they were saved");
        source.OnDatasets = null;
        var events = new ConcurrentQueue<object>();
        await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Scope: new(Billing, "sales")), source, CancellationToken.None, events.Enqueue);
        check(events.OfType<BigQueryIndexProgress>().Any() && events.OfType<BigQueryIndexProgress>().All(item => item.SavedAt is null && item.Full is null),
            "a refresh of another dataset does not say it is checking the saved index");
        await search.Store.Idle();
    }

    // ---- A file written again between the listing and its load ----

    private static async Task Rewritten(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
        }
        var sales = source.Projects[Billing]["sales"];
        source.Projects[Billing]["sales"] = [.. sales.Select(item => item.Name == "orders" ? item with { Created = item.Created + 1 } : item)];
        using (var second = Session(folder))
        {
            await Build(second, source, Guid.NewGuid().ToString());
            await second.Store.Idle();
        }
        source.Reset();
        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        // Between the listing and the load, the row holds another generation of the dataset (as a newer save would leave it).
        search.SavedLoading = (_, dataset) =>
        {
            if (dataset == "sales" && Unit(search, Billing, "sales") is { } unit)
                folder.Execute("UPDATE units SET generation = generation + 1000 WHERE id = @id", ("@id", Convert.FromHexString(unit.Name)));
        };
        await Build(search, source, id);
        search.SavedLoading = null;
        await search.Store.Idle();
        check(search.SavedLoads is { Loaded: 3, Stale: 1 } && source.TablesOf.GetValueOrDefault(Billing + ".sales") == 3 && source.TableCalls == 3,
            "a unit saved again between the listing and its load is not held with the listed one's sync bytes: the dataset is read whole");
    }

    // ---- A file deleted between the listing and its load ----

    private static async Task Vanished(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
        }
        source.Reset();
        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        // As DDL from another connection or a prune would: the file goes after the listing, before its load.
        search.SavedLoading = (_, dataset) =>
        {
            if (dataset != "ops" || Unit(search, Billing, "ops") is not { } unit) return;
            search.Store.Delete(unit);
            search.Store.Idle().GetAwaiter().GetResult();
        };
        await Build(search, source, id);
        search.SavedLoading = null;
        await search.Store.Idle();
        check(search.SavedLoads is { Loaded: 3, Stale: 1, Refused: 0 } && source.TablesOf.GetValueOrDefault(Billing + ".ops") == 2 && Hits(search, id, "events") == 1,
            "a file deleted after it was listed counts as gone, not unreadable, and its dataset is read again");
    }

    // ---- A loaded read a new read replaces is forgotten at once ----

    private static async Task Replaced(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
        }
        // The billing project's listing fails, so its two (older) datasets stay unchecked; proj-b's ds2 changed and is read anew.
        source.Reset();
        source.Projects["proj-b"]["ds2"] = [new Item("TABLE", "t3", 1_700_000_000_001)];
        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        source.OnDatasets = (project, _) => project == Billing ? Task.FromException(new RequestException("BIGQUERY_ERROR", "unavailable")) : Task.CompletedTask;
        var done = await Build(search, source, id);
        source.OnDatasets = null;
        check(done.Status.SavedAt is not null && source.TablesOf.GetValueOrDefault("proj-b.ds2") == 1 && search.SavedEntries(id) == 2,
            "a loaded read that a new read replaces is forgotten at once, even behind an older unchecked one");
        await search.Store.Idle();
    }

    // ---- Corrupt files and another key's file ----

    private static async Task Damaged(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
            // Every block of both units changed in place: each fails its tag.
            foreach (var dataset in new[] { "ds1", "ds2" })
            {
                var id = Convert.FromHexString(Unit(first, "proj-b", dataset)!.Name);
                folder.Execute("UPDATE parts SET block = randomblob(length(block)) WHERE unit = @id; UPDATE unit_names SET block = randomblob(length(block)) WHERE unit = @id; "
                    + "UPDATE unit_child_names SET block = randomblob(length(block)) WHERE unit = @id", ("@id", id));
            }
        }
        // ds1 is still listed and is read as if nothing were saved; ds2 is gone, and so goes its unit, which never loaded.
        source.Projects["proj-b"].TryRemove("ds2", out _);
        source.Reset();
        using (var second = Session(folder))
        {
            var id = Guid.NewGuid().ToString();
            await Build(second, source, id);
            await second.Store.Idle();
            check(second.SavedLoads is { Refused: 2, Loaded: 2, Pruned: 1 } && source.TableCalls == 2 && source.TablesOf.GetValueOrDefault("proj-b.ds1") == 2 && Hits(second, id, "t1") == 1,
                "a corrupt unit is counted and its dataset read as if nothing were saved");
            check(Unit(second, "proj-b", "ds2") is null && folder.Units.Length == 3 && Unit(second, "proj-b", "ds1") is { } again
                && Loads(second, again),
                "the unit of a dataset no longer listed goes though it never loaded, and the corrupt unit of a listed one is saved anew");
        }

        // A header sealed under another key and store, where this key's unit of the dataset belongs.
        using var other = new Folder();
        var lone = new Source();
        lone.Add(Billing, "sales", new Item("TABLE", "orders", 1_700_000_000_000));
        using (var a = Session(other, OtherKey))
        {
            await Build(a, lone, Guid.NewGuid().ToString());
            await a.Store.Idle();
        }
        using var b = new Folder();
        using (var c = Session(b))
        {
            await Build(c, lone, Guid.NewGuid().ToString());
            await c.Store.Idle();
        }
        var targetUnit = Convert.FromHexString(b.Units.Single());
        var foreign = other.Query(connection =>
        {
            using var command = connection.CreateCommand();
            command.CommandText = "SELECT header FROM units WHERE generation IS NOT NULL";
            return (byte[])command.ExecuteScalar()!;
        })!;
        lone.Reset();
        using (var d = Session(b))
        {
            // Let the opening pass finish before replacing the header, so nothing of the open races the change.
            await d.Store.Idle();
            b.Execute("UPDATE units SET header = @header WHERE id = @id", ("@header", foreign), ("@id", targetUnit));
            var id = Guid.NewGuid().ToString();
            await Build(d, lone, id);
            await d.Store.Idle();
            check(d.SavedLoads is { Refused: 1, Loaded: 0 } && lone.TableCalls == 1 && Hits(d, id, "orders") == 1, "a unit under another key is counted and its dataset read as usual");
        }
    }

    // ---- What does not fit stays on disk ----

    /// <summary>K20: each BigQuery rebuild site (a scoped refresh's Hold, a properties read's Apply, a hydrate's merge) pins the read
    /// it replaces with its lookup. A listing that drops that read the moment it is pinned leaves its share held back as the
    /// rebuild's credit: nothing is forced past the limit, and every pin is given back.</summary>
    private static async Task Pinned(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        var index = search.Held(id);
        const string Sales = Billing + "sales";
        async Task<(bool Fired, bool Unpinned)> DropOnPin(Func<Task> rebuild)
        {
            DatabaseIndex? dropped = null;
            index.Pinned = read =>
            {
                if (read is null || read.Key != Sales || dropped is not null) return;
                dropped = read;
                index.KeepWhere(other => !ReferenceEquals(other, read), gone: false);
            };
            try { await rebuild(); }
            finally { index.Pinned = null; }
            return (dropped is not null, dropped is { Pins: 0 });
        }
        var refresh = await DropOnPin(() => search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Scope: new(Billing, "sales")), source, CancellationToken.None));
        check(refresh is (true, true) && search.Budget.CreditForced == 0, "a scoped refresh whose dataset a listing dropped as it was pinned forces nothing, and unpins it");
        var applied = await DropOnPin(async () =>
        {
            search.TableRead(id, Billing, "sales", "orders", new Google.Apis.Bigquery.v2.Data.Table { Type = "TABLE", Description = "Orders, as read by Properties." });
            await search.FlushPendingApplyAsync();
        });
        // The read it would replace is gone: the properties read is not applied to anything, so it settles no credit.
        check(applied is (true, true) && index.Get(Sales) is null && search.Budget.CreditForced == 0, "a properties read on a dataset dropped as it was pinned is not applied, and unpins it");
        await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Scope: new(Billing, "sales")), source, CancellationToken.None);
        // A table created since, which the editor asks about before any listing has seen it.
        source.Projects[Billing]["sales"].Add(new Item("TABLE", "returns", 1_700_000_000_000));
        var hydrated = await DropOnPin(async () =>
        {
            await search.HydrateBigQueryAsync(new LanguageHydrateArgs(id, [new LanguageHydrateTarget(Billing, "sales", "returns", "table")]), source, CancellationToken.None);
            await search.FlushPendingApplyAsync();
        });
        // The merge it would make is abandoned with the read it would replace; the retry merges into nothing and is charged anew.
        check(hydrated is (true, true) && search.Budget.CreditForced == 0, "a hydrate whose dataset was dropped as it was pinned starts over, and unpins it");
        search.Forget(id);
        await search.Store.Idle();
        // Every share held back for a rebuild, spent or not, went back: nothing is still charged once the connection is gone.
        check(search.Budget.CreditForced == 0 && search.Budget.Used == 0, "and closing the connection forces nothing and leaves nothing charged");
    }

    private static async Task Budget(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = new Source();
        source.Add(Billing, "sales", new Item("TABLE", "orders", 1_700_000_000_000));
        source.Add("proj-b", "huge", [.. Enumerable.Range(0, 2000).Select(at => new Item("TABLE", "wide_table_with_a_long_name_" + at.ToString(System.Globalization.CultureInfo.InvariantCulture), 1_700_000_000_000, Columns: 8))]);
        source.Add("proj-b", "small", new Item("TABLE", "tiny", 1_700_000_000_000));
        long billingBytes, hugeBytes;
        using (var first = Session(folder))
        {
            await Build(first, source, Guid.NewGuid().ToString());
            await first.Store.Idle();
            billingBytes = Unit(first, Billing, "sales")!.Header.MemoryBytes;
            hugeBytes = Unit(first, "proj-b", "huge")!.Header.MemoryBytes;
        }
        var limit = Math.Max(billingBytes * 8, 16_384L);
        check(hugeBytes > limit && folder.Units.Length == 3, "the budget check's world: one discovered dataset larger than the whole limit");
        source.Reset();
        // T-4 tiered startup reload (EvictionEnabled = true): loads Names for the fitting prefix (billing first) and holds
        // past-cap datasets as lightweight stubs without discarding them or hitting a discovered-dataset reload cliff.
        using (var second = Session(folder, limits: new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare }))
        {
            var id = Guid.NewGuid().ToString();
            var result = await Build(second, source, id);
            await second.Store.Idle();
            var salesUnit = second.IndexOf(id)?.Get(Billing + "\u0001sales");
            var hugeUnit = second.IndexOf(id)?.Get("proj-b\u0001huge");
            check(second.SavedLoads is { Loaded: 3, Stubs: >= 1, Budget: 0, Refused: 0, Unchanged: 3 }
                && salesUnit is not null && salesUnit.IsHot(IndexLedgerTier.Names)
                && hugeUnit is { StubOnly: true }
                && source.TableCalls == 0 && Hits(second, id, "orders") == 1 && result.Status.State == "ready",
                $"tiered startup loads Names for the fitting prefix and holds past-cap datasets as stubs with zero tables.get ({second.SavedLoads}, tables={source.TableCalls})");
            check(Unit(second, "proj-b", "huge") is not null && folder.Units.Length == 3, "what does not fit keeps its file");
        }
        // Legacy fallback when EvictionEnabled = false: whole-unit load stops discovered datasets after the first non-fitting one.
        source.Reset();
        using (var legacy = Session(folder, limits: new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare }))
        {
            legacy.EvictionEnabled = false;
            var id = Guid.NewGuid().ToString();
            var result = await Build(legacy, source, id);
            await legacy.Store.Idle();
            check(legacy.SavedLoads is { Loaded: 1, Budget: 2, Refused: 0 } && Hits(legacy, id, "orders") == 1 && result.Status.State == "ready",
                "with eviction disabled, a whole-unit load past the memory limit stays on disk and stops discovered loads");
            check(Unit(legacy, "proj-b", "huge") is not null && folder.Units.Length == 3, "what does not fit keeps its file (legacy fallback)");
        }
    }
}
