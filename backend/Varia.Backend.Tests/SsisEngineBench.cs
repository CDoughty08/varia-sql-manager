using System.Data.Common;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Microsoft.Data.SqlClient;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Core.Plugins;
using Varia.Ssis.Core.Portability;
using Varia.Ssis.Engine;
using Varia.Ssis.Engine.ControlFlow;
using Varia.Ssis.Runner;

namespace Varia.Backend.Tests;

/// <summary>
/// Head-to-head SSIS Engine benchmark harness comparing <c>Varia.Ssis.Runner</c> (CLI IL/R2R) and
/// <see cref="SsisEngineExecutor"/> (warm in-process) against native Windows <c>DTExec.exe</c> across
/// cold start, Control Flow, Flat File I/O, synchronous Data Flow transforms, blocking transforms
/// (Sort, Spill, Aggregate, Merge Join), and live SQL Server OLE DB Source / FastLoad / Lookup pipelines.
/// Run by hand: <c>dotnet run --project backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj -c Release -- --ssis-engine-bench [--r2r &lt;exe&gt;] [--filter &lt;pattern&gt;] [--json &lt;path&gt;]</c>.
/// </summary>
internal static class SsisEngineBench
{
    public const string Argument = "--ssis-engine-bench";

    private sealed record SimpleColDef(string Name, string DataType, int? Length, int? Precision, int? Scale, int? CodePage, int SortKeyPos = 0);
    private sealed record WarmStats(double MedianMs, double MinMs, double MaxMs, double AllocMb, int Gen0, int Gen1, int Gen2);
    private sealed record BenchResult(
        string Id,
        string Category,
        long Rows,
        double DtExecMedianMs,
        double DtExecMinMs,
        double DtExecMaxMs,
        double VariaCliMedianMs,
        double VariaCliMinMs,
        double VariaCliMaxMs,
        WarmStats? VariaWarm,
        double? VariaR2RMs,
        string Note);

    public static async Task RunAsync(string[] args)
    {
        SsisCodePages.EnsureRegistered();

        string? r2rRunnerExe = null;
        string? filter = null;
        string? jsonOutPath = null;
        var server = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SERVER") ?? "localhost";

        for (var i = 1; i < args.Length; i++)
        {
            if (args[i] == "--r2r" && i + 1 < args.Length) r2rRunnerExe = args[++i];
            else if (args[i] == "--filter" && i + 1 < args.Length) filter = args[++i];
            else if (args[i] == "--json" && i + 1 < args.Length) jsonOutPath = args[++i];
            else if (args[i] == "--server" && i + 1 < args.Length) server = args[++i];
        }

        var dtExec = SsisEngineParityLiveChecks.DetectDtExec()
            ?? throw new InvalidOperationException("DTExec.exe was not found on this machine.");
        var dtExecPath = dtExec.Path;

        var repoRoot = FindRepoRoot();
        var runnerExe = Path.Combine(repoRoot, "backend", "Varia.Ssis.Runner", "bin", "Release", "net11.0",
            OperatingSystem.IsWindows() ? "Varia.Ssis.Runner.exe" : "Varia.Ssis.Runner");
        if (!File.Exists(runnerExe))
        {
            throw new FileNotFoundException($"Build Varia.Ssis.Runner in Release mode first: {runnerExe}");
        }

        var tempRoot = Path.Combine(Path.GetTempPath(), $"varia_ssis_bench_{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        var tempDb = $"VariaSsisBench_{Guid.NewGuid():N}"[..26];
        var dbCreated = false;

        var masterConnStr = BuildSqlClientConn(server, "master");
        var dbSqlConnStr = BuildSqlClientConn(server, tempDb);
        var oleDbConnStr = BuildOleDbConn(server, tempDb);
        var results = new List<BenchResult>();

        try
        {
            Console.WriteLine($"[Bench] Host: {Environment.ProcessorCount} logical CPUs, .NET {Environment.Version}");
            Console.WriteLine($"[Bench] DTExec: {dtExecPath} ({dtExec.Version})");
            Console.WriteLine($"[Bench] Runner: {runnerExe}");
            if (r2rRunnerExe is not null) Console.WriteLine($"[Bench] R2R Runner: {r2rRunnerExe}");

            var seedSw = Stopwatch.StartNew();
            await using (var mConn = new SqlConnection(masterConnStr))
            {
                await mConn.OpenAsync().ConfigureAwait(false);
                await using var cmd = mConn.CreateCommand();
                cmd.CommandText = $"CREATE DATABASE [{tempDb}] COLLATE SQL_Latin1_General_CP1_CI_AS;";
                await cmd.ExecuteNonQueryAsync().ConfigureAwait(false);
                dbCreated = true;
            }
            await SeedDatabaseAsync(dbSqlConnStr).ConfigureAwait(false);
            Console.WriteLine($"[Bench] Seeded SQL Server database {tempDb} in {seedSw.ElapsedMilliseconds} ms.");

            var csvInPath = Path.Combine(tempRoot, "bench_250k.csv");
            var csvOutPath = Path.Combine(tempRoot, "bench_250k_out.csv");
            GenerateCsvFixture(csvInPath, 250_000);

            bool Want(string id) => string.IsNullOrEmpty(filter) || id.Contains(filter, StringComparison.OrdinalIgnoreCase);

            async Task RunHeadToHeadAsync(string id, string cat, long rows, string dtsxPath, int runs = 3, int warmup = 1, Action? beforeEach = null, Func<Task>? beforeEachAsync = null)
            {
                var dtTimes = await MeasureProcessAsync(dtExecPath, ["/FILE", dtsxPath, "/REPORTING", "E"], runs, warmup, true, beforeEach, beforeEachAsync).ConfigureAwait(false);
                var vrTimes = await MeasureProcessAsync(runnerExe, ["run", dtsxPath], runs, warmup, true, beforeEach, beforeEachAsync).ConfigureAwait(false);
                var warm = await MeasureInProcessAsync(dtsxPath, runs, warmup, null, beforeEach, beforeEachAsync).ConfigureAwait(false);
                double? r2rMed = r2rRunnerExe is not null && File.Exists(r2rRunnerExe)
                    ? Median(await MeasureProcessAsync(r2rRunnerExe, ["run", dtsxPath], runs, warmup, true, beforeEach, beforeEachAsync).ConfigureAwait(false))
                    : null;
                Record(results, id, cat, rows, dtTimes, vrTimes, warm, r2rMed, "");
            }

            if (Want("A1"))
            {
                var dtTimes = await MeasureProcessAsync(dtExecPath, ["/?"], 7, 1, false).ConfigureAwait(false);
                var vrTimes = await MeasureProcessAsync(runnerExe, ["--version"], 7, 1, true).ConfigureAwait(false);
                double? r2rMed = r2rRunnerExe is not null && File.Exists(r2rRunnerExe)
                    ? Median(await MeasureProcessAsync(r2rRunnerExe, ["--version"], 7, 1, true).ConfigureAwait(false))
                    : null;
                Record(results, "A1_CliBareStartup", "Startup", 0, dtTimes, vrTimes, null, r2rMed, "DTExec /? vs Runner --version");
            }

            var emptyDtsx = WritePkg(tempRoot, "A2_Empty.dtsx", NewPackage("EmptyBench"));
            if (Want("A2"))
            {
                await RunHeadToHeadAsync("A2_EmptyPackage", "Startup", 0, emptyDtsx, runs: 7, warmup: 1).ConfigureAwait(false);
            }

            if (Want("A3"))
            {
                await MeasurePhaseBreakdownAsync(emptyDtsx, tempRoot).ConfigureAwait(false);
            }

            if (Want("B1"))
                await RunHeadToHeadAsync("B1_ControlFlow_WideDAG", "ControlFlow", 20, WritePkg(tempRoot, "B1.dtsx", BuildWideControlFlowDagPackage()), runs: 5, warmup: 1).ConfigureAwait(false);

            if (Want("B2"))
                await RunHeadToHeadAsync("B2_ForLoop_2000", "ControlFlow", 2_000, WritePkg(tempRoot, "B2.dtsx", BuildForLoopPackage(2_000))).ConfigureAwait(false);

            if (Want("B3"))
                await RunHeadToHeadAsync("B3_ExecuteSql_50", "ControlFlow", 50, WritePkg(tempRoot, "B3.dtsx", BuildExecuteSqlStormPackage(oleDbConnStr, 50))).ConfigureAwait(false);

            if (Want("C1"))
                await RunHeadToHeadAsync("C1_FlatFileRead_250k", "FlatFile", 250_000, WritePkg(tempRoot, "C1.dtsx", BuildFlatFileReadOnlyPackage(csvInPath))).ConfigureAwait(false);

            if (Want("C2"))
                await RunHeadToHeadAsync("C2_FlatFileCopy_250k", "FlatFile", 250_000, WritePkg(tempRoot, "C2.dtsx", BuildFlatFileCopyPackage(csvInPath, csvOutPath)),
                    beforeEach: () => { if (File.Exists(csvOutPath)) File.Delete(csvOutPath); }).ConfigureAwait(false);

            if (Want("D1"))
                await RunHeadToHeadAsync("D1_DerivedCol_250k", "Transform", 250_000, WritePkg(tempRoot, "D1.dtsx", BuildDerivedColumnPackage(oleDbConnStr))).ConfigureAwait(false);

            if (Want("D2"))
                await RunHeadToHeadAsync("D2_CondSplit_250k", "Transform", 250_000, WritePkg(tempRoot, "D2.dtsx", BuildConditionalSplitPackage(oleDbConnStr))).ConfigureAwait(false);

            if (Want("D3"))
                await RunHeadToHeadAsync("D3_DataConvCharMap_250k", "Transform", 250_000, WritePkg(tempRoot, "D3.dtsx", BuildDataConvCharMapPackage(oleDbConnStr))).ConfigureAwait(false);

            if (Want("D4"))
                await RunHeadToHeadAsync("D4_MulticastUnion_250k", "Transform", 750_000, WritePkg(tempRoot, "D4.dtsx", BuildMulticastUnionAllPackage(oleDbConnStr))).ConfigureAwait(false);

            if (Want("E1"))
                await RunHeadToHeadAsync("E1_Sort_50k_InMem", "Blocking", 50_000, WritePkg(tempRoot, "E1.dtsx", BuildSortPackage(oleDbConnStr, 50_000))).ConfigureAwait(false);

            if (Want("E2"))
                await RunHeadToHeadAsync("E2_Sort_250k", "Blocking", 250_000, WritePkg(tempRoot, "E2.dtsx", BuildSortPackage(oleDbConnStr, 250_000))).ConfigureAwait(false);

            if (Want("E3"))
                await RunHeadToHeadAsync("E3_Agg_LowCard_250k", "Blocking", 250_000, WritePkg(tempRoot, "E3.dtsx", BuildAggregatePackage(oleDbConnStr, false))).ConfigureAwait(false);

            if (Want("E4"))
                await RunHeadToHeadAsync("E4_Agg_HighCard_250k", "Blocking", 250_000, WritePkg(tempRoot, "E4.dtsx", BuildAggregatePackage(oleDbConnStr, true))).ConfigureAwait(false);

            if (Want("E5"))
                await RunHeadToHeadAsync("E5_MergeJoin_100k", "Blocking", 100_000, WritePkg(tempRoot, "E5.dtsx", BuildMergeJoinPackage(oleDbConnStr, 100_000))).ConfigureAwait(false);

            if (Want("F1"))
                await RunHeadToHeadAsync("F1_SqlSource_500k", "SQL", 500_000, WritePkg(tempRoot, "F1.dtsx", BuildSqlSourceOnlyPackage(oleDbConnStr, 500_000))).ConfigureAwait(false);

            if (Want("F2"))
                await RunHeadToHeadAsync("F2_SqlFastLoad_500k", "SQL", 500_000, WritePkg(tempRoot, "F2.dtsx", BuildSqlToSqlFastLoadPackage(oleDbConnStr, 500_000)),
                    beforeEachAsync: () => ExecSqlAsync(dbSqlConnStr, "TRUNCATE TABLE dbo.Bench_Dest;")).ConfigureAwait(false);

            if (Want("F3"))
                await RunHeadToHeadAsync("F3_LookupFull_250k", "SQL", 250_000, WritePkg(tempRoot, "F3.dtsx", BuildLookupPackage(oleDbConnStr))).ConfigureAwait(false);

            if (Want("F4"))
                await RunHeadToHeadAsync("F4_EndToEndETL_250k", "SQL", 250_000, WritePkg(tempRoot, "F4.dtsx", BuildEndToEndEtlPackage(oleDbConnStr)),
                    beforeEachAsync: () => ExecSqlAsync(dbSqlConnStr, "TRUNCATE TABLE dbo.Bench_EtlHigh; TRUNCATE TABLE dbo.Bench_EtlOther;")).ConfigureAwait(false);

            PrintSummary(results);

            if (!string.IsNullOrWhiteSpace(jsonOutPath))
            {
                var json = JsonSerializer.Serialize(results, new JsonSerializerOptions { WriteIndented = true });
                await File.WriteAllTextAsync(jsonOutPath, json).ConfigureAwait(false);
                Console.WriteLine($"[Bench] JSON results written to {jsonOutPath}");
            }
        }
        finally
        {
            if (dbCreated)
            {
                try
                {
                    await using var mConn = new SqlConnection(masterConnStr);
                    await mConn.OpenAsync().ConfigureAwait(false);
                    await using var cmd = mConn.CreateCommand();
                    cmd.CommandText = $"IF DB_ID(N'{tempDb}') IS NOT NULL BEGIN ALTER DATABASE [{tempDb}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{tempDb}]; END;";
                    await cmd.ExecuteNonQueryAsync().ConfigureAwait(false);
                }
                catch { }
            }
            try { if (Directory.Exists(tempRoot)) Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Varia.SqlManager.slnx"))) return dir.FullName;
            dir = dir.Parent;
        }
        return Directory.GetCurrentDirectory();
    }

    private static void Record(List<BenchResult> results, string id, string category, long rows, List<double> dtTimes, List<double> vrTimes, WarmStats? warm, double? r2rMs, string note)
    {
        var dtMed = Median(dtTimes);
        var vrMed = Median(vrTimes);
        results.Add(new BenchResult(id, category, rows, dtMed, dtTimes.Min(), dtTimes.Max(), vrMed, vrTimes.Min(), vrTimes.Max(), warm, r2rMs, note));
        var cliRatio = dtMed > 0 ? vrMed / dtMed : 0;
        var r2rInfo = r2rMs.HasValue ? $", R2R={r2rMs.Value:F1}ms ({(dtMed > 0 ? r2rMs.Value / dtMed : 0):F2}x)" : "";
        var warmInfo = warm is not null ? $", Warm={warm.MedianMs:F1}ms ({(dtMed > 0 ? warm.MedianMs / dtMed : 0):F2}x, {warm.AllocMb:F1} MiB, GC {warm.Gen0}/{warm.Gen1}/{warm.Gen2})" : "";
        Console.WriteLine($"  => {id}: DTExec={dtMed:F1}ms, CLI={vrMed:F1}ms ({cliRatio:F2}x){r2rInfo}{warmInfo}");
    }

    private static void PrintSummary(List<BenchResult> results)
    {
        Console.WriteLine();
        Console.WriteLine("| Benchmark | Cat | Rows | DTExec (ms) | Varia CLI (ms) | CLI Ratio | Varia R2R (ms) | R2R Ratio | Varia Warm (ms) | Warm Ratio | Alloc (MiB) | GC (0/1/2) |");
        Console.WriteLine("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|");
        foreach (var r in results)
        {
            var cliRatio = r.DtExecMedianMs > 0 ? r.VariaCliMedianMs / r.DtExecMedianMs : 0;
            var r2rStr = r.VariaR2RMs.HasValue ? $"{r.VariaR2RMs.Value:F1}" : "-";
            var r2rRatioStr = r.VariaR2RMs.HasValue && r.DtExecMedianMs > 0 ? $"{r.VariaR2RMs.Value / r.DtExecMedianMs:F2}x" : "-";
            var warmStr = r.VariaWarm is not null ? $"{r.VariaWarm.MedianMs:F1}" : "-";
            var warmRatioStr = r.VariaWarm is not null && r.DtExecMedianMs > 0 ? $"{r.VariaWarm.MedianMs / r.DtExecMedianMs:F2}x" : "-";
            var allocStr = r.VariaWarm is not null ? $"{r.VariaWarm.AllocMb:F1}" : "-";
            var gcStr = r.VariaWarm is not null ? $"{r.VariaWarm.Gen0}/{r.VariaWarm.Gen1}/{r.VariaWarm.Gen2}" : "-";
            Console.WriteLine($"| {r.Id} | {r.Category} | {r.Rows:N0} | {r.DtExecMedianMs:F1} | {r.VariaCliMedianMs:F1} | {cliRatio:F2}x | {r2rStr} | {r2rRatioStr} | {warmStr} | {warmRatioStr} | {allocStr} | {gcStr} |");
        }
    }

    private static async Task<List<double>> MeasureProcessAsync(
        string exePath, string[] arguments, int runs, int warmup, bool expectZero = true,
        Action? beforeEach = null, Func<Task>? beforeEachAsync = null)
    {
        var times = new List<double>(runs);
        for (var i = 0; i < warmup + runs; i++)
        {
            beforeEach?.Invoke();
            if (beforeEachAsync is not null) await beforeEachAsync().ConfigureAwait(false);
            var psi = new ProcessStartInfo
            {
                FileName = exePath,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            foreach (var a in arguments) psi.ArgumentList.Add(a);

            var sw = Stopwatch.StartNew();
            using var proc = Process.Start(psi) ?? throw new InvalidOperationException($"Failed to start {exePath}");
            var outTask = proc.StandardOutput.ReadToEndAsync();
            var errTask = proc.StandardError.ReadToEndAsync();
            await proc.WaitForExitAsync().ConfigureAwait(false);
            var stdout = await outTask.ConfigureAwait(false);
            var stderr = await errTask.ConfigureAwait(false);
            sw.Stop();

            if (expectZero && proc.ExitCode != 0)
            {
                throw new InvalidOperationException($"{Path.GetFileName(exePath)} exited {proc.ExitCode}:\nSTDOUT: {stdout}\nSTDERR: {stderr}");
            }
            if (i >= warmup) times.Add(sw.Elapsed.TotalMilliseconds);
        }
        return times;
    }

    private static async Task<WarmStats> MeasureInProcessAsync(
        string dtsxPath, int runs, int warmup, long? spillBudgetBytes = null,
        Action? beforeEach = null, Func<Task>? beforeEachAsync = null)
    {
        var xml = await File.ReadAllTextAsync(dtsxPath).ConfigureAwait(false);
        var pkg = DtsxSerializer.Parse(xml);
        var times = new List<double>(runs);
        long lastAlloc = 0;
        int lastG0 = 0, lastG1 = 0, lastG2 = 0;

        for (var i = 0; i < warmup + runs; i++)
        {
            beforeEach?.Invoke();
            if (beforeEachAsync is not null) await beforeEachAsync().ConfigureAwait(false);
            if (i >= warmup) { GC.Collect(); GC.WaitForPendingFinalizers(); GC.Collect(); }
            var g0 = GC.CollectionCount(0);
            var g1 = GC.CollectionCount(1);
            var g2 = GC.CollectionCount(2);
            var allocBefore = GC.GetTotalAllocatedBytes(false);

            var sw = Stopwatch.StartNew();
            var opts = new SsisExecutionOptions
            {
                BaseDirectory = Path.GetDirectoryName(dtsxPath),
                WorkspaceTrusted = true,
                WorkspaceRoot = Path.GetDirectoryName(dtsxPath),
                SpillMemoryBudgetBytes = spillBudgetBytes,
            };
            var exec = new SsisEngineExecutor();
            var res = await exec.ExecutePackageAsync(pkg, opts).ConfigureAwait(false);
            sw.Stop();
            if (!res.Succeeded) throw new InvalidOperationException($"In-process engine failed: {res.Message}");

            if (i >= warmup)
            {
                times.Add(sw.Elapsed.TotalMilliseconds);
                lastAlloc = GC.GetTotalAllocatedBytes(false) - allocBefore;
                lastG0 = GC.CollectionCount(0) - g0;
                lastG1 = GC.CollectionCount(1) - g1;
                lastG2 = GC.CollectionCount(2) - g2;
            }
        }
        return new WarmStats(Median(times), times.Min(), times.Max(), lastAlloc / (1024.0 * 1024.0), lastG0, lastG1, lastG2);
    }

    private static async Task MeasurePhaseBreakdownAsync(string dtsxPath, string pkgDir)
    {
        for (var pass = 0; pass < 2; pass++)
        {
            var label = pass == 0 ? "COLD" : "WARM";
            var sw = Stopwatch.StartNew();
            var xml = await File.ReadAllTextAsync(dtsxPath).ConfigureAwait(false);
            var tRead = sw.Elapsed.TotalMilliseconds;
            sw.Restart();
            var pkg = DtsxSerializer.Parse(xml);
            var tParse = sw.Elapsed.TotalMilliseconds;
            sw.Restart();
            var pluginStore = new PluginBundleStore();
            var installed = pluginStore.ListInstalledPlugins(pkgDir);
            var tPlugins = sw.Elapsed.TotalMilliseconds;
            sw.Restart();
            _ = SsisPortabilityAnalyzer.Analyze(pkg, new SsisPortabilityContext(PackagePath: dtsxPath, ProjectDirectory: pkgDir, InstalledPlugins: installed));
            var tPortability = sw.Elapsed.TotalMilliseconds;
            sw.Restart();
            _ = await new SsisEngineExecutor().ExecutePackageAsync(pkg, new SsisExecutionOptions { BaseDirectory = pkgDir, WorkspaceTrusted = true }).ConfigureAwait(false);
            var tExec = sw.Elapsed.TotalMilliseconds;
            sw.Restart();
            await CliModeRunner.RunAsync(["run", dtsxPath], TextWriter.Null, TextWriter.Null, TextReader.Null).ConfigureAwait(false);
            var tCli = sw.Elapsed.TotalMilliseconds;
            Console.WriteLine($"  [A3 {label}] Read={tRead:F2}ms | Parse={tParse:F2}ms | Plugin={tPlugins:F2}ms | Portability={tPortability:F2}ms | Exec={tExec:F2}ms | FullCli={tCli:F2}ms");
        }
    }

    private static double Median(List<double> values)
    {
        var sorted = values.OrderBy(v => v).ToList();
        var mid = sorted.Count / 2;
        return sorted.Count % 2 == 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2.0;
    }

    private static string BuildSqlClientConn(string server, string db) => new SqlConnectionStringBuilder
    {
        DataSource = server,
        InitialCatalog = db,
        IntegratedSecurity = true,
        TrustServerCertificate = true,
        Encrypt = SqlConnectionEncryptOption.Optional,
    }.ConnectionString;

    private static string BuildOleDbConn(string server, string db) => new DbConnectionStringBuilder
    {
        ["Data Source"] = server,
        ["Initial Catalog"] = db,
        ["Provider"] = "MSOLEDBSQL.1",
        ["Integrated Security"] = "SSPI",
        ["Auto Translate"] = "False",
        ["Use Encryption for Data"] = "False",
    }.ConnectionString;

    private static async Task ExecSqlAsync(string connStr, string sql)
    {
        await using var conn = new SqlConnection(connStr);
        await conn.OpenAsync().ConfigureAwait(false);
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        cmd.CommandTimeout = 120;
        await cmd.ExecuteNonQueryAsync().ConfigureAwait(false);
    }

    private static Task SeedDatabaseAsync(string connStr) => ExecSqlAsync(connStr, """
        CREATE TABLE dbo.Bench_Facts (
            Id int NOT NULL,
            SubKey int NOT NULL,
            Amount numeric(18, 2) NOT NULL,
            Rate float NOT NULL,
            Category varchar(20) NOT NULL,
            Label varchar(50) NOT NULL,
            EventTs datetime2(7) NOT NULL,
            DimCode nvarchar(20) NOT NULL
        );
        ;WITH E1(N) AS (SELECT 1 FROM (VALUES (1),(1),(1),(1),(1),(1),(1),(1),(1),(1)) a(n)),
              E2(N) AS (SELECT 1 FROM E1 a CROSS JOIN E1 b),
              E4(N) AS (SELECT 1 FROM E2 a CROSS JOIN E2 b),
              E6(N) AS (SELECT 1 FROM E4 a CROSS JOIN E2 b),
              Nums AS (SELECT TOP (500000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM E6)
        INSERT INTO dbo.Bench_Facts WITH (TABLOCK) (Id, SubKey, Amount, Rate, Category, Label, EventTs, DimCode)
        SELECT
            CAST(n AS int),
            CAST((n - 1) % 50000 AS int),
            CAST(((n * 37) % 100000) / 100.0 AS numeric(18, 2)),
            CAST(((n * 13) % 1000) / 1000.0 AS float),
            'CAT_' + RIGHT('000' + CAST(n % 100 AS varchar(3)), 3),
            '  Item_' + CAST(n AS varchar(10)) + '_Desc  ',
            DATEADD(millisecond, (n % 86400000), CAST('2026-06-15 00:00:00.0000000' AS datetime2(7))),
            N'DIM_' + RIGHT(N'00000' + CAST((n % 20000) AS nvarchar(5)), 5)
        FROM Nums;
        CREATE CLUSTERED INDEX CX_Bench_Facts_Id ON dbo.Bench_Facts(Id);

        CREATE TABLE dbo.Bench_Dim (DimCode nvarchar(20) NOT NULL PRIMARY KEY, DimScore int NOT NULL, DimGroup nvarchar(20) NOT NULL);
        ;WITH E1(N) AS (SELECT 1 FROM (VALUES (1),(1),(1),(1),(1),(1),(1),(1),(1),(1)) a(n)),
              E2(N) AS (SELECT 1 FROM E1 a CROSS JOIN E1 b),
              E5(N) AS (SELECT 1 FROM E2 a CROSS JOIN E2 b CROSS JOIN E1 c),
              Nums AS (SELECT TOP (20000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS n FROM E5)
        INSERT INTO dbo.Bench_Dim WITH (TABLOCK) (DimCode, DimScore, DimGroup)
        SELECT N'DIM_' + RIGHT(N'00000' + CAST(n AS nvarchar(5)), 5), CAST((n * 17) % 1000 AS int), N'GRP_' + CAST(n % 10 AS nvarchar(5)) FROM Nums;

        CREATE TABLE dbo.Bench_Right (JoinKey int NOT NULL PRIMARY KEY, RightLabel nvarchar(30) NOT NULL);
        INSERT INTO dbo.Bench_Right WITH (TABLOCK) (JoinKey, RightLabel)
        SELECT Id, N'R_' + CAST(Id AS nvarchar(10)) FROM dbo.Bench_Facts WHERE Id <= 100000;

        CREATE TABLE dbo.Bench_Dest (Id int NOT NULL, SubKey int NOT NULL, Amount numeric(18, 2) NOT NULL, Rate float NOT NULL, Category varchar(20) NOT NULL, Label varchar(50) NOT NULL, EventTs datetime2(7) NOT NULL, DimCode nvarchar(20) NOT NULL);
        CREATE TABLE dbo.Bench_EtlHigh (Id int NOT NULL, DimScore int NOT NULL, NetAmount numeric(18, 2) NOT NULL, CleanLabel nvarchar(50) NOT NULL, Category varchar(20) NOT NULL);
        CREATE TABLE dbo.Bench_EtlOther (Id int NOT NULL, DimScore int NOT NULL, NetAmount numeric(18, 2) NOT NULL, CleanLabel nvarchar(50) NOT NULL, Category varchar(20) NOT NULL);
        """);

    private static void GenerateCsvFixture(string path, int rows)
    {
        var enc = Encoding.GetEncoding(1252);
        using var sw = new StreamWriter(path, false, enc, 131072);
        sw.NewLine = "\r\n";
        sw.WriteLine("Id,Amount,Rate,Category,Label,EventTs");
        for (var i = 1; i <= rows; i++)
        {
            var amt = ((i * 37L) % 100000) / 100.0;
            var rate = ((i * 13) % 1000) / 1000.0;
            sw.Write(i); sw.Write(',');
            sw.Write(amt.ToString("0.00", CultureInfo.InvariantCulture)); sw.Write(',');
            sw.Write(rate.ToString("0.000", CultureInfo.InvariantCulture));
            sw.Write(",CAT_"); sw.Write((i % 100).ToString("D3", CultureInfo.InvariantCulture));
            sw.Write(",\"Item_"); sw.Write(i); sw.Write("_Label\",2026-06-15 10:20:30\r\n");
        }
    }

    private static string WritePkg(string dir, string fileName, DtsxPackage pkg)
    {
        var path = Path.Combine(dir, fileName);
        File.WriteAllText(path, DtsxSerializer.Write(pkg), new UTF8Encoding(false));
        return path;
    }

    private static string NewGuid() => "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
    private static DtsxPackage NewPackage(string name) => new() { ObjectName = name, DtsId = NewGuid(), VersionGuid = NewGuid(), LocaleId = 1033, ProtectionLevel = SsisProtectionLevel.DontSaveSensitive, PackageFormatVersion = 8 };
    private static DtsxVariable MakeVar(string name, int dataType, string value, string ns = "User") => new() { DtsId = NewGuid(), RefId = $"Package.Variables[{ns}::{name}]", Namespace = ns, ObjectName = name, DataType = dataType, Value = value };
    private static SimpleColDef ColDef(string name, string dataType, int? length = null, int? precision = null, int? scale = null, int? codePage = null, int sortKeyPos = 0) => new(name, dataType, length, precision, scale, codePage, sortKeyPos);

    private static ConnectionManagerDocument MakeOleDbConnection(string name, string dtsId, string connStr)
    {
        var dts = SsisNamespaces.Dts;
        return new ConnectionManagerDocument
        {
            ObjectName = name, DtsId = dtsId, RefId = $"Package.ConnectionManagers[{name}]", CreationName = "OLEDB", ConnectionString = connStr,
            RawObjectData = new XElement(dts + "ObjectData", new XElement(dts + "ConnectionManager", new XAttribute(dts + "ConnectRetryCount", "1"), new XAttribute(dts + "ConnectRetryInterval", "5"), new XAttribute(dts + "ConnectionString", connStr))),
        };
    }

    private static ConnectionManagerDocument MakeFlatFileConnection(string name, string dtsId, string filePath, (string Name, int DtsType, int MaxWidth, bool TextQualified)[] columns)
    {
        var dts = SsisNamespaces.Dts;
        var colsEl = new XElement(dts + "FlatFileColumns");
        for (var i = 0; i < columns.Length; i++)
        {
            var (colName, dtsType, maxW, qualified) = columns[i];
            var delim = i == columns.Length - 1 ? "_x000D__x000A_" : "_x002C_";
            var colEl = new XElement(dts + "FlatFileColumn", new XAttribute(dts + "ColumnType", "Delimited"), new XAttribute(dts + "ColumnDelimiter", delim), new XAttribute(dts + "DataType", dtsType.ToString(CultureInfo.InvariantCulture)), new XAttribute(dts + "TextQualified", qualified ? "True" : "False"), new XAttribute(dts + "ObjectName", colName), new XAttribute(dts + "DTSID", NewGuid()), new XAttribute(dts + "CreationName", string.Empty));
            if (maxW > 0) colEl.Add(new XAttribute(dts + "MaximumWidth", maxW.ToString(CultureInfo.InvariantCulture)));
            colsEl.Add(colEl);
        }
        var inner = new XElement(dts + "ConnectionManager", new XAttribute(dts + "Format", "Delimited"), new XAttribute(dts + "LocaleID", "1033"), new XAttribute(dts + "HeaderRowDelimiter", "_x000D__x000A_"), new XAttribute(dts + "ColumnNamesInFirstDataRow", "True"), new XAttribute(dts + "RowDelimiter", string.Empty), new XAttribute(dts + "TextQualifier", "_x0022_"), new XAttribute(dts + "CodePage", "1252"), new XAttribute(dts + "ConnectionString", filePath), colsEl);
        return new ConnectionManagerDocument { ObjectName = name, DtsId = dtsId, RefId = $"Package.ConnectionManagers[{name}]", CreationName = "FLATFILE", ConnectionString = filePath, RawObjectData = new XElement(dts + "ObjectData", inner) };
    }

    private static DtsxExecutable MakeExprTask(string refId, string name, string expression)
    {
        var dts = SsisNamespaces.Dts;
        XNamespace exprNs = "www.microsoft.com/sqlserver/dts/tasks/expressiontask";
        return new DtsxExecutable { RefId = refId, ObjectName = name, DtsId = NewGuid(), CreationName = "Microsoft.ExpressionTask", ExecutableType = "Microsoft.ExpressionTask", RawObjectData = new XElement(dts + "ObjectData", new XElement(exprNs + "ExpressionTask", new XAttribute("Expression", expression))) };
    }

    private static DtsxExecutable MakeExecuteSqlTask(string refId, string name, string connId, string sql, string resultType, (string ParamName, string VarName, string Direction, int DataType, int Size)[]? parameters = null, (string ResultName, string VarName)[]? results = null)
    {
        var dts = SsisNamespaces.Dts;
        XNamespace sqlNs = "www.microsoft.com/sqlserver/dts/tasks/sqltask";
        var sqlData = new XElement(sqlNs + "SqlTaskData", new XAttribute(XNamespace.Xmlns + "SQLTask", sqlNs.NamespaceName), new XAttribute(sqlNs + "Connection", connId), new XAttribute(sqlNs + "SqlStatementSource", sql), new XAttribute(sqlNs + "ResultType", resultType));
        if (parameters is not null) foreach (var (pName, varName, dir, dt, size) in parameters) sqlData.Add(new XElement(sqlNs + "ParameterBinding", new XAttribute(sqlNs + "ParameterName", pName), new XAttribute(sqlNs + "DtsVariableName", varName), new XAttribute(sqlNs + "ParameterDirection", dir), new XAttribute(sqlNs + "DataType", dt.ToString(CultureInfo.InvariantCulture)), new XAttribute(sqlNs + "ParameterSize", size.ToString(CultureInfo.InvariantCulture))));
        if (results is not null) foreach (var (rName, varName) in results) sqlData.Add(new XElement(sqlNs + "ResultBinding", new XAttribute(sqlNs + "ResultName", rName), new XAttribute(sqlNs + "DtsVariableName", varName)));
        return new DtsxExecutable { RefId = refId, ObjectName = name, DtsId = NewGuid(), CreationName = "Microsoft.ExecuteSQLTask", ExecutableType = "Microsoft.ExecuteSQLTask", RawObjectData = new XElement(dts + "ObjectData", sqlData) };
    }

    private static DtsxPrecedenceConstraint MakeConstraint(string parentRefId, string name, string from, string to) => new() { DtsId = NewGuid(), RefId = $"{parentRefId}.PrecedenceConstraints[{name}]", ObjectName = name, From = from, To = to, Value = 0 };
    private static DtsxPipelinePath MakePath(string dfRef, string name, string startId, string endId) => new() { RefId = $"{dfRef}.Paths[{name}]", Name = name, StartId = startId, EndId = endId };
    private static DtsxExecutable WrapPipeline(string dfRef, string name, DtsxDataFlowPipeline pipe) => new() { RefId = dfRef, ObjectName = name, DtsId = NewGuid(), CreationName = "Microsoft.Pipeline", ExecutableType = "Microsoft.Pipeline", DataFlow = pipe };

    private static DtsxPipelineColumn MakeInputCol(string inputRef, string name, string lineageId, string dataType, int? length = null, int? precision = null, int? scale = null, int? codePage = null)
    {
        var col = new DtsxPipelineColumn { RefId = $"{inputRef}.Columns[{name}]", CachedName = name, LineageId = lineageId, UnknownAttributes = { ["cachedDataType"] = dataType } };
        if (length is not null) col.UnknownAttributes["cachedLength"] = length.Value.ToString(CultureInfo.InvariantCulture);
        if (precision is not null) col.UnknownAttributes["cachedPrecision"] = precision.Value.ToString(CultureInfo.InvariantCulture);
        if (scale is not null) col.UnknownAttributes["cachedScale"] = scale.Value.ToString(CultureInfo.InvariantCulture);
        if (codePage is not null) col.UnknownAttributes["cachedCodePage"] = codePage.Value.ToString(CultureInfo.InvariantCulture);
        return col;
    }

    private static DtsxComponentOutput MakeSyncErrorOut(string refId, string name, string syncInputRef)
    {
        var err = new DtsxComponentOutput { RefId = refId, Name = name, IsErrorOut = true, SynchronousInputId = syncInputRef, ExclusionGroup = 1 };
        err.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{refId}.Columns[ErrorCode]", Name = "ErrorCode", LineageId = $"{refId}.Columns[ErrorCode]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "1" } });
        err.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{refId}.Columns[ErrorColumn]", Name = "ErrorColumn", LineageId = $"{refId}.Columns[ErrorColumn]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "2" } });
        return err;
    }

    private static DtsxPipelineComponent MakeRowCount(string dfRef, string name, string varName)
    {
        var compRef = $@"{dfRef}\{name}";
        var inRef = $"{compRef}.Inputs[Row Count Input 1]";
        var outRef = $"{compRef}.Outputs[Row Count Output 1]";
        var comp = new DtsxPipelineComponent { RefId = compRef, ComponentClassId = "Microsoft.RowCount", Name = name, Version = "0" };
        comp.Properties.Add(new DtsxComponentProperty { Name = "VariableName", DataType = "System.String", Value = varName });
        comp.Inputs.Add(new DtsxComponentInput { RefId = inRef, Name = "Row Count Input 1", HasSideEffects = true });
        comp.Outputs.Add(new DtsxComponentOutput { RefId = outRef, Name = "Row Count Output 1", SynchronousInputId = inRef });
        return comp;
    }

    private static DtsxPipelineComponent MakeFlatFileSource(string dfRef, string name, string connRefId, SimpleColDef[] cols)
    {
        var compRef = $@"{dfRef}\{name}";
        var outRef = $"{compRef}.Outputs[Flat File Source Output]";
        var errRef = $"{compRef}.Outputs[Flat File Source Error Output]";
        var comp = new DtsxPipelineComponent { RefId = compRef, ComponentClassId = "Microsoft.FlatFileSource", Name = name, Version = "1", UnknownAttributes = { ["usesDispositions"] = "true", ["localeId"] = "1033" } };
        comp.Properties.Add(new DtsxComponentProperty { Name = "RetainNulls", DataType = "System.Boolean", Value = "false" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "FileNameColumnName", DataType = "System.String", Value = string.Empty });
        comp.Connections.Add(new DtsxComponentConnection { RefId = $"{compRef}.Connections[FlatFileConnection]", Name = "FlatFileConnection", ConnectionManagerId = connRefId, ConnectionManagerRefId = connRefId });
        var mainOut = new DtsxComponentOutput { RefId = outRef, Name = "Flat File Source Output" };
        foreach (var c in cols)
        {
            var colRef = $"{outRef}.Columns[{c.Name}]";
            var extRef = $"{outRef}.ExternalColumns[{c.Name}]";
            mainOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = colRef, Name = c.Name, LineageId = colRef, DataType = c.DataType, Length = c.Length, Precision = c.Precision, Scale = c.Scale, CodePage = c.CodePage, ExternalMetadataColumnId = extRef, UnknownAttributes = { ["errorOrTruncationOperation"] = "Conversion", ["errorRowDisposition"] = "FailComponent", ["truncationRowDisposition"] = "FailComponent" }, UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "FastParse"), "false"), new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "UseBinaryFormat"), "false")) } });
            mainOut.ExternalMetadataColumns.Add(new DtsxPipelineColumn { RefId = extRef, Name = c.Name, DataType = c.DataType, Length = c.Length, Precision = c.Precision, Scale = c.Scale, CodePage = c.CodePage });
        }
        var errOut = new DtsxComponentOutput { RefId = errRef, Name = "Flat File Source Error Output", IsErrorOut = true };
        errOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{errRef}.Columns[Flat File Source Error Output Column]", Name = "Flat File Source Error Output Column", LineageId = $"{errRef}.Columns[Flat File Source Error Output Column]", DataType = "text", CodePage = 1252 });
        errOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{errRef}.Columns[ErrorCode]", Name = "ErrorCode", LineageId = $"{errRef}.Columns[ErrorCode]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "1" } });
        errOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{errRef}.Columns[ErrorColumn]", Name = "ErrorColumn", LineageId = $"{errRef}.Columns[ErrorColumn]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "2" } });
        comp.Outputs.AddRange([mainOut, errOut]);
        return comp;
    }

    private static DtsxPipelineComponent MakeFlatFileDest(string dfRef, string name, string connRefId, (string Name, string Lineage, string Type, int? Len, int? Prec, int? Scale, int? Cp)[] cols)
    {
        var compRef = $@"{dfRef}\{name}";
        var inRef = $"{compRef}.Inputs[Flat File Destination Input]";
        var comp = new DtsxPipelineComponent { RefId = compRef, ComponentClassId = "Microsoft.FlatFileDestination", Name = name, Version = "1", UnknownAttributes = { ["localeId"] = "1033" } };
        comp.Properties.Add(new DtsxComponentProperty { Name = "Overwrite", DataType = "System.Boolean", Value = "true" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "Header", DataType = "System.String", Value = string.Empty });
        comp.Properties.Add(new DtsxComponentProperty { Name = "EscapeQualifier", DataType = "System.Boolean", Value = "false" });
        comp.Connections.Add(new DtsxComponentConnection { RefId = $"{compRef}.Connections[FlatFileConnection]", Name = "FlatFileConnection", ConnectionManagerId = connRefId, ConnectionManagerRefId = connRefId });
        var inp = new DtsxComponentInput { RefId = inRef, Name = "Flat File Destination Input", HasSideEffects = true, ExternalMetadataColumnsIsUsed = true };
        foreach (var (cName, lin, dt, len, prec, scale, cp) in cols)
        {
            var extRef = $"{inRef}.ExternalColumns[{cName}]";
            var inCol = MakeInputCol(inRef, cName, lin, dt, len, prec, scale, cp);
            inCol.ExternalMetadataColumnId = extRef;
            inp.InputColumns.Add(inCol);
            inp.ExternalMetadataColumns.Add(new DtsxPipelineColumn { RefId = extRef, Name = cName, DataType = dt, Length = len, Precision = prec, Scale = scale, CodePage = cp });
        }
        comp.Inputs.Add(inp);
        return comp;
    }

    private static DtsxPipelineComponent MakeOleDbSource(string dfRef, string name, string connRefId, string sql, SimpleColDef[] cols, bool isSorted = false)
    {
        var compRef = $@"{dfRef}\{name}";
        var outRef = $"{compRef}.Outputs[OLE DB Source Output]";
        var errRef = $"{compRef}.Outputs[OLE DB Source Error Output]";
        var comp = new DtsxPipelineComponent { RefId = compRef, ComponentClassId = "Microsoft.OLEDBSource", Name = name, Version = "7", UnknownAttributes = { ["usesDispositions"] = "true" } };
        comp.Properties.Add(new DtsxComponentProperty { Name = "CommandTimeout", DataType = "System.Int32", Value = "0" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "OpenRowset", DataType = "System.String", Value = string.Empty });
        comp.Properties.Add(new DtsxComponentProperty { Name = "OpenRowsetVariable", DataType = "System.String", Value = string.Empty });
        comp.Properties.Add(new DtsxComponentProperty { Name = "SqlCommand", DataType = "System.String", Value = sql });
        comp.Properties.Add(new DtsxComponentProperty { Name = "SqlCommandVariable", DataType = "System.String", Value = string.Empty });
        comp.Properties.Add(new DtsxComponentProperty { Name = "DefaultCodePage", DataType = "System.Int32", Value = "1252" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "AlwaysUseDefaultCodePage", DataType = "System.Boolean", Value = "false" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "AccessMode", DataType = "System.Int32", Value = "2" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "ParameterMapping", DataType = "System.String", Value = string.Empty });
        comp.Connections.Add(new DtsxComponentConnection { RefId = $"{compRef}.Connections[OleDbConnection]", Name = "OleDbConnection", ConnectionManagerId = connRefId, ConnectionManagerRefId = connRefId });
        var mainOut = new DtsxComponentOutput { RefId = outRef, Name = "OLE DB Source Output" };
        if (isSorted) mainOut.UnknownAttributes["isSorted"] = "true";
        var errOut = new DtsxComponentOutput { RefId = errRef, Name = "OLE DB Source Error Output", IsErrorOut = true };
        foreach (var c in cols)
        {
            var colRef = $"{outRef}.Columns[{c.Name}]";
            var extRef = $"{outRef}.ExternalColumns[{c.Name}]";
            var outCol = new DtsxPipelineColumn { RefId = colRef, Name = c.Name, LineageId = colRef, DataType = c.DataType, Length = c.Length, Precision = c.Precision, Scale = c.Scale, CodePage = c.CodePage, ExternalMetadataColumnId = extRef, UnknownAttributes = { ["errorOrTruncationOperation"] = "Conversion", ["errorRowDisposition"] = "FailComponent", ["truncationRowDisposition"] = "FailComponent" } };
            if (c.SortKeyPos != 0) outCol.UnknownAttributes["sortKeyPosition"] = c.SortKeyPos.ToString(CultureInfo.InvariantCulture);
            mainOut.OutputColumns.Add(outCol);
            mainOut.ExternalMetadataColumns.Add(new DtsxPipelineColumn { RefId = extRef, Name = c.Name, DataType = c.DataType, Length = c.Length, Precision = c.Precision, Scale = c.Scale, CodePage = c.CodePage });
            errOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{errRef}.Columns[{c.Name}]", Name = c.Name, LineageId = $"{errRef}.Columns[{c.Name}]", DataType = c.DataType, Length = c.Length, Precision = c.Precision, Scale = c.Scale, CodePage = c.CodePage });
        }
        errOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{errRef}.Columns[ErrorCode]", Name = "ErrorCode", LineageId = $"{errRef}.Columns[ErrorCode]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "1" } });
        errOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{errRef}.Columns[ErrorColumn]", Name = "ErrorColumn", LineageId = $"{errRef}.Columns[ErrorColumn]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "2" } });
        comp.Outputs.AddRange([mainOut, errOut]);
        return comp;
    }

    private static DtsxPipelineComponent MakeOleDbDest(string dfRef, string name, string connRefId, string tableName, (string Name, string Lineage, string Type, int? Len, int? Prec, int? Scale, int? Cp)[] cols)
    {
        var compRef = $@"{dfRef}\{name}";
        var inRef = $"{compRef}.Inputs[OLE DB Destination Input]";
        var errRef = $"{compRef}.Outputs[OLE DB Destination Error Output]";
        var comp = new DtsxPipelineComponent { RefId = compRef, ComponentClassId = "Microsoft.OLEDBDestination", Name = name, Version = "4", UnknownAttributes = { ["usesDispositions"] = "true" } };
        comp.Properties.Add(new DtsxComponentProperty { Name = "CommandTimeout", DataType = "System.Int32", Value = "0" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "OpenRowset", DataType = "System.String", Value = tableName });
        comp.Properties.Add(new DtsxComponentProperty { Name = "OpenRowsetVariable", DataType = "System.String", Value = string.Empty });
        comp.Properties.Add(new DtsxComponentProperty { Name = "SqlCommand", DataType = "System.String", Value = string.Empty });
        comp.Properties.Add(new DtsxComponentProperty { Name = "DefaultCodePage", DataType = "System.Int32", Value = "1252" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "AlwaysUseDefaultCodePage", DataType = "System.Boolean", Value = "false" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "AccessMode", DataType = "System.Int32", Value = "3" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "FastLoadKeepIdentity", DataType = "System.Boolean", Value = "false" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "FastLoadKeepNulls", DataType = "System.Boolean", Value = "false" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "FastLoadOptions", DataType = "System.String", Value = "TABLOCK,CHECK_CONSTRAINTS" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "FastLoadMaxInsertCommitSize", DataType = "System.Int32", Value = "2147483647" });
        comp.Connections.Add(new DtsxComponentConnection { RefId = $"{compRef}.Connections[OleDbConnection]", Name = "OleDbConnection", ConnectionManagerId = connRefId, ConnectionManagerRefId = connRefId });
        var inp = new DtsxComponentInput { RefId = inRef, Name = "OLE DB Destination Input", HasSideEffects = true, ErrorRowDisposition = "FailComponent", ErrorOrTruncationOperation = "Insert", ExternalMetadataColumnsIsUsed = true };
        foreach (var (cName, lin, dt, len, prec, scale, cp) in cols)
        {
            var extRef = $"{inRef}.ExternalColumns[{cName}]";
            var inCol = MakeInputCol(inRef, cName, lin, dt, len, prec, scale, cp);
            inCol.ExternalMetadataColumnId = extRef;
            inp.InputColumns.Add(inCol);
            inp.ExternalMetadataColumns.Add(new DtsxPipelineColumn { RefId = extRef, Name = cName, DataType = dt, Length = len, Precision = prec, Scale = scale, CodePage = cp });
        }
        comp.Inputs.Add(inp);
        comp.Outputs.Add(MakeSyncErrorOut(errRef, "OLE DB Destination Error Output", inRef));
        return comp;
    }

    private static DtsxPipelineColumn MakeDerivedCol(string outRef, string name, string dataType, string expr, string friendlyExpr, int? length = null, int? precision = null, int? scale = null, int? codePage = null)
    {
        var colRef = $"{outRef}.Columns[{name}]";
        return new DtsxPipelineColumn
        {
            RefId = colRef, Name = name, LineageId = colRef, DataType = dataType, Length = length, Precision = precision, Scale = scale, CodePage = codePage,
            UnknownAttributes = { ["errorOrTruncationOperation"] = "Computation", ["errorRowDisposition"] = "FailComponent", ["truncationRowDisposition"] = "FailComponent" },
            UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.String"), new XAttribute("name", "Expression"), expr), new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.String"), new XAttribute("name", "FriendlyExpression"), friendlyExpr)) },
        };
    }

    private static SimpleColDef[] FactsCols() =>
    [
        ColDef("Id", "i4"), ColDef("SubKey", "i4"), ColDef("Amount", "numeric", precision: 18, scale: 2), ColDef("Rate", "r8"),
        ColDef("Category", "str", length: 20, codePage: 1252), ColDef("Label", "str", length: 50, codePage: 1252), ColDef("EventTs", "dbTimeStamp2", scale: 7), ColDef("DimCode", "wstr", length: 20),
    ];

    private static DtsxPackage BuildWideControlFlowDagPackage()
    {
        var pkg = NewPackage("WideControlFlowDag");
        for (var lane = 0; lane < 4; lane++)
        {
            pkg.Variables.Add(MakeVar($"Acc{lane}", 3, "0"));
            string? prev = null;
            for (var stage = 0; stage < 5; stage++)
            {
                var name = $"Expr_L{lane}_S{stage}";
                var refId = $@"Package\{name}";
                pkg.Executables.Add(MakeExprTask(refId, name, $"@[User::Acc{lane}] = @[User::Acc{lane}] + {(stage + 1) * 10}"));
                if (prev is not null) pkg.PrecedenceConstraints.Add(MakeConstraint("Package", $"C_{lane}_{stage}", prev, refId));
                prev = refId;
            }
        }
        return pkg;
    }

    private static DtsxPackage BuildForLoopPackage(int iterations)
    {
        var pkg = NewPackage("ForLoopBench");
        pkg.Variables.Add(MakeVar("I", 3, "0"));
        pkg.Variables.Add(MakeVar("Sum", 3, "0"));
        var loopRef = @"Package\ForLoop";
        var loop = new DtsxExecutable
        {
            RefId = loopRef, ObjectName = "ForLoop", DtsId = NewGuid(), CreationName = "STOCK:FORLOOP", ExecutableType = "STOCK:FORLOOP",
            UnknownAttributes = { [SsisNamespaces.Dts + "InitExpression"] = "@[User::I] = 0", [SsisNamespaces.Dts + "EvalExpression"] = $"@[User::I] < {iterations}", [SsisNamespaces.Dts + "AssignExpression"] = "@[User::I] = @[User::I] + 1" },
        };
        loop.Executables.Add(MakeExprTask($@"{loopRef}\Body", "Body", "@[User::Sum] = @[User::Sum] + @[User::I]"));
        pkg.Executables.Add(loop);
        return pkg;
    }

    private static DtsxPackage BuildExecuteSqlStormPackage(string oleDbConnStr, int count)
    {
        var pkg = NewPackage("ExecuteSqlStorm");
        var connId = NewGuid();
        pkg.ConnectionManagers.Add(MakeOleDbConnection("BenchDb", connId, oleDbConnStr));
        pkg.Variables.Add(MakeVar("InVal", 3, "42"));
        pkg.Variables.Add(MakeVar("OutVal", 3, "0"));
        string? prev = null;
        for (var i = 0; i < count; i++)
        {
            var name = $"Sql_{i:D2}";
            var refId = $@"Package\{name}";
            pkg.Executables.Add(MakeExecuteSqlTask(refId, name, connId, "SELECT ? + 1 AS Res", "ResultSetType_SingleRow", [("0", "User::InVal", "Input", 3, -1)], [("0", "User::OutVal")]));
            if (prev is not null) pkg.PrecedenceConstraints.Add(MakeConstraint("Package", $"C_{i}", prev, refId));
            prev = refId;
        }
        return pkg;
    }

    private static DtsxPackage BuildFlatFileReadOnlyPackage(string csvInPath)
    {
        var pkg = NewPackage("FlatFileReadBench");
        pkg.Variables.Add(MakeVar("RowCnt", 3, "0"));
        pkg.ConnectionManagers.Add(MakeFlatFileConnection("InCsv", NewGuid(), csvInPath, [("Id", 3, 0, false), ("Amount", 131, 0, false), ("Rate", 5, 0, false), ("Category", 129, 20, false), ("Label", 129, 50, true), ("EventTs", 135, 0, false)]));
        const string dfRef = @"Package\DF_FFRead";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var src = MakeFlatFileSource(dfRef, "FfSrc", "Package.ConnectionManagers[InCsv]", [ColDef("Id", "i4"), ColDef("Amount", "numeric", precision: 18, scale: 2), ColDef("Rate", "r8"), ColDef("Category", "str", length: 20, codePage: 1252), ColDef("Label", "str", length: 50, codePage: 1252), ColDef("EventTs", "dbTimeStamp")]);
        var rc = MakeRowCount(dfRef, "Rc", "User::RowCnt");
        pipe.Components.AddRange([src, rc]);
        pipe.Paths.Add(MakePath(dfRef, "P1", src.Outputs[0].RefId, rc.Inputs[0].RefId));
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_FFRead", pipe));
        return pkg;
    }

    private static DtsxPackage BuildFlatFileCopyPackage(string csvInPath, string csvOutPath)
    {
        var pkg = NewPackage("FlatFileCopyBench");
        (string, int, int, bool)[] ffCols = [("Id", 3, 0, false), ("Amount", 131, 0, false), ("Rate", 5, 0, false), ("Category", 129, 20, false), ("Label", 129, 50, true), ("EventTs", 135, 0, false)];
        pkg.ConnectionManagers.Add(MakeFlatFileConnection("InCsv", NewGuid(), csvInPath, ffCols));
        pkg.ConnectionManagers.Add(MakeFlatFileConnection("OutCsv", NewGuid(), csvOutPath, ffCols));
        const string dfRef = @"Package\DF_FFCopy";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var src = MakeFlatFileSource(dfRef, "FfSrc", "Package.ConnectionManagers[InCsv]", [ColDef("Id", "i4"), ColDef("Amount", "numeric", precision: 18, scale: 2), ColDef("Rate", "r8"), ColDef("Category", "str", length: 20, codePage: 1252), ColDef("Label", "str", length: 50, codePage: 1252), ColDef("EventTs", "dbTimeStamp")]);
        var sOut = src.Outputs[0].RefId;
        var dst = MakeFlatFileDest(dfRef, "FfDst", "Package.ConnectionManagers[OutCsv]", [("Id", $"{sOut}.Columns[Id]", "i4", null, null, null, null), ("Amount", $"{sOut}.Columns[Amount]", "numeric", null, 18, 2, null), ("Rate", $"{sOut}.Columns[Rate]", "r8", null, null, null, null), ("Category", $"{sOut}.Columns[Category]", "str", 20, null, null, 1252), ("Label", $"{sOut}.Columns[Label]", "str", 50, null, null, 1252), ("EventTs", $"{sOut}.Columns[EventTs]", "dbTimeStamp", null, null, null, null)]);
        pipe.Components.AddRange([src, dst]);
        pipe.Paths.Add(MakePath(dfRef, "P1", sOut, dst.Inputs[0].RefId));
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_FFCopy", pipe));
        return pkg;
    }

    private static DtsxPackage BuildDerivedColumnPackage(string oleDbConnStr)
    {
        var pkg = NewPackage("DerivedColBench");
        pkg.Variables.Add(MakeVar("RowCnt", 3, "0"));
        pkg.ConnectionManagers.Add(MakeOleDbConnection("BenchDb", NewGuid(), oleDbConnStr));
        const string dfRef = @"Package\DF_Derived";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var src = MakeOleDbSource(dfRef, "SqlSrc", "Package.ConnectionManagers[BenchDb]", "SELECT Id, SubKey, Amount, Rate, Category, Label, EventTs, DimCode FROM dbo.Bench_Facts WHERE Id <= 250000", FactsCols());
        var sOut = src.Outputs[0].RefId;
        var dcRef = $@"{dfRef}\Derive";
        var dcInRef = $"{dcRef}.Inputs[Derived Column Input]";
        var dcOutRef = $"{dcRef}.Outputs[Derived Column Output]";
        var dc = new DtsxPipelineComponent { RefId = dcRef, ComponentClassId = "Microsoft.DerivedColumn", Name = "Derive", Version = "0", UnknownAttributes = { ["usesDispositions"] = "true" } };
        var dcIn = new DtsxComponentInput { RefId = dcInRef, Name = "Derived Column Input" };
        dcIn.InputColumns.AddRange([MakeInputCol(dcInRef, "Id", $"{sOut}.Columns[Id]", "i4"), MakeInputCol(dcInRef, "Amount", $"{sOut}.Columns[Amount]", "numeric", precision: 18, scale: 2), MakeInputCol(dcInRef, "Rate", $"{sOut}.Columns[Rate]", "r8"), MakeInputCol(dcInRef, "Label", $"{sOut}.Columns[Label]", "str", length: 50, codePage: 1252), MakeInputCol(dcInRef, "EventTs", $"{sOut}.Columns[EventTs]", "dbTimeStamp2", scale: 7)]);
        dc.Inputs.Add(dcIn);
        var dcOut = new DtsxComponentOutput { RefId = dcOutRef, Name = "Derived Column Output", SynchronousInputId = dcInRef, ExclusionGroup = 1 };
        dcOut.OutputColumns.AddRange([
            MakeDerivedCol(dcOutRef, "Weighted", "r8", $"((DT_R8)#{{{sOut}.Columns[Amount]}}) * (1.0 + #{{{sOut}.Columns[Rate]}})", "((DT_R8)Amount) * (1.0 + Rate)"),
            MakeDerivedCol(dcOutRef, "CleanLbl", "wstr", $"(DT_WSTR, 50)UPPER(TRIM((DT_WSTR, 50)#{{{sOut}.Columns[Label]}}))", "(DT_WSTR, 50)UPPER(TRIM((DT_WSTR, 50)Label))", length: 50),
            MakeDerivedCol(dcOutRef, "Bucket", "wstr", $"#{{{sOut}.Columns[Id]}} % 4 == 0 ? \"Q0\" : (#{{{sOut}.Columns[Id]}} % 4 == 1 ? \"Q1\" : \"QX\")", "Id % 4 == 0 ? \"Q0\" : (Id % 4 == 1 ? \"Q1\" : \"QX\")", length: 4),
            MakeDerivedCol(dcOutRef, "MsPart", "i4", $"DATEPART(\"ms\", #{{{sOut}.Columns[EventTs]}})", "DATEPART(\"ms\", EventTs)"),
        ]);
        dc.Outputs.AddRange([dcOut, MakeSyncErrorOut($"{dcRef}.Outputs[Derived Column Error Output]", "Derived Column Error Output", dcInRef)]);
        var rc = MakeRowCount(dfRef, "Rc", "User::RowCnt");
        pipe.Components.AddRange([src, dc, rc]);
        pipe.Paths.AddRange([MakePath(dfRef, "P1", sOut, dcInRef), MakePath(dfRef, "P2", dcOutRef, rc.Inputs[0].RefId)]);
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_Derived", pipe));
        return pkg;
    }

    private static DtsxPackage BuildConditionalSplitPackage(string oleDbConnStr)
    {
        var pkg = NewPackage("CondSplitBench");
        for (var i = 0; i < 4; i++) pkg.Variables.Add(MakeVar($"C{i}", 3, "0"));
        pkg.ConnectionManagers.Add(MakeOleDbConnection("BenchDb", NewGuid(), oleDbConnStr));
        const string dfRef = @"Package\DF_Split";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var src = MakeOleDbSource(dfRef, "SqlSrc", "Package.ConnectionManagers[BenchDb]", "SELECT Id, SubKey, Amount, Rate, Category, Label, EventTs, DimCode FROM dbo.Bench_Facts WHERE Id <= 250000", FactsCols());
        var sOut = src.Outputs[0].RefId;
        var lId = $"{sOut}.Columns[Id]";
        var csRef = $@"{dfRef}\Split4";
        var csInRef = $"{csRef}.Inputs[Conditional Split Input]";
        var cs = new DtsxPipelineComponent { RefId = csRef, ComponentClassId = "Microsoft.ConditionalSplit", Name = "Split4", Version = "0", UnknownAttributes = { ["usesDispositions"] = "true" } };
        var csIn = new DtsxComponentInput { RefId = csInRef, Name = "Conditional Split Input" };
        csIn.InputColumns.Add(MakeInputCol(csInRef, "Id", lId, "i4"));
        cs.Inputs.Add(csIn);
        DtsxComponentOutput Branch(string name, int order, string expr, string friendly) => new()
        {
            RefId = $"{csRef}.Outputs[{name}]", Name = name, SynchronousInputId = csInRef, ExclusionGroup = 1,
            UnknownAttributes = { ["errorOrTruncationOperation"] = "Computation", ["errorRowDisposition"] = "FailComponent", ["truncationRowDisposition"] = "FailComponent" },
            UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.String"), new XAttribute("name", "Expression"), expr), new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.String"), new XAttribute("name", "FriendlyExpression"), friendly), new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "EvaluationOrder"), order.ToString(CultureInfo.InvariantCulture))) },
        };
        var o0 = Branch("B0", 0, $"#{{{lId}}} % 4 == 0", "Id % 4 == 0");
        var o1 = Branch("B1", 1, $"#{{{lId}}} % 4 == 1", "Id % 4 == 1");
        var o2 = Branch("B2", 2, $"#{{{lId}}} % 4 == 2", "Id % 4 == 2");
        var o3 = new DtsxComponentOutput { RefId = $"{csRef}.Outputs[B3]", Name = "B3", SynchronousInputId = csInRef, ExclusionGroup = 1, UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "IsDefaultOut"), "true")) } };
        cs.Outputs.AddRange([o0, o1, o2, o3, MakeSyncErrorOut($"{csRef}.Outputs[Conditional Split Error Output]", "Conditional Split Error Output", csInRef)]);
        var rcs = Enumerable.Range(0, 4).Select(i => MakeRowCount(dfRef, $"Rc{i}", $"User::C{i}")).ToArray();
        pipe.Components.AddRange([src, cs, .. rcs]);
        pipe.Paths.AddRange([MakePath(dfRef, "P0", sOut, csInRef), MakePath(dfRef, "PB0", o0.RefId, rcs[0].Inputs[0].RefId), MakePath(dfRef, "PB1", o1.RefId, rcs[1].Inputs[0].RefId), MakePath(dfRef, "PB2", o2.RefId, rcs[2].Inputs[0].RefId), MakePath(dfRef, "PB3", o3.RefId, rcs[3].Inputs[0].RefId)]);
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_Split", pipe));
        return pkg;
    }

    private static DtsxPackage BuildDataConvCharMapPackage(string oleDbConnStr)
    {
        var pkg = NewPackage("DataConvCharMapBench");
        pkg.Variables.Add(MakeVar("RowCnt", 3, "0"));
        pkg.ConnectionManagers.Add(MakeOleDbConnection("BenchDb", NewGuid(), oleDbConnStr));
        const string dfRef = @"Package\DF_ConvCm";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var src = MakeOleDbSource(dfRef, "SqlSrc", "Package.ConnectionManagers[BenchDb]", "SELECT Id, SubKey, Amount, Rate, Category, Label, EventTs, DimCode FROM dbo.Bench_Facts WHERE Id <= 250000", FactsCols());
        var sOut = src.Outputs[0].RefId;
        var lId = $"{sOut}.Columns[Id]"; var lAmt = $"{sOut}.Columns[Amount]"; var lLabel = $"{sOut}.Columns[Label]";
        var convRef = $@"{dfRef}\Conv"; var convInRef = $"{convRef}.Inputs[Data Conversion Input]"; var convOutRef = $"{convRef}.Outputs[Data Conversion Output]";
        var conv = new DtsxPipelineComponent { RefId = convRef, ComponentClassId = "Microsoft.DataConvert", Name = "Conv", Version = "0", UnknownAttributes = { ["usesDispositions"] = "true" } };
        var convIn = new DtsxComponentInput { RefId = convInRef, Name = "Data Conversion Input" };
        convIn.InputColumns.AddRange([MakeInputCol(convInRef, "Id", lId, "i4"), MakeInputCol(convInRef, "Amount", lAmt, "numeric", precision: 18, scale: 2), MakeInputCol(convInRef, "Label", lLabel, "str", length: 50, codePage: 1252)]);
        conv.Inputs.Add(convIn);
        var convOut = new DtsxComponentOutput { RefId = convOutRef, Name = "Data Conversion Output", SynchronousInputId = convInRef, ExclusionGroup = 1 };
        DtsxPipelineColumn ConvCol(string name, string srcLin, string dt, int? len = null) => new() { RefId = $"{convOutRef}.Columns[{name}]", Name = name, LineageId = $"{convOutRef}.Columns[{name}]", DataType = dt, Length = len, UnknownAttributes = { ["errorOrTruncationOperation"] = "Conversion", ["errorRowDisposition"] = "FailComponent", ["truncationRowDisposition"] = "FailComponent" }, UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "SourceInputColumnLineageID"), $"#{{{srcLin}}}"), new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "FastParse"), "false")) } };
        convOut.OutputColumns.AddRange([ConvCol("Id64", lId, "i8"), ConvCol("AmtDbl", lAmt, "r8"), ConvCol("LabelW", lLabel, "wstr", 50)]);
        conv.Outputs.AddRange([convOut, MakeSyncErrorOut($"{convRef}.Outputs[Data Conversion Error Output]", "Data Conversion Error Output", convInRef)]);

        var cmRef = $@"{dfRef}\CharMap"; var cmInRef = $"{cmRef}.Inputs[Character Map Input]"; var cmOutRef = $"{cmRef}.Outputs[Character Map Output]";
        var cm = new DtsxPipelineComponent { RefId = cmRef, ComponentClassId = "Microsoft.CharacterMap", Name = "CharMap", Version = "2", UnknownAttributes = { ["usesDispositions"] = "true" } };
        var cmIn = new DtsxComponentInput { RefId = cmInRef, Name = "Character Map Input" };
        cmIn.InputColumns.Add(MakeInputCol(cmInRef, "Label", lLabel, "str", length: 50, codePage: 1252));
        cm.Inputs.Add(cmIn);
        var cmOut = new DtsxComponentOutput { RefId = cmOutRef, Name = "Character Map Output", SynchronousInputId = cmInRef, ExclusionGroup = 1 };
        cmOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{cmOutRef}.Columns[LabelUp]", Name = "LabelUp", LineageId = $"{cmOutRef}.Columns[LabelUp]", DataType = "str", Length = 50, CodePage = 1252, UnknownAttributes = { ["errorOrTruncationOperation"] = "Map Column", ["truncationRowDisposition"] = "FailComponent" }, UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "InputColumnLineageID"), $"#{{{lLabel}}}"), new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "MapFlags"), "512")) } });
        cm.Outputs.AddRange([cmOut, MakeSyncErrorOut($"{cmRef}.Outputs[Character Map Error Output]", "Character Map Error Output", cmInRef)]);

        var rc = MakeRowCount(dfRef, "Rc", "User::RowCnt");
        pipe.Components.AddRange([src, conv, cm, rc]);
        pipe.Paths.AddRange([MakePath(dfRef, "P1", sOut, convInRef), MakePath(dfRef, "P2", convOutRef, cmInRef), MakePath(dfRef, "P3", cmOutRef, rc.Inputs[0].RefId)]);
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_ConvCm", pipe));
        return pkg;
    }

    private static DtsxPackage BuildMulticastUnionAllPackage(string oleDbConnStr)
    {
        var pkg = NewPackage("MulticastUnionBench");
        pkg.Variables.Add(MakeVar("RowCnt", 3, "0"));
        pkg.ConnectionManagers.Add(MakeOleDbConnection("BenchDb", NewGuid(), oleDbConnStr));
        const string dfRef = @"Package\DF_McUa";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var src = MakeOleDbSource(dfRef, "SqlSrc", "Package.ConnectionManagers[BenchDb]", "SELECT Id, SubKey, Amount, Rate, Category, Label, EventTs, DimCode FROM dbo.Bench_Facts WHERE Id <= 250000", FactsCols());
        var sOut = src.Outputs[0].RefId;
        var mcRef = $@"{dfRef}\Mc"; var mcInRef = $"{mcRef}.Inputs[Multicast Input 1]";
        var mc = new DtsxPipelineComponent { RefId = mcRef, ComponentClassId = "Microsoft.Multicast", Name = "Mc", Version = "0" };
        mc.Inputs.Add(new DtsxComponentInput { RefId = mcInRef, Name = "Multicast Input 1" });
        for (var i = 1; i <= 3; i++) mc.Outputs.Add(new DtsxComponentOutput { RefId = $"{mcRef}.Outputs[Multicast Output {i}]", Name = $"Multicast Output {i}", SynchronousInputId = mcInRef });
        var uaRef = $@"{dfRef}\Ua"; var uaOutRef = $"{uaRef}.Outputs[Union All Output 1]";
        var ua = new DtsxPipelineComponent { RefId = uaRef, ComponentClassId = "Microsoft.UnionAll", Name = "Ua", Version = "1" };
        var uaIdOut = $"{uaOutRef}.Columns[Id]"; var uaCatOut = $"{uaOutRef}.Columns[Category]"; var uaAmtOut = $"{uaOutRef}.Columns[Amount]";
        for (var i = 1; i <= 3; i++)
        {
            var inRef = $"{uaRef}.Inputs[Union All Input {i}]";
            var inp = new DtsxComponentInput { RefId = inRef, Name = $"Union All Input {i}" };
            DtsxPipelineColumn UCol(string name, string srcLin, string dt, string outLin, int? len = null, int? prec = null, int? scale = null, int? cp = null)
            {
                var c = MakeInputCol(inRef, name, srcLin, dt, len, prec, scale, cp);
                c.UnknownElements.Add(new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "OutputColumnLineageID"), $"#{{{outLin}}}")));
                return c;
            }
            inp.InputColumns.AddRange([UCol("Id", $"{sOut}.Columns[Id]", "i4", uaIdOut), UCol("Category", $"{sOut}.Columns[Category]", "str", uaCatOut, len: 20, cp: 1252), UCol("Amount", $"{sOut}.Columns[Amount]", "numeric", uaAmtOut, prec: 18, scale: 2)]);
            ua.Inputs.Add(inp);
        }
        var uaOut = new DtsxComponentOutput { RefId = uaOutRef, Name = "Union All Output 1" };
        uaOut.OutputColumns.AddRange([new DtsxPipelineColumn { RefId = uaIdOut, Name = "Id", LineageId = uaIdOut, DataType = "i4" }, new DtsxPipelineColumn { RefId = uaCatOut, Name = "Category", LineageId = uaCatOut, DataType = "str", Length = 20, CodePage = 1252 }, new DtsxPipelineColumn { RefId = uaAmtOut, Name = "Amount", LineageId = uaAmtOut, DataType = "numeric", Precision = 18, Scale = 2 }]);
        ua.Outputs.Add(uaOut);
        var rc = MakeRowCount(dfRef, "Rc", "User::RowCnt");
        pipe.Components.AddRange([src, mc, ua, rc]);
        pipe.Paths.AddRange([MakePath(dfRef, "P0", sOut, mcInRef), MakePath(dfRef, "P1", mc.Outputs[0].RefId, ua.Inputs[0].RefId), MakePath(dfRef, "P2", mc.Outputs[1].RefId, ua.Inputs[1].RefId), MakePath(dfRef, "P3", mc.Outputs[2].RefId, ua.Inputs[2].RefId), MakePath(dfRef, "P4", uaOutRef, rc.Inputs[0].RefId)]);
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_McUa", pipe));
        return pkg;
    }

    private static DtsxPackage BuildSortPackage(string oleDbConnStr, int rowLimit)
    {
        var pkg = NewPackage($"SortBench_{rowLimit}");
        pkg.Variables.Add(MakeVar("RowCnt", 3, "0"));
        pkg.ConnectionManagers.Add(MakeOleDbConnection("BenchDb", NewGuid(), oleDbConnStr));
        const string dfRef = @"Package\DF_Sort";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var src = MakeOleDbSource(dfRef, "SqlSrc", "Package.ConnectionManagers[BenchDb]", $"SELECT Id, SubKey, Amount, Rate, Category, Label, EventTs, DimCode FROM dbo.Bench_Facts WHERE Id <= {rowLimit}", FactsCols());
        var sOut = src.Outputs[0].RefId;
        var sortRef = $@"{dfRef}\SortComp"; var inRef = $"{sortRef}.Inputs[Sort Input]"; var outRef = $"{sortRef}.Outputs[Sort Output]";
        var sort = new DtsxPipelineComponent { RefId = sortRef, ComponentClassId = "Microsoft.Sort", Name = "SortComp", Version = "1" };
        sort.Properties.Add(new DtsxComponentProperty { Name = "EliminateDuplicates", DataType = "System.Boolean", Value = "false" });
        sort.Properties.Add(new DtsxComponentProperty { Name = "MaximumThreads", DataType = "System.Int32", Value = "-1" });
        var inp = new DtsxComponentInput { RefId = inRef, Name = "Sort Input" };
        var mainOut = new DtsxComponentOutput { RefId = outRef, Name = "Sort Output", UnknownAttributes = { ["isSorted"] = "true" } };
        (string, string, int?, int?, int?, int?, int)[] cols = [("Category", "str", 20, null, null, 1252, 1), ("Id", "i4", null, null, null, null, -2), ("Amount", "numeric", null, 18, 2, null, 0), ("Label", "str", 50, null, null, 1252, 0)];
        foreach (var (cName, dt, len, prec, scale, cp, pos) in cols)
        {
            var srcLin = $"{sOut}.Columns[{cName}]";
            var inCol = MakeInputCol(inRef, cName, srcLin, dt, len, prec, scale, cp);
            inCol.UnknownElements.Add(new XElement("properties", new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "NewComparisonFlags"), "0"), new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "NewSortKeyPosition"), pos.ToString(CultureInfo.InvariantCulture))));
            inp.InputColumns.Add(inCol);
            var outCol = new DtsxPipelineColumn { RefId = $"{outRef}.Columns[{cName}]", Name = cName, LineageId = $"{outRef}.Columns[{cName}]", DataType = dt, Length = len, Precision = prec, Scale = scale, CodePage = cp, UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "SortColumnId"), $"#{{{srcLin}}}")) } };
            if (pos != 0) outCol.UnknownAttributes["sortKeyPosition"] = pos.ToString(CultureInfo.InvariantCulture);
            mainOut.OutputColumns.Add(outCol);
        }
        sort.Inputs.Add(inp); sort.Outputs.Add(mainOut);
        var rc = MakeRowCount(dfRef, "Rc", "User::RowCnt");
        pipe.Components.AddRange([src, sort, rc]);
        pipe.Paths.AddRange([MakePath(dfRef, "P1", sOut, inRef), MakePath(dfRef, "P2", outRef, rc.Inputs[0].RefId)]);
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_Sort", pipe));
        return pkg;
    }

    private static DtsxPackage BuildAggregatePackage(string oleDbConnStr, bool groupBySubKey)
    {
        var pkg = NewPackage(groupBySubKey ? "AggHighCard" : "AggLowCard");
        pkg.Variables.Add(MakeVar("RowCnt", 3, "0"));
        pkg.ConnectionManagers.Add(MakeOleDbConnection("BenchDb", NewGuid(), oleDbConnStr));
        const string dfRef = @"Package\DF_Agg";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var src = MakeOleDbSource(dfRef, "SqlSrc", "Package.ConnectionManagers[BenchDb]", "SELECT Id, SubKey, Amount, Rate, Category, Label, EventTs, DimCode FROM dbo.Bench_Facts WHERE Id <= 250000", FactsCols());
        var sOut = src.Outputs[0].RefId;
        var lId = $"{sOut}.Columns[Id]"; var lSub = $"{sOut}.Columns[SubKey]"; var lCat = $"{sOut}.Columns[Category]"; var lAmt = $"{sOut}.Columns[Amount]";
        var aggRef = $@"{dfRef}\Agg"; var inRef = $"{aggRef}.Inputs[Aggregate Input 1]"; var outRef = $"{aggRef}.Outputs[Aggregate Output 1]";
        var agg = new DtsxPipelineComponent { RefId = aggRef, ComponentClassId = "Microsoft.Aggregate", Name = "Agg", Version = "3" };
        agg.Properties.Add(new DtsxComponentProperty { Name = "KeyScale", DataType = "System.Int32", Value = "0" });
        agg.Properties.Add(new DtsxComponentProperty { Name = "Keys", DataType = "System.Null" });
        agg.Properties.Add(new DtsxComponentProperty { Name = "CountDistinctScale", DataType = "System.Int32", Value = "0" });
        agg.Properties.Add(new DtsxComponentProperty { Name = "CountDistinctKeys", DataType = "System.Null" });
        agg.Properties.Add(new DtsxComponentProperty { Name = "AutoExtendFactor", DataType = "System.Int32", Value = "25" });
        var inp = new DtsxComponentInput { RefId = inRef, Name = "Aggregate Input 1" };
        if (groupBySubKey) inp.InputColumns.AddRange([MakeInputCol(inRef, "SubKey", lSub, "i4"), MakeInputCol(inRef, "Amount", lAmt, "numeric", precision: 18, scale: 2), MakeInputCol(inRef, "Id", lId, "i4")]);
        else inp.InputColumns.AddRange([MakeInputCol(inRef, "Category", lCat, "str", length: 20, codePage: 1252), MakeInputCol(inRef, "Amount", lAmt, "numeric", precision: 18, scale: 2), MakeInputCol(inRef, "Id", lId, "i4")]);
        agg.Inputs.Add(inp);
        DtsxPipelineColumn AggCol(string name, string dt, int aggType, string? srcLin, int? len = null, int? prec = null, int? scale = null, int? cp = null) => new()
        {
            RefId = $"{outRef}.Columns[{name}]", Name = name, LineageId = $"{outRef}.Columns[{name}]", DataType = dt, Length = len, Precision = prec, Scale = scale, CodePage = cp,
            UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "AggregationType"), aggType.ToString(CultureInfo.InvariantCulture)), new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "IsBig"), "1"), new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "AggregationColumnId"), string.IsNullOrWhiteSpace(srcLin) ? "#{0:invalid}" : $"#{{{srcLin}}}"), new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "AggregationComparisonFlags"), "0")) },
        };
        var aggOut = new DtsxComponentOutput { RefId = outRef, Name = "Aggregate Output 1" };
        aggOut.UnknownElements.Add(new XElement("properties", new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "KeyScale"), "0"), new XElement("property", new XAttribute("dataType", "System.Null"), new XAttribute("name", "Keys"))));
        aggOut.OutputColumns.Add(groupBySubKey ? AggCol("SubKey", "i4", 0, lSub) : AggCol("Category", "str", 0, lCat, len: 20, cp: 1252));
        aggOut.OutputColumns.AddRange([AggCol("SumAmt", "numeric", 4, lAmt, prec: 38, scale: 2), AggCol("CntAll", "ui8", 2, null), AggCol("MinId", "i4", 6, lId), AggCol("MaxId", "i4", 7, lId)]);
        agg.Outputs.Add(aggOut);
        var rc = MakeRowCount(dfRef, "Rc", "User::RowCnt");
        pipe.Components.AddRange([src, agg, rc]);
        pipe.Paths.AddRange([MakePath(dfRef, "P1", sOut, inRef), MakePath(dfRef, "P2", outRef, rc.Inputs[0].RefId)]);
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_Agg", pipe));
        return pkg;
    }

    private static DtsxPackage BuildMergeJoinPackage(string oleDbConnStr, int rowLimit)
    {
        var pkg = NewPackage("MergeJoinBench");
        pkg.Variables.Add(MakeVar("RowCnt", 3, "0"));
        pkg.ConnectionManagers.Add(MakeOleDbConnection("BenchDb", NewGuid(), oleDbConnStr));
        const string dfRef = @"Package\DF_MergeJoin";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var srcL = MakeOleDbSource(dfRef, "LeftSrc", "Package.ConnectionManagers[BenchDb]", $"SELECT Id AS JoinKey, Label AS LeftLabel FROM dbo.Bench_Facts WHERE Id <= {rowLimit} ORDER BY Id", [ColDef("JoinKey", "i4", sortKeyPos: 1), ColDef("LeftLabel", "str", length: 50, codePage: 1252)], isSorted: true);
        var srcR = MakeOleDbSource(dfRef, "RightSrc", "Package.ConnectionManagers[BenchDb]", $"SELECT JoinKey, RightLabel FROM dbo.Bench_Right WHERE JoinKey <= {rowLimit} ORDER BY JoinKey", [ColDef("JoinKey", "i4", sortKeyPos: 1), ColDef("RightLabel", "wstr", length: 30)], isSorted: true);
        var lOut = srcL.Outputs[0].RefId; var rOut = srcR.Outputs[0].RefId;
        var mjRef = $@"{dfRef}\Mj"; var lInRef = $"{mjRef}.Inputs[Merge Join Left Input]"; var rInRef = $"{mjRef}.Inputs[Merge Join Right Input]"; var outRef = $"{mjRef}.Outputs[Merge Join Output]";
        var mj = new DtsxPipelineComponent { RefId = mjRef, ComponentClassId = "Microsoft.MergeJoin", Name = "Mj", Version = "1" };
        mj.Properties.Add(new DtsxComponentProperty { Name = "JoinType", DataType = "System.Int32", Value = "2" });
        mj.Properties.Add(new DtsxComponentProperty { Name = "NumKeyColumns", DataType = "System.Int32", Value = "1" });
        mj.Properties.Add(new DtsxComponentProperty { Name = "TreatNullsAsEqual", DataType = "System.Boolean", Value = "true" });
        mj.Properties.Add(new DtsxComponentProperty { Name = "MaxBuffersPerInput", DataType = "System.Int32", Value = "5" });
        var lIn = new DtsxComponentInput { RefId = lInRef, Name = "Merge Join Left Input", UnknownAttributes = { ["hasSideEffects"] = "true" } };
        var lKey = MakeInputCol(lInRef, "JoinKey", $"{lOut}.Columns[JoinKey]", "i4"); lKey.UnknownAttributes["cachedSortKeyPosition"] = "1";
        lIn.InputColumns.AddRange([lKey, MakeInputCol(lInRef, "LeftLabel", $"{lOut}.Columns[LeftLabel]", "str", length: 50, codePage: 1252)]);
        var rIn = new DtsxComponentInput { RefId = rInRef, Name = "Merge Join Right Input", UnknownAttributes = { ["hasSideEffects"] = "true" } };
        var rKey = MakeInputCol(rInRef, "JoinKey", $"{rOut}.Columns[JoinKey]", "i4"); rKey.UnknownAttributes["cachedSortKeyPosition"] = "1";
        rIn.InputColumns.AddRange([rKey, MakeInputCol(rInRef, "RightLabel", $"{rOut}.Columns[RightLabel]", "wstr", length: 30)]);
        var mjOut = new DtsxComponentOutput { RefId = outRef, Name = "Merge Join Output", UnknownAttributes = { ["isSorted"] = "true" } };
        mjOut.OutputColumns.AddRange([
            new DtsxPipelineColumn { RefId = $"{outRef}.Columns[JoinKey]", Name = "JoinKey", LineageId = $"{outRef}.Columns[JoinKey]", DataType = "i4", UnknownAttributes = { ["sortKeyPosition"] = "1" }, UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "InputColumnID"), $"#{{{lInRef}.Columns[JoinKey]}}")) } },
            new DtsxPipelineColumn { RefId = $"{outRef}.Columns[LeftLabel]", Name = "LeftLabel", LineageId = $"{outRef}.Columns[LeftLabel]", DataType = "str", Length = 50, CodePage = 1252, UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "InputColumnID"), $"#{{{lInRef}.Columns[LeftLabel]}}")) } },
            new DtsxPipelineColumn { RefId = $"{outRef}.Columns[RightLabel]", Name = "RightLabel", LineageId = $"{outRef}.Columns[RightLabel]", DataType = "wstr", Length = 30, UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "InputColumnID"), $"#{{{rInRef}.Columns[RightLabel]}}")) } },
        ]);
        mj.Inputs.AddRange([lIn, rIn]); mj.Outputs.Add(mjOut);
        var rc = MakeRowCount(dfRef, "Rc", "User::RowCnt");
        pipe.Components.AddRange([srcL, srcR, mj, rc]);
        pipe.Paths.AddRange([MakePath(dfRef, "PL", lOut, lInRef), MakePath(dfRef, "PR", rOut, rInRef), MakePath(dfRef, "PO", outRef, rc.Inputs[0].RefId)]);
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_MergeJoin", pipe));
        return pkg;
    }

    private static DtsxPackage BuildSqlSourceOnlyPackage(string oleDbConnStr, int rowLimit)
    {
        var pkg = NewPackage("SqlSourceBench");
        pkg.Variables.Add(MakeVar("RowCnt", 3, "0"));
        pkg.ConnectionManagers.Add(MakeOleDbConnection("BenchDb", NewGuid(), oleDbConnStr));
        const string dfRef = @"Package\DF_SqlSrc";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var src = MakeOleDbSource(dfRef, "SqlSrc", "Package.ConnectionManagers[BenchDb]", $"SELECT Id, SubKey, Amount, Rate, Category, Label, EventTs, DimCode FROM dbo.Bench_Facts WHERE Id <= {rowLimit}", FactsCols());
        var rc = MakeRowCount(dfRef, "Rc", "User::RowCnt");
        pipe.Components.AddRange([src, rc]);
        pipe.Paths.Add(MakePath(dfRef, "P1", src.Outputs[0].RefId, rc.Inputs[0].RefId));
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_SqlSrc", pipe));
        return pkg;
    }

    private static DtsxPackage BuildSqlToSqlFastLoadPackage(string oleDbConnStr, int rowLimit)
    {
        var pkg = NewPackage("SqlFastLoadBench");
        pkg.ConnectionManagers.Add(MakeOleDbConnection("BenchDb", NewGuid(), oleDbConnStr));
        const string dfRef = @"Package\DF_FastLoad";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var src = MakeOleDbSource(dfRef, "SqlSrc", "Package.ConnectionManagers[BenchDb]", $"SELECT Id, SubKey, Amount, Rate, Category, Label, EventTs, DimCode FROM dbo.Bench_Facts WHERE Id <= {rowLimit}", FactsCols());
        var sOut = src.Outputs[0].RefId;
        var dst = MakeOleDbDest(dfRef, "SqlDst", "Package.ConnectionManagers[BenchDb]", "[dbo].[Bench_Dest]",
        [
            ("Id", $"{sOut}.Columns[Id]", "i4", null, null, null, null), ("SubKey", $"{sOut}.Columns[SubKey]", "i4", null, null, null, null),
            ("Amount", $"{sOut}.Columns[Amount]", "numeric", null, 18, 2, null), ("Rate", $"{sOut}.Columns[Rate]", "r8", null, null, null, null),
            ("Category", $"{sOut}.Columns[Category]", "str", 20, null, null, 1252), ("Label", $"{sOut}.Columns[Label]", "str", 50, null, null, 1252),
            ("EventTs", $"{sOut}.Columns[EventTs]", "dbTimeStamp2", null, null, 7, null), ("DimCode", $"{sOut}.Columns[DimCode]", "wstr", 20, null, null, null),
        ]);
        pipe.Components.AddRange([src, dst]);
        pipe.Paths.Add(MakePath(dfRef, "P1", sOut, dst.Inputs[0].RefId));
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_FastLoad", pipe));
        return pkg;
    }

    private static DtsxPipelineComponent MakeLookupComp(string dfRef, string name, string connRefId, string dimCodeLin)
    {
        var compRef = $@"{dfRef}\{name}"; var inRef = $"{compRef}.Inputs[Lookup Input]"; var matchRef = $"{compRef}.Outputs[Lookup Match Output]"; var noMatchRef = $"{compRef}.Outputs[Lookup No Match Output]"; var errRef = $"{compRef}.Outputs[Lookup Error Output]";
        var comp = new DtsxPipelineComponent { RefId = compRef, ComponentClassId = "Microsoft.Lookup", Name = name, Version = "6", UnknownAttributes = { ["usesDispositions"] = "true" } };
        comp.Properties.Add(new DtsxComponentProperty { Name = "SqlCommand", DataType = "System.String", Value = "SELECT DimCode, DimScore FROM dbo.Bench_Dim" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "SqlCommandParam", DataType = "System.String", Value = "SELECT DimCode, DimScore FROM dbo.Bench_Dim WHERE DimCode = ?" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "ConnectionType", DataType = "System.Int32", Value = "0" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "CacheType", DataType = "System.Int32", Value = "0" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "NoMatchBehavior", DataType = "System.Int32", Value = "1" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "NoMatchCachePercentage", DataType = "System.Int32", Value = "0" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "MaxMemoryUsage", DataType = "System.Int32", Value = "25" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "MaxMemoryUsage64", DataType = "System.Int64", Value = "25" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "ReferenceMetadataXml", DataType = "System.String", Value = "<referenceMetadata><referenceColumns><referenceColumn name=\"DimCode\" dataType=\"DT_WSTR\" length=\"20\" precision=\"0\" scale=\"0\" codePage=\"0\"/><referenceColumn name=\"DimScore\" dataType=\"DT_I4\" length=\"0\" precision=\"0\" scale=\"0\" codePage=\"0\"/></referenceColumns></referenceMetadata>" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "ParameterMap", DataType = "System.String", Value = $"#{{{dimCodeLin}}};", UnknownAttributes = { ["containsID"] = "true" } });
        comp.Properties.Add(new DtsxComponentProperty { Name = "DefaultCodePage", DataType = "System.Int32", Value = "1252" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "TreatDuplicateKeysAsError", DataType = "System.Boolean", Value = "false" });
        comp.Connections.Add(new DtsxComponentConnection { RefId = $"{compRef}.Connections[OleDbConnection]", Name = "OleDbConnection", ConnectionManagerId = connRefId, ConnectionManagerRefId = connRefId });
        var inp = new DtsxComponentInput { RefId = inRef, Name = "Lookup Input" };
        var inCol = MakeInputCol(inRef, "DimCode", dimCodeLin, "wstr", length: 20);
        inCol.UnknownElements.Add(new XElement("properties", new XElement("property", new XAttribute("dataType", "System.String"), new XAttribute("name", "JoinToReferenceColumn"), "DimCode"), new XElement("property", new XAttribute("dataType", "System.Null"), new XAttribute("name", "CopyFromReferenceColumn"))));
        inp.InputColumns.Add(inCol); comp.Inputs.Add(inp);
        var matchOut = new DtsxComponentOutput { RefId = matchRef, Name = "Lookup Match Output", SynchronousInputId = inRef, ExclusionGroup = 1 };
        matchOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{matchRef}.Columns[DimScore]", Name = "DimScore", LineageId = $"{matchRef}.Columns[DimScore]", DataType = "i4", UnknownAttributes = { ["errorOrTruncationOperation"] = "Copy Column", ["truncationRowDisposition"] = "FailComponent" }, UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("dataType", "System.String"), new XAttribute("name", "CopyFromReferenceColumn"), "DimScore")) } });
        comp.Outputs.AddRange([matchOut, new DtsxComponentOutput { RefId = noMatchRef, Name = "Lookup No Match Output", SynchronousInputId = inRef, ExclusionGroup = 1 }, MakeSyncErrorOut(errRef, "Lookup Error Output", inRef)]);
        return comp;
    }

    private static DtsxPackage BuildLookupPackage(string oleDbConnStr)
    {
        var pkg = NewPackage("LookupFullCacheBench");
        pkg.Variables.Add(MakeVar("RowCnt", 3, "0"));
        pkg.ConnectionManagers.Add(MakeOleDbConnection("BenchDb", NewGuid(), oleDbConnStr));
        const string dfRef = @"Package\DF_Lkp";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var src = MakeOleDbSource(dfRef, "SqlSrc", "Package.ConnectionManagers[BenchDb]", "SELECT Id, SubKey, Amount, Rate, Category, Label, EventTs, DimCode FROM dbo.Bench_Facts WHERE Id <= 250000", FactsCols());
        var sOut = src.Outputs[0].RefId;
        var lkp = MakeLookupComp(dfRef, "LkpDim", "Package.ConnectionManagers[BenchDb]", $"{sOut}.Columns[DimCode]");
        var rc = MakeRowCount(dfRef, "Rc", "User::RowCnt");
        pipe.Components.AddRange([src, lkp, rc]);
        pipe.Paths.AddRange([MakePath(dfRef, "P1", sOut, lkp.Inputs[0].RefId), MakePath(dfRef, "P2", lkp.Outputs[0].RefId, rc.Inputs[0].RefId)]);
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_Lkp", pipe));
        return pkg;
    }

    private static DtsxPackage BuildEndToEndEtlPackage(string oleDbConnStr)
    {
        var pkg = NewPackage("EndToEndEtlBench");
        pkg.ConnectionManagers.Add(MakeOleDbConnection("BenchDb", NewGuid(), oleDbConnStr));
        const string dfRef = @"Package\DF_Etl";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        var src = MakeOleDbSource(dfRef, "SqlSrc", "Package.ConnectionManagers[BenchDb]", "SELECT Id, SubKey, Amount, Rate, Category, Label, EventTs, DimCode FROM dbo.Bench_Facts WHERE Id <= 250000", FactsCols());
        var sOut = src.Outputs[0].RefId;
        var lId = $"{sOut}.Columns[Id]"; var lAmt = $"{sOut}.Columns[Amount]"; var lLabel = $"{sOut}.Columns[Label]"; var lCat = $"{sOut}.Columns[Category]";
        var lkp = MakeLookupComp(dfRef, "LkpDim", "Package.ConnectionManagers[BenchDb]", $"{sOut}.Columns[DimCode]");
        var lScore = $"{lkp.Outputs[0].RefId}.Columns[DimScore]";
        var dcRef = $@"{dfRef}\Derive"; var dcInRef = $"{dcRef}.Inputs[Derived Column Input]"; var dcOutRef = $"{dcRef}.Outputs[Derived Column Output]";
        var dc = new DtsxPipelineComponent { RefId = dcRef, ComponentClassId = "Microsoft.DerivedColumn", Name = "Derive", Version = "0", UnknownAttributes = { ["usesDispositions"] = "true" } };
        var dcIn = new DtsxComponentInput { RefId = dcInRef, Name = "Derived Column Input" };
        dcIn.InputColumns.AddRange([MakeInputCol(dcInRef, "Amount", lAmt, "numeric", precision: 18, scale: 2), MakeInputCol(dcInRef, "DimScore", lScore, "i4"), MakeInputCol(dcInRef, "Label", lLabel, "str", length: 50, codePage: 1252)]);
        dc.Inputs.Add(dcIn);
        var dcOut = new DtsxComponentOutput { RefId = dcOutRef, Name = "Derived Column Output", SynchronousInputId = dcInRef, ExclusionGroup = 1 };
        var lNetAmt = $"{dcOutRef}.Columns[NetAmount]"; var lCleanLbl = $"{dcOutRef}.Columns[CleanLabel]";
        dcOut.OutputColumns.AddRange([
            MakeDerivedCol(dcOutRef, "NetAmount", "numeric", $"(DT_NUMERIC, 18, 2)(#{{{lAmt}}} + (DT_NUMERIC, 18, 2)#{{{lScore}}})", "(DT_NUMERIC, 18, 2)(Amount + (DT_NUMERIC, 18, 2)DimScore)", precision: 18, scale: 2),
            MakeDerivedCol(dcOutRef, "CleanLabel", "wstr", $"(DT_WSTR, 50)UPPER(TRIM((DT_WSTR, 50)#{{{lLabel}}}))", "(DT_WSTR, 50)UPPER(TRIM((DT_WSTR, 50)Label))", length: 50),
        ]);
        dc.Outputs.AddRange([dcOut, MakeSyncErrorOut($"{dcRef}.Outputs[Derived Column Error Output]", "Derived Column Error Output", dcInRef)]);
        var csRef = $@"{dfRef}\Split"; var csInRef = $"{csRef}.Inputs[Conditional Split Input]";
        var cs = new DtsxPipelineComponent { RefId = csRef, ComponentClassId = "Microsoft.ConditionalSplit", Name = "Split", Version = "0", UnknownAttributes = { ["usesDispositions"] = "true" } };
        var csIn = new DtsxComponentInput { RefId = csInRef, Name = "Conditional Split Input" };
        csIn.InputColumns.Add(MakeInputCol(csInRef, "DimScore", lScore, "i4")); cs.Inputs.Add(csIn);
        var csHigh = new DtsxComponentOutput { RefId = $"{csRef}.Outputs[HighOut]", Name = "HighOut", SynchronousInputId = csInRef, ExclusionGroup = 1, UnknownAttributes = { ["errorOrTruncationOperation"] = "Computation", ["errorRowDisposition"] = "FailComponent", ["truncationRowDisposition"] = "FailComponent" }, UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.String"), new XAttribute("name", "Expression"), $"#{{{lScore}}} >= 500"), new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.String"), new XAttribute("name", "FriendlyExpression"), "DimScore >= 500"), new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "EvaluationOrder"), "0")) } };
        var csOther = new DtsxComponentOutput { RefId = $"{csRef}.Outputs[OtherOut]", Name = "OtherOut", SynchronousInputId = csInRef, ExclusionGroup = 1, UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "IsDefaultOut"), "true")) } };
        cs.Outputs.AddRange([csHigh, csOther, MakeSyncErrorOut($"{csRef}.Outputs[Conditional Split Error Output]", "Conditional Split Error Output", csInRef)]);
        (string, string, string, int?, int?, int?, int?)[] dstCols = [("Id", lId, "i4", null, null, null, null), ("DimScore", lScore, "i4", null, null, null, null), ("NetAmount", lNetAmt, "numeric", null, 18, 2, null), ("CleanLabel", lCleanLbl, "wstr", 50, null, null, null), ("Category", lCat, "str", 20, null, null, 1252)];
        var dstHigh = MakeOleDbDest(dfRef, "DstHigh", "Package.ConnectionManagers[BenchDb]", "[dbo].[Bench_EtlHigh]", dstCols);
        var dstOther = MakeOleDbDest(dfRef, "DstOther", "Package.ConnectionManagers[BenchDb]", "[dbo].[Bench_EtlOther]", dstCols);
        pipe.Components.AddRange([src, lkp, dc, cs, dstHigh, dstOther]);
        pipe.Paths.AddRange([MakePath(dfRef, "P1", sOut, lkp.Inputs[0].RefId), MakePath(dfRef, "P2", lkp.Outputs[0].RefId, dcInRef), MakePath(dfRef, "P3", dcOutRef, csInRef), MakePath(dfRef, "P4", csHigh.RefId, dstHigh.Inputs[0].RefId), MakePath(dfRef, "P5", csOther.RefId, dstOther.Inputs[0].RefId)]);
        pkg.Executables.Add(WrapPipeline(dfRef, "DF_Etl", pipe));
        return pkg;
    }
}
