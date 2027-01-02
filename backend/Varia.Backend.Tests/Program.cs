using System.Text.Json;
using Varia.Backend;
using Varia.Backend.Tests;

// The child processes of ConnectionFailureChecks' native Kerberos checks.
if (args is [ConnectionFailureChecks.ProbeArgument])
{
    Console.WriteLine(KerberosProbe.Inspect());
    return;
}
if (args is [ConnectionFailureChecks.IdentityArgument])
{
    var identity = KerberosProbe.Identity();
    Console.WriteLine(identity.State + "|" + identity.Principal);
    return;
}
if (args is ["--agent-history-bench"])
{
    await AgentHistoryChecks.BenchAsync();
    return;
}
// tests/bench/search.bench.ts: measures only, no checks.
if (args is [SearchBench.Argument])
{
    SearchBench.Run();
    return;
}
// tests/bench/format-sql.bench.ts: measures only, no checks.
if (args is [TsqlFormatBench.Argument])
{
    TsqlFormatBench.Run();
    return;
}
// The saved index's page size (docs/search-index.md, Storage: one SQLite database), run by hand: measures only, no checks.
if (args is [IndexPageSizeBench.Argument, ..])
{
    await IndexPageSizeBench.RunAsync(args);
    return;
}
// The saved index's disk cache sweep, vacuum and churn (docs/search-index.md, Use and the sweep), run by hand: measures only, no checks.
if (args is [IndexCacheBench.Argument, ..])
{
    await IndexCacheBench.RunAsync(args);
    return;
}
// The cache core's eviction throughput/latency and two-connection memory (docs/search-index.md, Evicting and loading parts), run by hand: measures only, no checks.
if (args is [IndexCacheCoreBench.Argument, ..])
{
    await IndexCacheCoreBench.RunAsync(args);
    return;
}
// Lane T-5 cold search benchmarks (2 GiB definitions + 5,000-unit child names), run by hand: measures only, no checks.
if (args is [ColdSearchBench.Argument, ..])
{
    await ColdSearchBench.RunAsync(args);
    return;
}
// Rebuilds with cold parts fallback measurements at 512 MiB (docs/search-index.md, Work that needs a cold part), run by hand: measures only, no checks.
if (args is [IndexRebuildBench.Argument, ..])
{
    await IndexRebuildBench.RunAsync(args);
    return;
}
// What one large database read whole charges (docs/search-index.md, Building inside the limit), run by hand: measures only, no checks.
if (args is [IndexAllowanceBench.Argument, var allowanceServer, var allowanceDatabase])
{
    await IndexAllowanceBench.RunAsync(allowanceServer, allowanceDatabase);
    return;
}
// The Names tier's bytes per object (docs/search-index.md, Tiers), run by hand: measures only, no checks.
if (args is [IndexNamesBench.Argument, ..])
{
    await IndexNamesBench.RunAsync(args);
    return;
}
// tests/bench/search.bench.ts: measures only, no checks.
if (args is [IndexFileBench.Argument])
{
    IndexFileBench.Run();
    return;
}
// tests/bench/search.bench.ts: measures only, no checks.
if (args is [FindBench.MessagesArgument, var messagesServer, ..])
{
    FindBench.RunMessages(messagesServer, args.Length > 2 ? args[2] : null);
    return;
}
if (args is [FindBench.Argument])
{
    FindBench.Run();
    return;
}
if (args is [RoomPoolBench.Argument])
{
    RoomPoolBench.Run();
    return;
}
if (args is [XlsxExportBench.Argument, ..])
{
    await XlsxExportBench.RunAsync(args);
    return;
}
if (args is [BigQueryFormatBench.Argument, ..])
{
    BigQueryFormatBench.Run(args);
    return;
}
// The pivot benchmark, run by hand (docs/pivot-performance-findings.md): measures only, no checks.
if (args is [PivotBench.Argument, ..])
{
    PivotBench.Run(args);
    return;
}
// The page compression benchmark, run by hand (docs/page-compression-findings.md), one size and shape a process:
// measures only, no checks.
if (args is [PageCompressionBench.Argument, _, _, ..])
{
    PageCompressionBench.Run(args);
    return;
}
// The typed form over SQL Server's own catalog rows, run by hand against a server (read-only SELECTs): measures only.
// Packing at seal, run by hand against a server (docs/page-compression-findings.md): measures only, no checks.
if (args is [SealBench.Argument, var sealServer, ..])
{
    SealBench.Run(sealServer, args.Length > 2 ? int.Parse(args[2], System.Globalization.CultureInfo.InvariantCulture) : 4);
    return;
}

if (args is [TypedFormBench.Argument, var typedServer])
{
    TypedFormBench.Run(typedServer);
    return;
}

// Offline BigQuery read throughput, REST against Storage Read, run by hand (docs/bigquery.md): measures only, no checks.
if (args is [BigQueryExecutionChecks.ReadBenchArgument, ..])
{
    await BigQueryExecutionChecks.ReadBenchAsync(args);
    return;
}

// Head-to-head SSIS Engine vs Windows DTExec benchmark harness, run by hand: measures only, no checks.
if (args is [SsisEngineBench.Argument, ..])
{
    await SsisEngineBench.RunAsync(args);
    return;
}

// How result operations share the worker threads, run by hand (docs/ipc.md): measures only, no checks.
if (args is [FairnessBench.Argument, ..])
{
    FairnessBench.Run(args);
    return;
}

// The object index's fingerprint, listing and post-read check against a large database, run by hand (docs/object-search.md):
// measures only, no checks.
if (args is [IndexVerifyBench.Argument, ..])
{
    IndexVerifyBench.Run(args);
    return;
}

// The result-work benchmark (pivot Distinct Count, Compare Results, distinct value lists), run by hand: measures only.
if (args is [ResultWorkBench.Argument, ..])
{
    ResultWorkBench.Run(args);
    return;
}

// Large-result analysis scaling benchmark (sort and diff wall-clock vs working-memory TOO_LARGE), run by hand: measures only.
if (args is [AnalysisScalingBench.Argument, ..])
{
    AnalysisScalingBench.Run(args);
    return;
}

// A store's close waits up to a second in the product; a starved runner passes that, and the file then keeps its lock or the
// store is given up under whichever check is running. Every host the checks make waits longer; a stuck-close check sets the
// product's limit on its own host. Set once here, before any suite runs beside another.
Varia.Backend.Search.IndexDbHost.LengthenCloseLimitForChecks(TimeSpan.FromSeconds(30));
var passed = 0;
// Every check reads result pages as the product must: through ResultSetBuffer.Body, with the set pinned or leased. A reader
// that forgets the pin fails whichever check reaches it.
Varia.Backend.Results.ResultSetBuffer.RequirePins = true;
var json = new JsonSerializerOptions(JsonSerializerDefaults.Web);
// VARIA_TEST_SLOW_MS=<ms> prints each check reached more than that long after the previous one (to stderr), to find the
// waits that make the run slow (docs/ci.md).
var slowMs = int.TryParse(Environment.GetEnvironmentVariable("VARIA_TEST_SLOW_MS"), out var slow) && slow > 0 ? slow : 0;
var sinceCheck = System.Diagnostics.Stopwatch.StartNew();
void Check(bool condition, string name)
{
    if (slowMs > 0)
    {
        if (sinceCheck.ElapsedMilliseconds > slowMs) Console.Error.WriteLine("Slow check (" + sinceCheck.ElapsedMilliseconds + " ms since the previous one): " + (name.Length > 120 ? name[..120] : name));
        sinceCheck.Restart();
    }
    if (!condition) throw new Exception("FAIL: " + name);
    Interlocked.Increment(ref passed);
}
// CI's live jobs (`--live-group k/n`) run only their share of the live suites (LiveGroups), and no offline checks: Check (ubuntu) runs those.
// The BigQuery engine against the offline fake, reporting every failing check rather than the first (docs/bigquery.md).
if (args is [BackendSafetyChecks.Argument])
{
    await BackendSafetyChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " backend safety checks.");
    return;
}
if (args is [SafetyClassifierChecks.Argument])
{
    await SafetyClassifierChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " safety classifier checks.");
    return;
}
if (args is [ServerLogChecks.Argument])
{
    await ServerLogChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " server error log checks.");
    return;
}
if (args is [DeadlockChecks.Argument])
{
    await DeadlockChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " deadlock checks.");
    return;
}
if (args is [StatementScopeChecks.Argument])
{
    await StatementScopeChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " statement scope checks.");
    return;
}
if (args is [GoogleSqlParserChecks.Argument])
{
    GoogleSqlParserChecks.Run(Check);
    Console.WriteLine("Passed " + passed + " GoogleSQL parser checks.");
    return;
}
if (args is [XlsxWriterChecks.Argument])
{
    await XlsxWriterChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " xlsx writer checks.");
    return;
}
if (args is [SqlFormatCoreChecks.Argument])
{
    await SqlFormatCoreChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " SQL format core checks.");
    return;
}
if (args is [TsqlFormatterChecks.Argument])
{
    await TsqlFormatterChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " T-SQL formatter checks.");
    return;
}
if (args is [BigQueryFormatterChecks.Argument])
{
    await BigQueryFormatterChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " BigQuery formatter checks.");
    return;
}
// The large-script formatter checks with every sweep exhaustive (docs/testing.md): by hand, not in check or CI.
if (args is [BigQueryFormatterLargeScriptChecks.SweepsArgument])
{
    BigQueryFormatterLargeScriptChecks.Run(Check, exhaustive: true);
    Console.WriteLine("Passed " + passed + " exhaustive BigQuery formatter sweep checks.");
    return;
}
if (args is ["--bigquery-parameter-checks"])
{
    await BigQueryParameterChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " BigQuery parameter & requirePartitionFilter checks.");
    return;
}
if (args is ["--bigquery-checks"])
{
    var failed = new System.Collections.Concurrent.ConcurrentQueue<string>();
    void Collect(bool condition, string name) { if (condition) Interlocked.Increment(ref passed); else failed.Enqueue(name); }
    BigQueryCredentialChecks.Run(Collect);
    await BigQueryChecks.RunAsync(Collect);
    await BigQueryExecutionChecks.RunAsync(Collect);
    await BigQuerySessionChecks.RunAsync(Collect);
    await BigQueryExplorerChecks.RunAsync(Collect);
    await BigQueryIndexChecks.RunAsync(Collect);
    await BigQueryJobHistoryChecks.RunAsync(Collect);
    await MultiQueryBigQueryChecks.RunAsync(Collect);
    await BigQueryResultNameChecks.RunAsync(Collect);
    await BigQueryParameterChecks.RunAsync(Collect);
    await BigQueryPlanChecks.RunAsync(Collect);
    await BigQueryCopyChecks.RunAsync(Collect);
    GoogleSqlParserChecks.Run(Collect);
    await BigQueryFormatterChecks.RunAsync(Collect);
    foreach (var name in failed) Console.Error.WriteLine("FAIL: " + name);
    Console.WriteLine("Passed " + passed + " BigQuery checks, failed " + failed.Count + ".");
    Environment.ExitCode = failed.IsEmpty ? 0 : 1;
    return;
}
// The saved index's SQLite engine alone (docs/testing.md), reporting every failing check rather than the first.
if (args is ["--index-db-checks"])
{
    var failed = new System.Collections.Concurrent.ConcurrentQueue<string>();
    void Collect(bool condition, string name) { if (condition) Interlocked.Increment(ref passed); else failed.Enqueue(name); }
    // The bounds on SQLite's process-wide peak first, before other scenarios leave work behind.
    await IndexDbChecks.DamagedMeta(Collect, huge: true);
    await IndexDbChecks.RunAsync(Collect);
    foreach (var name in failed) Console.Error.WriteLine("FAIL: " + name);
    Console.WriteLine("Passed " + passed + " SQLite store checks, failed " + failed.Count + ".");
    Environment.ExitCode = failed.IsEmpty ? 0 : 1;
    return;
}
if (args is ["--sql-language-checks"])
{
    await SqlLanguageChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " SQL language checks.");
    return;
}
if (args is ["--sql-definition-checks"])
{
    await SqlDefinitionChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " SQL definition checks.");
    return;
}
if (args is ["--transaction-checks"])
{
    await TransactionObserverChecks.RunAsync(Check);
    SessionChecks.Run(Check);
    await BigQuerySessionChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " transaction observer and session checks.");
    return;
}
if (args is ["--diff-checks"])
{
    DiffChecks.Run(Check);
    Console.WriteLine("Passed " + passed + " diff checks.");
    return;
}
if (args is ["--seal-packing-checks"])
{
    SealPackingChecks.Run(Check);
    Console.WriteLine("Passed " + passed + " seal packing checks.");
    return;
}
if (args is [SsisCoreChecks.Argument])
{
    SsisCoreChecks.Run(Check);
    Console.WriteLine("Passed " + passed + " SSIS core checks.");
    return;
}
if (args is [SsisCoreAuditChecks.Argument])
{
    await SsisCoreAuditChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " SSIS core audit checks.");
    return;
}
if (args is [SsisWave4AuditChecks.Argument])
{
    await SsisWave4AuditChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS Wave 4 audit checks.");
    return;
}
if (args is [SsisCryptoChecks.Argument])
{
    SsisCryptoChecks.Run(Check);
    Console.WriteLine("Passed " + passed + " SSIS crypto checks.");
    return;
}
if (args is [SsisStudioChecks.Argument])
{
    await SsisStudioChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS Studio checks.");
    return;
}
if (args is [SsisPropertiesChecks.Argument])
{
    await SsisPropertiesChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS properties checks.");
    return;
}
if (args is [SsisStudioPerfChecks.Argument])
{
    await SsisStudioPerfChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS Studio performance & streaming parity checks.");
    return;
}
if (args is [SsisScriptCodecChecks.Argument])
{
    await SsisScriptCodecChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS script codec checks.");
    return;
}
if (args is [SsisExpressionChecks.Argument])
{
    await SsisExpressionChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS expression checks.");
    return;
}
if (args is [SsisScriptLangChecks.Argument])
{
    await SsisScriptLangChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS script language host checks.");
    return;
}
if (args is [SsisLineageChecks.Argument])
{
    await SsisLineageChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS lineage & Data Flow checks.");
    return;
}
if (args is [SsisSchemaPropagationChecks.Argument])
{
    await SsisSchemaPropagationChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS schema propagation checks.");
    return;
}
if (args is [SsisWave3AuditChecks.Argument])
{
    await SsisWave3AuditChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS Wave 3 audit checks.");
    return;
}
if (args is [SsisScriptProxyProtocolChecks.Argument])
{
    await SsisScriptProxyProtocolChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " SSIS script proxy protocol checks.");
    return;
}
if (args is [SsisDeployChecks.Argument])
{
    await SsisDeployChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS deploy & import checks.");
    return;
}
if (args is [SsisLinterChecks.Argument])
{
    await SsisLinterChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS linter & validation stream checks.");
    return;
}
if (args is [SsisLinkedScriptChecks.Argument])
{
    await SsisLinkedScriptChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS linked script checks.");
    return;
}
if (args is [SsisSolutionSearchChecks.Argument])
{
    await SsisSolutionSearchChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS solution search checks.");
    return;
}
if (args is [SsisEnvMatrixChecks.Argument])
{
    await SsisEnvMatrixChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS environment matrix checks.");
    return;
}
if (args is [SsisPerfHistoryChecks.Argument])
{
    await SsisPerfHistoryChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS perf history checks.");
    return;
}
if (args is [SsisBlueprintChecks.Argument])
{
    await SsisBlueprintChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS blueprint checks.");
    return;
}
if (args is [SsisPortabilityChecks.Argument])
{
    await SsisPortabilityChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS portability checks.");
    return;
}
if (args is [SsisEngineControlFlowChecks.Argument])
{
    await SsisEngineControlFlowChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " SSIS engine Control Flow checks.");
    return;
}
if (args is [SsisEngineDataFlowChecks.Argument])
{
    await SsisEngineDataFlowChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " SSIS engine Data Flow checks.");
    return;
}
if (args is [SsisEngineAuditSecurityChecks.Argument])
{
    await SsisEngineAuditSecurityChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " SSIS engine audit security checks.");
    return;
}
if (args is [SsisEngineParityLiveChecks.Argument])
{
    await SsisEngineParityLiveChecks.RunStandaloneAsync(Check);
    Console.WriteLine("Passed " + passed + " SSIS engine parity checks.");
    return;
}
if (args is [SsisRunnerChecks.Argument])
{
    await SsisRunnerChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " SSIS runner checks.");
    return;
}
if (args is [SsisDtsFacadeChecks.Argument])
{
    await SsisDtsFacadeChecks.RunAsync(Check, json);
    Console.WriteLine("Passed " + passed + " SSIS DtsFacade & plugin store checks.");
    return;
}
if (args is [IndexBuildLimitChecks.Argument])
{
    await IndexBuildLimitChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " index build limit checks.");
    return;
}
if (args is [IndexCacheCoreChecks.Argument])
{
    await IndexCacheCoreChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " index cache core checks.");
    return;
}
if (args is [IndexRebuildsChecks.Argument])
{
    await IndexRebuildsChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " index rebuilds checks.");
    return;
}
if (args is [IndexStubLookupChecks.Argument])
{
    await IndexStubLookupChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " index stub lookup checks.");
    return;
}
if (args is [IndexK19Checks.Argument])
{
    await IndexK19Checks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " index K19 checks.");
    return;
}
if (args is [IndexStoreCopiesChecks.Argument])
{
    await IndexStoreCopiesChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " index store copies checks.");
    return;
}
if (args is [IndexAccountingAdmissionChecks.Argument])
{
    await IndexAccountingAdmissionChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " index accounting and admission checks.");
    return;
}
if (args is [IndexChangedChecks.Argument])
{
    await IndexChangedChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " explorer.index.changed checks.");
    return;
}
if (args is [ColdSearchChecks.Argument])
{
    await ColdSearchChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " cold search checks.");
    return;
}
if (args is [IndexEditorLookupChecks.Argument])
{
    await IndexEditorLookupChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " index editor lookup checks.");
    return;
}
if (args is [IndexReloadTierChecks.Argument])
{
    await IndexReloadTierChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " index reload tier checks.");
    return;
}
if (args is [IndexBuildLimitChecks.BenchArgument])
{
    await IndexBuildLimitChecks.BenchBatchAsync();
    return;
}
if (args is ["--index-store-checks"])
{
    await IndexStoreChecks.NativeBoundsAsync(Check);
    await IndexStoreChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " index store checks.");
    return;
}
if (args is ["--bigquery-reload-checks"])
{
    await BigQueryReloadChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " BigQuery reload checks.");
    return;
}
if (args is ["--freshness-checks"])
{
    await FreshnessChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " freshness checks.");
    return;
}
if (args is ["--sql-reload-checks"])
{
    await SqlReloadChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " SQL Server reload checks.");
    return;
}
if (args is [IndexUnitCodecChecks.Argument])
{
    await IndexUnitCodecChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " index codec checks.");
    return;
}
// The Definitions block format against stored PackedText frames (docs/search-index.md, Sections and blocks), run by hand: measures only.
if (args is [IndexUnitCodecBench.Argument])
{
    IndexUnitCodecBench.Run();
    return;
}
if (args is ["--index-file-checks"])
{
    await IndexFileChecks.RunAsync(Check);
    await IndexTierChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " index file and tier checks.");
    return;
}
// Writes the index file format's committed files (Fixtures/IndexFile) for the current format version: only when it changes.
if (args is [IndexFileChecks.GoldensArgument, var goldenFolder])
{
    await IndexFileChecks.WriteGoldens(goldenFolder);
    return;
}
if (args is ["--result-name-checks"])
{
    await ResultNameChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " result name checks.");
    return;
}
if (args is ["--network-checks"])
{
    await NetworkChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " network checks.");
    return;
}
if (args is ["--bigquery-result-name-checks"])
{
    await BigQueryResultNameChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " BigQuery result name checks.");
    return;
}
// BigQuery against the emulator VARIA_TEST_BIGQUERY_ENDPOINT names (CI: live group 1, docs/ci.md); never a real project.
if (args is ["--bigquery-emulator-live"])
{
    await BigQueryEmulatorLiveChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " BigQuery emulator checks.");
    return;
}
// The guarded real-project checks (docs/testing.md, Real BigQuery project): bills the project VARIA_TEST_BIGQUERY_PROJECT
// names, only with VARIA_TEST_BIGQUERY_CONFIRM repeating it; run by hand, never in CI or a live group.
if (args is [BigQueryRealProjectChecks.Argument])
{
    await BigQueryRealProjectChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " BigQuery real-project checks.");
    return;
}
if (args is ["--sql-language-live"])
{
    await SqlLanguageLiveChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " live SQL language checks.");
    return;
}
if (args is ["--sql-language-diagnostic-checks"])
{
    await SqlLanguageDiagnosticChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " SQL diagnostic checks.");
    return;
}
if (args is ["--sql-completion-checks"])
{
    await SqlCompletionChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " SQL completion checks.");
    return;
}
if (args is ["--tsql-completion-checks"])
{
    await TsqlCompletionChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " T-SQL ScriptDom completion & hover checks.");
    return;
}
if (args is ["--tsql-diagnostic-checks"])
{
    await TsqlDiagnosticChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " T-SQL ScriptDom diagnostic checks.");
    return;
}
if (args is ["--connection-principal-checks"])
{
    await ConnectionPrincipalChecks.RunAsync(Check);
    await EntraChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " connection principal and Entra checks.");
    return;
}
if (args is ["--authentication-catalog-checks"])
{
    await ScriptingChecks.RunAsync(Check);
    await ActionChecks.RunAsync(Check);
    await SsisChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " scripting, action and SSIS authentication catalog checks.");
    return;
}
if (args is ["--query-store-checks"])
{
    await QueryStoreChecks.RunAsync(Check);
    Console.WriteLine("Passed " + passed + " Query Store checks.");
    return;
}
var liveGroup = LiveGroups.Parse(args);
// Focused SQL Server lanes: their scratch and permission checks are required, never an offline-only or skipped success.
if (args is [var lane and ("--activity-actions-live" or "--explorer-status-live" or "--server-files-live" or "--seams-live" or "--new-database-live" or "--action-progress-live" or "--attach-live" or "--restore-live" or "--logins-live" or "--login-listing-live" or "--database-state-live" or "--delete-live" or "--detach-live" or "--rename-database-live" or "--login-actions-live" or "--login-delete-live" or "--login-properties-live" or "--securables-live" or "--login-kinds-live")])
{
    var focusedServer = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SERVER");
    if (string.IsNullOrWhiteSpace(focusedServer)) throw new Exception(lane + " requires VARIA_TEST_SQL_SERVER.");
    if (Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SCRATCH") != "1") throw new Exception(lane + " requires VARIA_TEST_SQL_SCRATCH=1.");
    var focusedUser = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_USER");
    var focusedPassword = string.IsNullOrWhiteSpace(focusedUser) ? null
        : Environment.GetEnvironmentVariable("VARIA_TEST_SQL_PASSWORD") ?? throw new Exception("VARIA_TEST_SQL_PASSWORD is required when VARIA_TEST_SQL_USER is set.");
    ConnectOptions FocusedLive(string database) => focusedPassword is null
        ? new(focusedServer, database, "windows", null, null, true)
        : new(focusedServer, database, "sql", focusedUser, focusedPassword, true);
    using var focusedService = new SqlService();
    var focusedInfo = (ConnectionInfo)await focusedService.DispatchAsync("connections.connect", JsonSerializer.SerializeToElement(FocusedLive("master"), json), json);
    try
    {
        if (lane == "--rename-database-live")
        {
            await RenameDatabaseLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json);
            Console.WriteLine("Passed " + passed + " focused database rename checks.");
        }
        else if (lane == "--detach-live")
        {
            await DetachLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json);
            Console.WriteLine("Passed " + passed + " focused Detach Database checks.");
        }
        else if (lane == "--delete-live")
        {
            await using var deleteScratch = ScratchDatabase.Bare(async (text, database) =>
            {
                var id = Guid.NewGuid().ToString();
                try
                {
                    var result = (QueryResult)await focusedService.DispatchAsync("query.execute", JsonSerializer.SerializeToElement(
                        new QueryArgs(focusedInfo.Id, id, database, text, Guid.NewGuid().ToString(), 100_000, 300, StopOnError: true), json), json);
                    return new(result.Status, result.Error?.Message, [.. result.ResultSets.Select(set => LiveResultChecks.RowsOf(focusedService.Results, set))]);
                }
                finally { await focusedService.DispatchAsync("query.session.close", JsonSerializer.SerializeToElement(new SessionArgs(id), json), json); }
            });
            await ActionLiveChecks.DeleteParityAsync(Check, focusedService, focusedInfo, FocusedLive("master"), json, deleteScratch, requirePermissionChecks: true);
            Console.WriteLine("Passed " + passed + " focused Delete parity checks.");
        }
        else if (lane == "--database-state-live")
        {
            await DatabaseStateLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json);
            Console.WriteLine("Passed " + passed + " focused Take Offline and Bring Online checks.");
        }
        else if (lane == "--seams-live")
        {
            await SeamLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json);
            Console.WriteLine("Passed " + passed + " focused wave 5 seam checks.");
        }
        else if (lane == "--action-progress-live")
        {
            await ActionProgressLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json);
            Console.WriteLine("Passed " + passed + " focused action progress checks.");
        }
        else if (lane == "--logins-live")
        {
            await LoginLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json, required: true);
            Console.WriteLine("Passed " + passed + " focused New Login checks.");
        }
        else if (lane == "--login-listing-live")
        {
            await LoginListingLiveChecks.RunAsync(Check, focusedService, focusedInfo, json);
            Console.WriteLine("Passed " + passed + " focused Logins listing checks.");
        }
        else if (lane == "--login-actions-live")
        {
            await LoginActionLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json);
            await UnlockLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json);
            Console.WriteLine("Passed " + passed + " focused login action checks.");
        }
        else if (lane == "--login-delete-live")
        {
            await LoginDeleteLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json, required: true);
            Console.WriteLine("Passed " + passed + " focused login Delete checks.");
        }
        else if (lane == "--login-properties-live")
        {
            await LoginPropertiesLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json, required: true);
            Console.WriteLine("Passed " + passed + " focused Login Properties checks.");
        }
        else if (lane == "--login-kinds-live")
        {
            await LoginKindsLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json, required: true);
            Console.WriteLine("Passed " + passed + " focused New Login kind checks.");
        }
        else if (lane == "--securables-live")
        {
            await SecurablesLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json, required: true);
            Console.WriteLine("Passed " + passed + " focused Securables checks.");
        }
        else if (lane == "--explorer-status-live")
        {
            await ExplorerStatusLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json);
            Console.WriteLine("Passed " + passed + " focused Object Explorer status checks.");
        }
        else if (lane == "--new-database-live")
        {
            await NewDatabaseLiveChecks.RunAsync(Check, focusedService, focusedInfo, json);
            Console.WriteLine("Passed " + passed + " focused New Database checks.");
        }
        else if (lane == "--restore-live")
        {
            await RestoreLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json);
            Console.WriteLine("Passed " + passed + " focused Restore Database checks.");
        }
        else if (lane == "--server-files-live")
        {
            await ServerFilesLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json);
            Console.WriteLine("Passed " + passed + " focused server file picker checks.");
        }
        else if (lane == "--attach-live")
        {
            await AttachLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json);
            Console.WriteLine("Passed " + passed + " focused Attach Databases checks.");
        }
        else
        {
            await ActivityActionLiveChecks.RunAsync(Check, focusedService, focusedInfo, FocusedLive, json, requirePermissionChecks: true);
            Console.WriteLine("Passed " + passed + " focused Activity Monitor session action checks.");
        }
    }
    finally { await focusedService.DispatchAsync("connections.disconnect", JsonSerializer.SerializeToElement(new ConnectionArgs(focusedInfo.Id), json), json); }
    return;
}
if (liveGroup is null)
{
    void Invalid(string sql, string name)
    {
        try { SqlScript.Parse(sql); throw new Exception("Accepted invalid script: " + name); }
        catch (RequestException error) { Check(error.Code == "INVALID_SCRIPT", name); }
    }

    var batches = SqlScript.Parse("SELECT 1;\r\ngo\r\nSELECT 2;\r\nGo 3 -- repeat\r\n");
    Check(batches.Count == 2 && batches[0].RepeatCount == 1 && batches[1].RepeatCount == 3, "case insensitive GO and repetition");
    Check(batches[0].StartLine == 1 && batches[1].StartLine == 3, "source line offsets retained");
    Check(batches.All(batch => batch.SourceLinesSafe), "ordinary SQL batches retain navigable source lines");
    foreach (var sql in new[] { "SELECT 1;", ";WITH x AS (SELECT 1 AS id) SELECT * FROM x;", "-- EXEC sp_executesql\n/* nested /* EXECUTE */ comment */\nSELECT N'EXECUTE sp_executesql', [EXEC], \"EXECUTE\";",
        "DECLARE @exec nvarchar(20) = N'sp_executesql';\nSELECT @exec;", "SELECT N'first\nEXEC sys.sp_executesql\nlast';" })
        Check(SqlScript.Parse(sql).Single().SourceLinesSafe, "comments, strings, quoted names and similarly named variables do not suppress source navigation");
    foreach (var sql in new[] { "SELECT 1;\n\nEXEC sys.sp_executesql N'SELECT 1/0';", "eXeCuTe(N'SELECT 1/0');", "BEGIN\nIF 1 = 1 EXEC dbo.p;\nEND;",
        "sys.sp_executesql N'SELECT 1/0';", "[sys].[sp_executesql] N'SELECT 1/0';", "\"sys\".\"sp_executesql\" N'SELECT 1/0';", "dbo.userProcedure;", "[dbo].[userProcedure];", "userProcedure;", "Get;", "@returnCode = dbo.userProcedure;" })
        Check(!SqlScript.Parse(sql).Single().SourceLinesSafe, "explicit or implicit procedure and dynamic batches have no assumed outer source line");
    var scopedLines = SqlScript.Parse("EXEC(N'SELECT 1/0');\nGO 2\n/* EXEC */\nSELECT N'EXEC';", 12);
    Check(!scopedLines[0].SourceLinesSafe && scopedLines[0].RepeatCount == 2 && scopedLines[1].SourceLinesSafe && scopedLines[1].StartLine == 3
        && QueryMessages.ScriptLine(12, scopedLines[1].StartLine, 2) == 15, "GO resets source safety without changing repetition or selection line offsets");
    Check(!batches[0].Sql.Contains("go") && !batches[1].Sql.Contains("Go 3") && batches[1].Sql == "SELECT 2;\r\n", "GO commands removed");
    var modules = SqlScript.Parse("SELECT 1;\nGO\n\nCREATE PROC p AS SELECT 1;\r\nGO\r\nCREATE VIEW v AS SELECT 1 AS a;\nGO -- end\nSELECT 2;");
    Check(modules.Count == 4 && modules[1].Sql == "\nCREATE PROC p AS SELECT 1;\r\n" && modules[1].StartLine == 3 && modules[2].Sql == "CREATE VIEW v AS SELECT 1 AS a;\n" && modules[2].StartLine == 6
        && modules[3].Sql == " -- end\nSELECT 2;" && modules[3].StartLine == 7,
        "a bare GO line ends with its line break, so a scripted module comes back without a leading blank line");
    Check(SqlScript.Parse("GO\n-- empty\nGO\nSELECT 1;\nGO\nGO").Count == 1, "ignore empty batches");
    Check(SqlScript.Parse("-- GO\n/* GO */\n").Count == 0, "ignore comments only");
    // A stale reused mask makes the GO line invalid, so a rejection fails this check rather than ending the run.
    List<SqlBatch>? maskedLines = null;
    try { maskedLines = SqlScript.Parse("SELECT 1234567890;\n-- EXECUTE hidden\nGO /* repeat */ 2\n\n-- SELECT 0\nSELECT 'GO';"); }
    catch (RequestException) { }
    Check(maskedLines is [{ RepeatCount: 2, SourceLinesSafe: true }, { StartLine: 4, SourceLinesSafe: true }]
        && maskedLines[1].Sql == "\n-- SELECT 0\nSELECT 'GO';", "masked characters and shorter lines never inherit a prior line's tokens");
    var manyLines = string.Concat(Enumerable.Range(0, 8000).Select(i => i % 3 == 0 ? $"-- comment {i}\n" : i % 3 == 1 ? $"SELECT N'text {i}', [name {i}] /* note */ FROM dbo.T{i};\n" : $"WHERE x = {i};\n"));
    var parseAllocated = IdentityChecks.LeastAllocated(() => SqlScript.Parse(manyLines)).Allocated;
    Check(parseAllocated < 64 * 1024, $"splitting an 8,000-line batch reuses one masked line buffer ({parseAllocated:N0} bytes allocated)");
    foreach (var literal in new[] { "'first\nGO\nlast'", "N'it''s\nGO 3\ntext'", "[name\nGO\n]]end]", "\"name\nGO\n\"\"end\"" })
        Check(SqlScript.Parse("SELECT " + literal + ";\nGO\nSELECT 2;").Count == 2, "quoted GO is not a separator: " + literal[0]);
    Check(SqlScript.Parse("SELECT 1;\n/* nested /* GO */\nGO\n*/\nGO\nSELECT 2;").Count == 2, "nested block comments");
    batches = SqlScript.Parse("SELECT 1; /* before\n*/ GO /* after\nGO\n*/\nSELECT 2;");
    Check(batches.Count == 2 && batches[0].Sql.EndsWith("*/ ") && batches[1].Sql.Contains("/* after"), "comments spanning delimiter lines remain balanced");
    Check(SqlScript.Parse("SELECT 1;\nGO /* count */ 2 /* trailing */\nSELECT 2;")[0].RepeatCount == 2, "comments between delimiter tokens");
    Check(SqlScript.Parse("SELECT 'GO'; SELECT [GO]; -- GO\nGO\nSELECT 2;").Count == 2, "inline identifiers and strings");
    Check(SqlScript.Parse("SELECT 1;\nGOTO label;\nGO2;\nlabel: SELECT 2;").Count == 1, "GO prefixes are not delimiters");
    batches = SqlScript.Parse("SELECT 1;\nGO:\n  go: SELECT 2;\nGOTO GO;\nGO\nSELECT 3;");
    Check(batches.Count == 2 && batches[0].Sql == "SELECT 1;\nGO:\n  go: SELECT 2;\nGOTO GO;\n" && batches[0].RepeatCount == 1,
        "GO: at the start of a line is a label in the batch, as sqlcmd reads it, not a delimiter");
    Check(SqlScript.Parse("SELECT 1;\nGO::\nGO\nSELECT 2;").Count == 2, "GO:: is T-SQL for the server to judge, as sqlcmd sends it, not a delimiter");
    foreach (var go in new[] { "GO :", "GO/* c */:", "GO;", "GO 0", "GO -1", "GO +2", "GO 2.5", "GO 1001", "GO 999999999999999", "GO 2 SELECT 2", "GO '2'" }) Invalid("SELECT 1;\n" + go, go);
    Invalid(string.Concat(Enumerable.Repeat("SELECT 1;\nGO 1000\n", 2)), "total repetition budget");
    Invalid("SELECT 1;\nGO\n:r file.sql", "SQLCMD include rejected before executing anything");
    Invalid("!! echo command", "shell escape rejected");
    Invalid("SELECT 1;\n  :setvar name value", "an indented SQLCMD command is rejected");
    batches = SqlScript.Parse("SELECT *\nFROM\n::fn_helpcollations();\nGO\nSELECT geography\n::Point(1, 2, 4326);");
    Check(batches.Count == 2 && batches[0].Sql.Contains("::fn_helpcollations") && batches[1].Sql.Contains("::Point"), "a line starting with :: is T-SQL, not a SQLCMD command");
    Invalid("SELECT 'unfinished", "unterminated literal");
    Invalid("SELECT 1; /* unfinished", "unterminated comment");
    try { SqlScript.Parse("SELECT 1;\nGO 0", 20); throw new Exception("Invalid selection accepted"); }
    catch (RequestException error) { Check(error.Message.Contains("Line 21:"), "preflight errors include selected-text line offsets"); }
    var messages = new QueryMessages();
    Check(QueryMessages.ScriptLine(12, 4, 2) == 16 && QueryMessages.ScriptLine(1, 1, 1) == 1,
        "error locations combine selection, GO batch and SQL Server line offsets");
    Check(QueryMessages.ScriptLine(1, 1, 2, "dbo.FailedProcedure") is null && QueryMessages.ScriptLine(1, 1, 0) is null
        && QueryMessages.ScriptLine(0, 1, 1) is null && QueryMessages.ScriptLine(int.MaxValue, int.MaxValue, int.MaxValue) is null,
        "procedure-relative, missing and overflowing error locations never navigate into the submitted query");
    messages.Add("SQL error", MessageKind.Error, 16);
    messages.Add("informational", MessageKind.Info, 16);
    messages.Add("unlocated error", MessageKind.Error, 0);
    Check(messages.Snapshot()[0].Line == 16 && messages.Snapshot()[1].Line is null && messages.Snapshot()[2].Line is null,
        "only located SQL errors carry a positive source line in stored and streamed Messages");
    messages = new QueryMessages();
    messages.Add(new string('x', 1_000_001));
    Check(messages.Truncated && messages.Snapshot()[0].Text.Length == QueryMessages.MaxEntryCharacters && messages.Snapshot().Last().Text.Contains("truncated"), "single-entry message text budget is explicit");
    messages = new QueryMessages();
    for (var i = 0; i < QueryMessages.MaxMessages + 1; i++) messages.Add("message");
    Check(messages.Truncated && messages.Snapshot().Count == QueryMessages.MaxMessages + 1, "message count budget (20,000) is explicit");
    for (var i = 0; i < 25; i++) messages.Add("Msg 50000, Level 16, State 1, Line 1\n" + new string('e', 20_000), MessageKind.Error);
    messages.Add("printed later");
    var late = messages.Snapshot();
    Check(late.Count == QueryMessages.MaxMessages + 1 + QueryMessages.MaxLateErrors && late[QueryMessages.MaxMessages].Text.StartsWith("Messages were truncated") && late.Skip(QueryMessages.MaxMessages + 1).All(entry => entry.Kind == "error" && entry.Text.Length == 16_384),
        "after the 20,000 message cap, up to 20 errors are still kept (cut at 16,384 characters), after the truncation note");
    var loss = SqlService.ExecutionMessages(messages, sessionDropped: true);
    Check(loss.Count == late.Count + 1 && loss[^1] == new MessageEntry(SqlService.SessionDropped, QueryMessages.Error)
        && SqlService.ExecutionMessages(messages, sessionDropped: false).Count == late.Count,
        "losing the session is reported once even after exhausting the reserved late-error budget");
    // Multi-byte Unicode respects the 4 MiB wire byte budget without splitting UTF-16 surrogate pairs, and keeps the encoded summary well below 16 MiB.
    messages = new QueryMessages();
    var emojiChunk = string.Concat(Enumerable.Repeat("😀", 100_000)); // 200,000 UTF-16 chars, 400,000 UTF-8 bytes
    for (var i = 0; i < 15; i++) messages.Add(emojiChunk);
    messages.Add("Msg 50000, Level 16, State 1, Line 1\nFinal error after Unicode flood.", MessageKind.Error, 1);
    var unicodeSnap = messages.Snapshot();
    var unicodeWire = Varia.Backend.Protocol.JsonBridge.Encode(new { Messages = unicodeSnap }, json).Length;
    var noSplitSurrogates = unicodeSnap.All(entry => entry.Text.Length == 0 || (!char.IsHighSurrogate(entry.Text[^1]) && !char.IsLowSurrogate(entry.Text[0])));
    Check(messages.Truncated && noSplitSurrogates && unicodeWire < 6 * 1024 * 1024 && unicodeSnap.Any(entry => entry.Kind == "error" && entry.Line == 1),
        $"UTF-8 wire byte budget bounds multi-byte Unicode messages cleanly without splitting surrogates ({unicodeWire / 1024} KiB)");
    // QueryEventSink chunks >1,000 messages into <=MaxEventMessages batches under EventBody (256 KiB) and skips oversized single entries safely.
    var emittedEvents = new List<byte[]>();
    using (var sink = new Varia.Backend.Results.QueryEventSink((body, _) => emittedEvents.Add(Varia.Backend.Protocol.JsonBridge.Encode(body, json))))
    {
        var streamed = new QueryMessages(sink.Message);
        for (var i = 0; i < 2_500; i++) streamed.Add($"line {i}", MessageKind.Print);
        streamed.Add(new string('z', 250_000), MessageKind.Info);
    }
    Check(emittedEvents.Count >= 3 && emittedEvents.All(frame => frame.Length <= Varia.Backend.Protocol.ProtocolLimits.EventBody),
        $"QueryEventSink chunks large message streams into bounded EVENT frames (<= 256 KiB; {emittedEvents.Count} frames, max {emittedEvents.Max(f => f.Length)} B)");
    var worstCaseEntry = new MessageEntry("Msg 50000, Level 16, State 1, Line 123456\nDivide by zero error.", QueryMessages.Error, 123_456, new string('k', 64), "sqlserver");
    var encodedWorstCase = Varia.Backend.Protocol.JsonBridge.Encode(worstCaseEntry, json).Length;
    Check(encodedWorstCase <= QueryMessages.EstimateWireBytes(worstCaseEntry),
        $"EstimateWireBytes ({QueryMessages.EstimateWireBytes(worstCaseEntry)} B) is a conservative upper bound for encoded multi-server error entries ({encodedWorstCase} B)");
    messages = new QueryMessages();
    messages.Add("(1 row affected)");
    messages.Add("printed", MessageKind.Print);
    messages.Add("Warning: Null value is eliminated by an aggregate or other SET operation.", MessageKind.Server);
    messages.Add("Msg 1", MessageKind.Error);
    Check(messages.Snapshot().Select(entry => entry.Kind).SequenceEqual(["info", "print", "server", "error"]), "messages carry their kind: Varia's lines, what the script printed, SQL Server's other messages, errors");
    Check(SqlService.InformationalKind(0) == MessageKind.Print && SqlService.InformationalKind(50000) == MessageKind.Print && SqlService.InformationalKind(50001) == MessageKind.Print
        && SqlService.InformationalKind(8153) == MessageKind.Server && SqlService.InformationalKind(3612) == MessageKind.Server && SqlService.InformationalKind(15477) == MessageKind.Server,
        "PRINT (0) and RAISERROR (50000 and user messages) are print; engine warnings, STATISTICS and sp_rename's caution are server");
    var stored = new List<MessageEntry>();
    messages = new QueryMessages(stored.Add);
    messages.Add("printed");
    messages.Add("Msg 8134, Level 16, State 1, Line 1\nDivide by zero error encountered.", MessageKind.Error);
    messages.Add("(1 row affected)");
    Check(messages.Snapshot().Select(entry => entry.Kind).SequenceEqual(["info", "error", "info"]) && stored.SequenceEqual(messages.Snapshot()),
        "messages keep their kinds and order, and each is reported as it is stored");
    var settings = new ConnectOptions("localhost", "", "sql", "reader", "private-marker", true, "strict", "db.example", Advanced: new(
        CommandTimeout: 0, ConnectTimeout: 12, MultipleActiveResultSets: true, NetworkProtocol: "tcp", PacketSize: 8192,
        ConnectRetryCount: 2, ConnectRetryInterval: 3, ApplicationName: "Test Workbench", WorkstationId: "workstation",
        ApplicationIntent: "ReadOnly", IpAddressPreference: "IPv6First", MultiSubnetFailover: true, ServerSpn: "MSSQLSvc/db.example"));
    var builder = ConnectionSettings.Build(settings);
    Check(builder.DataSource == "tcp:localhost" && builder.InitialCatalog == "", "network protocol and login default database map to provider");
    Check(builder.Encrypt.ToString() == "Strict" && !builder.TrustServerCertificate && builder.HostNameInCertificate == "db.example", "strict encryption ignores trust override and preserves certificate hostname");
    Check(builder.CommandTimeout == 0 && builder.ConnectTimeout == 12 && builder.MultipleActiveResultSets && builder.PacketSize == 8192, "common and advanced properties map to provider");
    Check(builder.ConnectRetryCount == 2 && builder.ConnectRetryInterval == 3 && builder.ApplicationIntent.ToString() == "ReadOnly" && builder.IPAddressPreference.ToString() == "IPv6First", "retry, intent, and address preference map to provider");
    Check(builder.MultiSubnetFailover && builder.ServerSPN == "MSSQLSvc/db.example" && !builder.PersistSecurityInfo, "routing and security properties map to provider");
    Check(!JsonSerializer.Serialize(ConnectionSettings.Preview(settings)).Contains("private-marker"), "connection preview never contains a password");
    builder = ConnectionSettings.Build(settings with { Authentication = "windows", Encrypt = "mandatory", Advanced = new(ColumnEncryption: true, SecureEnclaves: true, AttestationProtocol: "None") });
    Check(builder.ColumnEncryptionSetting.ToString() == "Enabled" && builder.AttestationProtocol.ToString() == "None" && builder.Password == "", "enclaves and Windows authentication map without SQL credentials");
    builder = ConnectionSettings.Build(settings with { Environment = new string('P', 32) });
    Check(!builder.ConnectionString.Contains("PPPP"), "a connection's environment label is accepted up to 32 characters and never reaches the connection string");
    builder = ConnectionSettings.Build(settings with { Environment = "  " + new string('P', 32) + "  " });
    Check(!builder.ConnectionString.Contains("PPPP"), "backend measures an environment label after trimming, as main does");
    foreach (var (environment, problem) in new[] { (new string('P', 33), "over 32 characters"), (" ", "that is blank"), ("PROD\u0007", "with a control character"),
        ("PR\u202eOD", "with a bidirectional override"), ("PR\u200bOD", "with a zero-width space"), ("PR\u2028OD", "with a line separator"), ("PR\u2029OD", "with a paragraph separator"), ("PR\U000E0041OD", "with a tag character") })
    {
        try { ConnectionSettings.Build(settings with { Environment = environment }); throw new Exception("Invalid environment accepted"); }
        catch (RequestException error) { Check(error.Code == "INVALID_PARAMS", "backend rejects an environment label " + problem); }
    }
    try { ConnectionSettings.Build(settings with { Advanced = new(PacketSize: 1) }); throw new Exception("Invalid packet size accepted"); }
    catch (RequestException error) { Check(error.Code == "INVALID_PARAMS", "backend rejects invalid advanced ranges"); }
    try { ConnectionSettings.Build(settings with { Advanced = new(ColumnEncryption: true, SecureEnclaves: true, AttestationProtocol: "HGS") }); throw new Exception("Missing attestation URL accepted"); }
    catch (RequestException error) { Check(error.Code == "INVALID_PARAMS", "HGS requires an attestation URL"); }
    // The offline suites, timed (OfflineSuites: weights, lanes and the suites that must run alone).
    static Func<Task> Sync(Action run) => () => { run(); return Task.CompletedTask; };
    (string Name, Func<Task> Run)[] offlineSuites = [
        ("SqlLanguage", () => SqlLanguageChecks.RunAsync(Check)),
        ("QueryHints", () => QueryHintChecks.RunAsync(Check)),
        ("TsqlQueryHints", () => TsqlQueryHintChecks.RunAsync(Check)),
        ("DescribeOutput", () => DescribeOutputChecks.RunAsync(Check)),
        ("SqlDefinition", () => SqlDefinitionChecks.RunAsync(Check)),
        ("SqlLanguageDiagnostics", () => SqlLanguageDiagnosticChecks.RunAsync(Check)),
        ("SqlCompletion", () => SqlCompletionChecks.RunAsync(Check)),
        ("TsqlCompletion", () => TsqlCompletionChecks.RunAsync(Check)),
        ("TsqlDiagnostic", () => TsqlDiagnosticChecks.RunAsync(Check)),
        ("Protocol", Sync(() => ProtocolChecks.Run(Check))),
        ("Page", Sync(() => PageChecks.Run(Check))),
        ("Host", Sync(() => HostChecks.Run(Check))),
        ("Live", () => LiveChecks.RunAsync(Check)),
        ("LiveScheduler", () => LiveSchedulerChecks.RunAsync(Check)),
        ("LiveTable", () => LiveTableChecks.RunAsync(Check)),
        ("ConnectionFailure", () => ConnectionFailureChecks.RunAsync(Check)),
        ("ConnectionFailure.Identity", () => ConnectionFailureChecks.IdentityAsync(Check)),
        ("Session", Sync(() => SessionChecks.Run(Check))),
        ("SessionDisconnect", Sync(() => SessionChecks.DisconnectDuringSessionOpen(Check))),
        ("TransactionObserver", () => TransactionObserverChecks.RunAsync(Check)),
        ("Plan", Sync(() => { PlanChecks.Run(Check); ActualPlanRecoveryChecks.Run(Check); })),
        ("EstimatedPlan", Sync(() => EstimatedPlanChecks.Run(Check))),
        ("QueryParse", () => QueryParseChecks.RunOfflineAsync(Check)),
        ("ResultName", () => ResultNameChecks.RunAsync(Check)),
        ("ClientStatistics", Sync(() => ClientStatisticsChecks.Run(Check))),
        ("Entra", () => EntraChecks.RunAsync(Check)),
        ("Network", () => NetworkChecks.RunAsync(Check)),
        ("ConnectionPrincipal", () => ConnectionPrincipalChecks.RunAsync(Check)),
        ("OwnSession", () => OwnSessionChecks.RunAsync(Check)),
        ("Store", Sync(() => StoreChecks.Run(Check))),
        ("View", Sync(() => ViewChecks.Run(Check))),
        ("WorkerGate", Sync(() => WorkerGateChecks.Run(Check))),
        ("Filter", Sync(() => FilterChecks.Run(Check))),
        ("Identity", Sync(() => IdentityChecks.Run(Check))),
        ("Diff", Sync(() => DiffChecks.Run(Check))),
        ("ResultSearch", Sync(() => ResultSearchChecks.Run(Check))),
        ("SearchFold", Sync(() => SearchFoldChecks.Run(Check))),
        ("SearchNarrowing", Sync(() => SearchNarrowingChecks.Run(Check))),
        ("PageFilter", Sync(() => PageFilterChecks.Run(Check))),
        ("Profile", Sync(() => ProfileChecks.Run(Check))),
        ("SelectionStats", Sync(() => SelectionStatsChecks.Run(Check))),
        ("SortKind", Sync(() => SortKindChecks.Run(Check))),
        ("Provider", () => ProviderChecks.RunAsync(Check)),
        ("BigQuery", () => BigQueryChecks.RunAsync(Check)),
        ("BigQueryCredential", () => { BigQueryCredentialChecks.Run(Check); return Task.CompletedTask; }),
        ("BigQueryRealProjectGuard", () => { BigQueryRealProjectChecks.RunOffline(Check); return Task.CompletedTask; }),
        ("BigQueryExecution.Core", () => BigQueryExecutionChecks.RunCoreAsync(Check)),
        ("BigQueryExecution.Residence", () => BigQueryExecutionChecks.RunResidenceAsync(Check)),
        ("BigQueryExecution.ViewsCopySave", () => BigQueryExecutionChecks.RunViewsCopySaveAsync(Check)),
        ("BigQueryExecution.Storage", () => BigQueryExecutionChecks.RunStorageAsync(Check)),
        ("BigQuerySession", () => BigQuerySessionChecks.RunAsync(Check)),
        ("BigQueryExplorer", () => BigQueryExplorerChecks.RunAsync(Check)),
        ("BigQueryIndex", () => BigQueryIndexChecks.RunAsync(Check)),
        ("BigQueryParameter", () => BigQueryParameterChecks.RunAsync(Check)),
        ("BigQueryPlan", () => BigQueryPlanChecks.RunAsync(Check)),
        ("BigQueryCopy", () => BigQueryCopyChecks.RunAsync(Check)),
        ("BigQueryJobHistory", () => BigQueryJobHistoryChecks.RunAsync(Check)),
        ("BigQueryResultName", () => BigQueryResultNameChecks.RunAsync(Check)),
        ("GoogleSqlParser", Sync(() => GoogleSqlParserChecks.Run(Check))),
        ("Pivot", Sync(() => PivotChecks.Run(Check))),
        ("Distinct", Sync(() => DistinctChecks.Run(Check))),
        ("FloatExact", Sync(() => FloatExactChecks.Run(Check))),
        ("OperationProgress", Sync(() => OperationProgressChecks.Run(Check))),
        ("ParallelResult", Sync(() => ParallelResultChecks.Run(Check))),
        ("Visibility", Sync(() => VisibilityChecks.Run(Check))),
        ("CellLength", Sync(() => CellLengthChecks.Run(Check))),
        ("Packing", Sync(() => PackingChecks.Run(Check))),
        ("TypedForm", Sync(() => TypedFormChecks.Run(Check))),
        ("RoomPool", Sync(() => RoomPoolChecks.Run(Check))),
        ("Packer", Sync(() => PackerChecks.Run(Check))),
        ("IdlePacker", Sync(() => IdlePackerChecks.Run(Check))),
        ("SealPacking", Sync(() => SealPackingChecks.Run(Check))),
        ("FusedRead", Sync(() => FusedReadChecks.Run(Check))),
        ("FusedWhole.Diffs", Sync(() => FusedReadChecks.RunWholeDiffs(Check))),
        ("FusedWhole.DistinctsSearch", Sync(() => FusedReadChecks.RunWholeDistinctsSearch(Check))),
        ("FusedWhole.MixedServices", Sync(() => FusedReadChecks.RunWholeMixedServices(Check))),
        ("FusedWhole.Faults", Sync(() => FusedReadChecks.RunWholeFaults(Check))),
        ("Text", () => TextChecks.RunAsync(Check)),
        ("TransposedText", () => TransposedTextChecks.RunAsync(Check)),
        ("Explorer", () => ExplorerChecks.RunAsync(Check)),
        ("Peek", () => PeekChecks.RunAsync(Check)),
        ("Search", Sync(() => SearchChecks.Run(Check))),
        ("IndexFile", () => IndexFileChecks.RunAsync(Check)),
        ("IndexTier", () => IndexTierChecks.RunAsync(Check)),
        ("IndexUnitCodec", () => IndexUnitCodecChecks.RunAsync(Check)),
        ("IndexStore", () => IndexStoreChecks.RunAsync(Check)),
        ("IndexBuildLimit", () => IndexBuildLimitChecks.RunAsync(Check)),
        ("IndexAccountingAdmission", () => IndexAccountingAdmissionChecks.RunAsync(Check)),
        ("IndexCacheCore", () => IndexCacheCoreChecks.RunAsync(Check)),
        ("IndexChanged", () => IndexChangedChecks.RunAsync(Check)),
        ("ColdSearch", () => ColdSearchChecks.RunAsync(Check)),
        ("IndexEditorLookup", () => IndexEditorLookupChecks.RunAsync(Check)),
        ("IndexStubLookup", () => IndexStubLookupChecks.RunAsync(Check)),
        ("IndexK19", () => IndexK19Checks.RunAsync(Check)),
        ("IndexStoreCopies", () => IndexStoreCopiesChecks.RunAsync(Check)),
        ("IndexDb", () => IndexDbChecks.RunAsync(Check)),
        ("SqliteMemory", async () => { await IndexStoreChecks.NativeBoundsAsync(Check); await IndexDbChecks.DamagedMeta(Check, huge: true); }),
        ("BigQueryReload", () => BigQueryReloadChecks.RunAsync(Check)),
        ("Freshness", () => FreshnessChecks.RunAsync(Check)),
        ("BigQueryShortLived", () => BigQueryShortLivedChecks.RunAsync(Check)),
        ("SqlReload", () => SqlReloadChecks.RunAsync(Check)),
        ("Scripting", () => ScriptingChecks.RunAsync(Check)),
        ("Action", () => ActionChecks.RunAsync(Check)),
        ("ServerFiles", () => ServerFilesChecks.RunAsync(Check)),
        ("Seam", () => SeamChecks.RunAsync(Check)),
        ("ActionProgress", () => ActionProgressChecks.RunAsync(Check)),
        ("Attach", () => AttachChecks.RunAsync(Check)),
        ("Restore", () => RestoreChecks.RunAsync(Check)),
        ("Login", () => LoginChecks.RunAsync(Check)),
        ("LoginAction", () => LoginActionChecks.RunAsync(Check)),
        ("LoginDelete", () => LoginDeleteChecks.RunAsync(Check)),
        ("Unlock", () => UnlockChecks.RunAsync(Check)),
        ("LoginProperties", Sync(() => LoginPropertiesChecks.Run(Check))),
        ("TableProperties", Sync(() => TablePropertiesChecks.Run(Check))),
        ("Securables", Sync(() => SecurablesChecks.Run(Check))),
        ("LoginKinds", () => LoginKindsChecks.RunAsync(Check)),
        ("DatabaseProperties", Sync(() => DatabasePropertiesChecks.Run(Check))),
        ("Designer", Sync(() => DesignerChecks.Run(Check))),
        ("NewDatabase", Sync(() => NewDatabaseChecks.Run(Check))),
        ("Ssis", () => SsisChecks.RunAsync(Check)),
        ("Activity", Sync(() => ActivityChecks.Run(Check))),
        ("ActivitySource", Sync(() => ActivitySourceChecks.Run(Check))),
        ("ActivityResource", Sync(() => ActivityResourceChecks.Run(Check))),
        ("ActivityQuery", Sync(() => ActivityQueryChecks.Run(Check))),
        ("ActivityAction", () => ActivityActionChecks.RunAsync(Check, json)),
        ("ActivityMemory", () => ActivityMemoryChecks.RunAsync(Check, json)),
        ("QueryStore", () => QueryStoreChecks.RunAsync(Check)),
        ("Deadlock", () => DeadlockChecks.RunAsync(Check, json)),
        ("SsisOperations", Sync(() => SsisOperationsChecks.Run(Check))),
        ("SsisCore", Sync(() => SsisCoreChecks.Run(Check))),
        ("SsisCoreAudit", () => SsisCoreAuditChecks.RunAsync(Check)),
        ("SsisWave3Audit", () => SsisWave3AuditChecks.RunAsync(Check, json)),
        ("SsisWave4Audit", () => SsisWave4AuditChecks.RunAsync(Check, json)),
        ("SsisCrypto", Sync(() => SsisCryptoChecks.Run(Check))),
        ("SsisStudio", () => SsisStudioChecks.RunAsync(Check, json)),
        ("SsisProperties", () => SsisPropertiesChecks.RunAsync(Check, json)),
        ("SsisStudioPerf", () => SsisStudioPerfChecks.RunAsync(Check, json)),
        ("SsisScriptCodec", () => SsisScriptCodecChecks.RunAsync(Check, json)),
        ("SsisExpression", () => SsisExpressionChecks.RunAsync(Check, json)),
        ("SsisScriptLang", () => SsisScriptLangChecks.RunAsync(Check, json)),
        ("SsisLineage", () => SsisLineageChecks.RunAsync(Check, json)),
        ("SsisSchemaPropagation", () => SsisSchemaPropagationChecks.RunAsync(Check, json)),
        ("SsisScriptProxy", () => SsisScriptProxyProtocolChecks.RunAsync(Check)),
        ("SsisDeploy", () => SsisDeployChecks.RunAsync(Check, json)),
        ("SsisLinter", () => SsisLinterChecks.RunAsync(Check, json)),
        ("SsisLinkedScript", () => SsisLinkedScriptChecks.RunAsync(Check, json)),
        ("SsisSolutionSearch", () => SsisSolutionSearchChecks.RunAsync(Check, json)),
        ("SsisEnvMatrix", () => SsisEnvMatrixChecks.RunAsync(Check, json)),
        ("SsisBlueprints", () => SsisBlueprintChecks.RunAsync(Check, json)),
        ("SsisSemanticDiff", () => SsisSemanticDiffChecks.RunAsync(Check, json)),
        ("SsisPerfHistory", () => SsisPerfHistoryChecks.RunAsync(Check, json)),
        ("SsisPortability", () => SsisPortabilityChecks.RunAsync(Check, json)),
        ("SsisEngineControlFlow", () => SsisEngineControlFlowChecks.RunAsync(Check)),
        ("SsisEngineDataFlow", () => SsisEngineDataFlowChecks.RunAsync(Check)),
        ("SsisEngineAuditSecurity", () => SsisEngineAuditSecurityChecks.RunAsync(Check)),
        ("SsisEngineParity", () => SsisEngineParityLiveChecks.RunOfflineAsync(Check)),
        ("SsisRunner", () => SsisRunnerChecks.RunAsync(Check)),
        ("SsisDtsFacade", () => SsisDtsFacadeChecks.RunAsync(Check, json)),
        ("Updater", Sync(() => UpdaterChecks.Run(Check))),
        ("Agent", () => AgentChecks.RunAsync(Check)),
        ("AgentActions", () => AgentActionChecks.RunAsync(Check)),
        ("AgentJobs", () => AgentJobsChecks.RunAsync(Check)),
        ("AgentProperties", () => AgentPropertiesChecks.RunAsync(Check)),
        ("AgentJobDocument", () => AgentJobDocumentChecks.RunAsync(Check)),
        ("AgentProxy", () => AgentProxyChecks.RunAsync(Check)),
        ("AgentHistory", () => AgentHistoryChecks.RunAsync(Check)),
        ("AgentErrorLog", () => AgentErrorLogChecks.RunAsync(Check)),
        ("ServerLog", () => ServerLogChecks.RunAsync(Check)),
        ("AgentObject", () => AgentObjectChecks.RunAsync(Check)),
        ("AgentSchedule", () => AgentScheduleChecks.RunAsync(Check)),
        ("AgentTree", () => AgentTreeChecks.RunAsync(Check)),
        ("AgentOverview", () => AgentOverviewChecks.RunAsync(Check)),
        ("Discard", () => DiscardChecks.RunAsync(Check)),
        ("MultiQuerySql", () => MultiQuerySqlChecks.RunAsync(Check)),
        ("MultiQueryBigQuery", () => MultiQueryBigQueryChecks.RunAsync(Check)),
        ("ResultCombiner", () => ResultCombinerChecks.RunAsync(Check)),
        ("IndexRebuilds", () => IndexRebuildsChecks.RunAsync(Check)),
        ("IndexReloadTier", () => IndexReloadTierChecks.RunAsync(Check)),
        ("BackendSafety", () => BackendSafetyChecks.RunAsync(Check)),
        ("SafetyClassifier", () => SafetyClassifierChecks.RunAsync(Check)),
        ("StatementScope", () => StatementScopeChecks.RunAsync(Check)),
        ("XlsxWriter", () => XlsxWriterChecks.RunAsync(Check)),
        ("SqlFormatCore", () => SqlFormatCoreChecks.RunAsync(Check)),
        ("TsqlFormatter", () => TsqlFormatterChecks.RunAsync(Check)),
        ("BigQueryFormatter", () => BigQueryFormatterChecks.RunAsync(Check))
    ];
    if (args is ["--suite", var onlySuites])
    {
        var names = onlySuites.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToHashSet(StringComparer.Ordinal);
        var chosen = offlineSuites.Where(suite => names.Contains(suite.Name)).ToArray();
        if (chosen.Length != names.Count)
        {
            var missing = names.Where(n => offlineSuites.All(s => s.Name != n));
            throw new ArgumentException("Unknown offline suite(s): " + string.Join(", ", missing));
        }
        await OfflineSuites.RunAsync(chosen, serial: true);
        Console.WriteLine("Passed " + passed + " offline checks in suite(s): " + string.Join(", ", chosen.Select(s => s.Name)) + ".");
        return;
    }
    var suiteNames = offlineSuites.Select(suite => suite.Name).ToArray();
    Dictionary<string, double> fixedWeights = new() { ["A"] = 40, ["B"] = 33, ["C"] = 13, ["D"] = 5.5, ["S"] = 85 };
    double FixedWeight(string name) => fixedWeights[OfflineSuites.Base(name)];
    Check(suiteNames.Distinct().Count() == suiteNames.Length && OfflineSuites.Alone.All(suiteNames.Contains) && OfflineSuites.Weights.Keys.All(suiteNames.Contains)
        && OfflineSuites.OsScopeWeights.Keys.All(name => suiteNames.Contains(name) && !OfflineSuites.PureManaged.Contains(name) && !OfflineSuites.Alone.Contains(name))
        && !OfflineSuites.Weights.Keys.Intersect(OfflineSuites.Alone).Any()
        && OfflineSuites.PureManaged.All(suiteNames.Contains) && OfflineSuites.PureManaged.All(name => !OfflineSuites.Alone.Contains(name))
        && new[] { false, true }.All(osScope => Enumerable.Range(1, 8).All(lanes => OfflineSuites.Assign(suiteNames, lanes, osScope) is var assigned && assigned.Length == lanes && assigned.SelectMany(lane => lane).Order(StringComparer.Ordinal).SequenceEqual(suiteNames.Order(StringComparer.Ordinal))))
        && OfflineSuites.Assign(["A", "B", "C", "D"], 2, FixedWeight) is [["A", "D"], ["B", "C"]]
        && OfflineSuites.Assign(["S", "Packed S", "C", "D"], 2, FixedWeight) is [["C", "Packed S"], ["S", "D"]],
        "the offline suites have unique names, the ones that must run alone, pure-managed and weighted ones all exist (weights only for suites that run in lanes, OS-scope ones only for the OS scope's), and every lane count puts each suite in exactly one lane, longest first onto the lightest lane with raw suites before Packed twins");
    Check(OfflineSuites.OsScopeWeights.Keys.All(name => OfflineSuites.Weight(name, osScope: true) == OfflineSuites.OsScopeWeights[name] && OfflineSuites.Weight(OfflineSuites.PackedPrefix + name, osScope: true) == OfflineSuites.OsScopeWeights[name]
            && OfflineSuites.Weight(name, osScope: false) == OfflineSuites.Weights.GetValueOrDefault(name, 0.1))
        && OfflineSuites.Weights.Keys.Where(name => !OfflineSuites.OsScopeWeights.ContainsKey(name)).All(name => OfflineSuites.Weight(name, osScope: true) == OfflineSuites.Weights[name] && OfflineSuites.Weight(OfflineSuites.PackedPrefix + name, osScope: false) == OfflineSuites.Weights[name])
        && OfflineSuites.HeldBack.All(pair => OfflineSuites.Weight(pair.Key, osScope: false) == pair.Value && OfflineSuites.Weight(pair.Key, osScope: true) == pair.Value)
        && OfflineSuites.Weight("No such suite", osScope: false) == 0.1 && OfflineSuites.Weight("No such suite", osScope: true) == 0.1,
        "a held-back suite weighs its held weight in both scopes, any other its OS-scope weight in the OS scope when it has one, else its Linux weight, else 0.1, and a Packed suite weighs as its first run");
    Check(OfflineSuites.Alone.Contains("SsisWave3Audit"), "measure wide SSIS lineage outside the parallel index and search lanes");
    {
        var underWay = new System.Collections.Concurrent.ConcurrentDictionary<string, long> { ["Other"] = 1 };
        var failure = new InvalidOperationException("test failure");
        var observed = false;
        try
        {
            await OfflineSuites.TrackAsync(underWay, "Failed", 2, async () =>
            {
                await Task.Yield();
                Check(underWay["Failed"] == 2, "the watchdog sees a running suite");
                throw failure;
            });
        }
        catch (InvalidOperationException ex) when (ReferenceEquals(ex, failure)) { observed = true; }
        Check(observed && underWay.Count == 1 && underWay["Other"] == 1,
            "a faulted suite leaves the watchdog immediately, preserves its error and keeps the other lanes under observation");
    }
    {
        // A suite that never ends is named and stopped, where it used to run the check to CI's 20 minute step timeout.
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        string? named = null;
        var lines = new List<string>();
        await OfflineSuites.RunAsync([("Quick", () => Task.CompletedTask), ("Hung", () => release.Task)], serial: false, limitMs: 200,
            stuck: message => { named = message; release.TrySetResult(); }, log: line => { lock (lines) lines.Add(line); });
        Check(named is not null && named.StartsWith("Offline suite", StringComparison.Ordinal) && named.Contains("Hung", StringComparison.Ordinal) && named.Contains(" did not finish within 200 ms; still running: ", StringComparison.Ordinal) && lines.Any(line => line.StartsWith("Offline suite Quick: ", StringComparison.Ordinal))
            && OfflineSuites.DefaultSuiteLimitMs >= 60_000,
            "an offline suite that does not end is named by the watchdog, which leaves the suites that end alone: " + named);
    }
    {
        // SQLite's memory statistics are process-wide: a suite in the lanes that reads them fails at once instead of now and then,
        // and one that runs alone reads them.
        bool Refused() { try { IndexStoreChecks.SqlitePeak(() => { }); return false; } catch (InvalidOperationException) { return true; } }
        Check(Varia.Backend.Search.IndexDbNative.Ready, "SQLite's native library loads for the checks of its memory statistics");
        bool? inLanes = null, alone = null;
        await OfflineSuites.RunAsync([("SqliteMemory", () => { alone = Refused(); return Task.CompletedTask; }), ("Lane", () => { inLanes = Refused(); return Task.CompletedTask; })], serial: false, log: _ => { }, laneCount: 2);
        Check(alone == false && inLanes == true && !Refused(), "only a suite that runs alone, such as SqliteMemory, reads SQLite's process-wide memory statistics");
    }
    // The result suites again with every complete result packed (ResultStore.DefaultPacking is AsyncLocal, so packed suites
    // share the offline lane pool with the raw pass without a mid-run barrier).
    string[] packedPass = ["Store", "View", "Filter", "Identity", "Diff", "ResultSearch", "Profile", "SelectionStats", "Pivot", "Distinct", "FloatExact", "SearchNarrowing", "PageFilter", "ParallelResult", "CellLength", "Text", "TransposedText", "ResultCombiner", "XlsxWriter"];
    Check(packedPass.All(suiteNames.Contains), "every suite of the packed pass is an offline suite");
    Varia.Backend.Results.ResultStore.DefaultPacking = Varia.Backend.Results.PagePacking.EveryComplete;
    try { Check(new Varia.Backend.Results.ResultStore(1L << 20, 1L << 20).Packing == Varia.Backend.Results.PagePacking.EveryComplete, "the packed pass's stores pack every complete result"); }
    finally { Varia.Backend.Results.ResultStore.DefaultPacking = Varia.Backend.Results.PagePacking.Off; }
    static Func<Task> Packed(Func<Task> run) => async () =>
    {
        Varia.Backend.Results.ResultStore.DefaultPacking = Varia.Backend.Results.PagePacking.EveryComplete;
        Varia.Backend.Results.ResultStore.DefaultFilterMinBytes = 0;
        Varia.Backend.Results.ResultStore.DefaultFilterCapped = false;
        try { await run(); }
        finally
        {
            Varia.Backend.Results.ResultStore.DefaultPacking = Varia.Backend.Results.PagePacking.Off;
            Varia.Backend.Results.ResultStore.DefaultFilterMinBytes = Varia.Backend.Results.PageFilter.MinPageBytes;
            Varia.Backend.Results.ResultStore.DefaultFilterCapped = true;
        }
    };
    (string Name, Func<Task> Run)[] Selected(bool osScope) => osScope
        ? [.. offlineSuites.Where(suite => !OfflineSuites.PureManaged.Contains(suite.Name))]
        : [.. offlineSuites, .. offlineSuites.Where(suite => packedPass.Contains(suite.Name)).Select(suite => (OfflineSuites.PackedPrefix + suite.Name, Packed(suite.Run)))];
    {
        var plans = new[] { false, true }.Select(osScope => OfflineSuites.LanePlan(Selected(osScope).Select(suite => suite.Name), OfflineSuites.DefaultLanes, osScope)).ToArray();
        Check(OfflineSuites.HeldBack.Keys.All(name => suiteNames.Contains(name) && !OfflineSuites.Alone.Contains(name) && !OfflineSuites.Weights.ContainsKey(name) && !OfflineSuites.OsScopeWeights.ContainsKey(name))
            && plans.All(plan => plan.All(lane => lane is not [var first, ..] || !OfflineSuites.HeldBack.ContainsKey(OfflineSuites.Base(first))))
            && new[] { false, true }.All(osScope => plans[osScope ? 1 : 0].Zip(OfflineSuites.Assign(Selected(osScope).Select(suite => suite.Name).Where(name => !OfflineSuites.Alone.Contains(OfflineSuites.Base(name))), OfflineSuites.DefaultLanes, name => OfflineSuites.Weight(name, osScope))).All(pair => pair.First.SequenceEqual(pair.Second))),
            "held-back suites weigh only their held weight, none starts a lane of either scope's run (Linux with the packed pass, the OS scope without the pure-managed suites), and LanePlan plans each scope's lanes by that scope's weights");
    }
    var selectedOffline = Selected(OfflineSuites.OsScope);
    if (OfflineSuites.OsScope) Console.WriteLine("Offline OS scope (VARIA_TEST_OFFLINE_SCOPE=os): running " + selectedOffline.Length + " OS-sensitive suites (skipping " + OfflineSuites.PureManaged.Length + " pure-managed suites and the packed pass, covered on Linux).");
    await OfflineSuites.RunAsync(selectedOffline, serial: slowMs > 0);
    using (var offline = new SqlService())
    {
        try { await offline.DispatchAsync("tables.columns", JsonSerializer.SerializeToElement(new TableArgs(Guid.NewGuid().ToString(), "master", "dbo", new string('x', 129)), json), json); throw new Exception("Overlong table name accepted"); }
        catch (RequestException error) { Check(error.Code == "INVALID_PARAMS", "table columns reject an overlong name before looking up the connection"); }
        try { await offline.DispatchAsync("query.session.close", JsonSerializer.SerializeToElement(new SessionArgs(Guid.NewGuid().ToString(), "save"), json), json); throw new Exception("Unknown transaction end accepted"); }
        catch (RequestException error) { Check(error.Code == "INVALID_PARAMS", "closing a session ends its transaction only by commit or rollback"); }
        var closed = await offline.DispatchAsync("query.session.close", JsonSerializer.SerializeToElement(new SessionArgs(Guid.NewGuid().ToString(), "commit"), json), json);
        Check(JsonSerializer.Serialize(closed, json) == "{\"closed\":false}", "closing an unknown session with commit has nothing to commit");
        // SSMS has no cap on query windows; 1,000 sessions is only a backstop on connections.
        Check(offline.SessionLimit == 1000, "the query session limit is a backstop of 1,000");
        async Task<string> StateError(string sessionId)
        {
            try { await offline.DispatchAsync("query.session.state", JsonSerializer.SerializeToElement(new SessionStateArgs(sessionId), json), json); return "answered"; }
            catch (RequestException error) { return error.Code; }
        }
        Check(await StateError("invalid") == "INVALID_PARAMS" && await StateError(Guid.NewGuid().ToString()) == "SESSION_CLOSED", "an unknown session's state is an error value, at once");
        // A Stop can overtake its query.execute (each request runs on its own task); the query takes it as it registers.
        Task<object> Offline(string method, object args) => offline.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json);
        var earlyId = Guid.NewGuid().ToString();
        var earlyAck = JsonSerializer.Serialize(await Offline("query.cancel", new CancelArgs(earlyId)), json);
        var keptEarly = offline.EarlyStopCount;
        string? earlyError = null;
        try { await Offline("query.execute", new QueryArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), "master", "SELECT 1;\nGO 0", earlyId, 1000, 30)); }
        catch (RequestException error) { earlyError = error.Code; }
        Check(earlyAck == "{\"cancelled\":false}" && keptEarly == 1 && offline.EarlyStopCount == 0 && earlyError == "INVALID_SCRIPT",
            "a Stop for a query not yet registered is kept until that query registers, and a query that fails validation leaves the registry: " + earlyAck + " " + keptEarly + " " + earlyError);
        await Offline("query.cancel", new CancelArgs("not-a-guid"));
        for (var i = 0; i < SqlService.MaxEarlyStops + 20; i++) await Offline("query.cancel", new CancelArgs(Guid.NewGuid().ToString()));
        Check(offline.EarlyStopCount == SqlService.MaxEarlyStops, "early Stops are bounded, the oldest dropped first, and malformed ids are not kept: " + offline.EarlyStopCount);
    }
    // Live runs share one server with other runs: they leave each other's scratch objects alone and time cancels against the load.
    Check(new[] { "VariaScratch_20261018120000_0123abcd_su", "VariaScratch_x", "varia_scratch_0123456789ab", "VARIA_SCRATCH_x", "##VariaScratch_20261018120000_0123abcd_ls##" }.All(ScratchDatabase.IsScratchName)
        && !new[] { "master", "variascratch_x", "VariaScratch", "AppVariaScratch_x", "varia_scratchy", "##MS_PolicyTsqlExecutionLogin##", "#VariaScratch_x", "##variascratch_x" }.Any(ScratchDatabase.IsScratchName)
        && InjectionMatrix.Inventory.Contains("sp.name NOT LIKE N'##VariaScratch[_]%'", StringComparison.Ordinal),
        "scratch names are the .NET checks' VariaScratch_ (and ##VariaScratch_ for a login in SQL Server's own name form) and the vitest and smoke suites' varia_scratch_ prefixes, "
        + "which the injection matrix's server principals leave out");
    static SqlRun Names(params string[] names) => new("Completed", null, [[.. names.Select(name => new string?[] { name })]]);
    Check(ScratchDatabase.Lasting(Names("master", "VariaScratch_20261018120000_0123abcd", "model", "varia_scratch_0123456789ab"))
            == ScratchDatabase.Lasting(Names("master", "model"))
        && ScratchDatabase.Lasting(Names("master", "model")) != ScratchDatabase.Lasting(Names("master", "model", "Sales"))
        && ScratchDatabase.Lasting(Names("master", "model")) != ScratchDatabase.Lasting(Names("master")),
        "\"the server is unchanged\" checks ignore other runs' scratch databases but see any other database come or go");
    Check(new[] { "", "_ro", "_off", "_su", "_rs", "_rv", "_rvs", "_snap", "_rt", "_inj", "_act", "_actr", "_dbp", "_tbd", "_tbd.]", "_live", "_ssis", "_ssisref", "_ssiscc", "_files", "_seam", "_seamt", "_nd", "_ap", "_at", "_at']", "_at2", "_rst", "_rstr", "_dbs", "_del", "_delc", "_delcs", "_delo", "_det", "_dets", "_ldu", "_ldk", "_hd", "_lo", "_dl" }.All(suffix => ScratchDatabase.Sweepable("VariaScratch_20261018120000_0123abcd" + suffix))
        && !new[] { "VariaScratch_20261018120000_0123abcd_acts", "VariaScratch_20261018120000_0123abcd_iso", "VariaScratch_20261018120000_0123abcd_dbpx", "VariaScratch_x_act", "varia_scratch_0123456789ab", "VariaScratch_20261018120000_0123ABCD",
            "VariaScratch_20261018120000_0123abcd_ssisx", "VariaScratch_20261018120000_0123abcd_ssis_ref", "VariaScratch_20261018120000_0123abcd_ssiscc_", "VariaScratch_20261018120000_0123abcd_file", "VariaScratch_20261018120000_0123abcd_seamx", "VariaScratch_20261018120000_0123abcd_ndx", "VariaScratch_20261018120000_0123abcd_apx", "VariaScratch_20261018120000_0123abcd_at']]", "VariaScratch_20261018120000_0123abcd_at3", "VariaScratch_20261018120000_0123abcd_rstx", "VariaScratch_20261018120000_0123abcd_detx", "VariaScratch_20261018120000_0123abcd_ld", "VariaScratch_20261018120000_0123abcd_dlx", "SSISDB" }.Any(ScratchDatabase.Sweepable)
        && ScratchDatabase.IsScratchJob("VariaScratch_20261018120000_0123abcd_job")
        && !new[] { "VariaScratch_x_job", "VariaScratch_cleanup_job", "VariaScratch_nightly_job", "VariaScratch_20261018120000_0123abcd", "VariaScratch_20261018120000_0123ABCD_job",
            "VariaScratch_20261018120000_0123abcd_job2", "VariaScratch_20261018120000_0123abcd_x_job", "xVariaScratch_20261018120000_0123abcd_job" }.Any(ScratchDatabase.IsScratchJob),
        "the sweep finds every scratch database a crashed run can leave, the object actions' _act and _actr, Database Properties' _dbp, the table designer's _tbd and _tbd.], the live tables' _live, the SSIS checks' _ssis, _ssisref and _ssiscc, the server file picker's _files, the wave 5 seam checks' _seam and _seamt, New Database's _nd, the action progress checks' _ap, Attach Databases' _at, _at'] and _at2, Restore Database's _rst and _rstr, Take Offline's _dbs, Delete parity's _del, _delc, _delcs and _delo, Detach's _det and _dets, the index hardening checks' _hd, and Object Explorer status's _rs, _rv and _rvs included, and nothing else (never SSISDB); only an Agent job named as a run names its own (VariaScratch_<14 digits>_<8 hex>_job) can be swept");
    Check(new[] { "_lgn", "_lgm", "_lgmo", "_lgmr", "_lpr" }.All(suffix => ScratchDatabase.Sweepable("VariaScratch_20261018120000_0123abcd" + suffix)) && !ScratchDatabase.Sweepable("VariaScratch_20261018120000_0123abcd_lgmx") && !ScratchDatabase.Sweepable("VariaScratch_20261018120000_0123abcd_lprx") && new[] { "VariaScratch_20261018120000_0123abcd", "VariaScratch_20261018120000_0123abcd_lnew", "VariaScratch_20261018120000_0123abcd_l1", "VariaScratch_20261018120000_0123abcd_lpa" }.All(ScratchDatabase.SweepableLogin)
        && !new[] { "VariaScratch_20261018120000_0123abcd_l", "VariaScratch_20261018120000_0123abcd_lNEW", "VariaScratch_20261018120000_0123abcd_l123456789", "VariaScratch_20261018120000_0123abcd_x", "sa", "VariaScratch_x_lnew" }.Any(ScratchDatabase.SweepableLogin)
        && ScratchDatabase.StaleXeSession("VariaScratch_20261018120000_0123abcd_xe", new DateTime(2026, 10, 18, 18, 0, 1, DateTimeKind.Utc))
        && !ScratchDatabase.StaleXeSession("VariaScratch_20261018120000_0123abcd_xe", new DateTime(2026, 10, 18, 11, 0, 0, DateTimeKind.Utc))
        && !new[] { "VariaScratch_20261018120000_0123abcd", "VariaScratch_20261318120000_0123abcd_xe", "system_health", "VariaScratch_20261018120000_0123abcd_xe2" }.Any(name => ScratchDatabase.StaleXeSession(name, DateTime.MaxValue)),
        "the sweep finds New Login's _lgn database, User Mapping's _lgm, _lgmo and _lgmr, Login Properties' _lpr, the logins it names with _l and a tag of up to 8 lowercase letters or digits, and its Extended Events session once its name's UTC time is old enough, and nothing else (never system_health)");
    {
        // SQL Server on Linux cannot back up to /dev/null (error 3634 in DiskChangeFileSize), so its RESTORING database backs up to one file; Windows keeps NUL.
        const string rs = "VariaScratch_20261018120000_0123abcd_rs";
        var windows = ScratchDatabase.Backup.For(rs, "Windows", @"C:\Program Files\Microsoft SQL Server\MSSQL17.MSSQLSERVER\MSSQL\Backup", 17);
        var linux = ScratchDatabase.Backup.For(rs, "Linux", "/var/opt/mssql/data/", 16);
        static bool Refused(Func<ScratchDatabase.Backup> make)
        {
            try { make(); return false; }
            catch (InvalidOperationException) { return true; }
        }
        Check(windows is { Device: "NUL", IsFile: false } && ScratchDatabase.Backup.For(rs, null, null, 13).Device == "NUL"
            && ScratchDatabase.RestoringSql(windows) == "ALTER DATABASE [" + rs + "] SET RECOVERY FULL;\nBACKUP DATABASE [" + rs + "] TO DISK = N'NUL';\nBACKUP LOG [" + rs + "] TO DISK = N'NUL' WITH NORECOVERY;"
            && linux is { Device: "/var/opt/mssql/data/" + rs + ".bak", IsFile: true } && ScratchDatabase.Backup.For(rs, "Linux", "/var/opt/mssql/backup", 17).Device == "/var/opt/mssql/backup/" + rs + ".bak"
            && ScratchDatabase.RestoringSql(linux) == "ALTER DATABASE [" + rs + "] SET RECOVERY FULL;\nBACKUP DATABASE [" + rs + "] TO DISK = N'/var/opt/mssql/data/" + rs + ".bak';\n"
                + "BACKUP LOG [" + rs + "] TO DISK = N'/var/opt/mssql/data/" + rs + ".bak' WITH NORECOVERY;"
            && linux.DatabaseSql("COPY_ONLY") == "BACKUP DATABASE [" + rs + "] TO DISK = N'/var/opt/mssql/data/" + rs + ".bak' WITH COPY_ONLY;"
            && !ScratchDatabase.RestoringSql(linux).Contains("/dev/null", StringComparison.Ordinal) && !ScratchDatabase.Backup.FactsSql.Contains("/dev/null", StringComparison.Ordinal)
            && ScratchDatabase.Backup.FactsSql.Contains("sys.sp_executesql N'SELECT @platform = host_platform FROM sys.dm_os_host_info;'", StringComparison.Ordinal)
            && ScratchDatabase.Backup.FactsSql.Contains("SERVERPROPERTY('InstanceDefaultBackupPath')", StringComparison.Ordinal)
            && ScratchDatabase.Backup.DeleteSql(linux.Device, 15) == "EXEC master.sys.xp_delete_files N'/var/opt/mssql/data/" + rs + ".bak';"
            && ScratchDatabase.Backup.DeleteSql(linux.Device, 14) == "EXEC master.sys.xp_delete_file 0, N'/var/opt/mssql/data/" + rs + ".bak';"
            && Refused(() => ScratchDatabase.Backup.For("Sales", "Linux", "/var/opt/mssql/data/", 16)) && Refused(() => ScratchDatabase.Backup.For("VariaScratch_20261018120000_0123abcd_tbd.]", "Linux", "/var/opt/mssql/data/", 16))
            && Refused(() => ScratchDatabase.Backup.For(rs, "Linux", null, 16)) && Refused(() => ScratchDatabase.Backup.For(rs, "Linux", @"C:\Backup", 16)),
            "scratch backups go to NUL on Windows and, since SQL Server on Linux cannot write /dev/null, to one file named after the scratch database in its backup folder (full and tail-log backup alike), "
            + "deleted with xp_delete_files from 2019 or xp_delete_file before; only a sweepable scratch name of plain characters names a file, and only in a Linux folder");
        // Restore Database's source backs up to real files on both platforms, which a crashed run's sweep must find again, and nothing else.
        const string rst = "VariaScratch_20261018120000_0123abcd_rst";
        const string winFolder = @"C:\Program Files\Microsoft SQL Server\MSSQL17.MSSQLSERVER\MSSQL\Backup";
        Check(ScratchDatabase.Backup.PartIn(winFolder, rst, "full1.bak") == winFolder + "\\" + rst + "_full1.bak" && ScratchDatabase.Backup.PartIn(winFolder + "\\", rst, "log.trn") == winFolder + "\\" + rst + "_log.trn"
            && ScratchDatabase.Backup.PartIn("/var/opt/mssql/data/", rst, "diff.bak") == "/var/opt/mssql/data/" + rst + "_diff.bak"
            && ScratchDatabase.Backup.Stale(winFolder + "\\" + rst + "_full2.bak", winFolder + "\\", rst) && ScratchDatabase.Backup.Stale("/var/opt/mssql/data/" + rst + "_log3.trn", "/var/opt/mssql/data", rst)
            && ScratchDatabase.Backup.Stale(linux.Device, "/var/opt/mssql/data/", rs)
            && !new[] { winFolder + "\\" + rst + "_full1.mdf", winFolder + "\\" + rst + "_x_y.bak", winFolder + "\\other\\" + rst + "_full1.bak", @"D:\Backup\" + rst + "_full1.bak", winFolder + "\\" + rst + ".bak",
                winFolder + "\\" + rst + "_FULL.bak", winFolder + "\\Sales_full1.bak", winFolder + "\\" + rst + "_full1.bak\\..\\x.bak" }.Any(device => ScratchDatabase.Backup.Stale(device, winFolder, rst))
            && !ScratchDatabase.Backup.Stale(winFolder + "\\Sales_full1.bak", winFolder, "Sales")
            && Refused(() => new(rst, ScratchDatabase.Backup.PartIn("Backup", rst, "full.bak"), 17)) && Refused(() => new("Sales", ScratchDatabase.Backup.PartIn(winFolder, "Sales", "full.bak"), 17))
            && Refused(() => new(rst, ScratchDatabase.Backup.PartIn(winFolder, rst, "../x.bak"), 17)),
            "Restore Database's source backs up to <backup folder><scratch name>_<part>.bak or .trn on either platform, and the stale sweep deletes only such files of a sweepable scratch name in that folder");
    }
    SsisFixtureChecks.Run(Check);
    Check(LiveResultChecks.CancelBound(5000, 1200) == 5000 && LiveResultChecks.CancelBound(5000, 4000) == 8000, "a cancel's time bound keeps its floor and grows with a slower reference");
    QueryResult Stopped(string status, params long[] rowsRead) => new([.. rowsRead.Select((read, index) => new ResultDescriptor(1, index, 1, 1, "rows", [], read, 1, 1, 0, 0, "complete", null, true))],
        0, [], -1, 0, status, null, 0, 1, "master", false, new ResultBudget(0, 0, 0, 0), "");
    Check(LiveResultChecks.StoppedEarly(Stopped("cancelled", 3), 8) && LiveResultChecks.StoppedEarly(Stopped("cancelled", 0), 8) && !LiveResultChecks.StoppedEarly(Stopped("cancelled", 8), 8)
        && !LiveResultChecks.StoppedEarly(Stopped("completed", 3), 8) && !LiveResultChecks.StoppedEarly(Stopped("cancelled"), 8) && !LiveResultChecks.StoppedEarly(Stopped("cancelled", 1, 1), 8),
        "a cancel proves it stopped the script only by leaving rows unread, which a slow reference cannot excuse");
    var measured = new Queue<long>([20_000, 300, 40, 20_000, 16_000, 7]);
    var retried = await LiveResultChecks.OnceMore("a stalled measurement", 15_000, ms => ms, () => Task.FromResult(measured.Dequeue()), _ => { });
    Check(retried == 300 && await LiveResultChecks.OnceMore("a measurement in time", 15_000, ms => ms, () => Task.FromResult(measured.Dequeue()), _ => { }) == 40
        && await LiveResultChecks.OnceMore("a regression", 15_000, ms => ms, () => Task.FromResult(measured.Dequeue()), _ => { }) == 16_000 && measured.Count == 1,
        "a timed live check that misses its bound measures once more, and only once");
    // CI's live jobs split the live suites by their times; a group over budget fails here, before any job is slow.
    var liveNames = LiveGroups.Suites.Select(suite => suite.Name).ToList();
    foreach (var count in new[] { 1, 2, 3, 4 })
    {
        var groups = LiveGroups.Split(LiveGroups.Suites, count);
        Check(groups.Count == count && groups.SelectMany(group => group).Order().SequenceEqual(liveNames.Order()) && groups.All(group => group.SequenceEqual(liveNames.Where(group.Contains)))
            && liveNames.Distinct().Count() == liveNames.Count, "the live groups of " + count + " run every live suite once, each group in run order");
    }
    var ciGroups = LiveGroups.Split(LiveGroups.Suites, LiveGroups.CiGroups).Select(group => group.Sum(name => LiveGroups.Suites.First(suite => suite.Name == name).Seconds)).ToList();
    Check(ciGroups.All(seconds => seconds <= LiveGroups.BudgetSeconds),
        "each of CI's " + LiveGroups.CiGroups + " live groups stays within " + LiveGroups.BudgetSeconds + " s (" + string.Join(", ", ciGroups) + "): speed the slow suite up, or add a group to LiveGroups.CiGroups and ci.yml's live matrix");
    Check(LiveGroups.Parse([]) is null && LiveGroups.Parse(["--live-group", "2/3"]) == new LiveGroups.Group(2, 3)
        && new[] { "0/2", "3/2", "1/0", "x/2", "1/2/3" }.All(value => { try { LiveGroups.Parse(["--live-group", value]); return false; } catch (ArgumentException) { return true; } })
        && LiveGroups.Runs(null, "Query") && LiveGroups.Split([("a", 5), ("b", 5), ("c", 9)], 2) is [["c"], ["a", "b"]]
        && LiveGroups.Parse(["--live-suite", "Scripting"]) is { Suite: "Scripting" } single && LiveGroups.Runs(single, "Scripting") && !LiveGroups.Runs(single, "Query")
        && ((Func<bool>)(() => { try { LiveGroups.Parse(["--live-suite", "NoSuchSuite"]); return false; } catch (ArgumentException) { return true; } }))()
        && ((Func<bool>)(() => { try { LiveGroups.Parse(["--live-suite", "Agent,NoSuchSuite"]); return false; } catch (ArgumentException) { return true; } }))()
        && LiveGroups.Parse(["--live-suite", "Agent,AgentService"]) is { } pair && LiveGroups.Runs(pair, "Agent") && LiveGroups.Runs(pair, "AgentService") && !LiveGroups.Runs(pair, "Query")
        && LiveGroups.Parse(["--live-suite", "SsisScriptMatrix"]) is { Suite: "SsisScriptMatrix" } matrixOnly && LiveGroups.Runs(matrixOnly, "SsisScriptMatrix") && !LiveGroups.Runs(matrixOnly, "Query")
        && LiveGroups.Parse(["--live-suite", "SsisEngineParity"]) is { Suite: "SsisEngineParity" } parityOnly && LiveGroups.Runs(parityOnly, "SsisEngineParity") && !LiveGroups.Runs(parityOnly, "Query")
        && !LiveGroups.Runs(null, "AgentService") && !LiveGroups.Runs(new LiveGroups.Group(1, 1), "AgentService")
        && !LiveGroups.Runs(null, "SsisScriptMatrix") && !LiveGroups.Runs(new LiveGroups.Group(1, 1), "SsisScriptMatrix")
        && !LiveGroups.Runs(null, "SsisEngineParity") && !LiveGroups.Runs(new LiveGroups.Group(1, 1), "SsisEngineParity")
        && LiveGroups.Covers([.. LiveGroups.Suites.Select(suite => suite.Name), "AgentService", "SsisScriptMatrix", "SsisEngineParity"]),
        "--live-group k/n names one group of n, --live-suite one or more known suites, and a run without either runs every suite but the excluded ones (AgentService, SsisScriptMatrix, SsisEngineParity), which only --live-suite runs");
    Console.WriteLine("Passed " + passed + " offline .NET checks.");
}

// Microsoft Entra ID needs a tenant: these run only with their own variables, before and without the SQL Server ones.
if (liveGroup is null) await EntraLiveChecks.RunAsync(Check, json);
var server = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SERVER");
if (string.IsNullOrWhiteSpace(server))
{
    if (liveGroup is not null) throw new Exception("--live-group requires VARIA_TEST_SQL_SERVER.");
    Console.WriteLine("Live SQL checks skipped. Set VARIA_TEST_SQL_SERVER to a development SQL Server (Windows authentication), plus VARIA_TEST_SQL_USER and VARIA_TEST_SQL_PASSWORD for SQL authentication; tests use only session-local temporary objects.");
    return;
}
// SQL authentication lets the live checks run against a container on any OS; without a user they keep using Windows authentication.
var sqlUser = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_USER");
var sqlPassword = string.IsNullOrWhiteSpace(sqlUser) ? null
    : Environment.GetEnvironmentVariable("VARIA_TEST_SQL_PASSWORD") ?? throw new Exception("VARIA_TEST_SQL_PASSWORD is required when VARIA_TEST_SQL_USER is set.");
ConnectOptions Live(string database) => sqlPassword is null
    ? new(server, database, "windows", null, null, true)
    : new(server, database, "sql", sqlUser, sqlPassword, true);
using var service = new SqlService();
async Task<T> Call<T>(string method, object args) => (T)await service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json);
var info = await Call<ConnectionInfo>("connections.connect", Live("master"));
var sessionId = Guid.NewGuid().ToString();
Task<QueryResult> Run(string sql, string? session = null, int timeout = 15, string? query = null, int startLine = 1, int maxRows = 1000, string database = "master", bool stopOnError = false, bool discard = false) =>
    Call<QueryResult>("query.execute", new QueryArgs(info.Id, session ?? sessionId, database, sql, query ?? Guid.NewGuid().ToString(), maxRows, timeout, startLine, StopOnError: stopOnError, DiscardResults: discard));
// Rows stay in the backend's result store; read them back as the results worker would, from the stored pages.
List<string?[]> RowsOf(ResultDescriptor set) => LiveResultChecks.RowsOf(service.Results, set);
List<string> Texts(QueryResult value) => LiveResultChecks.Texts(value);
// Each live suite reports its time, which LiveGroups.Suites uses to balance CI's live groups.
var reached = new List<string>();
async Task Suite(string name, Func<Task> run)
{
    reached.Add(name);
    if (!LiveGroups.Runs(liveGroup, name)) return;
    var watch = System.Diagnostics.Stopwatch.StartNew();
    await run();
    Console.WriteLine("Live suite " + name + ": " + watch.Elapsed.TotalSeconds.ToString("0", System.Globalization.CultureInfo.InvariantCulture) + " s");
}
try
{
    await Suite("Query", async () =>
    {
        QueryResult result;
        var discovered = await Call<List<DatabaseInfo>>("connections.databases", Live("DatabaseThatDoesNotExist"));
        Check(discovered.Any(database => database.Name == "master") && discovered.Any(database => database.Name == "tempdb"), "live database discovery ignores a stale selected database and closes its temporary connection");
        var rejected = new ConnectOptions(server, "master", "sql", "varia_no_such_login_" + Guid.NewGuid().ToString("N")[..8], "never-shown-marker", true);
        foreach (var method in new[] { "connections.connect", "connections.databases" })
        {
            try { await Call<object>(method, rejected); throw new Exception("A login that does not exist was accepted by " + method); }
            catch (RequestException error)
            {
                // Login failed is 18456, class 14; a server that accepts only Windows authentication sometimes closes the pipe
                // before SqlClient reads it, which SqlClient reports as 233, class 20.
                Check(error.Code == "SQL_ERROR" && error.Details is { Number: 18456, Class: 14, State: not null, Server.Length: > 0 } or { Number: 233, Class: 20, State: not null, Server.Length: > 0 } && !error.Message.Contains("never-shown-marker")
                    && !JsonSerializer.Serialize(error.Details).Contains("never-shown-marker"), method + " answers a failed login with its number, state, class and server, and never the password");
            }
        }
        await ConnectionFailureChecks.PoolBlockingAsync(Check, rejected);
        // Development servers (the local one, CI's container) have self-signed certificates: without Trust server certificate,
        // connect and Load databases fail with the reason the Connect dialog offers to fix. A server with a trusted certificate
        // connects instead, and then there is nothing to check.
        var validated = Live("master") with { TrustServerCertificate = false, Encrypt = "mandatory" };
        foreach (var method in new[] { "connections.connect", "connections.databases" })
        {
            try
            {
                var opened = await Call<object>(method, validated);
                if (opened is ConnectionInfo trusted) await Call<object>("connections.disconnect", new ConnectionArgs(trusted.Id));
                Console.WriteLine(method + ": the server's certificate is trusted here, so the untrusted-certificate check is skipped.");
            }
            catch (RequestException error)
            {
                Check(error.Code == "SQL_ERROR" && error.Details is { Reason: ErrorDetailsLimits.Certificate, Class: 20, Server.Length: > 0 },
                    method + " answers an untrusted server certificate with the reason certificate and SqlClient's own message: " + error.Code + " " + error.Details?.Number + " " + error.Message);
            }
        }

        // A Kerberos ticket that expires while connected: every later open says to run kinit, and works again after it.
        var signIn = Guid.NewGuid().ToString();
        var production = service.Open;
        service.Open = ConnectionFailureChecks.ExpiredTicket;
        try
        {
            async Task<string> Refused(Func<Task> call)
            {
                try { await call(); return "accepted"; }
                catch (RequestException error) { return error.Code == "AUTH_KERBEROS" && error.Message == ConnectionFailures.Messages.Expired && error.Details is null ? "kinit" : error.Code + ": " + error.Message; }
            }
            var refusals = new[]
            {
                await Refused(() => Run("SELECT 1;", session: signIn)),
                await Refused(() => Call<List<DatabaseInfo>>("databases.list", new ConnectionArgs(info.Id))),
                await Refused(() => Call<TableColumnsResult>("tables.columns", new TableArgs(info.Id, "master", "sys", "objects")))
            };
            Check(refusals.All(answer => answer == "kinit"), "a query session and database and column lists say to run kinit when the ticket has expired: " + string.Join(", ", refusals));
            var script = await Call<ScriptResult>("scripting.script", new ScriptArgs(info.Id, Guid.NewGuid().ToString(), [new ObjectRefDto("table", "master", "dbo", "VariaNoSuchTable")], "create", ScriptingLiveChecks.Defaults(json)));
            Check(script.Error is { Code: "AUTH_KERBEROS", Retryable: true } && script.Error.Message.EndsWith(ConnectionFailures.Messages.Expired, StringComparison.Ordinal) && script.Text is null,
                "Script As shows an expired ticket's kinit advice as its error value, as Object Explorer does: " + script.Error?.Code);
            var node = await Call<ExplorerChildrenResult>("explorer.children", new ExplorerChildrenArgs(info.Id, Guid.NewGuid().ToString(), new NodeRefDto("folder", Owner: new ObjectRefDto("server"), Folder: "logins")));
            Check(node.Error is { Code: "AUTH_KERBEROS", Retryable: true } && node.Error.Message == ConnectionFailures.Messages.Expired && node.Nodes.Count == 0,
                "Object Explorer shows an expired ticket's kinit advice on the node, which Retry loads again");
        }
        finally { service.Open = production; }
        Check((await Run("SELECT 1;", session: signIn)).Status == "completed", "after kinit, the tab whose session could not sign in opens a new one");

        // A Microsoft Entra sign-in revoked while connected, through the production open (only the open inside it fails, as
        // SqlClient does when the provider recorded that a sign-in is needed): every later open says to connect again, a
        // value where Kerberos's advice is one.
        var entraSession = Guid.NewGuid().ToString();
        var opener = service.OpenConnection;
        service.OpenConnection = (_, _) =>
        {
            var id = Guid.NewGuid();
            service.Entra.Attempts.Record(id, new Varia.Backend.Entra.InteractionRequired(EntraChecks.Request()));
            throw EntraChecks.ProviderFailure(id);
        };
        try
        {
            async Task<string> Expired(Func<Task> call)
            {
                try { await call(); return "accepted"; }
                catch (Exception error) { return error is RequestException { Code: "AUTH_ENTRA", Message: Varia.Backend.Entra.EntraFailures.Messages.SignInExpired, Details: null } ? "connect again" : error.GetType().Name + ": " + error.Message; }
            }
            var answers = new[]
            {
                await Expired(() => Run("SELECT 1;", session: entraSession)),
                await Expired(() => Call<List<DatabaseInfo>>("databases.list", new ConnectionArgs(info.Id))),
                await Expired(() => Call<TableColumnsResult>("tables.columns", new TableArgs(info.Id, "master", "sys", "objects")))
            };
            Check(answers.All(answer => answer == "connect again"), "a query session and database and column lists answer AUTH_ENTRA (connect again) when the Entra sign-in must be repeated: " + string.Join(", ", answers));
            // These answer values; an escaped AUTH_ENTRA becomes a null here, so the check says which.
            async Task<T?> Value<T>(Func<Task<T>> call) where T : class { try { return await call(); } catch (RequestException) { return null; } }
            var script = await Value(() => Call<ScriptResult>("scripting.script", new ScriptArgs(info.Id, Guid.NewGuid().ToString(), [new ObjectRefDto("table", "master", "dbo", "VariaNoSuchTable")], "create", ScriptingLiveChecks.Defaults(json))));
            Check(script?.Error is { Code: "AUTH_ENTRA", Retryable: true } && script.Error.Message.EndsWith(Varia.Backend.Entra.EntraFailures.Messages.SignInExpired, StringComparison.Ordinal) && script.Text is null,
                "Script As shows a revoked Entra sign-in as its retryable error value: " + (script is null ? "an envelope error" : script.Error?.Code));
            var node = await Value(() => Call<ExplorerChildrenResult>("explorer.children", new ExplorerChildrenArgs(info.Id, Guid.NewGuid().ToString(), new NodeRefDto("folder", Owner: new ObjectRefDto("server"), Folder: "logins"))));
            Check(node?.Error is { Code: "AUTH_ENTRA", Retryable: true } && node.Error.Message == Varia.Backend.Entra.EntraFailures.Messages.SignInExpired && node.Nodes.Count == 0,
                "Object Explorer shows a revoked Entra sign-in on the node, which Retry loads again: " + (node is null ? "an envelope error" : node.Error?.Code));
            var described = await Value(() => Call<ActionDescribeResult>("actions.describe", new ActionDescribeArgs(info.Id, Guid.NewGuid().ToString(), "deleteObject", new ObjectRefDto("table", "master", "dbo", "VariaNoSuchTable"))));
            Check(described?.Error is { Code: "AUTH_ENTRA", Retryable: true } && described.Error.Message == Varia.Backend.Entra.EntraFailures.Messages.SignInExpired && described.DeleteTarget is null,
                "an object action shows a revoked Entra sign-in as its retryable error value: " + (described is null ? "an envelope error" : described.Error?.Code + " " + described.Error?.Message));
        }
        finally { service.OpenConnection = opener; }
        Check((await Run("SELECT 1;", session: entraSession)).Status == "completed", "after connecting again, the tab whose session could not sign in opens a new one");
        var columns = await Call<TableColumnsResult>("tables.columns", new TableArgs(info.Id, "master", "sys", "objects"));
        Check(columns.Columns.Count > 2 && columns.Columns[0] == new ColumnInfo("name", "sysname") && columns.Columns[1] == new ColumnInfo("object_id", "int") && !columns.Truncated, "table columns come in column order with their types");
        try { await Call<TableColumnsResult>("tables.columns", new TableArgs(info.Id, "master", "sys", "objects]")); throw new Exception("A closing bracket matched another table"); }
        catch (RequestException error) { Check(error.Code == "NOT_FOUND", "table columns quote names, so a bracket cannot change which table they read"); }
        result = await Run("SELECT DB_NAME();", timeout: 0);
        Check(result.Status == "completed", "zero timeout allows execution without a deadline");
        result = await Run("SET STATISTICS TIME, IO ON;\nGO\nCREATE TABLE #VariaBatchTest (id int);\nINSERT #VariaBatchTest VALUES (1);\nGO\nINSERT #VariaBatchTest VALUES (2);\nGO 2\nSELECT COUNT(*) AS count FROM #VariaBatchTest;\nGO");
        Check(result.Status == "completed" && result.CompletedBatches == 5, "batches and repeats execute on one session");
        Check(Convert.ToInt32(RowsOf(result.ResultSets.Last())[0][0]) == 3, "temporary table persists across GO");
        Check(Texts(result).Any(value => value.Contains("CPU time", StringComparison.OrdinalIgnoreCase)) && Texts(result).Any(value => value.Contains("logical reads", StringComparison.OrdinalIgnoreCase)), "TIME and IO messages reach output");
        result = await Run("SELECT COUNT(*) FROM #VariaBatchTest;");
        Check(result.Status == "completed" && Texts(result).Any(value => value.Contains("CPU time", StringComparison.OrdinalIgnoreCase)), "SET options and temp tables persist across Execute calls");
        result = await Run("SELECT 'isolated';", Guid.NewGuid().ToString());
        Check(!Texts(result).Any(value => value.Contains("CPU time", StringComparison.OrdinalIgnoreCase)), "statistics settings do not leak to another query tab");
        result = await Run("DECLARE @value int = 1;\nGO\nSELECT @value;\nGO\nPRINT 'runs after the error';", startLine: 20);
        Check(result.Status == "completedWithErrors" && result.Error?.Message.Contains("Line 22") == true, "variables are batch scoped and selected-text line offsets are mapped");
        Check(result.CompletedBatches == 3 && Texts(result).Contains("runs after the error"), "later batches run after a batch's error, as in SSMS");
        result = await Run("DECLARE @value int = 1;\nGO\nSELECT @value;\nGO\nPRINT 'SHOULD_NOT_RUN';", startLine: 20, stopOnError: true);
        Check(result.Status == "failed" && result.CompletedBatches == 1 && !Texts(result).Any(value => value.Contains("SHOULD_NOT_RUN")), "with stopOnError, later batches stop on error");
        result = await Run("SELECT 42 AS retained; PRINT 'before error';\nGO\nTHROW 51000, 'expected failure', 1;\nGO\nPRINT 'SHOULD_NOT_RUN';", stopOnError: true);
        Check(result.Status == "failed" && RowsOf(result.ResultSets[0]).Count == 1 && Texts(result).Contains("before error"), "partial results and messages survive later batch errors");
        result = await Run("SET STATISTICS TIME, IO OFF;\nGO\nSELECT * FROM #VariaBatchTest;");
        Check(result.Status == "completed" && !Texts(result).Any(value => value.Contains("logical reads", StringComparison.OrdinalIgnoreCase)), "statistics OFF applies to subsequent batches");
        result = await Run("SET STATISTICS XML ON;\nGO\nSELECT COUNT(*) AS planned FROM #VariaBatchTest;\nGO\nSET STATISTICS XML OFF;");
        Check(result.Status == "completed" && result.ResultSets.Any(set => set.Kind == "executionPlan" && Convert.ToString(RowsOf(set)[0][0])!.Contains("ShowPlanXML")), "STATISTICS XML preserves raw plan output");
        result = await Run("SET STATISTICS PROFILE ON;\nGO\nSELECT COUNT(*) AS profiled FROM #VariaBatchTest;\nGO\nSET STATISTICS PROFILE OFF;");
        Check(result.Status == "completed" && result.ResultSets.Any(set => set.Columns.Any(column => column.Name == "Rows") && set.Columns.Any(column => column.Name == "Executes")), "STATISTICS PROFILE returns additional result sets");
        result = await Run("SET SHOWPLAN_XML ON;\nGO\nSELECT COUNT(*) AS estimated FROM #VariaBatchTest;\nGO\nSET SHOWPLAN_XML OFF;");
        Check(result.Status == "completed" && result.ResultSets.Count > 0 && result.ResultSets.All(set => set.Kind == "executionPlan"), "estimated showplan batches are passed through unchanged");
        foreach (var mode in new[] { "SHOWPLAN_TEXT", "SHOWPLAN_ALL" })
        {
            result = await Run("SET " + mode + " ON;\nGO\nSELECT COUNT(*) FROM #VariaBatchTest;\nGO\nSET " + mode + " OFF;");
            Check(result.Status == "completed" && result.ResultSets.Count > 0 && result.ResultSets.All(set => set.Kind == "rows"), mode + " preserves estimated plan result sets");
        }
        result = await Run("SELECT 1 AS before_error; SELECT 1/0 AS failed;\nSELECT 2 AS after_error; PRINT 'after statement error';\nGO\nPRINT 'SHOULD_NOT_RUN';", startLine: 5, stopOnError: true);
        Check(result.Status == "failed" && result.ResultSets.Any(set => set.Columns[0].Name == "after_error" && RowsOf(set).Count == 1) && Texts(result).Contains("after statement error"),
            "statement-level errors leave the rest of the batch to SQL Server, as in SSMS");
        Check(result.Error?.Message.Contains("Msg 8134") == true && result.Error.Message.Contains("Line 5") && result.CompletedBatches == 0 && !Texts(result).Contains("SHOULD_NOT_RUN"),
            "a batch with a statement-level error reports its mapped line and stops later batches");
        result = await Run("SELECT hierarchyid::GetRoot() AS h, geography::Point(1, 2, 4326) AS g, CAST(NULL AS hierarchyid) AS n, CAST(12345678901234567890123456789012345678 AS decimal(38,0)) AS d;");
        Check(result.Status == "completed" && Convert.ToString(RowsOf(result.ResultSets[0])[0][0]) == "0x" && Convert.ToString(RowsOf(result.ResultSets[0])[0][1])!.StartsWith("0xE6100000")
            && RowsOf(result.ResultSets[0])[0][2] is null && Convert.ToString(RowsOf(result.ResultSets[0])[0][3]) == "12345678901234567890123456789012345678",
            "CLR UDT values and decimals beyond System.Decimal are displayed instead of failing the script");
        result = await Run("DECLARE @i int = 0; WHILE @i < 50 BEGIN SELECT 1/0; SET @i += 1; END");
        Check(result.Status == "completedWithErrors" && result.Error?.Message.Contains("and 30 more errors") == true, "errors repeated by a running batch are counted, not accumulated");
        result = await Run("SELECT id, 10 / (id - 5) AS v FROM (VALUES (1), (2), (3), (4), (5), (6)) AS t(id);");
        Check(result.Status == "completedWithErrors" && result.ResultSets[0].Incomplete && RowsOf(result.ResultSets[0]).Count < 6, "a result set cut short by a statement error is marked incomplete");
        // When SqlClient's CommandTimeout and the script's token expired on the same timer tick, SqlClient could leave the
        // session one response behind: the next execution in that tab returned nothing and each later one the previous one's
        // results. The race needs the deadline to land in NextResultAsync, and it is likeliest while the timeout paths are
        // still cold, so this runs before any other timeout and in many tabs at once (2 to 6 of 24 fell behind without the fix).
        var inStep = await Task.WhenAll(Enumerable.Range(0, 24).Select(async index =>
        {
            var tab = Guid.NewGuid().ToString();
            try
            {
                // The session opens first, so the script's deadline and the command's start are as close as they can be.
                await Run("SELECT 0;", tab);
                var timedOut = await Run("SELECT 1/0; RAISERROR ('flush', 0, 1) WITH NOWAIT;\nWAITFOR DELAY '00:00:05';", tab, timeout: 1);
                var probes = new List<string?>();
                for (var probe = 1; probe <= 2; probe++)
                {
                    var answer = await Run("SELECT 'tab " + index + " probe " + probe + "';", tab);
                    probes.Add(answer.Status == "completed" && answer.ResultSets.Count == 1 ? RowsOf(answer.ResultSets[0]).SingleOrDefault()?[0] : answer.Status);
                }
                return timedOut.Status == "timedOut" && probes.SequenceEqual(["tab " + index + " probe 1", "tab " + index + " probe 2"]) ? null : timedOut.Status + ": " + string.Join(", ", probes);
            }
            finally { await Call<object>("query.session.close", new SessionArgs(tab)); }
        }));
        Check(inStep.All(failure => failure is null), "a script timeout leaves its tab's session in step with its requests: " + string.Join(" | ", inStep.Where(failure => failure is not null)));
        // Timers fire through the thread pool, a script's deadline among them, and managed SNI's opens hold pool threads in
        // socket calls while they log in: the check above failed on CI's Linux runners when its 24 opens left the 1 s deadline
        // to fire after the 5 s WAITFOR had finished (completedWithErrors at 5 s). Half of ThreadPoolFloor's threads held in
        // Thread.Sleep stand in for them: the pool adds threads at once for a thread blocked in Monitor.Wait or Task.Wait, but
        // not for one in a socket call or a sleep.
        {
            var holders = ThreadPoolFloor.Threads / 2;
            var started = 0;
            var released = false;
            for (var held = 0; held < holders; held++)
                ThreadPool.UnsafeQueueUserWorkItem(_ => { Interlocked.Increment(ref started); while (!Volatile.Read(ref released)) Thread.Sleep(10); }, null);
            QueryResult heldResult;
            try { heldResult = await Run("WAITFOR DELAY '00:00:05';", timeout: 1); }
            finally { Volatile.Write(ref released, true); }
            Check(heldResult.Status == "timedOut" && heldResult.ElapsedMs < 4000,
                "a script's deadline fires on time while session opens hold pool threads (" + heldResult.Status + " after " + heldResult.ElapsedMs + " ms, " + Volatile.Read(ref started) + " of " + holders + " holders started)");
        }
        // RAISERROR WITH NOWAIT flushes the buffered error to the client before the batch waits.
        result = await Run("SELECT 1/0; RAISERROR ('flush', 0, 1) WITH NOWAIT;\nWAITFOR DELAY '00:00:05';", timeout: 1);
        Check(result.Status == "timedOut" && result.Error?.Message.Contains("Msg 8134") == true, "errors raised before a timeout are still reported");
        // Now and then SqlClient ends a cancelled batch's reader as if the batch had finished, raising nothing (1 of 24 tabs above
        // reported completedWithErrors after 1 s of its WAITFOR). Cancelling just as the reader ends stands in for it.
        {
            var tab = Guid.NewGuid().ToString();
            var stoppedId = Guid.NewGuid().ToString();
            service.ReaderEnded = () => Call<object>("query.cancel", new CancelArgs(stoppedId)).GetAwaiter().GetResult();
            try { result = await Run("SELECT 1/0; RAISERROR ('flush', 0, 1) WITH NOWAIT;", tab, query: stoppedId); }
            finally { service.ReaderEnded = null; }
            var probe = await Run("SELECT 'in step';", tab);
            await Call<object>("query.session.close", new SessionArgs(tab));
            Check(result.Status == "cancelled" && result.Error?.Code == "CANCELLED" && result.CompletedBatches == 0 && result.Error.Message.Contains("Msg 8134")
                && probe.Status == "completed" && RowsOf(probe.ResultSets[0]).SingleOrDefault()?[0] == "in step",
                "a batch whose token fired before its reader ended is reported stopped, not finished, and its session stays in step: " + result.Status + " " + result.CompletedBatches);
        }
        result = await Run("SELECT 1;", database: "VariaDatabaseThatDoesNotExist");
        Check(result.Status == "failed" && result.Error?.Message.Contains("Msg 911") == true && result.Error.BatchNumber == 0, "a missing target database fails before any batch runs");
        result = await Run("SELECT DB_NAME();");
        Check(result.Status == "completed" && Convert.ToString(RowsOf(result.ResultSets[0])[0][0]) == "master", "the session recovers after a failed database change");
        result = await Run("SELECT 1 AS a;\nGO\nSELECT * FROM dbo.VariaTableThatDoesNotExist;");
        Check(result.Status == "completedWithErrors" && result.CompletedBatches == 2 && result.ResultSets.Count == 1 && result.Error?.Message.Contains("Msg 208") == true, "compile errors in later batches keep earlier output");
        result = await Run("RAISERROR ('expected informational message', 10, 1); PRINT 'expected print';");
        Check(result.Status == "completed" && result.Messages.Where(entry => entry.Text is "expected informational message" or "expected print").Count(entry => entry.Kind == "print") == 2,
            "low severity informational messages do not become errors and are marked as printed by the script (print)");
        // An aggregate over a NULL warns (8153, severity 10) under the default ANSI_WARNINGS: SQL Server's own message, which must not open the strip.
        result = await Run("SELECT SUM(x) AS total FROM (VALUES (1), (NULL)) AS v(x);");
        Check(result.Status == "completed" && result.Messages.Any(entry => entry.Kind == "server" && entry.Text.StartsWith("Warning: Null value is eliminated")) && result.Messages.All(entry => entry.Kind != "print"),
            "SQL Server's own warnings (8153) are server messages, not print: " + string.Join(" | ", result.Messages.Select(entry => entry.Kind + ":" + entry.Text)));
        result = await Run("USE tempdb;\nGO\nSELECT DB_NAME();");
        Check(result.Status == "completed" && result.Database == "tempdb" && Convert.ToString(RowsOf(result.ResultSets[0])[0][0]) == "tempdb", "USE persists across batches and returns the new database context");
        result = await Run("SELECT DB_NAME();", database: result.Database);
        Check(result.Database == "tempdb" && Convert.ToString(RowsOf(result.ResultSets[0])[0][0]) == "tempdb", "returned database context persists across Execute calls");
        result = await Run("USE master; THROW 51000, 'expected context failure', 1;", database: "tempdb");
        Check(result.Status == "completedWithErrors" && result.Database == "master", "database context is retained even when a later statement fails");
        result = await Run("BEGIN TRANSACTION; INSERT #VariaBatchTest VALUES (9);\nGO\nSELECT @@TRANCOUNT AS openTransactions, COUNT(*) AS count FROM #VariaBatchTest;");
        Check(result.Status == "completed" && Convert.ToInt32(RowsOf(result.ResultSets[0])[0][0]) == 1 && Convert.ToInt32(RowsOf(result.ResultSets[0])[0][1]) == 4, "GO does not commit an explicit transaction");
        result = await Run("SELECT @@TRANCOUNT; ROLLBACK; SELECT COUNT(*) FROM #VariaBatchTest;");
        Check(result.Status == "completed" && Convert.ToInt32(RowsOf(result.ResultSets[0])[0][0]) == 1 && Convert.ToInt32(RowsOf(result.ResultSets[1])[0][0]) == 3, "transactions persist between Execute calls until explicitly ended");
        var lockSession = Guid.NewGuid().ToString();
        var lockName = "VariaLockTest-" + lockSession;
        result = await Run($"BEGIN TRANSACTION; EXEC sp_getapplock @Resource = '{lockName}', @LockMode = 'Exclusive', @LockOwner = 'Transaction';", lockSession);
        Check(result.Status == "completed", "a tab can hold a transaction-owned lock");
        await Call<object>("query.session.close", new SessionArgs(lockSession));
        // The probe opens in tempdb so it cannot reuse a pooled session connection, then locks in master.
        result = await Run($"USE master; BEGIN TRANSACTION; DECLARE @granted int; EXEC @granted = sp_getapplock @Resource = '{lockName}', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 3000; SELECT @granted; ROLLBACK;", Guid.NewGuid().ToString(), database: "tempdb");
        Check(result.Status == "completed" && Convert.ToInt32(RowsOf(result.ResultSets[0])[0][0]) >= 0, "closing a tab rolls back its open transaction and releases its locks");
        try { await Run("INSERT #VariaBatchTest VALUES (9);\nGO\nSELECT 1;\nGO 0"); throw new Exception("Invalid script executed"); }
        catch (RequestException error) { Check(error.Code == "INVALID_SCRIPT", "invalid GO fails preflight"); }
        result = await Run("SELECT COUNT(*) FROM #VariaBatchTest;");
        Check(result.Status == "completed" && Convert.ToInt32(RowsOf(result.ResultSets[0])[0][0]) == 3, "invalid GO executes none of the earlier batches");
        var slowId = Guid.NewGuid().ToString();
        var slow = Run("SELECT 7 AS retained;\nGO\nWAITFOR DELAY '00:00:10';\nGO\nPRINT 'SHOULD_NOT_RUN';", query: slowId);
        await Task.Delay(400);
        try { await Run("SELECT 1;"); throw new Exception("Concurrent query accepted"); }
        catch (RequestException error) { Check(error.Code == "SESSION_BUSY", "a tab cannot run overlapping scripts"); }
        await Call<object>("query.cancel", new CancelArgs(slowId));
        result = await slow;
        Check(result.Status == "cancelled" && result.CompletedBatches == 1 && result.ResultSets.Count == 1, "cancel retains output and skips remaining batches");
        result = await Run("WAITFOR DELAY '00:00:00.700';\nGO\nWAITFOR DELAY '00:00:00.700';\nGO\nPRINT 'SHOULD_NOT_RUN';", timeout: 1);
        Check(result.Status == "timedOut" && result.CompletedBatches == 1, "one deadline covers the entire script");
        result = await Run("SELECT TOP (10) object_id FROM sys.all_objects;\nGO 2\nPRINT 'after display cap';", maxRows: 2);
        Check(result.Status == "completed" && result.ResultSets.Sum(set => RowsOf(set).Count) == 2 && Texts(result).Contains("after display cap"), "display limits do not skip later SQL");
        // The limit is on the rows a query returns: the plan SET STATISTICS XML returns after them is kept past it.
        result = await Run("SET STATISTICS XML ON;\nSELECT TOP (10) object_id FROM sys.all_objects;\nSET STATISTICS XML OFF;", maxRows: 2);
        var planned = result.ResultSets.Where(set => set.Kind == "executionPlan").ToList();
        Check(result.Status == "completed" && result.ResultSets.Where(set => set.Kind == "rows").Sum(set => set.RowsStored) == 2
            && result.ResultSets.Any(set => set.Kind == "rows" && set.Truncated == "rowLimit") && planned.Count == 1 && planned[0] is { RowsStored: 1, Truncated: null },
            "a row limit cuts the rows and keeps the execution plan returned after them");
        // Nor does a plan count as one of the limit's rows: five rows are kept of the eleven, whatever plans come between.
        result = await Run("SET STATISTICS XML ON;\nSELECT TOP (1) object_id FROM sys.all_objects;\nSELECT TOP (10) object_id FROM sys.all_objects;\nSET STATISTICS XML OFF;", maxRows: 5);
        planned = result.ResultSets.Where(set => set.Kind == "executionPlan").ToList();
        Check(result.Status == "completed" && result.ResultSets.Where(set => set.Kind == "rows").Select(set => set.RowsStored).SequenceEqual([1L, 4L])
            && planned.Count == 2 && planned.All(set => set is { RowsStored: 1, Truncated: null }),
            "a plan's row is not counted against the row limit");
        // Discard results after execution: every row is read and none kept, the statements all run and say what they
        // did, and a plan asked for with the rows is kept. A set under a plan's column name is looked at, and is rows.
        result = await Run("SELECT TOP (10) object_id FROM sys.all_objects;\nSELECT CAST(N'<a/>' AS nvarchar(max)) AS [Microsoft SQL Server 2005 XML Showplan];\nSELECT name, CAST(N'<a/>' AS xml) AS x FROM (VALUES (N'a'), (N'b')) AS v(name);\nGO\nPRINT 'after discarded';", discard: true);
        Check(result.Status == "completed" && result.ResultSets.Count == 0 && result.DiscardedResultSets == 3 && Texts(result).Contains("after discarded")
            && Texts(result).Contains("(10 rows affected)") && Texts(result).Contains("Discard results after execution is on: 3 result sets (13 rows) were read and not kept."),
            "discarding results reads every row, keeps none and says how many: " + string.Join(" | ", Texts(result)));
        result = await Run("SET STATISTICS XML ON;\nSELECT TOP (10) object_id FROM sys.all_objects;\nSET STATISTICS XML OFF;", discard: true);
        Check(result.Status == "completed" && result.ResultSets.Count == 1 && result.ResultSets[0] is { Kind: "executionPlan", RowsStored: 1, Truncated: null } && result.DiscardedResultSets == 1
            && Texts(result).Contains("Discard results after execution is on: 1 result set (10 rows) was read and not kept."),
            "discarding results keeps the execution plan returned with them: " + string.Join(" | ", Texts(result)));
        // A run that is cut short says how many rows it had read, whichever way they were read past (long values go
        // another way), and leaves the session as any timed-out run does.
        foreach (var column in new[] { "a.object_id", "CAST(a.name AS nvarchar(max))" })
        {
            result = await Run("SELECT " + column + " FROM sys.all_objects AS a CROSS JOIN sys.all_objects AS b CROSS JOIN sys.all_objects AS c;", timeout: 1, discard: true);
            var note = Texts(result).FirstOrDefault(text => text.StartsWith("Discard results after execution is on: 1 result set (", StringComparison.Ordinal)) ?? "";
            Check(result.Status == "timedOut" && result.ResultSets.Count == 0 && note.EndsWith(" rows) was read and not kept.", StringComparison.Ordinal) && !note.Contains("(0 rows)"),
                "a discarded read that times out says how many rows it read (" + column + "): " + note);
        }
        result = await Run("SELECT 1 AS after_discard;", discard: true);
        Check(result.Status == "completed" && Texts(result).Contains("Discard results after execution is on: 1 result set (1 row) was read and not kept."), "the session runs on after a discarded read that timed out");
        await Call<object>("query.session.close", new SessionArgs(sessionId));
        result = await Run("SELECT * FROM #VariaBatchTest;");
        Check(result.Status == "completedWithErrors" && result.Error?.Message.Contains("Msg 208") == true, "closing a tab removes temporary objects and session state");
    });
    await Suite("Live", () => LiveChecks.LiveAsync(Check, service, info, Live("tempdb"), json));
    await Suite("LiveData", () => LiveDataChecks.RunAsync(Check, service, info, Live, json));
    await Suite("LiveTableData", () => LiveTableDataChecks.RunAsync(Check, service, Live, json));
    await Suite("ExplorerStatus", () => ExplorerStatusLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("Execution", () => ExecutionLiveChecks.RunAsync(Check, service, info, json));
    await Suite("ResultName", () => ResultNameLiveChecks.RunAsync(Check, service, info, json));
    await Suite("EstimatedPlans", async () =>
    {
        await EstimatedPlanChecks.RunAsync(Check, service, info, json);
        await SessionEstimatedPlanChecks.RunAsync(Check, service, info, json);
    });
    await Suite("QueryParse", () => QueryParseChecks.RunLiveAsync(Check, service, info, json));
    await Suite("Transaction", () => TransactionLiveChecks.RunAsync(Check, service, info, json));
    await Suite("MultiQuery", () => MultiQuerySqlChecks.RunLiveAsync(Check, service, info, Live, json));
    await Suite("LiveResult", () => LiveResultChecks.RunAsync(Check, service, info, Live("master"), json));
    await Suite("ClientStatistics", () => ClientStatisticsChecks.RunAsync(Check, service, info, json));
    await Suite("CellLength", () => CellLengthLiveChecks.RunAsync(Check, service, info, json));
    await Suite("Explorer", () => ExplorerLiveChecks.RunAsync(Check, service, info, Live, sqlUser, json));
    await Suite("Scripting", () => ScriptingLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("ScriptingInjection", () => ScriptingLiveChecks.InjectionMatrixAsync(Check, service, info, Live, json));
    await Suite("Action", () => ActionLiveChecks.RunAsync(Check, service, info, Live("master"), json));
    await Suite("ServerFiles", () => ServerFilesLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("Seam", () => SeamLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("DatabaseState", () => DatabaseStateLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("RenameDatabase", () => RenameDatabaseLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("Detach", () => DetachLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("ActionProgress", () => ActionProgressLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("Attach", () => AttachLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("Restore", () => RestoreLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("Login", () => LoginLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("LoginListing", () => LoginListingLiveChecks.RunAsync(Check, service, info, json));
    await Suite("LoginAction", () => LoginActionLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("LoginDelete", () => LoginDeleteLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("Unlock", () => UnlockLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("LoginProperties", () => LoginPropertiesLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("Securables", () => SecurablesLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("LoginKinds", () => LoginKindsLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("DatabaseProperties", () => DatabasePropertiesLiveChecks.RunAsync(Check, service, info, json));
    await Suite("TableProperties", () => TablePropertiesLiveChecks.RunAsync(Check, service, info, json));
    await Suite("Designer", () => DesignerLiveChecks.RunAsync(Check, service, info, Live("master"), json));
    await Suite("NewDatabase", () => NewDatabaseLiveChecks.RunAsync(Check, service, info, json));
    await Suite("Ssis", () => SsisLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("Activity", () => ActivityLiveChecks.RunAsync(Check, service, info));
    await Suite("ActivitySource", () => ActivitySourceLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("ActivityResources", () => ActivityResourceLiveChecks.RunAsync(Check, service, info, json));
    await Suite("ActivityQuery", () => ActivityQueryLiveChecks.RunAsync(Check, service, info));
    await Suite("ActivityAction", () => ActivityActionLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("ActivityMemory", () => ActivityMemoryChecks.LiveAsync(Check, service, info, json));
    await Suite("Deadlocks", () => DeadlockChecks.LiveAsync(Check, service, info, json));
    await Suite("SsisCreate", () => SsisCreateLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("Entra", () => EntraChecks.LiveAsync(Check, Live("master"), json));
    await Suite("Agent", () => AgentLiveChecks.RunAsync(Check, service, info, json));
    await Suite("SsisDeploy", () => SsisDeployLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("SsisEnvMatrix", () => SsisEnvMatrixLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("QueryStore", () => QueryStoreLiveChecks.RunAsync(Check, service, info, json));
    await Suite("AgentService", () => AgentActionLiveChecks.ServiceAsync(Check, service, info, json));
    await Suite("SsisScriptMatrix", () => SsisScriptMatrixLiveChecks.RunAsync(Check, service, info, Live, json));
    await Suite("SsisEngineParity", () => SsisEngineParityLiveChecks.RunAsync(Check, service, info, Live, json));
    Check(LiveGroups.Covers(reached), "the live suites are LiveGroups.Suites, in order: " + string.Join(", ", reached));
    Console.WriteLine(liveGroup is null
        ? "Passed " + passed + " total .NET checks including live SQL batches, statistics variants, isolation, failure, cancellation, timeout, and cleanup."
        : "Passed " + passed + " live .NET checks of " + (liveGroup.Suite is { } only ? "the suite " + only : "group " + liveGroup.Index + "/" + liveGroup.Count) + ".");
}
finally { await Call<object>("connections.disconnect", new ConnectionArgs(info.Id)); }
