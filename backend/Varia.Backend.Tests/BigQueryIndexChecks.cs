using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Varia.Backend.BigQuery;
using Varia.Backend.Protocol;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// The Search Objects index for BigQuery offline (docs/object-search.md, BigQuery): cross-project discovery, three-wave
/// prioritized build, noise filtering, 500-project cap, budget early-stop, date-sharded groups, kinds and their subtype
/// variants, column types and nested paths, definitions, project and dataset narrowing, refresh reuse, scoped and stale
/// refreshes, failures as skips, the memory budget, and the disconnect. Every request goes to <see cref="BigQueryFake"/>;
/// none leaves the process, and no check runs a job.
/// </summary>
internal static partial class BigQueryIndexChecks
{
    static readonly JsonSerializerOptions Wire = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull, UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    };
    const string Alpha = @"https://bigquery\.googleapis\.com/bigquery/v2/projects/varia-alpha";
    const string Beta = @"https://bigquery\.googleapis\.com/bigquery/v2/projects/varia-beta";
    const string PublicData = @"https://bigquery\.googleapis\.com/bigquery/v2/projects/bigquery-public-data";
    const string ScopedBeta = @"https://bigquery\.googleapis\.com/bigquery/v2/projects/example\.com:varia-beta";
    const string Sales = Alpha + "/datasets/sales";

    public static async Task RunAsync(Action<bool, string> check)
    {
        Entries(check);
        BigQueryMetadataChecks.Run(check);
        Ddl(check);
        Budget(check);
        Reuse(check);
        BulkSql(check);
        BulkTypes(check);
        using var rsa = System.Security.Cryptography.RSA.Create(2048);
        var key = BigQueryCredentialChecks.Key(rsa.ExportPkcs8PrivateKeyPem());
        await BuildAsync(check, key);
        await AdmissionAsync(check);
        await LargeListingAsync(check, key);
        await RefreshAsync(check, key);
        await FailuresAsync(check, key);
        await DiscoveryAndNoiseAsync(check, key);
        await WavesAndBudgetAsync(check, key);
        await SharesAsync(check);
        await BulkAsync(check, key);
        LookupStates(check);
        await LookupAsync(check, key);
        await FormatCatalogInstanceAsync(check, key);
    }

    private static async Task FormatCatalogInstanceAsync(Action<bool, string> check, JsonObject key)
    {
        // PR #1001 R2 SF4 / Nit 8: TryBuildBigQueryFormatCatalog instance path (Owns gate, BillingProject, DefaultDataset vs override, cache hit, GC on disconnect)
        using var h = new Harness();
        check(h.Service.TryBuildBigQueryFormatCatalog("00000000-0000-4000-8000-000000000000", null, CancellationToken.None) is null,
            "PR1001 R2 Nit8: TryBuildBigQueryFormatCatalog returns null when BigQuery does not own connectionId");

        await h.ConnectAsync(key);
        await h.Index();

        var weakRef = BuildAndCheckBqInstanceCatalogs(h.Service, h.ConnectionId, check);
        var (discCode, _, discMsg) = await h.Call("connections.disconnect", new JsonObject { ["connectionId"] = h.ConnectionId });
        check(discCode == "ok", $"PR1001 R2 SF4: connections.disconnect succeeded (code={discCode}, msg={discMsg})");
        var collected = false;
        for (var round = 0; round < 5; round++)
        {
            GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true);
            GC.WaitForPendingFinalizers();
            GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true);
            if (!IsTargetAlive(weakRef))
            {
                collected = true;
                break;
            }
        }
        check(collected,
            "PR1001 R2 SF4: TryBuildBigQueryFormatCatalog assembled catalog becomes GC-collectable after connections.disconnect");
    }

    [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
    private static bool IsTargetAlive<T>(WeakReference<T> weakRef) where T : class => weakRef.TryGetTarget(out _);

    [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
    private static WeakReference<Varia.Backend.Language.Formatting.SqlFormatCatalogMetadata> BuildAndCheckBqInstanceCatalogs(
        SqlService service,
        string connectionId,
        Action<bool, string> check)
    {
        var catDefault = service.TryBuildBigQueryFormatCatalog(connectionId, overrideDataset: null, CancellationToken.None);
        var catDefaultCached = service.TryBuildBigQueryFormatCatalog(connectionId, overrideDataset: null, CancellationToken.None);
        var catOverride = service.TryBuildBigQueryFormatCatalog(connectionId, overrideDataset: "census", CancellationToken.None);
        check(catDefault is not null
            && string.Equals(catDefault.DatabaseName, "varia-alpha", StringComparison.Ordinal)
            && string.Equals(catDefault.DefaultSchema, "sales", StringComparison.Ordinal)
            && ReferenceEquals(catDefault, catDefaultCached),
            $"PR1001 R2 Nit8: TryBuildBigQueryFormatCatalog resolves billing project + default dataset and hits assembled cache (db={catDefault?.DatabaseName}, ds={catDefault?.DefaultSchema})");
        check(catOverride is not null
            && string.Equals(catOverride.DefaultSchema, "census", StringComparison.Ordinal)
            && !ReferenceEquals(catDefault, catOverride),
            $"PR1001 R2 Nit8: TryBuildBigQueryFormatCatalog honors overrideDataset distinct from connection default (ds={catOverride?.DefaultSchema})");
        return new(catDefault!);
    }

    sealed class Harness : IDisposable
    {
        public BigQueryFake Fake { get; }
        public SqlService Service { get; }
        public string ConnectionId { get; private set; } = "";

        public Harness()
        {
            Fake = BigQueryFake.Google()
                .On("GET", Alpha + "/datasets/[^/]+/(tables|routines|models)", BigQueryFake.Fixture("index-empty"))
                .On("GET", Sales + "/tables", BigQueryFake.Fixture("index-tables"))
                .On("GET", Sales + "/routines", BigQueryFake.Fixture("index-routines"))
                .On("GET", Sales + "/models", BigQueryFake.Fixture("index-models"))
                .On("GET", Sales + "/tables/[^/]+", BigQueryFake.Fixture("table-orders"))
                .On("GET", Sales + "/tables/daily", BigQueryFake.Fixture("index-view-daily"))
                .On("GET", Sales + "/tables/orders_copy", BigQueryFake.Fixture("index-table-copy"))
                .On("GET", Sales + "/tables/events_20260103", BigQueryFake.Fixture("index-table-events"))
                .On("GET", Sales + "/routines/[^/]+", BigQueryFake.Fixture("routine-procedure"))
                .On("GET", Sales + "/routines/to_cents", BigQueryFake.Fixture("index-routine-to-cents"))
                .On("GET", Sales + "/routines/top_customers", new BigQueryFake.Reply(200, "{\"routineReference\":{\"projectId\":\"varia-alpha\",\"datasetId\":\"sales\",\"routineId\":\"top_customers\"},\"routineType\":\"TABLE_VALUED_FUNCTION\",\"creationTime\":\"1700000000000\",\"lastModifiedTime\":\"1700000600000\",\"definitionBody\":\"SELECT 1 AS n\"}"))
                .On("GET", Beta + "/datasets", BigQueryFake.Fixture("index-beta-datasets"))
                .On("GET", Beta + "/datasets/[^/]+/(routines|models)", BigQueryFake.Fixture("index-empty"))
                .On("GET", Beta + "/datasets/census/tables", BigQueryFake.Fixture("index-beta-tables"))
                .On("GET", Beta + "/datasets/census/tables/[^/]+", BigQueryFake.Fixture("table-orders"))
                .On("GET", PublicData + "/datasets", new BigQueryFake.Reply(200, "{\"datasets\":[{\"datasetReference\":{\"projectId\":\"bigquery-public-data\",\"datasetId\":\"samples\"},\"location\":\"US\"}]}"))
                .On("GET", PublicData + "/datasets/samples/(routines|models)", BigQueryFake.Fixture("index-empty"))
                .On("GET", PublicData + "/datasets/samples/tables", new BigQueryFake.Reply(200, "{\"tables\":[{\"tableReference\":{\"projectId\":\"bigquery-public-data\",\"datasetId\":\"samples\",\"tableId\":\"shakespeare\"},\"type\":\"TABLE\",\"creationTime\":\"1700000000000\"}]}"))
                .On("GET", PublicData + "/datasets/samples/tables/shakespeare", BigQueryFake.Fixture("table-orders"))
                .On("GET", ScopedBeta + "/datasets", new BigQueryFake.Reply(200, "{\"datasets\":[]}"));
            Service = new SqlService(CheckStores.Unprobed(), bigQuery: new BigQueryEnvironment(null, Fake.Factory, new SubjectTokens([])));
            Service.BigQuery.RetryDelay = TimeSpan.FromMilliseconds(1);
        }

        public async Task ConnectAsync(JsonObject key)
        {
            var options = new JsonObject
            {
                ["provider"] = "bigquery", ["project"] = "varia-alpha", ["authentication"] = "serviceAccountKey", ["dataset"] = "sales", ["location"] = "US",
                ["credential"] = new JsonObject { ["source"] = "file", ["json"] = key.ToJsonString() }, ["keyFile"] = Guid.NewGuid().ToString()
            };
            var (code, result, message) = await Call("connections.connect", options);
            if (code != "ok") throw new InvalidOperationException("connect: " + code + " " + message);
            ConnectionId = ((ConnectionInfo)result!).Id;
        }

        public async Task<(string Code, object? Result, string Message)> Call(string method, JsonNode parameters)
        {
            using var document = JsonDocument.Parse(parameters.ToJsonString());
            try { return ("ok", await Service.DispatchAsync(method, document.RootElement.Clone(), Wire), ""); }
            catch (RequestException error) { return (error.Code, null, error.Message); }
        }

        public async Task<ObjectIndexResult> Index(Action<JsonObject>? more = null)
        {
            var args = new JsonObject { ["connectionId"] = ConnectionId, ["requestId"] = Guid.NewGuid().ToString() };
            more?.Invoke(args);
            var (code, result, message) = await Call("explorer.index", args);
            return code == "ok" ? (ObjectIndexResult)result! : throw new InvalidOperationException("index: " + code + " " + message);
        }

        public async Task<ObjectSearchResult> Search(string text, Action<JsonObject>? more = null)
        {
            var args = new JsonObject { ["connectionId"] = ConnectionId, ["requestId"] = Guid.NewGuid().ToString(), ["text"] = text };
            more?.Invoke(args);
            var (code, result, message) = await Call("explorer.search", args);
            return code == "ok" ? (ObjectSearchResult)result! : throw new InvalidOperationException("search: " + code + " " + message);
        }

        public int Gets(string pattern) => Fake.To(pattern).Count(request => request.Method == "GET");

        public void Dispose() => Service.Dispose();
    }

    static string Names(ObjectSearchResult result) => string.Join(", ", result.Hits.Select(hit => hit.Label + (hit.Subtype is { } subtype ? "/" + subtype : "")));

    /// <summary>Listings become entries: shards grouped by a real yyyyMMdd suffix only, refused names dropped, kinds and folders as Explorer lists them.</summary>
    static void Entries(Action<bool, string> check)
    {
        var tables = Google.Apis.Json.NewtonsoftJsonSerializer.Instance.Deserialize<Google.Apis.Bigquery.v2.Data.TableList>(BigQueryFake.FixtureText("index-tables"));
        var routines = Google.Apis.Json.NewtonsoftJsonSerializer.Instance.Deserialize<Google.Apis.Bigquery.v2.Data.ListRoutinesResponse>(BigQueryFake.FixtureText("index-routines"));
        var listing = new BigQueryListing([.. tables.Tables], [.. routines.Routines], [], false);
        var entries = BigQueryEntries.FromListing(listing, skipShortLived: true, out _);
        var events = entries.Where(entry => entry.Name.StartsWith("events_", StringComparison.Ordinal)).ToList();
        check(events.Count == 2 && events[0] is { Name: "events_20260103", Shards: { Prefix: "events_", Count: 3, First: "20260101", Last: "20260103" } } && events[1].Shards is null,
            "date-sharded tables become one entry, their newest shard, with the group's prefix, count and range; events_summary stays apart: " + string.Join(", ", events.Select(entry => entry.Name)));
        check(entries.Count(entry => entry.Name.StartsWith("audit_", StringComparison.Ordinal)) == 2 && !entries.Any(entry => entry.Name.Contains('`')),
            "a suffix that is not a real date is not a shard, and a name BigQuery's rule refuses is left out");
        check(entries.Single(entry => entry.Name == "orders_2024") is { Kind: "bqTable", Subtype: "snapshot", Folder: "bqTables" }
            && entries.Single(entry => entry.Name == "totals") is { Kind: "bqMaterializedView", Folder: "bqMaterializedViews" }
            && entries.Single(entry => entry.Name == "top_customers") is { Kind: "bqRoutine", Subtype: "tableValued", Modified: 1700000600000 },
            "kinds, subtypes, folders and routines' last change come from the listings");
        var field = new Google.Apis.Bigquery.v2.Data.TableFieldSchema { Name = "n", Type = "NUMERIC", Precision = 10, Scale = 2, Mode = "REPEATED" };
        check(BigQueryEntries.TypeText(field) == "ARRAY<NUMERIC(10, 2)>" && BigQueryEntries.TypeText(new Google.Apis.Bigquery.v2.Data.TableFieldSchema { Type = "RECORD" }) == "STRUCT",
            "a column's type text carries precision and scale, ARRAY for REPEATED and STRUCT for RECORD: " + BigQueryEntries.TypeText(field));
    }

    /// <summary>DDL marks its target's dataset (a temp table's anonymous dataset nothing); a script's DDL marks each statement's own target;
    /// what cannot be known marks the project whole; queries mark nothing.</summary>
    static void Ddl(Action<bool, string> check)
    {
        static Google.Apis.Bigquery.v2.Data.Job Table(string dataset) => new()
        {
            Statistics = new() { Query = new() { DdlTargetTable = new() { ProjectId = "varia-alpha", DatasetId = dataset, TableId = "t" } } }
        };
        static string Text(BigQueryIndexMarks marks) => string.Join(",", marks.Datasets.Select(item => item.Project + "." + item.Dataset).Order()) + (marks.WholeProject ? " +project" : "");
        var job = Table("staging");
        var none = new Google.Apis.Bigquery.v2.Data.Job();
        var marked = SqlService.DdlMarks(job, "CREATE_TABLE", null, false, "varia-alpha", "sales", true);
        var select = SqlService.DdlMarks(job, "SELECT", null, false, "varia-alpha", "sales", true);
        check(Text(marked) == "varia-alpha.staging" && select == BigQueryIndexMarks.None, "DDL marks its target's dataset, and SELECT nothing: " + Text(marked));
        var restored = new Google.Apis.Bigquery.v2.Data.Job { Statistics = new() { Query = new() { DdlTargetDataset = new() { ProjectId = "varia-alpha", DatasetId = "archive" } } } };
        check(Text(SqlService.DdlMarks(restored, "UNDROP_SCHEMA", null, false, "varia-alpha", null, true)) == "varia-alpha.archive", "UNDROP SCHEMA marks the dataset it restored");
        // A temp table lives in the session's anonymous dataset, which no index lists: it marks nothing, and no fallback.
        check(SqlService.DdlMarks(Table("_8f2c0d1e"), "CREATE_TABLE", null, false, "varia-alpha", "sales", true) == BigQueryIndexMarks.None,
            "a temp table's DDL (its target in an anonymous _ dataset) marks nothing");
        // LOAD DATA counts: its target table's dataset, or its destination table's.
        var load = new Google.Apis.Bigquery.v2.Data.Job { Configuration = new() { Query = new() { DestinationTable = new() { ProjectId = "varia-alpha", DatasetId = "landing", TableId = "raw" } } } };
        check(!SqlService.ChangesObjects("CREATE_ROW_ACCESS_POLICY") && !SqlService.ChangesObjects("DROP_ALL_ROW_ACCESS_POLICIES") && !SqlService.ChangesObjects("CREATE_SEARCH_INDEX")
            && !SqlService.ChangesObjects("ALTER_PROJECT") && !SqlService.ChangesObjects("CREATE_RESERVATION") && SqlService.ChangesObjects("CREATE_TABLE_AS_SELECT") && SqlService.ChangesObjects("ALTER_TABLE"),
            "row access policies, search indexes, reservations and project options change nothing the index lists");
        check(Text(SqlService.DdlMarks(load, "LOAD_DATA", null, false, "varia-alpha", null, true)) == "varia-alpha.landing" && SqlService.ChangesObjects("LOAD_DATA"),
            "LOAD DATA marks its destination table's dataset");
        // DDL with no target: the default dataset (from the job's configuration when the request named none), else the project.
        var defaulted = new Google.Apis.Bigquery.v2.Data.Job { Configuration = new() { Query = new() { DefaultDataset = new() { ProjectId = "varia-alpha", DatasetId = "sales" } } } };
        check(Text(SqlService.DdlMarks(defaulted, "CREATE_FUNCTION", null, false, "varia-alpha", null, true)) == "varia-alpha.sales"
            && Text(SqlService.DdlMarks(none, "CREATE_FUNCTION", null, false, "varia-alpha", null, true)) == " +project",
            "DDL that names no target marks the default dataset, or the project when there is none");
        // A script: each DDL statement's entry in the child listing names its target, in any dataset, with or without a default dataset.
        List<BigQueryChild> children = [new("c1", null, 1, true, "DROP_VIEW", null, null, "DROP", "varia-alpha", "marketing"), new("c2", null, 2, true, "INSERT", null, 3, null),
            new("c3", null, 3, true, "CREATE_TABLE", null, null, "CREATE", "varia-alpha", "_session_temp")];
        check(Text(SqlService.DdlMarks(none, "SCRIPT", children, true, "varia-alpha", null, true)) == "varia-alpha.marketing",
            "a script's DDL marks each statement's own target (another dataset, no default dataset), and its temp table nothing: " + Text(SqlService.DdlMarks(none, "SCRIPT", children, true, "varia-alpha", null, true)));
        // A DDL statement that names no target (LOAD DATA: its destination is configuration) marks the default dataset, else the project.
        List<BigQueryChild> loads = [.. children, new("c4", null, 4, true, "LOAD_DATA", null, null, null)];
        check(Text(SqlService.DdlMarks(none, "SCRIPT", loads, true, "varia-alpha", "sales", true)) == "varia-alpha.marketing,varia-alpha.sales"
            && Text(SqlService.DdlMarks(none, "SCRIPT", loads, true, "varia-alpha", null, true)) == "varia-alpha.marketing +project",
            "a script statement that names no target marks the default dataset, or the project when there is none");
        // With deferred reads asked for, an untargeted statement waits for its job's own read instead.
        var deferred = new List<BigQueryChild>();
        check(Text(SqlService.DdlMarks(none, "SCRIPT", loads, true, "varia-alpha", null, true, deferred)) == "varia-alpha.marketing" && deferred.Select(child => child.Id).SequenceEqual(["c4"]),
            "a script statement that names no target is deferred to a jobs.get when asked, and marks nothing yet");
        // Unknown: a listing cut short marks the project whole; one that failed the default dataset, or the project with none.
        check(SqlService.DdlMarks(none, "SCRIPT", children, false, "varia-alpha", "sales", true).WholeProject
            && Text(SqlService.DdlMarks(none, "SCRIPT", null, false, "varia-alpha", "sales", true)) == "varia-alpha.sales"
            && SqlService.DdlMarks(none, "SCRIPT", null, false, "varia-alpha", null, true).WholeProject,
            "a capped child listing marks the project whole, and an unread listing the default dataset, or the project with none");
        // ...unless the script's text has no word of a statement that changes objects.
        check(SqlService.DdlMarks(none, "SCRIPT", null, false, "varia-alpha", "sales", false) == BigQueryIndexMarks.None
            && SqlService.DdlMarks(none, "SCRIPT", [new("c", null, 0, true, "INSERT", null, null, null)], true, "varia-alpha", "sales", true) == BigQueryIndexMarks.None,
            "an unread script whose text changes no object, and a script of DML only, mark nothing");
        check(!GoogleSqlScanner.MayChangeObjects("SELECT 'CREATE TABLE x' AS t -- DROP TABLE y\n/* ALTER */ FROM `create`")
            && GoogleSqlScanner.MayChangeObjects("DECLARE x INT64; create temp table t AS SELECT 1") && GoogleSqlScanner.MayChangeObjects("LOAD DATA INTO d.t FROM FILES(format = 'CSV', uris = ['gs://b/f.csv'])")
            && GoogleSqlScanner.MayChangeObjects("EXECUTE IMMEDIATE 'x'"),
            "the scanner finds DDL words only outside strings, comments and backtick identifiers");
        // Claims of tables made in a query tab: a successful statement's ddlTargetTable outside a _ dataset; a DROP gives one up;
        // a failed statement, a routine, a deferred or cut-short script statement claims nothing.
        static string Claims(Google.Apis.Bigquery.v2.Data.Job job, string statement, List<BigQueryChild>? children = null, bool listedAll = true)
        {
            var claims = new List<(string Project, string Dataset, string Table, bool Dropped)>();
            SqlService.DdlMarks(job, statement, children, listedAll, "varia-alpha", "sales", true, [], claims);
            return string.Join(",", claims.Select(claim => (claim.Dropped ? "-" : "") + claim.Dataset + "." + claim.Table));
        }
        var skipped = Table("staging");
        skipped.Statistics!.Query!.DdlOperationPerformed = "SKIP";
        check(Claims(skipped, "CREATE_TABLE") == "" && Claims(skipped, "DROP_TABLE") == ""
            && Claims(none, "SCRIPT", [new("skipped", null, 1, true, "CREATE_TABLE", null, null, "SKIP", "varia-alpha", "staging", TargetTable: "t")]) == "",
            "a DDL statement BigQuery skipped leaves claims unchanged, alone or in a script");
        var failed = Table("staging");
        failed.Status = new() { ErrorResult = new() { Reason = "invalidQuery" } };
        var routine = new Google.Apis.Bigquery.v2.Data.Job { Statistics = new() { Query = new() { DdlTargetRoutine = new() { ProjectId = "varia-alpha", DatasetId = "staging", RoutineId = "f" } } } };
        check(Claims(job, "CREATE_TABLE_AS_SELECT") == "staging.t" && Claims(job, "DROP_TABLE") == "-staging.t" && Claims(Table("_8f2c0d1e"), "CREATE_TABLE") == ""
            && Claims(failed, "CREATE_TABLE") == "" && Claims(job, "SELECT") == "" && Claims(routine, "CREATE_FUNCTION") == "" && Claims(load, "LOAD_DATA") == "",
            "a statement claims the table its DDL names outside a _ dataset, a DROP gives it up, and a failure, a query, a routine or a destination claims nothing");
        List<BigQueryChild> made = [new("m1", null, 1, true, "CREATE_TABLE_AS_SELECT", null, null, "CREATE", "varia-alpha", "reports", TargetTable: "daily"),
            new("m2", null, 2, true, "DROP_TABLE", null, null, "DROP", "varia-alpha", "reports", TargetTable: "old"),
            new("m3", null, 3, true, "CREATE_TABLE", null, null, "CREATE", "varia-alpha", "_session", TargetTable: "temp"),
            new("m4", null, 4, true, "CREATE_TABLE", new() { Reason = "invalidQuery" }, null, "CREATE", "varia-alpha", "reports", TargetTable: "broken"),
            new("m5", null, 5, true, "CREATE_FUNCTION", null, null, "CREATE", "varia-alpha", "reports"), new("m6", null, 6, true, "LOAD_DATA", null, null, null)];
        check(Claims(none, "SCRIPT", made) == "reports.daily,-reports.old" && Claims(none, "SCRIPT", made, listedAll: false) == "",
            "a script's statements claim and give up their own tables from the child listing; a cut-short listing claims nothing: " + Claims(none, "SCRIPT", made));
    }

    /// <summary>A dataset that does not fit with its columns is read again without them, and one that still does not fit is refused, giving back what it took.</summary>
    static void Budget(Action<bool, string> check)
    {
        var detail = new BigQueryDetail(null, null, null, [.. Enumerable.Range(0, 400).Select(at => new BigQueryColumn("c" + at, false, "STRING", true, null))]);
        List<BigQueryEntry> entries = [new("bqTable", "bqTables", null, "wide", 1, null, Detail: detail)];
        var limits = new ObjectIndexLimits { MemoryBytes = 40_000, NamesReserveBytes = 0 };
        var pool = new StringPool(new IndexBudget(limits.MemoryBytes));
        var whole = new BigQueryReader(limits, pool, null).Read("p", "d", entries, true, true);
        var used = pool.Budget.Used;
        var names = new BigQueryReader(limits, pool, null).Read("p", "d", entries, false, true);
        check(whole is null && used == 0 && names is { ChildrenLeftOut: true, Table.Count: 2 } && pool.Budget.Used == names.Bytes + pool.Stats.Bytes,
            $"a read past the budget gives back what it took ({used}) and fits without columns: {names?.Table.Count} entries, {pool.Budget.Used} bytes");
    }

    /// <summary>What a later build reuses: nothing from a read without columns or (when text is wanted) without definitions, nor an
    /// object whose text the reserve left out; a reused cut definition stays cut. Too many distinct types is a read too large, not a fault.</summary>
    static void Reuse(Action<bool, string> check)
    {
        var limits = new ObjectIndexLimits { DefinitionChars = 10 };
        var pool = new StringPool(new IndexBudget(limits.MemoryBytes));
        var view = new BigQueryDetail(null, null, "SELECT 1 AS a, 2 AS b FROM t", [new BigQueryColumn("a", false, "INT64", true, null)]);
        List<BigQueryEntry> entries = [new("bqView", "bqViews", null, "v", 1, null, Detail: view)];
        var read = new BigQueryReader(limits, pool, null).Read("p", "d", entries, true, true)!;
        var known = BigQueryEntries.Known(read, true);
        var again = new BigQueryReader(limits, pool, null).Read("p", "d", [entries[0] with { Detail = known[("bqView", "v")].Detail }], true, true)!;
        check(read.Cut == 1 && known[("bqView", "v")].Detail is { DefinitionCut: true, Columns.Count: 1 } && again.Cut == 1 && again.Table.DefinitionCut(1),
            $"a definition cut at the limit is still cut when an unchanged view is reused ({read.Cut}, {again.Cut})");
        // A held read lets go of the read it took its share from, so reads replaced build after build are freed.
        var held = new ConnectionIndex(pool.Budget, pool: pool);
        held.Put(read);
        var next = new BigQueryReader(limits, pool, read).Read("p", "d", entries, true, true)!;
        var creditedFrom = next.CreditFrom is not null;
        held.Put(next);
        check(creditedFrom && next.CreditFrom is null && held.Get("p\u0001d") == next, "a held read keeps no reference to the read it replaced");
        var names = new BigQueryReader(limits, pool, null).Read("p", "d", entries, false, true)!;
        var bare = new BigQueryReader(limits, pool, null).Read("p", "d", entries, true, false)!;
        check(BigQueryEntries.Known(names, true).Count == 0 && BigQueryEntries.Known(bare, true).Count == 0 && BigQueryEntries.Known(bare, false).Count == 1,
            "a read that left columns out is never reused, nor one without definitions by a build that wants them");
        // The view's text changed, with no room above the details' floor: its columns fit in the share of the read it replaces,
        // its new text does not, and is left out.
        var tight = new BigQueryReader(limits, pool, next, detailsFloor: long.MaxValue / 4).Read("p", "d", [entries[0] with { Detail = view with { Definition = "SELECT 9 AS a, 2 AS b FROM t" } }], true, true)!;
        check(tight is { Cut: 1, LeftOut: 1, ChildrenLeftOut: false } && read.LeftOut == 0 && BigQueryEntries.Known(tight, true).Count == 0,
            "a view whose text the details' floor left out is counted as left out for memory (one cut at its length is not) and is read again by the next build");
        // What was not whole is not reused, but pass 1 carries it until pass 2 reads the object again, still marked not whole:
        // the dataset keeps the memory its columns hold between the passes, and a build stopped in between reuses nothing stale.
        var carried = BigQueryEntries.Known(tight, true, carry: true);
        var held2 = new BigQueryReader(limits, pool, tight).Read("p", "d", [entries[0] with { Detail = carried[("bqView", "v")].Detail }], true, true)!;
        check(carried[("bqView", "v")].Detail is { TextLeftOut: true, Definition: null } && held2 is { Cut: 1, LeftOut: 1 } && BigQueryEntries.Known(held2, true, carry: true)[("bqView", "v")].Detail.TextLeftOut,
            $"a view's text left out for memory is still counted while its details are carried ({held2.LeftOut} left out)");
        check(carried[("bqView", "v")].Detail is { Carried: true, Columns.Count: 1 } && BigQueryEntries.Known(read, true, carry: true)[("bqView", "v")].Detail.Carried == false
            && held2.Table.Count == tight.Table.Count && BigQueryEntries.Known(held2, true).Count == 0 && BigQueryEntries.Known(held2, true, carry: true).Count == 1
            && BigQueryEntries.Known(bare, true, carry: true)[("bqView", "v")].Detail.Carried && BigQueryEntries.Known(names, true, carry: true).Count == 0,
            "details that were not whole are carried through pass 1 with their columns, never reused; a read without columns carries nothing");
        var columns = Enumerable.Range(0, BigQueryReader.MaxTypes + 1).Select(at => new BigQueryColumn("c" + at, false, "STRING(" + at + ")", true, null)).ToList();
        List<BigQueryEntry> wide = [new("bqTable", "bqTables", null, "wide", 1, null, Detail: new BigQueryDetail(null, null, null, columns))];
        var budget = new StringPool(new IndexBudget(limits.MemoryBytes));
        var whole = new BigQueryReader(limits, budget, null).Read("p", "d", wide, true, true);
        var used = budget.Budget.Used;
        var kept = new BigQueryReader(limits, budget, null).Read("p", "d", wide, false, true);
        check(whole is null && used == 0 && kept is { ChildrenLeftOut: true }, $"more distinct column types than a read numbers is too large for columns, giving back what it took ({used})");
    }

    /// <summary>Pass 2 admits datasets by the objects they read: together within the permits, a larger one alone, first come first.</summary>
    static async Task AdmissionAsync(Action<bool, string> check)
    {
        check(!ObjectSearchService.ProgressReplaces(false, "names", "names", 40, 41) && ObjectSearchService.ProgressReplaces(false, "names", "names", 41, 41)
            && ObjectSearchService.ProgressReplaces(true, "names", "names", 40, 41) && ObjectSearchService.ProgressReplaces(false, "details", "names", 5, 41),
            "a progress count (done or total) read out of order never goes back within a phase; a new phase or the phase's last report replaces it");
        var admission = new BigQueryDetailAdmission(10);
        using (var ended = new CancellationTokenSource())
        {
            ended.Cancel();
            var refusedAtOnce = false;
            try { (await admission.EnterAsync(1, ended.Token)).Dispose(); } catch (OperationCanceledException) { refusedAtOnce = true; }
            check(refusedAtOnce && admission.Admitted == (0, 0), "a dataset already stopped is not admitted, even with room");
        }
        var six = await admission.EnterAsync(6, CancellationToken.None);
        var second = admission.EnterAsync(6, CancellationToken.None);
        var small = admission.EnterAsync(3, CancellationToken.None);
        var waited = !second.IsCompleted && !small.IsCompleted && admission.Admitted == (6, 1);
        six.Dispose();
        six.Dispose();
        var both = await Task.WhenAll(second, small).WaitAsync(TimeSpan.FromSeconds(30));
        check(waited && admission.Admitted == (9, 2), $"datasets wait until their objects fit, in order, and a ticket is returned once: {admission.Admitted}");
        var huge = admission.EnterAsync(50, CancellationToken.None);
        using var stop = new CancellationTokenSource();
        var behind = admission.EnterAsync(1, stop.Token);
        var queued = !huge.IsCompleted && !behind.IsCompleted;
        stop.Cancel();
        var cancelled = false;
        try { await behind; } catch (OperationCanceledException) { cancelled = true; }
        foreach (var ticket in both) ticket.Dispose();
        using (await huge.WaitAsync(TimeSpan.FromSeconds(30)))
            check(queued && cancelled && admission.Admitted == (50, 1), $"a dataset larger than the permits reads alone once the others finish, and a cancelled wait leaves the queue: {admission.Admitted}");
        check(admission.Admitted == (0, 0), "every admitted dataset leaves");
    }

    /// <summary>A listing past its first page holds one of the few large-listing slots while it reads on, and gives it back.</summary>
    static async Task LargeListingAsync(Action<bool, string> check, JsonObject key)
    {
        using var harness = new Harness();
        await harness.ConnectAsync(key);
        var during = -1;
        harness.Fake.On("GET", Sales + "/tables", request =>
        {
            if (!request.Uri.Query.Contains("pageToken=more", StringComparison.Ordinal))
                return new(200, """{"tables":[{"tableReference":{"projectId":"varia-alpha","datasetId":"sales","tableId":"orders"},"type":"TABLE","creationTime":"1767225600000"}],"nextPageToken":"more"}""");
            during = harness.Service.BigQuery.LargeListings.CurrentCount;
            return new(200, """{"tables":[{"tableReference":{"projectId":"varia-alpha","datasetId":"sales","tableId":"customers"},"type":"TABLE","creationTime":"1767225600000"}]}""");
        });
        var built = await harness.Index();
        check(during == BigQueryIndexLimits.LargeListings - 1 && harness.Service.BigQuery.LargeListings.CurrentCount == BigQueryIndexLimits.LargeListings
            && built.Status is { State: "ready" },
            $"a dataset's second listing page reads under a large-listing slot, returned after ({during}, {harness.Service.BigQuery.LargeListings.CurrentCount})");

        // M38: tables.list, routines.list and models.list run concurrently per dataset, share a single LargeListings permit across concurrent page > 0 reads, and cancel siblings on failure without leaking permits.
        using var concurrent = new Harness();
        await concurrent.ConnectAsync(key);
        var inFlight = 0;
        var peakInFlight = 0;
        var allThreeEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var minSlotsDuringMultiPage = BigQueryIndexLimits.LargeListings;
        concurrent.Fake.Hold = async (request, ct) =>
        {
            if (!request.Url.Contains("/datasets/sales/", StringComparison.Ordinal) || request.Uri.Query.Contains("pageToken=", StringComparison.Ordinal))
                return;
            var cur = Interlocked.Increment(ref inFlight);
            int prev;
            while (cur > (prev = Volatile.Read(ref peakInFlight)) && Interlocked.CompareExchange(ref peakInFlight, cur, prev) != prev) { }
            if (cur >= 3) allThreeEntered.TrySetResult();
            try { await allThreeEntered.Task.WaitAsync(TimeSpan.FromSeconds(5), ct); }
            finally { Interlocked.Decrement(ref inFlight); }
        };
        void RecordSlots()
        {
            var curSlots = concurrent.Service.BigQuery.LargeListings.CurrentCount;
            int prevSlots;
            while (curSlots < (prevSlots = Volatile.Read(ref minSlotsDuringMultiPage)) && Interlocked.CompareExchange(ref minSlotsDuringMultiPage, curSlots, prevSlots) != prevSlots) { }
        }
        concurrent.Fake.On("GET", Sales + "/tables", request =>
        {
            if (!request.Uri.Query.Contains("pageToken=t2", StringComparison.Ordinal))
                return new(200, """{"tables":[{"tableReference":{"projectId":"varia-alpha","datasetId":"sales","tableId":"orders"},"type":"TABLE"}],"nextPageToken":"t2"}""");
            RecordSlots();
            return new(200, """{"tables":[{"tableReference":{"projectId":"varia-alpha","datasetId":"sales","tableId":"customers"},"type":"TABLE"}]}""");
        });
        concurrent.Fake.On("GET", Sales + "/routines", request =>
        {
            if (!request.Uri.Query.Contains("pageToken=r2", StringComparison.Ordinal))
                return new(200, """{"routines":[{"routineReference":{"projectId":"varia-alpha","datasetId":"sales","routineId":"fn_a"},"routineType":"SCALAR_FUNCTION"}],"nextPageToken":"r2"}""");
            RecordSlots();
            return new(200, """{"routines":[{"routineReference":{"projectId":"varia-alpha","datasetId":"sales","routineId":"fn_b"},"routineType":"SCALAR_FUNCTION"}]}""");
        });
        concurrent.Fake.On("GET", Sales + "/models", _ =>
            new(200, """{"models":[{"modelReference":{"projectId":"varia-alpha","datasetId":"sales","modelId":"m_1"},"modelType":"LOGISTIC_REGRESSION"}]}"""));
        IBigQueryIndexSource source = concurrent.Service.BigQuery;
        var listing = await source.ObjectsAsync(concurrent.ConnectionId, "varia-alpha", "sales", CancellationToken.None);
        check(peakInFlight >= 3 && listing.Tables.Count == 2 && listing.Routines.Count == 2 && listing.Models.Count == 1
            && minSlotsDuringMultiPage == BigQueryIndexLimits.LargeListings - 1
            && concurrent.Service.BigQuery.LargeListings.CurrentCount == BigQueryIndexLimits.LargeListings,
            $"tables/routines/models list concurrently (peak {peakInFlight}), acquire at most one LargeListings slot across concurrent page-2 reads (min {minSlotsDuringMultiPage}), and release it cleanly ({concurrent.Service.BigQuery.LargeListings.CurrentCount})");

        // Failure in task #1 (tables) cancels hung siblings promptly and returns any acquired LargeListings permit.
        using var failing = new Harness();
        await failing.ConnectAsync(key);
        failing.Fake.On("GET", Sales + "/tables", request =>
            !request.Uri.Query.Contains("pageToken=t2", StringComparison.Ordinal)
                ? new(200, """{"tables":[],"nextPageToken":"t2"}""")
                : new(403, """{"error":{"code":403,"message":"Access Denied","errors":[{"reason":"accessDenied"}]}}"""));
        failing.Fake.On("GET", Sales + "/routines", _ => new(200, """{"routines":[]}"""));
        failing.Fake.On("GET", Sales + "/models", _ => new(200, """{"models":[]}"""));
        failing.Fake.Hang = req => req.Url.EndsWith("/routines", StringComparison.Ordinal);
        IBigQueryIndexSource failingSource = failing.Service.BigQuery;
        var failedCleanly = false;
        try { _ = await failingSource.ObjectsAsync(failing.ConnectionId, "varia-alpha", "sales", CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5)); }
        catch (Google.GoogleApiException) { failedCleanly = true; }
        check(failedCleanly && failing.Service.BigQuery.LargeListings.CurrentCount == BigQueryIndexLimits.LargeListings,
            $"a failure in tables.list cancels hung routines.list and releases the LargeListings slot ({failing.Service.BigQuery.LargeListings.CurrentCount})");

        // Failure in task #3 (models) while task #1 (tables) hangs still surfaces models's GoogleApiException (not tables's sibling-cancelled OCE) and releases LargeListings.
        using var failingModels = new Harness();
        await failingModels.ConnectAsync(key);
        failingModels.Fake.On("GET", Sales + "/tables", _ => new(200, """{"tables":[]}"""));
        failingModels.Fake.On("GET", Sales + "/routines", _ => new(200, """{"routines":[]}"""));
        failingModels.Fake.On("GET", Sales + "/models", request =>
            !request.Uri.Query.Contains("pageToken=m2", StringComparison.Ordinal)
                ? new(200, """{"models":[],"nextPageToken":"m2"}""")
                : new(403, """{"error":{"code":403,"message":"Models Denied","errors":[{"reason":"accessDenied"}]}}"""));
        failingModels.Fake.Hang = req => req.Url.EndsWith("/tables", StringComparison.Ordinal);
        IBigQueryIndexSource failingModelsSource = failingModels.Service.BigQuery;
        var modelsFailedCleanly = false;
        try { _ = await failingModelsSource.ObjectsAsync(failingModels.ConnectionId, "varia-alpha", "sales", CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5)); }
        catch (Google.GoogleApiException ex) { modelsFailedCleanly = ex.Message.Contains("Models Denied", StringComparison.Ordinal); }
        check(modelsFailedCleanly && failingModels.Service.BigQuery.LargeListings.CurrentCount == BigQueryIndexLimits.LargeListings,
            $"a failure in models.list while tables.list hangs surfaces models's GoogleApiException and releases the LargeListings slot ({failingModels.Service.BigQuery.LargeListings.CurrentCount})");
    }

    static async Task BuildAsync(Action<bool, string> check, JsonObject key)
    {
        using var harness = new Harness();
        await harness.ConnectAsync(key);
        var none = await harness.Search("orders");
        check(none.Index is { State: "none", Provider: "bigquery", Projects: 0 } && none.Hits.Count == 0, "a BigQuery connection without an index searches nothing and says so");
        var progress = new List<string>();
        var built = await harness.Service.Search.IndexBigQueryAsync(
            new ObjectIndexArgs(harness.ConnectionId, Guid.NewGuid().ToString(), StarredProjects: ["varia-beta", "varia-alpha"]),
            harness.Service.BigQuery, CancellationToken.None,
            value => { lock (progress) progress.Add(JsonSerializer.Serialize(value, Wire)); });
        var status = built.Status;
        check(status is { State: "ready", Provider: "bigquery", Databases: 5, Indexed: 5, Phase: null, Projects: 3 } && status.NamesOnly is null && status.Skipped.Count == 0,
            $"the default build lists billing (3), starred (1) and discovered (1) datasets across 3 projects with full details: {status.Databases}/{status.Indexed} projects={status.Projects} {string.Join(",", status.Skipped.Select(skip => skip.Code))}");
        var progressValid = progress.All(item =>
        {
            using var doc = JsonDocument.Parse(item);
            return doc.RootElement.GetProperty("done").GetInt32() <= doc.RootElement.GetProperty("total").GetInt32();
        });
        check(progress.Any(item => item.Contains("\"phase\":\"projects\"", StringComparison.Ordinal))
            && progress.Any(item => item.Contains("\"phase\":\"names\"", StringComparison.Ordinal))
            && progress.Any(item => item.Contains("\"phase\":\"details\"", StringComparison.Ordinal))
            && progressValid,
            "progress events name projects, names and details phases and keep done <= total: " + string.Join(" ", progress.Take(4)));
        check(harness.Gets(Beta + "/datasets/census/tables/population") == 1 && harness.Gets(PublicData + "/datasets/samples/tables/shakespeare") == 1
            && harness.Gets(Sales + "/tables/orders") == 1 && harness.Gets(Sales + "/tables/events_2026010[12]") == 0
            && harness.Gets(Sales + "/tables/events_20260103") == 1 && harness.Gets(Sales + "/models/.+") == 0,
            "pass 2 reads billing, starred and discovered tables once (a shard group's newest shard only, no model)");
        var detailReads = harness.Fake.Seen.Where(request => request.Method == "GET" && System.Text.RegularExpressions.Regex.IsMatch(request.Url, "/tables/[^/]+$")).ToList();
        check(detailReads.Count > 0 && detailReads.All(request => System.Web.HttpUtility.ParseQueryString(request.Uri.Query) is var query && query["selectedFields"] is null
                && query["fields"] == Varia.Backend.BigQuery.BigQueryService.IndexTableFields && query["fields"]!.Split(',').Contains("expirationTime")),
            "pass 2 trims tables.get with a partial response (fields) that keeps the expiration, never selectedFields, which would keep only columns of those names");
        // Hidden datasets (a name starting with _, such as a session's or a script's) stay out only because datasets.list is never asked for all.
        var datasetLists = harness.Fake.Seen.Where(request => request.Method == "GET" && System.Text.RegularExpressions.Regex.IsMatch(request.Url, "/projects/[^/]+/datasets$")).ToList();
        check(datasetLists.Count > 0 && datasetLists.All(request => System.Web.HttpUtility.ParseQueryString(request.Uri.Query)["all"] is null),
            "the index's datasets.list never sets all, so hidden datasets stay out: " + string.Join(" ", datasetLists.Select(request => request.Uri.Query)));
        var routineReads = harness.Fake.Seen.Where(request => request.Method == "GET" && System.Text.RegularExpressions.Regex.IsMatch(request.Url, "/routines/[^/]+$")).ToList();
        check(BigQueryService.IndexTableFields.Split(',').Contains("tableConstraints") && BigQueryService.IndexTableFields.Split(',').Contains("schema")
            && routineReads.Count > 0 && routineReads.All(request => System.Web.HttpUtility.ParseQueryString(request.Uri.Query)["fields"] == BigQueryService.IndexRoutineFields)
            && new[] { "arguments", "returnType", "returnTableType", "definitionBody" }.All(BigQueryService.IndexRoutineFields.Split(',').Contains),
            "existing table and routine gets request complete schema, keys, arguments and return shapes");
        var orders = await harness.Search("orders");
        var table = orders.Hits.FirstOrDefault(hit => hit.Label == "sales.orders");
        check(table is { Folder: "bqTables", Object: { Kind: "bqTable", Project: "varia-alpha", Dataset: "sales", Name: "orders", Database: null, Schema: null } }
            && orders.Hits.Any(hit => hit.Label == "sales.orders_copy" && hit.Subtype == "clone") && orders.Hits.Any(hit => hit.Label == "sales.orders_2024" && hit.Subtype == "snapshot")
            && orders.Hits.Any(hit => hit.Object.Kind == "bqModel" && hit.Folder == "bqModels"),
            "hits carry BigQuery refs (project › dataset › name), a clone found by tables.get and a snapshot by tables.list: " + Names(orders));
        var city = await harness.Search("city");
        check(city.Hits.FirstOrDefault(hit => hit.Object.Table == "orders") is { Label: "sales.orders.address.city", Type: "STRING", Folder: "bqColumns", ParentFolder: "bqTables", Object: { Kind: "bqColumn", Table: "orders", Dataset: "sales", Name: "address.city" } },
            "column search covers nested field paths, with the column's type and its table: " + Names(city));
        var items = await harness.Search("items.sku");
        check(items.Hits.Any(hit => hit.Object.Name == "items.sku") && (await harness.Search("items")).Hits.Any(hit => hit.Type == "ARRAY<STRUCT>"),
            "a dotted search finds a nested path, and a repeated STRUCT's type is ARRAY<STRUCT>");
        var events = await harness.Search("events");
        check(events.Hits.FirstOrDefault(hit => hit.Shards is not null) is { Label: "sales.events_20260103", Shards: { Count: 3, Prefix: "events_" } } && events.Hits.All(hit => hit.Object.Name != "events_20260101"),
            "a shard group is one hit carrying its range: " + Names(events));
        var view = await harness.Search("varia-alpha.sales.orders", more => more["in"] = "definitions");
        var body = await harness.Search("ROUND", more => more["in"] = "definitions");
        check(view.Hits.Any(hit => hit.Object.Name == "daily" && hit.Definition is { Line: 2 }) && body.Hits.SingleOrDefault() is { Object.Name: "to_cents", Object.Kind: "bqRoutine" },
            "definition search covers view text and routine bodies: " + Names(view) + " | " + Names(body));
        var qualified = await harness.Search("varia-alpha.sales.daily");
        var dataset = await harness.Search("sales", more => more["kinds"] = new JsonArray("bqDataset"));
        check(qualified.Hits.Any(hit => hit.Object.Name == "daily") && dataset.Hits.SingleOrDefault() is { Folder: "", Object: { Kind: "bqDataset", Project: "varia-alpha", Name: "sales" } },
            "name search covers the project and dataset in a dotted name, and datasets themselves: " + Names(dataset));
        static JsonArray Kinds(params string[] kinds) => new([.. kinds.Select(kind => (JsonNode)kind)]);
        var plain = await harness.Search("orders", more => more["kinds"] = Kinds("bqTable"));
        var snapshots = await harness.Search("orders", more => more["kinds"] = Kinds("bqTable:snapshot"));
        var procedures = await harness.Search("t", more => more["kinds"] = Kinds("bqRoutine:procedure"));
        var routines = await harness.Search("t", more => more["kinds"] = Kinds("bqRoutine"));
        check(Names(plain) == "sales.orders" && Names(snapshots) == "sales.orders_2024/snapshot" && Names(procedures) == "sales.refresh_totals/procedure" && Names(routines) == "sales.to_cents/scalar",
            $"a plain kind keeps objects without a split subtype and each variant only its own: {Names(plain)} | {Names(snapshots)} | {Names(procedures)} | {Names(routines)}");
        var census = await harness.Search("population");
        var shakespeare = await harness.Search("shakespeare");
        var shakespeareCol = await harness.Search("shakespeare.address.city");
        var populationCol = await harness.Search("population.address.city");
        var narrowed = await harness.Search("orders", more => { more["project"] = "varia-alpha"; more["dataset"] = "staging"; });
        var project = await harness.Search("population", more => more["project"] = "varia-alpha");
        check(census.Hits.SingleOrDefault() is { Object: { Project: "varia-beta", Dataset: "census" } } && populationCol.Hits.Count == 1
            && shakespeare.Hits.SingleOrDefault() is { Object: { Project: "bigquery-public-data", Dataset: "samples" } } && shakespeareCol.Hits.Count == 1
            && narrowed.Hits.Count == 0 && project.Hits.Count == 0,
            "starred and discovered projects are indexed with full details and columns, and searches narrow to a project or dataset");
        // allProjects: false skips projects.list and prunes previously discovered projects.
        var projectCallsBefore = harness.Gets(BigQueryFake.Projects);
        var billingAndStarred = await harness.Index(more => { more["allProjects"] = false; more["starredProjects"] = new JsonArray("varia-beta"); });
        check(harness.Gets(BigQueryFake.Projects) == projectCallsBefore
            && billingAndStarred.Status is { Databases: 4, Indexed: 4, Projects: 2 }
            && (await harness.Search("shakespeare")).Hits.Count == 0
            && (await harness.Search("population")).Hits.Count == 1,
            "allProjects: false skips projects.list and prunes previously discovered projects while keeping billing and starred");
        // Scoped refresh works on ANY valid project (including a session-only project not in billing/starred/discovered).
        const string SessionProj = @"https://bigquery\.googleapis\.com/bigquery/v2/projects/session-only-proj";
        harness.Fake
            .On("GET", SessionProj + "/datasets", new BigQueryFake.Reply(200, "{\"datasets\":[{\"datasetReference\":{\"projectId\":\"session-only-proj\",\"datasetId\":\"adhoc\"},\"location\":\"US\"}]}"))
            .On("GET", SessionProj + "/datasets/adhoc/(routines|models)", BigQueryFake.Fixture("index-empty"))
            .On("GET", SessionProj + "/datasets/adhoc/tables", new BigQueryFake.Reply(200, "{\"tables\":[{\"tableReference\":{\"projectId\":\"session-only-proj\",\"datasetId\":\"adhoc\",\"tableId\":\"scratch_tbl\"},\"type\":\"TABLE\",\"creationTime\":\"1700000000000\"}]}"))
            .On("GET", SessionProj + "/datasets/adhoc/tables/scratch_tbl", BigQueryFake.Fixture("table-orders"));
        var sessionScoped = await harness.Index(more => more["scope"] = new JsonObject { ["project"] = "session-only-proj" });
        check(sessionScoped.Status.Projects == 3 && (await harness.Search("scratch_tbl")).Hits.Count == 1 && (await harness.Search("scratch_tbl.address.city")).Hits.Count == 1,
            "a scoped refresh indexes any valid project (including session-revealed projects) with both pass 1 and pass 2 details");
        // Parameter validation for BigQuery and SQL Server refusal of BigQuery-only args.
        var (code, _, _) = await harness.Call("explorer.search", new JsonObject { ["connectionId"] = harness.ConnectionId, ["requestId"] = Guid.NewGuid().ToString(), ["text"] = "x", ["database"] = "sales" });
        var (badKind, _, _) = await harness.Call("explorer.search", new JsonObject { ["connectionId"] = harness.ConnectionId, ["requestId"] = Guid.NewGuid().ToString(), ["text"] = "x", ["kinds"] = Kinds("bqTable:view") });
        var (badScope, _, _) = await harness.Call("explorer.index", new JsonObject { ["connectionId"] = harness.ConnectionId, ["requestId"] = Guid.NewGuid().ToString(), ["scope"] = new JsonObject { ["project"] = "Bad Project" } });
        var (badStarredName, _, _) = await harness.Call("explorer.index", new JsonObject { ["connectionId"] = harness.ConnectionId, ["requestId"] = Guid.NewGuid().ToString(), ["starredProjects"] = new JsonArray("NOT A PROJECT") });
        var tooManyStarred = new JsonArray([.. Enumerable.Range(0, BigQueryIndexLimits.StarredProjects + 1).Select(index => (JsonNode)$"varia-star-{index:D4}")]);
        var (badStarredCount, _, _) = await harness.Call("explorer.index", new JsonObject { ["connectionId"] = harness.ConnectionId, ["requestId"] = Guid.NewGuid().ToString(), ["starredProjects"] = tooManyStarred });
        check(code == "INVALID_PARAMS" && badKind == "INVALID_PARAMS" && badScope == "INVALID_PARAMS" && badStarredName == "INVALID_PARAMS" && badStarredCount == "INVALID_PARAMS",
            $"BigQuery search and index validate database, kind variants, scope project and starredProjects bounds: {code} {badKind} {badScope} {badStarredName} {badStarredCount}");
        var sqlId = Guid.NewGuid().ToString();
        var sqlRefused = new[]
        {
            (await harness.Call("explorer.index", new JsonObject { ["connectionId"] = sqlId, ["requestId"] = Guid.NewGuid().ToString(), ["starredProjects"] = new JsonArray("varia-beta") })).Code,
            (await harness.Call("explorer.index", new JsonObject { ["connectionId"] = sqlId, ["requestId"] = Guid.NewGuid().ToString(), ["allProjects"] = false })).Code,
            (await harness.Call("explorer.index", new JsonObject { ["connectionId"] = sqlId, ["requestId"] = Guid.NewGuid().ToString(), ["maxProjects"] = 10 })).Code,
            (await harness.Call("explorer.index", new JsonObject { ["connectionId"] = sqlId, ["requestId"] = Guid.NewGuid().ToString(), ["scope"] = new JsonObject { ["project"] = "varia-alpha" } })).Code,
            (await harness.Call("explorer.index", new JsonObject { ["connectionId"] = sqlId, ["requestId"] = Guid.NewGuid().ToString(), ["missingOnly"] = true })).Code,
            (await harness.Call("explorer.index", new JsonObject { ["connectionId"] = sqlId, ["requestId"] = Guid.NewGuid().ToString(), ["skipShortLived"] = true })).Code
        };
        check(sqlRefused.All(value => value == "INVALID_PARAMS"), "SQL Server refuses starredProjects, allProjects, maxProjects, scope, missingOnly and skipShortLived: " + string.Join(",", sqlRefused));
        // A check (stale, docs/object-search.md, Freshness) is SQL Server's too: it passes validation and reaches the connection.
        var sqlCheck = (await harness.Call("explorer.index", new JsonObject { ["connectionId"] = sqlId, ["requestId"] = Guid.NewGuid().ToString(), ["stale"] = true, ["database"] = "Sales" })).Code;
        check(sqlCheck == "NOT_CONNECTED", "SQL Server takes stale, with a database to check: " + sqlCheck);
        var refreshed = await harness.Index(more => more["scope"] = new JsonObject { ["project"] = "varia-alpha", ["dataset"] = "sales" });
        var bare = await harness.Index(more => { more["stale"] = true; more["definitions"] = false; });
        check(refreshed.Status.NamesOnly is null && bare.Status.NamesOnly is null && bare.Status.Definitions,
            "a refresh leaves what the index as a whole holds as the last full build said: names-only, definitions");
        var used = harness.Service.Search.MemoryUsed;
        var (disconnected, _, _) = await harness.Call("connections.disconnect", new JsonObject { ["connectionId"] = harness.ConnectionId });
        check(disconnected == "ok" && harness.Service.Search.IndexOf(harness.ConnectionId) is null, $"a disconnect drops the BigQuery index at once ({disconnected})");
        // A hold's commit notice leases the read on the thread pool, saving on or off: one still running keeps that read charged until it ends.
        var atOnce = harness.Service.Search.MemoryUsed;
        await harness.Service.Search.Store.Idle();
        var left = harness.Service.Search.MemoryUsed;
        check(used > 0 && left == 0, $"a disconnect gives back the BigQuery index's memory once no notice leases it ({used} bytes before, {atOnce} at once, {left} left)");
        check(harness.Fake.Unmatched.IsEmpty && !harness.Fake.Seen.Any(request => request.Url.EndsWith("/jobs", StringComparison.Ordinal) && request.Method == "POST" && !request.Body.Contains("dryRun", StringComparison.Ordinal)),
            "the index runs no job and every request it made had a route: " + string.Join(", ", harness.Fake.Unmatched.Select(request => request.Url)));
    }

    static async Task RefreshAsync(Action<bool, string> check, JsonObject key)
    {
        using var harness = new Harness();
        await harness.ConnectAsync(key);
        await harness.Index(more => more["starredProjects"] = new JsonArray("varia-beta"));
        var first = harness.Gets(Sales + "/tables/.+") + harness.Gets(Sales + "/routines/.+");
        await harness.Index(more => more["starredProjects"] = new JsonArray("varia-beta"));
        var again = harness.Gets(Sales + "/tables/.+") + harness.Gets(Sales + "/routines/.+");
        check(first > 0 && again == first && (await harness.Search("city")).Hits.Count > 0,
            $"a rebuild re-lists but re-reads no object whose creation time and last change are the same, and keeps their columns ({first} then {again})");
        // orders recreated (a new creation time): only it is read again.
        var recreated = BigQueryFake.FixtureText("index-tables").Replace("\"tableId\":\"orders\"},\"type\":\"TABLE\",\"creationTime\":\"1700000000000\"", "\"tableId\":\"orders\"},\"type\":\"TABLE\",\"creationTime\":\"1800000000000\"", StringComparison.Ordinal);
        harness.Fake.On("GET", Sales + "/tables", new BigQueryFake.Reply(200, recreated));
        var before = harness.Gets(Sales + "/tables/orders");
        var others = harness.Gets(Sales + "/tables/daily");
        await harness.Index(more => more["starredProjects"] = new JsonArray("varia-beta"));
        check(harness.Gets(Sales + "/tables/orders") == before + 1 && harness.Gets(Sales + "/tables/daily") == others, "a recreated table alone is read again");
        // Object Explorer's Refresh on the dataset re-reads every object in it; another dataset is not listed.
        var daily = harness.Gets(Sales + "/tables/daily");
        var staging = harness.Gets(Alpha + "/datasets/staging/tables");
        var scoped = await harness.Index(more => more["scope"] = new JsonObject { ["project"] = "varia-alpha", ["dataset"] = "sales" });
        check(harness.Gets(Sales + "/tables/daily") == daily + 1 && harness.Gets(Alpha + "/datasets/staging/tables") == staging && scoped.Status.Databases == 5,
            "a dataset refresh re-reads its objects whole, leaves other datasets alone, and the status still counts every dataset: " + scoped.Status.Databases);
        // DDL marks sales and a discovered project's dataset stale: a stale-only build reads both and spends the marks.
        harness.Service.Search.MarkStale(harness.ConnectionId, "varia-alpha", "sales");
        harness.Service.Search.MarkStale(harness.ConnectionId, "bigquery-public-data", "samples");
        var marked = harness.Service.Search.StaleOf(harness.ConnectionId).Count;
        daily = harness.Gets(Sales + "/tables/daily");
        var shakespeareReads = harness.Gets(PublicData + "/datasets/samples/tables/shakespeare");
        var datasets = harness.Gets(Alpha + "/datasets");
        await harness.Index(more => more["stale"] = true);
        check(marked == 2 && harness.Gets(Sales + "/tables/daily") == daily + 1 && harness.Gets(PublicData + "/datasets/samples/tables/shakespeare") == shakespeareReads + 1
            && harness.Gets(Alpha + "/datasets") == datasets && harness.Service.Search.StaleOf(harness.ConnectionId).Count == 0,
            "a stale-only build re-reads marked billing and discovered datasets, lists nothing else, and spends the marks");
        // D13: DDL whose datasets cannot be known marks the project whole: a stale-only build lists the project again, spreads
        // into Relist (not Stale), re-lists each dataset without re-reading unchanged objects' details, and spends every mark.
        harness.Service.Search.MarkProjectStale(harness.ConnectionId, "varia-alpha");
        var projectMark = harness.Service.Search.StaleMarkOf(harness.ConnectionId);
        daily = harness.Gets(Sales + "/tables/daily");
        datasets = harness.Gets(Alpha + "/datasets");
        var wholeRead = await harness.Index(more => more["stale"] = true);
        // The project's dataset listing is two pages; unchanged daily table is NOT re-fetched via tables.get under D13.
        check(projectMark > 0 && harness.Gets(Alpha + "/datasets") == datasets + 2 && harness.Gets(Sales + "/tables/daily") == daily && wholeRead.Status.StaleMark is null
            && harness.Service.Search.StaleProjectsOf(harness.ConnectionId).Count == 0 && harness.Service.Search.RelistOf(harness.ConnectionId).Count == 0 && harness.Service.Search.StaleOf(harness.ConnectionId).Count == 0,
            $"a project marked whole is listed again and unchanged datasets skip detail re-reads via Relist, spending every mark (mark {projectMark}, status {wholeRead.Status.StaleMark}, datasets {harness.Gets(Alpha + "/datasets") - datasets}, daily {harness.Gets(Sales + "/tables/daily") - daily}, projects {harness.Service.Search.StaleProjectsOf(harness.ConnectionId).Count}, relist {string.Join(",", harness.Service.Search.RelistOf(harness.ConnectionId))}, left {string.Join(",", harness.Service.Search.StaleOf(harness.ConnectionId))})");
        // A dataset whose listing fails keeps the project's mark in Relist (numbered the same), so the status keeps it and no new build is asked for it.
        harness.Service.Search.MarkProjectStale(harness.ConnectionId, "varia-alpha");
        var failingMark = harness.Service.Search.StaleMarkOf(harness.ConnectionId);
        harness.Fake.On("GET", Sales + "/tables", BigQueryFake.Fixture("error-access-denied", 403));
        var failedWhole = await harness.Index(more => more["stale"] = true);
        harness.Fake.On("GET", Sales + "/tables", new BigQueryFake.Reply(200, recreated));
        check(failedWhole.Status.StaleMark == failingMark && harness.Service.Search.RelistOf(harness.ConnectionId).SequenceEqual([("varia-alpha", "sales")]) && harness.Service.Search.StaleProjectsOf(harness.ConnectionId).Count == 0,
            "a dataset of a project marked whole whose listing fails keeps the project's mark number in Relist; the project's own mark is spent");
        await harness.Index(more => more["stale"] = true);
        // DDL that lands while a build reads the dataset keeps its mark: the build read the listing from before it.
        harness.Fake.On("GET", Sales + "/tables", _ =>
        {
            harness.Service.Search.MarkStale(harness.ConnectionId, "varia-alpha", "sales");
            return new BigQueryFake.Reply(200, recreated);
        });
        await harness.Index(more => more["starredProjects"] = new JsonArray("varia-beta"));
        check(harness.Service.Search.StaleOf(harness.ConnectionId).Contains(("varia-alpha", "sales")), "a dataset marked stale while a build read it stays marked for the next stale-only build");
        // DDL that lands after a build began but before it reached the dataset: the build reads the dataset whole and spends the mark.
        harness.Fake.On("GET", Sales + "/tables", new BigQueryFake.Reply(200, recreated));
        await harness.Index(more => more["stale"] = true);
        BigQueryFake.Reply Datasets(BigQueryFake.Request request) => BigQueryFake.Fixture(request.Uri.Query.Contains("pageToken=page-2", StringComparison.Ordinal) ? "datasets-page-2" : "datasets");
        harness.Fake.On("GET", Alpha + "/datasets", request =>
        {
            harness.Service.Search.MarkStale(harness.ConnectionId, "varia-alpha", "sales");
            return Datasets(request);
        });
        daily = harness.Gets(Sales + "/tables/daily");
        await harness.Index(more => more["starredProjects"] = new JsonArray("varia-beta"));
        check(harness.Gets(Sales + "/tables/daily") == daily + 1 && !harness.Service.Search.StaleOf(harness.ConnectionId).Contains(("varia-alpha", "sales")),
            "a dataset marked after a build began is read whole when the build reaches it, so the cleared mark loses no change");
        harness.Fake.On("GET", Alpha + "/datasets", Datasets);
        // A stale-only build replaces its target's old skip: failing again lists it once, succeeding lists it no more.
        harness.Service.Search.MarkStale(harness.ConnectionId, "varia-alpha", "sales");
        harness.Fake.On("GET", Sales + "/tables", BigQueryFake.Fixture("error-access-denied", 403));
        await harness.Index(more => more["stale"] = true);
        var failedTwice = await harness.Index(more => more["stale"] = true);
        harness.Fake.On("GET", Sales + "/tables", new BigQueryFake.Reply(200, recreated));
        var recovered = await harness.Index(more => more["stale"] = true);
        check(failedTwice.Status.Skipped.Count(skip => skip.Database == "sales") == 1 && !recovered.Status.Skipped.Any(skip => skip.Database == "sales"),
            "a stale-only build's skip of a dataset replaces the earlier one, and goes once the dataset is read: "
            + string.Join(" | ", failedTwice.Status.Skipped.Select(skip => skip.Database + " " + skip.Code)));
        // A dataset gone from the listing leaves the index.
        harness.Fake.On("GET", Alpha + "/datasets", new BigQueryFake.Reply(200, "{\"datasets\":[{\"datasetReference\":{\"projectId\":\"varia-alpha\",\"datasetId\":\"staging\"}}]}"));
        await harness.Index(more => more["starredProjects"] = new JsonArray("varia-beta"));
        check((await harness.Search("orders")).Hits.Count == 0 && (await harness.Search("population")).Hits.Count == 1,
            "a dataset its project no longer lists is dropped, the starred project's kept");
    }

    static async Task FailuresAsync(Action<bool, string> check, JsonObject key)
    {
        // A build without definitions, then one with them: unchanged views are read again for their text.
        using (var texts = new Harness())
        {
            await texts.ConnectAsync(key);
            await texts.Index(more => { more["definitions"] = false; more["allProjects"] = false; });
            var before = texts.Gets(Sales + "/tables/daily");
            await texts.Index(more => more["allProjects"] = false);
            var found = await texts.Search("GROUP BY day", more => more["in"] = "definitions");
            check(texts.Gets(Sales + "/tables/daily") == before + 1 && found.Hits.Any(hit => hit.Object.Name == "daily"),
                "turning definitions on reads unchanged views again, so their text is searchable");
        }
        using var harness = new Harness();
        harness.Fake.On("GET", Alpha + "/datasets/archive/tables", BigQueryFake.Fixture("error-access-denied", 403));
        harness.Fake.On("GET", Sales + "/tables/totals", BigQueryFake.Fixture("error-access-denied", 403));
        harness.Fake.On("GET", Beta + "/datasets", BigQueryFake.Fixture("error-access-denied", 403));
        await harness.ConnectAsync(key);
        var result = await harness.Index(more => { more["starredProjects"] = new JsonArray("varia-beta"); more["allProjects"] = false; });
        var skips = result.Status.Skipped;
        check(skips.Any(skip => skip is { Project: "varia-alpha", Database: "archive", Code: "PERMISSION_DENIED" })
            && skips.Any(skip => skip is { Project: "varia-beta", Database: "", Code: "PERMISSION_DENIED" })
            && skips.Any(skip => skip is { Project: "varia-alpha", Database: "sales", Code: "PERMISSION_DENIED", Details: true } && skip.Message.StartsWith("The details of 1 object", StringComparison.Ordinal))
            && skips.Where(skip => skip.Database != "sales").All(skip => skip.Details is null),
            "a refused dataset, a refused starred project listing and a refused object's details are skips naming their project: " + string.Join(" | ", skips.Select(skip => skip.Project + "/" + skip.Database + " " + skip.Code + " " + skip.Message)));
        check((await harness.Search("totals")).Hits.Any(hit => hit.Object.Name == "totals") && (await harness.Search("city")).Hits.Count > 0 && result.Status.State == "ready",
            "the rest is indexed: an object whose details failed keeps its name");
        check(!skips.Any(skip => skip.Message.Contains("orders", StringComparison.Ordinal) || skip.Message.Contains("totals", StringComparison.Ordinal)),
            "skip messages name no object");
    }

    /// <summary>Noise filtering on discovered vs starred projects, projects.list failure fallback, 500-project cap (Cut), and emulator id-only fallback.</summary>
    static async Task DiscoveryAndNoiseAsync(Action<bool, string> check, JsonObject key)
    {
        using var harness = new Harness();
        const string Base = @"https://bigquery\.googleapis\.com/bigquery/v2/projects/";
        // projects.list returns billing + discovered projects with various error modes (plus an id-only emulator-shaped entry).
        harness.Fake.On("GET", BigQueryFake.Projects, new BigQueryFake.Reply(200,
            "{\"projects\":["
            + "{\"projectReference\":{\"projectId\":\"varia-alpha\"}},"
            + "{\"projectReference\":{\"projectId\":\"disc-disabled\"}},"
            + "{\"projectReference\":{\"projectId\":\"disc-denied\"}},"
            + "{\"projectReference\":{\"projectId\":\"disc-missing\"}},"
            + "{\"projectReference\":{\"projectId\":\"disc-quota\"}},"
            + "{\"id\":\"disc-ok\"}"
            + "]}"));
        harness.Fake
            .On("GET", Base + "disc-disabled/datasets", new BigQueryFake.Reply(403, "{\"error\":{\"code\":403,\"message\":\"BigQuery API has not been used\",\"errors\":[{\"reason\":\"accessNotConfigured\"}]}}"))
            .On("GET", Base + "disc-denied/datasets", BigQueryFake.Fixture("error-access-denied", 403))
            .On("GET", Base + "disc-missing/datasets", new BigQueryFake.Reply(404, "{\"error\":{\"code\":404,\"message\":\"Not found\",\"errors\":[{\"reason\":\"notFound\"}]}}"))
            .On("GET", Base + "disc-quota/datasets", new BigQueryFake.Reply(403, "{\"error\":{\"code\":403,\"message\":\"Quota exceeded\",\"errors\":[{\"reason\":\"quotaExceeded\"}]}}"))
            .On("GET", Base + "disc-ok/datasets", new BigQueryFake.Reply(200, "{\"datasets\":[{\"datasetReference\":{\"projectId\":\"disc-ok\",\"datasetId\":\"analytics\"},\"location\":\"US\"}]}"))
            .On("GET", Base + "disc-ok/datasets/analytics/(routines|models)", BigQueryFake.Fixture("index-empty"))
            .On("GET", Base + "disc-ok/datasets/analytics/tables", new BigQueryFake.Reply(200, "{\"tables\":[{\"tableReference\":{\"projectId\":\"disc-ok\",\"datasetId\":\"analytics\",\"tableId\":\"metrics\"},\"type\":\"TABLE\",\"creationTime\":\"1700000000000\"}]}"))
            .On("GET", Base + "disc-ok/datasets/analytics/tables/metrics", BigQueryFake.Fixture("table-orders"))
            .On("GET", Base + "star-denied/datasets", BigQueryFake.Fixture("error-access-denied", 403))
            .On("GET", Base + "star-missing/datasets", new BigQueryFake.Reply(404, "{\"error\":{\"code\":404,\"message\":\"Not found\",\"errors\":[{\"reason\":\"notFound\"}]}}"));
        await harness.ConnectAsync(key);
        var built = await harness.Index(more => more["starredProjects"] = new JsonArray("star-denied", "star-missing"));
        var skips = built.Status.Skipped;
        check(!skips.Any(skip => skip.Project is "disc-disabled" or "disc-denied" or "disc-missing")
            && skips.Any(skip => skip is { Project: "disc-quota", Database: "", Code: "QUOTA" })
            && skips.Any(skip => skip is { Project: "star-denied", Database: "", Code: "PERMISSION_DENIED" })
            && skips.Any(skip => skip is { Project: "star-missing", Database: "", Code: "NOT_FOUND" })
            && (await harness.Search("metrics")).Hits.Any(hit => hit.Object is { Project: "disc-ok", Dataset: "analytics", Name: "metrics" })
            && (await harness.Search("metrics.address.city")).Hits.Count == 1,
            "noise filtering ignores API_DISABLED/PERMISSION_DENIED/NOT_FOUND on discovered projects, keeps QUOTA and starred errors, and indexes id-only discovered projects: "
            + string.Join(" | ", skips.Select(skip => skip.Project + ":" + skip.Code)));

        // Noise-filtered discovered projects (API_DISABLED/PERMISSION_DENIED/NOT_FOUND) are excluded from LookupBigQuery (autocomplete).
        var lookupAfterNoise = harness.Service.Search.LookupBigQuery(harness.ConnectionId, "varia-alpha");
        check(!lookupAfterNoise.Projects.Contains("disc-disabled", StringComparer.Ordinal)
            && !lookupAfterNoise.Projects.Contains("disc-denied", StringComparer.Ordinal)
            && !lookupAfterNoise.Projects.Contains("disc-missing", StringComparer.Ordinal)
            && lookupAfterNoise.Projects.Contains("disc-ok", StringComparer.Ordinal),
            "noise-filtered discovered projects do not pollute LookupBigQuery project suggestions");

        // Pruning discovered projects with allProjects: false also clears orphaned stale marks so StaleMark returns to null.
        harness.Service.Search.MarkStale(harness.ConnectionId, "disc-ok", "analytics");
        check(harness.Service.Search.StaleMarkOf(harness.ConnectionId) is > 0, "stale mark is recorded on a tracked discovered project");
        var pruned = await harness.Index(more => { more["allProjects"] = false; more["starredProjects"] = new JsonArray("varia-beta"); });
        check(pruned.Status.StaleMark is null && harness.Service.Search.StaleOf(harness.ConnectionId).Count == 0,
            "pruning discovered projects clears orphaned stale marks so StaleMark does not stay stuck non-null");
        // Restore discovered projects before testing failed discovery retention.
        await harness.Index(more => more["starredProjects"] = new JsonArray("varia-beta"));

        // A discovered project VPC Service Controls blocks (off the network) is no noise: a skip that names the perimeter, and
        // what an earlier build read of it stays searchable.
        harness.Fake.On("GET", Base + "disc-ok/datasets", BigQueryFake.Fixture("error-vpc-service-controls", 403));
        var fenced = await harness.Index(more => more["starredProjects"] = new JsonArray("varia-beta"));
        check(fenced.Status.Skipped.Any(skip => skip is { Project: "disc-ok", Database: "", Code: "PERMISSION_DENIED" } && skip.Message.StartsWith(BigQueryErrors.PerimeterOpening, StringComparison.Ordinal))
            && (await harness.Search("metrics")).Hits.Any(hit => hit.Object is { Project: "disc-ok", Name: "metrics" }),
            "a discovered project VPC Service Controls blocks is a skip naming the perimeter, and its earlier reads are kept: "
            + string.Join(" | ", fenced.Status.Skipped.Select(skip => skip.Project + ":" + skip.Code + " " + skip.Message)));
        harness.Fake.On("GET", Base + "disc-ok/datasets", new BigQueryFake.Reply(200, "{\"datasets\":[{\"datasetReference\":{\"projectId\":\"disc-ok\",\"datasetId\":\"analytics\"},\"location\":\"US\"}]}"));
        await harness.Index(more => more["starredProjects"] = new JsonArray("varia-beta"));

        // Invalid connectionId on bigquery.connectionProjects and bigquery.indexEstimate returns INVALID_PARAMS, never BACKEND_ERROR.
        var (badProjConn, _, _) = await harness.Call("bigquery.connectionProjects", new JsonObject());
        var (badEstConn, _, _) = await harness.Call("bigquery.indexEstimate", new JsonObject());
        check(badProjConn == "INVALID_PARAMS" && badEstConn == "INVALID_PARAMS",
            $"omitted connectionId on bigquery.connectionProjects and bigquery.indexEstimate returns INVALID_PARAMS: {badProjConn} {badEstConn}");

        // Discovery failure records one skip (Project: "") and keeps billing + starred + unpruned earlier reads.
        harness.Fake.On("GET", BigQueryFake.Projects, BigQueryFake.Fixture("error-access-denied", 403));
        var failedDiscovery = await harness.Index(more => more["starredProjects"] = new JsonArray("varia-beta"));
        check(failedDiscovery.Status.Skipped.Any(skip => skip is { Project: "", Database: "", Code: "PERMISSION_DENIED" })
            && (await harness.Search("orders")).Hits.Count > 0
            && (await harness.Search("population")).Hits.Count > 0
            && (await harness.Search("metrics")).Hits.Count > 0,
            "when projects.list fails, one discovery skip is recorded, billing + starred still build, and earlier discovered reads are not pruned");
        check(failedDiscovery.Status.Skipped.Where(skip => skip.Project == "").All(skip => !skip.Message.Contains("bigquery.projects.list", StringComparison.Ordinal)),
            "a refused projects.list names no permission, since none grants it: " + string.Join(" | ", failedDiscovery.Status.Skipped.Select(skip => skip.Message)));
        harness.Fake.On("GET", BigQueryFake.Projects, BigQueryFake.Fixture("error-vpc-service-controls", 403));
        var perimeterDiscovery = await harness.Index(more => more["starredProjects"] = new JsonArray("varia-beta"));
        check(perimeterDiscovery.Status.Skipped.Any(skip => skip is { Project: "", Database: "", Code: "PERMISSION_DENIED" } && skip.Message.StartsWith("VPC Service Controls blocked this request:", StringComparison.Ordinal)
                && skip.Message.Contains("identifier Vpc-Fixture_01", StringComparison.Ordinal)),
            "a projects.list VPC Service Controls refuses is a discovery skip that says so: " + string.Join(" | ", perimeterDiscovery.Status.Skipped.Select(skip => skip.Message)));

        // 500-project default cap (Cut): > 500 projects in one page, and 500 projects + nextPageToken.
        var fiveHundredOne = new JsonArray([.. Enumerable.Range(0, BigQueryIndexLimits.MaxProjects + 1).Select(index => (JsonNode)new JsonObject { ["id"] = $"cap-proj-{index:D4}" })]);
        harness.Fake.On("GET", BigQueryFake.Projects, new BigQueryFake.Reply(200, new JsonObject { ["projects"] = fiveHundredOne }.ToJsonString()));
        var overCap = await ((IBigQueryIndexSource)harness.Service.BigQuery).AccessibleProjectsAsync(harness.ConnectionId, BigQueryIndexLimits.MaxProjects, CancellationToken.None);
        var fiveHundred = new JsonArray([.. Enumerable.Range(0, BigQueryIndexLimits.MaxProjects).Select(index => (JsonNode)new JsonObject { ["projectReference"] = new JsonObject { ["projectId"] = $"cap-proj-{index:D4}" } })]);
        var fiveHundredJson = new JsonObject { ["projects"] = fiveHundred, ["nextPageToken"] = "p2" }.ToJsonString();
        var page2Called = false;
        harness.Fake.On("GET", BigQueryFake.Projects, request =>
        {
            if (request.Uri.Query.Contains("pageToken=p2", StringComparison.Ordinal)) { page2Called = true; return new(200, "{\"projects\":[]}"); }
            return new(200, fiveHundredJson);
        });
        var pageCap = await ((IBigQueryIndexSource)harness.Service.BigQuery).AccessibleProjectsAsync(harness.ConnectionId, BigQueryIndexLimits.MaxProjects, CancellationToken.None);
        var customCap = await ((IBigQueryIndexSource)harness.Service.BigQuery).AccessibleProjectsAsync(harness.ConnectionId, 3, CancellationToken.None);
        check(overCap is { Projects.Count: BigQueryIndexLimits.MaxProjects, Cut: true }
            && pageCap is { Projects.Count: BigQueryIndexLimits.MaxProjects, Cut: true } && !page2Called
            && customCap is { Projects.Count: 3, Cut: true }
            && overCap.Projects.SequenceEqual(overCap.Projects.Order(StringComparer.Ordinal)),
            $"AccessibleProjectsAsync caps at the requested limit (default {BigQueryIndexLimits.MaxProjects} or custom 3), sorts ordinally, and sets Cut on both in-page overflow and nextPageToken");

        // Full build with Cut == true records a TOO_LARGE truncation skip mentioning the active cap and does not prune earlier reads.
        harness.Fake.On("GET", Base + @"cap-proj-\d+/datasets", new BigQueryFake.Reply(200, "{\"datasets\":[]}"));
        var cutBuild = await harness.Index();
        var customCutBuild = await harness.Index(more => more["maxProjects"] = 3);
        check(cutBuild.Status.Skipped.Any(skip => skip is { Project: "", Database: "", Code: "TOO_LARGE" } && skip.Message.Contains("500", StringComparison.Ordinal))
            && customCutBuild.Status.Skipped.Any(skip => skip is { Project: "", Database: "", Code: "TOO_LARGE" } && skip.Message.Contains("3", StringComparison.Ordinal))
            && (await harness.Search("metrics")).Hits.Count > 0,
            "a cut project discovery records a TOO_LARGE skip noting the active project cap (500 or custom 3) and does not prune earlier reads");

        // Out-of-range maxProjects is refused with INVALID_PARAMS.
        var (badLow, _, _) = await harness.Call("explorer.index", new JsonObject { ["connectionId"] = harness.ConnectionId, ["requestId"] = Guid.NewGuid().ToString(), ["maxProjects"] = 0 });
        var (badHigh, _, _) = await harness.Call("explorer.index", new JsonObject { ["connectionId"] = harness.ConnectionId, ["requestId"] = Guid.NewGuid().ToString(), ["maxProjects"] = BigQueryIndexLimits.MaxProjectsCap + 1 });
        check(badLow == "INVALID_PARAMS" && badHigh == "INVALID_PARAMS", $"maxProjects below 1 or above MaxProjectsCap is refused with INVALID_PARAMS: {badLow} {badHigh}");
    }

    /// <summary>Three-wave execution order (billing full -> starred+discovered names -> starred details -> discovered details) and Wave 2/3 budget early-stop.</summary>
    static async Task WavesAndBudgetAsync(Action<bool, string> check, JsonObject key)
    {
        // 1. Verify strict 3-wave prioritization ordering.
        using (var order = new Harness())
        {
            await order.ConnectAsync(key);
            await order.Index(more => more["starredProjects"] = new JsonArray("varia-beta"));
            var urls = order.Fake.Seen.Where(request => request.Method == "GET").Select(request => request.Url).ToList();
            var lastWave1Detail = urls.FindLastIndex(url => url.Contains("/projects/varia-alpha/datasets/sales/tables/", StringComparison.Ordinal) || url.Contains("/projects/varia-alpha/datasets/sales/routines/", StringComparison.Ordinal));
            var projectsListAt = urls.FindIndex(url => url.EndsWith("/bigquery/v2/projects", StringComparison.Ordinal));
            var wave2StarredList = urls.FindIndex(url => url.EndsWith("/projects/varia-beta/datasets/census/tables", StringComparison.Ordinal));
            var wave2DiscoveredList = urls.FindIndex(url => url.EndsWith("/projects/bigquery-public-data/datasets/samples/tables", StringComparison.Ordinal));
            var wave3StarredDetail = urls.FindIndex(url => url.EndsWith("/projects/varia-beta/datasets/census/tables/population", StringComparison.Ordinal));
            var wave3DiscoveredDetail = urls.FindIndex(url => url.EndsWith("/projects/bigquery-public-data/datasets/samples/tables/shakespeare", StringComparison.Ordinal));
            check(lastWave1Detail >= 0 && lastWave1Detail < projectsListAt
                && projectsListAt < wave2StarredList && wave2StarredList < wave2DiscoveredList
                && wave2DiscoveredList < wave3StarredDetail && wave3StarredDetail < wave3DiscoveredDetail,
                $"three-wave ordering completes billing details ({lastWave1Detail}) before projects.list ({projectsListAt}), starred names ({wave2StarredList}) before discovered names ({wave2DiscoveredList}), and starred details ({wave3StarredDetail}) before discovered details ({wave3DiscoveredDetail})");
        }

        // 2. Wave 2 budget early-stop: discovered project hits TOO_LARGE -> stops further Wave 2 calls, records one summary skip, keeps Wave 1 intact.
        {
            // More projects than the build lists at once (and than its consumers and channel hold), so an early stop has calls left to save.
            var discoveredCount = BigQueryIndexLimits.Projects + BigQueryIndexLimits.Datasets * 6;
            var source = new FakeBudgetSource(discoveredProjects: [.. Enumerable.Range(0, discoveredCount).Select(at => "disc-" + at.ToString("D3", System.Globalization.CultureInfo.InvariantCulture))], tablesPerDiscovered: 80, columnsPerTable: 0);
            using var search = new ObjectSearchService(new UnusedHost(), new ObjectIndexLimits { MemoryBytes = 6_000, NamesReserveBytes = 0 });
            var id = Guid.NewGuid().ToString();
            var result = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var billingHeld = search.HeldOf(id).Any(read => read.Database == "varia-alpha" && read.Dataset == "sales");
            check(billingHeld
                && result.Status.Skipped.Count(skip => skip is { Project: "", Database: "", Code: "TOO_LARGE" }) == 1
                && source.DiscoveredObjectCalls < discoveredCount,
                $"wave 2 budget early-stop halts further discovered listing calls ({source.DiscoveredObjectCalls}/{discoveredCount}), records one summary TOO_LARGE skip, and keeps Wave 1 intact");
        }

        // 3. Wave 3 budget early-stop (via Hold returning CHILDREN_LEFT_OUT on a wide discovered table, and via the discovered projects' floor).
        {
            // The first discovered detail read goes at once; the rest wait for the early stop to cancel them (the build reads many
            // datasets at once, so without the wait they would all be in flight before the first one's dataset is held).
            var first = 0;
            var source = new FakeBudgetSource(discoveredProjects: ["disc-01", "disc-02", "disc-03", "disc-04", "disc-05", "disc-06", "disc-07", "disc-08"], tablesPerDiscovered: 1, columnsPerTable: 300)
            {
                OnTableAsync = async (_, token) =>
                {
                    if (Interlocked.Exchange(ref first, 1) != 0) await Task.Delay(TimeSpan.FromSeconds(30), token);
                }
            };
            // Large enough for Wave 1 (billing) + Wave 2 (all 8 discovered project names), too small for wide discovered columns in Wave 3.
            using var search = new ObjectSearchService(new UnusedHost(), new ObjectIndexLimits { MemoryBytes = 25_000, NamesReserveBytes = 0 });
            var id = Guid.NewGuid().ToString();
            var result = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var billingHeld = search.HeldOf(id).SingleOrDefault(read => read.Database == "varia-alpha" && read.Dataset == "sales");
            var discoveredHeld = search.HeldOf(id).Where(read => read.Database.StartsWith("disc-", StringComparison.Ordinal)).ToList();
            check(billingHeld is { ChildrenLeftOut: false }
                && discoveredHeld.Count == 8
                && result.Status.NamesOnly is { Count: > 0 } namesOnly && namesOnly.All(project => project.StartsWith("disc-", StringComparison.Ordinal))
                && source.DiscoveredDetailCalls < 8,
                $"wave 3 budget early-stop (CHILDREN_LEFT_OUT) stops further discovered detail reads ({source.DiscoveredDetailCalls}/8), records NamesOnly ({result.Status.NamesOnly?.Count ?? 0}), and keeps Wave 1 details + all Wave 2 names");
        }
        {
            var source = new FakeBudgetSource(discoveredProjects: ["disc-01", "disc-02", "disc-03"], tablesPerDiscovered: 1, columnsPerTable: 5);
            // Discovered projects' details floor (twice the names' reserve) is already passed after Wave 1 + Wave 2, while the names
            // floor (one and a half times) is not -> Wave 3 issues 0 discovered detail calls!
            using var search = new ObjectSearchService(new UnusedHost(), new ObjectIndexLimits { MemoryBytes = 200_000, NamesReserveBytes = 99_900 });
            var id = Guid.NewGuid().ToString();
            var result = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            check(source.DiscoveredDetailCalls == 0
                && result.Status.NamesOnly is ["disc-01", "disc-02", "disc-03"]
                && search.HeldOf(id).Count(read => read.Database.StartsWith("disc-", StringComparison.Ordinal)) == 3,
                $"wave 3 discovered floor stops before issuing discovered detail calls ({source.DiscoveredDetailCalls}) and marks all 3 discovered projects NamesOnly while keeping Wave 2 names");

            // 4. Cancelled rebuild preserves prior NamesOnly instead of eagerly wiping it at build start.
            using var cancel = new CancellationTokenSource();
            cancel.Cancel();
            var cancelled = false;
            try { await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, cancel.Token); }
            catch (RequestException error) when (error.Code == "CANCELLED") { cancelled = true; }
            var afterCancel = search.LookupBigQuery(id, "varia-alpha");
            check(cancelled && afterCancel.NamesOnly("disc-01") && afterCancel.NamesOnly("disc-02") && afterCancel.NamesOnly("disc-03"),
                "cancelled full rebuild preserves prior NamesOnly list");
            // explorer.indexStatus tells a window what the stopped build kept: still ready, marked stopped.
            var stoppedStatus = search.IndexStatus(new ObjectIndexStatusArgs(id), bigQuery: true).Status;
            var unknown = search.IndexStatus(new ObjectIndexStatusArgs(Guid.NewGuid().ToString()), bigQuery: true).Status;
            check(stoppedStatus is { State: "ready", Stopped: true, Objects: > 0, Provider: Providers.BigQuery } && unknown is { State: "none", Stopped: null, Provider: Providers.BigQuery },
                $"explorer.indexStatus reports a stopped full build's index as ready and stopped ({stoppedStatus.State}, {stoppedStatus.Stopped}, {stoppedStatus.Objects} objects), and an unindexed connection as none");

            // 5. Whole-project scoped refresh that hits a detail failure keeps the project in NamesOnly; a clean scoped refresh clears only that project.
            source.FailTableForProject = "disc-01";
            var failedScope = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Scope: new("disc-01")), source, CancellationToken.None);
            check(failedScope.Status.NamesOnly is ["disc-01", "disc-02", "disc-03"],
                "whole-project scoped refresh with detail failure keeps the project in NamesOnly");

            source.FailTableForProject = null;
            var cleanScope = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Scope: new("disc-01")), source, CancellationToken.None);
            check(cleanScope.Status.NamesOnly is ["disc-02", "disc-03"],
                "clean whole-project scoped refresh clears only that project from NamesOnly");
            var rebuilt = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            check(cleanScope.Status.Stopped == true && rebuilt.Status.Stopped is null,
                "a scoped refresh leaves a stopped build's mark; only a finished full build clears it");
        }

        // 6. Wave 2 budget early-stop racing with a sibling non-OCE API error still completes cleanly (does not crash with TIMEOUT).
        {
            var source = new FakeBudgetSource(discoveredProjects: ["disc-a", "disc-b", "disc-c", "disc-d"], tablesPerDiscovered: 80, columnsPerTable: 0)
            {
                ThrowOnCancelObjectsProject = "disc-b"
            };
            using var search = new ObjectSearchService(new UnusedHost(), new ObjectIndexLimits { MemoryBytes = 6_000, NamesReserveBytes = 0 });
            var id = Guid.NewGuid().ToString();
            var result = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            check(search.HeldOf(id).Any(read => read.Database == "varia-alpha" && read.Dataset == "sales")
                && result.Status.Skipped.Count(skip => skip is { Project: "", Database: "", Code: "TOO_LARGE" }) == 1,
                "wave 2 early-stop survives a sibling non-OCE API error racing with cancellation");
        }

        // 7. Dataset-scoped refresh of a dropped stale dataset on a session-only project clears its stale mark (no leaked StaleMark).
        {
            var source = new FakeBudgetSource(discoveredProjects: [], tablesPerDiscovered: 1, columnsPerTable: 1)
            {
                CustomDatasets = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal) { ["session-only-proj"] = ["adhoc"] }
            };
            using var search = new ObjectSearchService(new UnusedHost());
            var id = Guid.NewGuid().ToString();
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), AllProjects: false), source, CancellationToken.None);
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Scope: new("session-only-proj")), source, CancellationToken.None);
            search.MarkStale(id, "session-only-proj", "adhoc");
            search.MarkStale(id, "session-only-proj", "sibling");
            var hadMark = search.StaleMarkOf(id) is not null && search.StaleOf(id).Contains(("session-only-proj", "adhoc"));
            source.CustomDatasets["session-only-proj"] = [];
            var refreshed = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Scope: new("session-only-proj", "adhoc")), source, CancellationToken.None);
            check(hadMark
                && !search.HeldOf(id).Any(read => read.Database == "session-only-proj")
                && search.StaleOf(id).Count == 0
                && search.StaleMarkOf(id) is null
                && refreshed.Status.StaleMark is null,
                "dataset-scoped refresh dropping the last dataset of a session-only project clears its stale mark and orphaned sibling marks");
        }

        // 8. Full rebuild with priorNamesOnly retains failed projects, clears clean ones, and drops newly noise-filtered projects + stale marks.
        {
            var source = new FakeBudgetSource(discoveredProjects: ["disc-01", "disc-02", "disc-03"], tablesPerDiscovered: 1, columnsPerTable: 300);
            using var search = new ObjectSearchService(new UnusedHost(), new ObjectIndexLimits { MemoryBytes = 25_000, NamesReserveBytes = 0 });
            var id = Guid.NewGuid().ToString();
            var build1 = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var hadNamesOnly = build1.Status.NamesOnly is { Count: > 0 } && build1.Status.NamesOnly.Contains("disc-02", StringComparer.Ordinal);

            // Shrink tables (with updated creation time so pass 1's room-gated unchanged check sees the schema change) so full details fit; fail DatasetsAsync on disc-02 so it stays NamesOnly while others clear.
            source.ColumnsPerTable = 2;
            source.CreatedOf = _ => 1_750_000_000_000L;
            source.FailDatasetsForProject = ("disc-02", "TIMEOUT");
            var build2 = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var retainedFailed = build2.Status.NamesOnly is ["disc-02"];

            // Clean full rebuild clears NamesOnly completely.
            source.FailDatasetsForProject = null;
            var build3 = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var clearedAll = build3.Status.NamesOnly is null;

            // Previously indexed discovered project transitioning to noise-filtered (API_DISABLED) drops its datasets, stale marks, and lookup presence.
            search.MarkStale(id, "disc-01", "ds");
            search.MarkProjectStale(id, "disc-01");
            source.FailDatasetsForProject = ("disc-01", "API_DISABLED");
            var build4 = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var lookup4 = search.LookupBigQuery(id, "varia-alpha");
            check(hadNamesOnly && retainedFailed && clearedAll
                && !search.HeldOf(id).Any(read => read.Database == "disc-01")
                && !search.StaleOf(id).Any(item => item.Project == "disc-01")
                && !search.StaleProjectsOf(id).Contains("disc-01")
                && !lookup4.Projects.Contains("disc-01")
                && !build4.Status.Skipped.Any(skip => skip.Project == "disc-01"),
                "full rebuild retains priorNamesOnly on failed re-reads, clears on clean rebuild, and drops datasets/stale marks when a discovered project becomes API_DISABLED");
        }

        // 9. Superseded concurrent build answers CANCELLED without corrupting the superseding build or leaking index memory.
        {
            var enteredBuild1 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var releaseBuild1 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var callCount = 0;
            var source = new FakeBudgetSource(discoveredProjects: ["disc-01"], tablesPerDiscovered: 2, columnsPerTable: 3)
            {
                OnObjectsAsync = async (project, _) =>
                {
                    if (project == "varia-alpha" && Interlocked.Increment(ref callCount) == 1)
                    {
                        enteredBuild1.TrySetResult();
                        await releaseBuild1.Task;
                    }
                }
            };
            using var search = new ObjectSearchService(new UnusedHost());
            var id = Guid.NewGuid().ToString();
            var build1Task = search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            await enteredBuild1.Task;
            var build2 = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            releaseBuild1.TrySetResult();
            var build1Cancelled = false;
            try { await build1Task; }
            catch (RequestException error) when (error.Code == "CANCELLED") { build1Cancelled = true; }
            var heldAfter = search.HeldOf(id).Count;
            search.Forget(id);
            check(build1Cancelled && build2.Status.State == "ready" && heldAfter == 2 && search.MemoryUsed == 0,
                $"superseded concurrent build answers CANCELLED ({build1Cancelled}), leaves superseding build intact ({heldAfter} datasets), and leaks 0 bytes on Forget ({search.MemoryUsed})");
        }

        // 10. Connection-level BigQuery skips (maxProjects truncation / discovery failure) survive even after >256 dataset skips in Wave 1.
        {
            var manyDatasets = Enumerable.Range(0, 265).Select(index => "ds_" + index).ToList();
            var source = new FakeBudgetSource(discoveredProjects: ["disc-01", "disc-02"], tablesPerDiscovered: 1, columnsPerTable: 1)
            {
                CustomDatasets = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal) { ["varia-alpha"] = manyDatasets },
                FailObjectsForProject = ("varia-alpha", "PERMISSION_DENIED")
            };
            using var search = new ObjectSearchService(new UnusedHost());
            var id = Guid.NewGuid().ToString();
            var result = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), MaxProjects: 1), source, CancellationToken.None);
            check(result.Status.Skipped.Any(skip => skip is { Project: "", Database: "", Code: "TOO_LARGE" }),
                "connection-level maxProjects truncation skip is preserved via SkipList.Server even after >256 Wave 1 dataset skips");
        }

        // 11. Mid-project Wave 2 memory early-stop reports ProjectState.Partial and Dataset.Skipped in BigQueryLookup.
        {
            using var search = new ObjectSearchService(new UnusedHost(), new ObjectIndexLimits { MemoryBytes = 6_000, NamesReserveBytes = 0 });
            var id = Guid.NewGuid().ToString();
            var source = new FakeBudgetSource(discoveredProjects: ["disc-mid"], tablesPerDiscovered: 40, columnsPerTable: 0)
            {
                CustomDatasets = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal) { ["disc-mid"] = ["ds1", "ds2", "ds3", "ds4", "ds5", "ds6"] },
                TablesPerDataset = new Dictionary<(string, string), int> { [("disc-mid", "ds1")] = 1, [("disc-mid", "ds2")] = 200, [("disc-mid", "ds3")] = 200, [("disc-mid", "ds4")] = 200, [("disc-mid", "ds5")] = 200, [("disc-mid", "ds6")] = 200 },
                // The large datasets finish listing only once ds1 is held: listings run at once, and one that took the budget
                // first would stop the build before ds1, leaving the project with nothing held (no Partial to check).
                OnDatasetObjectsAsync = async (project, dataset, token) =>
                {
                    if (project != "disc-mid" || dataset == "ds1") return;
                    var deadline = DateTime.UtcNow.AddSeconds(30);
                    while (!search.LookupBigQuery(id, "varia-alpha").Datasets("disc-mid").Contains("ds1") && DateTime.UtcNow < deadline)
                        await Task.Delay(5, token);
                }
            };
            var result = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var lookup = search.LookupBigQuery(id, "varia-alpha");
            var missing = new[] { "ds2", "ds3", "ds4", "ds5", "ds6" }.FirstOrDefault(ds => !lookup.Datasets("disc-mid").Contains(ds));
            var missingInfo = missing is not null ? lookup.Dataset("disc-mid", missing) : null;
            check(lookup.Datasets("disc-mid").Contains("ds1")
                && lookup.ProjectState("disc-mid") == LookupState.Partial
                && missingInfo is { State: LookupState.Skipped, Skip.Code: "TOO_LARGE" }
                && result.Status.Skipped.Any(skip => skip is { Project: "", Database: "", Code: "TOO_LARGE" }),
                $"mid-project Wave 2 memory early-stop reports Partial project state ({lookup.ProjectState("disc-mid")}) and Skipped for unheld dataset {missing} ({missingInfo?.State})");

            // Promoting disc-mid to starred and cleanly refreshing it clears Partial even if AccessibleProjectsAsync fails.
            source.OnDatasetObjectsAsync = null;
            source.CustomDatasets["disc-mid"] = ["ds1", "ds2"];
            source.TablesPerDataset = new Dictionary<(string, string), int> { [("disc-mid", "ds1")] = 1, [("disc-mid", "ds2")] = 1 };
            source.FailDiscovery = true;
            // First verify PartialProjects surviving a discovery-failed build (without memory-limit skip) still reports Dataset.Skipped (TOO_LARGE), not Absent.
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var survivedLookup = search.LookupBigQuery(id, "varia-alpha");
            var survivedMissing = survivedLookup.Dataset("disc-mid", "ds2");
            check(survivedLookup.ProjectState("disc-mid") == LookupState.Partial
                && survivedMissing is { State: LookupState.Skipped, Skip.Code: "TOO_LARGE" }
                && survivedMissing.Skip!.Message.Contains("memory limit", StringComparison.OrdinalIgnoreCase),
                $"PartialProjects surviving a discovery-failed build still reports memory-limit Skipped ({survivedMissing.State}/{survivedMissing.Skip?.Code})");

            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), StarredProjects: ["disc-mid"]), source, CancellationToken.None);
            var promotedLookup = search.LookupBigQuery(id, "varia-alpha");
            check(promotedLookup.ProjectState("disc-mid") == LookupState.Ready,
                $"clean starred rebuild clears PartialProjects even when discovery fails ({promotedLookup.ProjectState("disc-mid")})");

            // Whole-project scoped refresh whose dataset listing succeeds clears PartialProjects even if a table hits a detail error.
            using var scopedSearch = new ObjectSearchService(new UnusedHost(), new ObjectIndexLimits { MemoryBytes = 6_000, NamesReserveBytes = 0 });
            var scopedId = Guid.NewGuid().ToString();
            var scopedSource = new FakeBudgetSource(discoveredProjects: ["disc-mid"], tablesPerDiscovered: 40, columnsPerTable: 0)
            {
                CustomDatasets = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal) { ["disc-mid"] = ["ds1", "ds2", "ds3"] },
                TablesPerDataset = new Dictionary<(string, string), int> { [("disc-mid", "ds1")] = 1, [("disc-mid", "ds2")] = 200, [("disc-mid", "ds3")] = 200 },
                // Keep ds2/ds3 from tripping the 6 KB budget before ds1 is held, as in the check above.
                OnDatasetObjectsAsync = async (project, dataset, token) =>
                {
                    if (project != "disc-mid" || dataset == "ds1") return;
                    var deadline = DateTime.UtcNow.AddSeconds(30);
                    while (!scopedSearch.LookupBigQuery(scopedId, "varia-alpha").Datasets("disc-mid").Contains("ds1") && DateTime.UtcNow < deadline)
                        await Task.Delay(5, token);
                }
            };
            await scopedSearch.IndexBigQueryAsync(new ObjectIndexArgs(scopedId, Guid.NewGuid().ToString()), scopedSource, CancellationToken.None);
            var wasPartial = scopedSearch.LookupBigQuery(scopedId, "varia-alpha").ProjectState("disc-mid") == LookupState.Partial;
            scopedSource.OnDatasetObjectsAsync = null;
            scopedSource.CustomDatasets["disc-mid"] = ["ds1", "ds2"];
            scopedSource.TablesPerDataset = new Dictionary<(string, string), int> { [("disc-mid", "ds1")] = 1, [("disc-mid", "ds2")] = 1 };
            scopedSource.FailTableForProject = "disc-mid";
            await scopedSearch.IndexBigQueryAsync(new ObjectIndexArgs(scopedId, Guid.NewGuid().ToString(), Scope: new("disc-mid")), scopedSource, CancellationToken.None);
            var afterScopedDetailErr = scopedSearch.LookupBigQuery(scopedId, "varia-alpha");
            check(wasPartial
                && afterScopedDetailErr.ProjectState("disc-mid") == LookupState.Ready
                && afterScopedDetailErr.Dataset("disc-mid", "nonexistent_ds").State == LookupState.Absent,
                $"whole-project scoped refresh clears PartialProjects even with detail errors (wasPartial={wasPartial}, {afterScopedDetailErr.ProjectState("disc-mid")}/{afterScopedDetailErr.Dataset("disc-mid", "nonexistent_ds").State})");
        }

        // 12. Wave 2 budget-stop does not conflate NOT_FOUND or PERMISSION_DENIED on earlier projects with budget cuts,
        // and marks 0-held budget-cut projects Partial in BigQueryLookup; discoveryCut prunes stale marks for dropped projects.
        {
            using var search = new ObjectSearchService(new UnusedHost(), new ObjectIndexLimits { MemoryBytes = 6_000, NamesReserveBytes = 0 });
            var id = Guid.NewGuid().ToString();
            var dsGoneStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var dsDeniedStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            // disc-c's huge datasets wait until its gone dataset has been given up, so the stop they cause cannot cut that off.
            var dsGone2Done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            search.NamesHeld = (project, dataset) => { if (project == "disc-c" && dataset == "ds_gone2") dsGone2Done.TrySetResult(); };
            var source = new FakeBudgetSource(discoveredProjects: ["disc-a", "disc-b", "disc-c"], tablesPerDiscovered: 1, columnsPerTable: 0)
            {
                CustomDatasets = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal)
                {
                    ["disc-a"] = ["ds_ok", "ds_gone"],
                    ["disc-b"] = ["ds_denied"],
                    ["disc-c"] = ["ds_gone2", "ds_huge1", "ds_huge2"]
                },
                TablesPerDataset = new Dictionary<(string, string), int>
                {
                    [("disc-a", "ds_ok")] = 1,
                    [("disc-c", "ds_huge1")] = 200,
                    [("disc-c", "ds_huge2")] = 200
                },
                FailObjectsForDataset = new Dictionary<(string, string), string>
                {
                    [("disc-a", "ds_gone")] = "NOT_FOUND",
                    [("disc-b", "ds_denied")] = "PERMISSION_DENIED",
                    [("disc-c", "ds_gone2")] = "NOT_FOUND"
                },
                OnDatasetObjectsAsync = async (project, dataset, token) =>
                {
                    if (project == "disc-a" && dataset == "ds_gone") dsGoneStarted.TrySetResult();
                    if (project == "disc-b" && dataset == "ds_denied") dsDeniedStarted.TrySetResult();
                    if (project == "disc-a" && dataset == "ds_ok") await dsGoneStarted.Task.WaitAsync(token);
                    if (project == "disc-c" && dataset.StartsWith("ds_huge", StringComparison.Ordinal)) await dsGone2Done.Task.WaitAsync(TimeSpan.FromSeconds(60), token);
                },
                OnDatasetsAsync = async (project, token) =>
                {
                    if (project != "disc-c") return;
                    // Gate disc-c's oversized reads until disc-a and disc-b have completed their reads so budget-stop ordering is deterministic across platforms.
                    await dsGoneStarted.Task.WaitAsync(token);
                    await dsDeniedStarted.Task.WaitAsync(token);
                    while (!token.IsCancellationRequested && !search.HeldOf(id).Any(read => read.Database == "disc-a" && read.Dataset == "ds_ok"))
                        await Task.Delay(2, token);
                    await Task.Delay(15, token);
                }
            };
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var lookup = search.LookupBigQuery(id, "varia-alpha");
            check(lookup.ProjectState("disc-a") == LookupState.Ready
                && lookup.Dataset("disc-b", "ds_denied") is { State: LookupState.Skipped, Skip.Code: "PERMISSION_DENIED" }
                && lookup.ProjectState("disc-c") == LookupState.Partial
                && lookup.Dataset("disc-c", "ds_huge1") is { State: LookupState.Skipped, Skip.Code: "TOO_LARGE" },
                $"Wave 2 budget-stop keeps NOT_FOUND project Ready ({lookup.ProjectState("disc-a")}), preserves PERMISSION_DENIED skip ({lookup.Dataset("disc-b", "ds_denied").State}/{lookup.Dataset("disc-b", "ds_denied").Skip?.Code}), and marks 0-held budget-cut project Partial ({lookup.ProjectState("disc-c")})");

            // Discovery-cut rebuild dropping a 0-dataset discovered project prunes its stale mark cleanly.
            var dropSource = new FakeBudgetSource(discoveredProjects: ["disc-keep", "disc-drop"], tablesPerDiscovered: 1, columnsPerTable: 0)
            {
                CustomDatasets = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal) { ["disc-keep"] = [], ["disc-drop"] = [] }
            };
            using var dropSearch = new ObjectSearchService(new UnusedHost());
            var dropId = Guid.NewGuid().ToString();
            await dropSearch.IndexBigQueryAsync(new ObjectIndexArgs(dropId, Guid.NewGuid().ToString()), dropSource, CancellationToken.None);
            dropSearch.MarkStale(dropId, "disc-drop", "ds1");
            var hadDropMark = dropSearch.StaleMarkOf(dropId) is not null;
            var cutRebuild = await dropSearch.IndexBigQueryAsync(new ObjectIndexArgs(dropId, Guid.NewGuid().ToString(), MaxProjects: 1), dropSource, CancellationToken.None);
            check(hadDropMark && dropSearch.StaleMarkOf(dropId) is null && cutRebuild.Status.StaleMark is null,
                "discovery-cut rebuild dropping a 0-dataset discovered project prunes its orphaned stale mark");
        }

        // 13. DDL stale marks created after a project's DatasetsAsync completes during an in-flight rebuild are preserved.
        {
            using var search = new ObjectSearchService(new UnusedHost());
            var id = Guid.NewGuid().ToString();
            var listedA = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var source = new FakeBudgetSource(discoveredProjects: ["disc-a", "disc-b"], tablesPerDiscovered: 1, columnsPerTable: 1)
            {
                CustomDatasets = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal)
                {
                    ["varia-alpha"] = ["sales"],
                    ["disc-a"] = ["ds1"],
                    ["disc-b"] = ["ds1"]
                }
            };
            source.OnDatasetsAsync = async (project, _) =>
            {
                if (project == "disc-b")
                {
                    await listedA.Task;
                    // Simulate CREATE SCHEMA `disc-a.ds_new` arriving after disc-a's listing while disc-b is still listing.
                    source.CustomDatasets!["disc-a"] = ["ds1", "ds_new"];
                    search.MarkProjectStale(id, "disc-a");
                    search.MarkStale(id, "disc-a", "ds_new");
                }
            };
            source.AfterDatasetsAsync = project =>
            {
                if (project == "disc-a") listedA.TrySetResult();
            };
            var build = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var preservedMark = search.StaleMarkOf(id) is not null
                && search.StaleProjectsOf(id).Contains("disc-a")
                && search.StaleOf(id).Contains(("disc-a", "ds_new"))
                && build.Status.StaleMark is not null;
            // A subsequent stale refresh finds ds_new and clears the stale mark.
            source.OnDatasetsAsync = null;
            source.AfterDatasetsAsync = null;
            var staleRefresh = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
            check(preservedMark
                && search.HeldOf(id).Any(read => read.Database == "disc-a" && read.Dataset == "ds_new")
                && search.StaleMarkOf(id) is null
                && staleRefresh.Status.StaleMark is null,
                $"DDL stale marks newer than a project's dataset listing survive rebuild ({preservedMark}) and are picked up by stale refresh");
        }

        // 14. Starring an empty project with discovery off updates tracked membership on scoped refresh for IntelliSense and DDL tracking.
        {
            var source = new FakeBudgetSource(discoveredProjects: [], tablesPerDiscovered: 1, columnsPerTable: 1)
            {
                CustomDatasets = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal)
                {
                    ["varia-alpha"] = ["sales"],
                    ["empty-star"] = []
                }
            };
            using var search = new ObjectSearchService(new UnusedHost());
            var id = Guid.NewGuid().ToString();
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), AllProjects: false), source, CancellationToken.None);
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), AllProjects: false, Scope: new("empty-star"), StarredProjects: ["empty-star"]), source, CancellationToken.None);
            var lookup = search.LookupBigQuery(id, "varia-alpha");
            search.MarkStaleIfTracked(id, "varia-alpha", "empty-star", "first_ds");
            var ddlTracked = search.StaleOf(id).Contains(("empty-star", "first_ds"));
            check(lookup.Projects.Contains("empty-star") && ddlTracked,
                $"empty newly starred project tracked on scoped refresh with discovery off (inLookup={lookup.Projects.Contains("empty-star")}, ddlTracked={ddlTracked})");
        }

        // 15. Per-project dataset listing failure state is preserved past the 256-entry displayed SkipList cap.
        {
            var manyProjects = Enumerable.Range(1, 300).Select(i => $"disc-{i:D3}").ToList();
            var source = new FakeBudgetSource(discoveredProjects: manyProjects, tablesPerDiscovered: 1, columnsPerTable: 0)
            {
                FailDatasetsSelector = project => project.StartsWith("disc-", StringComparison.Ordinal) ? "QUOTA" : null
            };
            using var search = new ObjectSearchService(new UnusedHost());
            var id = Guid.NewGuid().ToString();
            var result = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var lookup = search.LookupBigQuery(id, "varia-alpha");
            var p256 = lookup.ProjectState("disc-256");
            var p257 = lookup.ProjectState("disc-257");
            var p300 = lookup.ProjectState("disc-300");
            var ds300 = lookup.Dataset("disc-300", "any_ds");
            check(result.Status.Skipped.Count <= 260
                && p256 == LookupState.Skipped
                && p257 == LookupState.Skipped
                && p300 == LookupState.Skipped
                && ds300 is { State: LookupState.Skipped, Skip.Code: "QUOTA" },
                $"project listing QUOTA failure stays Skipped past 256 displayed skips (shown={result.Status.Skipped.Count}, p256={p256}, p257={p257}, p300={p300}, ds300={ds300.State}/{ds300.Skip?.Code})");
        }

        // 16. Streaming Wave 2: ready starred project starts ObjectsAsync while a slow sibling is still listing, and Wave 2b early-stop cancels remaining DatasetsAsync calls.
        {
            var fastIndexed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var slowStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var slowCanFinish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var streamSource = new FakeBudgetSource(discoveredProjects: ["disc-after"], tablesPerDiscovered: 1, columnsPerTable: 0)
            {
                OnDatasetsAsync = async (project, _) =>
                {
                    if (project == "star-slow")
                    {
                        slowStarted.TrySetResult();
                        await slowCanFinish.Task;
                    }
                },
                OnObjectsAsync = (project, _) =>
                {
                    if (project == "star-fast") fastIndexed.TrySetResult();
                    return Task.CompletedTask;
                }
            };
            using var streamSearch = new ObjectSearchService(new UnusedHost());
            var streamId = Guid.NewGuid().ToString();
            var buildTask = streamSearch.IndexBigQueryAsync(new ObjectIndexArgs(streamId, Guid.NewGuid().ToString(), StarredProjects: ["star-slow", "star-fast"]), streamSource, CancellationToken.None);
            await slowStarted.Task;
            // star-fast must complete ObjectsAsync BEFORE star-slow finishes DatasetsAsync!
            var fastFinishedFirst = await Task.WhenAny(fastIndexed.Task, Task.Delay(60_000)) == fastIndexed.Task;
            slowCanFinish.TrySetResult();
            await buildTask;

            // Wave 2b memory early-stop cancels remaining discovered DatasetsAsync calls instead of listing every project up front.
            var manyDisc = Enumerable.Range(1, 48).Select(i => $"disc-{i:D2}").ToList();
            var namesStopped = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var stopSource = new FakeBudgetSource(discoveredProjects: manyDisc, tablesPerDiscovered: 80, columnsPerTable: 0)
            {
                OnDatasetsAsync = async (project, token) =>
                {
                    // The first few list at once and fill the budget; the rest list only once the memory stop has been called (a
                    // generous bound returns early), so a starved runner can't finish all 48 before the stop as it could when
                    // each took 5 ms.
                    if (project.StartsWith("disc-", StringComparison.Ordinal) && string.CompareOrdinal(project, "disc-04") > 0)
                        try { await namesStopped.Task.WaitAsync(TimeSpan.FromSeconds(60), token).ConfigureAwait(false); }
                        catch (TimeoutException) { }
                }
            };
            using var stopSearch = new ObjectSearchService(new UnusedHost(), new ObjectIndexLimits { MemoryBytes = 6_000, NamesReserveBytes = 0 });
            stopSearch.NamesStopped = () => namesStopped.TrySetResult();
            var stopId = Guid.NewGuid().ToString();
            await stopSearch.IndexBigQueryAsync(new ObjectIndexArgs(stopId, Guid.NewGuid().ToString()), stopSource, CancellationToken.None);
            check(fastFinishedFirst && namesStopped.Task.IsCompleted && stopSource.DiscoveredDatasetCalls < manyDisc.Count,
                $"streaming Wave 2 indexes ready starred project before slow sibling finishes listing ({fastFinishedFirst}) and cancels remaining discovered DatasetsAsync on memory stop (stopped={namesStopped.Task.IsCompleted}, {stopSource.DiscoveredDatasetCalls}/{manyDisc.Count})");
        }

        // 17. missingOnly scoped refresh skips all REST calls when already cleanly covered by discovery, and reads when missing or previously skipped.
        {
            var source = new FakeBudgetSource(discoveredProjects: ["disc-covered"], tablesPerDiscovered: 1, columnsPerTable: 1)
            {
                CustomDatasets = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal)
                {
                    ["varia-alpha"] = ["sales"],
                    ["disc-covered"] = ["ds"],
                    ["ext-unindexed"] = ["adhoc"]
                }
            };
            using var search = new ObjectSearchService(new UnusedHost());
            var id = Guid.NewGuid().ToString();
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var dsCallsBefore = source.DiscoveredDatasetCalls;
            var objCallsBefore = source.DiscoveredObjectCalls;
            var detCallsBefore = source.DiscoveredDetailCalls;
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Scope: new("disc-covered"), MissingOnly: true), source, CancellationToken.None);
            var zeroCallsForCovered = source.DiscoveredDatasetCalls == dsCallsBefore
                && source.DiscoveredObjectCalls == objCallsBefore
                && source.DiscoveredDetailCalls == detCallsBefore;
            // Unindexed external dataset IS read when requested with MissingOnly: true.
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Scope: new("ext-unindexed", "adhoc"), MissingOnly: true), source, CancellationToken.None);
            var extHeld = search.HeldOf(id).Any(read => read.Database == "ext-unindexed" && read.Dataset == "adhoc");
            check(zeroCallsForCovered && extHeld,
                $"missingOnly issues 0 REST calls for already-discovered project ({zeroCallsForCovered}) and reads unindexed external scope ({extHeld})");
        }

        // 18. Dataset-level read failures (ObjectsAsync QUOTA) stay Skipped/Partial past the 256-entry displayed SkipList cap.
        {
            var manyProjects = Enumerable.Range(1, 300).Select(i => $"disc-{i:D3}").ToList();
            var source = new FakeBudgetSource(discoveredProjects: manyProjects, tablesPerDiscovered: 1, columnsPerTable: 0)
            {
                FailObjectsSelector = (project, _) => project.StartsWith("disc-", StringComparison.Ordinal) ? "QUOTA" : null
            };
            using var search = new ObjectSearchService(new UnusedHost());
            var id = Guid.NewGuid().ToString();
            var result = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var lookup = search.LookupBigQuery(id, "varia-alpha");
            var p300 = lookup.ProjectState("disc-300");
            var ds300 = lookup.Dataset("disc-300", "ds");
            check(result.Status.Skipped.Count <= 260
                && p300 == LookupState.Partial
                && ds300 is { State: LookupState.Skipped, Skip.Code: "QUOTA" },
                $"dataset ObjectsAsync QUOTA failure stays Skipped/Partial past 256 displayed skips (shown={result.Status.Skipped.Count}, p300={p300}, ds300={ds300.State}/{ds300.Skip?.Code})");
        }

        // 19. DDL arriving via MarkStaleIfTracked during a project's first discovery (after DatasetsAsync, before ObjectsAsync/commit) lands and survives rebuild.
        {
            using var search = new ObjectSearchService(new UnusedHost());
            var id = Guid.NewGuid().ToString();
            var source = new FakeBudgetSource(discoveredProjects: ["disc-new"], tablesPerDiscovered: 1, columnsPerTable: 1)
            {
                CustomDatasets = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal)
                {
                    ["varia-alpha"] = ["sales"],
                    ["disc-new"] = ["ds1"]
                }
            };
            source.AfterDatasetsAsync = project =>
            {
                if (project == "disc-new")
                {
                    source.CustomDatasets!["disc-new"] = ["ds1", "ds_created"];
                    search.MarkStaleIfTracked(id, "varia-alpha", "disc-new", "ds_created");
                }
            };
            var build = await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None);
            var markedDuringFirstDiscovery = search.StaleOf(id).Contains(("disc-new", "ds_created")) && build.Status.StaleMark is not null;
            source.AfterDatasetsAsync = null;
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
            check(markedDuringFirstDiscovery && search.HeldOf(id).Any(read => read.Database == "disc-new" && read.Dataset == "ds_created"),
                $"DDL via MarkStaleIfTracked during first discovery lands ({markedDuringFirstDiscovery}) and is indexed on stale refresh");
        }

        // 20. Streaming Wave 2 progress events always satisfy Done <= Total even when an early slow dataset finishes after later datasets are discovered.
        {
            var slowRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var laterDone = 0;
            var source = new FakeBudgetSource(discoveredProjects: ["disc-slow", "disc-fast-1", "disc-fast-2", "disc-fast-3", "disc-fast-4"], tablesPerDiscovered: 1, columnsPerTable: 0)
            {
                OnDatasetObjectsAsync = async (project, _, token) =>
                {
                    if (project == "disc-slow") await slowRelease.Task.WaitAsync(token);
                    else if (project.StartsWith("disc-fast-", StringComparison.Ordinal) && Interlocked.Increment(ref laterDone) == 4)
                        slowRelease.TrySetResult();
                }
            };
            using var search = new ObjectSearchService(new UnusedHost());
            var id = Guid.NewGuid().ToString();
            var badProgress = 0;
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString()), source, CancellationToken.None, progress: evt =>
            {
                var json = JsonSerializer.SerializeToNode(evt, Wire)!.AsObject();
                var done = json["done"]!.GetValue<int>();
                var total = json["total"]!.GetValue<int>();
                if (done > total) Interlocked.Increment(ref badProgress);
            });
            check(badProgress == 0, $"all streaming Wave 2 progress events satisfy Done <= Total (violations={badProgress})");
        }

        // 21. A build whose calls BigQuery's rate limit stalls says so with no read finishing, and stops saying so after; the names
        // total is marked as growing only while wave 2 is still listing projects, never in the details pass.
        {
            var throttled = 0;
            var sawThrottled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            // After throttling ends, the stall goes on until the clearing event has been sent 1 + ThrottleRepeats times.
            var clearing = 0;
            var sawCleared = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var source = new FakeBudgetSource(discoveredProjects: ["disc-slow"], tablesPerDiscovered: 1, columnsPerTable: 0)
            {
                ThrottledNow = () => Volatile.Read(ref throttled) != 0,
                OnDatasetObjectsAsync = async (project, _, token) =>
                {
                    if (project != "disc-slow") return;
                    Volatile.Write(ref throttled, 1);
                    await sawThrottled.Task.WaitAsync(TimeSpan.FromSeconds(60), token);
                    Volatile.Write(ref clearing, 1);
                    Volatile.Write(ref throttled, 0);
                    await sawCleared.Task.WaitAsync(TimeSpan.FromSeconds(60), token);
                }
            };
            using var search = new ObjectSearchService(new UnusedHost()) { ThrottleWatchEvery = TimeSpan.FromMilliseconds(20) };
            var events = new List<JsonObject>();
            var built = await search.IndexBigQueryAsync(new ObjectIndexArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString()), source, CancellationToken.None, progress: evt =>
            {
                var json = JsonSerializer.SerializeToNode(evt, Wire)!.AsObject();
                lock (events) events.Add(json);
                if (json["throttled"]?.GetValue<bool>() == true) sawThrottled.TrySetResult();
                else if (Volatile.Read(ref clearing) != 0 && Interlocked.Increment(ref clearing) > 1 + ObjectSearchService.ThrottleRepeats) sawCleared.TrySetResult();
            });
            bool Flag(JsonObject item, string name) => item[name]?.GetValue<bool>() == true;
            string Phase(JsonObject item) => item["phase"]?.GetValue<string>() ?? "";
            var names = events.Where(item => Phase(item) == "names").ToList();
            check(sawThrottled.Task.IsCompletedSuccessfully && sawCleared.Task.IsCompletedSuccessfully && !Flag(events[^1], "throttled") && events.All(item => item["throttled"] is null || Flag(item, "throttled"))
                && events.All(item => item["type"]?.GetValue<string>() == "explorer.index.progress"),
                $"a stalled build reports throttling by itself and clears it once BigQuery stops refusing, sending the clearing event again in case it was dropped: {string.Join(" ", events.Select(item => item.ToJsonString()).TakeLast(4))}");
            check(names.Any(item => Flag(item, "growing")) && !Flag(names[^1], "growing") && events.Where(item => Phase(item) != "names").All(item => item["growing"] is null),
                "the names total is marked growing only while wave 2 lists projects: " + string.Join(" ", names.Select(item => item.ToJsonString())));
            check(built.Status.State == "ready", "the throttled build still finishes");
        }
    }

    internal sealed class UnusedHost : IObjectSearchHost
    {
        public Varia.Backend.Explorer.ServerProfile Profile(string connectionId) => throw new NotSupportedException();
        public Microsoft.Data.SqlClient.SqlConnection Connection(string connectionId, string? database) => throw new NotSupportedException();
        public Task OpenAsync(Microsoft.Data.SqlClient.SqlConnection connection, CancellationToken token) => throw new NotSupportedException();
    }

    internal sealed class FakeBudgetSource(IReadOnlyList<string> discoveredProjects, int tablesPerDiscovered, int columnsPerTable) : IBigQueryIndexSource
    {
        /// <summary>The connection's verified principal, whose saved index its datasets are; none by default, so nothing is saved.</summary>
        public string? PrincipalId { get; set; }
        public string? Principal(string connectionId) => PrincipalId;
        private int discoveredDatasetCalls, discoveredObjectCalls, discoveredDetailCalls;
        public int DiscoveredDatasetCalls => Volatile.Read(ref discoveredDatasetCalls);
        public int DiscoveredObjectCalls => Volatile.Read(ref discoveredObjectCalls);
        public int DiscoveredDetailCalls => Volatile.Read(ref discoveredDetailCalls);
        public int ColumnsPerTable { get; set; } = columnsPerTable;
        public bool FailDiscovery { get; set; }
        public string? FailTableForProject { get; set; }
        public (string Project, string Code)? FailDatasetsForProject { get; set; }
        public Func<string, string?>? FailDatasetsSelector { get; set; }
        public (string Project, string Code)? FailObjectsForProject { get; set; }
        public Func<string, string, string?>? FailObjectsSelector { get; set; }
        public Dictionary<(string Project, string Dataset), string>? FailObjectsForDataset { get; set; }
        public string? ThrowOnCancelObjectsProject { get; set; }
        public Dictionary<string, IReadOnlyList<string>>? CustomDatasets { get; set; }
        public Dictionary<(string Project, string Dataset), int>? TablesPerDataset { get; set; }
        public Func<string, CancellationToken, Task>? OnDatasetsAsync { get; set; }
        public Action<string>? AfterDatasetsAsync { get; set; }
        public Func<string, CancellationToken, Task>? OnObjectsAsync { get; set; }
        public Func<string, string, CancellationToken, Task>? OnDatasetObjectsAsync { get; set; }
        public Func<bool>? ThrottledNow { get; set; }
        /// <summary>Runs before a discovered project's tables.get is counted.</summary>
        public Func<string, CancellationToken, Task>? OnTableAsync { get; set; }
        /// <summary>A project's tables' creation time, when not the default: a table created again.</summary>
        public Func<string, long?>? CreatedOf { get; set; }
        /// <summary>One table's creation time or column count, when not its project's.</summary>
        public Func<string, string, long?>? CreatedOfTable { get; set; }
        public Func<string, string, int?>? ColumnsOfTable { get; set; }
        /// <summary>A table's column names' prefix, when not its project's (so projects can share column texts in the pool, or a
        /// table's columns can be renamed).</summary>
        public Func<string, string, string?>? ColumnPrefix { get; set; }
        /// <summary>Datasets that hold one date-sharded group instead: events_20261101 to the day given, each shard created on its day.</summary>
        public Dictionary<(string Project, string Dataset), int>? ShardDays { get; set; }
        public bool Throttled(string connectionId) => ThrottledNow?.Invoke() ?? false;

        public string BillingProject(string connectionId) => "varia-alpha";
        public Task<BigQueryProjectDiscovery> AccessibleProjectsAsync(string connectionId, int maxProjects, CancellationToken token)
        {
            if (FailDiscovery) throw new RequestException("TIMEOUT", "Simulated discovery failure.");
            return Task.FromResult(new BigQueryProjectDiscovery([.. discoveredProjects.Take(maxProjects)], discoveredProjects.Count > maxProjects));
        }
        public async Task<BigQueryDatasetList> DatasetsAsync(string connectionId, string project, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            if (project != "varia-alpha") Interlocked.Increment(ref discoveredDatasetCalls);
            if (OnDatasetsAsync is not null) await OnDatasetsAsync(project, token);
            if (FailDatasetsForProject is { } fail && fail.Project == project)
                throw new RequestException(fail.Code, "Simulated datasets failure.");
            if (FailDatasetsSelector?.Invoke(project) is { } selectedCode)
                throw new RequestException(selectedCode, "Simulated datasets failure.");
            BigQueryDatasetList result = CustomDatasets is not null && CustomDatasets.TryGetValue(project, out var custom)
                ? new BigQueryDatasetList([.. custom], false)
                : new BigQueryDatasetList([project == "varia-alpha" ? "sales" : "ds"], false);
            AfterDatasetsAsync?.Invoke(project);
            return result;
        }
        public async Task<BigQueryListing> ObjectsAsync(string connectionId, string project, string dataset, CancellationToken token)
        {
            if (OnObjectsAsync is not null) await OnObjectsAsync(project, token);
            if (OnDatasetObjectsAsync is not null) await OnDatasetObjectsAsync(project, dataset, token);
            if (FailObjectsForProject is { } failObjects && failObjects.Project == project)
                throw new RequestException(failObjects.Code, "Simulated objects failure.");
            if (FailObjectsSelector?.Invoke(project, dataset) is { } selectedObjFail)
                throw new RequestException(selectedObjFail, "Simulated objects failure.");
            if (FailObjectsForDataset is not null && FailObjectsForDataset.TryGetValue((project, dataset), out var datasetFail))
                throw new RequestException(datasetFail, "Simulated dataset objects failure.");
            if (project == ThrowOnCancelObjectsProject)
            {
                var canceled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                using var registration = token.Register(() => canceled.TrySetResult());
                await canceled.Task;
                throw new RequestException("TIMEOUT", "Simulated non-OCE sibling failure after cancel.");
            }
            if (project != "varia-alpha")
            {
                Interlocked.Increment(ref discoveredObjectCalls);
                await Task.Yield();
            }
            var count = TablesPerDataset is not null && TablesPerDataset.TryGetValue((project, dataset), out var customCount)
                ? customCount
                : project == "varia-alpha" ? 1 : tablesPerDiscovered;
            var tables = ShardDays is not null && ShardDays.TryGetValue((project, dataset), out var days)
                ? Enumerable.Range(1, days).Select(day => new Google.Apis.Bigquery.v2.Data.TableList.TablesData
                {
                    TableReference = new() { ProjectId = project, DatasetId = dataset, TableId = "events_202611" + day.ToString("D2", System.Globalization.CultureInfo.InvariantCulture) },
                    Type = "TABLE", CreationTime = 1700000000000 + day
                }).ToList()
                : Enumerable.Range(0, count).Select(index => new Google.Apis.Bigquery.v2.Data.TableList.TablesData
                {
                    TableReference = new() { ProjectId = project, DatasetId = dataset, TableId = project + "_tbl_" + index },
                    Type = "TABLE", CreationTime = CreatedOfTable?.Invoke(project, project + "_tbl_" + index) ?? CreatedOf?.Invoke(project) ?? 1700000000000
                }).ToList();
            return new BigQueryListing(tables, [], [], false);
        }
        public async Task<Google.Apis.Bigquery.v2.Data.Table> TableAsync(string connectionId, string project, string dataset, string table, CancellationToken token)
        {
            if (project == FailTableForProject) throw new RequestException("TIMEOUT", "Simulated detail timeout.");
            if (project != "varia-alpha" && OnTableAsync is not null) await OnTableAsync(project, token);
            if (project != "varia-alpha")
            {
                Interlocked.Increment(ref discoveredDetailCalls);
                await Task.Yield();
            }
            var count = ColumnsOfTable?.Invoke(project, table) ?? (project == "varia-alpha" ? 2 : ColumnsPerTable);
            var fields = Enumerable.Range(0, count).Select(index => new Google.Apis.Bigquery.v2.Data.TableFieldSchema
            {
                Name = (ColumnPrefix?.Invoke(project, table) ?? "col_" + project + "_") + index, Type = "STRING", Mode = "NULLABLE"
            }).ToList();
            return new Google.Apis.Bigquery.v2.Data.Table { Type = "TABLE", Schema = new() { Fields = fields } };
        }
        public Task<Google.Apis.Bigquery.v2.Data.Routine> RoutineAsync(string connectionId, string project, string dataset, string routine, CancellationToken token) =>
            throw new NotSupportedException();
        public IAsyncEnumerable<BigQueryBulkDataset> BulkAsync(string connectionId, string project, string location, bool definitions, long? cap, BigQueryBulkBudget budget,
            Func<string, string, bool> wanted, CancellationToken token) => throw new NotSupportedException();
        public Exception Map(Exception error, string project, string? permission, CancellationToken token) => error;
    }
}
