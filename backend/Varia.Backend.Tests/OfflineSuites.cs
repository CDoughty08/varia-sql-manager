using System.Collections.Concurrent;
using System.Diagnostics;

namespace Varia.Backend.Tests;

// Runs the offline suites in concurrent lanes. Most of their time is waiting (request budgets, timeouts, coalescing
// windows), not CPU: one after another they took 65 to 77 s, mostly idle (docs/ci.md). Each suite prints its time, as the
// live suites do, so Weights can be refreshed from a run's output.
static class OfflineSuites
{
    // Suites that change process-wide state run alone, before the lanes start: Entra redirects the console and sets
    // IDENTITY_ENDPOINT, Store measures the managed heap across forced collections, Scripting sets
    // ScriptingCulture.Override, SessionDisconnect reads the process-wide Monitor.LockContentionCount, BigQuery sets
    // Google's and AWS's environment variables, and SqliteMemory reads SQLite's process-wide memory high-water mark, which
    // any other suite's SQLite work raises. Run the SSIS audit's wide-lineage measurement before parallel index builds and
    // searches compete for CPU. Its internal concurrent saves still run together. OwnSession counts the logins of one SqlClient pool,
    // and any other suite's service clears every pool of the process as it ends.
    public static readonly string[] Alone = ["Entra", "ConnectionPrincipal", "OwnSession", "Store", "Scripting", "SessionDisconnect", "BigQuery", "SsisCore", "SsisWave3Audit", "SqliteMemory"];

    // Pure in-memory managed suites with zero OS API, P/Invoke, filesystem-write or OS-collation branches.
    // Linux Check and local runs always execute every suite plus the packed pass; macOS and Windows Check set
    // VARIA_TEST_OFFLINE_SCOPE=os to skip only these suites and the packed second pass while keeping every
    // OS, filesystem, process, pipe/socket, Entra/Kerberos, line-ending and ICU collation check.
    public static readonly string[] PureManaged =
    [
        "ParallelResult",
        "FusedRead", "FusedWhole.Diffs", "FusedWhole.DistinctsSearch", "FusedWhole.MixedServices", "FusedWhole.Faults",
        "BigQueryExecution.Residence", "BigQueryExecution.Storage",
        "BigQuerySession", "BigQueryJobHistory", "BigQueryParameter", "BigQueryPlan", "BigQueryCopy",
        "Packing", "Packer", "IdlePacker", "SealPacking", "PageFilter", "RoomPool",
        "SafetyClassifier",
        "ServerLog",
        "Deadlock",
        "StatementScope",
        "GoogleSqlParser",
        "SqlFormatCore",
        "QueryStore",
        "TsqlFormatter",
        "BigQueryFormatter",
    ];

    /// <summary>Set while concurrent lanes run: a measure of process-wide state (IndexStoreChecks.SqlitePeak) refuses to run
    /// then, so a suite that reads one outside <see cref="Alone"/> fails at once rather than now and then.</summary>
    public static bool LanesRunning => Volatile.Read(ref lanesRunning) != 0;

    static int lanesRunning;

    public static bool OsScope => string.Equals(Environment.GetEnvironmentVariable("VARIA_TEST_OFFLINE_SCOPE"), "os", StringComparison.OrdinalIgnoreCase);

    // Measured seconds per suite on CI: the median of three green Linux Check runs, which run every suite (runs
    // 49549873255 and 49942095037 on main and 49948287625 on a PR branch, 2026-12-15/16). Suites under 0.3 s are left out and count as
    // 0.1 s. Refresh an entry when its suite moves by more than a few seconds. The times are contended: the lanes share CI's
    // 3 to 4 vCPUs with vitest, so a CPU-bound suite's weight is several times its time alone, and longest-first balances
    // the lanes' real lengths. HeldBack suites are left out, and so are Alone suites, which run before the lanes.
    public static readonly Dictionary<string, double> Weights = new()
    {
        ["BigQueryJobHistory"] = 105.7, ["ParallelResult"] = 68.1, ["FusedWhole.Diffs"] = 63.1,
        ["SearchNarrowing"] = 62.3, ["BigQueryExecution.Residence"] = 62.0, ["FusedWhole.DistinctsSearch"] = 54.8,
        ["Text"] = 49.3, ["BigQueryExecution.Storage"] = 39.1, ["BigQueryIndex"] = 32.8,
        ["View"] = 29.9, ["IndexDb"] = 28.3, ["IndexUnitCodec"] = 23.7, ["FusedRead"] = 22.3, ["SearchFold"] = 21.6,
        ["BigQuerySession"] = 21.2, ["IdlePacker"] = 19.6, ["Packing"] = 17.6, ["PageFilter"] = 16.7, ["Profile"] = 14.1,
        ["Search"] = 14.1, ["Ssis"] = 13.3, ["SsisScriptProxy"] = 12.9, ["Host"] = 11.9, ["Explorer"] = 10.9,
        ["FusedWhole.Faults"] = 10.5, ["BigQueryFormatter"] = 10.1, ["BigQueryCopy"] = 9.1, ["SsisDtsFacade"] = 9.1,
        ["IndexReloadTier"] = 8.9, ["IndexRebuilds"] = 8.7, ["LiveScheduler"] = 8.1,
        ["LiveTable"] = 7.1, ["SqlLanguage"] = 6.3, ["Restore"] = 6.1, ["IndexK19"] = 6.0, ["MultiQuerySql"] = 5.9,
        ["GoogleSqlParser"] = 5.7, ["Agent"] = 5.5, ["BigQueryReload"] = 5.4, ["IndexAccountingAdmission"] = 5.4,
        ["SsisEngineAuditSecurity"] = 5.4, ["BigQueryExplorer"] = 5.2, ["SealPacking"] = 5.0, ["IndexCacheCore"] = 4.9,
        ["Plan"] = 4.9, ["StatementScope"] = 4.9, ["Diff"] = 4.8, ["MultiQueryBigQuery"] = 4.8, ["RoomPool"] = 4.5,
        ["ColdSearch"] = 4.0, ["ActivityAction"] = 3.8, ["BigQueryExecution.ViewsCopySave"] = 3.8,
        ["FusedWhole.MixedServices"] = 3.8, ["SsisEngineDataFlow"] = 3.5, ["ResultSearch"] = 3.3, ["SsisStudio"] = 3.3,
        ["Live"] = 3.1, ["SsisScriptLang"] = 3.1, ["BigQueryExecution.Core"] = 2.8, ["Deadlock"] = 2.8,
        ["SqlFormatCore"] = 2.8, ["IndexStoreCopies"] = 2.7, ["Packer"] = 2.7, ["AgentActions"] = 2.6, ["Login"] = 2.6,
        ["Pivot"] = 2.6, ["ServerFiles"] = 2.5, ["SsisDeploy"] = 2.5, ["SsisRunner"] = 2.4,
        ["LoginDelete"] = 2.3, ["Peek"] = 2.3, ["Seam"] = 2.3, ["ActionProgress"] = 2.2, ["Identity"] = 2.2,
        ["BackendSafety"] = 2.1, ["SafetyClassifier"] = 2.1, ["Action"] = 2.0,
        ["SsisEngineControlFlow"] = 1.9, ["AgentHistory"] = 1.6, ["BigQueryParameter"] = 1.5,
        ["Filter"] = 1.5, ["Freshness"] = 1.5, ["SsisPortability"] = 1.5, ["ConnectionFailure"] = 1.4,
        ["ActivitySource"] = 1.3, ["LoginAction"] = 1.3, ["Page"] = 1.2, ["SsisCoreAudit"] = 1.2,
        ["SsisEngineParity"] = 1.2, ["SsisCrypto"] = 1.1, ["OperationProgress"] = 1.0, ["ActivityQuery"] = 0.9,
        ["BigQueryResultName"] = 0.9, ["TypedForm"] = 0.9, ["IndexBuildLimit"] = 0.8, ["IndexStubLookup"] = 0.8,
        ["ResultName"] = 0.8, ["ServerLog"] = 0.8, ["SqlDefinition"] = 0.8, ["SsisStudioPerf"] = 0.8, ["Unlock"] = 0.8,
        ["Activity"] = 0.7, ["IndexEditorLookup"] = 0.7, ["Protocol"] = 0.7, ["SsisBlueprints"] = 0.7, ["XlsxWriter"] = 0.7,
        ["BigQueryCredential"] = 0.6, ["FloatExact"] = 0.6, ["IndexChanged"] = 0.6,
        ["SqlReload"] = 0.6, ["SsisExpression"] = 0.6, ["SsisScriptCodec"] = 0.6, ["SsisWave4Audit"] = 0.6,
        ["TsqlDiagnostic"] = 0.6, ["AgentJobDocument"] = 0.5, ["LoginProperties"] = 0.5, ["SqlCompletion"] = 0.5,
        ["TransposedText"] = 0.5, ["QueryStore"] = 0.4, ["SsisLinkedScript"] = 0.4,
        ["SsisProperties"] = 0.4, ["SsisSemanticDiff"] = 0.4, ["Visibility"] = 0.4, ["AgentErrorLog"] = 0.3,
        ["AgentProxy"] = 0.3, ["Securables"] = 0.3, ["SsisSolutionSearch"] = 0.3
    };

    // Suites that slow sharply beside the other CPU-heavy ones weigh these seconds in both scopes instead of their measured
    // times (Weights and OsScopeWeights leave them out), so they queue behind the lanes' first suites; none may start a
    // lane. Started early, each slowed several-fold on CI or under offline-stress.mjs (docs/ci.md has the numbers).
    public static readonly Dictionary<string, double> HeldBack = new() { ["TsqlFormatter"] = 17.0, ["IndexFile"] = 8.0, ["TsqlCompletion"] = 4.5, ["IndexStore"] = 0.1 };

    // macOS and Windows Check run only the OS scope (OsScope), where the .NET checks are the longest chain, and some suites
    // cost very different times there (View: 30 s on Linux, 56 on Windows, 103 on macOS). A suite whose median on those two
    // runners (same three runs), averaged, is more than 5 s from its Linux weight takes that average in the OS scope; one
    // table serves both runners, so it takes the average even where they differ (IndexDb: 39 s on macOS, 62 on
    // Windows). HeldBack suites take none.
    public static readonly Dictionary<string, double> OsScopeWeights = new()
    {
        ["View"] = 79.1, ["Text"] = 63.4, ["IndexDb"] = 50.8, ["Host"] = 37.3, ["IndexUnitCodec"] = 28.9,
        ["SearchFold"] = 27.1, ["Search"] = 19.9, ["BigQueryIndex"] = 19.7,
        ["IndexBuildLimit"] = 14.1, ["BigQueryReload"] = 14.0, ["IndexEditorLookup"] = 8.6,
        ["Live"] = 8.2, ["TypedForm"] = 6.0, ["SsisLinkedScript"] = 5.6, ["SsisScriptProxy"] = 4.3
    };

    // Six lanes. The lanes mostly wait, so more lanes than CI's 3 to 4 vCPUs still help: locally, 1 lane took 65 s, 4 took
    // 26 s, 6 took 22 s and 8 took 19 s, when Host (10 to 12.5 s) was the longest suite. Six leaves headroom for vitest, which
    // runs beside this in npm run check. VARIA_TEST_OFFLINE_LANES overrides it.
    public const int DefaultLanes = 6;

    public static int Lanes => int.TryParse(Environment.GetEnvironmentVariable("VARIA_TEST_OFFLINE_LANES"), out var lanes) && lanes > 0 ? lanes : DefaultLanes;

    // Longest first, each onto the lane with the least work so far. Within each lane, raw suites run before Packed suites
    // so a suite and its Packed twin (e.g. SearchNarrowing + Packed SearchNarrowing) never contend for CPU/GC at t=0.
    public static List<string>[] Assign(IEnumerable<string> names, int lanes, bool osScope) => Assign(names, lanes, name => Weight(name, osScope));

    /// <summary>Assigns by the given weights: Program.cs checks the algorithm against a fixed table, which a refresh of
    /// <see cref="Weights"/> leaves alone.</summary>
    public static List<string>[] Assign(IEnumerable<string> names, int lanes, Func<string, double> weight)
    {
        var assigned = Enumerable.Range(0, lanes).Select(_ => new List<string>()).ToArray();
        var load = new double[lanes];
        foreach (var name in names.OrderByDescending(weight).ThenBy(name => name, StringComparer.Ordinal))
        {
            var lane = Array.IndexOf(load, load.Min());
            assigned[lane].Add(name);
            load[lane] += weight(name);
        }
        foreach (var lane in assigned)
            lane.Sort((a, b) =>
            {
                var packed = IsPacked(a).CompareTo(IsPacked(b));
                if (packed != 0) return packed;
                var heavier = weight(b).CompareTo(weight(a));
                return heavier != 0 ? heavier : StringComparer.Ordinal.Compare(a, b);
            });
        return assigned;
    }

    // A suite that never ends used to run the check to the CI step's 20 minute timeout, which named only the lane's output so
    // far. Every suite ends within a minute even on a stalled runner, so past this the run names the suites still going and
    // exits. VARIA_TEST_OFFLINE_SUITE_MS overrides it (a debugger held at a breakpoint).
    public const int DefaultSuiteLimitMs = 180_000;

    public static int SuiteLimitMs => int.TryParse(Environment.GetEnvironmentVariable("VARIA_TEST_OFFLINE_SUITE_MS"), out var limit) && limit > 0 ? limit : DefaultSuiteLimitMs;

    static void Stuck(string message)
    {
        Console.Error.WriteLine(message);
        Console.Out.Flush();
        Environment.Exit(1);
    }

    /// <summary>The seconds <see cref="Assign"/> weighs a suite at: its held-back weight if it has one, else its OS-scope weight
    /// when <paramref name="osScope"/> has one, else its Linux weight, else 0.1. A Packed suite weighs as its first run.</summary>
    public static double Weight(string name, bool osScope) =>
        HeldBack.TryGetValue(Base(name), out var held) ? held
        : osScope && OsScopeWeights.TryGetValue(Base(name), out var os) ? os
        : Weights.TryGetValue(Base(name), out var seconds) ? seconds : 0.1;

    /// <summary>Prefixed to the result suites' second run with every result packed (Program.cs): the same suite, alone or
    /// weighed as the first run's.</summary>
    public const string PackedPrefix = "Packed ";

    static bool IsPacked(string name) => name.StartsWith(PackedPrefix, StringComparison.Ordinal);

    public static string Base(string name) => IsPacked(name) ? name[PackedPrefix.Length..] : name;

    /// <summary>The lanes <see cref="RunAsync"/> runs <paramref name="names"/> in: every suite but the Alone ones, which run first.</summary>
    public static List<string>[] LanePlan(IEnumerable<string> names, int lanes, bool osScope) => Assign(names.Where(name => !Alone.Contains(Base(name))), lanes, osScope);

    // Task.WhenAll waits for other lanes after a fault. Stop watching this suite immediately so
    // the watchdog cannot replace its original failure with a timeout while those lanes finish.
    internal static async Task TrackAsync(ConcurrentDictionary<string, long> underWay, string name, long start, Func<Task> run)
    {
        underWay[name] = start;
        try { await run(); }
        finally { underWay.TryRemove(name, out _); }
    }

    /// <param name="limitMs">How long one suite may run before <paramref name="stuck"/> is told (by default the run exits).</param>
    /// <param name="laneCount">The lanes when not serial (by default <see cref="Lanes"/>).</param>
    public static async Task RunAsync((string Name, Func<Task> Run)[] suites, bool serial, int? limitMs = null, Action<string>? stuck = null, Action<string>? log = null, int? laneCount = null)
    {
        log ??= Console.WriteLine;
        stuck ??= Stuck;
        var limit = limitMs ?? SuiteLimitMs;
        var started = Stopwatch.StartNew();
        var times = new ConcurrentDictionary<string, long>();
        var underWay = new ConcurrentDictionary<string, long>();
        var byName = suites.ToDictionary(suite => suite.Name, suite => suite.Run);
        async Task Timed(string name)
        {
            var watch = Stopwatch.StartNew();
            await TrackAsync(underWay, name, started.ElapsedMilliseconds, byName[name]);
            times[name] = watch.ElapsedMilliseconds;
            log("Offline suite " + name + ": " + watch.ElapsedMilliseconds + " ms");
        }
        // Its own thread: a pool timer would wait behind the very starvation or deadlock it is there to report.
        using var ended = new ManualResetEventSlim();
        var watchdog = new Thread(() =>
        {
            while (!ended.Wait(Math.Clamp(limit / 4, 10, 1000)))
            {
                var now = started.ElapsedMilliseconds;
                var late = underWay.Where(pair => now - pair.Value >= limit).Select(pair => pair.Key).Order(StringComparer.Ordinal).ToArray();
                if (late.Length == 0) continue;
                stuck("Offline " + (late.Length == 1 ? "suite " : "suites ") + string.Join(", ", late) + " did not finish within " + limit + " ms; still running: "
                    + string.Join(", ", underWay.Keys.Order(StringComparer.Ordinal)) + ". The suites queued behind them in their lanes never ran.");
                return;
            }
        }) { IsBackground = true, Name = "Offline suite watchdog" };
        watchdog.Start();
        // VARIA_TEST_SLOW_MS times the gaps between checks, which only means something one suite at a time.
        var lanes = serial ? 1 : laneCount ?? Lanes;
        try
        {
            if (lanes == 1)
            {
                foreach (var (name, _) in suites) await Timed(name);
            }
            else
            {
                // Synchronous lanes occupy ThreadPool workers; on 3-vCPU CI runners the default min-threads (3) leaves zero
                // spare threads for async continuations and timers until hill-climbing injects them slowly.
                ThreadPool.GetMinThreads(out var minWorker, out var minIo);
                ThreadPool.SetMinThreads(Math.Max(minWorker, lanes + 4), Math.Max(minIo, 8));
                foreach (var name in suites.Select(suite => suite.Name).Where(name => Alone.Contains(Base(name)))) await Timed(name);
                Interlocked.Exchange(ref lanesRunning, 1);
                try { await Task.WhenAll(LanePlan(suites.Select(suite => suite.Name), lanes, OsScope).Select(lane => Task.Run(async () => { foreach (var name in lane) await Timed(name); }))); }
                finally { Interlocked.Exchange(ref lanesRunning, 0); }
            }
        }
        finally
        {
            // The watchdog has left before its event is disposed.
            ended.Set();
            watchdog.Join();
        }
        log("Offline suites: " + started.ElapsedMilliseconds + " ms in " + lanes + (lanes == 1 ? " lane" : " lanes") + " (their sum " + times.Values.Sum() + " ms)");
    }
}
