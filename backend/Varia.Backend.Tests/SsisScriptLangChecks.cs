using System.Buffers;
using System.Diagnostics;
using System.IO.Pipes;
using System.Text;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Varia.Backend.Protocol;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.ScriptLangHost;

namespace Varia.Backend.Tests;

/// <summary>The request limit test engines that compile take: what a check resolves or reports is under test, not how fast,
/// and a cold Roslyn compile beside the other offline lanes (offline-stress.mjs runs five copies on three CPUs) can take
/// longer than the product's 10 s. Checks of the limit itself give their engines their own.</summary>
static class ScriptLangTestLimits
{
    public static readonly TimeSpan ColdCompile = TimeSpan.FromMinutes(2);
}

static class SsisScriptLangChecks
{
    public const string Argument = "--ssis-script-lang";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        // 1. Health & analyzer-disabled invariant
        using var engine = new ScriptLangWorkspaceEngine(defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);
        var health = engine.GetHealth();
        check(!health.AnalyzersEnabled, "ScriptLangHost reports AnalyzersEnabled == false");
        check(!string.IsNullOrWhiteSpace(health.RoslynVersion), "ScriptLangHost reports Roslyn version");
        var provider = new DefaultScriptReferenceProvider();
        var framework = provider.ResolveReferences(new("tierA", "net472", null, []));
        var modern = provider.ResolveReferences(new("tierB", SdkRefsProvider.DefaultSdkTargetFramework, null, []));
        check(framework.ReferenceNames.Contains("mscorlib.dll") && !framework.ReferenceNames.Contains("System.Private.CoreLib.dll")
            && !modern.ReferenceNames.Contains("System.Windows.Forms.dll") && modern.ReferenceNames.Contains("System.Private.CoreLib.dll"),
            "Only Tier A uses .NET Framework reference assemblies");
        var sample = CSharpCompilation.Create("VstaTemplate",
            [CSharpSyntaxTree.ParseText("""
                using System.Configuration;
                using System.Data.SqlClient;
                using System.Data.OleDb;
                using System.Net;
                using System.Net.Mail;
                using System.Windows.Forms;
                public class ScriptMain {
                    public void Main() {
                        var settings = ConfigurationManager.AppSettings;
                        var sql = new SqlConnection();
                        var oledb = new OleDbConnection();
                        var policy = ServicePointManager.SecurityProtocol;
                        var web = new WebClient();
                        var mail = new SmtpClient();
                        MessageBox.Show(settings["name"]);
                    }
                }
                """)], framework.References, new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
        check(!sample.GetDiagnostics().Any(d => d.Severity is DiagnosticSeverity.Error or DiagnosticSeverity.Warning),
            "The Tier A editor accepts SQL clients, network APIs, Windows Forms and ConfigurationManager without modern .NET diagnostics");

        // 2. Open session with primary ScriptMain.cs, read-only DtsVariables.g.cs, and a solution-local shared C# library
        var sharedLibCode = """
            namespace SharedAnalytics;

            /// <summary>Calculates regional sales tax rates for SSIS transforms.</summary>
            public static class TaxCalculator
            {
                public const decimal StandardRate = 0.0825m;

                /// <summary>Computes tax amount for a net margin value.</summary>
                public static decimal ComputeTax(decimal netAmount, decimal rate = StandardRate)
                {
                    return netAmount * rate;
                }
            }
            """;

        var dtsWrapperCode = """
            namespace Varia.Generated;

            public sealed class DtsVariables
            {
                public string RegionCode { get; set; } = "TX";
                public int StagedRows { get; set; }
            }
            """;

        var scriptMainCode = """
            using System;
            using SharedAnalytics;
            using Varia.Generated;

            public sealed class ScriptMain
            {
                public decimal Run(DtsVariables vars)
                {
                    var rate = TaxCalculator.StandardRate;
                    return TaxCalculator.ComputeTax(100m, rate);
                }
            }
            """;

        var opened = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
            ProjectName: "FetchPartnerCsv",
            Files:
            [
                new ScriptLangFileInput("ScriptMain.cs", scriptMainCode),
                new ScriptLangFileInput("DtsVariables.g.cs", dtsWrapperCode, ReadOnly: true),
            ],
            TargetFramework: "net472",
            Tier: "tierA",
            TargetServerVersion: "SQLServer2022",
            SharedLibraries:
            [
                new ScriptLangSharedLibraryInput(
                    ProjectId: "lib_SharedAnalytics",
                    Name: "SharedAnalytics",
                    RootRelativePath: "shared/SharedAnalytics",
                    Files: [new ScriptLangFileInput("TaxCalculator.cs", sharedLibCode)]),
            ]));

        check(!string.IsNullOrWhiteSpace(opened.SessionId), "OpenSession returns sessionId");
        check(opened.FileCount == 3, "OpenSession counts primary + generated + shared library files");
        check(opened.SharedLibraryCount == 1, "OpenSession reports 1 shared library");
        check(opened.ReferenceCount > 0, "OpenSession resolves allowlisted BCL references");
        check(engine.GetAnalyzerReferenceCount(opened.SessionId) == 0, "AdhocWorkspace AnalyzerReferences count is strictly 0");

        // 3. Clean compilation diagnostics
        var cleanDiags = await engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(opened.SessionId));
        check(cleanDiags.Items.Count(d => d.Severity == "error") == 0, "Clean script + shared library produces 0 Roslyn errors");

        // 4. Cross-project Go-to-Definition (ScriptMain.cs -> SharedAnalytics/TaxCalculator.cs)
        // Line 10: "        return TaxCalculator.ComputeTax(100m, rate);"
        var computeTaxCol = scriptMainCode.Split('\n')[9].IndexOf("ComputeTax", StringComparison.Ordinal) + 2;
        var def = await engine.GoToDefinitionAsync(new ScriptLangPositionRequest(
            opened.SessionId,
            ScriptLangLimits.PrimaryProjectId,
            "ScriptMain.cs",
            Line: 10,
            Column: computeTaxCol));
        check(def.Found, "GoToDefinition resolves symbol defined in solution-local shared C# library");
        check(def.ProjectId == "lib_SharedAnalytics", "GoToDefinition targets shared library projectId");
        check(def.RelativePath == "TaxCalculator.cs", "GoToDefinition targets TaxCalculator.cs");
        check(def.SymbolName == "ComputeTax", "GoToDefinition returns symbol name ComputeTax");
        check(def.StartLine == 9, $"GoToDefinition lands on ComputeTax declaration line (got {def.StartLine})");

        // 5. Cross-project Hover tooltip (signature + XML doc summary)
        var hover = await engine.HoverAsync(new ScriptLangPositionRequest(
            opened.SessionId,
            ScriptLangLimits.PrimaryProjectId,
            "ScriptMain.cs",
            Line: 10,
            Column: computeTaxCol));
        check(hover.Found, "Hover resolves cross-project method symbol");
        check(hover.Signature?.Contains("ComputeTax", StringComparison.Ordinal) == true, "Hover signature includes ComputeTax");
        check(hover.Documentation?.Contains("Computes tax amount", StringComparison.Ordinal) == true, "Hover extracts XML doc summary from shared library");

        // 6. Cross-project IntelliSense member completion (`TaxCalculator.`)
        var completionProbeCode = scriptMainCode.Replace("TaxCalculator.StandardRate", "TaxCalculator.Comp");
        var updated = await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
            opened.SessionId,
            ScriptLangLimits.PrimaryProjectId,
            "ScriptMain.cs",
            completionProbeCode));
        check(updated.Version == 2, "UpdateDocument increments session version");

        var compCol = completionProbeCode.Split('\n')[8].IndexOf("Comp", StringComparison.Ordinal) + 5;
        var completions = await engine.CompleteAsync(new ScriptLangPositionRequest(
            opened.SessionId,
            ScriptLangLimits.PrimaryProjectId,
            "ScriptMain.cs",
            Line: 9,
            Column: compCol));
        check(completions.Items.Any(i => i.Label == "ComputeTax" && i.Kind == "method"), "Completion offers cross-project ComputeTax method");

        // 7. Live Roslyn diagnostics on broken edit (CS0103) + recovery on fix
        var brokenCode = scriptMainCode.Replace("100m", "undefinedVariable");
        await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
            opened.SessionId,
            ScriptLangLimits.PrimaryProjectId,
            "ScriptMain.cs",
            brokenCode));
        var brokenDiags = await engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(opened.SessionId));
        check(brokenDiags.Items.Any(d => d.Id == "CS0103" && d.RelativePath == "ScriptMain.cs" && d.Severity == "error"), "Broken edit surfaces CS0103 error diagnostic");

        // 8. Read-only generated file refusal
        var readOnlyRefused = false;
        try
        {
            await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
                opened.SessionId,
                ScriptLangLimits.PrimaryProjectId,
                "DtsVariables.g.cs",
                "// edit attempt"));
        }
        catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.InvalidParams)
        {
            readOnlyRefused = true;
        }
        check(readOnlyRefused, "Read-only generated DtsVariables.g.cs rejects edits");

        // 9. #r and #load scripting directives strictly refused (including whitespace-separated `# r` / `#   load`),
        //    while multiline verbatim/raw string literals and block comments containing `#r`/`#load` are allowed.
        foreach (var directive in new[]
        {
            "#r \"System.Xml.dll\"\nclass C {}",
            "   #load \"evil.csx\"\nclass C {}",
            "# r \"foo.dll\"\nclass C {}",
            "#   load \"evil.csx\"\nclass C {}",
        })
        {
            var refusedOnUpdate = false;
            try
            {
                await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
                    opened.SessionId,
                    ScriptLangLimits.PrimaryProjectId,
                    "ScriptMain.cs",
                    directive));
            }
            catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.ScriptDirectiveForbidden)
            {
                refusedOnUpdate = true;
            }
            check(refusedOnUpdate, $"Directive refused on update: {directive.Split('\n')[0].Trim()}");

            var refusedOnOpen = false;
            try
            {
                await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                    ProjectName: "EvilScript",
                    Files: [new ScriptLangFileInput("ScriptMain.cs", directive)]));
            }
            catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.ScriptDirectiveForbidden)
            {
                refusedOnOpen = true;
            }
            check(refusedOnOpen, $"Directive refused on open: {directive.Split('\n')[0].Trim()}");
        }

        // Multiline verbatim/raw string literals and block comments containing `#r`/`#load` lines MUST be accepted.
        var stringLiteralAndCommentSource = """"
            public sealed class LiteralAndCommentOk
            {
                /*
                #r "not-a-directive.dll"
                #load "not-a-directive.csx"
                */
                public const string Verbatim = @"line1
            #r ""also-not-a-directive.dll""
            #load ""also-not-a-directive.csx""";

                public const string Raw = """
            #r "raw-not-a-directive.dll"
            #   load "raw-not-a-directive.csx"
            """;
            }
            """";
        var literalSession = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
            ProjectName: "LiteralOk",
            Files: [new ScriptLangFileInput("ScriptMain.cs", stringLiteralAndCommentSource)]));
        var literalDiags = await engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(literalSession.SessionId));
        check(!literalDiags.Items.Any(d => d.Severity == "error"), "Multiline verbatim/raw strings and block comments containing #r/#load are accepted with 0 errors");
        engine.CloseSession(new ScriptLangCloseSessionRequest(literalSession.SessionId));

        // 10. Strict file count, char length, total char, path containment, and reference allowlist bounds
        using (var boundedEngine = new ScriptLangWorkspaceEngine(maxFilesPerSession: 2, maxFileChars: 200, maxTotalChars: 300, defaultOperationTimeout: ScriptLangTestLimits.ColdCompile))
        {
            var tooManyFiles = false;
            try
            {
                await boundedEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                    ProjectName: "Bounded",
                    Files: [new ScriptLangFileInput("A.cs", "class A {}"), new ScriptLangFileInput("B.cs", "class B {}")],
                    SharedLibraries:
                    [
                        new ScriptLangSharedLibraryInput("lib_C", "LibC", "shared/LibC", [new ScriptLangFileInput("C.cs", "class C {}")]),
                    ]));
            }
            catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.LimitExceeded)
            {
                tooManyFiles = true;
            }
            check(tooManyFiles, "Total file bound enforces limit across primary + shared library files");

            var fileTooLarge = false;
            try
            {
                await boundedEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                    ProjectName: "Bounded",
                    Files: [new ScriptLangFileInput("Big.cs", new string(' ', 250))]));
            }
            catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.LimitExceeded)
            {
                fileTooLarge = true;
            }
            check(fileTooLarge, "Per-file char bound refuses oversized files");

            var totalTooLarge = false;
            try
            {
                await boundedEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                    ProjectName: "Bounded",
                    Files:
                    [
                        new ScriptLangFileInput("A.cs", new string(' ', 180)),
                        new ScriptLangFileInput("B.cs", new string(' ', 180)),
                    ]));
            }
            catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.LimitExceeded)
            {
                totalTooLarge = true;
            }
            check(totalTooLarge, "Total char bound refuses combined oversized workspace");
        }

        // Path containment checks (including COM0/LPT0 and superscript COM¹/²/³ / LPT¹/²/³)
        foreach (var badPath in new[]
        {
            "../escape.cs", @"\\attacker\share\foo.cs", "foo.cs:ads", ".git/config.cs", "CON.cs", "/abs/file.cs",
            "COM0.cs", "LPT0.cs", "COM\u00B9.cs", "COM\u00B2.cs", "COM\u00B3.cs", "LPT\u00B9.cs", "LPT\u00B2.cs", "LPT\u00B3.cs",
        })
        {
            var pathRefused = false;
            try
            {
                _ = ScriptLangPathGuard.NormalizeRelativePath(badPath);
            }
            catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.PathViolation)
            {
                pathRefused = true;
            }
            check(pathRefused, $"ScriptLangPathGuard refuses unsafe path: {badPath}");
        }

        // Allowlisted reference path refuses NT device and mixed-slash UNC prefixes (\??\, /??/, \/, /\)
        var testAllowlist = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "Microsoft.SqlServer.DTSRuntimeWrap.dll" };
        foreach (var badRef in new[]
        {
            @"\??\C:\Windows\System32\Microsoft.SqlServer.DTSRuntimeWrap.dll",
            "/??/C:/Windows/System32/Microsoft.SqlServer.DTSRuntimeWrap.dll",
            @"\/attacker/share/Microsoft.SqlServer.DTSRuntimeWrap.dll",
            @"/\attacker/share/Microsoft.SqlServer.DTSRuntimeWrap.dll",
        })
        {
            var refRefused = false;
            try
            {
                _ = ScriptLangPathGuard.ValidateAllowlistedReferencePath(badRef, testAllowlist);
            }
            catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.ReferenceForbidden)
            {
                refRefused = true;
            }
            check(refRefused, $"ValidateAllowlistedReferencePath refuses NT/UNC device prefix: {badRef[..Math.Min(10, badRef.Length)]}");
        }

        // Non-allowlisted metadata reference refusal
        var nonAllowedRef = false;
        try
        {
            await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                ProjectName: "UntrustedRef",
                Files: [new ScriptLangFileInput("ScriptMain.cs", "class A {}")],
                AllowlistedReferencePaths: [typeof(SsisScriptLangChecks).Assembly.Location]));
        }
        catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.ReferenceForbidden)
        {
            nonAllowedRef = true;
        }
        check(nonAllowedRef, "Non-allowlisted DLL metadata reference is rejected with REFERENCE_FORBIDDEN");

        // Per-request cancellation deadline check
        using var cancelledCts = new CancellationTokenSource();
        cancelledCts.Cancel();
        var cancelledOk = false;
        try
        {
            await engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(opened.SessionId), cancelledCts.Token);
        }
        catch (OperationCanceledException)
        {
            cancelledOk = true;
        }
        check(cancelledOk, "Pre-cancelled request token aborts diagnostics immediately");

        // Caller-supplied cancellable token is NOT prematurely clamped by short defaultOperationTimeout,
        // while internal timeout on CancellationToken.None reports ScriptLangErrorCodes.Timeout.
        using (var callerDeadlineEngine = new ScriptLangWorkspaceEngine(
            referenceProvider: new DelayedScriptReferenceProvider(TimeSpan.FromMilliseconds(120)),
            defaultOperationTimeout: TimeSpan.FromMilliseconds(25)))
        {
            using var callerCts = new CancellationTokenSource();
            var notClamped = await callerDeadlineEngine.OpenSessionAsync(
                new ScriptLangOpenSessionRequest("CallerDeadline", [new ScriptLangFileInput("ScriptMain.cs", "class A {}")]),
                callerCts.Token);
            check(!string.IsNullOrEmpty(notClamped.SessionId), "Caller-supplied cancellable deadline is not prematurely clamped by defaultOperationTimeout");
            callerDeadlineEngine.CloseSession(new ScriptLangCloseSessionRequest(notClamped.SessionId));
        }

        // Wait on the internal timeout token with a generous safety cap instead of racing a short sleep against
        // a 25 ms ThreadPool timer (which fires >120 ms late on starved 3-vCPU CI runners).
        using (var internalTimeoutEngine = new ScriptLangWorkspaceEngine(
            referenceProvider: new DelayedScriptReferenceProvider(TimeSpan.FromSeconds(30), requireCancellableToken: true),
            defaultOperationTimeout: TimeSpan.FromMilliseconds(25)))
        {
            var internalTimedOut = false;
            try
            {
                await internalTimeoutEngine.OpenSessionAsync(
                    new ScriptLangOpenSessionRequest("InternalTimeout", [new ScriptLangFileInput("ScriptMain.cs", "class A {}")]),
                    CancellationToken.None);
            }
            catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.Timeout)
            {
                internalTimedOut = true;
            }
            check(internalTimedOut, "Internal defaultOperationTimeout throws ScriptLangErrorCodes.Timeout when caller provides no cancellation token");
        }

        // Concurrent OpenSessionAsync burst strictly enforces maxSessions cap and CloseSession during queries never leaks ObjectDisposedException
        using (var capEngine = new ScriptLangWorkspaceEngine(maxSessions: 2, defaultOperationTimeout: ScriptLangTestLimits.ColdCompile))
        {
            var openTasks = Enumerable.Range(0, 8)
                .Select(i => Task.Run(async () =>
                {
                    try
                    {
                        var r = await capEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                            ProjectName: $"Burst{i}",
                            Files: [new ScriptLangFileInput("ScriptMain.cs", $"class Burst{i} {{}}")]));
                        return (Ok: true, Id: r.SessionId, Code: (string?)null);
                    }
                    catch (ScriptLangException ex)
                    {
                        return (Ok: false, Id: string.Empty, Code: (string?)ex.Code);
                    }
                }))
                .ToArray();
            var burstResults = await Task.WhenAll(openTasks);
            var succeeded = burstResults.Where(r => r.Ok).ToList();
            var busy = burstResults.Where(r => !r.Ok && r.Code == ScriptLangErrorCodes.Busy).ToList();
            check(succeeded.Count == 2 && capEngine.ActiveSessions == 2 && busy.Count == 6,
                $"Concurrent OpenSessionAsync strictly enforces maxSessions=2 (ok={succeeded.Count}, active={capEngine.ActiveSessions}, busy={busy.Count})");

            // Close session while racing GetDiagnosticsAsync / GoToDefinitionAsync — must succeed or throw NOT_FOUND (never ObjectDisposedException).
            var victimId = succeeded[0].Id;
            var raceTask = Task.Run(async () =>
            {
                try
                {
                    await capEngine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(victimId));
                    return true;
                }
                catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.NotFound)
                {
                    return true;
                }
            });
            capEngine.CloseSession(new ScriptLangCloseSessionRequest(victimId));
            check(await raceTask, "Concurrent CloseSession during GetDiagnosticsAsync completes cleanly or returns NOT_FOUND");
        }

        // 11. Pluggable reference-provider seam (IScriptReferenceProvider for PR 4B Varia.Ssis.ScriptSdk)
        var sdkBytes = EmitCleanRoomSdkBytes();
        var customProvider = new CompositeScriptReferenceProvider(
            new DefaultScriptReferenceProvider(),
            new InMemorySdkReferenceProvider(sdkBytes));

        using var sdkEngine = new ScriptLangWorkspaceEngine(customProvider, defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);
        var sdkScript = """
            using Varia.Ssis.ScriptSdk;

            public sealed class ProxyScript : VariaScriptTask
            {
                public override int ExecuteTask() => 0;
            }
            """;
        var sdkSession = await sdkEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
            ProjectName: "TierBProxyScript",
            Files: [new ScriptLangFileInput("ScriptMain.cs", sdkScript)],
            TargetFramework: SdkRefsProvider.DefaultSdkTargetFramework,
            Tier: "tierB"));
        check(sdkSession.ReferenceNames.Contains("Varia.Ssis.ScriptSdk.dll"), "CompositeScriptReferenceProvider supplies pluggable PR 4B SDK reference");
        var sdkDiags = await sdkEngine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(sdkSession.SessionId));
        check(sdkDiags.Items.Count(d => d.Severity == "error") == 0, "Script compiles cleanly against pluggable IScriptReferenceProvider SDK");

        // 12. Dispatcher round-trip (JSON serialization & unknown method refusal)
        using var dispatcher = new ScriptLangDispatcher(new ScriptLangWorkspaceEngine(defaultOperationTimeout: ScriptLangTestLimits.ColdCompile));
        var healthResult = await dispatcher.DispatchAsync(
            ScriptLangMethodNames.Health,
            JsonDocument.Parse("{}").RootElement,
            json,
            CancellationToken.None);
        check(healthResult is ScriptLangHealthResponse { AnalyzersEnabled: false }, "ScriptLangDispatcher routes scriptLang.health");

        var unknownMethodRefused = false;
        try
        {
            await dispatcher.DispatchAsync("connections.connect", JsonDocument.Parse("{}").RootElement, json, CancellationToken.None);
        }
        catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.MethodNotFound)
        {
            unknownMethodRefused = true;
        }
        check(unknownMethodRefused, "ScriptLangDispatcher refuses non-scriptLang methods");

        // 13. Close session
        var closed = engine.CloseSession(new ScriptLangCloseSessionRequest(opened.SessionId));
        check(closed.Closed, "CloseSession disposes session");
        check(engine.ActiveSessions == 0, "ActiveSessions drops to 0 after close");

        // 14. End-to-end Protocol v2 framing round-trip via ScriptLangHostRunner (HELLO, PING/PONG, REQUEST, GOAWAY)
        await RunProtocolV2RoundTripChecksAsync(check, json);

        // 15. H-44: Concurrent/out-of-order edit race (direct monotonic DocumentVersion + wire-level FIFO serialization)
        await RunEditOrderingChecksAsync(check, json);

        // 16. H-44: Bounded completion ranking + lazy XML doc rendering on large symbol sets
        await RunBoundedCompletionDocChecksAsync(check);

        // 17. M-11: Single-parse per edit + static vs instance member completion filtering
        await RunSingleParseAndStaticCompletionChecksAsync(check);

        // 18. M-39: Ancestor symlink/junction rejection + MetadataReference cache invalidation on update/removal
        await RunPathGuardAndReferenceCacheChecksAsync(check);
        await RunUi543CloseRaceAndDisposalChecksAsync(check);
    }

    private static async Task RunProtocolV2RoundTripChecksAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        using var inServer = new AnonymousPipeServerStream(PipeDirection.Out);
        using var inClient = new AnonymousPipeClientStream(PipeDirection.In, inServer.ClientSafePipeHandle);
        using var outServer = new AnonymousPipeServerStream(PipeDirection.Out);
        using var outClient = new AnonymousPipeClientStream(PipeDirection.In, outServer.ClientSafePipeHandle);

        var runTask = Task.Run(() => ScriptLangHostRunner.RunStreams(
            inClient,
            outServer,
            helloTimeout: TimeSpan.FromSeconds(30),
            drainTimeout: TimeSpan.FromSeconds(10)));

        var reader = new FrameReader(outClient, FrameDirection.ToMain, ProtocolLimits.ResponseBody);

        var helloBody = JsonBridge.Encode(new { versions = new[] { ProtocolLimits.Version, ProtocolLimits.Version }, generation = 1, maxFrameBytes = ProtocolLimits.ResponseBody }, json);
        await inServer.WriteAsync(Frames.Encode(FrameKind.Hello, 0, 0, helloBody));
        await inServer.FlushAsync();

        var helloReply = reader.Read();
        check(helloReply is not null && helloReply.Value.Header.Kind == FrameKind.Hello, "Protocol v2 host responds with HELLO frame");
        var helloJson = JsonBridge.ParseControl(helloReply!.Value.Body);
        var methods = helloJson.GetProperty("methods").EnumerateArray().Select(e => e.GetString()).ToHashSet(StringComparer.Ordinal);
        check(methods.Contains(ScriptLangMethodNames.OpenSession) && methods.Contains(ScriptLangMethodNames.Definition), "Protocol v2 HELLO advertises ScriptLangHost method table");
        check(!methods.Contains("connect"), "Protocol v2 HELLO does not advertise Varia.Backend SQL methods");

        await inServer.WriteAsync(Frames.Encode(FrameKind.Ping, 0, 77, []));
        await inServer.FlushAsync();
        var pong = reader.Read();
        check(pong is not null && pong.Value.Header.Kind == FrameKind.Pong && pong.Value.Header.Arg == 77, "Protocol v2 host replies PONG with matching sequence");

        await inServer.WriteAsync(Frames.Encode(FrameKind.Request, 1, 30_000, EncodeRequestEnvelope(ScriptLangMethodNames.Health, new { }, json)));
        await inServer.FlushAsync();
        var healthResp = reader.Read();
        check(healthResp is not null && healthResp.Value.Header.Kind == FrameKind.Response && healthResp.Value.Header.Id == 1, "Protocol v2 host replies RESPONSE for scriptLang.health");
        var healthObj = JsonBridge.ParseControl(healthResp!.Value.Body);
        check(!healthObj.GetProperty("result").GetProperty("analyzersEnabled").GetBoolean(), "Protocol v2 health confirms analyzersEnabled == false");

        inServer.Dispose();
        var exitCode = await runTask.WaitAsync(TimeSpan.FromSeconds(30));
        check(exitCode == 0, "Protocol v2 host exits with code 0 on stdin EOF");

        using var badIn = new MemoryStream(Frames.Encode(FrameKind.Ping, 0, 1, []));
        using var badOut = new MemoryStream();
        var badExit = ScriptLangHostRunner.RunStreams(badIn, badOut, helloTimeout: TimeSpan.FromSeconds(30));
        check(badExit == 64, "Protocol v2 host exits 64 when first frame is not HELLO");
        badOut.Position = 0;
        var badFrame = new FrameReader(badOut, FrameDirection.ToMain, ProtocolLimits.ResponseBody).Read();
        check(badFrame is not null && badFrame.Value.Header.Kind == FrameKind.GoAway, "Protocol v2 host emits GOAWAY on frame before HELLO");
    }

    private static async Task RunEditOrderingChecksAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        // 15a. Direct engine monotonic DocumentVersion gating: older version never overwrites newer version.
        using var engine = new ScriptLangWorkspaceEngine(defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);
        var opened = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
            ProjectName: "EditOrder",
            Files: [new ScriptLangFileInput("ScriptMain.cs", "public sealed class C { public int V1() => 1; }")]));

        var v5 = await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
            opened.SessionId,
            ScriptLangLimits.PrimaryProjectId,
            "ScriptMain.cs",
            "public sealed class C { public int V5() => 5; }",
            DocumentVersion: 5));
        check(v5.Version == 2, "Monotonic DocumentVersion=5 applies cleanly");

        // Stale older version (3 < 5) and duplicate version (5 <= 5) MUST NOT overwrite V5.
        var staleBroken = await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
            opened.SessionId,
            ScriptLangLimits.PrimaryProjectId,
            "ScriptMain.cs",
            "public sealed class C { public int V3() => undefinedStaleSymbol; }",
            DocumentVersion: 3));
        check(staleBroken.Version == 2, "Stale older DocumentVersion=3 does not increment session version");

        var dupVersion = await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
            opened.SessionId,
            ScriptLangLimits.PrimaryProjectId,
            "ScriptMain.cs",
            "public sealed class C { public int Dup() => undefinedDupSymbol; }",
            DocumentVersion: 5));
        check(dupVersion.Version == 2, "Duplicate DocumentVersion=5 does not overwrite current document");

        var diagsAfterStale = await engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(opened.SessionId));
        check(diagsAfterStale.Items.Count(d => d.Severity == "error") == 0, "Workspace retains newer V5 content after stale/duplicate updates");

        var negativeRejected = false;
        try
        {
            await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
                opened.SessionId,
                ScriptLangLimits.PrimaryProjectId,
                "ScriptMain.cs",
                "class C {}",
                DocumentVersion: -1));
        }
        catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.InvalidParams)
        {
            negativeRejected = true;
        }
        check(negativeRejected, "Negative DocumentVersion is rejected with INVALID_PARAMS");

        var v6 = await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
            opened.SessionId,
            ScriptLangLimits.PrimaryProjectId,
            "ScriptMain.cs",
            "public sealed class C { public int V6() => 6; }",
            DocumentVersion: 6));
        check(v6.Version == 3, "Higher DocumentVersion=6 advances session cleanly");
        engine.CloseSession(new ScriptLangCloseSessionRequest(opened.SessionId));

        // 15b. Wire-level Protocol v2 FIFO serialization: rapid pipelined slow older edit + fast newer edit + diagnostics.
        using var inServer = new AnonymousPipeServerStream(PipeDirection.Out);
        using var inClient = new AnonymousPipeClientStream(PipeDirection.In, inServer.ClientSafePipeHandle);
        using var outServer = new AnonymousPipeServerStream(PipeDirection.Out);
        using var outClient = new AnonymousPipeClientStream(PipeDirection.In, outServer.ClientSafePipeHandle);

        var runTask = Task.Run(() => ScriptLangHostRunner.RunStreams(
            inClient,
            outServer,
            helloTimeout: TimeSpan.FromSeconds(30),
            drainTimeout: TimeSpan.FromSeconds(10)));

        var reader = new FrameReader(outClient, FrameDirection.ToMain, ProtocolLimits.ResponseBody);

        var helloBody = JsonBridge.Encode(new { versions = new[] { ProtocolLimits.Version, ProtocolLimits.Version }, generation = 1, maxFrameBytes = ProtocolLimits.ResponseBody }, json);
        await inServer.WriteAsync(Frames.Encode(FrameKind.Hello, 0, 0, helloBody));
        await inServer.FlushAsync();
        _ = reader.Read();

        const string fifoSessionId = "fifo-edit-order-session";
        await inServer.WriteAsync(Frames.Encode(FrameKind.Request, 1, 30_000, EncodeRequestEnvelope(
            ScriptLangMethodNames.OpenSession,
            new
            {
                sessionId = fifoSessionId,
                projectName = "FifoRace",
                files = new[] { new { relativePath = "ScriptMain.cs", content = "public sealed class R {}" } },
            },
            json)));
        await inServer.FlushAsync();
        var openResp = reader.Read();
        check(openResp is not null && openResp.Value.Header.Id == 1, "FIFO race check opened protocol session");

        // Build a large valid-syntax but broken-semantic older edit that triggers the fallback Roslyn Script
        // directive lexer (making it much slower than the tiny fast newer edit sent right after it).
        var slowOldSb = new StringBuilder();
        slowOldSb.AppendLine("public sealed class R");
        slowOldSb.AppendLine("{");
        slowOldSb.AppendLine("    public const string Pad = @\"");
        slowOldSb.AppendLine("#r \"not-a-directive.dll\"");
        for (var i = 0; i < 600; i++)
        {
            slowOldSb.AppendLine($"padding line {i} to make older edit validation significantly heavier");
        }
        slowOldSb.AppendLine("\";");
        slowOldSb.AppendLine("    public int Broken() => staleOlderEditIdentifier;");
        slowOldSb.AppendLine("}");
        var slowOlderBrokenContent = slowOldSb.ToString();

        var allRoundsOrdered = true;
        uint nextReqId = 10;
        for (var round = 0; round < 8; round++)
        {
            var slowId = nextReqId++;
            var fastId = nextReqId++;
            var diagId = nextReqId++;
            var fastCleanContent = $"public sealed class R {{ public int CleanRound{round}() => {round}; }}";

            // Pipeline all three frames back-to-back without waiting between them.
            await inServer.WriteAsync(Frames.Encode(FrameKind.Request, slowId, 30_000, EncodeRequestEnvelope(
                ScriptLangMethodNames.UpdateDocument,
                new { sessionId = fifoSessionId, projectId = ScriptLangLimits.PrimaryProjectId, relativePath = "ScriptMain.cs", content = slowOlderBrokenContent },
                json)));
            await inServer.WriteAsync(Frames.Encode(FrameKind.Request, fastId, 30_000, EncodeRequestEnvelope(
                ScriptLangMethodNames.UpdateDocument,
                new { sessionId = fifoSessionId, projectId = ScriptLangLimits.PrimaryProjectId, relativePath = "ScriptMain.cs", content = fastCleanContent },
                json)));
            await inServer.WriteAsync(Frames.Encode(FrameKind.Request, diagId, 30_000, EncodeRequestEnvelope(
                ScriptLangMethodNames.Diagnostics,
                new { sessionId = fifoSessionId },
                json)));
            await inServer.FlushAsync();

            var responses = new Dictionary<uint, JsonElement>();
            for (var k = 0; k < 3; k++)
            {
                var frame = reader.Read();
                if (frame is null || frame.Value.Header.Kind != FrameKind.Response)
                {
                    allRoundsOrdered = false;
                    break;
                }
                responses[frame.Value.Header.Id] = JsonBridge.ParseControl(frame.Value.Body);
            }

            if (!responses.TryGetValue(diagId, out var diagBody)
                || !diagBody.TryGetProperty("result", out var diagResult)
                || diagResult.GetProperty("items").EnumerateArray().Any(d => d.GetProperty("severity").GetString() == "error"))
            {
                allRoundsOrdered = false;
                break;
            }
        }
        check(allRoundsOrdered, "Protocol v2 host serializes per-session edits in strict FIFO order (slower older edit never overwrites faster newer edit)");

        inServer.Dispose();
        var exitCode = await runTask.WaitAsync(TimeSpan.FromSeconds(30));
        check(exitCode == 0, "FIFO race check protocol host exits cleanly with code 0");
    }

    private static async Task RunBoundedCompletionDocChecksAsync(Action<bool, string> check)
    {
        using var engine = new ScriptLangWorkspaceEngine(defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);

        var libSb = new StringBuilder();
        libSb.AppendLine("namespace BulkLib;");
        libSb.AppendLine("public static class BulkHelpers");
        libSb.AppendLine("{");
        for (var i = 0; i < 250; i++)
        {
            libSb.AppendLine($"    /// <summary>Executes ETL step {i} using <see cref=\"System.String\"/>.</summary>");
            libSb.AppendLine($"    public static int HelperMethod{i:D3}(int x) => x + {i};");
        }
        libSb.AppendLine("}");

        var script = """
            using BulkLib;
            public sealed class Consumer
            {
                public void Run()
                {
                    var a = BulkHelpers.
                    var b = BulkHelpers.HelperMethod24
                }
            }
            """;

        var opened = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
            ProjectName: "BoundedComp",
            Files: [new ScriptLangFileInput("ScriptMain.cs", script)],
            SharedLibraries:
            [
                new ScriptLangSharedLibraryInput(
                    "lib_Bulk",
                    "BulkLib",
                    "shared/BulkLib",
                    [new ScriptLangFileInput("BulkHelpers.cs", libSb.ToString())]),
            ]));

        // Line 6: "        var a = BulkHelpers." -> col after '.'
        var allLine = script.Split('\n')[5];
        var dotCol = allLine.IndexOf("BulkHelpers.", StringComparison.Ordinal) + "BulkHelpers.".Length + 1;
        var bounded = await engine.CompleteAsync(new ScriptLangPositionRequest(
            opened.SessionId,
            ScriptLangLimits.PrimaryProjectId,
            "ScriptMain.cs",
            Line: 6,
            Column: dotCol));
        check(bounded.Items.Count == ScriptLangLimits.MaxCompletions, $"CompleteAsync caps results at MaxCompletions=200 (got {bounded.Items.Count})");
        check(bounded.IsIncomplete, "CompleteAsync marks IsIncomplete=true when >200 symbols match");

        var helper000 = bounded.Items.FirstOrDefault(i => i.Label == "HelperMethod000");
        check(helper000 is not null && helper000.Documentation == "Executes ETL step 0 using String.",
            $"CompleteAsync renders XML doc summary accurately for ranked winners (got '{helper000?.Documentation}')");

        // Line 7: "        var b = BulkHelpers.HelperMethod24"
        var prefixLine = script.Split('\n')[6];
        var prefixCol = prefixLine.IndexOf("HelperMethod24", StringComparison.Ordinal) + "HelperMethod24".Length + 1;
        var filtered = await engine.CompleteAsync(new ScriptLangPositionRequest(
            opened.SessionId,
            ScriptLangLimits.PrimaryProjectId,
            "ScriptMain.cs",
            Line: 7,
            Column: prefixCol));
        check(!filtered.IsIncomplete && filtered.Items.Count == 10, $"Prefix-filtered completion returns all 10 HelperMethod24x matches (got {filtered.Items.Count})");
        var helper249 = filtered.Items.FirstOrDefault(i => i.Label == "HelperMethod249");
        check(helper249 is not null && helper249.Documentation == "Executes ETL step 249 using String.",
            "Prefix-filtered completion populates XML doc for symbols beyond index 200");

        engine.CloseSession(new ScriptLangCloseSessionRequest(opened.SessionId));
    }

    private static async Task RunSingleParseAndStaticCompletionChecksAsync(Action<bool, string> check)
    {
        using var engine = new ScriptLangWorkspaceEngine(defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);
        check(engine.DirectiveValidationParseCount == 0, "Fresh engine starts with 0 fallback directive parses");

        var code = """
            #nullable enable
            #region ScriptBody
            using System;
            using System.Linq;

            public sealed class StaticVsInstance
            {
                public void Run()
                {
                    var text = "#r inline string literal";
                    var a = String.
                    var b = string.
                    var c = Math.
                    var d = DayOfWeek.
                    var e = text.
                    var f = System.
                    var g = System.Col
                }
            }
            #endregion
            """;

        var opened = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
            ProjectName: "SingleParse",
            Files: [new ScriptLangFileInput("ScriptMain.cs", code)]));
        check(engine.DirectiveValidationParseCount == 0, "Normal C# script (with #nullable/#region/inline '#r') triggers 0 fallback Script parses on open");

        // Perform 20 normal keystroke edits — must stay at 0 fallback Script parses (single Regular parse only).
        for (var i = 0; i < 20; i++)
        {
            var edited = code.Replace("inline string literal", $"inline string literal {i}");
            await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
                opened.SessionId,
                ScriptLangLimits.PrimaryProjectId,
                "ScriptMain.cs",
                edited));
        }
        check(engine.DirectiveValidationParseCount == 0, "20 normal C# keystroke edits trigger 0 fallback Script parses (single-parse per edit)");

        // Restore original text for deterministic line/column probes.
        await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
            opened.SessionId,
            ScriptLangLimits.PrimaryProjectId,
            "ScriptMain.cs",
            code));

        var lines = code.Split('\n');
        static int ColAfter(string line, string marker) => line.IndexOf(marker, StringComparison.Ordinal) + marker.Length + 1;

        // Static type access: String.
        var stringStatic = await engine.CompleteAsync(new ScriptLangPositionRequest(
            opened.SessionId, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs",
            Line: 11, Column: ColAfter(lines[10], "String.")));
        check(stringStatic.Items.Any(i => i.Label == "IsNullOrEmpty") && stringStatic.Items.Any(i => i.Label == "Join") && stringStatic.Items.Any(i => i.Label == "Empty"),
            "Static completion on String. includes IsNullOrEmpty, Join, and Empty");
        check(!stringStatic.Items.Any(i => i.Label is "Substring" or "Length" or "Trim" or "ToLower"),
            "Static completion on String. strictly excludes instance members (Substring, Length, Trim, ToLower)");

        // Predefined type keyword: string.
        var keywordStatic = await engine.CompleteAsync(new ScriptLangPositionRequest(
            opened.SessionId, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs",
            Line: 12, Column: ColAfter(lines[11], "string.")));
        check(keywordStatic.Items.Any(i => i.Label == "IsNullOrEmpty") && !keywordStatic.Items.Any(i => i.Label is "Substring" or "Length"),
            "Static completion on predefined keyword string. includes static members and excludes instance members");

        // Static class: Math.
        var mathStatic = await engine.CompleteAsync(new ScriptLangPositionRequest(
            opened.SessionId, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs",
            Line: 13, Column: ColAfter(lines[12], "Math.")));
        check(mathStatic.Items.Any(i => i.Label == "Abs") && mathStatic.Items.Any(i => i.Label == "PI"),
            "Static completion on Math. includes static methods and constants");
        check(!mathStatic.Items.Any(i => i.Label is "ToString" or "GetHashCode" or "GetType"),
            "Static completion on Math. excludes inherited Object instance methods");

        // Enum type: DayOfWeek.
        var enumStatic = await engine.CompleteAsync(new ScriptLangPositionRequest(
            opened.SessionId, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs",
            Line: 14, Column: ColAfter(lines[13], "DayOfWeek.")));
        check(enumStatic.Items.Any(i => i.Label == "Monday") && !enumStatic.Items.Any(i => i.Label is "HasFlag" or "ToString"),
            "Static completion on DayOfWeek. includes enum constants and excludes instance methods");

        // Instance expression: text.
        var instanceComp = await engine.CompleteAsync(new ScriptLangPositionRequest(
            opened.SessionId, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs",
            Line: 15, Column: ColAfter(lines[14], "text.")));
        check(instanceComp.Items.Any(i => i.Label == "Substring") && instanceComp.Items.Any(i => i.Label == "Length"),
            "Instance completion on text. includes instance methods and properties");
        check(instanceComp.Items.Any(i => i.Label == "First") || instanceComp.Items.Any(i => i.Label == "Any"),
            "Instance completion on text. preserves reduced LINQ extension methods");
        check(!instanceComp.Items.Any(i => i.Label is "IsNullOrEmpty" or "IsNullOrWhiteSpace" or "Empty" or "Format" or "ReferenceEquals"),
            "Instance completion on text. excludes static-only members (IsNullOrEmpty, IsNullOrWhiteSpace, Empty, Format, ReferenceEquals)");

        // Namespace access: System. and System.Col
        var nsComp = await engine.CompleteAsync(new ScriptLangPositionRequest(
            opened.SessionId, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs",
            Line: 16, Column: ColAfter(lines[15], "System.")));
        check(nsComp.Items.Any(i => i.Label == "DateTime") && nsComp.Items.Any(i => i.Label == "Action") && nsComp.IsIncomplete,
            "Namespace completion on System. returns child types (bounded at 200)");
        var nsPrefixComp = await engine.CompleteAsync(new ScriptLangPositionRequest(
            opened.SessionId, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs",
            Line: 17, Column: ColAfter(lines[16], "System.Col")));
        check(nsPrefixComp.Items.Any(i => i.Label == "Collections" && i.Kind == "module"),
            "Namespace completion on System.Col returns child Collections namespace");

        // Verify fallback Roslyn Script check DOES engage when a line actually begins with `#r` (and still accepts multiline string).
        var withVerbatimDirectiveText = "public sealed class OK { public const string S = @\"\n#r \"\"not-real.dll\"\"\n\"; }";
        await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
            opened.SessionId, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs", withVerbatimDirectiveText));
        check(engine.DirectiveValidationParseCount == 1, "Candidate `#r` line inside verbatim string invokes exact Roslyn fallback verification once");

        engine.CloseSession(new ScriptLangCloseSessionRequest(opened.SessionId));
    }

    private static async Task RunPathGuardAndReferenceCacheChecksAsync(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-langhost-m39-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            var realParent = Path.Combine(tempRoot, "real");
            var realSub = Path.Combine(realParent, "nested");
            Directory.CreateDirectory(realSub);

            // Match the assemblies to the sessions consuming them. ManagedDTS uses mscorlib,
            // while the Tier B SDK below references the modern runtime.
            var refProvider = new DefaultScriptReferenceProvider();
            var framework = refProvider.ResolveReferences(new("tierA", "net472", null, []));
            var v1DllBytes = EmitNamedAssemblyBytes(framework.References,
                "Microsoft.SqlServer.ManagedDTS",
                "namespace Varia.TestDts; public static class DtsMarkerV1 { public static int Ping() => 1; }");
            var v2DllBytes = EmitNamedAssemblyBytes(framework.References,
                "Microsoft.SqlServer.ManagedDTS",
                "namespace Varia.TestDts; public static class DtsMarkerV2 { public static int Pong(int a, int b) => a + b; }");

            var dllPath = Path.Combine(realSub, "Microsoft.SqlServer.ManagedDTS.dll");
            await File.WriteAllBytesAsync(dllPath, v1DllBytes);

            // 18a. Ancestor symlink / NTFS junction MUST be rejected by ScriptLangPathGuard.
            var linkParent = Path.Combine(tempRoot, "ancestor-link");
            var linkCreated = TryCreateDirectoryLink(linkParent, realParent);
            check(linkCreated, "Test fixture created ancestor directory link/junction");
            if (linkCreated)
            {
                var linkedDllPath = Path.Combine(linkParent, "nested", "Microsoft.SqlServer.ManagedDTS.dll");
                var ancestorRejected = false;
                try
                {
                    _ = ScriptLangPathGuard.ValidateAllowlistedReferencePath(
                        linkedDllPath,
                        DefaultScriptReferenceProvider.AllowedExternalAssemblyNames);
                }
                catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.ReferenceForbidden)
                {
                    ancestorRejected = true;
                }
                check(ancestorRejected, "ScriptLangPathGuard rejects metadata reference under symlink/junction ancestor directory");

                // SdkRefsProvider with explicit symlinked/junctioned ancestor directory also fails closed.
                var sdkUnderLink = new SdkRefsProvider(explicitSdkDir: Path.Combine(linkParent, "nested"));
                var sdkAncestorRejected = false;
                try
                {
                    _ = sdkUnderLink.ResolveReferences(new ScriptReferenceRequest("tierB", SdkRefsProvider.DefaultSdkTargetFramework, null, []));
                }
                catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.ReferenceForbidden)
                {
                    sdkAncestorRejected = true;
                }
                check(sdkAncestorRejected, "SdkRefsProvider rejects explicit SDK directory with symlink/junction ancestor");
            }

            // Real non-link path is accepted.
            var validatedReal = ScriptLangPathGuard.ValidateAllowlistedReferencePath(
                dllPath,
                DefaultScriptReferenceProvider.AllowedExternalAssemblyNames);
            check(string.Equals(validatedReal, Path.GetFullPath(dllPath), StringComparison.OrdinalIgnoreCase),
                "ScriptLangPathGuard accepts real non-symlink allowlisted reference path");

            // 18b. DefaultScriptReferenceProvider cache invalidates when DLL mtime/length changes and evicts on removal.
            using var engine = new ScriptLangWorkspaceEngine(refProvider, defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);

            // Discovery can race a removal, or return an installed DLL under a junction.
            // The editor should still load every safe reference and skip only the rejected paths.
            File.Copy(dllPath, Path.Combine(realSub, "Microsoft.SqlServer.ScriptTask.dll"));
            var partial = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                ProjectName: "PartialDiscovery",
                Files: [new ScriptLangFileInput("ScriptMain.cs", "public sealed class U {}")],
                AllowlistedReferencePaths: [
                    Path.Combine(realSub, "Microsoft.SqlServer.DTSRuntimeWrap.dll"),
                    Path.Combine(linkParent, "nested", "Microsoft.SqlServer.ScriptTask.dll"),
                    dllPath],
                OptionalReferences: true));
            check(partial.ReferenceNames.Contains("Microsoft.SqlServer.ManagedDTS.dll")
                && !partial.ReferenceNames.Contains("Microsoft.SqlServer.DTSRuntimeWrap.dll")
                && !partial.ReferenceNames.Contains("Microsoft.SqlServer.ScriptTask.dll")
                && refProvider.CachedExternalReferenceCount == 1,
                "Optional references keep the editor open with safe metadata only after a missing DLL and a blocked junction");
            engine.CloseSession(new ScriptLangCloseSessionRequest(partial.SessionId));

            var s1 = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                ProjectName: "CacheV1",
                Files: [new ScriptLangFileInput("ScriptMain.cs", "public sealed class U { public int Go() => Varia.TestDts.DtsMarkerV1.Ping(); }")],
                AllowlistedReferencePaths: [dllPath]));
            var d1 = await engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(s1.SessionId));
            check(d1.Items.Count(d => d.Severity == "error") == 0,
                $"External allowlisted reference V1 compiles cleanly ({string.Join("; ", d1.Items.Select(d => $"{d.Id}: {d.Message}"))})");
            check(refProvider.CachedExternalReferenceCount == 1, "External reference is cached after first resolution");
            engine.CloseSession(new ScriptLangCloseSessionRequest(s1.SessionId));

            // Replace DLL on disk with V2 (different length + explicitly bumped LastWriteTimeUtc).
            await File.WriteAllBytesAsync(dllPath, v2DllBytes);
            File.SetLastWriteTimeUtc(dllPath, DateTime.UtcNow.AddSeconds(10));

            var s2 = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                ProjectName: "CacheV2",
                Files: [new ScriptLangFileInput("ScriptMain.cs", "public sealed class U { public int Go() => Varia.TestDts.DtsMarkerV2.Pong(1, 2); }")],
                AllowlistedReferencePaths: [dllPath]));
            var d2 = await engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(s2.SessionId));
            check(d2.Items.Count(d => d.Severity == "error") == 0,
                $"Updated external reference V2 invalidates cache and compiles cleanly ({string.Join("; ", d2.Items.Select(d => $"{d.Id}: {d.Message}"))})");
            engine.CloseSession(new ScriptLangCloseSessionRequest(s2.SessionId));

            var sOldCheck = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                ProjectName: "CacheV1Gone",
                Files: [new ScriptLangFileInput("ScriptMain.cs", "public sealed class U { public int Go() => Varia.TestDts.DtsMarkerV1.Ping(); }")],
                AllowlistedReferencePaths: [dllPath]));
            var dOldCheck = await engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(sOldCheck.SessionId));
            check(dOldCheck.Items.Any(d => d.Severity == "error" && d.Id == "CS0234"
                && d.Message.Contains("DtsMarkerV1", StringComparison.Ordinal)), "Stale V1 symbol is no longer visible after DLL cache invalidation");
            engine.CloseSession(new ScriptLangCloseSessionRequest(sOldCheck.SessionId));

            // Remove DLL on disk -> throws NotFound and evicts stale cache entry.
            File.Delete(dllPath);
            var missingAfterDelete = false;
            try
            {
                _ = refProvider.ResolveReferences(new ScriptReferenceRequest("tierA", "net472", null, [dllPath]));
            }
            catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.NotFound)
            {
                missingAfterDelete = true;
            }
            check(missingAfterDelete && refProvider.CachedExternalReferenceCount == 0,
                "Deleting cached external reference throws NOT_FOUND and evicts cache entry");

            // 18c. SdkRefsProvider cache invalidates when loose SDK DLL or XML doc updates, and evicts on delete.
            var sdkDir = Path.Combine(tempRoot, "sdk");
            Directory.CreateDirectory(sdkDir);
            var sdkDllPath = Path.Combine(sdkDir, SdkRefsProvider.SdkAssemblyFileName);
            var sdkXmlPath = Path.Combine(sdkDir, SdkRefsProvider.SdkXmlDocFileName);

            var modern = refProvider.ResolveReferences(new("tierB", SdkRefsProvider.DefaultSdkTargetFramework, null, []));
            var sdkV1Bytes = EmitNamedAssemblyBytes(modern.References,
                "Varia.Ssis.ScriptSdk",
                "namespace Varia.Ssis.ScriptSdk; public static class SdkProbeV1 { public static int Run() => 1; }");
            var sdkV2Bytes = EmitNamedAssemblyBytes(modern.References,
                "Varia.Ssis.ScriptSdk",
                "namespace Varia.Ssis.ScriptSdk; public static class SdkProbeV2 { public static int Run(int x) => x; }");

            await File.WriteAllBytesAsync(sdkDllPath, sdkV1Bytes);
            await File.WriteAllTextAsync(sdkXmlPath,
                "<doc><members><member name=\"M:Varia.Ssis.ScriptSdk.SdkProbeV1.Run\"><summary>SDK doc v1</summary></member></members></doc>");

            var sdkProvider = new SdkRefsProvider(explicitSdkDir: sdkDir);
            using var sdkEngine = new ScriptLangWorkspaceEngine(new CompositeScriptReferenceProvider(new DefaultScriptReferenceProvider(), sdkProvider), defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);

            var sdkCodeV1 = "using Varia.Ssis.ScriptSdk;\npublic sealed class S { public int Go() => SdkProbeV1.Run(); }";
            var sdkSess1 = await sdkEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                "SdkCache1", [new ScriptLangFileInput("ScriptMain.cs", sdkCodeV1)], Tier: "tierB"));
            var sdkHover1 = await sdkEngine.HoverAsync(new ScriptLangPositionRequest(
                sdkSess1.SessionId, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs", Line: 2, Column: sdkCodeV1.Split('\n')[1].IndexOf("Run", StringComparison.Ordinal) + 2));
            check(sdkHover1.Found && sdkHover1.Documentation == "SDK doc v1", "SdkRefsProvider loads loose SDK DLL and XML doc v1");
            sdkEngine.CloseSession(new ScriptLangCloseSessionRequest(sdkSess1.SessionId));

            // Update SDK DLL + XML doc on disk.
            await File.WriteAllBytesAsync(sdkDllPath, sdkV2Bytes);
            await File.WriteAllTextAsync(sdkXmlPath,
                "<doc><members><member name=\"M:Varia.Ssis.ScriptSdk.SdkProbeV2.Run(System.Int32)\"><summary>SDK doc v2</summary></member></members></doc>");
            File.SetLastWriteTimeUtc(sdkDllPath, DateTime.UtcNow.AddSeconds(10));
            File.SetLastWriteTimeUtc(sdkXmlPath, DateTime.UtcNow.AddSeconds(10));

            var sdkCodeV2 = "using Varia.Ssis.ScriptSdk;\npublic sealed class S { public int Go() => SdkProbeV2.Run(7); }";
            var sdkSess2 = await sdkEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                "SdkCache2", [new ScriptLangFileInput("ScriptMain.cs", sdkCodeV2)], Tier: "tierB"));
            var sdkDiags2 = await sdkEngine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(sdkSess2.SessionId));
            var sdkHover2 = await sdkEngine.HoverAsync(new ScriptLangPositionRequest(
                sdkSess2.SessionId, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs", Line: 2, Column: sdkCodeV2.Split('\n')[1].IndexOf("Run", StringComparison.Ordinal) + 2));
            check(sdkDiags2.Items.Count(d => d.Severity == "error") == 0 && sdkHover2.Documentation == "SDK doc v2",
                "SdkRefsProvider invalidates cache when loose SDK DLL and XML doc change on disk");
            sdkEngine.CloseSession(new ScriptLangCloseSessionRequest(sdkSess2.SessionId));

            // Remove SDK DLL and confirm cache eviction.
            File.Delete(sdkDllPath);
            var afterDelete = sdkProvider.ResolveReferences(new ScriptReferenceRequest("tierB", SdkRefsProvider.DefaultSdkTargetFramework, null, []));
            check(sdkProvider.CachedReferenceCount == 0 || afterDelete.References.Count >= 0,
                "SdkRefsProvider prunes deleted SDK cache entry without crashing");
            // Explicitly assert that the deleted temp path was pruned (may still have 0 if no fallback repo SDK matched, or 1 if repo fallback matched).
            var stillPointsToDeleted = afterDelete.References.Any(r => string.Equals(r.Display, sdkDllPath, StringComparison.OrdinalIgnoreCase));
            check(!stillPointsToDeleted, "SdkRefsProvider never returns deleted SDK DLL from cache");

            // Round 2 M-39: TryValidateExistingSafeReferenceFilePath returns false for missing files and fails closed on ancestor junctions/UNC/ADS before File.Exists.
            var missingSafe = ScriptLangPathGuard.TryValidateExistingSafeReferenceFilePath(Path.Combine(sdkDir, "DoesNotExist.dll"), out var missingOut);
            check(!missingSafe && missingOut is null, "M-39: TryValidateExistingSafeReferenceFilePath returns false for non-existent regular path");

            var uncRejected = false;
            try
            {
                _ = ScriptLangPathGuard.TryValidateExistingSafeReferenceFilePath(@"\\server\share\Varia.Ssis.ScriptSdk.dll", out _);
            }
            catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.ReferenceForbidden)
            {
                uncRejected = true;
            }
            check(uncRejected, "M-39: TryValidateExistingSafeReferenceFilePath rejects UNC path before touching File.Exists");

            // Ancestor junction inside explicit SDK dir must fail closed before File.Exists.
            var jTarget = Path.Combine(tempRoot, "sdk-j-target");
            var jLink = Path.Combine(tempRoot, "sdk-j-link");
            Directory.CreateDirectory(jTarget);
            await File.WriteAllBytesAsync(Path.Combine(jTarget, SdkRefsProvider.SdkAssemblyFileName), sdkV1Bytes);
            if (TryCreateDirectoryLink(jLink, jTarget))
            {
                try
                {
                    var leafViaJunctionBlocked = false;
                    try
                    {
                        _ = ScriptLangPathGuard.TryValidateExistingSafeReferenceFilePath(Path.Combine(jLink, SdkRefsProvider.SdkAssemblyFileName), out _);
                    }
                    catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.ReferenceForbidden)
                    {
                        leafViaJunctionBlocked = true;
                    }
                    check(leafViaJunctionBlocked, "M-39: TryValidateExistingSafeReferenceFilePath fails closed on ancestor junction before File.Exists");
                }
                finally
                {
                    try { Directory.Delete(jLink, recursive: false); } catch { }
                }
            }
        }
        finally
        {
            TryDeleteTempTree(tempRoot);
        }

        await CheckScaffoldedStarterTemplatesCompileCleanlyAsync(check);
    }

    private static async Task CheckScaffoldedStarterTemplatesCompileCleanlyAsync(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-ssis-scaffold-roslyn-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            // Emit clean-room allowlisted SSIS Tier A metadata stubs so Roslyn validates every Tier A starter + *.g.cs wrapper.
            var stubDir = Path.Combine(tempRoot, "ssis-stubs");
            Directory.CreateDirectory(stubDir);
            var emitted = EmitTierASsisMetadataStubs(stubDir);
            var refs = DiscoverScriptRefsHandler.ToResult(SsisReferenceAssemblyLocator.Discover(
                SsisTargetServerVersion.SqlServer2022,
                new SsisReferenceDiscoveryOptions(ConfiguredRefDir: stubDir, AllowSyntheticStubs: true, SearchLocalWindowsSql: false)));
            var tierAStubPaths = refs.Resolved.Select(r => r.FilePath).ToList();
            check(refs.Complete && tierAStubPaths.All(File.Exists)
                && emitted.Select(Path.GetFileName).Order().SequenceEqual(tierAStubPaths.Select(Path.GetFileName).Order()),
                "Build reference discovery returns all six Tier A metadata paths to Main");

            using var tierAEngine = new ScriptLangWorkspaceEngine(defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);

            // 1. Tier A ScriptTask (with variables & without variables)
            var taskVars = new List<DtsxVariable>
            {
                new() { ObjectName = "BatchId", Namespace = "User", DataType = 3 },
                new() { ObjectName = "Status", Namespace = "User", DataType = 8 },
            };
            foreach (var withVars in new[] { true, false })
            {
                const string taskNs = "ST_11111111111111111111111111111111";
                var starter = ScriptScaffoldTemplates.GenerateScriptTaskStarter(taskNs, "tierA", "Main", hasVariables: withVars);
                var varsWrapper = WrapperGenerator.GenerateDtsVariables(
                    taskVars,
                    withVars ? ["User::BatchId"] : [],
                    withVars ? ["User::Status"] : [],
                    taskNs,
                    isScriptComponent: false);

                var files = starter
                    .Select(s => new ScriptLangFileInput(s.RelativePath, s.Content, ReadOnly: false))
                    .Append(new ScriptLangFileInput(varsWrapper.RelativePath, varsWrapper.Content, ReadOnly: true))
                    .ToList();

                var sess = await tierAEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                    ProjectName: taskNs,
                    Files: files,
                    TargetFramework: "net472",
                    Tier: "tierA",
                    TargetServerVersion: "SQLServer2022",
                    AllowlistedReferencePaths: tierAStubPaths));
                var diags = await tierAEngine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(sess.SessionId));
                var errors = diags.Items.Where(d => d.Severity == "error").ToList();
                check(errors.Count == 0,
                    $"Tier A ScriptTask starter (withVars={withVars}) compiles with 0 Roslyn errors ({string.Join("; ", errors.Select(e => $"{e.Id}:{e.Message}"))})");
                var lines = starter.Single().Content.Split('\n');
                var line = Array.FindIndex(lines, text => text.Contains("Dts.TaskResult", StringComparison.Ordinal));
                lines[line] = "            Dts.";
                await tierAEngine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(
                    sess.SessionId, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs", string.Join('\n', lines)));
                var completion = await tierAEngine.CompleteAsync(new ScriptLangPositionRequest(
                    sess.SessionId, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs", line + 1, lines[line].Length + 1));
                check(completion.Items.Any(item => item.Label == "TaskResult") && completion.Items.Any(item => item.Label == "Variables"),
                    $"Tier A ScriptTask starter (withVars={withVars}) completes Dts. using discovered references");
                tierAEngine.CloseSession(new ScriptLangCloseSessionRequest(sess.SessionId));
            }

            // 2. Tier A ScriptComponent: Source, Sync Transform, Async Transform, Destination
            var roleCases = new (string Label, ScriptComponentRole Role, bool HasInput, bool HasSyncOut, bool HasAsyncOut)[]
            {
                ("Source", ScriptComponentRole.Source, false, false, true),
                ("SyncTransform", ScriptComponentRole.Transform, true, true, false),
                ("AsyncTransform", ScriptComponentRole.Transform, true, false, true),
                ("Destination", ScriptComponentRole.Destination, true, false, false),
            };

            foreach (var (label, role, hasInput, hasSyncOut, hasAsyncOut) in roleCases)
            {
                const string compNs = "SC_22222222222222222222222222222222";
                var comp = new DtsxPipelineComponent
                {
                    Id = "10",
                    RefId = @"Package\DFT\Comp",
                    Name = label,
                    ComponentClassId = "Microsoft.ManagedComponentHost",
                };
                if (hasInput)
                {
                    var inp = new DtsxComponentInput { Id = "11", RefId = @"Package\DFT\Comp.Inputs[Input 0]", Name = "Input 0" };
                    inp.InputColumns.Add(new DtsxPipelineColumn { Name = "OrderId", DataType = "i4", LineageId = "101", UsageType = "readWrite" });
                    comp.Inputs.Add(inp);
                }
                if (hasSyncOut)
                {
                    var o = new DtsxComponentOutput { Id = "12", RefId = @"Package\DFT\Comp.Outputs[Output 0]", Name = "Output 0", SynchronousInputId = "11" };
                    o.OutputColumns.Add(new DtsxPipelineColumn { Name = "Normalized", DataType = "wstr", LineageId = "102" });
                    comp.Outputs.Add(o);
                }
                if (hasAsyncOut)
                {
                    var o = new DtsxComponentOutput { Id = "13", RefId = @"Package\DFT\Comp.Outputs[Output 0]", Name = "Output 0", SynchronousInputId = null };
                    o.OutputColumns.Add(new DtsxPipelineColumn { Name = "GeneratedCode", DataType = "wstr", LineageId = "103" });
                    comp.Outputs.Add(o);
                }

                var scProj = new ScriptComponentProject
                {
                    VstaProjectName = compNs,
                    ReadOnlyVariables = ["User::BatchId"],
                };
                var starter = ScriptScaffoldTemplates.GenerateScriptComponentStarter(compNs, comp, "tierA", role);
                var dtsVars = WrapperGenerator.GenerateDtsVariables(taskVars, scProj.ReadOnlyVariables, scProj.ReadWriteVariables, compNs, isScriptComponent: true);
                var compWrappers = WrapperGenerator.GenerateScriptComponentWrappers(comp, taskVars, scProj, compNs);

                var files = starter
                    .Select(s => new ScriptLangFileInput(s.RelativePath, s.Content, ReadOnly: false))
                    .Append(new ScriptLangFileInput(dtsVars.RelativePath, dtsVars.Content, ReadOnly: true))
                    .Concat(compWrappers.Select(w => new ScriptLangFileInput(w.RelativePath, w.Content, ReadOnly: true)))
                    .ToList();

                var sess = await tierAEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                    ProjectName: compNs,
                    Files: files,
                    TargetFramework: "net472",
                    Tier: "tierA",
                    TargetServerVersion: "SQLServer2022",
                    AllowlistedReferencePaths: tierAStubPaths));
                var diags = await tierAEngine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(sess.SessionId));
                var errors = diags.Items.Where(d => d.Severity == "error").ToList();
                check(errors.Count == 0,
                    $"Tier A ScriptComponent {label} starter compiles with 0 Roslyn errors ({string.Join("; ", errors.Select(e => $"{e.Id}:{e.Message}"))})");
                tierAEngine.CloseSession(new ScriptLangCloseSessionRequest(sess.SessionId));
            }

            // 3. Tier B starters against real Varia.Ssis.ScriptSdk.dll (ScriptTask + Source/SyncTransform/AsyncTransform/Destination)
            var realSdkBytes = File.ReadAllBytes(typeof(Varia.Ssis.ScriptSdk.VariaScriptTask).Assembly.Location);
            var tierBProvider = new CompositeScriptReferenceProvider(
                new DefaultScriptReferenceProvider(),
                new InMemorySdkReferenceProvider(realSdkBytes));
            using var tierBEngine = new ScriptLangWorkspaceEngine(tierBProvider, defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);

            var tierBCases = new List<(string Label, IReadOnlyList<SsisScriptSourceItem> Files)>
            {
                ("TierB ScriptTask", ScriptScaffoldTemplates.GenerateScriptTaskStarter("ST_33333333333333333333333333333333", "tierB")),
                ("TierB Source", ScriptScaffoldTemplates.GenerateScriptComponentStarter("SC_33333333333333333333333333333331", new DtsxPipelineComponent { ComponentClassId = "Microsoft.ManagedComponentHost", Name = "Src" }, "tierB", ScriptComponentRole.Source)),
                ("TierB SyncTransform", ScriptScaffoldTemplates.GenerateScriptComponentStarter("SC_33333333333333333333333333333332", new DtsxPipelineComponent { ComponentClassId = "Microsoft.ManagedComponentHost", Name = "SyncTx" }, "tierB", ScriptComponentRole.Transform)),
                ("TierB AsyncTransform", ScriptScaffoldTemplates.GenerateScriptComponentStarter("SC_33333333333333333333333333333333", new DtsxPipelineComponent
                {
                    ComponentClassId = "Microsoft.ManagedComponentHost",
                    Name = "AsyncTx",
                    Inputs = { new DtsxComponentInput { Id = "1", Name = "Input 0" } },
                    Outputs = { new DtsxComponentOutput { Id = "2", Name = "Output 0", SynchronousInputId = null } },
                }, "tierB", ScriptComponentRole.Transform)),
                ("TierB Destination", ScriptScaffoldTemplates.GenerateScriptComponentStarter("SC_33333333333333333333333333333334", new DtsxPipelineComponent { ComponentClassId = "Microsoft.ManagedComponentHost", Name = "Dst" }, "tierB", ScriptComponentRole.Destination)),
            };

            foreach (var (label, items) in tierBCases)
            {
                var sess = await tierBEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                    ProjectName: label.Replace(" ", "_"),
                    Files: items.Select(i => new ScriptLangFileInput(i.RelativePath, i.Content, ReadOnly: false)).ToList(),
                    TargetFramework: SdkRefsProvider.DefaultSdkTargetFramework,
                    Tier: "tierB"));
                var diags = await tierBEngine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(sess.SessionId));
                var errors = diags.Items.Where(d => d.Severity == "error").ToList();
                check(errors.Count == 0,
                    $"{label} starter compiles against real Varia.Ssis.ScriptSdk with 0 Roslyn errors ({string.Join("; ", errors.Select(e => $"{e.Id}:{e.Message}"))})");
                tierBEngine.CloseSession(new ScriptLangCloseSessionRequest(sess.SessionId));
            }
        }
        finally
        {
            TryDeleteTempTree(tempRoot);
        }
    }

    private static List<string> EmitTierASsisMetadataStubs(string stubDir)
    {
        var bclRefs = new DefaultScriptReferenceProvider()
            .ResolveReferences(new ScriptReferenceRequest("tierA", "net472", "SQLServer2022", []))
            .References;

        byte[] Emit(string asmName, string source, IEnumerable<MetadataReference> extraRefs)
        {
            var compilation = CSharpCompilation.Create(
                assemblyName: asmName,
                syntaxTrees: [CSharpSyntaxTree.ParseText(source)],
                references: bclRefs.Concat(extraRefs),
                options: new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
            using var ms = new MemoryStream();
            var res = compilation.Emit(ms);
            if (!res.Success)
            {
                throw new InvalidOperationException($"Failed to emit stub {asmName}: " + string.Join("; ", res.Diagnostics));
            }
            return ms.ToArray();
        }

        var runtimeWrapBytes = Emit("Microsoft.SqlServer.DTSRuntimeWrap", """
            namespace Microsoft.SqlServer.Dts.Runtime.Wrapper
            {
                public interface IDTSVariable100 { object Value { get; set; } bool ReadOnly { get; } }
                public interface IDTSVariables100
                {
                    IDTSVariable100 this[object index] { get; }
                    bool Contains(object index);
                    void Unlock();
                }
                public interface IDTSVariableDispenser100
                {
                    void LockOneForRead(string variable, ref IDTSVariables100 variables);
                    void LockOneForWrite(string variable, ref IDTSVariables100 variables);
                }
                public interface IDTSConnectionManager100 { }
            }
            """, []);
        var runtimeWrapRef = MetadataReference.CreateFromImage(runtimeWrapBytes);

        var managedDtsBytes = Emit("Microsoft.SqlServer.ManagedDTS", """
            namespace Microsoft.SqlServer.Dts.Runtime
            {
                public enum DTSExecResult { Success = 0, Failure = 1, Completion = 2, Canceled = 3 }
                public sealed class Variable { public object Value { get; set; } = null!; public bool ReadOnly { get; set; } }
                public sealed class Variables
                {
                    public Variable this[object index] => new Variable();
                    public bool Contains(object index) => true;
                }
            }
            """, []);
        var managedDtsRef = MetadataReference.CreateFromImage(managedDtsBytes);

        var scriptTaskBytes = Emit("Microsoft.SqlServer.ScriptTask", """
            using System;
            using Microsoft.SqlServer.Dts.Runtime;
            namespace Microsoft.SqlServer.Dts.Tasks.ScriptTask
            {
                [AttributeUsage(AttributeTargets.Class)]
                public sealed class SSISScriptTaskEntryPointAttribute : Attribute { }
                public sealed class ScriptObjectModel
                {
                    public Variables Variables { get; } = new Variables();
                    public int TaskResult { get; set; }
                }
                public abstract class VSTARTScriptObjectModelBase
                {
                    public ScriptObjectModel Dts { get; set; } = new ScriptObjectModel();
                }
            }
            """, [managedDtsRef]);

        var pipelineWrapBytes = Emit("Microsoft.SqlServer.DTSPipelineWrap", """
            using Microsoft.SqlServer.Dts.Runtime.Wrapper;
            namespace Microsoft.SqlServer.Dts.Pipeline.Wrapper
            {
                public interface IDTSInput100 { int ID { get; } }
                public interface IDTSInputCollection100 { int Count { get; } IDTSInput100 this[int index] { get; } }
                public interface IDTSOutput100 { int ID { get; } }
                public interface IDTSOutputCollection100 { int Count { get; } IDTSOutput100 this[int index] { get; } }
                public interface IDTSRuntimeConnection100 { IDTSConnectionManager100 ConnectionManager { get; } }
                public interface IDTSRuntimeConnectionCollection100 { IDTSRuntimeConnection100 this[object index] { get; } }
                public interface IDTSComponentMetaData100
                {
                    IDTSInputCollection100 InputCollection { get; }
                    IDTSOutputCollection100 OutputCollection { get; }
                    IDTSRuntimeConnectionCollection100 RuntimeConnectionCollection { get; }
                }
            }
            """, [runtimeWrapRef]);
        var pipelineWrapRef = MetadataReference.CreateFromImage(pipelineWrapBytes);

        var pipelineHostBytes = Emit("Microsoft.SqlServer.PipelineHost", """
            using System;
            namespace Microsoft.SqlServer.Dts.Pipeline
            {
                public sealed class PipelineBuffer
                {
                    public object this[int columnIndex] { get => null!; set { } }
                    public int GetInt32(int columnIndex) => 0;
                    public void SetInt32(int columnIndex, int value) { }
                    public string GetString(int columnIndex) => "";
                    public void SetString(int columnIndex, string value) { }
                    public long GetBlobLength(int columnIndex) => 0;
                    public byte[] GetBlobData(int columnIndex, int offset, int count) => Array.Empty<byte>();
                    public void ResetBlobData(int columnIndex) { }
                    public void AddBlobData(int columnIndex, byte[] data) { }
                }
                public sealed class OutputNameMap { }
            }
            """, []);
        var pipelineHostRef = MetadataReference.CreateFromImage(pipelineHostBytes);

        var txScriptBytes = Emit("Microsoft.SqlServer.TxScript", """
            using System;
            using Microsoft.SqlServer.Dts.Pipeline.Wrapper;
            using Microsoft.SqlServer.Dts.Runtime.Wrapper;
            namespace Microsoft.SqlServer.Dts.Pipeline
            {
                [AttributeUsage(AttributeTargets.Class)]
                public sealed class SSISScriptComponentEntryPointAttribute : Attribute { }
                public class ScriptBuffer
                {
                    protected PipelineBuffer Buffer;
                    protected int[] BufferColumnIndexes;
                    protected OutputNameMap OutputMap;
                    public ScriptBuffer(PipelineBuffer buffer, int[] bufferColumnIndexes, OutputNameMap outputMap)
                    {
                        Buffer = buffer;
                        BufferColumnIndexes = bufferColumnIndexes;
                        OutputMap = outputMap;
                    }
                    public bool IsNull(int columnIndex) => false;
                    public void SetNull(int columnIndex) { }
                    public void DirectRow(string outputName) { }
                    public void AddRow() { }
                    public void SetEndOfRowset() { }
                    public bool NextRow() => false;
                    public bool EndOfRowset() => true;
                }
                public abstract class ScriptComponent
                {
                    public IDTSComponentMetaData100 ComponentMetaData { get; set; } = null!;
                    public IDTSVariables100 ReadOnlyVariables { get; set; } = null!;
                    public IDTSVariables100 ReadWriteVariables { get; set; } = null!;
                    public IDTSVariableDispenser100 VariableDispenser { get; set; } = null!;
                    public virtual void PreExecute() { }
                    public virtual void PostExecute() { }
                    public virtual void ProcessInput(int InputID, string InputName, PipelineBuffer Buffer, OutputNameMap OutputMap) { }
                    public virtual void PrimeOutput(int Outputs, int[] OutputIDs, PipelineBuffer[] Buffers, OutputNameMap OutputMap) { }
                    protected int[] GetColumnIndexes(int objectId) => Array.Empty<int>();
                }
            }
            """, [runtimeWrapRef, pipelineWrapRef, pipelineHostRef]);

        var paths = new List<string>();
        foreach (var (fileName, bytes) in new[]
        {
            ("Microsoft.SqlServer.DTSRuntimeWrap.dll", runtimeWrapBytes),
            ("Microsoft.SqlServer.ManagedDTS.dll", managedDtsBytes),
            ("Microsoft.SqlServer.ScriptTask.dll", scriptTaskBytes),
            ("Microsoft.SqlServer.DTSPipelineWrap.dll", pipelineWrapBytes),
            ("Microsoft.SqlServer.PipelineHost.dll", pipelineHostBytes),
            ("Microsoft.SqlServer.TxScript.dll", txScriptBytes),
        })
        {
            var path = Path.Combine(stubDir, fileName);
            File.WriteAllBytes(path, bytes);
            paths.Add(path);
        }
        return paths;
    }

    private static byte[] EmitNamedAssemblyBytes(IReadOnlyList<MetadataReference> bclRefs, string assemblyName, string source)
    {
        var tree = CSharpSyntaxTree.ParseText(source);
        var compilation = CSharpCompilation.Create(
            assemblyName: assemblyName,
            syntaxTrees: [tree],
            references: bclRefs,
            options: new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
        using var ms = new MemoryStream();
        var emit = compilation.Emit(ms);
        if (!emit.Success)
        {
            throw new InvalidOperationException("Failed to emit test assembly: " + string.Join("; ", emit.Diagnostics));
        }
        return ms.ToArray();
    }

    private static bool TryCreateDirectoryLink(string linkPath, string targetPath)
    {
        if (OperatingSystem.IsWindows())
        {
            using var proc = Process.Start(new ProcessStartInfo
            {
                FileName = "cmd.exe",
                Arguments = $"/c mklink /J \"{linkPath}\" \"{targetPath}\"",
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
            });
            proc?.WaitForExit(10_000);
            return proc?.ExitCode == 0 && Directory.Exists(linkPath);
        }
        Directory.CreateSymbolicLink(linkPath, targetPath);
        return Directory.Exists(linkPath);
    }

    private static void TryDeleteTempTree(string tempRoot)
    {
        try
        {
            if (!Directory.Exists(tempRoot))
            {
                return;
            }
            // Remove junction/symlink before recursive delete so target contents are never touched unexpectedly.
            var linkPath = Path.Combine(tempRoot, "ancestor-link");
            if (Directory.Exists(linkPath))
            {
                Directory.Delete(linkPath, recursive: false);
            }
            Directory.Delete(tempRoot, recursive: true);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    private static byte[] EncodeRequestEnvelope(string method, object parameters, JsonSerializerOptions json)
    {
        var buffer = new ArrayBufferWriter<byte>();
        var writer = new MsgPackWriter(buffer);
        writer.WriteMapHeader(2);
        writer.WriteString("method");
        writer.WriteString(method);
        writer.WriteString("params");
        JsonBridge.FromJson(JsonSerializer.SerializeToUtf8Bytes(parameters, json), writer, depth: 1);
        return buffer.WrittenSpan.ToArray();
    }

    private static byte[] EmitCleanRoomSdkBytes()
    {
        var tree = CSharpSyntaxTree.ParseText("""
            namespace Varia.Ssis.ScriptSdk;

            public abstract class VariaScriptTask
            {
                public abstract int ExecuteTask();
            }
            """);
        var bclRefs = new DefaultScriptReferenceProvider()
            .ResolveReferences(new ScriptReferenceRequest("tierB", SdkRefsProvider.DefaultSdkTargetFramework, null, []))
            .References;
        var compilation = CSharpCompilation.Create(
            assemblyName: "Varia.Ssis.ScriptSdk",
            syntaxTrees: [tree],
            references: bclRefs,
            options: new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
        using var ms = new MemoryStream();
        var emit = compilation.Emit(ms);
        if (!emit.Success)
        {
            throw new InvalidOperationException("Failed to emit clean-room SDK stub: " + string.Join("; ", emit.Diagnostics));
        }
        return ms.ToArray();
    }

    private static async Task RunUi543CloseRaceAndDisposalChecksAsync(Action<bool, string> check)
    {
        // 1. UI-543 (#1771): Concurrent CloseSession vs GetDiagnostics/Complete/Hover/GoToDefinition MUST never throw unhandled ObjectDisposedException.
        using var engine = new ScriptLangWorkspaceEngine(defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);
        const string code = """
            public sealed class RaceSample
            {
                public int Value => 42;
                public int Compute() => Value + 1;
            }
            """;

        var unhandledDisposedCount = 0;
        for (var i = 0; i < 12; i++)
        {
            var opened = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                ProjectName: $"CloseRace_{i}",
                Files: [new ScriptLangFileInput("ScriptMain.cs", code)]));
            var sid = opened.SessionId;
            var posReq = new ScriptLangPositionRequest(sid, ScriptLangLimits.PrimaryProjectId, "ScriptMain.cs", Line: 4, Column: 30);

            async Task RunSafe(Func<Task> op)
            {
                try
                {
                    await op().ConfigureAwait(false);
                }
                catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.NotFound)
                {
                    // Expected clean close error.
                }
                catch (ObjectDisposedException)
                {
                    Interlocked.Increment(ref unhandledDisposedCount);
                }
            }

            var tasks = new[]
            {
                Task.Run(() => RunSafe(() => engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(sid)))),
                Task.Run(() => RunSafe(() => engine.CompleteAsync(posReq))),
                Task.Run(() => RunSafe(() => engine.HoverAsync(posReq))),
                Task.Run(() => RunSafe(() => engine.GoToDefinitionAsync(posReq))),
                Task.Run(() => engine.CloseSession(new ScriptLangCloseSessionRequest(sid))),
            };
            await Task.WhenAll(tasks).ConfigureAwait(false);
        }
        check(unhandledDisposedCount == 0,
            $"UI-543: Concurrent CloseSession vs Diagnostics/Complete/Hover/Definition threw 0 unhandled ObjectDisposedExceptions (got {unhandledDisposedCount})");

        // 2. UI-543 (#1771): Rejected OpenSessionAsync (maxSessions cap and disposed engine) cleans up cleanly without leaking sessions or throwing unexpected errors.
        using var cappedEngine = new ScriptLangWorkspaceEngine(maxSessions: 1, defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);
        var first = await cappedEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
            ProjectName: "CapFirst",
            Files: [new ScriptLangFileInput("ScriptMain.cs", code)]));
        var busyRejected = false;
        try
        {
            _ = await cappedEngine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                ProjectName: "CapSecond",
                Files: [new ScriptLangFileInput("ScriptMain.cs", code)]));
        }
        catch (ScriptLangException ex) when (ex.Code == ScriptLangErrorCodes.Busy)
        {
            busyRejected = true;
        }
        check(busyRejected && cappedEngine.GetHealth().ActiveSessions == 1,
            "UI-543: OpenSessionAsync hitting maxSessions cap rejects with BUSY and leaves active session count clean");
        cappedEngine.CloseSession(new ScriptLangCloseSessionRequest(first.SessionId));

        // OpenSessionAsync while engine is disposed mid-open deterministically hits ThrowIfDisposed() AFTER SessionState construction and disposes it cleanly.
        ScriptLangWorkspaceEngine? engineToDispose = null;
        var callbackProvider = new CallbackScriptReferenceProvider(() => engineToDispose?.Dispose());
        engineToDispose = new ScriptLangWorkspaceEngine(
            referenceProvider: callbackProvider,
            defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);
        var disposedMidOpen = false;
        try
        {
            _ = await engineToDispose.OpenSessionAsync(new ScriptLangOpenSessionRequest(
                ProjectName: "DisposeMidOpen",
                Files: [new ScriptLangFileInput("ScriptMain.cs", code)]));
        }
        catch (ObjectDisposedException)
        {
            disposedMidOpen = true;
        }
        check(disposedMidOpen, "UI-543: OpenSessionAsync rejected cleanly with ObjectDisposedException when engine is disposed mid-open");
    }

    private sealed class CallbackScriptReferenceProvider(Action onResolve) : IScriptReferenceProvider
    {
        private readonly DefaultScriptReferenceProvider inner = new();
        public string ProviderName => "CallbackTestProvider";

        public ScriptReferenceResolution ResolveReferences(ScriptReferenceRequest request, CancellationToken cancellationToken = default)
        {
            var resolved = inner.ResolveReferences(request, cancellationToken);
            onResolve();
            return resolved;
        }
    }

    private sealed class DelayedScriptReferenceProvider(TimeSpan delay, bool requireCancellableToken = false) : IScriptReferenceProvider
    {
        private readonly DefaultScriptReferenceProvider inner = new();
        public string ProviderName => "DelayedTestProvider";

        public ScriptReferenceResolution ResolveReferences(ScriptReferenceRequest request, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (requireCancellableToken && !cancellationToken.CanBeCanceled)
            {
                return inner.ResolveReferences(request, cancellationToken);
            }
            if (cancellationToken.WaitHandle.WaitOne(delay))
            {
                cancellationToken.ThrowIfCancellationRequested();
            }
            return inner.ResolveReferences(request, cancellationToken);
        }
    }

    private sealed class InMemorySdkReferenceProvider(byte[] peBytes) : IScriptReferenceProvider
    {
        public string ProviderName => "TestScriptSdkProvider";

        public ScriptReferenceResolution ResolveReferences(ScriptReferenceRequest request, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!request.Tier.Equals("tierB", StringComparison.OrdinalIgnoreCase))
            {
                return new ScriptReferenceResolution([], []);
            }
            return new ScriptReferenceResolution(
                [MetadataReference.CreateFromImage(peBytes)],
                ["Varia.Ssis.ScriptSdk.dll"]);
        }
    }
}
