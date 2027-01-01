using System.Data;
using System.Data.Common;
using System.Data.SqlTypes;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Microsoft.Data.SqlClient;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Engine;
using Varia.Ssis.Engine.Connections;
using Varia.Ssis.Engine.ControlFlow;
using Varia.Ssis.Engine.Telemetry;

namespace Varia.Backend.Tests;

/// <summary>
/// PR 8D-2 Differential Parity Test Harness: executes identical Format-8 <c>.dtsx</c> packages
/// through BOTH <see cref="SsisEngineExecutor"/> (<c>Varia.Ssis.Engine</c>) AND real Windows
/// <c>DTExec.exe</c> (auto-detected 15.0 / 16.0 / 17.0) against live SQL Server (2022 or 2025),
/// asserting exact row-for-row, column-for-column, scale/precision, NULL, and Windows-1252 byte
/// equivalence across all 5 corpus categories, plus deterministic offline self-parity checks for
/// non-Windows / SQL-free CI environments.
///
/// Verified empirical parity rules (locked against live Windows DTExec 17.0.1000.7 on SQL Server 2025):
/// <list type="bullet">
/// <item>Control Flow: <c>DTS:MaxErrorCount</c>, precedence constraints (<c>Success</c>/<c>Failure</c>/<c>Completion</c>, Expression AND/OR), <c>Sequence</c>, <c>ForLoop</c>, <c>ForEach</c> (Item + ADO), <c>Execute SQL</c> (<c>TSql160Parser</c> <c>?</c> rewrite, Input/Output/ReturnValue, SingleRow, FullResultSet), <c>OnError</c>/<c>System::Propagate</c>.</item>
/// <item>Data Flow Core: <c>#{LineageId}</c>, <c>DT_NUMERIC(38,10)</c>, Windows-1252 <c>DT_STR</c>, <c>DATEPART("ms", ...)</c>, <c>TOKEN</c>/<c>TOKENCOUNT</c> (<c>RemoveEmptyEntries</c>, <c>TOKENCOUNT("", ",") == 1</c>), <c>Conditional Split</c>, <c>Data Conversion</c>, <c>Copy Column</c> (<c>copyColumnId</c>), <c>Character Map</c> (<c>MapFlags</c>), <c>Audit</c>, <c>Row Count</c>, <c>SqlBulkCopy</c> <c>KeepNulls</c>.</item>
/// <item>Blocking/Reconvergence: <c>Sort</c> (with forced AES-256-GCM encrypted <c>SpillBuffer</c>), <c>Aggregate</c>, <c>Merge Join</c> (<c>Inner</c>/<c>LeftOuter</c>), diamond <c>Multicast -&gt; Union All</c>.</item>
/// <item>Lookup &amp; Redirect: <c>Lookup</c> <c>FullCache</c> (ordinal case-sensitive) vs <c>NoCache</c> (SQL collation) with <c>errorRowDisposition="RedirectRow"</c> on <c>Lookup Match Output</c>, plus <c>Data Conversion</c> <c>RD_RedirectRow</c>.</item>
/// <item>Flat File CP1252: unconditional text qualification on <c>TextQualified="True"</c> columns (headers &amp; data, including empty strings), <c>EscapeQualifier</c> fidelity, and byte-for-byte Windows-1252 output.</item>
/// </list>
/// Documented intentional deltas:
/// <list type="bullet">
/// <item><c>DATEPART("mcs"/"ns")</c>: DTExec 17.0 rejects <c>"mcs"</c> (<c>0xC004708F</c>); <c>Varia.Ssis.Core</c> matches DTExec on <c>"ms"</c> and retains <c>"mcs"</c>/<c>"ns"</c> as a cross-platform superset.</item>
/// <item><c>ErrorCode</c>/<c>ErrorColumn</c> numeric IDs on <c>RD_RedirectRow</c>: parity verifies identical redirected row keys/counts and non-zero error metadata (native DTExec assigns dynamic per-session COM lineage IDs).</item>
/// </list>
/// </summary>
internal static partial class SsisEngineParityLiveChecks
{
    public const string Argument = "--ssis-engine-parity-checks";
    public const string EnvVar = "VARIA_TEST_SSIS_PARITY";
    public const string DtExecOverrideEnvVar = "VARIA_TEST_DTEXEC_PATH";

    private static readonly XNamespace SqlTaskNs = "www.microsoft.com/sqlserver/dts/tasks/sqltask";
    private static readonly XNamespace ExprTaskNs = "www.microsoft.com/sqlserver/dts/tasks/expressiontask";

    internal sealed record DtExecInstallation(
        string Path,
        string Version,
        string Band,
        string Architecture);

    internal sealed record TableSnapshot(
        string TableName,
        string[] Columns,
        List<string?[]> Rows);

    internal sealed record ParityCaseSummary(
        string CaseId,
        string Name,
        bool DtExecOk,
        bool EngineOk,
        bool ParityMatched,
        string Detail);

    [GeneratedRegex(@"Version\s+(\d+\.\d+(?:\.\d+)*)\s+for\s+(64-bit|32-bit)", RegexOptions.IgnoreCase)]
    private static partial Regex DtExecBannerRegex();

    [GeneratedRegex(@"Version\s+(\d+\.\d+(?:\.\d+)*)", RegexOptions.IgnoreCase)]
    private static partial Regex DtExecBannerLooseRegex();

    [GeneratedRegex(@"(?i)(Password|Pwd|Access\s*Token|AccountKey|SharedAccessKey|Client\s*Secret|User\s*Secret)\s*=\s*(?:""(?:[^""]|"""")*""|'(?:[^']|'')*'|[^;\r\n""']+)")]
    private static partial Regex SecretKeyValueRegex();

    // -------------------------------------------------------------------------
    // Public Entry Points
    // -------------------------------------------------------------------------

    /// <summary>
    /// Deterministic offline checks: runs on Linux, macOS, and Windows with zero SQL Server and zero DTExec.
    /// Verifies DTExec 15/16/17 auto-detection logic, table/byte diff engine, and engine-only self-parity
    /// across Control Flow, Data Flow Core/Numeric/CP1252, Sort + Encrypted Spill + Aggregate + Merge Join
    /// + Diamond Multicast/Union All, and Flat File CP1252 round-trip.
    /// </summary>
    public static async Task RunOfflineAsync(Action<bool, string> check)
    {
        SsisCodePages.EnsureRegistered();
        CheckDtExecAutoDetectionOffline(check);
        CheckDifferentialComparatorOffline(check);
        await CheckOfflineControlFlowSelfParityAsync(check).ConfigureAwait(false);
        await CheckOfflineDataFlowFlatFileAndSpillSelfParityAsync(check).ConfigureAwait(false);
        await CheckOfflineHybridSplitSelfParityAsync(check).ConfigureAwait(false);
    }

    /// <summary>
    /// Standalone CLI entry point for <c>--ssis-engine-parity-checks</c>:
    /// always executes offline self-parity fixtures, and when <c>VARIA_TEST_SSIS_PARITY=1</c> is set,
    /// connects to SQL Server (defaulting to <c>localhost</c> if <c>VARIA_TEST_SQL_SERVER</c> is unset)
    /// and executes the full live differential parity corpus against real Windows <c>DTExec.exe</c>.
    /// </summary>
    public static async Task RunStandaloneAsync(Action<bool, string> check)
    {
        await RunOfflineAsync(check).ConfigureAwait(false);

        if (!string.Equals(Environment.GetEnvironmentVariable(EnvVar), "1", StringComparison.Ordinal))
        {
            Console.WriteLine($"Live DTExec differential parity skipped (offline self-parity checks ran). Set {EnvVar}=1 on Windows with SQL Server & DTExec to run the live parity corpus.");
            return;
        }

        if (!OperatingSystem.IsWindows())
        {
            Console.WriteLine($"Live DTExec differential parity requires Windows DTExec.exe; skipping live phase on {Environment.OSVersion.Platform}.");
            return;
        }

        var server = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SERVER");
        if (string.IsNullOrWhiteSpace(server))
        {
            server = "localhost";
        }
        var user = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_USER");
        var password = string.IsNullOrWhiteSpace(user)
            ? null
            : Environment.GetEnvironmentVariable("VARIA_TEST_SQL_PASSWORD")
                ?? throw new InvalidOperationException("VARIA_TEST_SQL_PASSWORD is required when VARIA_TEST_SQL_USER is set.");

        await RunLiveCoreAsync(check, server.Trim(), user, password).ConfigureAwait(false);
    }

    /// <summary>
    /// Live suite entry point registered under <see cref="LiveGroups.Excluded"/> (<c>--live-suite SsisEngineParity</c>).
    /// </summary>
    public static async Task RunAsync(
        Action<bool, string> check,
        SqlService service,
        ConnectionInfo info,
        Func<string, ConnectOptions> live,
        JsonSerializerOptions json)
    {
        _ = service;
        _ = info;
        _ = json;

        if (!string.Equals(Environment.GetEnvironmentVariable(EnvVar), "1", StringComparison.Ordinal))
        {
            Console.WriteLine($"SSIS engine differential parity live checks skipped. Set {EnvVar}=1 on Windows with SQL Server & DTExec to run.");
            return;
        }

        if (!OperatingSystem.IsWindows())
        {
            Console.WriteLine("SSIS engine differential parity live checks skipped on non-Windows host.");
            return;
        }

        var opts = live("master");
        await RunLiveCoreAsync(check, opts.Server, opts.Username, opts.Password).ConfigureAwait(false);
    }

    // -------------------------------------------------------------------------
    // DTExec Auto-Detection (15.0 / 16.0 / 17.0)
    // -------------------------------------------------------------------------

    internal static DtExecInstallation? DetectDtExec(
        int? preferredMajorVersion = null,
        string? explicitOverridePath = null,
        Func<string, bool>? fileExists = null,
        string? pathEnv = null,
        Func<string, string?>? bannerProber = null)
    {
        var exists = fileExists ?? File.Exists;
        var overridePath = explicitOverridePath ?? Environment.GetEnvironmentVariable(DtExecOverrideEnvVar);
        if (!string.IsNullOrWhiteSpace(overridePath))
        {
            var resolved = overridePath.Trim();
            ValidateDtExecOverridePath(resolved, exists);
            var banner = (bannerProber ?? ProbeDtExecBanner)(resolved);
            return ParseDtExecInfo(resolved, banner);
        }

        var orderedFolders = preferredMajorVersion switch
        {
            15 => new[] { "150", "160", "170" },
            16 => new[] { "160", "170", "150" },
            17 => new[] { "170", "160", "150" },
            _ => new[] { "170", "160", "150" },
        };

        var candidates = new List<string>();
        var pf64 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        if (string.IsNullOrWhiteSpace(pf64)) pf64 = @"C:\Program Files";

        // 64-bit Program Files across ordered bands only (x64-only).
        foreach (var ver in orderedFolders)
        {
            candidates.Add(Path.Combine(pf64, "Microsoft SQL Server", ver, "DTS", "Binn", "DTExec.exe"));
        }

        var effectivePath = pathEnv ?? Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
        foreach (var dir in effectivePath.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            try
            {
                candidates.Add(Path.Combine(dir, "DTExec.exe"));
            }
            catch
            {
                // Ignore malformed PATH entries.
            }
        }

        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var candidate in candidates)
        {
            if (!seen.Add(candidate)) continue;
            if (!exists(candidate)) continue;
            var banner = (bannerProber ?? ProbeDtExecBanner)(candidate);
            return ParseDtExecInfo(candidate, banner);
        }

        return null;
    }

    internal static DtExecInstallation ParseDtExecInfo(string path, string? bannerOutput)
    {
        var version = "unknown";
        var arch = path.Contains("(x86)", StringComparison.OrdinalIgnoreCase) ? "32-bit" : "64-bit";

        if (!string.IsNullOrWhiteSpace(bannerOutput))
        {
            var m = DtExecBannerRegex().Match(bannerOutput);
            if (m.Success)
            {
                version = m.Groups[1].Value;
                arch = m.Groups[2].Value;
            }
            else
            {
                var loose = DtExecBannerLooseRegex().Match(bannerOutput);
                if (loose.Success)
                {
                    version = loose.Groups[1].Value;
                }
            }
        }

        var band = version.StartsWith("17.", StringComparison.Ordinal) ? "17.0"
            : version.StartsWith("16.", StringComparison.Ordinal) ? "16.0"
            : version.StartsWith("15.", StringComparison.Ordinal) ? "15.0"
            : path.Contains(@"\170\", StringComparison.OrdinalIgnoreCase) || path.Contains("/170/", StringComparison.OrdinalIgnoreCase) ? "17.0"
            : path.Contains(@"\160\", StringComparison.OrdinalIgnoreCase) || path.Contains("/160/", StringComparison.OrdinalIgnoreCase) ? "16.0"
            : path.Contains(@"\150\", StringComparison.OrdinalIgnoreCase) || path.Contains("/150/", StringComparison.OrdinalIgnoreCase) ? "15.0"
            : "unknown";

        return new DtExecInstallation(path, version, band, arch);
    }

    private static void ValidateDtExecOverridePath(string resolved, Func<string, bool> exists)
    {
        if (resolved.StartsWith(@"\\", StringComparison.Ordinal) || resolved.StartsWith("//", StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"{DtExecOverrideEnvVar} must not point to a UNC or device path: '{resolved}'.");
        }
        if (!Path.IsPathFullyQualified(resolved))
        {
            throw new InvalidOperationException($"{DtExecOverrideEnvVar} must be a fully qualified path to DTExec.exe: '{resolved}'.");
        }
        if (!string.Equals(Path.GetFileName(resolved), "DTExec.exe", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"{DtExecOverrideEnvVar} must point directly to 'DTExec.exe' (got '{Path.GetFileName(resolved)}').");
        }
        if (!exists(resolved))
        {
            throw new InvalidOperationException($"{DtExecOverrideEnvVar} points to a non-existent DTExec.exe: '{resolved}'.");
        }
    }

    private static string? ProbeDtExecBanner(string dtExecPath)
    {
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = dtExecPath,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            psi.ArgumentList.Add("/?");
            using var proc = Process.Start(psi);
            if (proc is null) return null;
            var stdoutTask = proc.StandardOutput.ReadToEndAsync();
            var stderrTask = proc.StandardError.ReadToEndAsync();
            if (!proc.WaitForExit(10_000))
            {
                try { proc.Kill(entireProcessTree: true); } catch { }
                try { proc.WaitForExit(2_000); } catch { }
                return null;
            }
            Task.WaitAll([stdoutTask, stderrTask], millisecondsTimeout: 5_000);
            var stdout = stdoutTask.IsCompletedSuccessfully ? stdoutTask.Result : string.Empty;
            var stderr = stderrTask.IsCompletedSuccessfully ? stderrTask.Result : string.Empty;
            return stdout + "\n" + stderr;
        }
        catch
        {
            return null;
        }
    }

    // -------------------------------------------------------------------------
    // Offline Checks (Deterministic on Windows / Linux / macOS)
    // -------------------------------------------------------------------------

    private static void CheckDtExecAutoDetectionOffline(Action<bool, string> check)
    {
        var p15 = Path.Combine(
            string.IsNullOrWhiteSpace(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles)) ? @"C:\Program Files" : Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            "Microsoft SQL Server", "150", "DTS", "Binn", "DTExec.exe");
        var p16 = Path.Combine(
            string.IsNullOrWhiteSpace(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles)) ? @"C:\Program Files" : Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            "Microsoft SQL Server", "160", "DTS", "Binn", "DTExec.exe");
        var p17 = Path.Combine(
            string.IsNullOrWhiteSpace(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles)) ? @"C:\Program Files" : Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            "Microsoft SQL Server", "170", "DTS", "Binn", "DTExec.exe");

        var installedAll = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { p15, p16, p17 };
        string FakeBanner(string p) => p.Contains("170")
            ? "Microsoft (R) SQL Server Execute Package Utility\nVersion 17.0.1000.7 for 64-bit"
            : p.Contains("160")
                ? "Microsoft (R) SQL Server Execute Package Utility\nVersion 16.0.1000.6 for 64-bit"
                : "Microsoft (R) SQL Server Execute Package Utility\nVersion 15.0.2000.5 for 64-bit";

        var pref2022 = DetectDtExec(16, explicitOverridePath: "", fileExists: installedAll.Contains, pathEnv: "", bannerProber: FakeBanner);
        var pref2025 = DetectDtExec(17, explicitOverridePath: "", fileExists: installedAll.Contains, pathEnv: "", bannerProber: FakeBanner);
        var prefDefault = DetectDtExec(null, explicitOverridePath: "", fileExists: installedAll.Contains, pathEnv: "", bannerProber: FakeBanner);

        check(pref2022 is { Band: "16.0", Version: "16.0.1000.6", Architecture: "64-bit" },
            $"DTExec auto-detect selects 16.0 for SQL Server 2022 when multiple versions installed (got {pref2022})");
        check(pref2025 is { Band: "17.0", Version: "17.0.1000.7", Architecture: "64-bit" },
            $"DTExec auto-detect selects 17.0 for SQL Server 2025 when multiple versions installed (got {pref2025})");
        check(prefDefault is { Band: "17.0" },
            $"DTExec auto-detect defaults to newest installed band 17.0 (got {prefDefault})");

        var customBinDir = Path.Combine(Path.GetTempPath(), "fake-dtexec-path");
        var customExe = Path.Combine(customBinDir, "DTExec.exe");
        var pathFallback = DetectDtExec(
            16,
            explicitOverridePath: "",
            fileExists: p => string.Equals(p, customExe, StringComparison.OrdinalIgnoreCase),
            pathEnv: customBinDir,
            bannerProber: _ => "Version 15.0.4153.1 for 64-bit");
        check(pathFallback is { Band: "15.0", Version: "15.0.4153.1" } && string.Equals(pathFallback.Path, customExe, StringComparison.OrdinalIgnoreCase),
            $"DTExec auto-detect falls back to PATH cleanly (got {pathFallback})");

        var none = DetectDtExec(17, explicitOverridePath: "", fileExists: _ => false, pathEnv: "", bannerProber: _ => null);
        check(none is null, "DTExec auto-detect returns null cleanly when no binary is installed");

        // Fail-closed validation of VARIA_TEST_DTEXEC_PATH overrides (reject .cmd, non-DTExec.exe, UNC, relative, missing)
        var validOverride = Path.Combine(Path.GetTempPath(), "valid-dtexec-override", "DTExec.exe");
        var overrideHit = DetectDtExec(
            17,
            explicitOverridePath: validOverride,
            fileExists: p => string.Equals(p, validOverride, StringComparison.OrdinalIgnoreCase),
            pathEnv: "",
            bannerProber: _ => "Version 17.0.1000.7 for 64-bit");
        check(overrideHit is { Band: "17.0", Version: "17.0.1000.7" }
            && string.Equals(overrideHit.Path, validOverride, StringComparison.OrdinalIgnoreCase),
            "DTExec override accepts fully qualified local DTExec.exe path");

        static bool RejectsOverride(string badPath, Func<string, bool> exists)
        {
            try
            {
                DetectDtExec(17, explicitOverridePath: badPath, fileExists: exists, pathEnv: "", bannerProber: _ => throw new Exception("must not invoke prober"));
                return false;
            }
            catch (InvalidOperationException)
            {
                return true;
            }
        }

        check(RejectsOverride(Path.Combine(Path.GetTempPath(), "evil.cmd"), _ => true),
            "DTExec override rejects .cmd scripts fail-closed before executing");
        check(RejectsOverride(Path.Combine(Path.GetTempPath(), "cmd.exe"), _ => true),
            "DTExec override rejects non-DTExec.exe binaries fail-closed before executing");
        check(RejectsOverride(@"\\fileserver\share\DTExec.exe", _ => true),
            "DTExec override rejects UNC paths fail-closed before executing");
        check(RejectsOverride("DTExec.exe", _ => true),
            "DTExec override rejects relative paths fail-closed before executing");
        check(RejectsOverride(Path.Combine(Path.GetTempPath(), "missing-dir", "DTExec.exe"), _ => false),
            "DTExec override throws instead of silently falling back when missing");

        // OLE DB connection string escaping & secret scrubbing checks
        const string trickyPw = "s3;cr\"et'p=w";
        var oleDb = BuildOleDbConnString("sql-host", "ParityDb", "etl_user", trickyPw);
        var parsedOleDb = new DbConnectionStringBuilder { ConnectionString = oleDb };
        check(string.Equals(Convert.ToString(parsedOleDb["Password"], CultureInfo.InvariantCulture), trickyPw, StringComparison.Ordinal),
            "BuildOleDbConnString safely escapes semicolons and quotes via DbConnectionStringBuilder");
        var scrubbed = ScrubSecrets($"Failed connecting with {oleDb} (raw={trickyPw}; Pwd=other-secret)", trickyPw);
        check(!scrubbed.Contains(trickyPw, StringComparison.Ordinal)
            && !scrubbed.Contains("other-secret", StringComparison.Ordinal)
            && scrubbed.Contains("sql-host", StringComparison.Ordinal),
            "ScrubSecrets removes literal passwords and Password/Pwd keys from diagnostic logs");
    }

    private static void CheckDifferentialComparatorOffline(Action<bool, string> check)
    {
        var a = new TableSnapshot("dbo.T", ["Id", "Val", "Note"], [["1", "12.3400", null], ["2", "0.0000", ""]]);
        var b = new TableSnapshot("dbo.T", ["Id", "Val", "Note"], [["1", "12.3400", null], ["2", "0.0000", ""]]);
        var nullVsEmpty = new TableSnapshot("dbo.T", ["Id", "Val", "Note"], [["1", "12.3400", ""], ["2", "0.0000", ""]]);
        var scaleDiff = new TableSnapshot("dbo.T", ["Id", "Val", "Note"], [["1", "12.34", null], ["2", "0.0000", ""]]);

        var diffNull = CompareTables(a, nullVsEmpty);
        var diffScale = CompareTables(a, scaleDiff);
        check(CompareTables(a, b) is null, "CompareTables passes on identical rows, NULLs, and decimal scales");
        check(diffNull is not null && diffNull.Contains("NULL", StringComparison.Ordinal),
            $"CompareTables distinguishes SQL NULL from empty string ({diffNull})");
        check(diffScale is not null && diffScale.Contains("12.3400", StringComparison.Ordinal),
            $"CompareTables catches exact decimal scale mismatch ({diffScale})");

        var cp1252 = Encoding.GetEncoding(1252);
        var b1 = cp1252.GetBytes("café,€100—ok\r\n");
        var b2 = cp1252.GetBytes("café,€100—ok\r\n");
        var b3 = Encoding.UTF8.GetBytes("café,€100—ok\r\n");
        var diffBytes = CompareBytes("flat.csv", b1, b3);
        check(CompareBytes("flat.csv", b1, b2) is null, "CompareBytes passes on identical Windows-1252 byte streams");
        check(diffBytes is not null && diffBytes.Contains("length", StringComparison.OrdinalIgnoreCase),
            $"CompareBytes rejects UTF-8 vs Windows-1252 byte mismatch ({diffBytes})");
    }

    private static async Task CheckOfflineControlFlowSelfParityAsync(Action<bool, string> check)
    {
        // Build an offline Format-8 .dtsx testing Sequence, ForLoop, ForEach Item, Precedence Constraints
        // (Success/Failure/Completion/Expression AND/OR), Expression Task, and OnError/Propagate.
        var pkg = BuildOfflineControlFlowSelfParityPackage();
        var xml = DtsxSerializer.Write(pkg);
        var executor = new SsisEngineExecutor();
        var res = await executor.ExecutePackageXmlAsync(xml).ConfigureAwait(false);

        check(res.Succeeded, $"Offline Control Flow self-parity package succeeded ({res.Message})");
        check(res.FinalVariables.TryGetValue("User::LoopSum", out var loopSum) && Convert.ToInt32(loopSum, CultureInfo.InvariantCulture) == 15,
            $"Offline ForLoop computed 1+2+3+4+5=15 (got {loopSum})");
        check(res.FinalVariables.TryGetValue("User::ItemConcat", out var itemConcat) && string.Equals(itemConcat?.ToString(), "alpha;beta;gamma;", StringComparison.Ordinal),
            $"Offline ForEach Item enumerated alpha;beta;gamma; (got '{itemConcat}')");
        check(res.FinalVariables.TryGetValue("User::Trace", out var trace)
            && trace?.ToString() is { } traceStr
            && traceStr.Contains("START|", StringComparison.Ordinal)
            && traceStr.Contains("EXPR_OK|", StringComparison.Ordinal)
            && traceStr.Contains("AND_OK|", StringComparison.Ordinal)
            && traceStr.Contains("OR_OK|", StringComparison.Ordinal)
            && !traceStr.Contains("SKIPPED_FALSE", StringComparison.Ordinal),
            $"Offline Control Flow precedence constraints (Success/Expression/AND/OR) produced expected trace ('{trace}')");
        res.FinalVariables.TryGetValue("User::ErrHandled", out var errHandled);
        res.FinalVariables.TryGetValue("User::PkgErrHandled", out var pkgErrHandled);
        check(errHandled is not null && Convert.ToInt32(errHandled, CultureInfo.InvariantCulture) == 1
            && pkgErrHandled is not null && Convert.ToInt32(pkgErrHandled, CultureInfo.InvariantCulture) == 0,
            $"Offline OnError Propagate=False prevented bubbling to Package OnError (local={errHandled}, pkg={pkgErrHandled})");
    }

    private static async Task CheckOfflineDataFlowFlatFileAndSpillSelfParityAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-parity-offline-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(tempDir);
        try
        {
            var cp1252 = Encoding.GetEncoding(1252);
            var inFile = Path.Combine(tempDir, "in_cp1252.csv");
            var outFile = Path.Combine(tempDir, "out_cp1252.csv");
            var outEscapedFile = Path.Combine(tempDir, "out_cp1252_escaped.csv");

            var inputCsv =
                "Id,TextVal,Note\r\n" +
                "1,\"café, latte\",\"price €19.95 — special\"\r\n" +
                "2,\"plain\",\"no quotes\"\r\n" +
                "3,\"quoted \"\"inner\"\" text\",\"€ — é à ü\"\r\n" +
                "4,\"\",\"\"\r\n";
            await File.WriteAllBytesAsync(inFile, cp1252.GetBytes(inputCsv)).ConfigureAwait(false);

            var ffPkg = BuildFlatFileCp1252ParityPackage(inFile, outFile, outEscapedFile);
            var ffXml = DtsxSerializer.Write(ffPkg);
            var executor = new SsisEngineExecutor();
            var ffRes = await executor.ExecutePackageXmlAsync(ffXml).ConfigureAwait(false);
            check(ffRes.Succeeded && File.Exists(outFile) && File.Exists(outEscapedFile),
                $"Offline Flat File CP1252 self-parity package succeeded ({ffRes.Message})");

            var outBytes = await File.ReadAllBytesAsync(outFile).ConfigureAwait(false);
            var outText = cp1252.GetString(outBytes);
            var outEscBytes = await File.ReadAllBytesAsync(outEscapedFile).ConfigureAwait(false);
            var outEscText = cp1252.GetString(outEscBytes);
            check(outBytes.Contains((byte)0xE9) && outBytes.Contains((byte)0x80) && outBytes.Contains((byte)0x97)
                && outText.StartsWith("Id,\"TextVal\",\"Note\",\"Tag\"\r\n", StringComparison.Ordinal)
                && outText.Contains("\"café, latte\"", StringComparison.Ordinal)
                && outText.Contains("\"price €19.95 — special\"", StringComparison.Ordinal)
                && outText.Contains("\"quoted \"inner\" text\"", StringComparison.Ordinal)
                && outEscText.Contains("\"quoted \"\"inner\"\" text\"", StringComparison.Ordinal),
                $"Offline Flat File CP1252 round-trip preserved exact Windows-1252 bytes (é=0xE9, €=0x80, —=0x97), unconditional text qualification, EscapeQualifier=false/true parity, and header row");

            // Offline Sort (with forced multi-run encrypted spill) + Aggregate + Diamond Multicast -> Union All self-parity
            var spillIn = Path.Combine(tempDir, "spill_in.csv");
            var spillSortedOut = Path.Combine(tempDir, "spill_sorted.csv");
            var spillAggOut = Path.Combine(tempDir, "spill_agg.csv");
            var spillDiamondOut = Path.Combine(tempDir, "spill_diamond.csv");

            var sb = new StringBuilder("OrderId,Dept,Amount,Tag\r\n");
            string[] depts = ["ENG", "OPS", "SALES", ""];
            var expectedRows = new List<(int OrderId, string Dept, int? Amount, string Tag)>(160);
            for (var i = 1; i <= 160; i++)
            {
                var dept = depts[i % depts.Length];
                int? amtVal = (i % 11 == 0) ? null : ((i * 17) % 100 + 1);
                var amt = amtVal?.ToString(CultureInfo.InvariantCulture) ?? "";
                var tag = (i % 7 == 0) ? "" : $"T{i % 5}";
                expectedRows.Add((i, dept, amtVal, tag));
                sb.Append(i).Append(',').Append(dept).Append(',').Append(amt).Append(',').Append(tag).Append("\r\n");
            }
            await File.WriteAllBytesAsync(spillIn, cp1252.GetBytes(sb.ToString())).ConfigureAwait(false);

            var spillPkg = BuildOfflineSpillAndDiamondPackage(spillIn, spillSortedOut, spillAggOut, spillDiamondOut);
            var spillXml = DtsxSerializer.Write(spillPkg);

            // Prove multi-run encrypted spill is genuinely triggered by capping disk quota to 1024 bytes first.
            var quotaProbe = await executor.ExecutePackageXmlAsync(
                spillXml,
                new SsisExecutionOptions { SpillMemoryBudgetBytes = 4096, SpillDiskQuotaBytes = 1024 }).ConfigureAwait(false);
            check(!quotaProbe.Succeeded && quotaProbe.Message.Contains("spill disk quota", StringComparison.OrdinalIgnoreCase),
                $"Offline Sort with DefaultBufferMaxRows=40 and 4 KiB budget genuinely triggered EncryptedSpillStore (msg={quotaProbe.Message})");

            var spillRes = await executor.ExecutePackageXmlAsync(
                spillXml,
                new SsisExecutionOptions { SpillMemoryBudgetBytes = 4096 }).ConfigureAwait(false);
            check(spillRes.Succeeded, $"Offline Sort (multi-run encrypted spill) + Aggregate + Multicast/UnionAll succeeded ({spillRes.Message})");

            var sortedLines = (await File.ReadAllLinesAsync(spillSortedOut, cp1252).ConfigureAwait(false)).Skip(1).ToArray();
            var aggLines = (await File.ReadAllLinesAsync(spillAggOut, cp1252).ConfigureAwait(false)).Skip(1).ToArray();
            var diamondLines = (await File.ReadAllLinesAsync(spillDiamondOut, cp1252).ConfigureAwait(false)).Skip(1).ToArray();

            var expectedSorted = expectedRows
                .OrderBy(r => r.Dept, StringComparer.Ordinal)
                .ThenBy(r => r.OrderId)
                .Select(r => $"{r.OrderId},{r.Dept},{r.Amount?.ToString(CultureInfo.InvariantCulture) ?? ""},{r.Tag}")
                .ToArray();
            var sortExact = sortedLines.SequenceEqual(expectedSorted);

            var expectedAgg = expectedRows
                .GroupBy(r => r.Dept)
                .ToDictionary(
                    g => g.Key,
                    g => (Sum: g.Where(x => x.Amount.HasValue).Sum(x => (long)x.Amount!.Value), Cnt: g.Count()),
                    StringComparer.Ordinal);
            var actualAgg = new Dictionary<string, (long Sum, int Cnt)>(StringComparer.Ordinal);
            foreach (var line in aggLines)
            {
                var parts = line.Split(',');
                if (parts.Length == 3
                    && long.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out var sumVal)
                    && int.TryParse(parts[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out var cntVal))
                {
                    actualAgg[parts[0]] = (sumVal, cntVal);
                }
            }
            var aggExact = actualAgg.Count == expectedAgg.Count
                && expectedAgg.All(kv => actualAgg.TryGetValue(kv.Key, out var got) && got == kv.Value);

            var leftIds = new HashSet<int>();
            var rightIds = new HashSet<int>();
            foreach (var line in diamondLines)
            {
                var parts = line.Split(',');
                if (parts.Length == 3 && int.TryParse(parts[0], NumberStyles.Integer, CultureInfo.InvariantCulture, out var oid))
                {
                    if (parts[2] == "L") leftIds.Add(oid);
                    else if (parts[2] == "R") rightIds.Add(oid);
                }
            }
            var diamondExact = diamondLines.Length == 320 && leftIds.Count == 160 && rightIds.Count == 160;

            check(sortedLines.Length == 160 && sortExact && aggLines.Length == 4 && aggExact && diamondExact,
                $"Offline spill/aggregate/diamond content exact (sortExact={sortExact}, aggExact={aggExact}, diamondL={leftIds.Count}, diamondR={rightIds.Count})");
        }
        finally
        {
            DeleteDirectoryWithRetry(tempDir);
        }
    }

    private static async Task CheckOfflineHybridSplitSelfParityAsync(Action<bool, string> check)
    {
        // Build a mixed Format-8 .dtsx package with a local init task, a local ForLoop (1..3) containing
        // a local Expression Task + a proxied Windows-only leaf task, and a final local Expression Task.
        var pkg = NewPackage("OfflineHybridSplitParity", maxErrors: 1);
        pkg.Variables.Add(MakeVar("Iter", 3, "0"));
        pkg.Variables.Add(MakeVar("RunningTotal", 3, "0"));
        pkg.Variables.Add(MakeVar("IterLog", 8, ""));
        pkg.Variables.Add(MakeVar("ApiPassword", 8, "TOP-SECRET-LOCAL-ONLY"));
        pkg.Variables.Add(MakeVar("FinalAnswer", 3, "0"));
        pkg.PackageParameters.Add(new DtsxPackageParameter
        {
            DtsId = NewGuid(),
            ObjectName = "BatchPrefix",
            DataType = 8,
            Value = "BATCH",
            Sensitive = false,
        });
        pkg.PackageParameters.Add(new DtsxPackageParameter
        {
            DtsId = NewGuid(),
            ObjectName = "ServiceSecretToken",
            DataType = 8,
            Value = "SHOULD-NEVER-LEAVE",
            Sensitive = true,
        });

        var initTask = MakeExprTask(@"Package\InitLocal", "InitLocal", "@[User::RunningTotal] = 10");
        var loopBodyLocal = MakeExprTask(@"Package\ForLoop_Hybrid\LocalStep", "LocalStep",
            "@[User::RunningTotal] = @[User::RunningTotal] + 1");
        var remoteLeaf = MakeExprTask(@"Package\ForLoop_Hybrid\RemoteLeaf", "RemoteLeaf",
            "@[User::RunningTotal] = @[User::RunningTotal] + 10");
        var loop = new DtsxExecutable
        {
            RefId = @"Package\ForLoop_Hybrid",
            ObjectName = "ForLoop_Hybrid",
            DtsId = NewGuid(),
            CreationName = "STOCK:FORLOOP",
            ExecutableType = "STOCK:FORLOOP",
            UnknownAttributes =
            {
                [SsisNamespaces.Dts + "InitExpression"] = "@[User::Iter] = 1",
                [SsisNamespaces.Dts + "EvalExpression"] = "@[User::Iter] <= 3",
                [SsisNamespaces.Dts + "AssignExpression"] = "@[User::Iter] = @[User::Iter] + 1",
            },
        };
        loop.Executables.Add(loopBodyLocal);
        loop.Executables.Add(remoteLeaf);
        loop.PrecedenceConstraints.Add(MakeConstraint(loop.RefId, "C_LoopBody", loopBodyLocal.RefId, remoteLeaf.RefId, value: 0));

        var finalizeTask = MakeExprTask(@"Package\FinalizeLocal", "FinalizeLocal",
            "@[User::FinalAnswer] = @[User::RunningTotal] * 2");

        pkg.Executables.AddRange([initTask, loop, finalizeTask]);
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C_InitToLoop", initTask.RefId, loop.RefId, value: 0));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C_LoopToFinal", loop.RefId, finalizeTask.RefId, value: 0));

        var xml = DtsxSerializer.Write(pkg);
        var executor = new SsisEngineExecutor();

        // Direct 100%-local run for parity baseline
        var directRes = await executor.ExecutePackageXmlAsync(xml).ConfigureAwait(false);
        check(directRes.Succeeded, $"Offline Hybrid direct baseline succeeded ({directRes.Message})");

        // Hybrid Split run: parent ForLoop & local tasks run on Local .NET; ONLY RemoteLeaf is proxied remotely!
        var proxyCalls = new List<HybridRemoteTaskRequest>();
        var proxy = new OfflineMockHybridProxy(
            remoteHostLabel: "WIN-ETL-01",
            targetLeafId: remoteLeaf.DtsId,
            handler: (req, _) =>
            {
                proxyCalls.Add(req);
                var cur = req.VariableOverrides.TryGetValue("User::RunningTotal", out var v)
                    ? Convert.ToInt32(v.Value, CultureInfo.InvariantCulture)
                    : 0;
                var prevLog = req.VariableOverrides.TryGetValue("User::IterLog", out var l)
                    ? Convert.ToString(l.Value, CultureInfo.InvariantCulture) ?? ""
                    : "";
                var prefix = req.ParameterOverrides.TryGetValue("$Package::BatchPrefix", out var p)
                    ? Convert.ToString(p.Value, CultureInfo.InvariantCulture) ?? ""
                    : "";
                return Task.FromResult(new HybridRemoteTaskResult(
                    Succeeded: true,
                    Cancelled: false,
                    HostOrigin: "Remote: WIN-ETL-01",
                    DurationMs: 12,
                    RowsProcessed: 150,
                    VariableMutations: new Dictionary<string, HybridVariableValue>(StringComparer.OrdinalIgnoreCase)
                    {
                        ["User::RunningTotal"] = new("Int32", cur + 10),
                        ["User::IterLog"] = new("String", $"{prevLog}{prefix}{req.IterationIndex}:"),
                        // Deliberate leak/override attempt on sensitive variable: MUST be stripped by HybridTaskProxyExecutor!
                        ["User::ApiPassword"] = new("String", "OVERWRITTEN-BY-ROGUE-HOST"),
                    },
                    Logs: [new HybridRemoteLogEntry("info", req.ExecutableName, $"Remote leaf executed iter {req.IterationIndex}")]));
            });

        var hybridRes = await executor.ExecutePackageXmlAsync(xml, new SsisExecutionOptions
        {
            HybridRemoteProxy = proxy,
        }).ConfigureAwait(false);

        check(hybridRes.Succeeded, $"Offline Hybrid Split execution succeeded ({hybridRes.Message})");
        check(proxyCalls.Count == 3 && proxyCalls.All(c => string.Equals(c.ExecutableId, remoteLeaf.DtsId, StringComparison.OrdinalIgnoreCase)),
            $"Offline Hybrid Split dispatched ONLY leaf task 3x (never parent ForLoop; calls={proxyCalls.Count})");
        check(proxyCalls.All(c => !c.VariableOverrides.ContainsKey("User::ApiPassword")
                && !c.VariableOverrides.Keys.Any(k => k.StartsWith("System::", StringComparison.OrdinalIgnoreCase))
                && !c.ParameterOverrides.ContainsKey("$Package::ServiceSecretToken")
                && c.ParameterOverrides.ContainsKey("$Package::BatchPrefix")),
            "Offline Hybrid Split excluded sensitive variables/parameters and System::* while forwarding non-sensitive params");

        directRes.FinalVariables.TryGetValue("User::FinalAnswer", out var directFinal);
        hybridRes.FinalVariables.TryGetValue("User::FinalAnswer", out var hybridFinal);
        hybridRes.FinalVariables.TryGetValue("User::IterLog", out var iterLog);
        hybridRes.FinalVariables.TryGetValue("User::ApiPassword", out var pwAfter);
        check(Convert.ToInt32(directFinal, CultureInfo.InvariantCulture) == 86
            && Convert.ToInt32(hybridFinal, CultureInfo.InvariantCulture) == 86
            && string.Equals(Convert.ToString(iterLog, CultureInfo.InvariantCulture), "BATCH1:BATCH2:BATCH3:", StringComparison.Ordinal)
            && string.Equals(Convert.ToString(pwAfter, CultureInfo.InvariantCulture), "TOP-SECRET-LOCAL-ONLY", StringComparison.Ordinal),
            $"Offline Hybrid Split variable parity exact (direct={directFinal}, hybrid={hybridFinal}, iterLog={iterLog}, secretIntact={Equals(pwAfter, "TOP-SECRET-LOCAL-ONLY")})");

        int Logged(string verb, DtsxExecutable task) => hybridRes.Events.Count(e => e.Message.StartsWith($"{verb} '{task.ObjectName}'", StringComparison.Ordinal));
        check(Logged("Started", remoteLeaf) == 0 && Logged("Finished", remoteLeaf) == 0,
            "Offline Hybrid Split leaves the start and finish lines of the remote leaf to the Windows host's own log");
        check(Logged("Started", loop) == 1 && Logged("Finished", loop) == 1 && Logged("Started", loopBodyLocal) == 3 && Logged("Finished", loopBodyLocal) == 3,
            "Offline Hybrid Split logs the start and finish of the ForLoop and of each run of the local task in it");

        var loopSpan = hybridRes.Perf.Spans.FirstOrDefault(s =>
            string.Equals(s.ExecutableId, loop.DtsId, StringComparison.OrdinalIgnoreCase)
            || string.Equals(s.NodeId, loop.RefId, StringComparison.OrdinalIgnoreCase));
        var leafSpans = hybridRes.Perf.Spans.Where(s =>
            string.Equals(s.ExecutableId, remoteLeaf.DtsId, StringComparison.OrdinalIgnoreCase)
            || string.Equals(s.NodeId, remoteLeaf.RefId, StringComparison.OrdinalIgnoreCase)).ToList();
        check(loopSpan is not null && loopSpan.HostOrigin == HybridTaskProxyExecutor.LocalHostOrigin
            && leafSpans.Count == 3 && leafSpans.All(s => s.HostOrigin == "Remote: WIN-ETL-01"),
            $"Offline Hybrid Split telemetry tagged parent ForLoop as Local .NET and all 3 leaf spans as Remote: WIN-ETL-01 (loop={loopSpan?.HostOrigin}, leafCount={leafSpans.Count})");

        // Fail-closed guardrail: HybridTaskProxyExecutor refuses parent container dispatch directly.
        var runtimeState = new SsisExecutionRuntimeState(
            pkg,
            new SsisExecutionOptions { HybridRemoteProxy = proxy },
            new SsisExecutionTelemetryCollector(),
            new SsisEngineConnectionManager([], []),
            Guid.NewGuid().ToString("B"));
        var containerRefused = false;
        try
        {
            await HybridTaskProxyExecutor.ExecuteLeafAsync(
                loop,
                loop.DtsId,
                parentNodeId: null,
                iterationIndex: 1,
                runtimeState.RootScope,
                runtimeState,
                proxy,
                CancellationToken.None).ConfigureAwait(false);
        }
        catch (SsisEngineException ex) when (ex.Message.Contains("container", StringComparison.OrdinalIgnoreCase))
        {
            containerRefused = true;
        }
        check(containerRefused,
            "HybridTaskProxyExecutor refuses parent container dispatch fail-closed");

        // Cancellation propagation through HybridTaskProxyExecutor.
        using var cancelCts = new CancellationTokenSource();
        var cancelProxy = new OfflineMockHybridProxy(
            remoteHostLabel: "WIN-ETL-01",
            targetLeafId: remoteLeaf.DtsId,
            handler: async (_, ct) =>
            {
                cancelCts.Cancel();
                await Task.Delay(5000, ct).ConfigureAwait(false);
                return new HybridRemoteTaskResult(true, false, "Remote: WIN-ETL-01");
            });
        var cancelledRes = await executor.ExecutePackageXmlAsync(xml, new SsisExecutionOptions
        {
            HybridRemoteProxy = cancelProxy,
        }, cancelCts.Token).ConfigureAwait(false);
        check(!cancelledRes.Succeeded && cancelledRes.Status == SsisExecutionStatus.Cancelled,
            $"Offline Hybrid Split honors CancellationToken during active remote leaf execution (status={cancelledRes.Status})");

        // H1/M2/M3/C2/L2 regression checks:
        //  (1) M3: 34-digit SqlDecimal round-trip + malformed Guid skipped cleanly without crashing merge!
        var bigDec = SqlDecimal.Parse("12345678901234567890123456.12345678");
        var serOk = HybridTaskProxyExecutor.TrySerializeScalar(SsisDataType.Numeric(38, 8), bigDec, out var serDec);
        check(serOk && serDec.DataType == "Decimal" && serDec.Value?.ToString() == "12345678901234567890123456.12345678",
            $"M3: TrySerializeScalar preserves 34-digit SqlDecimal without overflow (got {serDec?.Value})");

        var m3Scope = new SsisVariableScope("M3");
        m3Scope.Define(new SsisRuntimeVariable { Namespace = "User", Name = "BigNum", DataType = SsisDataType.Numeric(38, 8), Value = SqlDecimal.Parse("1.00000000") });
        m3Scope.Define(new SsisRuntimeVariable { Namespace = "User", Name = "PrimaryKey", DataType = SsisDataType.I4, Value = 10 });
        m3Scope.Define(new SsisRuntimeVariable { Namespace = "User", Name = "ParallelSibling", DataType = SsisDataType.I4, Value = 99 });
        m3Scope.Define(new SsisRuntimeVariable { Namespace = "User", Name = "BadGuidVar", DataType = SsisDataType.Guid, Value = Guid.Empty });
        m3Scope.Define(new SsisRuntimeVariable { Namespace = "User", Name = "InlineSecretVar", DataType = SsisDataType.Wstr(200), Value = "ok" });
        var m3State = new SsisExecutionRuntimeState(
            pkg,
            new SsisExecutionOptions
            {
                VariableOverrides = new Dictionary<string, object?>
                {
                    ["@[System::MachineName]"] = "SPOOFED-HOST",
                    ["MachineName"] = "SPOOFED-BARE",
                },
            },
            new SsisExecutionTelemetryCollector(),
            new SsisEngineConnectionManager([], []),
            Guid.NewGuid().ToString("B"));
        var machineAfterOverride = m3State.GetVariableValue(m3State.RootScope, "System::MachineName")?.ToString();
        check(!string.Equals(machineAfterOverride, "SPOOFED-HOST", StringComparison.Ordinal)
            && !string.Equals(machineAfterOverride, "SPOOFED-BARE", StringComparison.Ordinal),
            "C2: SsisExecutionRuntimeState.ApplyVariableOverrides refuses @[System::MachineName] and bare MachineName overwrite");

        var dispatchedSnap = new Dictionary<string, HybridVariableValue>(StringComparer.OrdinalIgnoreCase)
        {
            ["User::ParallelSibling"] = new("Int32", 0L),
            ["User::PrimaryKey"] = new("Int32", 10L),
        };
        var incomingMuts = new Dictionary<string, HybridVariableValue>(StringComparer.OrdinalIgnoreCase)
        {
            ["User::BigNum"] = new("Decimal", "12345678901234567890123456.12345678"),
            ["User::PrimaryKey"] = new("Int32", 25L),
            // H1: unchanged relative to dispatchedSnap -> MUST NOT overwrite ParallelSibling (already updated locally to 99)!
            ["User::ParallelSibling"] = new("Int32", 0L),
            // M3: malformed Guid -> must be skipped safely without throwing!
            ["User::BadGuidVar"] = new("Guid", "not-a-valid-guid"),
            // M2: inline Bearer token -> must be stripped!
            ["User::InlineSecretVar"] = new("String", "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"),
        };
        var m3Applied = HybridTaskProxyExecutor.MergeVariableMutations(m3Scope, m3State, incomingMuts, dispatchedSnap);
        check(m3Applied == 2
            && string.Equals(m3State.GetVariableValue(m3Scope, "User::BigNum")?.ToString(), "12345678901234567890123456.12345678", StringComparison.Ordinal)
            && Convert.ToInt32(m3State.GetVariableValue(m3Scope, "User::PrimaryKey"), CultureInfo.InvariantCulture) == 25
            && Convert.ToInt32(m3State.GetVariableValue(m3Scope, "User::ParallelSibling"), CultureInfo.InvariantCulture) == 99
            && Equals(m3State.GetVariableValue(m3Scope, "User::BadGuidVar"), Guid.Empty)
            && Equals(m3State.GetVariableValue(m3Scope, "User::InlineSecretVar"), "ok"),
            $"H1+M2+M3: 34-digit SqlDecimal & PrimaryKey merged, unchanged ParallelSibling preserved (99), malformed Guid & Bearer secret skipped (applied={m3Applied})");

        //  (2) L2: Exception log inside SsisEngineExecutor carries HostOrigin in hybrid mode!
        var failProxy = new OfflineMockHybridProxy("WIN-ETL-01", remoteLeaf.DtsId, (_, _) => throw new InvalidOperationException("Simulated remote transport failure"));
        var failRes = await executor.ExecutePackageXmlAsync(xml, new SsisExecutionOptions { HybridRemoteProxy = failProxy }).ConfigureAwait(false);
        check(!failRes.Succeeded && failRes.Events.Any(e => e.Level == "error" && e.Message.Contains("Simulated remote transport failure", StringComparison.Ordinal) && e.HostOrigin == "Remote: WIN-ETL-01"),
            "L2: SsisEngineExecutor exception catch log preserves HostOrigin on remote leaf failure");
    }

    // -------------------------------------------------------------------------
    // Live Differential Parity Core (Varia.Ssis.Engine vs. Real Windows DTExec)
    // -------------------------------------------------------------------------

    private static async Task RunLiveCoreAsync(
        Action<bool, string> check,
        string server,
        string? user,
        string? password)
    {
        SsisCodePages.EnsureRegistered();

        var runId = DateTime.UtcNow.ToString("yyyyMMddHHmmss", CultureInfo.InvariantCulture) + "_" + Guid.NewGuid().ToString("N")[..8];
        var tempDb = "VariaScratch_" + runId;
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-ssis-parity-" + runId);
        Directory.CreateDirectory(tempRoot);

        var masterConnStr = BuildSqlClientConnString(server, "master", user, password);
        var dbCreated = false;
        var mainSucceeded = false;
        var summaries = new List<ParityCaseSummary>();

        try
        {
            // 1. Probe SQL Server version & auto-detect DTExec 15.0 / 16.0 / 17.0
            int sqlMajor;
            string sqlVersionLine;
            string sqlProductVersion;
            await using (var masterConn = new SqlConnection(masterConnStr))
            {
                await masterConn.OpenAsync().ConfigureAwait(false);
                await using (var probeCmd = masterConn.CreateCommand())
                {
                    probeCmd.CommandText = "SELECT CAST(SERVERPROPERTY('ProductMajorVersion') AS int), CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)), LEFT(@@VERSION, CHARINDEX(CHAR(10), @@VERSION + CHAR(10)) - 1);";
                    await using var rdr = await probeCmd.ExecuteReaderAsync().ConfigureAwait(false);
                    await rdr.ReadAsync().ConfigureAwait(false);
                    sqlMajor = rdr.GetInt32(0);
                    sqlProductVersion = rdr.GetString(1);
                    sqlVersionLine = rdr.GetString(2).Trim();
                }

                check(sqlMajor >= 15, $"Live SQL Server version supported ({sqlVersionLine}, Major={sqlMajor})");

                await using var createDbCmd = masterConn.CreateCommand();
                createDbCmd.CommandText = $"CREATE DATABASE [{tempDb}] COLLATE SQL_Latin1_General_CP1_CI_AS;";
                await createDbCmd.ExecuteNonQueryAsync().ConfigureAwait(false);
                dbCreated = true;
            }

            var dtExec = DetectDtExec(sqlMajor);
            check(dtExec is not null && File.Exists(dtExec.Path),
                $"Auto-detected Windows DTExec.exe for SQL Server {sqlMajor}: {dtExec?.Path ?? "<not found>"} (version={dtExec?.Version ?? "none"}, band={dtExec?.Band ?? "none"}, arch={dtExec?.Architecture ?? "none"})");

            Console.WriteLine();
            Console.WriteLine($"[SSIS Parity] SQL Server : {sqlVersionLine} (Major {sqlMajor}, ProductVersion {sqlProductVersion})");
            Console.WriteLine($"[SSIS Parity] DTExec     : {dtExec!.Path} (Version {dtExec.Version}, Band {dtExec.Band}, {dtExec.Architecture})");
            Console.WriteLine($"[SSIS Parity] Temp DB    : {tempDb}");
            Console.WriteLine();

            var dbSqlClientConnStr = BuildSqlClientConnString(server, tempDb, user, password);
            var oleDbConnStr = BuildOleDbConnString(server, tempDb, user, password);

            // Seed schema objects for all 5 differential parity categories.
            await SeedParityDatabaseAsync(dbSqlClientConnStr).ConfigureAwait(false);

            // Collect all 5 parity categories before failing so any delta across all categories is visible in one run.
            var deferredFailures = new List<string>();
            void SoftCheck(bool cond, string msg)
            {
                if (cond) check(true, msg);
                else
                {
                    deferredFailures.Add(msg);
                    Console.Error.WriteLine("  [PARITY-FAIL] " + msg);
                }
            }

            // Category 1: Control Flow Parity
            summaries.Add(await RunControlFlowParityCaseAsync(
                SoftCheck, dtExec, tempRoot, dbSqlClientConnStr, oleDbConnStr, password).ConfigureAwait(false));

            await SsisEngineDataFlowChecks.CheckNumericBulkCopyAsync(SoftCheck, dbSqlClientConnStr).ConfigureAwait(false);

            // Category 2: Data Flow Core & Numeric/Encoding Fidelity
            summaries.Add(await RunDataFlowCoreParityCaseAsync(
                SoftCheck, dtExec, tempRoot, dbSqlClientConnStr, oleDbConnStr, password).ConfigureAwait(false));

            // Category 3: Sort (+ Forced Encrypted Spill) + Aggregate + Merge Join + Multicast + Union All
            summaries.Add(await RunSortAggMergeJoinDiamondParityCaseAsync(
                SoftCheck, dtExec, tempRoot, dbSqlClientConnStr, oleDbConnStr, password).ConfigureAwait(false));

            // Category 4: Lookup (FullCache ordinal vs NoCache SQL collation) + Error Redirect (RD_RedirectRow)
            summaries.Add(await RunLookupAndErrorRedirectParityCaseAsync(
                SoftCheck, dtExec, tempRoot, dbSqlClientConnStr, oleDbConnStr, password).ConfigureAwait(false));

            // Category 5: Flat File Source & Destination (Codepage 1252 Exact Bytes)
            summaries.Add(await RunFlatFileCp1252ParityCaseAsync(
                SoftCheck, dtExec, tempRoot, password).ConfigureAwait(false));

            // Category 6: PR 8F-1 Task-Level Hybrid Split Differential Parity (Local .NET + Remote Windows DTExec Leaf vs 100% Windows DTExec)
            summaries.Add(await RunHybridSplitParityCaseAsync(
                SoftCheck, dtExec, tempRoot, dbSqlClientConnStr, oleDbConnStr, password).ConfigureAwait(false));

            // Print Parity Matrix Summary
            Console.WriteLine();
            Console.WriteLine($"SSIS Engine Differential Parity Matrix (SQL Server {sqlMajor} / {sqlProductVersion} vs DTExec {dtExec.Version} [{dtExec.Band}]):");
            Console.WriteLine("| Case | Category | DTExec | Varia.Ssis.Engine | Parity | Details |");
            Console.WriteLine("|---|---|---|---|---|---|");
            var passedCases = 0;
            foreach (var s in summaries)
            {
                if (s.DtExecOk && s.EngineOk && s.ParityMatched) passedCases++;
                Console.WriteLine($"| {s.CaseId} | {s.Name} | {(s.DtExecOk ? "PASS" : "FAIL")} | {(s.EngineOk ? "PASS" : "FAIL")} | {(s.ParityMatched ? "EXACT" : "DELTA")} | {s.Detail} |");
            }
            Console.WriteLine($"Parity summary: {passedCases}/{summaries.Count} differential parity categories PASSED with exact equivalence.");
            foreach (var fail in deferredFailures)
            {
                check(false, fail);
            }
            check(passedCases == summaries.Count,
                $"All {summaries.Count}/{summaries.Count} live differential parity categories matched DTExec exactly (got {passedCases}/{summaries.Count})");
            mainSucceeded = true;
        }
        finally
        {
            int? remainingDbs = null;
            string? dropError = null;
            if (dbCreated)
            {
                try
                {
                    await using var masterConn = new SqlConnection(masterConnStr);
                    await masterConn.OpenAsync().ConfigureAwait(false);
                    await using var dropCmd = masterConn.CreateCommand();
                    dropCmd.CommandText =
                        $"IF DB_ID(N'{tempDb}') IS NOT NULL BEGIN ALTER DATABASE [{tempDb}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{tempDb}]; END;";
                    await dropCmd.ExecuteNonQueryAsync().ConfigureAwait(false);

                    await using var verifyCmd = masterConn.CreateCommand();
                    verifyCmd.CommandText = $"SELECT COUNT(*) FROM sys.databases WHERE name = N'{tempDb}';";
                    remainingDbs = Convert.ToInt32(await verifyCmd.ExecuteScalarAsync().ConfigureAwait(false), CultureInfo.InvariantCulture);
                }
                catch (Exception ex)
                {
                    dropError = ScrubSecrets(ex.Message, password);
                    Console.Error.WriteLine($"Warning: failed to drop temp parity database '{tempDb}': {dropError}");
                }
            }

            DeleteDirectoryWithRetry(tempRoot);
            var tempDirRemoved = !Directory.Exists(tempRoot);
            if (!tempDirRemoved)
            {
                Console.Error.WriteLine($"Warning: failed to remove temp parity workspace '{tempRoot}'.");
            }

            if (mainSucceeded)
            {
                if (dbCreated)
                {
                    check(dropError is null && remainingDbs == 0,
                        $"Temp parity database '{tempDb}' dropped cleanly with zero leftovers (remaining={remainingDbs?.ToString(CultureInfo.InvariantCulture) ?? "unknown"}, error={dropError ?? "none"})");
                }
                check(tempDirRemoved, $"Temp parity workspace '{tempRoot}' deleted cleanly");
            }
        }
    }

    // -------------------------------------------------------------------------
    // Database Seeding & Snapshot Helpers
    // -------------------------------------------------------------------------

    private static async Task SeedParityDatabaseAsync(string connStr)
    {
        await using var conn = new SqlConnection(connStr);
        await conn.OpenAsync().ConfigureAwait(false);

        var ddl = """
            -- Case 1: Control Flow tables & stored procedure
            CREATE TABLE dbo.Src_AdoItems (
                Id int NOT NULL,
                [Name?] nvarchar(40) NOT NULL
            );
            INSERT INTO dbo.Src_AdoItems (Id, [Name?]) VALUES
                (10, N'North'),
                (20, N'South'),
                (30, N'West');

            CREATE TABLE dbo.Parity_CF_Results (
                Trace nvarchar(400) NULL,
                LoopSum int NOT NULL,
                ItemConcat nvarchar(200) NULL,
                AdoConcat nvarchar(200) NULL,
                SingleRowVal nvarchar(100) NULL,
                SqlOutput int NOT NULL,
                SqlReturn int NOT NULL,
                ErrorHandled int NOT NULL,
                PkgErrorHandled int NOT NULL
            );

            -- Case 2: Data Flow Core & Numeric/Encoding Fidelity
            CREATE TABLE dbo.Src_Core (
                Id int NOT NULL,
                RawAmount numeric(38, 10) NULL,
                Label varchar(50) NULL,
                EventTs datetime2(7) NOT NULL,
                Category nvarchar(20) NULL
            );
            INSERT INTO dbo.Src_Core (Id, RawAmount, Label, EventTs, Category) VALUES
                (1, 12345678901234567890123456.1234567890, 'café', '2026-06-15 10:20:30.1234567', N'HIGH'),
                (2, -9876543210987654321098765.0000000005, '€100—dash', '2026-06-15 11:22:33.6543210', N'HIGH'),
                (3, NULL, 'a,,b', '2026-06-15 12:00:00.0000000', N'LOW'),
                (4, 0.0000000000, NULL, '2026-06-15 23:59:59.9876543', NULL),
                (5, 42.5000000000, 'MixedCase', '2026-06-15 08:05:09.0005000', N'LOW');

            CREATE TABLE dbo.Dst_Core_High (
                Id int NOT NULL,
                CalcAmount numeric(38, 10) NULL,
                Cp1252Slice varchar(6) NULL,
                TsMcs int NOT NULL,
                SecondTok nvarchar(50) NULL,
                IdStr nvarchar(20) NULL,
                LabelCopy varchar(50) NULL CONSTRAINT DF_High_LabelCopy DEFAULT ('DEFAULT_SHOULD_NOT_APPEAR'),
                LabelUpper varchar(50) NULL,
                AuditPkgName nvarchar(64) NULL,
                AuditTaskName nvarchar(64) NULL
            );

            CREATE TABLE dbo.Dst_Core_Other (
                Id int NOT NULL,
                CalcAmount numeric(38, 10) NULL,
                Cp1252Slice varchar(6) NULL,
                TsMcs int NOT NULL,
                SecondTok nvarchar(50) NULL,
                IdStr nvarchar(20) NULL,
                LabelCopy varchar(50) NULL CONSTRAINT DF_Other_LabelCopy DEFAULT ('DEFAULT_SHOULD_NOT_APPEAR'),
                LabelUpper varchar(50) NULL,
                AuditPkgName nvarchar(64) NULL,
                AuditTaskName nvarchar(64) NULL
            );

            CREATE TABLE dbo.Dst_Core_Counts (
                HighCount int NOT NULL,
                OtherCount int NOT NULL
            );

            -- Case 3: Sort (+ Spill) + Aggregate + Merge Join + Multicast + Union All
            CREATE TABLE dbo.Src_Orders (
                OrderId int NOT NULL,
                Dept nvarchar(20) NULL,
                Amount numeric(18, 2) NULL,
                Tag nvarchar(20) NULL
            );

            CREATE TABLE dbo.Dst_Sorted (
                SeqId int IDENTITY(1,1) NOT NULL,
                OrderId int NOT NULL,
                Dept nvarchar(20) NULL,
                Amount numeric(18, 2) NULL,
                Tag nvarchar(20) NULL
            );

            CREATE TABLE dbo.Dst_Agg (
                Dept nvarchar(20) NULL,
                SumAmt numeric(38, 2) NULL,
                CntTag bigint NULL,
                CntAll bigint NULL,
                CntDistTag bigint NULL,
                MinAmt numeric(18, 2) NULL,
                MaxAmt numeric(18, 2) NULL
            );

            CREATE TABLE dbo.Dst_DiamondUnion (
                OrderId int NOT NULL,
                Dept nvarchar(20) NULL,
                BranchTag nvarchar(10) NOT NULL
            );

            CREATE TABLE dbo.Src_Left (
                JoinKey int NOT NULL,
                LeftLabel nvarchar(30) NOT NULL
            );
            INSERT INTO dbo.Src_Left (JoinKey, LeftLabel) VALUES
                (30, N'L30_A'),
                (10, N'L10_A'),
                (20, N'L20_A'),
                (20, N'L20_B'),
                (40, N'L40_Unmatched');

            CREATE TABLE dbo.Src_Right (
                JoinKey int NOT NULL,
                RightLabel nvarchar(30) NOT NULL
            );
            INSERT INTO dbo.Src_Right (JoinKey, RightLabel) VALUES
                (20, N'R20_X'),
                (20, N'R20_Y'),
                (10, N'R10_X'),
                (50, N'R50_Unmatched');

            CREATE TABLE dbo.Dst_MergeInner (
                JoinKey int NOT NULL,
                LeftLabel nvarchar(30) NOT NULL,
                RightLabel nvarchar(30) NOT NULL
            );

            CREATE TABLE dbo.Dst_MergeLeft (
                JoinKey int NOT NULL,
                LeftLabel nvarchar(30) NOT NULL,
                RightLabel nvarchar(30) NULL
            );

            -- Case 4: Lookup (FullCache vs NoCache) + Error Redirect
            CREATE TABLE dbo.Ref_Codes (
                Code nvarchar(20) NOT NULL,
                Score int NOT NULL
            );
            INSERT INTO dbo.Ref_Codes (Code, Score) VALUES
                (N'ABC', 100),
                (N'XYZ', 200);

            CREATE TABLE dbo.Src_Lookup (
                RowId int NOT NULL,
                Code nvarchar(20) NULL
            );
            INSERT INTO dbo.Src_Lookup (RowId, Code) VALUES
                (1, N'ABC'),
                (2, N'abc'),
                (3, N'MISSING'),
                (4, NULL),
                (5, N'XYZ');

            CREATE TABLE dbo.Dst_LkpFull_Match (
                RowId int NOT NULL,
                Code nvarchar(20) NULL,
                Score int NULL
            );
            CREATE TABLE dbo.Dst_LkpFull_NoMatch (
                RowId int NOT NULL,
                Code nvarchar(20) NULL
            );

            CREATE TABLE dbo.Dst_LkpNoCache_Match (
                RowId int NOT NULL,
                Code nvarchar(20) NULL,
                Score int NULL
            );
            CREATE TABLE dbo.Dst_LkpNoCache_Err (
                RowId int NOT NULL,
                Code nvarchar(20) NULL,
                ErrorCode int NOT NULL,
                ErrorColumn int NOT NULL
            );

            CREATE TABLE dbo.Src_BadConv (
                Id int NOT NULL,
                RawNum nvarchar(40) NULL
            );
            INSERT INTO dbo.Src_BadConv (Id, RawNum) VALUES
                (1, N'123'),
                (2, N'NOT_AN_INT'),
                (3, N'456'),
                (4, N'99999999999999999'),
                (5, NULL);

            CREATE TABLE dbo.Dst_Conv_Good (
                Id int NOT NULL,
                ParsedNum int NULL
            );
            CREATE TABLE dbo.Dst_Conv_Err (
                Id int NOT NULL,
                RawNum nvarchar(40) NULL,
                ErrorCode int NOT NULL,
                ErrorColumn int NOT NULL
            );

            -- Case 6: PR 8F-1 Task-Level Hybrid Split Differential Parity
            CREATE TABLE dbo.Parity_Hybrid_Log (
                Iter int NOT NULL,
                InputTotal int NOT NULL,
                OutputTotal int NOT NULL,
                LeafTag nvarchar(60) NOT NULL
            );
            CREATE TABLE dbo.Parity_Hybrid_Summary (
                FinalTotal int NOT NULL,
                LastTag nvarchar(60) NOT NULL,
                LocalSecretLen int NOT NULL
            );
            CREATE TABLE dbo.Parity_Hybrid_VarScratch (
                RunningTotal int NOT NULL,
                LastTag nvarchar(60) NOT NULL
            );
            """;

        await ExecNonQueryAsync(conn, ddl).ConfigureAwait(false);

        // Stored procedure for Case 1 Execute SQL Task Input/Output/ReturnValue write-back
        await ExecNonQueryAsync(conn, """
            CREATE PROCEDURE dbo.usp_ParityCalc
                @InVal int,
                @OutVal int OUTPUT
            AS
            BEGIN
                SET NOCOUNT ON;
                SET @OutVal = (@InVal * 3) + 7;
                RETURN 42;
            END
            """).ConfigureAwait(false);

        // Stored procedure for Case 6 Hybrid Split remote leaf execution
        await ExecNonQueryAsync(conn, """
            CREATE PROCEDURE dbo.usp_HybridLeafStep
                @Iter int,
                @CurrentTotal int
            AS
            BEGIN
                SET NOCOUNT ON;
                DECLARE @NextTotal int = @CurrentTotal + 7;
                DECLARE @Tag nvarchar(60) = N'BATCH_' + CAST(@Iter AS nvarchar(16));
                INSERT INTO dbo.Parity_Hybrid_Log (Iter, InputTotal, OutputTotal, LeafTag)
                VALUES (@Iter, @CurrentTotal, @NextTotal, @Tag);
                SELECT @NextTotal AS NextTotal, @Tag AS LeafTag;
            END
            """).ConfigureAwait(false);

        // Seed 240 rows into dbo.Src_Orders (diverse groups, NULL group, all-NULL group, duplicate amounts)
        var insertOrders = new StringBuilder("INSERT INTO dbo.Src_Orders (OrderId, Dept, Amount, Tag) VALUES ");
        string?[] depts = ["ENG", "OPS", "SALES", "HR", null, "EMPTY_MEASURES"];
        for (var i = 1; i <= 240; i++)
        {
            if (i > 1) insertOrders.Append(',');
            var dept = depts[(i - 1) % depts.Length];
            var deptSql = dept is null ? "NULL" : $"N'{dept}'";
            string amtSql;
            string tagSql;
            if (dept == "EMPTY_MEASURES")
            {
                amtSql = "NULL";
                tagSql = "NULL";
            }
            else
            {
                amtSql = (i % 9 == 0)
                    ? "NULL"
                    : (((i * 37) % 500) + ((i % 4) * 0.25m)).ToString("0.00", CultureInfo.InvariantCulture);
                tagSql = (i % 7 == 0) ? "NULL" : $"N'TAG_{i % 6}'";
            }
            insertOrders.Append($"({i},{deptSql},{amtSql},{tagSql})");
        }
        await ExecNonQueryAsync(conn, insertOrders.ToString()).ConfigureAwait(false);
    }

    private static async Task ExecNonQueryAsync(SqlConnection conn, string sql)
    {
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        cmd.CommandTimeout = 60;
        await cmd.ExecuteNonQueryAsync().ConfigureAwait(false);
    }

    private static async Task TruncateTablesAsync(string connStr, params string[] tables)
    {
        await using var conn = new SqlConnection(connStr);
        await conn.OpenAsync().ConfigureAwait(false);
        foreach (var t in tables)
        {
            await ExecNonQueryAsync(conn, $"TRUNCATE TABLE {t};").ConfigureAwait(false);
        }
    }

    private static async Task<TableSnapshot> SnapshotQueryAsync(string connStr, string tableName, string query)
    {
        await using var conn = new SqlConnection(connStr);
        await conn.OpenAsync().ConfigureAwait(false);
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = query;
        cmd.CommandTimeout = 60;
        await using var rdr = await cmd.ExecuteReaderAsync().ConfigureAwait(false);

        var cols = new string[rdr.FieldCount];
        for (var i = 0; i < cols.Length; i++) cols[i] = rdr.GetName(i);

        var rows = new List<string?[]>();
        while (await rdr.ReadAsync().ConfigureAwait(false))
        {
            var row = new string?[cols.Length];
            for (var i = 0; i < cols.Length; i++)
            {
                if (rdr.IsDBNull(i))
                {
                    row[i] = null;
                }
                else if (rdr.GetFieldType(i) == typeof(decimal))
                {
                    var sd = rdr.GetSqlDecimal(i);
                    row[i] = $"{sd} [p={sd.Precision},s={sd.Scale}]";
                }
                else if (rdr.GetFieldType(i) == typeof(byte[]))
                {
                    row[i] = "0x" + Convert.ToHexString((byte[])rdr.GetValue(i));
                }
                else if (rdr.GetValue(i) is DateTime dt)
                {
                    row[i] = dt.ToString("yyyy-MM-dd HH:mm:ss.fffffff", CultureInfo.InvariantCulture);
                }
                else
                {
                    row[i] = Convert.ToString(rdr.GetValue(i), CultureInfo.InvariantCulture);
                }
            }
            rows.Add(row);
        }

        return new TableSnapshot(tableName, cols, rows);
    }

    internal static string? CompareTables(TableSnapshot expected, TableSnapshot actual)
    {
        if (!expected.Columns.SequenceEqual(actual.Columns, StringComparer.OrdinalIgnoreCase))
        {
            return $"{expected.TableName}: column mismatch (DTExec=[{string.Join(",", expected.Columns)}] vs Engine=[{string.Join(",", actual.Columns)}])";
        }
        if (expected.Rows.Count != actual.Rows.Count)
        {
            return $"{expected.TableName}: row count mismatch (DTExec={expected.Rows.Count} vs Engine={actual.Rows.Count})";
        }

        for (var r = 0; r < expected.Rows.Count; r++)
        {
            var er = expected.Rows[r];
            var ar = actual.Rows[r];
            for (var c = 0; c < expected.Columns.Length; c++)
            {
                var ev = er[c];
                var av = ar[c];
                if (ev is null && av is null) continue;
                if (ev is null || av is null || !string.Equals(ev, av, StringComparison.Ordinal))
                {
                    var eDisp = ev is null ? "NULL" : $"'{ev}'";
                    var aDisp = av is null ? "NULL" : $"'{av}'";
                    return $"{expected.TableName}[row {r}, col '{expected.Columns[c]}']: DTExec={eDisp} vs Engine={aDisp}";
                }
            }
        }
        return null;
    }

    internal static string? CompareBytes(string label, byte[] expected, byte[] actual)
    {
        if (expected.Length != actual.Length)
        {
            return $"{label}: byte length mismatch (DTExec={expected.Length} B vs Engine={actual.Length} B)";
        }
        for (var i = 0; i < expected.Length; i++)
        {
            if (expected[i] != actual[i])
            {
                return $"{label}: first byte mismatch at offset {i} (DTExec=0x{expected[i]:X2} vs Engine=0x{actual[i]:X2})";
            }
        }
        return null;
    }

    private static async Task<(int ExitCode, string Stdout, string Stderr)> RunDtExecFileAsync(
        string dtExecPath,
        string dtsxPath,
        CancellationToken cancellationToken = default)
    {
        var psi = new ProcessStartInfo
        {
            FileName = dtExecPath,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add("/FILE");
        psi.ArgumentList.Add(dtsxPath);
        psi.ArgumentList.Add("/REPORTING");
        psi.ArgumentList.Add("E");

        using var proc = Process.Start(psi) ?? throw new InvalidOperationException($"Failed to start DTExec at '{dtExecPath}'.");
        var stdoutTask = proc.StandardOutput.ReadToEndAsync();
        var stderrTask = proc.StandardError.ReadToEndAsync();

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(120));
        try
        {
            await proc.WaitForExitAsync(timeoutCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            try { proc.Kill(entireProcessTree: true); } catch { }
            try { proc.WaitForExit(2_000); } catch { }
            throw new TimeoutException($"DTExec timed out executing '{dtsxPath}'.");
        }

        // Bounded drain so any lingering child handle cannot hang indefinitely.
        var allStreams = Task.WhenAll(stdoutTask, stderrTask);
        await Task.WhenAny(allStreams, Task.Delay(TimeSpan.FromSeconds(5))).ConfigureAwait(false);
        var stdout = stdoutTask.IsCompletedSuccessfully ? stdoutTask.Result : string.Empty;
        var stderr = stderrTask.IsCompletedSuccessfully ? stderrTask.Result : string.Empty;
        return (proc.ExitCode, stdout, stderr);
    }

    private static string BuildSqlClientConnString(string server, string database, string? user, string? password)
    {
        var sb = new SqlConnectionStringBuilder
        {
            DataSource = server,
            InitialCatalog = database,
            TrustServerCertificate = true,
            Encrypt = SqlConnectionEncryptOption.Optional,
        };
        if (string.IsNullOrWhiteSpace(user))
        {
            sb.IntegratedSecurity = true;
        }
        else
        {
            sb.IntegratedSecurity = false;
            sb.UserID = user;
            sb.Password = password ?? string.Empty;
        }
        return sb.ConnectionString;
    }

    private static string BuildOleDbConnString(string server, string database, string? user, string? password)
    {
        // Use MSOLEDBSQL.1 (standard SQL Server OLE DB Driver 18, installed with SQL 2022/2025 SSIS)
        // with Use Encryption for Data=False so both DTExec and Varia.Ssis.Engine's translator
        // connect reliably against local dev & CI Docker servers with self-signed certs.
        var sb = new DbConnectionStringBuilder
        {
            ["Data Source"] = server,
            ["Initial Catalog"] = database,
            ["Provider"] = "MSOLEDBSQL.1",
            ["Auto Translate"] = "False",
            ["Use Encryption for Data"] = "False",
        };
        if (string.IsNullOrWhiteSpace(user))
        {
            sb["Integrated Security"] = "SSPI";
        }
        else
        {
            sb["User ID"] = user;
            sb["Password"] = password ?? string.Empty;
        }
        return sb.ConnectionString;
    }

    // -------------------------------------------------------------------------
    // Case 1: Control Flow Differential Parity
    // -------------------------------------------------------------------------

    private static async Task<ParityCaseSummary> RunControlFlowParityCaseAsync(
        Action<bool, string> check,
        DtExecInstallation dtExec,
        string tempRoot,
        string dbConnStr,
        string oleDbConnStr,
        string? password)
    {
        var pkg = BuildControlFlowParityPackage(oleDbConnStr);
        var xml = DtsxSerializer.Write(pkg);
        var dtsxPath = Path.Combine(tempRoot, "01_ControlFlowParity.dtsx");
        try
        {
            await File.WriteAllTextAsync(dtsxPath, xml, new UTF8Encoding(false)).ConfigureAwait(false);

            await TruncateTablesAsync(dbConnStr, "dbo.Parity_CF_Results").ConfigureAwait(false);
            var (dtExit, dtOut, dtErr) = await RunDtExecFileAsync(dtExec.Path, dtsxPath).ConfigureAwait(false);
            var dtOk = dtExit == 0;
            var dtSnap = await SnapshotQueryAsync(dbConnStr, "dbo.Parity_CF_Results",
                "SELECT Trace, LoopSum, ItemConcat, AdoConcat, SingleRowVal, SqlOutput, SqlReturn, ErrorHandled, PkgErrorHandled FROM dbo.Parity_CF_Results;").ConfigureAwait(false);

            await TruncateTablesAsync(dbConnStr, "dbo.Parity_CF_Results").ConfigureAwait(false);
            var executor = new SsisEngineExecutor();
            var engRes = await executor.ExecutePackageXmlAsync(xml).ConfigureAwait(false);
            var engOk = engRes.Succeeded;
            var engSnap = await SnapshotQueryAsync(dbConnStr, "dbo.Parity_CF_Results",
                "SELECT Trace, LoopSum, ItemConcat, AdoConcat, SingleRowVal, SqlOutput, SqlReturn, ErrorHandled, PkgErrorHandled FROM dbo.Parity_CF_Results;").ConfigureAwait(false);

            var diff = CompareTables(dtSnap, engSnap);
            var sentinelsOk = engSnap.Rows.Count == 1
                && engSnap.Rows[0][1] == "15"
                && engSnap.Rows[0][5] == "40"
                && engSnap.Rows[0][6] == "42"
                && engSnap.Rows[0][7] == "1"
                && engSnap.Rows[0][8] == "1";
            var matched = dtOk && engOk && diff is null && sentinelsOk;
            check(dtOk, $"[Case 1 CF] DTExec succeeded (exit={dtExit}; out={TrimDiag(dtOut, password)}; err={TrimDiag(dtErr, password)})");
            check(engOk, $"[Case 1 CF] Varia.Ssis.Engine succeeded ({ScrubSecrets(engRes.Message, password)})");
            check(matched, $"[Case 1 CF] Control Flow differential parity exact match & sentinels verified (diff={diff ?? "none"}, sentinelsOk={sentinelsOk}, rows={dtSnap.Rows.Count})");

            var detail = matched
                ? $"LoopSum={engSnap.Rows[0][1]}, SqlOut={engSnap.Rows[0][5]}, Ret={engSnap.Rows[0][6]}, OnErr={engSnap.Rows[0][7]}/{engSnap.Rows[0][8]}"
                : $"dtOk={dtOk}, engOk={engOk}, sentinelsOk={sentinelsOk}, diff={diff ?? "none"}";
            return new ParityCaseSummary("1", "Control Flow (DAG/Loops/ExecSQL/OnError)", dtOk, engOk, matched, detail);
        }
        finally
        {
            DeleteFileBestEffort(dtsxPath);
        }
    }

    // -------------------------------------------------------------------------
    // Case 2: Data Flow Core & Numeric/Encoding Fidelity
    // -------------------------------------------------------------------------

    private static async Task<ParityCaseSummary> RunDataFlowCoreParityCaseAsync(
        Action<bool, string> check,
        DtExecInstallation dtExec,
        string tempRoot,
        string dbConnStr,
        string oleDbConnStr,
        string? password)
    {
        var pkg = BuildDataFlowCoreParityPackage(oleDbConnStr);
        var xml = DtsxSerializer.Write(pkg);
        var dtsxPath = Path.Combine(tempRoot, "02_DataFlowCoreParity.dtsx");
        try
        {
            await File.WriteAllTextAsync(dtsxPath, xml, new UTF8Encoding(false)).ConfigureAwait(false);

            const string queryHigh = """
                SELECT Id, CalcAmount, Cp1252Slice, CONVERT(varbinary(max), Cp1252Slice) AS Cp1252Bytes,
                       TsMcs, SecondTok, IdStr, LabelCopy, LabelUpper, AuditPkgName, AuditTaskName
                FROM dbo.Dst_Core_High ORDER BY Id;
                """;
            const string queryOther = """
                SELECT Id, CalcAmount, Cp1252Slice, CONVERT(varbinary(max), Cp1252Slice) AS Cp1252Bytes,
                       TsMcs, SecondTok, IdStr, LabelCopy, LabelUpper, AuditPkgName, AuditTaskName
                FROM dbo.Dst_Core_Other ORDER BY Id;
                """;
            const string queryCounts = "SELECT HighCount, OtherCount FROM dbo.Dst_Core_Counts;";

            await TruncateTablesAsync(dbConnStr, "dbo.Dst_Core_High", "dbo.Dst_Core_Other", "dbo.Dst_Core_Counts").ConfigureAwait(false);
            var (dtExit, dtOut, dtErr) = await RunDtExecFileAsync(dtExec.Path, dtsxPath).ConfigureAwait(false);
            var dtOk = dtExit == 0;
            var dtHigh = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Core_High", queryHigh).ConfigureAwait(false);
            var dtOther = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Core_Other", queryOther).ConfigureAwait(false);
            var dtCounts = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Core_Counts", queryCounts).ConfigureAwait(false);

            await TruncateTablesAsync(dbConnStr, "dbo.Dst_Core_High", "dbo.Dst_Core_Other", "dbo.Dst_Core_Counts").ConfigureAwait(false);
            var executor = new SsisEngineExecutor();
            var engRes = await executor.ExecutePackageXmlAsync(xml).ConfigureAwait(false);
            var engOk = engRes.Succeeded;
            var engHigh = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Core_High", queryHigh).ConfigureAwait(false);
            var engOther = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Core_Other", queryOther).ConfigureAwait(false);
            var engCounts = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Core_Counts", queryCounts).ConfigureAwait(false);

            var diffs = new[]
            {
                CompareTables(dtHigh, engHigh),
                CompareTables(dtOther, engOther),
                CompareTables(dtCounts, engCounts),
            }.Where(d => d is not null).ToList();

            // Also explicitly verify KeepNulls preserved SQL NULL on row 4 (instead of DEFAULT 'DEFAULT_SHOULD_NOT_APPEAR')
            var row4 = engOther.Rows.FirstOrDefault(r => r[0] == "4");
            var keepNullsVerified = row4 is not null && row4[7] is null;
            check(keepNullsVerified, $"[Case 2 DF Core] SqlBulkCopy KeepNulls preserved NULL on column with DEFAULT (row4 LabelCopy={row4?[7] ?? "NULL"})");

            var matched = dtOk && engOk && diffs.Count == 0 && keepNullsVerified && dtHigh.Rows.Count == 2 && dtOther.Rows.Count == 3;
            check(dtOk, $"[Case 2 DF Core] DTExec succeeded (exit={dtExit}; out={TrimDiag(dtOut, password)}; err={TrimDiag(dtErr, password)})");
            check(engOk, $"[Case 2 DF Core] Varia.Ssis.Engine succeeded ({ScrubSecrets(engRes.Message, password)})");
            check(matched, $"[Case 2 DF Core] Data Flow Core/Numeric(38,10)/CP1252/KeepNulls exact parity (diffs={string.Join("; ", diffs)})");

            // Row 4 has NULL Category. Remove only the ISNULL guard from the split that just succeeded.
            var unguarded = DtsxSerializer.Write(BuildDataFlowCoreParityPackage(oleDbConnStr, guardNull: false));
            await File.WriteAllTextAsync(dtsxPath, unguarded, new UTF8Encoding(false)).ConfigureAwait(false);
            await TruncateTablesAsync(dbConnStr, "dbo.Dst_Core_High", "dbo.Dst_Core_Other", "dbo.Dst_Core_Counts").ConfigureAwait(false);
            var (nullExit, nullOut, nullErr) = await RunDtExecFileAsync(dtExec.Path, dtsxPath).ConfigureAwait(false);
            var nativeFailed = nullExit != 0 && (nullOut + nullErr).Contains("NULL", StringComparison.OrdinalIgnoreCase);
            await TruncateTablesAsync(dbConnStr, "dbo.Dst_Core_High", "dbo.Dst_Core_Other", "dbo.Dst_Core_Counts").ConfigureAwait(false);
            var splitResult = await new SsisEngineExecutor().ExecutePackageXmlAsync(unguarded).ConfigureAwait(false);
            var localFailed = !splitResult.Succeeded && splitResult.Events.Any(item =>
                item.Message.Contains("Conditional Split", StringComparison.OrdinalIgnoreCase) && item.Message.Contains("NULL", StringComparison.OrdinalIgnoreCase));
            check(nativeFailed && localFailed, $"[Case 2 DF Core] NULL split condition fails both engines (DTExec={nativeFailed}, Local .NET={localFailed})");
            matched &= nativeFailed && localFailed;

            var detail = matched
                ? $"High={engHigh.Rows.Count}, Other={engOther.Rows.Count}, NUMERIC(38,10)+CP1252+KeepNulls EXACT"
                : $"dtOk={dtOk}, engOk={engOk}, diffs={string.Join("; ", diffs)}";
            return new ParityCaseSummary("2", "Data Flow Core + NUMERIC(38,10) + CP1252", dtOk, engOk, matched, detail);
        }
        finally
        {
            DeleteFileBestEffort(dtsxPath);
        }
    }

    // -------------------------------------------------------------------------
    // Case 3: Sort (+ Forced Encrypted Spill) + Aggregate + Merge Join + Multicast + Union All
    // -------------------------------------------------------------------------

    private static async Task<ParityCaseSummary> RunSortAggMergeJoinDiamondParityCaseAsync(
        Action<bool, string> check,
        DtExecInstallation dtExec,
        string tempRoot,
        string dbConnStr,
        string oleDbConnStr,
        string? password)
    {
        var pkg = BuildSortAggMergeJoinDiamondPackage(oleDbConnStr);
        var xml = DtsxSerializer.Write(pkg);
        var dtsxPath = Path.Combine(tempRoot, "03_SortAggMergeJoinDiamond.dtsx");
        try
        {
            await File.WriteAllTextAsync(dtsxPath, xml, new UTF8Encoding(false)).ConfigureAwait(false);

            const string qSorted = "SELECT OrderId, Dept, Amount, Tag FROM dbo.Dst_Sorted ORDER BY SeqId;";
            const string qAgg = "SELECT Dept, SumAmt, CntTag, CntAll, CntDistTag, MinAmt, MaxAmt FROM dbo.Dst_Agg ORDER BY CASE WHEN Dept IS NULL THEN 0 ELSE 1 END, Dept;";
            const string qDiamond = "SELECT OrderId, Dept, BranchTag FROM dbo.Dst_DiamondUnion ORDER BY OrderId, BranchTag;";
            const string qMergeInner = "SELECT JoinKey, LeftLabel, RightLabel FROM dbo.Dst_MergeInner ORDER BY JoinKey, LeftLabel, RightLabel;";
            const string qMergeLeft = "SELECT JoinKey, LeftLabel, RightLabel FROM dbo.Dst_MergeLeft ORDER BY JoinKey, LeftLabel, CASE WHEN RightLabel IS NULL THEN 0 ELSE 1 END, RightLabel;";

            string[] tables = ["dbo.Dst_Sorted", "dbo.Dst_Agg", "dbo.Dst_DiamondUnion", "dbo.Dst_MergeInner", "dbo.Dst_MergeLeft"];

            await TruncateTablesAsync(dbConnStr, tables).ConfigureAwait(false);
            var (dtExit, dtOut, dtErr) = await RunDtExecFileAsync(dtExec.Path, dtsxPath).ConfigureAwait(false);
            var dtOk = dtExit == 0;
            var dtSorted = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Sorted", qSorted).ConfigureAwait(false);
            var dtAgg = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Agg", qAgg).ConfigureAwait(false);
            var dtDiamond = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_DiamondUnion", qDiamond).ConfigureAwait(false);
            var dtInner = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_MergeInner", qMergeInner).ConfigureAwait(false);
            var dtLeft = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_MergeLeft", qMergeLeft).ConfigureAwait(false);

            await TruncateTablesAsync(dbConnStr, tables).ConfigureAwait(false);
            var executor = new SsisEngineExecutor();
            // Force multi-run AES-256-GCM encrypted SpillBuffer k-way merge (DefaultBufferMaxRows=40 + 4 KiB budget).
            var engRes = await executor.ExecutePackageXmlAsync(
                xml,
                new SsisExecutionOptions { SpillMemoryBudgetBytes = 4096 }).ConfigureAwait(false);
            var engOk = engRes.Succeeded;
            var engSorted = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Sorted", qSorted).ConfigureAwait(false);
            var engAgg = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Agg", qAgg).ConfigureAwait(false);
            var engDiamond = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_DiamondUnion", qDiamond).ConfigureAwait(false);
            var engInner = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_MergeInner", qMergeInner).ConfigureAwait(false);
            var engLeft = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_MergeLeft", qMergeLeft).ConfigureAwait(false);

            var diffs = new[]
            {
                CompareTables(dtSorted, engSorted),
                CompareTables(dtAgg, engAgg),
                CompareTables(dtDiamond, engDiamond),
                CompareTables(dtInner, engInner),
                CompareTables(dtLeft, engLeft),
            }.Where(d => d is not null).ToList();

            var matched = dtOk && engOk && diffs.Count == 0
                && dtSorted.Rows.Count == 240
                && dtAgg.Rows.Count == 6
                && dtDiamond.Rows.Count == 480
                && dtInner.Rows.Count == 5
                && dtLeft.Rows.Count == 7;

            check(dtOk, $"[Case 3 Sort/Agg/Join/Diamond] DTExec succeeded (exit={dtExit}; out={TrimDiag(dtOut, password)}; err={TrimDiag(dtErr, password)})");
            check(engOk, $"[Case 3 Sort/Agg/Join/Diamond] Varia.Ssis.Engine succeeded with forced multi-run SpillBuffer ({ScrubSecrets(engRes.Message, password)})");
            check(matched, $"[Case 3 Sort/Agg/Join/Diamond] Exact parity across Sort(spill), Aggregate, MergeJoin(Inner/LeftOuter), Multicast->UnionAll (diffs={string.Join("; ", diffs)})");

            var detail = matched
                ? $"Sorted={engSorted.Rows.Count}, Agg={engAgg.Rows.Count}, Inner={engInner.Rows.Count}, Left={engLeft.Rows.Count}, Diamond={engDiamond.Rows.Count}"
                : $"dtOk={dtOk}, engOk={engOk}, diffs={string.Join("; ", diffs)}";
            return new ParityCaseSummary("3", "Sort(Spill)+Aggregate+MergeJoin+Diamond", dtOk, engOk, matched, detail);
        }
        finally
        {
            DeleteFileBestEffort(dtsxPath);
        }
    }

    // -------------------------------------------------------------------------
    // Case 4: Lookup (FullCache Ordinal vs NoCache SQL Collation) + Error Redirect
    // -------------------------------------------------------------------------

    private static async Task<ParityCaseSummary> RunLookupAndErrorRedirectParityCaseAsync(
        Action<bool, string> check,
        DtExecInstallation dtExec,
        string tempRoot,
        string dbConnStr,
        string oleDbConnStr,
        string? password)
    {
        var pkg = BuildLookupAndErrorRedirectPackage(oleDbConnStr);
        var xml = DtsxSerializer.Write(pkg);
        var dtsxPath = Path.Combine(tempRoot, "04_LookupAndErrorRedirect.dtsx");
        try
        {
            await File.WriteAllTextAsync(dtsxPath, xml, new UTF8Encoding(false)).ConfigureAwait(false);

            const string qFullMatch = "SELECT RowId, Code, Score FROM dbo.Dst_LkpFull_Match ORDER BY RowId;";
            const string qFullNoMatch = "SELECT RowId, Code FROM dbo.Dst_LkpFull_NoMatch ORDER BY RowId;";
            const string qNoCacheMatch = "SELECT RowId, Code, Score FROM dbo.Dst_LkpNoCache_Match ORDER BY RowId;";
            const string qNoCacheErrRows = "SELECT RowId, Code, CASE WHEN ErrorCode <> 0 THEN 1 ELSE 0 END AS HasErrCode FROM dbo.Dst_LkpNoCache_Err ORDER BY RowId;";
            const string qConvGood = "SELECT Id, ParsedNum FROM dbo.Dst_Conv_Good ORDER BY Id;";
            const string qConvErrRows = "SELECT Id, RawNum, CASE WHEN ErrorCode <> 0 THEN 1 ELSE 0 END AS HasErrCode, CASE WHEN ErrorColumn <> 0 THEN 1 ELSE 0 END AS HasErrCol FROM dbo.Dst_Conv_Err ORDER BY Id;";

            string[] tables =
            [
                "dbo.Dst_LkpFull_Match", "dbo.Dst_LkpFull_NoMatch",
                "dbo.Dst_LkpNoCache_Match", "dbo.Dst_LkpNoCache_Err",
                "dbo.Dst_Conv_Good", "dbo.Dst_Conv_Err",
            ];

            await TruncateTablesAsync(dbConnStr, tables).ConfigureAwait(false);
            var (dtExit, dtOut, dtErr) = await RunDtExecFileAsync(dtExec.Path, dtsxPath).ConfigureAwait(false);
            var dtOk = dtExit == 0;
            var dtFM = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_LkpFull_Match", qFullMatch).ConfigureAwait(false);
            var dtFNM = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_LkpFull_NoMatch", qFullNoMatch).ConfigureAwait(false);
            var dtNCM = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_LkpNoCache_Match", qNoCacheMatch).ConfigureAwait(false);
            var dtNCE = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_LkpNoCache_Err", qNoCacheErrRows).ConfigureAwait(false);
            var dtCG = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Conv_Good", qConvGood).ConfigureAwait(false);
            var dtCE = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Conv_Err", qConvErrRows).ConfigureAwait(false);

            await TruncateTablesAsync(dbConnStr, tables).ConfigureAwait(false);
            var executor = new SsisEngineExecutor();
            var engRes = await executor.ExecutePackageXmlAsync(xml).ConfigureAwait(false);
            var engOk = engRes.Succeeded;
            var engFM = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_LkpFull_Match", qFullMatch).ConfigureAwait(false);
            var engFNM = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_LkpFull_NoMatch", qFullNoMatch).ConfigureAwait(false);
            var engNCM = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_LkpNoCache_Match", qNoCacheMatch).ConfigureAwait(false);
            var engNCE = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_LkpNoCache_Err", qNoCacheErrRows).ConfigureAwait(false);
            var engCG = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Conv_Good", qConvGood).ConfigureAwait(false);
            var engCE = await SnapshotQueryAsync(dbConnStr, "dbo.Dst_Conv_Err", qConvErrRows).ConfigureAwait(false);

            var diffs = new[]
            {
                CompareTables(dtFM, engFM),
                CompareTables(dtFNM, engFNM),
                CompareTables(dtNCM, engNCM),
                CompareTables(dtNCE, engNCE),
                CompareTables(dtCG, engCG),
                CompareTables(dtCE, engCE),
            }.Where(d => d is not null).ToList();

            // Explicit verification of FullCache (ordinal case-sensitive -> 2 matches: ABC, XYZ)
            // vs NoCache (SQL Server CI collation -> 3 matches: ABC, abc, XYZ)
            var collationParity = engFM.Rows.Count == 2 && engFNM.Rows.Count == 3
                && engNCM.Rows.Count == 3 && engNCE.Rows.Count == 2
                && engCG.Rows.Count == 3 && engCE.Rows.Count == 2;

            var matched = dtOk && engOk && diffs.Count == 0 && collationParity;
            check(dtOk, $"[Case 4 Lookup/Redirect] DTExec succeeded (exit={dtExit}; out={TrimDiag(dtOut, password)}; err={TrimDiag(dtErr, password)})");
            check(engOk, $"[Case 4 Lookup/Redirect] Varia.Ssis.Engine succeeded ({ScrubSecrets(engRes.Message, password)})");
            check(matched, $"[Case 4 Lookup/Redirect] FullCache ordinal vs NoCache SQL collation + RD_RedirectRow exact parity (diffs={string.Join("; ", diffs)})");

            var detail = matched
                ? $"FullCache={engFM.Rows.Count}M/{engFNM.Rows.Count}NM, NoCache={engNCM.Rows.Count}M/{engNCE.Rows.Count}Err, Conv={engCG.Rows.Count}G/{engCE.Rows.Count}Err"
                : $"dtOk={dtOk}, engOk={engOk}, diffs={string.Join("; ", diffs)}";
            return new ParityCaseSummary("4", "Lookup(Full/NoCache) + RD_RedirectRow", dtOk, engOk, matched, detail);
        }
        finally
        {
            DeleteFileBestEffort(dtsxPath);
        }
    }

    // -------------------------------------------------------------------------
    // Case 5: Flat File Source & Destination (Codepage 1252 Byte-for-Byte Parity)
    // -------------------------------------------------------------------------

    private static async Task<ParityCaseSummary> RunFlatFileCp1252ParityCaseAsync(
        Action<bool, string> check,
        DtExecInstallation dtExec,
        string tempRoot,
        string? password)
    {
        var cp1252 = Encoding.GetEncoding(1252);
        var inFile = Path.Combine(tempRoot, "05_in_cp1252.csv");
        var outFile = Path.Combine(tempRoot, "05_out_cp1252.csv");
        var outEscapedFile = Path.Combine(tempRoot, "05_out_cp1252_escaped.csv");

        var inputCsv =
            "Id,TextVal,Note\r\n" +
            "1,\"café, latte\",\"price €19.95 — special\"\r\n" +
            "2,\"plain\",\"no quotes\"\r\n" +
            "3,\"quoted \"\"inner\"\" text\",\"€ — é à ü\"\r\n" +
            "4,\"\",\"\"\r\n";
        await File.WriteAllBytesAsync(inFile, cp1252.GetBytes(inputCsv)).ConfigureAwait(false);

        var pkg = BuildFlatFileCp1252ParityPackage(inFile, outFile, outEscapedFile);
        var xml = DtsxSerializer.Write(pkg);
        var dtsxPath = Path.Combine(tempRoot, "05_FlatFileCp1252Parity.dtsx");
        try
        {
            await File.WriteAllTextAsync(dtsxPath, xml, new UTF8Encoding(false)).ConfigureAwait(false);

            DeleteFileBestEffort(outFile);
            DeleteFileBestEffort(outEscapedFile);
            var (dtExit, dtOut, dtErr) = await RunDtExecFileAsync(dtExec.Path, dtsxPath).ConfigureAwait(false);
            var dtOk = dtExit == 0 && File.Exists(outFile) && File.Exists(outEscapedFile);
            var dtBytes = dtOk ? await File.ReadAllBytesAsync(outFile).ConfigureAwait(false) : [];
            var dtEscBytes = dtOk ? await File.ReadAllBytesAsync(outEscapedFile).ConfigureAwait(false) : [];

            DeleteFileBestEffort(outFile);
            DeleteFileBestEffort(outEscapedFile);
            var executor = new SsisEngineExecutor();
            var engRes = await executor.ExecutePackageXmlAsync(xml).ConfigureAwait(false);
            var engOk = engRes.Succeeded && File.Exists(outFile) && File.Exists(outEscapedFile);
            var engBytes = engOk ? await File.ReadAllBytesAsync(outFile).ConfigureAwait(false) : [];
            var engEscBytes = engOk ? await File.ReadAllBytesAsync(outEscapedFile).ConfigureAwait(false) : [];

            var byteDiff = CompareBytes("05_out_cp1252.csv", dtBytes, engBytes);
            var escByteDiff = CompareBytes("05_out_cp1252_escaped.csv", dtEscBytes, engEscBytes);
            var matched = dtOk && engOk && byteDiff is null && escByteDiff is null && dtBytes.Length > 0 && dtEscBytes.Length > 0;

            check(dtOk, $"[Case 5 FlatFile CP1252] DTExec succeeded (exit={dtExit}, bytes={dtBytes.Length}/{dtEscBytes.Length}; out={TrimDiag(dtOut, password)}; err={TrimDiag(dtErr, password)})");
            check(engOk, $"[Case 5 FlatFile CP1252] Varia.Ssis.Engine succeeded (bytes={engBytes.Length}/{engEscBytes.Length}; msg={ScrubSecrets(engRes.Message, password)})");
            check(matched, $"[Case 5 FlatFile CP1252] Byte-for-byte Windows-1252 parity exact match across EscapeQualifier=false & EscapeQualifier=true (diff={byteDiff ?? "none"}, escDiff={escByteDiff ?? "none"})");

            var detail = matched
                ? $"{engBytes.Length}B (esc=false) & {engEscBytes.Length}B (esc=true) IDENTICAL (CP1252 é/€/—)"
                : $"dtOk={dtOk}, engOk={engOk}, diff={byteDiff ?? "none"}, escDiff={escByteDiff ?? "none"}";
            return new ParityCaseSummary("5", "Flat File Source/Dest (CP1252 Bytes)", dtOk, engOk, matched, detail);
        }
        finally
        {
            DeleteFileBestEffort(dtsxPath);
        }
    }

    // -------------------------------------------------------------------------
    // Case 6: PR 8F-1 Task-Level Hybrid Split Differential Parity
    //         (Local .NET Control Flow + Real Windows DTExec 17.0 Leaf Proxy vs 100% Windows DTExec)
    // -------------------------------------------------------------------------

    private static async Task<ParityCaseSummary> RunHybridSplitParityCaseAsync(
        Action<bool, string> check,
        DtExecInstallation dtExec,
        string tempRoot,
        string dbConnStr,
        string oleDbConnStr,
        string? password)
    {
        var (pkg, remoteLeaf, loopExec) = BuildHybridSplitParityPackage(oleDbConnStr);
        var xml = DtsxSerializer.Write(pkg);
        var dtsxPath = Path.Combine(tempRoot, "06_HybridSplitParity.dtsx");
        try
        {
            await File.WriteAllTextAsync(dtsxPath, xml, new UTF8Encoding(false)).ConfigureAwait(false);

            const string queryLog = "SELECT Iter, InputTotal, OutputTotal, LeafTag FROM dbo.Parity_Hybrid_Log ORDER BY Iter;";
            const string querySummary = "SELECT FinalTotal, LastTag, LocalSecretLen FROM dbo.Parity_Hybrid_Summary;";

            // Baseline: 100%-Windows native DTExec execution of the entire package
            await TruncateTablesAsync(dbConnStr, "dbo.Parity_Hybrid_Log", "dbo.Parity_Hybrid_Summary", "dbo.Parity_Hybrid_VarScratch").ConfigureAwait(false);
            var (dtExit, dtOut, dtErr) = await RunDtExecFileAsync(dtExec.Path, dtsxPath).ConfigureAwait(false);
            var dtOk = dtExit == 0;
            var dtLogSnap = await SnapshotQueryAsync(dbConnStr, "dbo.Parity_Hybrid_Log", queryLog).ConfigureAwait(false);
            var dtSumSnap = await SnapshotQueryAsync(dbConnStr, "dbo.Parity_Hybrid_Summary", querySummary).ConfigureAwait(false);

            // Hybrid Split: Local .NET executes Init, ForLoop, LocalExpr, Finalize; REAL Windows DTExec executes ONLY Step2b_RemoteLeaf!
            await TruncateTablesAsync(dbConnStr, "dbo.Parity_Hybrid_Log", "dbo.Parity_Hybrid_Summary", "dbo.Parity_Hybrid_VarScratch").ConfigureAwait(false);
            var liveProxy = new LiveDtExecLeafHybridProxy(
                dtExec,
                pkg,
                remoteLeaf,
                tempRoot,
                dbConnStr,
                oleDbConnStr,
                password);
            var executor = new SsisEngineExecutor();
            var hybRes = await executor.ExecutePackageXmlAsync(xml, new SsisExecutionOptions
            {
                HybridRemoteProxy = liveProxy,
            }).ConfigureAwait(false);
            var hybOk = hybRes.Succeeded;
            var hybLogSnap = await SnapshotQueryAsync(dbConnStr, "dbo.Parity_Hybrid_Log", queryLog).ConfigureAwait(false);
            var hybSumSnap = await SnapshotQueryAsync(dbConnStr, "dbo.Parity_Hybrid_Summary", querySummary).ConfigureAwait(false);

            var logDiff = CompareTables(dtLogSnap, hybLogSnap);
            var sumDiff = CompareTables(dtSumSnap, hybSumSnap);
            var proxyVerified = liveProxy.Invocations.Count == 3
                && liveProxy.Invocations.All(r => string.Equals(r.ExecutableId, remoteLeaf.DtsId, StringComparison.OrdinalIgnoreCase))
                && liveProxy.Invocations.All(r => !r.VariableOverrides.ContainsKey("User::LocalSecretPassword"));
            var loopLocal = hybRes.Perf.Spans.Any(s =>
                (string.Equals(s.ExecutableId, loopExec.DtsId, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(s.NodeId, loopExec.RefId, StringComparison.OrdinalIgnoreCase))
                && s.HostOrigin == HybridTaskProxyExecutor.LocalHostOrigin);
            var leafRemote = hybRes.Perf.Spans.Count(s =>
                (string.Equals(s.ExecutableId, remoteLeaf.DtsId, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(s.NodeId, remoteLeaf.RefId, StringComparison.OrdinalIgnoreCase))
                && s.HostOrigin == $"Remote: DTExec {dtExec.Band}") == 3;
            // Expected math: seed=100 -> iter1: 100+10=110 -> leaf +7=117 -> iter2: 117+20=137 -> leaf +7=144 -> iter3: 144+30=174 -> leaf +7=181
            var sentinelOk = hybLogSnap.Rows.Count == 3 && hybSumSnap.Rows.Count == 1 && hybSumSnap.Rows[0][0] == "181" && hybSumSnap.Rows[0][1] == "BATCH_3";

            var matched = dtOk && hybOk && logDiff is null && sumDiff is null && proxyVerified && loopLocal && leafRemote && sentinelOk;
            check(dtOk, $"[Case 6 Hybrid Split] 100%-Windows DTExec baseline succeeded (exit={dtExit}; out={TrimDiag(dtOut, password)}; err={TrimDiag(dtErr, password)})");
            check(hybOk, $"[Case 6 Hybrid Split] Hybrid Split (Local .NET + Remote DTExec {dtExec.Band} leaf) succeeded ({ScrubSecrets(hybRes.Message, password)})");
            check(proxyVerified && loopLocal && leafRemote,
                $"[Case 6 Hybrid Split] Parent ForLoop ran on Local .NET ({loopLocal}), leaf proxied 3x to Remote DTExec ({liveProxy.Invocations.Count}/3), secret excluded ({proxyVerified})");
            check(matched, $"[Case 6 Hybrid Split] Hybrid Split vs 100%-Windows DTExec exact parity (logDiff={logDiff ?? "none"}, sumDiff={sumDiff ?? "none"}, sentinelOk={sentinelOk})");

            var detail = matched
                ? $"3x Remote DTExec {dtExec.Band} leaf sync + Local .NET ForLoop -> FinalTotal={hybSumSnap.Rows[0][0]} ({hybSumSnap.Rows[0][1]}) EXACT"
                : $"dtOk={dtOk}, hybOk={hybOk}, logDiff={logDiff ?? "none"}, sumDiff={sumDiff ?? "none"}, proxy={proxyVerified}";
            return new ParityCaseSummary("6", "Hybrid Split (Local .NET + Remote DTExec Leaf)", dtOk, hybOk, matched, detail);
        }
        finally
        {
            DeleteFileBestEffort(dtsxPath);
        }
    }

    private static (DtsxPackage Package, DtsxExecutable RemoteLeaf, DtsxExecutable ForLoop) BuildHybridSplitParityPackage(string oleDbConnStr)
    {
        var pkg = NewPackage("HybridSplitParity", maxErrors: 1);
        var connId = NewGuid();
        pkg.ConnectionManagers.Add(MakeOleDbConnection("ParityDb", connId, oleDbConnStr));

        pkg.Variables.Add(MakeVar("Iter", 3, "0"));
        pkg.Variables.Add(MakeVar("RunningTotal", 3, "0"));
        pkg.Variables.Add(MakeVar("LastTag", 8, ""));
        pkg.Variables.Add(MakeVar("LocalSecretPassword", 8, "LOCAL-ONLY-SECRET-123"));

        var initSql = MakeExecuteSqlTask(
            @"Package\Step1_LocalInit",
            "Step1_LocalInit",
            connId,
            "SELECT 100 AS SeedTotal;",
            "ResultSetType_SingleRow",
            results: [("0", "User::RunningTotal")]);

        var localExpr = MakeExprTask(
            @"Package\ForLoop_Batches\Step2a_LocalExpr",
            "Step2a_LocalExpr",
            "@[User::RunningTotal] = @[User::RunningTotal] + (@[User::Iter] * 10)");

        var remoteLeaf = MakeExecuteSqlTask(
            @"Package\ForLoop_Batches\Step2b_RemoteLeaf",
            "Step2b_RemoteLeaf",
            connId,
            "EXEC dbo.usp_HybridLeafStep ?, ?;",
            "ResultSetType_SingleRow",
            parameters:
            [
                ("0", "User::Iter", "Input", 3, -1),
                ("1", "User::RunningTotal", "Input", 3, -1),
            ],
            results:
            [
                ("0", "User::RunningTotal"),
                ("1", "User::LastTag"),
            ]);

        var loop = new DtsxExecutable
        {
            RefId = @"Package\ForLoop_Batches",
            ObjectName = "ForLoop_Batches",
            DtsId = NewGuid(),
            CreationName = "STOCK:FORLOOP",
            ExecutableType = "STOCK:FORLOOP",
            UnknownAttributes =
            {
                [SsisNamespaces.Dts + "InitExpression"] = "@[User::Iter] = 1",
                [SsisNamespaces.Dts + "EvalExpression"] = "@[User::Iter] <= 3",
                [SsisNamespaces.Dts + "AssignExpression"] = "@[User::Iter] = @[User::Iter] + 1",
            },
        };
        loop.Executables.Add(localExpr);
        loop.Executables.Add(remoteLeaf);
        loop.PrecedenceConstraints.Add(MakeConstraint(loop.RefId, "C_LoopStep", localExpr.RefId, remoteLeaf.RefId, value: 0));

        var finalizeSql = MakeExecuteSqlTask(
            @"Package\Step3_LocalFinalize",
            "Step3_LocalFinalize",
            connId,
            "INSERT INTO dbo.Parity_Hybrid_Summary (FinalTotal, LastTag, LocalSecretLen) VALUES (?, ?, LEN(?));",
            "ResultSetType_None",
            parameters:
            [
                ("0", "User::RunningTotal", "Input", 3, -1),
                ("1", "User::LastTag", "Input", 130, 60),
                ("2", "User::LocalSecretPassword", "Input", 130, 60),
            ]);

        pkg.Executables.AddRange([initSql, loop, finalizeSql]);
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C_InitLoop", initSql.RefId, loop.RefId, value: 0));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C_LoopFinal", loop.RefId, finalizeSql.RefId, value: 0));

        return (pkg, remoteLeaf, loop);
    }

    private sealed class OfflineMockHybridProxy : IHybridRemoteTaskProxy
    {
        private readonly string _targetLeafId;
        private readonly Func<HybridRemoteTaskRequest, CancellationToken, Task<HybridRemoteTaskResult>> _handler;

        public OfflineMockHybridProxy(
            string remoteHostLabel,
            string targetLeafId,
            Func<HybridRemoteTaskRequest, CancellationToken, Task<HybridRemoteTaskResult>> handler)
        {
            RemoteHostLabel = remoteHostLabel;
            _targetLeafId = targetLeafId;
            _handler = handler;
        }

        public string RemoteHostLabel { get; }

        public bool ShouldProxyLeaf(DtsxExecutable executable, SsisExecutionRuntimeState state) =>
            !HybridTaskProxyExecutor.IsContainerExecutable(executable)
            && string.Equals(executable.DtsId, _targetLeafId, StringComparison.OrdinalIgnoreCase);

        public Task<HybridRemoteTaskResult> ExecuteLeafAsync(HybridRemoteTaskRequest request, CancellationToken cancellationToken) =>
            _handler(request, cancellationToken);
    }

    private sealed class LiveDtExecLeafHybridProxy : IHybridRemoteTaskProxy
    {
        private readonly DtExecInstallation _dtExec;
        private readonly DtsxPackage _sourcePackage;
        private readonly DtsxExecutable _targetLeaf;
        private readonly string _tempRoot;
        private readonly string _dbConnStr;
        private readonly string _oleDbConnStr;
        private readonly string? _password;

        public LiveDtExecLeafHybridProxy(
            DtExecInstallation dtExec,
            DtsxPackage sourcePackage,
            DtsxExecutable targetLeaf,
            string tempRoot,
            string dbConnStr,
            string oleDbConnStr,
            string? password)
        {
            _dtExec = dtExec;
            _sourcePackage = sourcePackage;
            _targetLeaf = targetLeaf;
            _tempRoot = tempRoot;
            _dbConnStr = dbConnStr;
            _oleDbConnStr = oleDbConnStr;
            _password = password;
            RemoteHostLabel = $"DTExec {dtExec.Band}";
        }

        public string RemoteHostLabel { get; }
        public List<HybridRemoteTaskRequest> Invocations { get; } = [];

        public bool ShouldProxyLeaf(DtsxExecutable executable, SsisExecutionRuntimeState state) =>
            !HybridTaskProxyExecutor.IsContainerExecutable(executable)
            && string.Equals(executable.DtsId, _targetLeaf.DtsId, StringComparison.OrdinalIgnoreCase);

        public async Task<HybridRemoteTaskResult> ExecuteLeafAsync(
            HybridRemoteTaskRequest request,
            CancellationToken cancellationToken)
        {
            Invocations.Add(request);
            var sw = Stopwatch.StartNew();
            var leafDtsxPath = Path.Combine(_tempRoot, $"06_leaf_iter_{request.IterationIndex}.dtsx");
            try
            {
                // Build a targeted single-leaf wrapper package containing ONLY the proxied leaf + post-leaf variable capture.
                var connId = _sourcePackage.ConnectionManagers[0].DtsId;
                var leafPkg = NewPackage($"HybridLeaf_{request.IterationIndex}", maxErrors: 1);
                leafPkg.ConnectionManagers.Add(MakeOleDbConnection("ParityDb", connId, _oleDbConnStr));
                leafPkg.Variables.Add(MakeVar("Iter", 3, "0"));
                leafPkg.Variables.Add(MakeVar("RunningTotal", 3, "0"));
                leafPkg.Variables.Add(MakeVar("LastTag", 8, ""));

                var leafExec = MakeExecuteSqlTask(
                    @"Package\Step2b_RemoteLeaf",
                    "Step2b_RemoteLeaf",
                    connId,
                    "EXEC dbo.usp_HybridLeafStep ?, ?;",
                    "ResultSetType_SingleRow",
                    parameters:
                    [
                        ("0", "User::Iter", "Input", 3, -1),
                        ("1", "User::RunningTotal", "Input", 3, -1),
                    ],
                    results:
                    [
                        ("0", "User::RunningTotal"),
                        ("1", "User::LastTag"),
                    ]);
                var captureVars = MakeExecuteSqlTask(
                    @"Package\CaptureLeafMutations",
                    "CaptureLeafMutations",
                    connId,
                    "TRUNCATE TABLE dbo.Parity_Hybrid_VarScratch; INSERT INTO dbo.Parity_Hybrid_VarScratch (RunningTotal, LastTag) VALUES (?, ?);",
                    "ResultSetType_None",
                    parameters:
                    [
                        ("0", "User::RunningTotal", "Input", 3, -1),
                        ("1", "User::LastTag", "Input", 130, 60),
                    ]);
                leafPkg.Executables.AddRange([leafExec, captureVars]);
                leafPkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C_LeafCapture", leafExec.RefId, captureVars.RefId, value: 0));

                await File.WriteAllTextAsync(leafDtsxPath, DtsxSerializer.Write(leafPkg), new UTF8Encoding(false), cancellationToken).ConfigureAwait(false);

                // Invoke real Windows DTExec.exe with /SET variable overrides from HybridTaskProxyExecutor!
                var psi = new ProcessStartInfo
                {
                    FileName = _dtExec.Path,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                };
                psi.ArgumentList.Add("/FILE");
                psi.ArgumentList.Add(leafDtsxPath);
                foreach (var (varName, overrideVal) in request.VariableOverrides)
                {
                    if (!varName.StartsWith("User::", StringComparison.OrdinalIgnoreCase)) continue;
                    var raw = Convert.ToString(overrideVal.Value, CultureInfo.InvariantCulture) ?? string.Empty;
                    if (raw.Length == 0) continue; // DTExec /SET rejects empty trailing values after ';'
                    psi.ArgumentList.Add("/SET");
                    psi.ArgumentList.Add($@"\Package.Variables[{varName}].Properties[Value];{raw}");
                }
                psi.ArgumentList.Add("/REPORTING");
                psi.ArgumentList.Add("E");

                using var proc = Process.Start(psi) ?? throw new InvalidOperationException($"Failed to start DTExec at '{_dtExec.Path}'.");
                var outTask = proc.StandardOutput.ReadToEndAsync(cancellationToken);
                var errTask = proc.StandardError.ReadToEndAsync(cancellationToken);
                await proc.WaitForExitAsync(cancellationToken).ConfigureAwait(false);
                var stdout = await outTask.ConfigureAwait(false);
                var stderr = await errTask.ConfigureAwait(false);
                sw.Stop();

                if (proc.ExitCode != 0)
                {
                    return new HybridRemoteTaskResult(
                        Succeeded: false,
                        Cancelled: false,
                        HostOrigin: $"Remote: {RemoteHostLabel}",
                        DurationMs: sw.ElapsedMilliseconds,
                        ErrorMessage: $"DTExec leaf exit={proc.ExitCode}: {TrimDiag(stdout + " " + stderr, _password)}");
                }

                // Read back non-sensitive ReadWrite variable mutations captured after the leaf executed.
                var mutations = new Dictionary<string, HybridVariableValue>(StringComparer.OrdinalIgnoreCase);
                await using (var conn = new SqlConnection(_dbConnStr))
                {
                    await conn.OpenAsync(cancellationToken).ConfigureAwait(false);
                    await using var cmd = conn.CreateCommand();
                    cmd.CommandText = "SELECT TOP 1 RunningTotal, LastTag FROM dbo.Parity_Hybrid_VarScratch;";
                    await using var rdr = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
                    if (await rdr.ReadAsync(cancellationToken).ConfigureAwait(false))
                    {
                        mutations["User::RunningTotal"] = new HybridVariableValue("Int32", rdr.GetInt32(0));
                        mutations["User::LastTag"] = new HybridVariableValue("String", rdr.GetString(1));
                    }
                }

                return new HybridRemoteTaskResult(
                    Succeeded: true,
                    Cancelled: false,
                    HostOrigin: $"Remote: {RemoteHostLabel}",
                    DurationMs: sw.ElapsedMilliseconds,
                    VariableMutations: mutations,
                    Logs: [new HybridRemoteLogEntry("info", request.ExecutableName, $"Executed leaf via live Windows DTExec {_dtExec.Version} (iter {request.IterationIndex})")]);
            }
            finally
            {
                DeleteFileBestEffort(leafDtsxPath);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Package Builders (100% Authentic Format-8 .dtsx XML)
    // -------------------------------------------------------------------------

    private static DtsxPackage BuildOfflineControlFlowSelfParityPackage()
    {
        var pkg = NewPackage("OfflineControlFlowParity", maxErrors: 10);
        pkg.Variables.Add(MakeVar("Trace", 8, ""));
        pkg.Variables.Add(MakeVar("Flag", 11, "True"));
        pkg.Variables.Add(MakeVar("Counter", 3, "0"));
        pkg.Variables.Add(MakeVar("LoopSum", 3, "0"));
        pkg.Variables.Add(MakeVar("CurrentItem", 8, ""));
        pkg.Variables.Add(MakeVar("ItemConcat", 8, ""));
        pkg.Variables.Add(MakeVar("ErrHandled", 3, "0"));
        pkg.Variables.Add(MakeVar("PkgErrHandled", 3, "0"));

        pkg.EventHandlers.Add(MakeOnErrorHandler(
            parentRefId: "Package",
            propagate: true,
            exprTaskName: "PkgOnErr",
            expression: "@[User::PkgErrHandled] = @[User::PkgErrHandled] + 1"));

        var start = MakeExprTask(@"Package\Start", "Start", "@[User::Trace] = @[User::Trace] + \"START|\"");
        var exprTrue = MakeExprTask(@"Package\ExprTrue", "ExprTrue", "@[User::Trace] = @[User::Trace] + \"EXPR_OK|\"");
        var exprFalse = MakeExprTask(@"Package\ExprFalse", "ExprFalse", "@[User::Trace] = @[User::Trace] + \"SKIPPED_FALSE|\"");
        var andJoin = MakeExprTask(@"Package\AndJoin", "AndJoin", "@[User::Trace] = @[User::Trace] + \"AND_OK|\"");
        var orJoin = MakeExprTask(@"Package\OrJoin", "OrJoin", "@[User::Trace] = @[User::Trace] + \"OR_OK|\"");

        var seq = new DtsxExecutable
        {
            RefId = @"Package\SeqErrorTest",
            ObjectName = "SeqErrorTest",
            DtsId = NewGuid(),
            CreationName = "STOCK:SEQUENCE",
            ExecutableType = "STOCK:SEQUENCE",
            UnknownAttributes = { [SsisNamespaces.Dts + "MaxErrorCount"] = "10" },
        };
        // Intentionally invalid expression task to trigger OnError inside sequence
        var failTask = MakeExprTask(@"Package\SeqErrorTest\FailExpr", "FailExpr", "@[User::Counter] = 1 / 0");
        failTask.UnknownAttributes[SsisNamespaces.Dts + "MaxErrorCount"] = "10";
        failTask.EventHandlers.Add(MakeOnErrorHandler(
            parentRefId: failTask.RefId,
            propagate: false,
            exprTaskName: "LocalOnErr",
            expression: "@[User::ErrHandled] = @[User::ErrHandled] + 1"));
        var onFail = MakeExprTask(@"Package\SeqErrorTest\OnFail", "OnFail", "@[User::Trace] = @[User::Trace] + \"ONFAIL|\"");
        seq.Executables.Add(failTask);
        seq.Executables.Add(onFail);
        seq.PrecedenceConstraints.Add(MakeConstraint(seq.RefId, "C_Fail", failTask.RefId, onFail.RefId, value: 1));

        var forLoop = MakeForLoop(@"Package\ForLoop5", "ForLoop5",
            "@[User::Counter] = 1", "@[User::Counter] <= 5", "@[User::Counter] = @[User::Counter] + 1",
            MakeExprTask(@"Package\ForLoop5\Accum", "Accum", "@[User::LoopSum] = @[User::LoopSum] + @[User::Counter]"));

        var forEachItem = MakeForEachItemLoop(@"Package\ForEachItems", "ForEachItems",
            ["alpha", "beta", "gamma"], "User::CurrentItem",
            MakeExprTask(@"Package\ForEachItems\ConcatItem", "ConcatItem", "@[User::ItemConcat] = @[User::ItemConcat] + @[User::CurrentItem] + \";\""));

        pkg.Executables.AddRange([start, exprTrue, exprFalse, andJoin, orJoin, seq, forLoop, forEachItem]);

        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C1", start.RefId, exprTrue.RefId, value: 0, evalOp: 3, expr: "@[User::Flag] == True"));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C2", start.RefId, exprFalse.RefId, value: 0, evalOp: 3, expr: "@[User::Flag] == False"));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C3", start.RefId, andJoin.RefId, value: 0, logicalAnd: true));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C4", exprTrue.RefId, andJoin.RefId, value: 0, logicalAnd: true));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C5", exprFalse.RefId, orJoin.RefId, value: 0, logicalAnd: false));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C6", andJoin.RefId, orJoin.RefId, value: 0, logicalAnd: false));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C7", orJoin.RefId, seq.RefId, value: 0));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C8", seq.RefId, forLoop.RefId, value: 2));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C9", forLoop.RefId, forEachItem.RefId, value: 0));

        return pkg;
    }

    private static DtsxPackage BuildControlFlowParityPackage(string oleDbConnStr)
    {
        var pkg = NewPackage("ControlFlowParity", maxErrors: 10);
        var connId = NewGuid();
        pkg.ConnectionManagers.Add(MakeOleDbConnection("ParityDb", connId, oleDbConnStr));

        pkg.Variables.Add(MakeVar("Trace", 8, ""));
        pkg.Variables.Add(MakeVar("Flag", 11, "True"));
        pkg.Variables.Add(MakeVar("Counter", 3, "0"));
        pkg.Variables.Add(MakeVar("LoopSum", 3, "0"));
        pkg.Variables.Add(MakeVar("CurrentItem", 8, ""));
        pkg.Variables.Add(MakeVar("ItemConcat", 8, ""));
        pkg.Variables.Add(MakeObjectVar("AdoResult"));
        pkg.Variables.Add(MakeVar("CurrentAdoId", 3, "0"));
        pkg.Variables.Add(MakeVar("CurrentAdoName", 8, ""));
        pkg.Variables.Add(MakeVar("AdoConcat", 8, ""));
        pkg.Variables.Add(MakeVar("SingleRowVal", 8, ""));
        pkg.Variables.Add(MakeVar("SqlInput", 3, "11"));
        pkg.Variables.Add(MakeVar("SqlOutput", 3, "0"));
        pkg.Variables.Add(MakeVar("SqlReturn", 3, "0"));
        pkg.Variables.Add(MakeVar("ErrorHandled", 3, "0"));
        pkg.Variables.Add(MakeVar("PkgErrorHandled", 3, "0"));

        // Package-level OnError handler (should fire ONLY for the propagating failure, not the suppressed one!)
        pkg.EventHandlers.Add(MakeOnErrorHandler(
            parentRefId: "Package",
            propagate: true,
            exprTaskName: "PkgOnError",
            expression: "@[User::PkgErrorHandled] = @[User::PkgErrorHandled] + 1"));

        var start = MakeExprTask(@"Package\Start", "Start", "@[User::Trace] = @[User::Trace] + \"S,\"");
        var exprTrue = MakeExprTask(@"Package\ExprTrue", "ExprTrue", "@[User::Trace] = @[User::Trace] + \"ET,\"");
        var exprFalse = MakeExprTask(@"Package\ExprFalse", "ExprFalse", "@[User::Trace] = @[User::Trace] + \"EF,\"");
        var andJoin = MakeExprTask(@"Package\AndJoin", "AndJoin", "@[User::Trace] = @[User::Trace] + \"AND,\"");
        var orJoin = MakeExprTask(@"Package\OrJoin", "OrJoin", "@[User::Trace] = @[User::Trace] + \"OR,\"");

        // Sequence with controlled error + OnError Propagate=False + Failure & Completion constraints
        var seqErr = new DtsxExecutable
        {
            RefId = @"Package\SeqControlledErrors",
            ObjectName = "SeqControlledErrors",
            DtsId = NewGuid(),
            CreationName = "STOCK:SEQUENCE",
            ExecutableType = "STOCK:SEQUENCE",
            UnknownAttributes = { [SsisNamespaces.Dts + "MaxErrorCount"] = "10" },
        };
        var failSuppressed = MakeExecuteSqlTask(
            @"Package\SeqControlledErrors\FailSuppressed",
            "FailSuppressed",
            connId,
            "RAISERROR(N'expected suppressed parity error', 16, 1);",
            "ResultSetType_None");
        failSuppressed.UnknownAttributes[SsisNamespaces.Dts + "MaxErrorCount"] = "10";
        failSuppressed.EventHandlers.Add(MakeOnErrorHandler(
            parentRefId: failSuppressed.RefId,
            propagate: false,
            exprTaskName: "LocalOnErr",
            expression: "@[User::ErrorHandled] = @[User::ErrorHandled] + 1"));

        var onFailBranch = MakeExprTask(@"Package\SeqControlledErrors\OnFailBranch", "OnFailBranch", "@[User::Trace] = @[User::Trace] + \"FAIL,\"");
        var onCompleteBranch = MakeExprTask(@"Package\SeqControlledErrors\OnCompleteBranch", "OnCompleteBranch", "@[User::Trace] = @[User::Trace] + \"COMP,\"");

        // Second controlled failure WITHOUT Propagate=False -> bubbles to Package OnError!
        var failBubble = MakeExecuteSqlTask(
            @"Package\SeqControlledErrors\FailBubble",
            "FailBubble",
            connId,
            "RAISERROR(N'expected bubbling parity error', 16, 1);",
            "ResultSetType_None");
        failBubble.UnknownAttributes[SsisNamespaces.Dts + "MaxErrorCount"] = "10";

        seqErr.Executables.AddRange([failSuppressed, onFailBranch, onCompleteBranch, failBubble]);
        seqErr.PrecedenceConstraints.Add(MakeConstraint(seqErr.RefId, "CF1", failSuppressed.RefId, onFailBranch.RefId, value: 1));
        seqErr.PrecedenceConstraints.Add(MakeConstraint(seqErr.RefId, "CF2", onFailBranch.RefId, onCompleteBranch.RefId, value: 2));
        seqErr.PrecedenceConstraints.Add(MakeConstraint(seqErr.RefId, "CF3", onCompleteBranch.RefId, failBubble.RefId, value: 0));

        // ForLoop: sum 1..5 = 15
        var forLoop = MakeForLoop(@"Package\ForLoopSum", "ForLoopSum",
            "@[User::Counter] = 1", "@[User::Counter] <= 5", "@[User::Counter] = @[User::Counter] + 1",
            MakeExprTask(@"Package\ForLoopSum\AddCounter", "AddCounter", "@[User::LoopSum] = @[User::LoopSum] + @[User::Counter]"));

        // ForEach Item Enumerator
        var forEachItem = MakeForEachItemLoop(@"Package\ForEachItem", "ForEachItem",
            ["alpha", "beta", "gamma"], "User::CurrentItem",
            MakeExprTask(@"Package\ForEachItem\AppendItem", "AppendItem", "@[User::ItemConcat] = @[User::ItemConcat] + @[User::CurrentItem] + \";\""));

        // Execute SQL Task: Stored Proc with ReturnValue (0), Input (1), Output (2)
        var execProc = MakeExecuteSqlTask(
            @"Package\ExecProcParams",
            "ExecProcParams",
            connId,
            "EXEC ? = dbo.usp_ParityCalc ?, ? OUTPUT;",
            "ResultSetType_None",
            parameters:
            [
                ("0", "User::SqlReturn", "ReturnValue", 3, -1),
                ("1", "User::SqlInput", "Input", 3, -1),
                ("2", "User::SqlOutput", "Output", 3, -1),
            ]);

        // Execute SQL Task: SingleRow with literal '?' & bracketed [Name?] column preserved by TSql160Parser
        var execSingle = MakeExecuteSqlTask(
            @"Package\ExecSingleRow",
            "ExecSingleRow",
            connId,
            "SELECT 'keep?lit:' + [Name?] AS Val FROM dbo.Src_AdoItems WHERE Id = ?; -- comment ?",
            "ResultSetType_SingleRow",
            parameters: [("0", "User::CurrentAdoId", "Input", 3, -1)],
            results: [("0", "User::SingleRowVal")]);
        // Set User::CurrentAdoId = 20 before execSingle
        var setSingleParam = MakeExprTask(@"Package\SetSingleParam", "SetSingleParam", "@[User::CurrentAdoId] = 20");

        // Execute SQL Task: FullResultSet -> User::AdoResult
        var execFull = MakeExecuteSqlTask(
            @"Package\ExecFullResult",
            "ExecFullResult",
            connId,
            "SELECT Id, [Name?] FROM dbo.Src_AdoItems ORDER BY Id;",
            "ResultSetType_Rowset",
            results: [("0", "User::AdoResult")]);

        // ForEach ADO Enumerator over User::AdoResult
        var forEachAdo = MakeForEachAdoLoop(
            @"Package\ForEachAdo",
            "ForEachAdo",
            "User::AdoResult",
            [(0, "User::CurrentAdoId"), (1, "User::CurrentAdoName")],
            MakeExprTask(@"Package\ForEachAdo\AppendAdo", "AppendAdo",
                "@[User::AdoConcat] = @[User::AdoConcat] + (DT_WSTR, 12) @[User::CurrentAdoId] + \":\" + @[User::CurrentAdoName] + \"|\""));

        // Persist all final User::* variables into dbo.Parity_CF_Results
        var persist = MakeExecuteSqlTask(
            @"Package\PersistResults",
            "PersistResults",
            connId,
            "INSERT INTO dbo.Parity_CF_Results (Trace, LoopSum, ItemConcat, AdoConcat, SingleRowVal, SqlOutput, SqlReturn, ErrorHandled, PkgErrorHandled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);",
            "ResultSetType_None",
            parameters:
            [
                ("0", "User::Trace", "Input", 130, 400),
                ("1", "User::LoopSum", "Input", 3, -1),
                ("2", "User::ItemConcat", "Input", 130, 200),
                ("3", "User::AdoConcat", "Input", 130, 200),
                ("4", "User::SingleRowVal", "Input", 130, 100),
                ("5", "User::SqlOutput", "Input", 3, -1),
                ("6", "User::SqlReturn", "Input", 3, -1),
                ("7", "User::ErrorHandled", "Input", 3, -1),
                ("8", "User::PkgErrorHandled", "Input", 3, -1),
            ]);

        pkg.Executables.AddRange([start, exprTrue, exprFalse, andJoin, orJoin, seqErr, forLoop, forEachItem, execProc, setSingleParam, execSingle, execFull, forEachAdo, persist]);

        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P1", start.RefId, exprTrue.RefId, value: 0, evalOp: 3, expr: "@[User::Flag] == True"));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P2", start.RefId, exprFalse.RefId, value: 0, evalOp: 3, expr: "@[User::Flag] == False"));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P3", start.RefId, andJoin.RefId, value: 0, logicalAnd: true));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P4", exprTrue.RefId, andJoin.RefId, value: 0, logicalAnd: true));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P5", exprFalse.RefId, orJoin.RefId, value: 0, logicalAnd: false));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P6", andJoin.RefId, orJoin.RefId, value: 0, logicalAnd: false));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P7", orJoin.RefId, seqErr.RefId, value: 0));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P8", seqErr.RefId, forLoop.RefId, value: 2)); // Completion
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P9", forLoop.RefId, forEachItem.RefId, value: 0));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P10", forEachItem.RefId, execProc.RefId, value: 0));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P11", execProc.RefId, setSingleParam.RefId, value: 0));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P12", setSingleParam.RefId, execSingle.RefId, value: 0));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P13", execSingle.RefId, execFull.RefId, value: 0));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P14", execFull.RefId, forEachAdo.RefId, value: 0));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "P15", forEachAdo.RefId, persist.RefId, value: 0));

        return pkg;
    }

    private static DtsxPackage BuildDataFlowCoreParityPackage(string oleDbConnStr, bool guardNull = true)
    {
        var pkg = NewPackage("DataFlowCoreParity");
        var connId = NewGuid();
        pkg.ConnectionManagers.Add(MakeOleDbConnection("ParityDb", connId, oleDbConnStr));
        pkg.Variables.Add(MakeVar("HighCount", 3, "0"));
        pkg.Variables.Add(MakeVar("OtherCount", 3, "0"));

        var pipe = new DtsxDataFlowPipeline { Version = "1" };
        const string dfRef = @"Package\CoreDataFlow";

        // 1. OLE DB Source
        var srcCols = new[]
        {
            ColDef("Id", "i4"),
            ColDef("RawAmount", "numeric", precision: 38, scale: 10),
            ColDef("Label", "str", length: 50, codePage: 1252),
            ColDef("EventTs", "dbTimeStamp2", scale: 7),
            ColDef("Category", "wstr", length: 20),
        };
        var src = MakeOleDbSource(dfRef, "SrcCore", "Package.ConnectionManagers[ParityDb]", "SELECT Id, RawAmount, Label, EventTs, Category FROM dbo.Src_Core ORDER BY Id;", srcCols);
        var srcOutRef = src.Outputs[0].RefId;
        var linId = $"{srcOutRef}.Columns[Id]";
        var linRawAmt = $"{srcOutRef}.Columns[RawAmount]";
        var linLabel = $"{srcOutRef}.Columns[Label]";
        var linTs = $"{srcOutRef}.Columns[EventTs]";
        var linCat = $"{srcOutRef}.Columns[Category]";

        // 2. Derived Column using #{LineageId}, DT_NUMERIC(38,10), DT_STR(6,1252), DATEPART("ms"), TOKEN
        var dcRef = $@"{dfRef}\DeriveCols";
        var dcInRef = $"{dcRef}.Inputs[Derived Column Input]";
        var dcOutRef = $"{dcRef}.Outputs[Derived Column Output]";
        var dcErrRef = $"{dcRef}.Outputs[Derived Column Error Output]";
        var dc = new DtsxPipelineComponent
        {
            RefId = dcRef,
            ComponentClassId = "Microsoft.DerivedColumn",
            Name = "DeriveCols",
            Version = "0",
            UnknownAttributes = { ["usesDispositions"] = "true" },
        };
        var dcIn = new DtsxComponentInput { RefId = dcInRef, Name = "Derived Column Input" };
        dcIn.InputColumns.AddRange([
            MakeInputCol(dcInRef, "RawAmount", linRawAmt, "numeric", precision: 38, scale: 10),
            MakeInputCol(dcInRef, "Label", linLabel, "str", length: 50, codePage: 1252),
            MakeInputCol(dcInRef, "EventTs", linTs, "dbTimeStamp2", scale: 7),
        ]);
        dc.Inputs.Add(dcIn);
        var dcOut = new DtsxComponentOutput { RefId = dcOutRef, Name = "Derived Column Output", SynchronousInputId = dcInRef, ExclusionGroup = 1 };

        var linCalcAmt = $"{dcOutRef}.Columns[CalcAmount]";
        var linCp1252 = $"{dcOutRef}.Columns[Cp1252Slice]";
        var linMcs = $"{dcOutRef}.Columns[TsMcs]";
        var linTok = $"{dcOutRef}.Columns[SecondTok]";

        dcOut.OutputColumns.Add(MakeDerivedCol(dcOutRef, "CalcAmount", "numeric", precision: 38, scale: 10,
            expr: $"ISNULL(#{{{linRawAmt}}}) ? (DT_NUMERIC, 38, 10) 0 : #{{{linRawAmt}}} + (DT_NUMERIC, 38, 10) 0.0000000005",
            friendlyExpr: "ISNULL(RawAmount) ? (DT_NUMERIC, 38, 10) 0 : RawAmount + (DT_NUMERIC, 38, 10) 0.0000000005"));
        dcOut.OutputColumns.Add(MakeDerivedCol(dcOutRef, "Cp1252Slice", "str", length: 6, codePage: 1252,
            expr: $"(DT_STR, 6, 1252) (ISNULL(#{{{linLabel}}}) ? \"NULL\" : SUBSTRING(#{{{linLabel}}}, 1, 6))",
            friendlyExpr: "(DT_STR, 6, 1252) (ISNULL(Label) ? \"NULL\" : SUBSTRING(Label, 1, 6))"));
        dcOut.OutputColumns.Add(MakeDerivedCol(dcOutRef, "TsMcs", "i4",
            expr: $"DATEPART(\"ms\", #{{{linTs}}})",
            friendlyExpr: "DATEPART(\"ms\", EventTs)"));
        dcOut.OutputColumns.Add(MakeDerivedCol(dcOutRef, "SecondTok", "wstr", length: 50,
            expr: $"(DT_WSTR, 50) TOKEN(ISNULL(#{{{linLabel}}}) ? \"x,,z\" : (DT_WSTR, 50) #{{{linLabel}}}, \",\", 2)",
            friendlyExpr: "(DT_WSTR, 50) TOKEN(ISNULL(Label) ? \"x,,z\" : (DT_WSTR, 50) Label, \",\", 2)"));
        dc.Outputs.Add(dcOut);
        dc.Outputs.Add(MakeSyncErrorOut(dcErrRef, "Derived Column Error Output", dcInRef));

        // 3. Data Conversion (Id i4 -> IdStr wstr(20))
        var convRef = $@"{dfRef}\ConvertId";
        var convInRef = $"{convRef}.Inputs[Data Conversion Input]";
        var convOutRef = $"{convRef}.Outputs[Data Conversion Output]";
        var convErrRef = $"{convRef}.Outputs[Data Conversion Error Output]";
        var conv = new DtsxPipelineComponent
        {
            RefId = convRef,
            ComponentClassId = "Microsoft.DataConvert",
            Name = "ConvertId",
            Version = "0",
            UnknownAttributes = { ["usesDispositions"] = "true" },
        };
        var convIn = new DtsxComponentInput { RefId = convInRef, Name = "Data Conversion Input" };
        convIn.InputColumns.Add(MakeInputCol(convInRef, "Id", linId, "i4"));
        conv.Inputs.Add(convIn);
        var convOut = new DtsxComponentOutput { RefId = convOutRef, Name = "Data Conversion Output", SynchronousInputId = convInRef, ExclusionGroup = 1 };
        var linIdStr = $"{convOutRef}.Columns[IdStr]";
        var idStrCol = new DtsxPipelineColumn
        {
            RefId = linIdStr,
            Name = "IdStr",
            LineageId = linIdStr,
            DataType = "wstr",
            Length = 20,
            UnknownAttributes =
            {
                ["errorOrTruncationOperation"] = "Conversion",
                ["errorRowDisposition"] = "FailComponent",
                ["truncationRowDisposition"] = "FailComponent",
            },
            UnknownElements =
            {
                new XElement("properties",
                    new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "SourceInputColumnLineageID"), $"#{{{linId}}}"),
                    new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "FastParse"), "false")),
            },
        };
        convOut.OutputColumns.Add(idStrCol);
        conv.Outputs.Add(convOut);
        conv.Outputs.Add(MakeSyncErrorOut(convErrRef, "Data Conversion Error Output", convInRef));

        // 4. Copy Column (Label -> LabelCopy)
        var copyRef = $@"{dfRef}\CopyLabel";
        var copyInRef = $"{copyRef}.Inputs[Copy Column Input]";
        var copyOutRef = $"{copyRef}.Outputs[Copy Column Output]";
        var copy = new DtsxPipelineComponent
        {
            RefId = copyRef,
            ComponentClassId = "Microsoft.CopyMap",
            Name = "CopyLabel",
            Version = "0",
        };
        var copyIn = new DtsxComponentInput { RefId = copyInRef, Name = "Copy Column Input" };
        copyIn.InputColumns.Add(MakeInputCol(copyInRef, "Label", linLabel, "str", length: 50, codePage: 1252));
        copy.Inputs.Add(copyIn);
        var copyOut = new DtsxComponentOutput { RefId = copyOutRef, Name = "Copy Column Output", SynchronousInputId = copyInRef };
        var linLabelCopy = $"{copyOutRef}.Columns[LabelCopy]";
        copyOut.OutputColumns.Add(new DtsxPipelineColumn
        {
            RefId = linLabelCopy,
            Name = "LabelCopy",
            LineageId = linLabelCopy,
            DataType = "str",
            Length = 50,
            CodePage = 1252,
            UnknownElements =
            {
                new XElement("properties",
                    new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "copyColumnId"), $"#{{{linLabel}}}")),
            },
        });
        copy.Outputs.Add(copyOut);

        // 5. Character Map (Label -> LabelUpper Uppercase 0x200)
        var cmRef = $@"{dfRef}\CharMapUpper";
        var cmInRef = $"{cmRef}.Inputs[Character Map Input]";
        var cmOutRef = $"{cmRef}.Outputs[Character Map Output]";
        var cmErrRef = $"{cmRef}.Outputs[Character Map Error Output]";
        var cm = new DtsxPipelineComponent
        {
            RefId = cmRef,
            ComponentClassId = "Microsoft.CharacterMap",
            Name = "CharMapUpper",
            Version = "2",
            UnknownAttributes = { ["usesDispositions"] = "true" },
        };
        var cmIn = new DtsxComponentInput { RefId = cmInRef, Name = "Character Map Input" };
        cmIn.InputColumns.Add(MakeInputCol(cmInRef, "Label", linLabel, "str", length: 50, codePage: 1252));
        cm.Inputs.Add(cmIn);
        var cmOut = new DtsxComponentOutput { RefId = cmOutRef, Name = "Character Map Output", SynchronousInputId = cmInRef, ExclusionGroup = 1 };
        var linLabelUpper = $"{cmOutRef}.Columns[LabelUpper]";
        cmOut.OutputColumns.Add(new DtsxPipelineColumn
        {
            RefId = linLabelUpper,
            Name = "LabelUpper",
            LineageId = linLabelUpper,
            DataType = "str",
            Length = 50,
            CodePage = 1252,
            UnknownAttributes =
            {
                ["errorOrTruncationOperation"] = "Map Column",
                ["truncationRowDisposition"] = "FailComponent",
            },
            UnknownElements =
            {
                new XElement("properties",
                    new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "InputColumnLineageID"), $"#{{{linLabel}}}"),
                    new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "MapFlags"), "512")),
            },
        });
        cm.Outputs.Add(cmOut);
        cm.Outputs.Add(MakeSyncErrorOut(cmErrRef, "Character Map Error Output", cmInRef));

        // 6. Audit (PackageName = 2, TaskName = 7)
        var audRef = $@"{dfRef}\AuditCols";
        var audInRef = $"{audRef}.Inputs[Audit Input 1]";
        var audOutRef = $"{audRef}.Outputs[Audit Output 1]";
        var aud = new DtsxPipelineComponent
        {
            RefId = audRef,
            ComponentClassId = "Microsoft.Lineage",
            Name = "AuditCols",
            Version = "0",
        };
        aud.Inputs.Add(new DtsxComponentInput { RefId = audInRef, Name = "Audit Input 1" });
        var audOut = new DtsxComponentOutput { RefId = audOutRef, Name = "Audit Output 1", SynchronousInputId = audInRef, ExclusionGroup = 1 };
        var linAudPkg = $"{audOutRef}.Columns[AuditPkgName]";
        var linAudTask = $"{audOutRef}.Columns[AuditTaskName]";
        audOut.OutputColumns.Add(new DtsxPipelineColumn
        {
            RefId = linAudPkg,
            Name = "AuditPkgName",
            LineageId = linAudPkg,
            DataType = "wstr",
            Length = 64,
            UnknownElements =
            {
                new XElement("properties",
                    new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "LineageItemSelected"), "2")),
            },
        });
        audOut.OutputColumns.Add(new DtsxPipelineColumn
        {
            RefId = linAudTask,
            Name = "AuditTaskName",
            LineageId = linAudTask,
            DataType = "wstr",
            Length = 64,
            UnknownElements =
            {
                new XElement("properties",
                    new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "LineageItemSelected"), "7")),
            },
        });
        aud.Outputs.Add(audOut);

        // 7. Conditional Split (Category == "HIGH" -> HighOut, default -> OtherOut)
        var csRef = $@"{dfRef}\SplitCat";
        var csInRef = $"{csRef}.Inputs[Conditional Split Input]";
        var csHighRef = $"{csRef}.Outputs[HighOut]";
        var csOtherRef = $"{csRef}.Outputs[OtherOut]";
        var csErrRef = $"{csRef}.Outputs[Conditional Split Error Output]";
        var cs = new DtsxPipelineComponent
        {
            RefId = csRef,
            ComponentClassId = "Microsoft.ConditionalSplit",
            Name = "SplitCat",
            Version = "0",
            UnknownAttributes = { ["usesDispositions"] = "true" },
        };
        var csIn = new DtsxComponentInput { RefId = csInRef, Name = "Conditional Split Input" };
        csIn.InputColumns.Add(MakeInputCol(csInRef, "Category", linCat, "wstr", length: 20));
        cs.Inputs.Add(csIn);
        var csHigh = new DtsxComponentOutput
        {
            RefId = csHighRef,
            Name = "HighOut",
            SynchronousInputId = csInRef,
            ExclusionGroup = 1,
            UnknownAttributes = { ["errorOrTruncationOperation"] = "Computation", ["errorRowDisposition"] = "FailComponent", ["truncationRowDisposition"] = "FailComponent" },
            UnknownElements =
            {
                new XElement("properties",
                    new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.String"), new XAttribute("name", "Expression"), guardNull ? $"!ISNULL(#{{{linCat}}}) && #{{{linCat}}} == \"HIGH\"" : $"#{{{linCat}}} == \"HIGH\""),
                    new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.String"), new XAttribute("name", "FriendlyExpression"), guardNull ? "!ISNULL(Category) && Category == \"HIGH\"" : "Category == \"HIGH\""),
                    new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "EvaluationOrder"), "0")),
            },
        };
        var csOther = new DtsxComponentOutput
        {
            RefId = csOtherRef,
            Name = "OtherOut",
            SynchronousInputId = csInRef,
            ExclusionGroup = 1,
            UnknownElements =
            {
                new XElement("properties",
                    new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "IsDefaultOut"), "true")),
            },
        };
        cs.Outputs.AddRange([csHigh, csOther, MakeSyncErrorOut(csErrRef, "Conditional Split Error Output", csInRef)]);

        // 8. Row Counts + OLE DB Destinations (FastLoad + KeepNulls=true + explicit ColumnMappings)
        var rcHigh = MakeRowCount(dfRef, "CountHigh", "User::HighCount");
        var rcOther = MakeRowCount(dfRef, "CountOther", "User::OtherCount");

        var destMappings = new (string Name, string Lineage, string Type, int? Len, int? Prec, int? Scale, int? Cp)[]
        {
            ("Id", linId, "i4", null, null, null, null),
            ("CalcAmount", linCalcAmt, "numeric", null, 38, 10, null),
            ("Cp1252Slice", linCp1252, "str", 6, null, null, 1252),
            ("TsMcs", linMcs, "i4", null, null, null, null),
            ("SecondTok", linTok, "wstr", 50, null, null, null),
            ("IdStr", linIdStr, "wstr", 20, null, null, null),
            ("LabelCopy", linLabelCopy, "str", 50, null, null, 1252),
            ("LabelUpper", linLabelUpper, "str", 50, null, null, 1252),
            ("AuditPkgName", linAudPkg, "wstr", 64, null, null, null),
            ("AuditTaskName", linAudTask, "wstr", 64, null, null, null),
        };
        var dstHigh = MakeOleDbDestination(dfRef, "DstHigh", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_Core_High]", destMappings, keepNulls: true);
        var dstOther = MakeOleDbDestination(dfRef, "DstOther", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_Core_Other]", destMappings, keepNulls: true);

        pipe.Components.AddRange([src, dc, conv, copy, cm, aud, cs, rcHigh, rcOther, dstHigh, dstOther]);
        pipe.Paths.AddRange([
            MakePath(dfRef, "P1", srcOutRef, dcInRef),
            MakePath(dfRef, "P2", dcOutRef, convInRef),
            MakePath(dfRef, "P3", convOutRef, copyInRef),
            MakePath(dfRef, "P4", copyOutRef, cmInRef),
            MakePath(dfRef, "P5", cmOutRef, audInRef),
            MakePath(dfRef, "P6", audOutRef, csInRef),
            MakePath(dfRef, "P7", csHighRef, rcHigh.Inputs[0].RefId),
            MakePath(dfRef, "P8", rcHigh.Outputs[0].RefId, dstHigh.Inputs[0].RefId),
            MakePath(dfRef, "P9", csOtherRef, rcOther.Inputs[0].RefId),
            MakePath(dfRef, "P10", rcOther.Outputs[0].RefId, dstOther.Inputs[0].RefId),
        ]);

        var dft = new DtsxExecutable
        {
            RefId = dfRef,
            ObjectName = "CoreDataFlow",
            DtsId = NewGuid(),
            CreationName = "Microsoft.Pipeline",
            ExecutableType = "Microsoft.Pipeline",
            DataFlow = pipe,
        };

        var writeCounts = MakeExecuteSqlTask(
            @"Package\PersistCounts",
            "PersistCounts",
            connId,
            "INSERT INTO dbo.Dst_Core_Counts (HighCount, OtherCount) VALUES (?, ?);",
            "ResultSetType_None",
            parameters:
            [
                ("0", "User::HighCount", "Input", 3, -1),
                ("1", "User::OtherCount", "Input", 3, -1),
            ]);

        pkg.Executables.AddRange([dft, writeCounts]);
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C1", dft.RefId, writeCounts.RefId, value: 0));
        return pkg;
    }

    private static DtsxPackage BuildSortAggMergeJoinDiamondPackage(string oleDbConnStr)
    {
        var pkg = NewPackage("SortAggJoinDiamondParity");
        var connId = NewGuid();
        pkg.ConnectionManagers.Add(MakeOleDbConnection("ParityDb", connId, oleDbConnStr));

        // ---- Data Flow 1: Orders -> Multicast -> (1) Sort(spill), (2) Aggregate, (3) Diamond Multicast -> Union All ----
        const string df1Ref = @"Package\DF_SortAggDiamond";
        var p1 = new DtsxDataFlowPipeline { Version = "1", DefaultBufferMaxRows = 40 };

        var orderCols = new[]
        {
            ColDef("OrderId", "i4"),
            ColDef("Dept", "wstr", length: 20),
            ColDef("Amount", "numeric", precision: 18, scale: 2),
            ColDef("Tag", "wstr", length: 20),
        };
        var srcOrd = MakeOleDbSource(df1Ref, "SrcOrders", "Package.ConnectionManagers[ParityDb]", "SELECT OrderId, Dept, Amount, Tag FROM dbo.Src_Orders;", orderCols);
        var oOut = srcOrd.Outputs[0].RefId;
        var lOrdId = $"{oOut}.Columns[OrderId]";
        var lDept = $"{oOut}.Columns[Dept]";
        var lAmt = $"{oOut}.Columns[Amount]";
        var lTag = $"{oOut}.Columns[Tag]";

        var mcTop = MakeMulticast(df1Ref, "McTop", 3);

        // Branch 1: Sort (Dept ASC, Amount DESC, OrderId ASC) -> Dst_Sorted
        var sort = MakeSort(
            df1Ref, "SortOrders",
            [
                ("OrderId", lOrdId, "i4", null, null, null, 3),
                ("Dept", lDept, "wstr", 20, null, null, 1),
                ("Amount", lAmt, "numeric", null, 18, 2, -2),
                ("Tag", lTag, "wstr", 20, null, null, 0),
            ]);
        var sOut = sort.Outputs[0].RefId;
        var dstSorted = MakeOleDbDestination(df1Ref, "DstSorted", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_Sorted]",
        [
            ("OrderId", $"{sOut}.Columns[OrderId]", "i4", null, null, null, null),
            ("Dept", $"{sOut}.Columns[Dept]", "wstr", 20, null, null, null),
            ("Amount", $"{sOut}.Columns[Amount]", "numeric", null, 18, 2, null),
            ("Tag", $"{sOut}.Columns[Tag]", "wstr", 20, null, null, null),
        ], keepNulls: true);
        dstSorted.Inputs[0].ExternalMetadataColumns.Insert(0, new DtsxPipelineColumn
        {
            RefId = $"{dstSorted.Inputs[0].RefId}.ExternalColumns[SeqId]",
            Name = "SeqId",
            DataType = "i4",
        });

        // Branch 2: Aggregate (GroupBy Dept, Sum Amount, Count Tag, CountAll, CountDistinct Tag, Min Amount, Max Amount)
        // NOTE: Real SSIS AggregationType enum values (verified empirically against Microsoft.Aggregate / DTExec 17.0):
        //   0 = GroupBy, 1 = Count, 2 = CountAll, 3 = CountDistinct, 4 = Sum, 5 = Average, 6 = Minimum, 7 = Maximum
        var aggRef = $@"{df1Ref}\AggOrders";
        var aggInRef = $"{aggRef}.Inputs[Aggregate Input 1]";
        var aggOutRef = $"{aggRef}.Outputs[Aggregate Output 1]";
        var agg = new DtsxPipelineComponent
        {
            RefId = aggRef,
            ComponentClassId = "Microsoft.Aggregate",
            Name = "AggOrders",
            Version = "3",
        };
        agg.Properties.Add(new DtsxComponentProperty { Name = "KeyScale", DataType = "System.Int32", Value = "0" });
        agg.Properties.Add(new DtsxComponentProperty { Name = "Keys", DataType = "System.Null" });
        agg.Properties.Add(new DtsxComponentProperty { Name = "CountDistinctScale", DataType = "System.Int32", Value = "0" });
        agg.Properties.Add(new DtsxComponentProperty { Name = "CountDistinctKeys", DataType = "System.Null" });
        agg.Properties.Add(new DtsxComponentProperty { Name = "AutoExtendFactor", DataType = "System.Int32", Value = "25" });

        var aggIn = new DtsxComponentInput { RefId = aggInRef, Name = "Aggregate Input 1" };
        aggIn.InputColumns.AddRange([
            MakeInputCol(aggInRef, "Dept", lDept, "wstr", length: 20),
            MakeInputCol(aggInRef, "Amount", lAmt, "numeric", precision: 18, scale: 2),
            MakeInputCol(aggInRef, "Tag", lTag, "wstr", length: 20),
        ]);
        agg.Inputs.Add(aggIn);

        var aggOut = new DtsxComponentOutput { RefId = aggOutRef, Name = "Aggregate Output 1" };
        aggOut.UnknownElements.Add(new XElement("properties",
            new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "KeyScale"), "0"),
            new XElement("property", new XAttribute("dataType", "System.Null"), new XAttribute("name", "Keys"))));
        aggOut.OutputColumns.AddRange([
            MakeAggCol(aggOutRef, "Dept", "wstr", length: 20, aggType: 0, srcLineage: lDept),         // GroupBy = 0
            MakeAggCol(aggOutRef, "SumAmt", "numeric", precision: 18, scale: 2, aggType: 4, srcLineage: lAmt), // Sum = 4 in SSIS XML!
            MakeAggCol(aggOutRef, "CntTag", "ui8", aggType: 1, srcLineage: lTag),                    // Count = 1
            MakeAggCol(aggOutRef, "CntAll", "ui8", aggType: 2, srcLineage: null),                    // CountAll = 2
            MakeAggCol(aggOutRef, "CntDistTag", "ui4", aggType: 3, srcLineage: lTag),                // CountDistinct = 3 (DT_UI4)
            MakeAggCol(aggOutRef, "MinAmt", "numeric", precision: 18, scale: 2, aggType: 6, srcLineage: lAmt), // Minimum = 6
            MakeAggCol(aggOutRef, "MaxAmt", "numeric", precision: 18, scale: 2, aggType: 7, srcLineage: lAmt), // Maximum = 7
        ]);
        agg.Outputs.Add(aggOut);

        var dstAgg = MakeOleDbDestination(df1Ref, "DstAgg", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_Agg]",
        [
            ("Dept", $"{aggOutRef}.Columns[Dept]", "wstr", 20, null, null, null),
            ("SumAmt", $"{aggOutRef}.Columns[SumAmt]", "numeric", null, 18, 2, null),
            ("CntTag", $"{aggOutRef}.Columns[CntTag]", "ui8", null, null, null, null),
            ("CntAll", $"{aggOutRef}.Columns[CntAll]", "ui8", null, null, null, null),
            ("CntDistTag", $"{aggOutRef}.Columns[CntDistTag]", "ui4", null, null, null, null),
            ("MinAmt", $"{aggOutRef}.Columns[MinAmt]", "numeric", null, 18, 2, null),
            ("MaxAmt", $"{aggOutRef}.Columns[MaxAmt]", "numeric", null, 18, 2, null),
        ], keepNulls: true);

        // Branch 3: Diamond Multicast -> Derived("L") & Derived("R") -> Union All -> Dst_DiamondUnion
        var mcDiamond = MakeMulticast(df1Ref, "McDiamond", 2);
        var dcLeft = MakeSimpleDerivedTag(df1Ref, "TagLeft", "\"L\"");
        var dcRight = MakeSimpleDerivedTag(df1Ref, "TagRight", "\"R\"");
        var lTagL = $"{dcLeft.Outputs[0].RefId}.Columns[BranchTag]";
        var lTagR = $"{dcRight.Outputs[0].RefId}.Columns[BranchTag]";

        var uaRef = $@"{df1Ref}\UnionDiamond";
        var uaIn1Ref = $"{uaRef}.Inputs[Union All Input 1]";
        var uaIn2Ref = $"{uaRef}.Inputs[Union All Input 2]";
        var uaOutRef = $"{uaRef}.Outputs[Union All Output 1]";
        var uaOrdOut = $"{uaOutRef}.Columns[OrderId]";
        var uaDeptOut = $"{uaOutRef}.Columns[Dept]";
        var uaTagOut = $"{uaOutRef}.Columns[BranchTag]";
        var ua = new DtsxPipelineComponent
        {
            RefId = uaRef,
            ComponentClassId = "Microsoft.UnionAll",
            Name = "UnionDiamond",
            Version = "1",
        };
        var uaIn1 = new DtsxComponentInput { RefId = uaIn1Ref, Name = "Union All Input 1", HasSideEffects = true };
        uaIn1.InputColumns.AddRange([
            MakeUnionInCol(uaIn1Ref, "OrderId", lOrdId, "i4", uaOrdOut),
            MakeUnionInCol(uaIn1Ref, "Dept", lDept, "wstr", uaDeptOut, length: 20),
            MakeUnionInCol(uaIn1Ref, "BranchTag", lTagL, "wstr", uaTagOut, length: 10),
        ]);
        var uaIn2 = new DtsxComponentInput { RefId = uaIn2Ref, Name = "Union All Input 2", HasSideEffects = true };
        uaIn2.InputColumns.AddRange([
            MakeUnionInCol(uaIn2Ref, "OrderId", lOrdId, "i4", uaOrdOut),
            MakeUnionInCol(uaIn2Ref, "Dept", lDept, "wstr", uaDeptOut, length: 20),
            MakeUnionInCol(uaIn2Ref, "BranchTag", lTagR, "wstr", uaTagOut, length: 10),
        ]);
        var uaIn3 = new DtsxComponentInput
        {
            RefId = $"{uaRef}.Inputs[Union All Input 3]",
            Name = "Union All Input 3",
            HasSideEffects = true,
            UnknownAttributes = { ["dangling"] = "true" },
        };
        ua.Inputs.AddRange([uaIn1, uaIn2, uaIn3]);
        var uaOut = new DtsxComponentOutput { RefId = uaOutRef, Name = "Union All Output 1" };
        uaOut.OutputColumns.AddRange([
            new DtsxPipelineColumn { RefId = uaOrdOut, Name = "OrderId", LineageId = uaOrdOut, DataType = "i4" },
            new DtsxPipelineColumn { RefId = uaDeptOut, Name = "Dept", LineageId = uaDeptOut, DataType = "wstr", Length = 20 },
            new DtsxPipelineColumn { RefId = uaTagOut, Name = "BranchTag", LineageId = uaTagOut, DataType = "wstr", Length = 10 },
        ]);
        ua.Outputs.Add(uaOut);

        var dstDiamond = MakeOleDbDestination(df1Ref, "DstDiamond", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_DiamondUnion]",
        [
            ("OrderId", uaOrdOut, "i4", null, null, null, null),
            ("Dept", uaDeptOut, "wstr", 20, null, null, null),
            ("BranchTag", uaTagOut, "wstr", 10, null, null, null),
        ], keepNulls: true);

        p1.Components.AddRange([srcOrd, mcTop, sort, dstSorted, agg, dstAgg, mcDiamond, dcLeft, dcRight, ua, dstDiamond]);
        p1.Paths.AddRange([
            MakePath(df1Ref, "P1", oOut, mcTop.Inputs[0].RefId),
            MakePath(df1Ref, "P2", mcTop.Outputs[0].RefId, sort.Inputs[0].RefId),
            MakePath(df1Ref, "P3", sOut, dstSorted.Inputs[0].RefId),
            MakePath(df1Ref, "P4", mcTop.Outputs[1].RefId, aggInRef),
            MakePath(df1Ref, "P5", aggOutRef, dstAgg.Inputs[0].RefId),
            MakePath(df1Ref, "P6", mcTop.Outputs[2].RefId, mcDiamond.Inputs[0].RefId),
            MakePath(df1Ref, "P7", mcDiamond.Outputs[0].RefId, dcLeft.Inputs[0].RefId),
            MakePath(df1Ref, "P8", mcDiamond.Outputs[1].RefId, dcRight.Inputs[0].RefId),
            MakePath(df1Ref, "P9", dcLeft.Outputs[0].RefId, uaIn1Ref),
            MakePath(df1Ref, "P10", dcRight.Outputs[0].RefId, uaIn2Ref),
            MakePath(df1Ref, "P11", uaOutRef, dstDiamond.Inputs[0].RefId),
        ]);

        // ---- Data Flow 2: Merge Join (Inner + LeftOuter) ----
        const string df2Ref = @"Package\DF_MergeJoin";
        var p2 = new DtsxDataFlowPipeline { Version = "1" };

        var srcL = MakeOleDbSource(df2Ref, "SrcLeft", "Package.ConnectionManagers[ParityDb]", "SELECT JoinKey, LeftLabel FROM dbo.Src_Left;",
            [ColDef("JoinKey", "i4"), ColDef("LeftLabel", "wstr", length: 30)]);
        var srcR = MakeOleDbSource(df2Ref, "SrcRight", "Package.ConnectionManagers[ParityDb]", "SELECT JoinKey, RightLabel FROM dbo.Src_Right;",
            [ColDef("JoinKey", "i4"), ColDef("RightLabel", "wstr", length: 30)]);

        var sortL = MakeSort(df2Ref, "SortLeft",
        [
            ("JoinKey", $"{srcL.Outputs[0].RefId}.Columns[JoinKey]", "i4", null, null, null, 1),
            ("LeftLabel", $"{srcL.Outputs[0].RefId}.Columns[LeftLabel]", "wstr", 30, null, null, 0),
        ]);
        var sortR = MakeSort(df2Ref, "SortRight",
        [
            ("JoinKey", $"{srcR.Outputs[0].RefId}.Columns[JoinKey]", "i4", null, null, null, 1),
            ("RightLabel", $"{srcR.Outputs[0].RefId}.Columns[RightLabel]", "wstr", 30, null, null, 0),
        ]);
        var mcL = MakeMulticast(df2Ref, "McLeft", 2);
        var mcR = MakeMulticast(df2Ref, "McRight", 2);

        var mjInner = MakeMergeJoin(df2Ref, "MergeJoinInner", joinType: 2,
            leftKeyLin: $"{sortL.Outputs[0].RefId}.Columns[JoinKey]",
            leftLabelLin: $"{sortL.Outputs[0].RefId}.Columns[LeftLabel]",
            rightKeyLin: $"{sortR.Outputs[0].RefId}.Columns[JoinKey]",
            rightLabelLin: $"{sortR.Outputs[0].RefId}.Columns[RightLabel]");
        var mjLeft = MakeMergeJoin(df2Ref, "MergeJoinLeft", joinType: 1,
            leftKeyLin: $"{sortL.Outputs[0].RefId}.Columns[JoinKey]",
            leftLabelLin: $"{sortL.Outputs[0].RefId}.Columns[LeftLabel]",
            rightKeyLin: $"{sortR.Outputs[0].RefId}.Columns[JoinKey]",
            rightLabelLin: $"{sortR.Outputs[0].RefId}.Columns[RightLabel]");

        var dstInner = MakeOleDbDestination(df2Ref, "DstInner", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_MergeInner]",
        [
            ("JoinKey", $"{mjInner.Outputs[0].RefId}.Columns[JoinKey]", "i4", null, null, null, null),
            ("LeftLabel", $"{mjInner.Outputs[0].RefId}.Columns[LeftLabel]", "wstr", 30, null, null, null),
            ("RightLabel", $"{mjInner.Outputs[0].RefId}.Columns[RightLabel]", "wstr", 30, null, null, null),
        ], keepNulls: true);
        var dstLeft = MakeOleDbDestination(df2Ref, "DstLeft", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_MergeLeft]",
        [
            ("JoinKey", $"{mjLeft.Outputs[0].RefId}.Columns[JoinKey]", "i4", null, null, null, null),
            ("LeftLabel", $"{mjLeft.Outputs[0].RefId}.Columns[LeftLabel]", "wstr", 30, null, null, null),
            ("RightLabel", $"{mjLeft.Outputs[0].RefId}.Columns[RightLabel]", "wstr", 30, null, null, null),
        ], keepNulls: true);

        p2.Components.AddRange([srcL, srcR, sortL, sortR, mcL, mcR, mjInner, mjLeft, dstInner, dstLeft]);
        p2.Paths.AddRange([
            MakePath(df2Ref, "M1", srcL.Outputs[0].RefId, sortL.Inputs[0].RefId),
            MakePath(df2Ref, "M2", srcR.Outputs[0].RefId, sortR.Inputs[0].RefId),
            MakePath(df2Ref, "M3", sortL.Outputs[0].RefId, mcL.Inputs[0].RefId),
            MakePath(df2Ref, "M4", sortR.Outputs[0].RefId, mcR.Inputs[0].RefId),
            MakePath(df2Ref, "M5", mcL.Outputs[0].RefId, mjInner.Inputs[0].RefId),
            MakePath(df2Ref, "M6", mcR.Outputs[0].RefId, mjInner.Inputs[1].RefId),
            MakePath(df2Ref, "M7", mcL.Outputs[1].RefId, mjLeft.Inputs[0].RefId),
            MakePath(df2Ref, "M8", mcR.Outputs[1].RefId, mjLeft.Inputs[1].RefId),
            MakePath(df2Ref, "M9", mjInner.Outputs[0].RefId, dstInner.Inputs[0].RefId),
            MakePath(df2Ref, "M10", mjLeft.Outputs[0].RefId, dstLeft.Inputs[0].RefId),
        ]);

        var dft1 = new DtsxExecutable
        {
            RefId = df1Ref,
            ObjectName = "DF_SortAggDiamond",
            DtsId = NewGuid(),
            CreationName = "Microsoft.Pipeline",
            ExecutableType = "Microsoft.Pipeline",
            DataFlow = p1,
        };
        var dft2 = new DtsxExecutable
        {
            RefId = df2Ref,
            ObjectName = "DF_MergeJoin",
            DtsId = NewGuid(),
            CreationName = "Microsoft.Pipeline",
            ExecutableType = "Microsoft.Pipeline",
            DataFlow = p2,
        };

        pkg.Executables.AddRange([dft1, dft2]);
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C1", dft1.RefId, dft2.RefId, value: 0));
        return pkg;
    }

    private static DtsxPackage BuildLookupAndErrorRedirectPackage(string oleDbConnStr)
    {
        var pkg = NewPackage("LookupAndErrorRedirectParity");
        var connId = NewGuid();
        pkg.ConnectionManagers.Add(MakeOleDbConnection("ParityDb", connId, oleDbConnStr));

        // DF 1: Lookup FullCache (CacheType=0, NoMatchBehavior=1 RedirectToNoMatch)
        const string df1Ref = @"Package\DF_LookupFull";
        var p1 = new DtsxDataFlowPipeline { Version = "1" };
        var src1 = MakeOleDbSource(df1Ref, "SrcLkp1", "Package.ConnectionManagers[ParityDb]", "SELECT RowId, Code FROM dbo.Src_Lookup ORDER BY RowId;",
            [ColDef("RowId", "i4"), ColDef("Code", "wstr", length: 20)]);
        var s1Out = src1.Outputs[0].RefId;
        var lkpFull = MakeLookup(df1Ref, "LkpFullCache", "Package.ConnectionManagers[ParityDb]",
            cacheType: 0, noMatchBehavior: 1, errorRowDisp: "FailComponent",
            codeLineage: $"{s1Out}.Columns[Code]",
            sqlCommand: "SELECT Code, Score FROM dbo.Ref_Codes",
            sqlCommandParam: "SELECT * FROM (SELECT Code, Score FROM dbo.Ref_Codes) [refTable] WHERE [refTable].[Code] = ?");
        var dstFM = MakeOleDbDestination(df1Ref, "DstFullMatch", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_LkpFull_Match]",
        [
            ("RowId", $"{s1Out}.Columns[RowId]", "i4", null, null, null, null),
            ("Code", $"{s1Out}.Columns[Code]", "wstr", 20, null, null, null),
            ("Score", $"{lkpFull.Outputs[0].RefId}.Columns[Score]", "i4", null, null, null, null),
        ], keepNulls: true);
        var dstFNM = MakeOleDbDestination(df1Ref, "DstFullNoMatch", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_LkpFull_NoMatch]",
        [
            ("RowId", $"{s1Out}.Columns[RowId]", "i4", null, null, null, null),
            ("Code", $"{s1Out}.Columns[Code]", "wstr", 20, null, null, null),
        ], keepNulls: true);

        p1.Components.AddRange([src1, lkpFull, dstFM, dstFNM]);
        p1.Paths.AddRange([
            MakePath(df1Ref, "P1", s1Out, lkpFull.Inputs[0].RefId),
            MakePath(df1Ref, "P2", lkpFull.Outputs[0].RefId, dstFM.Inputs[0].RefId),
            MakePath(df1Ref, "P3", lkpFull.Outputs[1].RefId, dstFNM.Inputs[0].RefId),
        ]);

        // DF 2: Lookup NoCache (CacheType=2, NoMatchBehavior=0 + RD_RedirectRow)
        const string df2Ref = @"Package\DF_LookupNoCache";
        var p2 = new DtsxDataFlowPipeline { Version = "1" };
        var src2 = MakeOleDbSource(df2Ref, "SrcLkp2", "Package.ConnectionManagers[ParityDb]", "SELECT RowId, Code FROM dbo.Src_Lookup ORDER BY RowId;",
            [ColDef("RowId", "i4"), ColDef("Code", "wstr", length: 20)]);
        var s2Out = src2.Outputs[0].RefId;
        var lkpNoCache = MakeLookup(df2Ref, "LkpNoCache", "Package.ConnectionManagers[ParityDb]",
            cacheType: 2, noMatchBehavior: 0, errorRowDisp: "RedirectRow",
            codeLineage: $"{s2Out}.Columns[Code]",
            sqlCommand: "SELECT Code, Score FROM dbo.Ref_Codes",
            sqlCommandParam: "SELECT * FROM (SELECT Code, Score FROM dbo.Ref_Codes) [refTable] WHERE [refTable].[Code] = ?");
        var dstNCM = MakeOleDbDestination(df2Ref, "DstNoCacheMatch", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_LkpNoCache_Match]",
        [
            ("RowId", $"{s2Out}.Columns[RowId]", "i4", null, null, null, null),
            ("Code", $"{s2Out}.Columns[Code]", "wstr", 20, null, null, null),
            ("Score", $"{lkpNoCache.Outputs[0].RefId}.Columns[Score]", "i4", null, null, null, null),
        ], keepNulls: true);
        var lkpErrRef = lkpNoCache.Outputs[2].RefId;
        var dstNCE = MakeOleDbDestination(df2Ref, "DstNoCacheErr", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_LkpNoCache_Err]",
        [
            ("RowId", $"{s2Out}.Columns[RowId]", "i4", null, null, null, null),
            ("Code", $"{s2Out}.Columns[Code]", "wstr", 20, null, null, null),
            ("ErrorCode", $"{lkpErrRef}.Columns[ErrorCode]", "i4", null, null, null, null),
            ("ErrorColumn", $"{lkpErrRef}.Columns[ErrorColumn]", "i4", null, null, null, null),
        ], keepNulls: true);

        p2.Components.AddRange([src2, lkpNoCache, dstNCM, dstNCE]);
        p2.Paths.AddRange([
            MakePath(df2Ref, "P1", s2Out, lkpNoCache.Inputs[0].RefId),
            MakePath(df2Ref, "P2", lkpNoCache.Outputs[0].RefId, dstNCM.Inputs[0].RefId),
            MakePath(df2Ref, "P3", lkpErrRef, dstNCE.Inputs[0].RefId),
        ]);

        // DF 3: Data Conversion RD_RedirectRow
        const string df3Ref = @"Package\DF_ConvRedirect";
        var p3 = new DtsxDataFlowPipeline { Version = "1" };
        var src3 = MakeOleDbSource(df3Ref, "SrcBadConv", "Package.ConnectionManagers[ParityDb]", "SELECT Id, RawNum FROM dbo.Src_BadConv ORDER BY Id;",
            [ColDef("Id", "i4"), ColDef("RawNum", "wstr", length: 40)]);
        var s3Out = src3.Outputs[0].RefId;
        var s3IdLin = $"{s3Out}.Columns[Id]";
        var s3RawLin = $"{s3Out}.Columns[RawNum]";

        var dcRef = $@"{df3Ref}\ConvToInt";
        var dcInRef = $"{dcRef}.Inputs[Data Conversion Input]";
        var dcOutRef = $"{dcRef}.Outputs[Data Conversion Output]";
        var dcErrRef = $"{dcRef}.Outputs[Data Conversion Error Output]";
        var conv = new DtsxPipelineComponent
        {
            RefId = dcRef,
            ComponentClassId = "Microsoft.DataConvert",
            Name = "ConvToInt",
            Version = "0",
            UnknownAttributes = { ["usesDispositions"] = "true" },
        };
        var convIn = new DtsxComponentInput { RefId = dcInRef, Name = "Data Conversion Input" };
        convIn.InputColumns.Add(MakeInputCol(dcInRef, "RawNum", s3RawLin, "wstr", length: 40));
        conv.Inputs.Add(convIn);
        var convOut = new DtsxComponentOutput { RefId = dcOutRef, Name = "Data Conversion Output", SynchronousInputId = dcInRef, ExclusionGroup = 1 };
        var parsedLin = $"{dcOutRef}.Columns[ParsedNum]";
        convOut.OutputColumns.Add(new DtsxPipelineColumn
        {
            RefId = parsedLin,
            Name = "ParsedNum",
            LineageId = parsedLin,
            DataType = "i4",
            UnknownAttributes =
            {
                ["errorOrTruncationOperation"] = "Conversion",
                ["errorRowDisposition"] = "RedirectRow",
                ["truncationRowDisposition"] = "RedirectRow",
            },
            UnknownElements =
            {
                new XElement("properties",
                    new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "SourceInputColumnLineageID"), $"#{{{s3RawLin}}}"),
                    new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "FastParse"), "false")),
            },
        });
        conv.Outputs.Add(convOut);
        conv.Outputs.Add(MakeSyncErrorOut(dcErrRef, "Data Conversion Error Output", dcInRef));

        var dstGood = MakeOleDbDestination(df3Ref, "DstConvGood", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_Conv_Good]",
        [
            ("Id", s3IdLin, "i4", null, null, null, null),
            ("ParsedNum", parsedLin, "i4", null, null, null, null),
        ], keepNulls: true);
        var dstErr = MakeOleDbDestination(df3Ref, "DstConvErr", "Package.ConnectionManagers[ParityDb]", "[dbo].[Dst_Conv_Err]",
        [
            ("Id", s3IdLin, "i4", null, null, null, null),
            ("RawNum", s3RawLin, "wstr", 40, null, null, null),
            ("ErrorCode", $"{dcErrRef}.Columns[ErrorCode]", "i4", null, null, null, null),
            ("ErrorColumn", $"{dcErrRef}.Columns[ErrorColumn]", "i4", null, null, null, null),
        ], keepNulls: true);

        p3.Components.AddRange([src3, conv, dstGood, dstErr]);
        p3.Paths.AddRange([
            MakePath(df3Ref, "P1", s3Out, dcInRef),
            MakePath(df3Ref, "P2", dcOutRef, dstGood.Inputs[0].RefId),
            MakePath(df3Ref, "P3", dcErrRef, dstErr.Inputs[0].RefId),
        ]);

        var e1 = new DtsxExecutable { RefId = df1Ref, ObjectName = "DF_LookupFull", DtsId = NewGuid(), CreationName = "Microsoft.Pipeline", ExecutableType = "Microsoft.Pipeline", DataFlow = p1 };
        var e2 = new DtsxExecutable { RefId = df2Ref, ObjectName = "DF_LookupNoCache", DtsId = NewGuid(), CreationName = "Microsoft.Pipeline", ExecutableType = "Microsoft.Pipeline", DataFlow = p2 };
        var e3 = new DtsxExecutable { RefId = df3Ref, ObjectName = "DF_ConvRedirect", DtsId = NewGuid(), CreationName = "Microsoft.Pipeline", ExecutableType = "Microsoft.Pipeline", DataFlow = p3 };
        pkg.Executables.AddRange([e1, e2, e3]);
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C1", e1.RefId, e2.RefId, value: 0));
        pkg.PrecedenceConstraints.Add(MakeConstraint("Package", "C2", e2.RefId, e3.RefId, value: 0));
        return pkg;
    }

    private static DtsxPackage BuildFlatFileCp1252ParityPackage(string inFilePath, string outFilePath, string outEscapedFilePath)
    {
        var pkg = NewPackage("FlatFileCp1252Parity");
        var inConnId = NewGuid();
        var outConnId = NewGuid();
        var outEscConnId = NewGuid();

        pkg.ConnectionManagers.Add(MakeFlatFileConnection(
            "InCp1252", inConnId, inFilePath, codePage: 1252, textQualifier: "\"", columnNamesInFirstRow: true,
            [
                ("Id", 3, 0, false),
                ("TextVal", 129, 100, true),
                ("Note", 129, 100, true),
            ]));
        pkg.ConnectionManagers.Add(MakeFlatFileConnection(
            "OutCp1252", outConnId, outFilePath, codePage: 1252, textQualifier: "\"", columnNamesInFirstRow: true,
            [
                ("Id", 3, 0, false),
                ("TextVal", 129, 100, true),
                ("Note", 129, 100, true),
                ("Tag", 129, 20, true),
            ]));
        pkg.ConnectionManagers.Add(MakeFlatFileConnection(
            "OutCp1252Escaped", outEscConnId, outEscapedFilePath, codePage: 1252, textQualifier: "\"", columnNamesInFirstRow: true,
            [
                ("Id", 3, 0, false),
                ("TextVal", 129, 100, true),
                ("Note", 129, 100, true),
                ("Tag", 129, 20, true),
            ]));

        const string dfRef = @"Package\DF_FlatFile1252";
        var pipe = new DtsxDataFlowPipeline { Version = "1" };

        var src = MakeFlatFileSource(dfRef, "FfSrc", "Package.ConnectionManagers[InCp1252]", codePage: 1252, retainNulls: false,
            [
                ColDef("Id", "i4"),
                ColDef("TextVal", "str", length: 100, codePage: 1252),
                ColDef("Note", "str", length: 100, codePage: 1252),
            ]);
        var sOut = src.Outputs[0].RefId;
        var lId = $"{sOut}.Columns[Id]";
        var lText = $"{sOut}.Columns[TextVal]";
        var lNote = $"{sOut}.Columns[Note]";

        // Derived Column adding a CP1252 Tag with € and é
        var dcRef = $@"{dfRef}\AddTag";
        var dcInRef = $"{dcRef}.Inputs[Derived Column Input]";
        var dcOutRef = $"{dcRef}.Outputs[Derived Column Output]";
        var dcErrRef = $"{dcRef}.Outputs[Derived Column Error Output]";
        var dc = new DtsxPipelineComponent
        {
            RefId = dcRef,
            ComponentClassId = "Microsoft.DerivedColumn",
            Name = "AddTag",
            Version = "0",
            UnknownAttributes = { ["usesDispositions"] = "true" },
        };
        dc.Inputs.Add(new DtsxComponentInput { RefId = dcInRef, Name = "Derived Column Input" });
        var dcOut = new DtsxComponentOutput { RefId = dcOutRef, Name = "Derived Column Output", SynchronousInputId = dcInRef, ExclusionGroup = 1 };
        var lTag = $"{dcOutRef}.Columns[Tag]";
        dcOut.OutputColumns.Add(MakeDerivedCol(dcOutRef, "Tag", "str", length: 20, codePage: 1252,
            expr: "(DT_STR, 20, 1252) \"café€\"",
            friendlyExpr: "(DT_STR, 20, 1252) \"café€\""));
        dc.Outputs.AddRange([dcOut, MakeSyncErrorOut(dcErrRef, "Derived Column Error Output", dcInRef)]);

        var mc = MakeMulticast(dfRef, "McFf", 2);
        var dst = MakeFlatFileDestination(dfRef, "FfDst", "Package.ConnectionManagers[OutCp1252]",
        [
            ("Id", lId, "i4", null, null),
            ("TextVal", lText, "str", 100, 1252),
            ("Note", lNote, "str", 100, 1252),
            ("Tag", lTag, "str", 20, 1252),
        ], escapeQualifier: false);
        var dstEscaped = MakeFlatFileDestination(dfRef, "FfDstEscaped", "Package.ConnectionManagers[OutCp1252Escaped]",
        [
            ("Id", lId, "i4", null, null),
            ("TextVal", lText, "str", 100, 1252),
            ("Note", lNote, "str", 100, 1252),
            ("Tag", lTag, "str", 20, 1252),
        ], escapeQualifier: true);

        pipe.Components.AddRange([src, dc, mc, dst, dstEscaped]);
        pipe.Paths.AddRange([
            MakePath(dfRef, "P1", sOut, dcInRef),
            MakePath(dfRef, "P2", dcOutRef, mc.Inputs[0].RefId),
            MakePath(dfRef, "P3", mc.Outputs[0].RefId, dst.Inputs[0].RefId),
            MakePath(dfRef, "P4", mc.Outputs[1].RefId, dstEscaped.Inputs[0].RefId),
        ]);

        pkg.Executables.Add(new DtsxExecutable
        {
            RefId = dfRef,
            ObjectName = "DF_FlatFile1252",
            DtsId = NewGuid(),
            CreationName = "Microsoft.Pipeline",
            ExecutableType = "Microsoft.Pipeline",
            DataFlow = pipe,
        });
        return pkg;
    }

    private static DtsxPackage BuildOfflineSpillAndDiamondPackage(string inFile, string sortedOut, string aggOut, string diamondOut)
    {
        var pkg = NewPackage("OfflineSpillDiamondParity");
        pkg.ConnectionManagers.Add(MakeFlatFileConnection("InOrders", NewGuid(), inFile, 1252, "", true,
            [("OrderId", 3, 0, false), ("Dept", 129, 20, false), ("Amount", 3, 0, false), ("Tag", 129, 20, false)]));
        pkg.ConnectionManagers.Add(MakeFlatFileConnection("OutSorted", NewGuid(), sortedOut, 1252, "", true,
            [("OrderId", 3, 0, false), ("Dept", 129, 20, false), ("Amount", 3, 0, false), ("Tag", 129, 20, false)]));
        pkg.ConnectionManagers.Add(MakeFlatFileConnection("OutAgg", NewGuid(), aggOut, 1252, "", true,
            [("Dept", 129, 20, false), ("SumAmt", 20, 0, false), ("CntAll", 21, 0, false)]));
        pkg.ConnectionManagers.Add(MakeFlatFileConnection("OutDiamond", NewGuid(), diamondOut, 1252, "", true,
            [("OrderId", 3, 0, false), ("Dept", 129, 20, false), ("BranchTag", 130, 10, false)]));

        const string dfRef = @"Package\DF_OfflineSpill";
        var pipe = new DtsxDataFlowPipeline { Version = "1", DefaultBufferMaxRows = 40 };

        var src = MakeFlatFileSource(dfRef, "FfSrc", "Package.ConnectionManagers[InOrders]", 1252, retainNulls: true,
            [ColDef("OrderId", "i4"), ColDef("Dept", "str", length: 20, codePage: 1252), ColDef("Amount", "i4"), ColDef("Tag", "str", length: 20, codePage: 1252)]);
        var sOut = src.Outputs[0].RefId;
        var lOrd = $"{sOut}.Columns[OrderId]";
        var lDept = $"{sOut}.Columns[Dept]";
        var lAmt = $"{sOut}.Columns[Amount]";
        var lTag = $"{sOut}.Columns[Tag]";

        var mc = MakeMulticast(dfRef, "Mc", 3);
        var sort = MakeSort(dfRef, "SortSpill",
        [
            ("OrderId", lOrd, "i4", null, null, null, 2),
            ("Dept", lDept, "str", 20, null, null, 1),
            ("Amount", lAmt, "i4", null, null, null, 0),
            ("Tag", lTag, "str", 20, null, null, 0),
        ]);
        var dstSort = MakeFlatFileDestination(dfRef, "DstSorted", "Package.ConnectionManagers[OutSorted]",
        [
            ("OrderId", $"{sort.Outputs[0].RefId}.Columns[OrderId]", "i4", null, null),
            ("Dept", $"{sort.Outputs[0].RefId}.Columns[Dept]", "str", 20, 1252),
            ("Amount", $"{sort.Outputs[0].RefId}.Columns[Amount]", "i4", null, null),
            ("Tag", $"{sort.Outputs[0].RefId}.Columns[Tag]", "str", 20, 1252),
        ]);

        var aggRef = $@"{dfRef}\AggSpill";
        var aggInRef = $"{aggRef}.Inputs[Aggregate Input 1]";
        var aggOutRef = $"{aggRef}.Outputs[Aggregate Output 1]";
        var agg = new DtsxPipelineComponent { RefId = aggRef, ComponentClassId = "Microsoft.Aggregate", Name = "AggSpill", Version = "3" };
        var aggIn = new DtsxComponentInput { RefId = aggInRef, Name = "Aggregate Input 1" };
        aggIn.InputColumns.AddRange([MakeInputCol(aggInRef, "Dept", lDept, "str", length: 20, codePage: 1252), MakeInputCol(aggInRef, "Amount", lAmt, "i4")]);
        agg.Inputs.Add(aggIn);
        var aggOutComp = new DtsxComponentOutput { RefId = aggOutRef, Name = "Aggregate Output 1" };
        aggOutComp.OutputColumns.AddRange([
            MakeAggCol(aggOutRef, "Dept", "str", length: 20, codePage: 1252, aggType: 0, srcLineage: lDept),
            MakeAggCol(aggOutRef, "SumAmt", "i8", aggType: 4, srcLineage: lAmt),
            MakeAggCol(aggOutRef, "CntAll", "ui8", aggType: 2, srcLineage: null),
        ]);
        agg.Outputs.Add(aggOutComp);
        var dstAgg = MakeFlatFileDestination(dfRef, "DstAgg", "Package.ConnectionManagers[OutAgg]",
        [
            ("Dept", $"{aggOutRef}.Columns[Dept]", "str", 20, 1252),
            ("SumAmt", $"{aggOutRef}.Columns[SumAmt]", "i8", null, null),
            ("CntAll", $"{aggOutRef}.Columns[CntAll]", "ui8", null, null),
        ]);

        var mc2 = MakeMulticast(dfRef, "McDiamond", 2);
        var dcL = MakeSimpleDerivedTag(dfRef, "TagL", "\"L\"");
        var dcR = MakeSimpleDerivedTag(dfRef, "TagR", "\"R\"");
        var uaRef = $@"{dfRef}\UnionAll";
        var uaIn1Ref = $"{uaRef}.Inputs[Union All Input 1]";
        var uaIn2Ref = $"{uaRef}.Inputs[Union All Input 2]";
        var uaOutRef = $"{uaRef}.Outputs[Union All Output 1]";
        var uaOrdOut = $"{uaOutRef}.Columns[OrderId]";
        var uaDeptOut = $"{uaOutRef}.Columns[Dept]";
        var uaTagOut = $"{uaOutRef}.Columns[BranchTag]";
        var ua = new DtsxPipelineComponent { RefId = uaRef, ComponentClassId = "Microsoft.UnionAll", Name = "UnionAll", Version = "1" };
        var uaIn1 = new DtsxComponentInput { RefId = uaIn1Ref, Name = "Union All Input 1" };
        uaIn1.InputColumns.AddRange([
            MakeUnionInCol(uaIn1Ref, "OrderId", lOrd, "i4", uaOrdOut),
            MakeUnionInCol(uaIn1Ref, "Dept", lDept, "str", uaDeptOut, length: 20, codePage: 1252),
            MakeUnionInCol(uaIn1Ref, "BranchTag", $"{dcL.Outputs[0].RefId}.Columns[BranchTag]", "wstr", uaTagOut, length: 10),
        ]);
        var uaIn2 = new DtsxComponentInput { RefId = uaIn2Ref, Name = "Union All Input 2" };
        uaIn2.InputColumns.AddRange([
            MakeUnionInCol(uaIn2Ref, "OrderId", lOrd, "i4", uaOrdOut),
            MakeUnionInCol(uaIn2Ref, "Dept", lDept, "str", uaDeptOut, length: 20, codePage: 1252),
            MakeUnionInCol(uaIn2Ref, "BranchTag", $"{dcR.Outputs[0].RefId}.Columns[BranchTag]", "wstr", uaTagOut, length: 10),
        ]);
        ua.Inputs.AddRange([uaIn1, uaIn2]);
        var uaOut = new DtsxComponentOutput { RefId = uaOutRef, Name = "Union All Output 1" };
        uaOut.OutputColumns.AddRange([
            new DtsxPipelineColumn { RefId = uaOrdOut, Name = "OrderId", LineageId = uaOrdOut, DataType = "i4" },
            new DtsxPipelineColumn { RefId = uaDeptOut, Name = "Dept", LineageId = uaDeptOut, DataType = "str", Length = 20, CodePage = 1252 },
            new DtsxPipelineColumn { RefId = uaTagOut, Name = "BranchTag", LineageId = uaTagOut, DataType = "wstr", Length = 10 },
        ]);
        ua.Outputs.Add(uaOut);
        var dstDiamond = MakeFlatFileDestination(dfRef, "DstDiamond", "Package.ConnectionManagers[OutDiamond]",
        [
            ("OrderId", uaOrdOut, "i4", null, null),
            ("Dept", uaDeptOut, "str", 20, 1252),
            ("BranchTag", uaTagOut, "wstr", 10, null),
        ]);

        pipe.Components.AddRange([src, mc, sort, dstSort, agg, dstAgg, mc2, dcL, dcR, ua, dstDiamond]);
        pipe.Paths.AddRange([
            MakePath(dfRef, "P1", sOut, mc.Inputs[0].RefId),
            MakePath(dfRef, "P2", mc.Outputs[0].RefId, sort.Inputs[0].RefId),
            MakePath(dfRef, "P3", sort.Outputs[0].RefId, dstSort.Inputs[0].RefId),
            MakePath(dfRef, "P4", mc.Outputs[1].RefId, aggInRef),
            MakePath(dfRef, "P5", aggOutRef, dstAgg.Inputs[0].RefId),
            MakePath(dfRef, "P6", mc.Outputs[2].RefId, mc2.Inputs[0].RefId),
            MakePath(dfRef, "P7", mc2.Outputs[0].RefId, dcL.Inputs[0].RefId),
            MakePath(dfRef, "P8", mc2.Outputs[1].RefId, dcR.Inputs[0].RefId),
            MakePath(dfRef, "P9", dcL.Outputs[0].RefId, uaIn1Ref),
            MakePath(dfRef, "P10", dcR.Outputs[0].RefId, uaIn2Ref),
            MakePath(dfRef, "P11", uaOutRef, dstDiamond.Inputs[0].RefId),
        ]);

        pkg.Executables.Add(new DtsxExecutable
        {
            RefId = dfRef,
            ObjectName = "DF_OfflineSpill",
            DtsId = NewGuid(),
            CreationName = "Microsoft.Pipeline",
            ExecutableType = "Microsoft.Pipeline",
            DataFlow = pipe,
        });
        return pkg;
    }

    // -------------------------------------------------------------------------
    // Format-8 XML Component / Task Builders
    // -------------------------------------------------------------------------

    private sealed record SimpleColDef(string Name, string DataType, int? Length, int? Precision, int? Scale, int? CodePage);
    private static SimpleColDef ColDef(string name, string dataType, int? length = null, int? precision = null, int? scale = null, int? codePage = null) =>
        new(name, dataType, length, precision, scale, codePage);

    private static string NewGuid() => "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";

    private static DtsxPackage NewPackage(string name, int maxErrors = 1)
    {
        var pkg = new DtsxPackage
        {
            ObjectName = name,
            DtsId = NewGuid(),
            VersionGuid = NewGuid(),
            LocaleId = 1033,
            ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
            PackageFormatVersion = 8,
        };
        if (maxErrors != 1)
        {
            pkg.UnknownAttributes[SsisNamespaces.Dts + "MaxErrorCount"] = maxErrors.ToString(CultureInfo.InvariantCulture);
        }
        return pkg;
    }

    private static DtsxVariable MakeObjectVar(string name, string ns = "User")
    {
        var soapEnv = XElement.Parse(
            """<SOAP-ENV:Envelope xmlns:clr="http://schemas.microsoft.com/soap/encoding/clr/1.0" xmlns:SOAP-ENC="http://schemas.xmlsoap.org/soap/encoding/" xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" SOAP-ENV:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><SOAP-ENV:Body><xsd:anyType id="ref-1"></xsd:anyType></SOAP-ENV:Body></SOAP-ENV:Envelope>""");
        return new DtsxVariable
        {
            DtsId = NewGuid(),
            RefId = $"Package.Variables[{ns}::{name}]",
            Namespace = ns,
            ObjectName = name,
            DataType = 13,
            DataSubType = "ManagedSerializable",
            Value = string.Empty,
            RawEncryptedElement = soapEnv,
        };
    }

    private static DtsxVariable MakeVar(string name, int dataType, string value, string ns = "User") => new()
    {
        DtsId = NewGuid(),
        RefId = $"Package.Variables[{ns}::{name}]",
        Namespace = ns,
        ObjectName = name,
        DataType = dataType,
        Value = value,
    };

    private static ConnectionManagerDocument MakeOleDbConnection(string name, string dtsId, string connStr)
    {
        var dts = SsisNamespaces.Dts;
        return new ConnectionManagerDocument
        {
            ObjectName = name,
            DtsId = dtsId,
            RefId = $"Package.ConnectionManagers[{name}]",
            CreationName = "OLEDB",
            ConnectionString = connStr,
            RawObjectData = new XElement(dts + "ObjectData",
                new XElement(dts + "ConnectionManager",
                    new XAttribute(dts + "ConnectRetryCount", "1"),
                    new XAttribute(dts + "ConnectRetryInterval", "5"),
                    new XAttribute(dts + "ConnectionString", connStr))),
        };
    }

    private static ConnectionManagerDocument MakeFlatFileConnection(
        string name,
        string dtsId,
        string filePath,
        int codePage,
        string textQualifier,
        bool columnNamesInFirstRow,
        (string Name, int DtsType, int MaxWidth, bool TextQualified)[] columns)
    {
        var dts = SsisNamespaces.Dts;
        var colsEl = new XElement(dts + "FlatFileColumns");
        for (var i = 0; i < columns.Length; i++)
        {
            var (colName, dtsType, maxW, qualified) = columns[i];
            var delim = i == columns.Length - 1 ? "_x000D__x000A_" : "_x002C_";
            var colEl = new XElement(dts + "FlatFileColumn",
                new XAttribute(dts + "ColumnType", "Delimited"),
                new XAttribute(dts + "ColumnDelimiter", delim),
                new XAttribute(dts + "DataType", dtsType.ToString(CultureInfo.InvariantCulture)),
                new XAttribute(dts + "TextQualified", qualified ? "True" : "False"),
                new XAttribute(dts + "ObjectName", colName),
                new XAttribute(dts + "DTSID", NewGuid()),
                new XAttribute(dts + "CreationName", string.Empty));
            if (maxW > 0)
            {
                colEl.Add(new XAttribute(dts + "MaximumWidth", maxW.ToString(CultureInfo.InvariantCulture)));
            }
            colsEl.Add(colEl);
        }

        var tqEncoded = string.IsNullOrEmpty(textQualifier)
            ? "_x003C_none_x003E_"
            : textQualifier == "\"" ? "_x0022_" : textQualifier;

        var inner = new XElement(dts + "ConnectionManager",
            new XAttribute(dts + "Format", "Delimited"),
            new XAttribute(dts + "LocaleID", "1033"),
            new XAttribute(dts + "HeaderRowDelimiter", "_x000D__x000A_"),
            new XAttribute(dts + "ColumnNamesInFirstDataRow", columnNamesInFirstRow ? "True" : "False"),
            new XAttribute(dts + "RowDelimiter", string.Empty),
            new XAttribute(dts + "TextQualifier", tqEncoded),
            new XAttribute(dts + "CodePage", codePage.ToString(CultureInfo.InvariantCulture)),
            new XAttribute(dts + "ConnectionString", filePath),
            colsEl);

        return new ConnectionManagerDocument
        {
            ObjectName = name,
            DtsId = dtsId,
            RefId = $"Package.ConnectionManagers[{name}]",
            CreationName = "FLATFILE",
            ConnectionString = filePath,
            RawObjectData = new XElement(dts + "ObjectData", inner),
        };
    }

    private static DtsxExecutable MakeExprTask(string refId, string name, string expression)
    {
        var dts = SsisNamespaces.Dts;
        return new DtsxExecutable
        {
            RefId = refId,
            ObjectName = name,
            DtsId = NewGuid(),
            CreationName = "Microsoft.ExpressionTask",
            ExecutableType = "Microsoft.ExpressionTask",
            RawObjectData = new XElement(dts + "ObjectData",
                new XElement(ExprTaskNs + "ExpressionTask",
                    new XAttribute("Expression", expression))),
        };
    }

    private static DtsxExecutable MakeExecuteSqlTask(
        string refId,
        string name,
        string connId,
        string sql,
        string resultType,
        (string ParamName, string VarName, string Direction, int DataType, int Size)[]? parameters = null,
        (string ResultName, string VarName)[]? results = null)
    {
        var dts = SsisNamespaces.Dts;
        var sqlData = new XElement(SqlTaskNs + "SqlTaskData",
            new XAttribute(XNamespace.Xmlns + "SQLTask", SqlTaskNs.NamespaceName),
            new XAttribute(SqlTaskNs + "Connection", connId),
            new XAttribute(SqlTaskNs + "SqlStatementSource", sql),
            new XAttribute(SqlTaskNs + "ResultType", resultType));

        if (parameters is not null)
        {
            foreach (var (pName, varName, dir, dt, size) in parameters)
            {
                sqlData.Add(new XElement(SqlTaskNs + "ParameterBinding",
                    new XAttribute(SqlTaskNs + "ParameterName", pName),
                    new XAttribute(SqlTaskNs + "DtsVariableName", varName),
                    new XAttribute(SqlTaskNs + "ParameterDirection", dir),
                    new XAttribute(SqlTaskNs + "DataType", dt.ToString(CultureInfo.InvariantCulture)),
                    new XAttribute(SqlTaskNs + "ParameterSize", size.ToString(CultureInfo.InvariantCulture))));
            }
        }

        if (results is not null)
        {
            foreach (var (rName, varName) in results)
            {
                sqlData.Add(new XElement(SqlTaskNs + "ResultBinding",
                    new XAttribute(SqlTaskNs + "ResultName", rName),
                    new XAttribute(SqlTaskNs + "DtsVariableName", varName)));
            }
        }

        return new DtsxExecutable
        {
            RefId = refId,
            ObjectName = name,
            DtsId = NewGuid(),
            CreationName = "Microsoft.ExecuteSQLTask",
            ExecutableType = "Microsoft.ExecuteSQLTask",
            RawObjectData = new XElement(dts + "ObjectData", sqlData),
        };
    }

    private static DtsxEventHandler MakeOnErrorHandler(string parentRefId, bool propagate, string exprTaskName, string expression)
    {
        var ehRef = $"{parentRefId}.EventHandlers[OnError]";
        var eh = new DtsxEventHandler
        {
            RefId = ehRef,
            DtsId = NewGuid(),
            EventName = "OnError",
            CreationName = "OnError",
            EventId = "0",
        };
        if (!propagate)
        {
            eh.Variables.Add(new DtsxVariable
            {
                DtsId = NewGuid(),
                RefId = $"{ehRef}.Variables[System::Propagate]",
                Namespace = "System",
                ObjectName = "Propagate",
                DataType = 11,
                Value = "0",
            });
        }
        eh.Executables.Add(MakeExprTask($@"{ehRef}\{exprTaskName}", exprTaskName, expression));
        return eh;
    }

    private static DtsxExecutable MakeForLoop(string refId, string name, string initExpr, string evalExpr, string assignExpr, DtsxExecutable body)
    {
        var loop = new DtsxExecutable
        {
            RefId = refId,
            ObjectName = name,
            DtsId = NewGuid(),
            CreationName = "STOCK:FORLOOP",
            ExecutableType = "STOCK:FORLOOP",
            UnknownAttributes =
            {
                [SsisNamespaces.Dts + "InitExpression"] = initExpr,
                [SsisNamespaces.Dts + "EvalExpression"] = evalExpr,
                [SsisNamespaces.Dts + "AssignExpression"] = assignExpr,
            },
        };
        loop.Executables.Add(body);
        return loop;
    }

    private static DtsxExecutable MakeForEachItemLoop(string refId, string name, string[] items, string targetVar, DtsxExecutable body)
    {
        var dts = SsisNamespaces.Dts;
        var feieItems = new XElement("FEIEItems");
        foreach (var item in items)
        {
            feieItems.Add(new XElement("FEIEItem",
                new XElement("FEIEItemValue", new XAttribute("Type", "8"), new XAttribute("Value", item))));
        }

        var enumerator = new XElement(dts + "ForEachEnumerator",
            new XAttribute(dts + "CreationName", "Microsoft.ForEachItemEnumerator"),
            new XAttribute(dts + "DTSID", NewGuid()),
            new XAttribute(dts + "ObjectName", NewGuid()),
            new XElement(dts + "ObjectData", feieItems));

        var mapping = new XElement(dts + "ForEachVariableMappings",
            new XElement(dts + "ForEachVariableMapping",
                new XAttribute(dts + "CreationName", string.Empty),
                new XAttribute(dts + "DTSID", NewGuid()),
                new XAttribute(dts + "ObjectName", NewGuid()),
                new XAttribute(dts + "ValueIndex", "0"),
                new XAttribute(dts + "VariableName", targetVar)));

        var fe = new DtsxExecutable
        {
            RefId = refId,
            ObjectName = name,
            DtsId = NewGuid(),
            CreationName = "STOCK:FOREACHLOOP",
            ExecutableType = "STOCK:FOREACHLOOP",
            UnknownElements = { enumerator, mapping },
        };
        fe.Executables.Add(body);
        return fe;
    }

    private static DtsxExecutable MakeForEachAdoLoop(string refId, string name, string adoVar, (int Index, string VarName)[] mappings, DtsxExecutable body)
    {
        var dts = SsisNamespaces.Dts;
        var enumerator = new XElement(dts + "ForEachEnumerator",
            new XAttribute(dts + "CreationName", "Microsoft.ForEachADOEnumerator"),
            new XAttribute(dts + "DTSID", NewGuid()),
            new XAttribute(dts + "ObjectName", NewGuid()),
            new XElement(dts + "ObjectData",
                new XElement("FEEADO",
                    new XAttribute("EnumType", "EnumerateRowsInFirstTable"),
                    new XAttribute("VarName", adoVar))));

        var mappingsEl = new XElement(dts + "ForEachVariableMappings");
        foreach (var (idx, varName) in mappings)
        {
            mappingsEl.Add(new XElement(dts + "ForEachVariableMapping",
                new XAttribute(dts + "CreationName", string.Empty),
                new XAttribute(dts + "DTSID", NewGuid()),
                new XAttribute(dts + "ObjectName", NewGuid()),
                new XAttribute(dts + "ValueIndex", idx.ToString(CultureInfo.InvariantCulture)),
                new XAttribute(dts + "VariableName", varName)));
        }

        var fe = new DtsxExecutable
        {
            RefId = refId,
            ObjectName = name,
            DtsId = NewGuid(),
            CreationName = "STOCK:FOREACHLOOP",
            ExecutableType = "STOCK:FOREACHLOOP",
            UnknownElements = { enumerator, mappingsEl },
        };
        fe.Executables.Add(body);
        return fe;
    }

    private static DtsxPrecedenceConstraint MakeConstraint(
        string parentRefId,
        string name,
        string from,
        string to,
        int value = 0,
        int? evalOp = null,
        string? expr = null,
        bool? logicalAnd = null) => new()
        {
            DtsId = NewGuid(),
            RefId = $"{parentRefId}.PrecedenceConstraints[{name}]",
            ObjectName = name,
            From = from,
            To = to,
            Value = value,
            EvalOp = evalOp,
            Expression = expr,
            LogicalAnd = logicalAnd,
        };

    private static DtsxPipelineComponent MakeOleDbSource(string dfRef, string name, string connRefId, string sql, SimpleColDef[] cols)
    {
        var compRef = $@"{dfRef}\{name}";
        var outRef = $"{compRef}.Outputs[OLE DB Source Output]";
        var errRef = $"{compRef}.Outputs[OLE DB Source Error Output]";

        var comp = new DtsxPipelineComponent
        {
            RefId = compRef,
            ComponentClassId = "Microsoft.OLEDBSource",
            Name = name,
            Version = "7",
            UnknownAttributes = { ["usesDispositions"] = "true" },
        };
        comp.Properties.Add(new DtsxComponentProperty { Name = "CommandTimeout", DataType = "System.Int32", Value = "0" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "OpenRowset", DataType = "System.String", Value = string.Empty });
        comp.Properties.Add(new DtsxComponentProperty { Name = "OpenRowsetVariable", DataType = "System.String", Value = string.Empty });
        comp.Properties.Add(new DtsxComponentProperty { Name = "SqlCommand", DataType = "System.String", Value = sql });
        comp.Properties.Add(new DtsxComponentProperty { Name = "SqlCommandVariable", DataType = "System.String", Value = string.Empty });
        comp.Properties.Add(new DtsxComponentProperty { Name = "DefaultCodePage", DataType = "System.Int32", Value = "1252" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "AlwaysUseDefaultCodePage", DataType = "System.Boolean", Value = "false" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "AccessMode", DataType = "System.Int32", Value = "2" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "ParameterMapping", DataType = "System.String", Value = string.Empty });

        comp.Connections.Add(new DtsxComponentConnection
        {
            RefId = $"{compRef}.Connections[OleDbConnection]",
            Name = "OleDbConnection",
            ConnectionManagerId = connRefId,
            ConnectionManagerRefId = connRefId,
        });

        var mainOut = new DtsxComponentOutput { RefId = outRef, Name = "OLE DB Source Output" };
        var errOut = new DtsxComponentOutput { RefId = errRef, Name = "OLE DB Source Error Output", IsErrorOut = true };

        foreach (var c in cols)
        {
            var colRef = $"{outRef}.Columns[{c.Name}]";
            var extRef = $"{outRef}.ExternalColumns[{c.Name}]";
            mainOut.OutputColumns.Add(new DtsxPipelineColumn
            {
                RefId = colRef,
                Name = c.Name,
                LineageId = colRef,
                DataType = c.DataType,
                Length = c.Length,
                Precision = c.Precision,
                Scale = c.Scale,
                CodePage = c.CodePage,
                ExternalMetadataColumnId = extRef,
                UnknownAttributes =
                {
                    ["errorOrTruncationOperation"] = "Conversion",
                    ["errorRowDisposition"] = "FailComponent",
                    ["truncationRowDisposition"] = "FailComponent",
                },
            });
            mainOut.ExternalMetadataColumns.Add(new DtsxPipelineColumn
            {
                RefId = extRef,
                Name = c.Name,
                DataType = c.DataType,
                Length = c.Length,
                Precision = c.Precision,
                Scale = c.Scale,
                CodePage = c.CodePage,
            });
            errOut.OutputColumns.Add(new DtsxPipelineColumn
            {
                RefId = $"{errRef}.Columns[{c.Name}]",
                Name = c.Name,
                LineageId = $"{errRef}.Columns[{c.Name}]",
                DataType = c.DataType,
                Length = c.Length,
                Precision = c.Precision,
                Scale = c.Scale,
                CodePage = c.CodePage,
            });
        }
        errOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{errRef}.Columns[ErrorCode]", Name = "ErrorCode", LineageId = $"{errRef}.Columns[ErrorCode]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "1" } });
        errOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{errRef}.Columns[ErrorColumn]", Name = "ErrorColumn", LineageId = $"{errRef}.Columns[ErrorColumn]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "2" } });

        comp.Outputs.AddRange([mainOut, errOut]);
        return comp;
    }

    private static DtsxPipelineComponent MakeOleDbDestination(
        string dfRef,
        string name,
        string connRefId,
        string tableName,
        (string Name, string Lineage, string Type, int? Len, int? Prec, int? Scale, int? Cp)[] cols,
        bool keepNulls)
    {
        var compRef = $@"{dfRef}\{name}";
        var inRef = $"{compRef}.Inputs[OLE DB Destination Input]";
        var errRef = $"{compRef}.Outputs[OLE DB Destination Error Output]";

        var comp = new DtsxPipelineComponent
        {
            RefId = compRef,
            ComponentClassId = "Microsoft.OLEDBDestination",
            Name = name,
            Version = "4",
            UnknownAttributes = { ["usesDispositions"] = "true" },
        };
        comp.Properties.Add(new DtsxComponentProperty { Name = "CommandTimeout", DataType = "System.Int32", Value = "0" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "OpenRowset", DataType = "System.String", Value = tableName });
        comp.Properties.Add(new DtsxComponentProperty { Name = "OpenRowsetVariable", DataType = "System.String", Value = string.Empty });
        comp.Properties.Add(new DtsxComponentProperty { Name = "SqlCommand", DataType = "System.String", Value = string.Empty });
        comp.Properties.Add(new DtsxComponentProperty { Name = "DefaultCodePage", DataType = "System.Int32", Value = "1252" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "AlwaysUseDefaultCodePage", DataType = "System.Boolean", Value = "false" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "AccessMode", DataType = "System.Int32", Value = "3" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "FastLoadKeepIdentity", DataType = "System.Boolean", Value = "false" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "FastLoadKeepNulls", DataType = "System.Boolean", Value = keepNulls ? "true" : "false" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "FastLoadOptions", DataType = "System.String", Value = "TABLOCK,CHECK_CONSTRAINTS" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "FastLoadMaxInsertCommitSize", DataType = "System.Int32", Value = "2147483647" });

        comp.Connections.Add(new DtsxComponentConnection
        {
            RefId = $"{compRef}.Connections[OleDbConnection]",
            Name = "OleDbConnection",
            ConnectionManagerId = connRefId,
            ConnectionManagerRefId = connRefId,
        });

        var inp = new DtsxComponentInput
        {
            RefId = inRef,
            Name = "OLE DB Destination Input",
            HasSideEffects = true,
            ErrorRowDisposition = "FailComponent",
            ErrorOrTruncationOperation = "Insert",
            ExternalMetadataColumnsIsUsed = true,
        };
        foreach (var (cName, lin, dt, len, prec, scale, cp) in cols)
        {
            var extRef = $"{inRef}.ExternalColumns[{cName}]";
            var inCol = MakeInputCol(inRef, cName, lin, dt, len, prec, scale, cp);
            inCol.ExternalMetadataColumnId = extRef;
            inp.InputColumns.Add(inCol);
            inp.ExternalMetadataColumns.Add(new DtsxPipelineColumn
            {
                RefId = extRef,
                Name = cName,
                DataType = dt,
                Length = len,
                Precision = prec,
                Scale = scale,
                CodePage = cp,
            });
        }
        comp.Inputs.Add(inp);
        comp.Outputs.Add(MakeSyncErrorOut(errRef, "OLE DB Destination Error Output", inRef));
        return comp;
    }

    private static DtsxPipelineComponent MakeFlatFileSource(string dfRef, string name, string connRefId, int codePage, bool retainNulls, SimpleColDef[] cols)
    {
        var compRef = $@"{dfRef}\{name}";
        var outRef = $"{compRef}.Outputs[Flat File Source Output]";
        var errRef = $"{compRef}.Outputs[Flat File Source Error Output]";

        var comp = new DtsxPipelineComponent
        {
            RefId = compRef,
            ComponentClassId = "Microsoft.FlatFileSource",
            Name = name,
            Version = "1",
            UnknownAttributes = { ["usesDispositions"] = "true", ["localeId"] = "1033" },
        };
        comp.Properties.Add(new DtsxComponentProperty { Name = "RetainNulls", DataType = "System.Boolean", Value = retainNulls ? "true" : "false" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "FileNameColumnName", DataType = "System.String", Value = string.Empty });
        comp.Connections.Add(new DtsxComponentConnection
        {
            RefId = $"{compRef}.Connections[FlatFileConnection]",
            Name = "FlatFileConnection",
            ConnectionManagerId = connRefId,
            ConnectionManagerRefId = connRefId,
        });

        var mainOut = new DtsxComponentOutput { RefId = outRef, Name = "Flat File Source Output" };
        foreach (var c in cols)
        {
            var colRef = $"{outRef}.Columns[{c.Name}]";
            var extRef = $"{outRef}.ExternalColumns[{c.Name}]";
            mainOut.OutputColumns.Add(new DtsxPipelineColumn
            {
                RefId = colRef,
                Name = c.Name,
                LineageId = colRef,
                DataType = c.DataType,
                Length = c.Length,
                Precision = c.Precision,
                Scale = c.Scale,
                CodePage = c.CodePage,
                ExternalMetadataColumnId = extRef,
                UnknownAttributes =
                {
                    ["errorOrTruncationOperation"] = "Conversion",
                    ["errorRowDisposition"] = "FailComponent",
                    ["truncationRowDisposition"] = "FailComponent",
                },
                UnknownElements =
                {
                    new XElement("properties",
                        new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "FastParse"), "false"),
                        new XElement("property", new XAttribute("dataType", "System.Boolean"), new XAttribute("name", "UseBinaryFormat"), "false")),
                },
            });
            mainOut.ExternalMetadataColumns.Add(new DtsxPipelineColumn
            {
                RefId = extRef,
                Name = c.Name,
                DataType = c.DataType,
                Length = c.Length,
                Precision = c.Precision,
                Scale = c.Scale,
                CodePage = c.CodePage,
            });
        }

        var errOut = new DtsxComponentOutput { RefId = errRef, Name = "Flat File Source Error Output", IsErrorOut = true };
        errOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{errRef}.Columns[Flat File Source Error Output Column]", Name = "Flat File Source Error Output Column", LineageId = $"{errRef}.Columns[Flat File Source Error Output Column]", DataType = "text", CodePage = codePage });
        errOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{errRef}.Columns[ErrorCode]", Name = "ErrorCode", LineageId = $"{errRef}.Columns[ErrorCode]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "1" } });
        errOut.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{errRef}.Columns[ErrorColumn]", Name = "ErrorColumn", LineageId = $"{errRef}.Columns[ErrorColumn]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "2" } });

        comp.Outputs.AddRange([mainOut, errOut]);
        return comp;
    }

    private static DtsxPipelineComponent MakeFlatFileDestination(
        string dfRef,
        string name,
        string connRefId,
        (string Name, string Lineage, string Type, int? Len, int? Cp)[] cols,
        bool escapeQualifier = false)
    {
        var compRef = $@"{dfRef}\{name}";
        var inRef = $"{compRef}.Inputs[Flat File Destination Input]";
        var comp = new DtsxPipelineComponent
        {
            RefId = compRef,
            ComponentClassId = "Microsoft.FlatFileDestination",
            Name = name,
            Version = "1",
            UnknownAttributes = { ["localeId"] = "1033" },
        };
        comp.Properties.Add(new DtsxComponentProperty { Name = "Overwrite", DataType = "System.Boolean", Value = "true" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "Header", DataType = "System.String", Value = string.Empty });
        comp.Properties.Add(new DtsxComponentProperty { Name = "EscapeQualifier", DataType = "System.Boolean", Value = escapeQualifier ? "true" : "false" });
        comp.Connections.Add(new DtsxComponentConnection
        {
            RefId = $"{compRef}.Connections[FlatFileConnection]",
            Name = "FlatFileConnection",
            ConnectionManagerId = connRefId,
            ConnectionManagerRefId = connRefId,
        });

        var inp = new DtsxComponentInput
        {
            RefId = inRef,
            Name = "Flat File Destination Input",
            HasSideEffects = true,
            ExternalMetadataColumnsIsUsed = true,
        };
        foreach (var (cName, lin, dt, len, cp) in cols)
        {
            var extRef = $"{inRef}.ExternalColumns[{cName}]";
            var inCol = MakeInputCol(inRef, cName, lin, dt, length: len, codePage: cp);
            inCol.ExternalMetadataColumnId = extRef;
            inp.InputColumns.Add(inCol);
            inp.ExternalMetadataColumns.Add(new DtsxPipelineColumn
            {
                RefId = extRef,
                Name = cName,
                DataType = dt,
                Length = len,
                CodePage = cp,
            });
        }
        comp.Inputs.Add(inp);
        return comp;
    }

    private static DtsxPipelineComponent MakeRowCount(string dfRef, string name, string variableName)
    {
        var compRef = $@"{dfRef}\{name}";
        var inRef = $"{compRef}.Inputs[Row Count Input 1]";
        var outRef = $"{compRef}.Outputs[Row Count Output 1]";
        var comp = new DtsxPipelineComponent
        {
            RefId = compRef,
            ComponentClassId = "Microsoft.RowCount",
            Name = name,
            Version = "0",
        };
        comp.Properties.Add(new DtsxComponentProperty { Name = "VariableName", DataType = "System.String", Value = variableName });
        comp.Inputs.Add(new DtsxComponentInput { RefId = inRef, Name = "Row Count Input 1", HasSideEffects = true });
        comp.Outputs.Add(new DtsxComponentOutput { RefId = outRef, Name = "Row Count Output 1", SynchronousInputId = inRef });
        return comp;
    }

    private static DtsxPipelineComponent MakeMulticast(string dfRef, string name, int outputCount)
    {
        var compRef = $@"{dfRef}\{name}";
        var inRef = $"{compRef}.Inputs[Multicast Input 1]";
        var comp = new DtsxPipelineComponent
        {
            RefId = compRef,
            ComponentClassId = "Microsoft.Multicast",
            Name = name,
            Version = "0",
        };
        comp.Inputs.Add(new DtsxComponentInput { RefId = inRef, Name = "Multicast Input 1" });
        for (var i = 1; i <= outputCount; i++)
        {
            comp.Outputs.Add(new DtsxComponentOutput
            {
                RefId = $"{compRef}.Outputs[Multicast Output {i}]",
                Name = $"Multicast Output {i}",
                SynchronousInputId = inRef,
            });
        }
        return comp;
    }

    private static DtsxPipelineComponent MakeSimpleDerivedTag(string dfRef, string name, string exprLiteral)
    {
        var compRef = $@"{dfRef}\{name}";
        var inRef = $"{compRef}.Inputs[Derived Column Input]";
        var outRef = $"{compRef}.Outputs[Derived Column Output]";
        var errRef = $"{compRef}.Outputs[Derived Column Error Output]";
        var comp = new DtsxPipelineComponent
        {
            RefId = compRef,
            ComponentClassId = "Microsoft.DerivedColumn",
            Name = name,
            Version = "0",
            UnknownAttributes = { ["usesDispositions"] = "true" },
        };
        comp.Inputs.Add(new DtsxComponentInput { RefId = inRef, Name = "Derived Column Input" });
        var mainOut = new DtsxComponentOutput { RefId = outRef, Name = "Derived Column Output", SynchronousInputId = inRef, ExclusionGroup = 1 };
        mainOut.OutputColumns.Add(MakeDerivedCol(outRef, "BranchTag", "wstr", length: 10,
            expr: $"(DT_WSTR, 10) {exprLiteral}", friendlyExpr: $"(DT_WSTR, 10) {exprLiteral}"));
        comp.Outputs.AddRange([mainOut, MakeSyncErrorOut(errRef, "Derived Column Error Output", inRef)]);
        return comp;
    }

    private static DtsxPipelineComponent MakeSort(
        string dfRef,
        string name,
        (string Name, string SrcLineage, string DataType, int? Len, int? Prec, int? Scale, int SortKeyPos)[] cols)
    {
        var compRef = $@"{dfRef}\{name}";
        var inRef = $"{compRef}.Inputs[Sort Input]";
        var outRef = $"{compRef}.Outputs[Sort Output]";
        var comp = new DtsxPipelineComponent
        {
            RefId = compRef,
            ComponentClassId = "Microsoft.Sort",
            Name = name,
            Version = "1",
        };
        comp.Properties.Add(new DtsxComponentProperty { Name = "EliminateDuplicates", DataType = "System.Boolean", Value = "false" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "MaximumThreads", DataType = "System.Int32", Value = "-1" });

        var inp = new DtsxComponentInput { RefId = inRef, Name = "Sort Input" };
        var mainOut = new DtsxComponentOutput { RefId = outRef, Name = "Sort Output", UnknownAttributes = { ["isSorted"] = "true" } };

        foreach (var (cName, srcLin, dt, len, prec, scale, sortPos) in cols)
        {
            var inCol = MakeInputCol(inRef, cName, srcLin, dt, len, prec, scale);
            inCol.UnknownElements.Add(new XElement("properties",
                new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "NewComparisonFlags"), "0"),
                new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "NewSortKeyPosition"), sortPos.ToString(CultureInfo.InvariantCulture))));
            inp.InputColumns.Add(inCol);

            var outColRef = $"{outRef}.Columns[{cName}]";
            var outCol = new DtsxPipelineColumn
            {
                RefId = outColRef,
                Name = cName,
                LineageId = outColRef,
                DataType = dt,
                Length = len,
                Precision = prec,
                Scale = scale,
                UnknownElements =
                {
                    new XElement("properties",
                        new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "SortColumnId"), $"#{{{srcLin}}}")),
                },
            };
            if (sortPos != 0)
            {
                outCol.UnknownAttributes["sortKeyPosition"] = sortPos.ToString(CultureInfo.InvariantCulture);
            }
            mainOut.OutputColumns.Add(outCol);
        }

        comp.Inputs.Add(inp);
        comp.Outputs.Add(mainOut);
        return comp;
    }

    private static DtsxPipelineComponent MakeMergeJoin(
        string dfRef,
        string name,
        int joinType,
        string leftKeyLin,
        string leftLabelLin,
        string rightKeyLin,
        string rightLabelLin)
    {
        var compRef = $@"{dfRef}\{name}";
        var leftInRef = $"{compRef}.Inputs[Merge Join Left Input]";
        var rightInRef = $"{compRef}.Inputs[Merge Join Right Input]";
        var outRef = $"{compRef}.Outputs[Merge Join Output]";

        var comp = new DtsxPipelineComponent
        {
            RefId = compRef,
            ComponentClassId = "Microsoft.MergeJoin",
            Name = name,
            Version = "1",
        };
        comp.Properties.Add(new DtsxComponentProperty { Name = "JoinType", DataType = "System.Int32", Value = joinType.ToString(CultureInfo.InvariantCulture) });
        comp.Properties.Add(new DtsxComponentProperty { Name = "NumKeyColumns", DataType = "System.Int32", Value = "1" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "TreatNullsAsEqual", DataType = "System.Boolean", Value = "true" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "MaxBuffersPerInput", DataType = "System.Int32", Value = "5" });

        var lKeyInRef = $"{leftInRef}.Columns[JoinKey]";
        var lLblInRef = $"{leftInRef}.Columns[LeftLabel]";
        var rKeyInRef = $"{rightInRef}.Columns[JoinKey]";
        var rLblInRef = $"{rightInRef}.Columns[RightLabel]";

        var leftIn = new DtsxComponentInput
        {
            RefId = leftInRef,
            Name = "Merge Join Left Input",
            UnknownAttributes = { ["hasSideEffects"] = "true" },
        };
        var lKeyIn = MakeInputCol(leftInRef, "JoinKey", leftKeyLin, "i4");
        lKeyIn.UnknownAttributes["cachedSortKeyPosition"] = "1";
        leftIn.InputColumns.AddRange([
            lKeyIn,
            MakeInputCol(leftInRef, "LeftLabel", leftLabelLin, "wstr", length: 30),
        ]);

        var rightIn = new DtsxComponentInput
        {
            RefId = rightInRef,
            Name = "Merge Join Right Input",
            UnknownAttributes = { ["hasSideEffects"] = "true" },
        };
        var rKeyIn = MakeInputCol(rightInRef, "JoinKey", rightKeyLin, "i4");
        rKeyIn.UnknownAttributes["cachedSortKeyPosition"] = "1";
        rightIn.InputColumns.AddRange([
            rKeyIn,
            MakeInputCol(rightInRef, "RightLabel", rightLabelLin, "wstr", length: 30),
        ]);

        var mainOut = new DtsxComponentOutput { RefId = outRef, Name = "Merge Join Output", UnknownAttributes = { ["isSorted"] = "true" } };
        mainOut.OutputColumns.AddRange([
            new DtsxPipelineColumn
            {
                RefId = $"{outRef}.Columns[JoinKey]",
                Name = "JoinKey",
                LineageId = $"{outRef}.Columns[JoinKey]",
                DataType = "i4",
                UnknownAttributes = { ["sortKeyPosition"] = "1" },
                UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "InputColumnID"), $"#{{{lKeyInRef}}}")) },
            },
            new DtsxPipelineColumn
            {
                RefId = $"{outRef}.Columns[LeftLabel]",
                Name = "LeftLabel",
                LineageId = $"{outRef}.Columns[LeftLabel]",
                DataType = "wstr",
                Length = 30,
                UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "InputColumnID"), $"#{{{lLblInRef}}}")) },
            },
            new DtsxPipelineColumn
            {
                RefId = $"{outRef}.Columns[RightLabel]",
                Name = "RightLabel",
                LineageId = $"{outRef}.Columns[RightLabel]",
                DataType = "wstr",
                Length = 30,
                UnknownElements = { new XElement("properties", new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "InputColumnID"), $"#{{{rLblInRef}}}")) },
            },
        ]);

        comp.Inputs.AddRange([leftIn, rightIn]);
        comp.Outputs.Add(mainOut);
        return comp;
    }

    private static DtsxPipelineComponent MakeLookup(
        string dfRef,
        string name,
        string connRefId,
        int cacheType,
        int noMatchBehavior,
        string errorRowDisp,
        string codeLineage,
        string sqlCommand,
        string sqlCommandParam)
    {
        var compRef = $@"{dfRef}\{name}";
        var inRef = $"{compRef}.Inputs[Lookup Input]";
        var matchRef = $"{compRef}.Outputs[Lookup Match Output]";
        var noMatchRef = $"{compRef}.Outputs[Lookup No Match Output]";
        var errRef = $"{compRef}.Outputs[Lookup Error Output]";

        var comp = new DtsxPipelineComponent
        {
            RefId = compRef,
            ComponentClassId = "Microsoft.Lookup",
            Name = name,
            Version = "6",
            UnknownAttributes = { ["usesDispositions"] = "true" },
        };
        comp.Properties.Add(new DtsxComponentProperty { Name = "SqlCommand", DataType = "System.String", Value = sqlCommand });
        comp.Properties.Add(new DtsxComponentProperty { Name = "SqlCommandParam", DataType = "System.String", Value = sqlCommandParam });
        comp.Properties.Add(new DtsxComponentProperty { Name = "ConnectionType", DataType = "System.Int32", Value = "0" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "CacheType", DataType = "System.Int32", Value = cacheType.ToString(CultureInfo.InvariantCulture) });
        comp.Properties.Add(new DtsxComponentProperty { Name = "NoMatchBehavior", DataType = "System.Int32", Value = noMatchBehavior.ToString(CultureInfo.InvariantCulture) });
        comp.Properties.Add(new DtsxComponentProperty { Name = "NoMatchCachePercentage", DataType = "System.Int32", Value = "0" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "MaxMemoryUsage", DataType = "System.Int32", Value = "25" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "MaxMemoryUsage64", DataType = "System.Int64", Value = "25" });
        comp.Properties.Add(new DtsxComponentProperty
        {
            Name = "ReferenceMetadataXml",
            DataType = "System.String",
            Value = "<referenceMetadata><referenceColumns><referenceColumn name=\"Code\" dataType=\"DT_WSTR\" length=\"20\" precision=\"0\" scale=\"0\" codePage=\"0\"/><referenceColumn name=\"Score\" dataType=\"DT_I4\" length=\"0\" precision=\"0\" scale=\"0\" codePage=\"0\"/></referenceColumns></referenceMetadata>",
        });
        comp.Properties.Add(new DtsxComponentProperty { Name = "ParameterMap", DataType = "System.String", Value = $"#{{{codeLineage}}};", UnknownAttributes = { ["containsID"] = "true" } });
        comp.Properties.Add(new DtsxComponentProperty { Name = "DefaultCodePage", DataType = "System.Int32", Value = "1252" });
        comp.Properties.Add(new DtsxComponentProperty { Name = "TreatDuplicateKeysAsError", DataType = "System.Boolean", Value = "false" });

        comp.Connections.Add(new DtsxComponentConnection
        {
            RefId = $"{compRef}.Connections[OleDbConnection]",
            Name = "OleDbConnection",
            ConnectionManagerId = connRefId,
            ConnectionManagerRefId = connRefId,
        });

        var inp = new DtsxComponentInput { RefId = inRef, Name = "Lookup Input" };
        var lkpInCol = MakeInputCol(inRef, "Code", codeLineage, "wstr", length: 20);
        lkpInCol.UnknownElements.Add(new XElement("properties",
            new XElement("property", new XAttribute("dataType", "System.String"), new XAttribute("name", "JoinToReferenceColumn"), "Code"),
            new XElement("property", new XAttribute("dataType", "System.Null"), new XAttribute("name", "CopyFromReferenceColumn"))));
        inp.InputColumns.Add(lkpInCol);
        comp.Inputs.Add(inp);

        var matchOut = new DtsxComponentOutput
        {
            RefId = matchRef,
            Name = "Lookup Match Output",
            SynchronousInputId = inRef,
            ExclusionGroup = 1,
        };
        if (noMatchBehavior == 0)
        {
            matchOut.UnknownAttributes["errorOrTruncationOperation"] = "Lookup";
            matchOut.UnknownAttributes["errorRowDisposition"] = errorRowDisp;
        }
        matchOut.OutputColumns.Add(new DtsxPipelineColumn
        {
            RefId = $"{matchRef}.Columns[Score]",
            Name = "Score",
            LineageId = $"{matchRef}.Columns[Score]",
            DataType = "i4",
            UnknownAttributes =
            {
                ["errorOrTruncationOperation"] = "Copy Column",
                ["truncationRowDisposition"] = "FailComponent",
            },
            UnknownElements =
            {
                new XElement("properties",
                    new XElement("property", new XAttribute("dataType", "System.String"), new XAttribute("name", "CopyFromReferenceColumn"), "Score")),
            },
        });

        var noMatchOut = new DtsxComponentOutput
        {
            RefId = noMatchRef,
            Name = "Lookup No Match Output",
            SynchronousInputId = inRef,
            ExclusionGroup = 1,
        };
        var errOut = MakeSyncErrorOut(errRef, "Lookup Error Output", inRef);

        comp.Outputs.AddRange([matchOut, noMatchOut, errOut]);
        return comp;
    }

    private static DtsxPipelineColumn MakeInputCol(string inputRef, string name, string lineageId, string dataType, int? length = null, int? precision = null, int? scale = null, int? codePage = null)
    {
        var col = new DtsxPipelineColumn
        {
            RefId = $"{inputRef}.Columns[{name}]",
            CachedName = name,
            LineageId = lineageId,
            UnknownAttributes =
            {
                ["cachedDataType"] = dataType,
            },
        };
        if (length is not null) col.UnknownAttributes["cachedLength"] = length.Value.ToString(CultureInfo.InvariantCulture);
        if (precision is not null) col.UnknownAttributes["cachedPrecision"] = precision.Value.ToString(CultureInfo.InvariantCulture);
        if (scale is not null) col.UnknownAttributes["cachedScale"] = scale.Value.ToString(CultureInfo.InvariantCulture);
        if (codePage is not null) col.UnknownAttributes["cachedCodePage"] = codePage.Value.ToString(CultureInfo.InvariantCulture);
        return col;
    }

    private static DtsxPipelineColumn MakeUnionInCol(string inputRef, string name, string srcLineage, string dataType, string outLineage, int? length = null, int? codePage = null)
    {
        var col = MakeInputCol(inputRef, name, srcLineage, dataType, length: length, codePage: codePage);
        col.UnknownElements.Add(new XElement("properties",
            new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.Int32"), new XAttribute("name", "OutputColumnLineageID"), $"#{{{outLineage}}}")));
        return col;
    }

    private static DtsxPipelineColumn MakeDerivedCol(string outRef, string name, string dataType, string expr, string friendlyExpr, int? length = null, int? precision = null, int? scale = null, int? codePage = null)
    {
        var colRef = $"{outRef}.Columns[{name}]";
        return new DtsxPipelineColumn
        {
            RefId = colRef,
            Name = name,
            LineageId = colRef,
            DataType = dataType,
            Length = length,
            Precision = precision,
            Scale = scale,
            CodePage = codePage,
            UnknownAttributes =
            {
                ["errorOrTruncationOperation"] = "Computation",
                ["errorRowDisposition"] = "FailComponent",
                ["truncationRowDisposition"] = "FailComponent",
            },
            UnknownElements =
            {
                new XElement("properties",
                    new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.String"), new XAttribute("name", "Expression"), expr),
                    new XElement("property", new XAttribute("containsID", "true"), new XAttribute("dataType", "System.String"), new XAttribute("name", "FriendlyExpression"), friendlyExpr)),
            },
        };
    }

    private static DtsxPipelineColumn MakeAggCol(string outRef, string name, string dataType, int aggType, string? srcLineage, int? length = null, int? precision = null, int? scale = null, int? codePage = null)
    {
        var colRef = $"{outRef}.Columns[{name}]";
        var props = new XElement("properties",
            new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "AggregationType"), aggType.ToString(CultureInfo.InvariantCulture)),
            new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "IsBig"), "1"));
        props.Add(new XElement("property",
            new XAttribute("containsID", "true"),
            new XAttribute("dataType", "System.Int32"),
            new XAttribute("name", "AggregationColumnId"),
            string.IsNullOrWhiteSpace(srcLineage) ? "#{0:invalid}" : $"#{{{srcLineage}}}"));
        props.Add(new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "AggregationComparisonFlags"), "0"));
        if (aggType == 3)
        {
            props.Add(new XElement("property", new XAttribute("dataType", "System.Int32"), new XAttribute("name", "CountDistinctScale"), "0"));
            props.Add(new XElement("property", new XAttribute("dataType", "System.Null"), new XAttribute("name", "CountDistinctKeys")));
        }
        return new DtsxPipelineColumn
        {
            RefId = colRef,
            Name = name,
            LineageId = colRef,
            DataType = dataType,
            Length = length,
            Precision = precision,
            Scale = scale,
            CodePage = codePage,
            UnknownElements = { props },
        };
    }

    private static DtsxComponentOutput MakeSyncErrorOut(string refId, string name, string syncInputRef)
    {
        var err = new DtsxComponentOutput
        {
            RefId = refId,
            Name = name,
            IsErrorOut = true,
            SynchronousInputId = syncInputRef,
            ExclusionGroup = 1,
        };
        err.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{refId}.Columns[ErrorCode]", Name = "ErrorCode", LineageId = $"{refId}.Columns[ErrorCode]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "1" } });
        err.OutputColumns.Add(new DtsxPipelineColumn { RefId = $"{refId}.Columns[ErrorColumn]", Name = "ErrorColumn", LineageId = $"{refId}.Columns[ErrorColumn]", DataType = "i4", UnknownAttributes = { ["specialFlags"] = "2" } });
        return err;
    }

    private static DtsxPipelinePath MakePath(string dfRef, string name, string startId, string endId) => new()
    {
        RefId = $"{dfRef}.Paths[{name}]",
        Name = name,
        StartId = startId,
        EndId = endId,
    };

    internal static string ScrubSecrets(string? raw, string? password)
    {
        if (string.IsNullOrEmpty(raw)) return string.Empty;
        var scrubbed = SecretKeyValueRegex().Replace(raw, "$1=***");
        if (!string.IsNullOrEmpty(password))
        {
            scrubbed = scrubbed.Replace(password, "***", StringComparison.Ordinal);
        }
        return scrubbed;
    }

    private static string TrimDiag(string? raw, string? password = null)
    {
        if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
        var flat = ScrubSecrets(raw, password).Replace("\r", " ").Replace("\n", " | ").Trim();
        return flat.Length <= 2000 ? flat : flat[..2000] + "...";
    }

    private static void DeleteFileBestEffort(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch
        {
            // Best-effort per-case temp cleanup; directory cleanup follows in outer finally.
        }
    }

    private static void DeleteDirectoryWithRetry(string path)
    {
        if (!Directory.Exists(path)) return;
        for (var i = 0; i < 6; i++)
        {
            try
            {
                Directory.Delete(path, recursive: true);
                return;
            }
            catch
            {
                Thread.Sleep(150);
            }
        }
    }
}
