using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Xml;
using Varia.SsisHost.Execution;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Tests;

/// <summary>
/// Opt-in live cross-project SSIS script reuse matrix checks inside <c>Varia.SsisHost</c> (PR 6C, gated by
/// <c>VARIA_TEST_SSIS_MATRIX=1</c>).
///
/// When <c>VARIA_TEST_SSIS_MATRIX=1</c> is NOT set, runs fast offline multi-project <see cref="StageStore"/> +
/// <see cref="ExecutionRunHandler"/> contract checks (zero SQL Server / zero ManagedDTS required) and skips
/// live execution cleanly.
///
/// When <c>VARIA_TEST_SSIS_MATRIX=1</c> IS set on Windows, exercises <see cref="ExecutionRunHandler"/> directly
/// in-process against real runtime-loaded <c>ManagedDTS</c> (zero compile-time SSIS references): either running
/// all 12 cells exported via <c>VARIA_TEST_SSIS_MATRIX_MANIFEST</c> (by <c>scripts/ssis-script-matrix-live.mjs</c>)
/// or executing an in-memory multi-project <c>.ispac</c> smoke pair when invoked standalone.
/// </summary>
internal static class SsisScriptMatrixHostChecks
{
    public const string EnvVar = "VARIA_TEST_SSIS_MATRIX";
    public const string ManifestEnvVar = "VARIA_TEST_SSIS_MATRIX_MANIFEST";

    public static void Run(Action<bool, string> check)
    {
        RunOfflineMultiProjectStageAndExecContractChecks(check);

        if (!string.Equals(Environment.GetEnvironmentVariable(EnvVar), "1", StringComparison.Ordinal))
        {
            return;
        }

        var locator = new WindowsManagedDtsLocator();
        var installed = locator.ProbeBands().LastOrDefault(b => b.Installed);
        check(installed is not null, "VARIA_TEST_SSIS_MATRIX=1 requires an installed ManagedDTS band (15.0/16.0/17.0)");
        if (installed is null)
        {
            return;
        }

        var manifestPath = Environment.GetEnvironmentVariable(ManifestEnvVar);
        if (!string.IsNullOrWhiteSpace(manifestPath))
        {
            check(File.Exists(manifestPath), $"{ManifestEnvVar} points to an existing manifest file ({manifestPath})");
            if (!File.Exists(manifestPath))
            {
                return;
            }
            RunLiveManifestCells(check, locator, manifestPath!);
        }
        else
        {
            RunStandaloneLiveMultiProjectIspacCheck(check, locator, installed.Band);
        }
    }

    private static void RunOfflineMultiProjectStageAndExecContractChecks(Action<bool, string> check)
    {
        // Verify two independent projects (ProjectAlpha & ProjectBeta) can be chunk-staged concurrently in StageStore,
        // executed through ExecutionRunHandler (kind: "project") on synthetic ManagedDTS, and zeroed on Dispose().
        var syntheticDts = SyntheticManagedDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockMatrixDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.MatrixOfflineAdapters");

        byte[]? alphaBuffer;
        byte[]? betaBuffer;
        using (var store = new StageStore())
        using (var registry = new ExecutionRegistry())
        {
            var begin = new StageBeginHandler(store);
            var chunk = new StageChunkHandler(store);
            var commit = new StageCommitHandler(store);
            var runHandler = new ExecutionRunHandler(store, loader, emitter, registry);

            var alphaBytes = BuildMinimalIspacBytes("ProjectAlpha", "DailyWarehouseLoad.dtsx", "170");
            var betaBytes = BuildMinimalIspacBytes("ProjectBeta", "DailyWarehouseLoad.dtsx", "170");

            uint nextReqId = 1;
            var alphaStageId = StageBytes(begin, chunk, commit, alphaBytes, "17.0", ref nextReqId);
            var betaStageId = StageBytes(begin, chunk, commit, betaBytes, "17.0", ref nextReqId);

            alphaBuffer = store.PeekAssembledForTest(alphaStageId);
            betaBuffer = store.PeekAssembledForTest(betaStageId);
            check(alphaBuffer is not null && betaBuffer is not null, "Both ProjectAlpha and ProjectBeta staged concurrently in StageStore");

            using (var ctxAlpha = new RequestContext(10, ExecutionRunHandler.MethodName, 10_000))
            {
                var resAlpha = (Dictionary<string, object?>)runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["runId"] = "matrix-offline-alpha",
                    ["kind"] = "project",
                    ["scope"] = "package",
                    ["stageId"] = alphaStageId,
                    ["packageEntryName"] = "DailyWarehouseLoad.dtsx",
                    ["targetBand"] = "17.0"
                }, ctxAlpha).GetAwaiter().GetResult();
                check((bool?)resAlpha["ok"] == true && (string?)resAlpha["status"] == "succeeded",
                    "Offline multi-project ExecutionRunHandler executes ProjectAlpha staged project stream");
            }

            using (var ctxBeta = new RequestContext(11, ExecutionRunHandler.MethodName, 10_000))
            {
                var resBeta = (Dictionary<string, object?>)runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["runId"] = "matrix-offline-beta",
                    ["kind"] = "project",
                    ["scope"] = "package",
                    ["stageId"] = betaStageId,
                    ["packageEntryName"] = "DailyWarehouseLoad.dtsx",
                    ["targetBand"] = "17.0"
                }, ctxBeta).GetAwaiter().GetResult();
                check((bool?)resBeta["ok"] == true && (string?)resBeta["status"] == "succeeded",
                    "Offline multi-project ExecutionRunHandler executes ProjectBeta staged project stream");
            }
        }

        check(alphaBuffer!.All(b => b == 0) && betaBuffer!.All(b => b == 0),
            "StageStore.Dispose zeroes both ProjectAlpha and ProjectBeta staged buffers");
    }

    private static void RunLiveManifestCells(Action<bool, string> check, WindowsManagedDtsLocator locator, string manifestPath)
    {
        var doc = new XmlDocument { XmlResolver = null };
        doc.Load(manifestPath);
        var root = doc.DocumentElement!;
        var targetBand = root.GetAttribute("targetBand");
        var outputDir = root.GetAttribute("outputDir");
        if (Directory.Exists(outputDir))
        {
            foreach (var staleFile in Directory.EnumerateFiles(outputDir, "*", SearchOption.TopDirectoryOnly))
            {
                File.Delete(staleFile);
            }
        }
        Directory.CreateDirectory(outputDir);

        var ispacByProject = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (XmlElement ispacEl in root.SelectNodes("Ispacs/Ispac")!)
        {
            ispacByProject[ispacEl.GetAttribute("project")] = ispacEl.GetAttribute("path");
        }

        var loader = new RuntimeAssemblyLoader(locator);
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.LiveMatrixAdapters");
        var stagedBuffers = new List<byte[]>();

        using (var store = new StageStore())
        using (var registry = new ExecutionRegistry())
        {
            var begin = new StageBeginHandler(store);
            var chunk = new StageChunkHandler(store);
            var commit = new StageCommitHandler(store);
            var runHandler = new ExecutionRunHandler(store, loader, emitter, registry);

            var ispacBytesByProject = new Dictionary<string, byte[]>(StringComparer.Ordinal);
            foreach (var kv in ispacByProject)
            {
                ispacBytesByProject[kv.Key] = File.ReadAllBytes(kv.Value);
            }

            uint reqSeq = 100;
            var cellNodes = root.SelectNodes("Cells/Cell")!;
            check(cellNodes.Count == 12, $"SsisScriptMatrixHostChecks loaded all 12 matrix cells from manifest (got {cellNodes.Count})");

            var passedCells = 0;
            foreach (XmlElement cellEl in cellNodes)
            {
                var projName = cellEl.GetAttribute("projectName");
                var tierLabel = cellEl.GetAttribute("tierLabel");
                var kind = cellEl.GetAttribute("kind");
                var pkgName = cellEl.GetAttribute("packageName");
                var pkgBase = Path.GetFileNameWithoutExtension(pkgName);

                var stageId = StageBytes(begin, chunk, commit, ispacBytesByProject[projName], targetBand, ref reqSeq);
                var buf = store.PeekAssembledForTest(stageId);
                if (buf is not null) stagedBuffers.Add(buf);

                var logMessages = new ConcurrentQueue<string>();
                var sawStarted = false;
                var sawNodeStatus = false;

                using var ctx = new RequestContext(reqSeq++, ExecutionRunHandler.MethodName, 120_000, sendEvent: (_, val, _) =>
                {
                    if (val is not Dictionary<string, object?> ev) return;
                    var type = ev.TryGetValue("type", out var t) ? t as string : null;
                    if (type == "execution.started") sawStarted = true;
                    else if (type == "execution.nodeStatus") sawNodeStatus = true;
                    else if (type == "execution.log" && ev.TryGetValue("entries", out var entriesObj) && entriesObj is List<object?> entries)
                    {
                        foreach (var item in entries.OfType<Dictionary<string, object?>>())
                        {
                            if (item.TryGetValue("message", out var msgObj) && msgObj is string msg)
                            {
                                logMessages.Enqueue(msg);
                            }
                        }
                    }
                });

                var res = (Dictionary<string, object?>)runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["runId"] = "host-matrix-" + Guid.NewGuid().ToString("N").Substring(0, 12),
                    ["kind"] = "project",
                    ["scope"] = "package",
                    ["stageId"] = stageId,
                    ["packageEntryName"] = pkgName,
                    ["targetBand"] = targetBand
                }, ctx).GetAwaiter().GetResult();

                var ok = res["ok"] is true && (string?)res["status"] == "succeeded";
                var logsCombined = string.Join("\n", logMessages);
                bool outputMatches;
                string detail;

                if (kind == "scriptTask")
                {
                    var expected = cellEl.GetAttribute("expectedTaskOutput");
                    var outPath = Path.Combine(outputDir, pkgBase + ".out.txt");
                    var actual = File.Exists(outPath) ? File.ReadAllText(outPath, Encoding.UTF8).Trim() : "<missing>";
                    outputMatches = actual == expected && logsCombined.Contains("MATRIX_OUT=" + expected);
                    detail = $"expected={expected}, actual={actual}";
                }
                else
                {
                    var expectedRows = cellEl.GetAttribute("expectedRowCount");
                    var expectedCsv = new List<string>();
                    foreach (XmlElement rowEl in cellEl.SelectNodes("ExpectedCsvRow")!)
                    {
                        expectedCsv.Add(rowEl.InnerText);
                    }
                    var rowsPath = Path.Combine(outputDir, pkgBase + ".rows.txt");
                    var csvPath = Path.Combine(outputDir, pkgBase + ".csv");
                    var actualRows = File.Exists(rowsPath) ? File.ReadAllText(rowsPath, Encoding.UTF8).Trim() : "<missing>";
                    var actualCsv = File.Exists(csvPath)
                        ? File.ReadAllText(csvPath, Encoding.UTF8).Replace("\r\n", "\n").Split(new[] { '\n' }, StringSplitOptions.RemoveEmptyEntries)
                        : Array.Empty<string>();
                    outputMatches = actualRows == expectedRows
                        && logsCombined.Contains("MATRIX_ROWS=" + expectedRows)
                        && actualCsv.SequenceEqual(expectedCsv, StringComparer.Ordinal);
                    detail = $"rows={actualRows}/{expectedRows}, csv=[{string.Join(" | ", actualCsv)}]";
                }

                var cellOk = ok && sawStarted && sawNodeStatus && outputMatches;
                if (cellOk) passedCells++;
                check(cellOk, $"SsisHost in-process {projName}/{pkgName} ({tierLabel} {kind}) succeeded with exact outputs ({detail}; status={res["status"]}; msg={res["message"]})");
            }

            check(passedCells == 12, $"SsisScriptMatrixHostChecks passed 12/12 in-process ExecutionRunHandler cells (got {passedCells}/12)");
        }

        check(stagedBuffers.Count == 12 && stagedBuffers.All(buf => buf.All(b => b == 0)),
            "SsisScriptMatrixHostChecks ExecutionRunHandler + StageStore.Dispose zeroed all 12 staged live .ispac buffers");
    }

    private static void RunStandaloneLiveMultiProjectIspacCheck(Action<bool, string> check, WindowsManagedDtsLocator locator, string targetBand)
    {
        var loader = new RuntimeAssemblyLoader(locator);
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.StandaloneMatrixAdapters");

        using var store = new StageStore();
        using var registry = new ExecutionRegistry();
        var begin = new StageBeginHandler(store);
        var chunk = new StageChunkHandler(store);
        var commit = new StageCommitHandler(store);
        var runHandler = new ExecutionRunHandler(store, loader, emitter, registry);

        var projectNames = new[] { "MatrixStandaloneAlpha", "MatrixStandaloneBeta" };
        var numericBand = targetBand == "17.0" ? "170" : targetBand == "16.0" ? "160" : "150";
        uint reqSeq = 500;
        foreach (var projName in projectNames)
        {
            var pkgName = projName + "Pkg.dtsx";
            var ispacBytes = BuildMinimalIspacBytes(projName, pkgName, numericBand);
            var stageId = StageBytes(begin, chunk, commit, ispacBytes, targetBand, ref reqSeq);
            using var ctx = new RequestContext(reqSeq++, ExecutionRunHandler.MethodName, 60_000);
            var res = (Dictionary<string, object?>)runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["runId"] = "standalone-" + projName,
                ["kind"] = "project",
                ["scope"] = "package",
                ["stageId"] = stageId,
                ["packageEntryName"] = pkgName,
                ["targetBand"] = targetBand
            }, ctx).GetAwaiter().GetResult();
            check(res["ok"] is true && (string?)res["status"] == "succeeded",
                $"Standalone live multi-project .ispac execution succeeded for {projName}/{pkgName} on band {targetBand} (status={res["status"]}, msg={res["message"]})");
        }
    }

    private static string StageBytes(
        StageBeginHandler begin,
        StageChunkHandler chunk,
        StageCommitHandler commit,
        byte[] payload,
        string targetBand,
        ref uint nextReqId)
    {
        const int chunkSize = 1024 * 1024;
        var chunkCount = Math.Max(1, (payload.Length + chunkSize - 1) / chunkSize);
        string sha256;
        using (var sha = SHA256.Create())
        {
            sha256 = BitConverter.ToString(sha.ComputeHash(payload)).Replace("-", string.Empty).ToLowerInvariant();
        }

        using var beginCtx = new RequestContext(nextReqId++, StageBeginHandler.MethodName, 30_000);
        var beginRes = (Dictionary<string, object?>)begin.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["kind"] = "project",
            ["totalBytes"] = (long)payload.Length,
            ["expectedChunks"] = (long)chunkCount,
            ["targetBand"] = targetBand
        }, beginCtx).GetAwaiter().GetResult();
        var stageId = (string)beginRes["stageId"]!;

        for (var i = 0; i < chunkCount; i++)
        {
            var offset = i * chunkSize;
            var len = Math.Min(chunkSize, payload.Length - offset);
            using var chunkCtx = new RequestContext(nextReqId++, StageChunkHandler.MethodName, 30_000);
            chunk.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["stageId"] = stageId,
                ["index"] = (long)i,
                ["dataBase64"] = Convert.ToBase64String(payload, offset, len)
            }, chunkCtx).GetAwaiter().GetResult();
        }

        using var commitCtx = new RequestContext(nextReqId++, StageCommitHandler.MethodName, 30_000);
        commit.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["stageId"] = stageId,
            ["sha256"] = sha256
        }, commitCtx).GetAwaiter().GetResult();

        return stageId;
    }

    private static byte[] BuildMinimalIspacBytes(string projectName, string packageEntryName, string numericBand)
    {
        var pkgId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
        var pkgName = Path.GetFileNameWithoutExtension(packageEntryName);
        var dtsx = BuildSyntheticPackageXml(pkgName, pkgId);
        var manifest = $@"<SSIS:Project xmlns:SSIS=""www.microsoft.com/SqlServer/SSIS"" SSIS:ProtectionLevel=""DontSaveSensitive"">
  <SSIS:Properties>
    <SSIS:Property SSIS:Name=""ID"">{{{Guid.NewGuid().ToString("D").ToUpperInvariant()}}}</SSIS:Property>
    <SSIS:Property SSIS:Name=""Name"">{projectName}</SSIS:Property>
    <SSIS:Property SSIS:Name=""VersionMajor"">1</SSIS:Property>
    <SSIS:Property SSIS:Name=""VersionMinor"">0</SSIS:Property>
    <SSIS:Property SSIS:Name=""VersionBuild"">0</SSIS:Property>
    <SSIS:Property SSIS:Name=""VersionComments""></SSIS:Property>
    <SSIS:Property SSIS:Name=""CreationDate"">2026-12-05T00:00:00.0000000Z</SSIS:Property>
    <SSIS:Property SSIS:Name=""CreatorName"">Varia</SSIS:Property>
    <SSIS:Property SSIS:Name=""CreatorComputerName"">VARIA</SSIS:Property>
    <SSIS:Property SSIS:Name=""Description""></SSIS:Property>
    <SSIS:Property SSIS:Name=""TargetServerVersion"">{numericBand}</SSIS:Property>
    <SSIS:Property SSIS:Name=""FormatVersion"">1</SSIS:Property>
  </SSIS:Properties>
  <SSIS:Packages>
    <SSIS:Package SSIS:Name=""{packageEntryName}"" SSIS:EntryPoint=""1"" />
  </SSIS:Packages>
  <SSIS:ConnectionManagers />
  <SSIS:DeploymentInfo>
    <SSIS:ProjectConnectionParameters />
    <SSIS:PackageInfo>
      <SSIS:PackageMetaData SSIS:Name=""{packageEntryName}"">
        <SSIS:Properties>
          <SSIS:Property SSIS:Name=""ID"">{pkgId}</SSIS:Property>
          <SSIS:Property SSIS:Name=""Name"">{pkgName}</SSIS:Property>
          <SSIS:Property SSIS:Name=""VersionMajor"">1</SSIS:Property>
          <SSIS:Property SSIS:Name=""VersionMinor"">0</SSIS:Property>
          <SSIS:Property SSIS:Name=""VersionBuild"">0</SSIS:Property>
          <SSIS:Property SSIS:Name=""VersionComments""></SSIS:Property>
          <SSIS:Property SSIS:Name=""VersionGUID"">{pkgId}</SSIS:Property>
          <SSIS:Property SSIS:Name=""PackageFormatVersion"">8</SSIS:Property>
          <SSIS:Property SSIS:Name=""Description""></SSIS:Property>
          <SSIS:Property SSIS:Name=""ProtectionLevel"">0</SSIS:Property>
        </SSIS:Properties>
        <SSIS:Parameters />
      </SSIS:PackageMetaData>
    </SSIS:PackageInfo>
  </SSIS:DeploymentInfo>
</SSIS:Project>";

        var contentTypes = @"<?xml version=""1.0"" encoding=""utf-8""?><Types xmlns=""http://schemas.openxmlformats.org/package/2006/content-types""><Default Extension=""dtsx"" ContentType=""text/xml"" /><Default Extension=""params"" ContentType=""text/xml"" /><Default Extension=""manifest"" ContentType=""text/xml"" /></Types>";
        var projectParams = @"<?xml version=""1.0""?><SSIS:Parameters xmlns:SSIS=""www.microsoft.com/SqlServer/SSIS"" />";

        using var ms = new MemoryStream();
        using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
        {
            WriteZipEntry(zip, "[Content_Types].xml", contentTypes);
            WriteZipEntry(zip, "@Project.manifest", manifest);
            WriteZipEntry(zip, "Project.params", projectParams);
            WriteZipEntry(zip, packageEntryName, dtsx);
        }
        return ms.ToArray();
    }

    private static void WriteZipEntry(ZipArchive zip, string name, string content)
    {
        var entry = zip.CreateEntry(name, CompressionLevel.Optimal);
        using var writer = new StreamWriter(entry.Open(), new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
        writer.Write(content);
    }

    private static string BuildSyntheticPackageXml(string objectName, string? dtsId = null)
    {
        var id = dtsId ?? "{A1B2C3D4-E5F6-4789-9012-3456789ABCDE}";
        return $@"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts""
  DTS:ExecutableType=""Microsoft.Package""
  DTS:ObjectName=""{objectName}""
  DTS:DTSID=""{id}""
  DTS:CreationName=""Microsoft.Package""
  DTS:PackageFormatVersion=""8""
  DTS:ProtectionLevel=""0"">
  <DTS:Executables />
</DTS:Executable>";
    }

    private sealed class MockMatrixDtsLocator : IManagedDtsLocator
    {
        private readonly System.Reflection.Assembly assembly;
        public MockMatrixDtsLocator(System.Reflection.Assembly assembly) => this.assembly = assembly;

        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => new[]
        {
            new ManagedDtsBandInfo("15.0", "2019", "15.0.0.0", false, null, null),
            new ManagedDtsBandInfo("16.0", "2022", "16.0.0.0", false, null, null),
            new ManagedDtsBandInfo("17.0", "2025", "17.0.0.0", true, "17.0.0.0", "mock")
        };

        public System.Reflection.Assembly LoadBand(string band) => assembly;
    }
}
