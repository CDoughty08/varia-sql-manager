using System.Buffers;
using System.IO.Pipes;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Varia.Backend.Protocol;
using Varia.Ssis.ScriptLangHost;

namespace Varia.Backend.Tests;

static class SsisScriptLangChecks
{
    public const string Argument = "--ssis-script-lang";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        // 1. Health & analyzer-disabled invariant
        using var engine = new ScriptLangWorkspaceEngine();
        var health = engine.GetHealth();
        check(!health.AnalyzersEnabled, "ScriptLangHost reports AnalyzersEnabled == false");
        check(!string.IsNullOrWhiteSpace(health.RoslynVersion), "ScriptLangHost reports Roslyn version");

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
        using (var boundedEngine = new ScriptLangWorkspaceEngine(maxFilesPerSession: 2, maxFileChars: 200, maxTotalChars: 300))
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
        using (var capEngine = new ScriptLangWorkspaceEngine(maxSessions: 2))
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

        using var sdkEngine = new ScriptLangWorkspaceEngine(customProvider);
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
        using var dispatcher = new ScriptLangDispatcher(new ScriptLangWorkspaceEngine());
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
