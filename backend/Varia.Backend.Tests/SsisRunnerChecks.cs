using System.Diagnostics;
using System.IO.Compression;
using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Varia.Backend.Protocol;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Runner;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline end-to-end checks for <c>Varia.Ssis.Runner</c> (<c>varia-ssis-run</c>):
/// - Real Protocol v2 stdio <c>--rpc</c> handshake, staging, Control Flow &amp; Data Flow execution,
///   Pause-at-Start resume/stop, native Live Data Viewer streaming &amp; <c>viewerControl</c>,
///   portability-backed <c>exec.validate</c>, SSRF-hardened <c>connection.test</c>, and Workspace Trust / DPAPI gates.
/// - Standalone headless CLI <c>run</c> exit codes (<c>0</c>/<c>1</c>/<c>2</c>/<c>130</c>), <c>.ispac</c> + <c>--package</c>,
///   <c>--param</c>/<c>--var</c>/<c>--env-var</c>/<c>--password-stdin</c>, <c>--json</c>, <c>--validate-only</c>, and secret redaction.
/// </summary>
static class SsisRunnerChecks
{
    public const string Argument = "--ssis-runner-checks";

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    public static async Task RunAsync(Action<bool, string> check)
    {
        await RunRpcPipeChecksAsync(check).ConfigureAwait(false);
        await RunCliChecksAsync(check).ConfigureAwait(false);
        await RunRound1HardeningChecksAsync(check).ConfigureAwait(false);
        RunWave6SecretScrubberChecks(check);
        await RunUi512AndUi513RegressionChecksAsync(check).ConfigureAwait(false);
        await RunSpawnedRunnerSmokeChecksAsync(check).ConfigureAwait(false);
    }

    private static async Task RunUi512AndUi513RegressionChecksAsync(Action<bool, string> check)
    {
        static string? ExpectRunnerError(Action action)
        {
            try
            {
                action();
                return null;
            }
            catch (RunnerRequestException ex)
            {
                return ex.Code;
            }
        }

        // UI-512 (#1740): Fail closed on encrypted <EncryptedData> under ProtectionLevel=0/5 and on mixed DPAPI markers under ProtectionLevel=2/3.
        const string prot0WithPwEnc = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="0">
              <DTS:Variables>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="S">
                  <DTS:VariableValue DTS:DataType="8"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#" Salt="AAAA" IV="BBBB"><CipherData><CipherValue>CCCC</CipherValue></CipherData></EncryptedData></DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
            </DTS:Executable>
            """;
        const string prot5WithPwEnc = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="5">
              <DTS:Variables>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="S">
                  <DTS:VariableValue DTS:DataType="8"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#" Salt="AAAA" IV="BBBB"><CipherData><CipherValue>CCCC</CipherValue></CipherData></EncryptedData></DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
            </DTS:Executable>
            """;
        const string prot2WithDpapiMarker = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="2">
              <DTS:Variables>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="S">
                  <DTS:VariableValue DTS:DataType="8"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>DPAPI_ONLY</CipherValue></CipherData></EncryptedData></DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
            </DTS:Executable>
            """;
        const string prot3WithDpapiMarker = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="3">
              <DTS:Variables>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="S">
                  <DTS:VariableValue DTS:DataType="8"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>DPAPI_ONLY</CipherValue></CipherData></EncryptedData></DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
            </DTS:Executable>
            """;

        check(ExpectRunnerError(() => RunnerSubsetMutator.ValidatePackageEncryptionFailClosed(prot0WithPwEnc, null)) == RunnerErrorCodes.PasswordRequired,
            "UI-512: ProtectionLevel=0 with <EncryptedData Salt/IV> and no password fails closed with PASSWORD_REQUIRED");
        check(ExpectRunnerError(() => RunnerSubsetMutator.ValidatePackageEncryptionFailClosed(prot0WithPwEnc, "pw")) == RunnerErrorCodes.UnsupportedProtectionLevel,
            "UI-512: ProtectionLevel=0 with <EncryptedData Salt/IV> and password fails closed with UNSUPPORTED_PROTECTION_LEVEL");
        check(ExpectRunnerError(() => RunnerSubsetMutator.ValidatePackageEncryptionFailClosed(prot5WithPwEnc, null)) == RunnerErrorCodes.PasswordRequired,
            "UI-512: ProtectionLevel=5 with <EncryptedData Salt/IV> and no password fails closed with PASSWORD_REQUIRED");
        check(ExpectRunnerError(() => RunnerSubsetMutator.ValidatePackageEncryptionFailClosed(prot5WithPwEnc, "pw")) == RunnerErrorCodes.UnsupportedProtectionLevel,
            "UI-512: ProtectionLevel=5 with <EncryptedData Salt/IV> and password fails closed with UNSUPPORTED_PROTECTION_LEVEL");
        check(ExpectRunnerError(() => RunnerSubsetMutator.ValidatePackageEncryptionFailClosed(prot2WithDpapiMarker, "pw")) == RunnerErrorCodes.UnsupportedProtectionLevel,
            "UI-512: ProtectionLevel=2 with mixed DPAPI <EncryptedData> fails closed with UNSUPPORTED_PROTECTION_LEVEL");
        check(ExpectRunnerError(() => RunnerSubsetMutator.ValidatePackageEncryptionFailClosed(prot3WithDpapiMarker, "pw")) == RunnerErrorCodes.UnsupportedProtectionLevel,
            "UI-512: ProtectionLevel=3 with mixed DPAPI <EncryptedData> fails closed with UNSUPPORTED_PROTECTION_LEVEL");

        const string auxProt2WithDpapi = """
            <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="EncryptSensitiveWithPassword">
              <SSIS:Properties><SSIS:Property SSIS:Name="Secret"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>DPAPI</CipherValue></CipherData></EncryptedData></SSIS:Property></SSIS:Properties>
            </SSIS:Project>
            """;
        const string auxManifestProt0WithEnc = """
            <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="DontSaveSensitive">
              <SSIS:Properties><SSIS:Property SSIS:Name="PasswordVerifier" SSIS:Salt="AAAA" SSIS:IV="BBBB">CCCC</SSIS:Property></SSIS:Properties>
            </SSIS:Project>
            """;
        const string auxParamsWithPwEnc = """
            <SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
              <SSIS:Parameter SSIS:Name="Secret"><SSIS:Properties><SSIS:Property SSIS:Name="Value" SSIS:Sensitive="1" SSIS:Salt="AAAA" SSIS:IV="BBBB">CCCC</SSIS:Property></SSIS:Properties></SSIS:Parameter>
            </SSIS:Parameters>
            """;

        check(ExpectRunnerError(() => RunnerSubsetMutator.ValidateAuxiliaryXmlEncryptionFailClosed(auxProt2WithDpapi, "@Project.manifest", "pw")) == RunnerErrorCodes.UnsupportedProtectionLevel,
            "UI-512: Auxiliary XML with ProtectionLevel=2 and DPAPI marker fails closed with UNSUPPORTED_PROTECTION_LEVEL");
        check(ExpectRunnerError(() => RunnerSubsetMutator.ValidateAuxiliaryXmlEncryptionFailClosed(auxManifestProt0WithEnc, "@Project.manifest", null)) == RunnerErrorCodes.PasswordRequired,
            "UI-512: @Project.manifest declaring DontSaveSensitive with encrypted nodes fails closed without password");
        check(ExpectRunnerError(() => RunnerSubsetMutator.ValidateAuxiliaryXmlEncryptionFailClosed(auxManifestProt0WithEnc, "@Project.manifest", "pw")) == RunnerErrorCodes.UnsupportedProtectionLevel,
            "UI-512: @Project.manifest declaring DontSaveSensitive with encrypted nodes fails closed with UNSUPPORTED_PROTECTION_LEVEL");
        check(ExpectRunnerError(() => RunnerSubsetMutator.ValidateAuxiliaryXmlEncryptionFailClosed(auxParamsWithPwEnc, "Project.params", null)) == RunnerErrorCodes.PasswordRequired,
            "UI-512: Password-encrypted Project.params without password fails closed with PASSWORD_REQUIRED");
        check(ExpectRunnerError(() => RunnerSubsetMutator.ValidateAuxiliaryXmlEncryptionFailClosed(auxParamsWithPwEnc, "Project.params", "pw")) is null,
            "UI-512: Legitimate password-encrypted Project.params (no ProtectionLevel attr) succeeds when password is supplied");

        // UI-513 (#1741): Valid 32-64 MiB packages parse and execute cleanly in SsisEngineExecutor and RunnerSubsetMutator.
        var basePkg = BuildControlFlowPackageXml(0);
        var chunk = $"<!-- {new string('x', 16 * 1024)} -->\n";
        var sbLarge = new StringBuilder(34 * 1024 * 1024);
        var insertAt = basePkg.LastIndexOf("</DTS:Executable>", StringComparison.Ordinal);
        sbLarge.Append(basePkg, 0, insertAt);
        var repeatCount = (33 * 1024 * 1024) / chunk.Length + 1;
        for (var i = 0; i < repeatCount; i++) sbLarge.Append(chunk);
        sbLarge.Append(basePkg, insertAt, basePkg.Length - insertAt);
        var largePkgXml = sbLarge.ToString();

        var defaultRejected = false;
        try { _ = DtsxSerializer.Parse(largePkgXml); }
        catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.XmlTooLarge) { defaultRejected = true; }
        check(defaultRejected, "UI-513: 33 MiB package exceeds default 32 MiB SsisXmlLimits.Default as expected");

        RunnerSubsetMutator.ValidatePackageEncryptionFailClosed(largePkgXml, null);
        var parsedLarge = DtsxSerializer.Parse(largePkgXml, SsisXmlLimits.LargePackage);
        var engineExec = new Varia.Ssis.Engine.ControlFlow.SsisEngineExecutor();
        var largeRes = await engineExec.ExecutePackageXmlAsync(largePkgXml).ConfigureAwait(false);
        check(parsedLarge.ObjectName == "RunnerDemoPackage"
            && largeRes.Succeeded
            && Equals(largeRes.FinalVariables["User::Counter"], 15),
            "UI-513: 33 MiB package passes RunnerSubsetMutator, DtsxSerializer(LargePackage), and SsisEngineExecutor.ExecutePackageXmlAsync cleanly");
    }

    private static void RunWave6SecretScrubberChecks(Action<bool, string> check)
    {
        var scrubbed = RunnerSecretScrubber.Scrub(
            "ApiKey=sk-live-987654; ServerPassword={my}}pass;x}; Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc_123; url=https://svc:SuperPass42@api.example.com/v1");
        check(!scrubbed.Contains("sk-live-987654", StringComparison.Ordinal)
            && !scrubbed.Contains("my}}pass", StringComparison.Ordinal)
            && !scrubbed.Contains("eyJhbGciOiJIUzI1NiJ9", StringComparison.Ordinal)
            && !scrubbed.Contains("SuperPass42", StringComparison.Ordinal)
            && scrubbed.Contains("https://svc:***@api.example.com/v1", StringComparison.Ordinal),
            $"M-39: RunnerSecretScrubber redacts ApiKey, brace-quoted ServerPassword, Bearer token, and URL userinfo (got '{scrubbed}')");

        // Apostrophe inside unquoted preceding value must not swallow subsequent Password segment.
        var extracted = RunnerSecretScrubber.ExtractConnectionSecrets("Server=O'ConnorSrv;Password=SecretAfterApostrophe;User=sa");
        check(extracted.Contains("SecretAfterApostrophe", StringComparer.Ordinal),
            "M-39: RunnerSecretScrubber.ExtractConnectionSecrets handles apostrophes in unquoted values");

        var braceExtracted = RunnerSecretScrubber.ExtractConnectionSecrets("Driver={SQL};Pwd={p@ss;word}}1};Uid=sa");
        check(braceExtracted.Contains("p@ss;word}1", StringComparer.Ordinal),
            "M-39: RunnerSecretScrubber.ExtractConnectionSecrets unquotes ODBC brace-quoted passwords");

        // Round 2: api-key, authorization=, longest-first scrubbing, and URL userinfo extraction.
        var hyphenScrubbed = RunnerSecretScrubber.Scrub("api-key=hk-secret-123; authorization=Basic dXNlcjpwYXNz");
        check(!hyphenScrubbed.Contains("hk-secret-123", StringComparison.Ordinal)
            && !hyphenScrubbed.Contains("dXNlcjpwYXNz", StringComparison.Ordinal),
            $"M-39: RunnerSecretScrubber redacts api-key and authorization= (got '{hyphenScrubbed}')");

        var longestFirst = RunnerSecretScrubber.Scrub("token=abc_super_long_tail", ["abc", "abc_super_long_tail"]);
        check(!longestFirst.Contains("_super_long_tail", StringComparison.Ordinal),
            $"M-39: RunnerSecretScrubber scrubs longest secrets first to prevent tail leakage (got '{longestFirst}')");

        var urlExtracted = RunnerSecretScrubber.ExtractConnectionSecrets("https://svc:UrlPass99!@api.example.com/v1");
        check(urlExtracted.Contains("UrlPass99!", StringComparer.Ordinal),
            "M-39: RunnerSecretScrubber.ExtractConnectionSecrets extracts URL userinfo passwords");
    }

    private static async Task RunRpcPipeChecksAsync(Action<bool, string> check)
    {
        using var clientToServer = new AnonymousPipeServerStream(PipeDirection.Out);
        using var serverToClient = new AnonymousPipeServerStream(PipeDirection.In);
        using var serverIn = new AnonymousPipeClientStream(PipeDirection.In, clientToServer.ClientSafePipeHandle);
        using var serverOut = new AnonymousPipeClientStream(PipeDirection.Out, serverToClient.ClientSafePipeHandle);

        var host = new RunnerProtocolHost(serverIn, serverOut, exit: _ => { });
        var hostTask = Task.Run(() => host.Run());

        var reader = new FrameReader(serverToClient, FrameDirection.ToMain, ProtocolLimits.ResponseBody);

        // 1. Protocol v2 HELLO handshake
        WriteFrame(clientToServer, FrameKind.Hello, 0, 0, new
        {
            versions = new[] { 2, 2 },
            generation = 1,
            maxFrameBytes = ProtocolLimits.ResponseBody,
            app = "varia-test",
        });

        var helloFrame = reader.Read();
        check(helloFrame is { Header.Kind: FrameKind.Hello }, "Runner --rpc replies with HELLO frame");
        var hello = JsonBridge.ParseControl(helloFrame!.Value.Body);
        check(hello.GetProperty("version").GetInt32() == 2, "Runner HELLO announces protocol version 2");
        check(hello.GetProperty("generation").GetInt32() == 1, "Runner HELLO echoes generation 1");
        var methods = hello.GetProperty("methods").EnumerateArray().Select(e => e.GetString()).ToHashSet(StringComparer.Ordinal);
        foreach (var expected in RpcModeHandler.SupportedMethods)
        {
            check(methods.Contains(expected), $"Runner HELLO advertises {expected}");
        }

        // 2. PING -> PONG
        WriteEmptyFrame(clientToServer, FrameKind.Ping, 0, 42);
        var pong = reader.Read();
        check(pong is { Header.Kind: FrameKind.Pong, Header.Arg: 42 }, "Runner responds to PING with matching PONG nonce");

        // 3. ssisHost.probe
        var (probeRes, _) = SendAndRead(clientToServer, reader, 1, "ssisHost.probe", new { });
        var probeResult = probeRes.GetProperty("result");
        check(probeResult.GetProperty("supported").GetBoolean(), "ssisHost.probe reports supported=true");
        check(!probeResult.GetProperty("dpapiAvailable").GetBoolean(), "ssisHost.probe reports dpapiAvailable=false");
        check(probeResult.GetProperty("bands").GetArrayLength() == 3, "ssisHost.probe reports all 3 SQL bands");

        // 4. Stage begin / chunk / commit / abort
        var sampleXml = BuildControlFlowPackageXml();
        var sampleBytes = Encoding.UTF8.GetBytes(sampleXml);
        var expectedSha = Convert.ToHexStringLower(SHA256.HashData(sampleBytes));

        var (beginRes, _) = SendAndRead(clientToServer, reader, 2, "ssisHost.stage.begin", new
        {
            kind = "package",
            totalBytes = sampleBytes.Length,
            expectedChunks = 2,
            targetBand = "16.0",
        });
        var stageId = beginRes.GetProperty("result").GetProperty("stageId").GetString()!;
        check(!string.IsNullOrEmpty(stageId), "ssisHost.stage.begin returns stageId");

        var half = sampleBytes.Length / 2;
        var (chunk0, _) = SendAndRead(clientToServer, reader, 3, "ssisHost.stage.chunk", new
        {
            stageId,
            index = 0,
            dataBase64 = Convert.ToBase64String(sampleBytes, 0, half),
        });
        check(chunk0.GetProperty("result").GetProperty("receivedChunks").GetInt32() == 1, "stage.chunk 0 recorded");

        var (chunk1, _) = SendAndRead(clientToServer, reader, 4, "ssisHost.stage.chunk", new
        {
            stageId,
            index = 1,
            dataBase64 = Convert.ToBase64String(sampleBytes, half, sampleBytes.Length - half),
        });
        check(chunk1.GetProperty("result").GetProperty("receivedBytes").GetInt32() == sampleBytes.Length, "stage.chunk 1 recorded total bytes");

        var (commitRes, _) = SendAndRead(clientToServer, reader, 5, "ssisHost.stage.commit", new
        {
            stageId,
            sha256 = expectedSha,
        });
        check(commitRes.GetProperty("result").GetProperty("committed").GetBoolean(), "stage.commit succeeds with matching SHA-256");

        // 5. Workspace Trust fail-closed gate
        var (untrustedRes, _) = SendAndRead(clientToServer, reader, 6, "ssisHost.exec.run", new
        {
            trusted = false,
            runId = "run-untrusted",
            scope = "package",
            packageXmlBase64 = Convert.ToBase64String(sampleBytes),
            targetBand = "16.0",
        });
        check(untrustedRes.GetProperty("error").GetProperty("code").GetString() == RunnerErrorCodes.UntrustedWorkspace,
            "ssisHost.exec.run rejects trusted=false with SSIS_UNTRUSTED_WORKSPACE");

        // 6. DPAPI UserKey fail-closed gate
        var dpapiXml = BuildControlFlowPackageXml(protectionLevel: 1);
        var (dpapiRes, _) = SendAndRead(clientToServer, reader, 7, "ssisHost.exec.run", new
        {
            trusted = true,
            runId = "run-dpapi",
            scope = "package",
            packageXmlBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(dpapiXml)),
            targetBand = "16.0",
        });
        check(dpapiRes.GetProperty("error").GetProperty("code").GetString() == RunnerErrorCodes.UnsupportedProtectionLevel,
            "ssisHost.exec.run rejects ProtectionLevel=1 (DPAPI UserKey) fail-closed");

        // 7. Full Control Flow execution from staged snapshot with telemetry events + spans + nodeStats
        var (runRes, runEvents) = SendAndRead(clientToServer, reader, 8, "ssisHost.exec.run", new
        {
            trusted = true,
            runId = "run-staged-cf",
            kind = "package",
            scope = "package",
            stageId,
            targetBand = "16.0",
        });
        var runOut = runRes.GetProperty("result");
        check(runOut.GetProperty("ok").GetBoolean(), "Staged Control Flow run succeeded");
        check(runOut.GetProperty("status").GetString() == "succeeded", "Staged run status is succeeded");
        check(runOut.GetProperty("spans").GetArrayLength() >= 2, "Staged run emits performance spans");
        check(runOut.GetProperty("spans").EnumerateArray().All(s => s.GetProperty("iterationIndex").GetInt32() >= 1),
            "Every performance span uses 1-based iterationIndex (>= 1) matching ssisExecutionSpanSchema");
        check(runOut.GetProperty("nodeStats").GetArrayLength() >= 2, "Staged run emits aggregated nodeStats");
        check(runEvents.Any(e => e.GetProperty("type").GetString() == "execution.started"), "Staged run emits execution.started");
        check(runEvents.Any(e => e.GetProperty("type").GetString() == "execution.nodeStatus"), "Staged run emits execution.nodeStatus");
        check(runEvents.Any(e => e.GetProperty("type").GetString() == "execution.log"), "Staged run emits execution.log");
        var validLogLevels = new HashSet<string>(StringComparer.Ordinal) { "error", "warning", "info", "progress", "rows" };
        check(runEvents
            .Where(e => e.GetProperty("type").GetString() == "execution.log")
            .SelectMany(e => e.GetProperty("entries").EnumerateArray())
            .All(entry => validLogLevels.Contains(entry.GetProperty("level").GetString() ?? "")),
            "Every execution.log entry normalizes level to the shared ssisExecutionLogLevels enum");

        // 8. Partial subset execution skips unselected tasks
        var (subsetRes, _) = SendAndRead(clientToServer, reader, 9, "ssisHost.exec.run", new
        {
            trusted = true,
            runId = "run-subset",
            kind = "package",
            scope = "subset",
            packageXmlBase64 = Convert.ToBase64String(sampleBytes),
            targetBand = "16.0",
            selectedExecutableIds = new[] { "{11111111-1111-1111-1111-111111111111}" },
        });
        var subsetOut = subsetRes.GetProperty("result");
        check(subsetOut.GetProperty("ok").GetBoolean(), "Subset run succeeded");
        var skipped = subsetOut.GetProperty("skippedExecutableIds").EnumerateArray().Select(e => e.GetString()).ToList();
        check(skipped.Contains("{22222222-2222-2222-2222-222222222222}"), "Subset run skips unselected executable");

        // 9. Pause-at-Start + Resume + Stop
        WriteRequest(clientToServer, 10, "ssisHost.exec.run", new
        {
            trusted = true,
            runId = "run-pause-resume",
            kind = "package",
            scope = "package",
            packageXmlBase64 = Convert.ToBase64String(sampleBytes),
            targetBand = "16.0",
            pauseAtStart = true,
        });
        var pausedSeen = false;
        while (!pausedSeen)
        {
            var evFrame = reader.Read() ?? throw new InvalidOperationException("Unexpected EOF");
            if (evFrame.Header.Kind == FrameKind.Event)
            {
                var ev = JsonBridge.ParseControl(evFrame.Body);
                if (ev.GetProperty("type").GetString() == "execution.paused") pausedSeen = true;
            }
        }
        check(pausedSeen, "Pause-at-Start emits execution.paused event");

        WriteRequest(clientToServer, 11, "ssisHost.exec.resume", new { runId = "run-pause-resume" });
        JsonElement? resumeReply = null;
        JsonElement? resumedRunReply = null;
        var sawResumedEvent = false;
        while (resumeReply is null || resumedRunReply is null)
        {
            var f = reader.Read() ?? throw new InvalidOperationException("Unexpected EOF");
            if (f.Header.Kind == FrameKind.Event)
            {
                var ev = JsonBridge.ParseControl(f.Body);
                if (ev.GetProperty("type").GetString() == "execution.resumed") sawResumedEvent = true;
            }
            else if (f.Header.Kind == FrameKind.Response)
            {
                var body = JsonBridge.ParseControl(f.Body);
                if (f.Header.Id == 11) resumeReply = body;
                else if (f.Header.Id == 10) resumedRunReply = body;
            }
        }
        check(resumeReply.Value.GetProperty("result").GetProperty("resumed").GetBoolean(), "ssisHost.exec.resume returns resumed=true");
        check(sawResumedEvent, "Resumed run emits execution.resumed");
        check(resumedRunReply.Value.GetProperty("result").GetProperty("ok").GetBoolean(), "Resumed run completes with ok=true");

        // 9b. PR 8F-1 Hybrid Split Protocol v2 round-trip: hybridMode -> execution.hybridLeafRequest -> ssisHost.exec.hybridLeafComplete
        WriteRequest(clientToServer, 910, "ssisHost.exec.run", new
        {
            trusted = true,
            runId = "run-hybrid-rpc",
            kind = "package",
            scope = "package",
            packageXmlBase64 = Convert.ToBase64String(sampleBytes),
            targetBand = "17.0",
            hybridMode = new
            {
                remoteHostLabel = "WIN-ETL-01",
                remoteTargetNodeIds = new[] { "{22222222-2222-2222-2222-222222222222}" },
            },
        });
        JsonElement? hybridLeafReq = null;
        JsonElement? hybridLeafAck = null;
        JsonElement? hybridRunReply = null;
        // Completing the leaf can release the run before its acknowledgement is sent. Wait for 911 only if requested.
        while (hybridRunReply is null || (hybridLeafReq.HasValue && hybridLeafAck is null))
        {
            var f = reader.Read() ?? throw new InvalidOperationException("Unexpected EOF waiting for hybrid RPC run");
            if (f.Header.Kind == FrameKind.Event)
            {
                var ev = JsonBridge.ParseControl(f.Body);
                if (ev.GetProperty("type").GetString() == "execution.hybridLeafRequest")
                {
                    hybridLeafReq = ev;
                    var proxyCallId = ev.GetProperty("proxyCallId").GetString()!;
                    WriteRequest(clientToServer, 911, "ssisHost.exec.hybridLeafComplete", new
                    {
                        runId = "run-hybrid-rpc",
                        proxyCallId,
                        ok = true,
                        cancelled = false,
                        hostOrigin = "Remote: WIN-ETL-01",
                        durationMs = 24,
                        rowsProcessed = 500,
                        variableMutations = new Dictionary<string, object>
                        {
                            ["User::Counter"] = new { dataType = "Int32", value = 99 },
                        },
                    });
                }
            }
            else if (f.Header.Kind == FrameKind.Response)
            {
                var body = JsonBridge.ParseControl(f.Body);
                if (f.Header.Id == 911) hybridLeafAck = body;
                else if (f.Header.Id == 910) hybridRunReply = body;
            }
        }
        check(hybridLeafReq.HasValue && hybridLeafReq.Value.GetProperty("executableId").GetString() == "{22222222-2222-2222-2222-222222222222}",
            "Runner --rpc hybridMode emits execution.hybridLeafRequest for targeted leaf");
        check(hybridLeafAck.HasValue && hybridLeafAck.Value.TryGetProperty("result", out var hybridAckOut)
            && hybridAckOut.ValueKind == JsonValueKind.Object
            && hybridAckOut.TryGetProperty("completed", out var completed) && completed.ValueKind == JsonValueKind.True,
            "Runner --rpc ssisHost.exec.hybridLeafComplete completes pending leaf proxy");
        check(hybridRunReply.Value.TryGetProperty("result", out var hybridRunOut)
            && hybridRunOut.ValueKind == JsonValueKind.Object
            && hybridRunOut.TryGetProperty("ok", out var ok) && ok.ValueKind == JsonValueKind.True
            && hybridRunOut.TryGetProperty("spans", out var hybridSpans) && hybridSpans.ValueKind == JsonValueKind.Array
            && hybridSpans.EnumerateArray().Any(s => s.TryGetProperty("hostOrigin", out var ho) && ho.GetString() == "Local .NET")
            && hybridSpans.EnumerateArray().Any(s => s.TryGetProperty("hostOrigin", out var ho) && ho.GetString() == "Remote: WIN-ETL-01"),
            "Runner --rpc hybrid run succeeds with both Local .NET and Remote: WIN-ETL-01 tagged spans");

        // 9c. C2 & M5 regression checks: @[System::MachineName] override rejected, hybridLeafComplete in SensitiveRequestMethods & strict key check!
        check(RpcModeHandler.SensitiveRequestMethods.Contains("ssisHost.exec.hybridLeafComplete"),
            "M5: ssisHost.exec.hybridLeafComplete is registered in RpcModeHandler.SensitiveRequestMethods");

        var (sysOverrideErr, _) = SendAndRead(clientToServer, reader, 912, "ssisHost.exec.run", new
        {
            trusted = true,
            runId = "run-sys-override-bypass",
            kind = "package",
            scope = "package",
            packageXmlBase64 = Convert.ToBase64String(sampleBytes),
            targetBand = "17.0",
            variableOverrides = new Dictionary<string, object>
            {
                ["@[System::MachineName]"] = new { dataType = "String", value = "SPOOFED" },
            },
        });
        check(sysOverrideErr.TryGetProperty("error", out var sysErr) && sysErr.GetProperty("code").GetString() == RunnerErrorCodes.InvalidParams,
            "C2: Runner --rpc rejects @[System::MachineName] variable override bypass");

        var (badMutErr, _) = SendAndRead(clientToServer, reader, 913, "ssisHost.exec.hybridLeafComplete", new
        {
            runId = "run-hybrid-rpc",
            proxyCallId = "missing-call",
            ok = true,
            hostOrigin = "Remote: WIN-ETL-01",
            variableMutations = new Dictionary<string, object>
            {
                ["User::Counter"] = new { dataType = "Int32", value = 1, extraUnknownKey = "nope" },
            },
        });
        check(badMutErr.TryGetProperty("error", out var mutErr) && mutErr.GetProperty("code").GetString() == RunnerErrorCodes.InvalidParams,
            "M5: Runner --rpc rejects unknown properties inside hybridLeafComplete.variableMutations");

        // 9d. C1 regression check: SendEvent returning false and AwaitHybridLeafAsync bounded timeout/cap fail fast without deadlock!
        using (var c1Session = new RunnerExecutionSession("run-c1-bounds", CancellationToken.None))
        {
            var timedOut = false;
            try
            {
                await c1Session.AwaitHybridLeafAsync("c1-timeout", CancellationToken.None, TimeSpan.FromMilliseconds(30)).ConfigureAwait(false);
            }
            catch (TimeoutException)
            {
                timedOut = true;
            }
            check(timedOut, "C1: RunnerExecutionSession.AwaitHybridLeafAsync enforces bounded timeout");

            var pendingTasks = new List<Task>();
            for (var i = 0; i < RunnerExecutionSession.MaxPendingHybridCalls; i++)
            {
                pendingTasks.Add(c1Session.AwaitHybridLeafAsync($"cap-{i}", CancellationToken.None, TimeSpan.FromSeconds(10)));
            }
            var capEnforced = false;
            try
            {
                await c1Session.AwaitHybridLeafAsync("cap-overflow", CancellationToken.None, TimeSpan.FromSeconds(10)).ConfigureAwait(false);
            }
            catch (InvalidOperationException)
            {
                capEnforced = true;
            }
            c1Session.Cancel();
            try { await Task.WhenAll(pendingTasks).ConfigureAwait(false); } catch { }
            check(capEnforced, $"C1: RunnerExecutionSession caps concurrent pending hybrid leaf calls at {RunnerExecutionSession.MaxPendingHybridCalls}");
        }

        // 10. Pause-at-Start + Stop
        WriteRequest(clientToServer, 12, "ssisHost.exec.run", new
        {
            trusted = true,
            runId = "run-pause-stop",
            kind = "package",
            scope = "package",
            packageXmlBase64 = Convert.ToBase64String(sampleBytes),
            targetBand = "16.0",
            pauseAtStart = true,
        });
        var pausedForStop = false;
        while (!pausedForStop)
        {
            var f = reader.Read() ?? throw new InvalidOperationException("Unexpected EOF");
            if (f.Header.Kind == FrameKind.Event && JsonBridge.ParseControl(f.Body).GetProperty("type").GetString() == "execution.paused")
                pausedForStop = true;
        }
        WriteRequest(clientToServer, 13, "ssisHost.exec.stop", new { runId = "run-pause-stop" });
        JsonElement? stopReply = null;
        JsonElement? stoppedRunReply = null;
        while (stopReply is null || stoppedRunReply is null)
        {
            var f = reader.Read() ?? throw new InvalidOperationException("Unexpected EOF");
            if (f.Header.Kind == FrameKind.Response)
            {
                var body = JsonBridge.ParseControl(f.Body);
                if (f.Header.Id == 13) stopReply = body;
                else if (f.Header.Id == 12) stoppedRunReply = body;
            }
        }
        check(stopReply.Value.GetProperty("result").GetProperty("stopped").GetBoolean(), "ssisHost.exec.stop returns stopped=true");
        check(stoppedRunReply.Value.GetProperty("result").GetProperty("status").GetString() == "cancelled", "Stopped run settles as cancelled");

        // 11. Live Data Flow + Native Live Data Viewer (viewerMeta + viewerBatch <= 192 KiB + viewerControl)
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-runner-dv-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(tempDir);
        try
        {
            var inCsv = Path.Combine(tempDir, "input.csv");
            var outCsv = Path.Combine(tempDir, "output.csv");
            await File.WriteAllTextAsync(inCsv, "Id,Name\n1,Alice\n2,Bob\n3,Charlie\n").ConfigureAwait(false);
            var dfXml = BuildFlatFileDataFlowPackageXml(inCsv, outCsv);

            WriteRequest(clientToServer, 14, "ssisHost.exec.run", new
            {
                trusted = true,
                runId = "run-dv-1",
                kind = "package",
                scope = "package",
                packageXmlBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(dfXml)),
                targetBand = "16.0",
                dataViewers = new[]
                {
                    new
                    {
                        viewerId = "dv-1",
                        taskId = "{DF111111-1111-1111-1111-111111111111}",
                        pathId = "Package\\Copy CSV\\Path1",
                        pathName = "SrcToDest",
                        startPaused = true,
                    }
                },
            });

            var sawViewerMeta = false;
            var sawViewerBatch = false;
            var sawRowCounts = false;
            var viewerMaxBytes = 0;
            var sentResumeControl = false;
            JsonElement? viewerCtrlReply = null;
            JsonElement? dfRunReply = null;

            while (dfRunReply is null || (sentResumeControl && viewerCtrlReply is null))
            {
                var f = reader.Read() ?? throw new InvalidOperationException("Unexpected EOF");
                if (f.Header.Kind == FrameKind.Event)
                {
                    var ev = JsonBridge.ParseControl(f.Body);
                    var evType = ev.GetProperty("type").GetString();
                    if (evType == "execution.viewerMeta") sawViewerMeta = true;
                    else if (evType == "execution.viewerBatch")
                    {
                        sawViewerBatch = true;
                        viewerMaxBytes = Math.Max(viewerMaxBytes, f.Body.Length);
                    }
                    else if (evType == "execution.rowCounts") sawRowCounts = true;
                    else if (evType == "execution.viewerStatus" && !sentResumeControl
                        && ev.GetProperty("state").GetString() == "paused")
                    {
                        sentResumeControl = true;
                        WriteRequest(clientToServer, 15, "ssisHost.exec.viewerControl", new
                        {
                            runId = "run-dv-1",
                            viewerId = "dv-1",
                            action = "resume",
                        });
                    }
                }
                else if (f.Header.Kind == FrameKind.Response)
                {
                    var body = JsonBridge.ParseControl(f.Body);
                    if (f.Header.Id == 15) viewerCtrlReply = body;
                    else if (f.Header.Id == 14) dfRunReply = body;
                }
            }

            check(dfRunReply.Value.GetProperty("result").GetProperty("ok").GetBoolean(), "Data Flow run with live Data Viewer succeeded");
            check(sawViewerMeta, "Live Data Viewer emitted execution.viewerMeta");
            check(sawViewerBatch, "Live Data Viewer emitted execution.viewerBatch");
            check(viewerMaxBytes <= 192 * 1024, $"Live Data Viewer batch frame ({viewerMaxBytes} bytes) stays <= 192 KiB");
            check(sawRowCounts, "Data Flow run emitted execution.rowCounts");
            check(viewerCtrlReply is not null && viewerCtrlReply.Value.GetProperty("result").GetProperty("applied").GetBoolean(),
                "ssisHost.exec.viewerControl(resume) unblocked paused native Data Viewer");
            check(File.Exists(outCsv) && (await File.ReadAllTextAsync(outCsv).ConfigureAwait(false)).Contains("Charlie"),
                "Data Flow wrote all rows to destination flat file");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }

        // 12. ssisHost.exec.validate (clean cross-platform vs Windows-only blocker)
        var (valOkRes, _) = SendAndRead(clientToServer, reader, 16, "ssisHost.exec.validate", new
        {
            trusted = true,
            kind = "package",
            packageXmlBase64 = Convert.ToBase64String(sampleBytes),
            targetBand = "16.0",
        });
        var valOkOut = valOkRes.GetProperty("result");
        var valOkMsg = valOkOut.GetProperty("message").GetString() ?? string.Empty;
        check(valOkOut.GetProperty("ok").GetBoolean(), $"ssisHost.exec.validate succeeds for portable package (got: {valOkOut.GetRawText()})");
        check(!valOkMsg.Contains("warning(s)", StringComparison.Ordinal) && !valOkMsg.Contains("error(s)", StringComparison.Ordinal),
            $"UI-262: validation success message uses real plurals (got: {valOkMsg})");

        var winOnlyXml = BuildWindowsOnlyPackageXml();
        var (valFailRes, _) = SendAndRead(clientToServer, reader, 17, "ssisHost.exec.validate", new
        {
            trusted = true,
            kind = "package",
            packageXmlBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(winOnlyXml)),
            targetBand = "16.0",
        });
        var valFail = valFailRes.GetProperty("result");
        var valFailMsg = valFail.GetProperty("message").GetString() ?? string.Empty;
        check(!valFail.GetProperty("ok").GetBoolean() && valFail.GetProperty("errorCount").GetInt32() > 0,
            "ssisHost.exec.validate reports error blockers for Windows-only Excel/ACE package");
        check(!valFailMsg.Contains("warning(s)", StringComparison.Ordinal) && !valFailMsg.Contains("error(s)", StringComparison.Ordinal),
            $"UI-262: validation failure message uses real plurals (got: {valFailMsg})");
        // The Problems panel jumps by where a finding is: a portability rule and a lint rule name a connection alike.
        var valPlaces = valFail.GetProperty("diagnostics").EnumerateArray()
            .Select(d => (Object: d.TryGetProperty("objectName", out var o) ? o.GetString() : null, Surface: d.TryGetProperty("surface", out var p) ? p.GetString() : null)).ToList();
        check(valPlaces.Count(p => p.Object == "ExcelConn") >= 2 && valPlaces.Where(p => p.Object == "ExcelConn").All(p => p.Surface == "connections")
            && valPlaces.Any(p => p is { Object: "ReadWmi", Surface: "controlFlow" }),
            $"ssisHost.exec.validate says where each finding is (got: {string.Join(", ", valPlaces)})");

        // 12b. Unencrypted .ispac (DontSaveSensitive / ServerStorage) with empty packagePassword succeeds via RPC exec.run & exec.validate
        byte[] unencIspacBytes;
        using (var zipMs = new MemoryStream())
        {
            using (var zip = new ZipArchive(zipMs, ZipArchiveMode.Create, leaveOpen: true))
            {
                void WriteEntry(string name, string text)
                {
                    var entry = zip.CreateEntry(name);
                    using var sw = new StreamWriter(entry.Open(), new UTF8Encoding(false));
                    sw.Write(text);
                }
                WriteEntry("@Project.manifest", """
                    <?xml version="1.0"?>
                    <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
                      <SSIS:Properties>
                        <SSIS:Property SSIS:Name="ProtectionLevel">DontSaveSensitive</SSIS:Property>
                      </SSIS:Properties>
                    </SSIS:Project>
                    """);
                WriteEntry("Demo.dtsx", sampleXml);
            }
            unencIspacBytes = zipMs.ToArray();
        }
        var (projRunRes, _) = SendAndRead(clientToServer, reader, 170, "ssisHost.exec.run", new
        {
            trusted = true,
            runId = "run-unenc-ispac",
            kind = "project",
            scope = "package",
            packageEntryName = "Demo.dtsx",
            packageXmlBase64 = Convert.ToBase64String(unencIspacBytes),
            targetBand = "16.0",
        });
        check(projRunRes.GetProperty("result").GetProperty("ok").GetBoolean(),
            "Runner --rpc executes unencrypted .ispac project stream with empty packagePassword");
        var (projValRes, _) = SendAndRead(clientToServer, reader, 171, "ssisHost.exec.validate", new
        {
            trusted = true,
            kind = "project",
            packageEntryName = "Demo.dtsx",
            packageXmlBase64 = Convert.ToBase64String(unencIspacBytes),
            targetBand = "16.0",
        });
        check(projValRes.GetProperty("result").GetProperty("ok").GetBoolean(),
            "Runner --rpc validates unencrypted .ispac project stream with empty packagePassword");

        // 13. ssisHost.connection.test (SSRF metadata block + File containment + secret scrub)
        var (ssrfRes, _) = SendAndRead(clientToServer, reader, 18, "ssisHost.connection.test", new
        {
            creationName = "HTTP",
            connectionString = "ServerURL=http://169.254.169.254/latest/meta-data/;Password=SuperSecretValue123",
            timeoutSeconds = 5,
        });
        var ssrfOut = ssrfRes.GetProperty("result");
        check(!ssrfOut.GetProperty("ok").GetBoolean() && ssrfOut.GetProperty("code").GetString() == "SSRF_BLOCKED",
            "ssisHost.connection.test blocks cloud metadata SSRF 169.254.169.254");
        check(!ssrfOut.GetProperty("message").GetString()!.Contains("SuperSecretValue123", StringComparison.Ordinal),
            "ssisHost.connection.test scrubs secrets from diagnostic messages");

        var (excelConnRes, _) = SendAndRead(clientToServer, reader, 19, "ssisHost.connection.test", new
        {
            creationName = "EXCEL",
            connectionString = "Provider=Microsoft.ACE.OLEDB.12.0;Data Source=C:\\temp\\a.xlsx",
            timeoutSeconds = 5,
        });
        check(excelConnRes.GetProperty("result").GetProperty("status").GetString() == "unsupported",
            "ssisHost.connection.test reports unsupported for Windows-only EXCEL provider");

        // Close pipe -> clean EOF shutdown
        clientToServer.Dispose();
        var hostExit = await hostTask.ConfigureAwait(false);
        check(hostExit == 0, $"RunnerProtocolHost exited cleanly on EOF (got {hostExit})");
    }

    private static async Task RunCliChecksAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-runner-cli-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(tempDir);
        try
        {
            // 1. Exit 0: valid .dtsx with --param, --var, --env-var, --json
            var dtsxPath = Path.Combine(tempDir, "Demo.dtsx");
            await File.WriteAllTextAsync(dtsxPath, BuildControlFlowPackageXml()).ConfigureAwait(false);

            var stdout = new StringWriter();
            var stderr = new StringWriter();
            var envSecret = "EnvToken_99887766";
            var exit0 = await CliModeRunner.RunAsync(
                ["run", dtsxPath, "--var", "User::Greeting=HelloCli", "--env-var", "User::SecretVar=MY_SECRET_ENV", "--json"],
                stdout,
                stderr,
                TextReader.Null,
                getEnvironmentVariable: name => name == "MY_SECRET_ENV" ? envSecret : null).ConfigureAwait(false);
            var outText = stdout.ToString();
            check(exit0 == CliModeRunner.ExitSuccess, $"CLI run valid .dtsx returns exit 0 (got {exit0})");
            check(outText.Contains("\"type\":\"summary\"", StringComparison.Ordinal), "CLI --json emits summary NDJSON line");
            check(!outText.Contains(envSecret, StringComparison.Ordinal) && !stderr.ToString().Contains(envSecret, StringComparison.Ordinal),
                "CLI never logs --env-var secret value to stdout or stderr");
            var events = outText.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                .Select(line => JsonNode.Parse(line)!)
                .Where(line => (string?)line["type"] == "event" && (string?)line["level"] == "info")
                .Select(line => (Source: (string?)line["source"], Message: (string?)line["message"]))
                .ToList();
            var starts = events.Where(line => line.Message == $"Started '{line.Source}'.").Select(line => line.Source).ToList();
            var finishes = events.Where(line => line.Message!.StartsWith($"Finished '{line.Source}' (succeeded, ", StringComparison.Ordinal)).Select(line => line.Source).ToList();
            check(starts.Count > 0 && starts.Order().SequenceEqual(finishes.Order()),
                $"CLI --json prints a start and a finish event for every task and container (starts={string.Join(", ", starts)}; finishes={string.Join(", ", finishes)})");

            // 2. Exit 0: password-protected .ispac via --package + --param + --password-stdin (secret redacted!)
            var ispacPath = Path.Combine(tempDir, "SampleProject.ispac");
            var pkgPassword = "IspacSecretPassword!42";
            var plainPkgXml = BuildControlFlowPackageXml();
            var manifestXml = """
                <?xml version="1.0"?>
                <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="DontSaveSensitive">
                  <SSIS:Properties>
                    <SSIS:Property SSIS:Name="Name">SampleProject</SSIS:Property>
                    <SSIS:Property SSIS:Name="ProtectionLevel">0</SSIS:Property>
                  </SSIS:Properties>
                  <SSIS:Packages>
                    <SSIS:Package SSIS:Name="Main.dtsx" SSIS:EntryPoint="1" />
                  </SSIS:Packages>
                </SSIS:Project>
                """;
            using (var plainMs = new MemoryStream())
            {
                using (var zip = new ZipArchive(plainMs, ZipArchiveMode.Create, leaveOpen: true))
                {
                    var mEntry = zip.CreateEntry("@Project.manifest");
                    using (var sw = new StreamWriter(mEntry.Open(), new UTF8Encoding(false)))
                        await sw.WriteAsync(manifestXml).ConfigureAwait(false);
                    var pEntry = zip.CreateEntry("Main.dtsx");
                    using (var sw = new StreamWriter(pEntry.Open(), new UTF8Encoding(false)))
                        await sw.WriteAsync(plainPkgXml).ConfigureAwait(false);
                }
                plainMs.Position = 0;
                using var outFs = File.Create(ispacPath);
                SsisPasswordCryptoProvider.LargePackageInstance.EncryptIspac(
                    plainMs,
                    outFs,
                    pkgPassword,
                    SsisProtectionLevel.EncryptAllWithPassword);
            }

            var ispacOut = new StringWriter();
            var ispacErr = new StringWriter();
            var exitIspac = await CliModeRunner.RunAsync(
                ["run", ispacPath, "--package", "Main.dtsx", "--param", "BatchTag=Run42", "--password-stdin", "--json"],
                ispacOut,
                ispacErr,
                new StringReader(pkgPassword + "\n")).ConfigureAwait(false);
            check(exitIspac == CliModeRunner.ExitSuccess, $"CLI run password-protected .ispac returns exit 0 (got {exitIspac}; out={ispacOut}; err={ispacErr})");
            check(!ispacOut.ToString().Contains(pkgPassword, StringComparison.Ordinal) && !ispacErr.ToString().Contains(pkgPassword, StringComparison.Ordinal),
                "CLI --password-stdin never leaks package password into stdout or stderr");

            // 3. Exit 1: package runtime failure
            var failPath = Path.Combine(tempDir, "Fail.dtsx");
            await File.WriteAllTextAsync(failPath, BuildFailingExpressionPackageXml()).ConfigureAwait(false);
            var failOut = new StringWriter();
            var failErr = new StringWriter();
            var exit1 = await CliModeRunner.RunAsync(["run", failPath, "--json"], failOut, failErr, TextReader.Null).ConfigureAwait(false);
            check(exit1 == CliModeRunner.ExitFailure, $"CLI run failing package returns exit 1 (got {exit1})");

            // 4. Exit 2: portability/validation blocker (--validate-only on Windows-only & DPAPI UserKey)
            var winOnlyPath = Path.Combine(tempDir, "WinOnly.dtsx");
            await File.WriteAllTextAsync(winOnlyPath, BuildWindowsOnlyPackageXml()).ConfigureAwait(false);
            var blockerOut = new StringWriter();
            var blockerErr = new StringWriter();
            var exit2Win = await CliModeRunner.RunAsync(["run", winOnlyPath, "--validate-only", "--json"], blockerOut, blockerErr, TextReader.Null).ConfigureAwait(false);
            check(exit2Win == CliModeRunner.ExitBlocker, $"CLI --validate-only on Windows-only package returns exit 2 (got {exit2Win})");

            var dpapiPath = Path.Combine(tempDir, "UserKey.dtsx");
            await File.WriteAllTextAsync(dpapiPath, BuildControlFlowPackageXml(protectionLevel: 1)).ConfigureAwait(false);
            var dpapiOut = new StringWriter();
            var dpapiErr = new StringWriter();
            var exit2Dpapi = await CliModeRunner.RunAsync(["run", dpapiPath], dpapiOut, dpapiErr, TextReader.Null).ConfigureAwait(false);
            check(exit2Dpapi == CliModeRunner.ExitBlocker, $"CLI run on DPAPI UserKey package returns exit 2 (got {exit2Dpapi})");

            // 5. Exit 130: cancelled execution
            using var preCancelled = new CancellationTokenSource();
            preCancelled.Cancel();
            var cancelOut = new StringWriter();
            var cancelErr = new StringWriter();
            var exit130 = await CliModeRunner.RunAsync(["run", dtsxPath, "--json"], cancelOut, cancelErr, TextReader.Null, preCancelled.Token).ConfigureAwait(false);
            check(exit130 == CliModeRunner.ExitCancelled, $"CLI cancelled run returns exit 130 (got {exit130})");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task RunRound1HardeningChecksAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-runner-r1-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);

        try
        {
            // H1: SSRF bypasses (NAT64, local NAT64, SIIT, IPv4-compat, IPv6 zone-ID, bare IPv6 SMTP),
            // HTTP non-2xx/3xx/405 & header injection, and unconditional UNC/NT-device/ADS file path blocking.
            var ssrfUrls = new[]
            {
                "http://[64:ff9b::169.254.169.254]/latest/meta-data/",
                "http://[64:ff9b:1::169.254.169.254]/latest/meta-data/",
                "http://[::ffff:0:169.254.169.254]/latest/meta-data/",
                "http://[::169.254.169.254]/latest/meta-data/",
                "http://[fd00:ec2::254]/latest/meta-data/",
                "http://[fe80::1]/latest/meta-data/",
            };
            foreach (var url in ssrfUrls)
            {
                var res = await RunnerConnectionTester.TestAsync("HTTP", url, 5, null, CancellationToken.None).ConfigureAwait(false);
                check(!res.Ok && res.Code == "SSRF_BLOCKED", $"H1 blocks SSRF URL '{url}' (got ok={res.Ok}, code={res.Code})");
            }

            // Bare IPv6 SMTP & zone-ID SMTP must fail closed with SSRF_BLOCKED (not split on last ':').
            var smtpIpv6 = await RunnerConnectionTester.TestAsync("SMTP", "SmtpServer=fd00:ec2::254", 5, null, CancellationToken.None).ConfigureAwait(false);
            check(!smtpIpv6.Ok && smtpIpv6.Code == "SSRF_BLOCKED", $"H1 blocks bare IPv6 AWS metadata SMTP host (got code={smtpIpv6.Code})");

            var smtpZone = await RunnerConnectionTester.TestAsync("SMTP", "SmtpServer=fd00:ec2::254%1", 5, null, CancellationToken.None).ConfigureAwait(false);
            check(!smtpZone.Ok && smtpZone.Code == "SSRF_BLOCKED", $"H1 blocks IPv6 zone-ID SMTP host (got code={smtpZone.Code})");

            // Unconditional UNC, NT device, and NTFS ADS blocking even when workspaceRoot is null.
            foreach (var badPath in new[] { @"\\attacker.example\share\file.csv", @"\\.\PhysicalDrive0", @"\\?\C:\Windows\win.ini", Path.Combine(tempDir, "file.csv") + ":hidden" })
            {
                var fileRes = await RunnerConnectionTester.TestAsync("FLATFILE", badPath, 5, workspaceRoot: null, CancellationToken.None).ConfigureAwait(false);
                check(!fileRes.Ok && fileRes.Code == "UNSAFE_PATH", $"H1 blocks unsafe file path '{badPath}' without workspaceRoot (got code={fileRes.Code})");
            }

            // MULTIFILE '|' splitting verifies every entry and fails if any entry is unsafe.
            var f1 = Path.Combine(tempDir, "a.csv");
            var f2 = Path.Combine(tempDir, "b.csv");
            await File.WriteAllTextAsync(f1, "x\n").ConfigureAwait(false);
            await File.WriteAllTextAsync(f2, "y\n").ConfigureAwait(false);
            var multiOk = await RunnerConnectionTester.TestAsync("MULTIFILE", $"{f1}|{f2}", 5, tempDir, CancellationToken.None).ConfigureAwait(false);
            check(multiOk.Ok, $"H1 MULTIFILE '|' succeeds when all files exist (msg={multiOk.Message})");
            var multiBad = await RunnerConnectionTester.TestAsync("MULTIFILE", $"{f1}|\\\\attacker\\share\\x.csv", 5, null, CancellationToken.None).ConfigureAwait(false);
            check(!multiBad.Ok && multiBad.Code == "UNSAFE_PATH", $"H1 MULTIFILE '|' rejects mixed unsafe UNC entry (code={multiBad.Code})");

            // HTTP 404/500 must fail (only 2xx/3xx/405 succeed).
            using (var listener = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, 0))
            {
                listener.Start();
                var port = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
                var serverTask = Task.Run(async () =>
                {
                    using var client = await listener.AcceptTcpClientAsync().ConfigureAwait(false);
                    using var stream = client.GetStream();
                    var reqBuf = new byte[512];
                    _ = await stream.ReadAsync(reqBuf).ConfigureAwait(false);
                    var resp = Encoding.ASCII.GetBytes("HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    await stream.WriteAsync(resp).ConfigureAwait(false);
                });
                var http500 = await RunnerConnectionTester.TestAsync("HTTP", $"http://127.0.0.1:{port}/health", 5, null, CancellationToken.None).ConfigureAwait(false);
                await serverTask.ConfigureAwait(false);
                check(!http500.Ok && http500.Code == "HTTP_ERROR", $"H1 HTTP 500 fails with HTTP_ERROR (got ok={http500.Ok}, code={http500.Code})");
            }

            // H2: EncryptAllWithPassword (ProtectionLevel=3, root <EncryptedData>) + EncryptAllWithUserKey (4)
            var encPass = "EncryptAllSecret!99";
            var encAllXml = SsisPasswordCryptoProvider.LargePackageInstance.EncryptPackageXml(
                BuildControlFlowPackageXml(),
                encPass,
                SsisProtectionLevel.EncryptAllWithPassword);
            var encAllPath = Path.Combine(tempDir, "EncAll.dtsx");
            await File.WriteAllTextAsync(encAllPath, encAllXml).ConfigureAwait(false);

            // CLI missing password on EncryptAllWithPassword -> exit 2 (blocker, not exit 1).
            var cliMissOut = new StringWriter();
            var cliMissErr = new StringWriter();
            var exitMiss = await CliModeRunner.RunAsync(["run", encAllPath, "--json"], cliMissOut, cliMissErr, TextReader.Null).ConfigureAwait(false);
            check(exitMiss == CliModeRunner.ExitBlocker, $"H2 CLI missing password on EncryptAllWithPassword returns exit 2 (got {exitMiss})");

            // CLI DPAPI EncryptAllWithUserKey (root <EncryptedData> without Salt/IV) -> exit 2.
            var dpapiAllXml = """<?xml version="1.0"?><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>AAAA</CipherValue></CipherData></EncryptedData>""";
            var dpapiAllPath = Path.Combine(tempDir, "DpapiAll.dtsx");
            await File.WriteAllTextAsync(dpapiAllPath, dpapiAllXml).ConfigureAwait(false);
            var exitDpapiAll = await CliModeRunner.RunAsync(["run", dpapiAllPath], new StringWriter(), new StringWriter(), TextReader.Null).ConfigureAwait(false);
            check(exitDpapiAll == CliModeRunner.ExitBlocker, $"H2 CLI EncryptAllWithUserKey root <EncryptedData> returns exit 2 (got {exitDpapiAll})");

            // RPC: missing password -> SSIS_PASSWORD_REQUIRED; subset run with valid password succeeds; validate with wrong password -> SSIS_INVALID_PASSWORD.
            using (var handler = new RpcModeHandler())
            {
                var ctx = new RpcRequestContext(CancellationToken.None, (_, _, _) => true);
                var encB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(encAllXml));

                string? missCode = null;
                try
                {
                    await handler.DispatchAsync("ssisHost.exec.run", JsonSerializer.SerializeToElement(new
                    {
                        trusted = true,
                        runId = "h2-miss-pw",
                        kind = "package",
                        scope = "package",
                        packageXmlBase64 = encB64,
                        targetBand = "16.0",
                    }), ctx).ConfigureAwait(false);
                }
                catch (RunnerRequestException rex) { missCode = rex.Code; }
                check(missCode == RunnerErrorCodes.PasswordRequired, $"H2 RPC missing password on EncryptAllWithPassword returns SSIS_PASSWORD_REQUIRED (got {missCode})");

                var subsetEncObj = await handler.DispatchAsync("ssisHost.exec.run", JsonSerializer.SerializeToElement(new
                {
                    trusted = true,
                    runId = "h2-subset-enc",
                    kind = "package",
                    scope = "subset",
                    packageXmlBase64 = encB64,
                    packagePassword = encPass,
                    targetBand = "16.0",
                    selectedExecutableIds = new[] { "{11111111-1111-1111-1111-111111111111}" },
                }), ctx).ConfigureAwait(false);
                var subsetEncMap = (Dictionary<string, object?>)subsetEncObj;
                check(subsetEncMap["ok"] is true, "H2 RPC subset run on EncryptAllWithPassword decrypts before mutation and succeeds");

                string? wrongPwCode = null;
                try
                {
                    await handler.DispatchAsync("ssisHost.exec.validate", JsonSerializer.SerializeToElement(new
                    {
                        trusted = true,
                        kind = "package",
                        packageXmlBase64 = encB64,
                        packagePassword = "WrongPassword!00",
                    }), ctx).ConfigureAwait(false);
                }
                catch (RunnerRequestException rex) { wrongPwCode = rex.Code; }
                check(wrongPwCode == RunnerErrorCodes.InvalidPassword, $"H2 RPC exec.validate maps wrong password to SSIS_INVALID_PASSWORD (got {wrongPwCode})");

                // M1-R2: Standalone ProtectionLevel=2 encrypted ONLY via inline Salt=/IV= attributes (no <EncryptedData> tag).
                var saltBytes = new byte[16];
                var ivBytes = new byte[16];
                RandomNumberGenerator.Fill(saltBytes);
                RandomNumberGenerator.Fill(ivBytes);
                var derivedKey = Rfc2898DeriveBytes.Pbkdf2(Encoding.UTF8.GetBytes(encPass), saltBytes, 1000, HashAlgorithmName.SHA1, 32);
                var innerPlainElement = """<DTS:VariableValue xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:DataType="8" DTS:Sensitive="1">AttrOnlyPlaintextSecret!</DTS:VariableValue>""";
                byte[] attrCipherBytes;
                using (var aes = Aes.Create())
                {
                    aes.Key = derivedKey;
                    aes.IV = ivBytes;
                    aes.Mode = CipherMode.CBC;
                    aes.Padding = PaddingMode.PKCS7;
                    attrCipherBytes = aes.EncryptCbc(Encoding.UTF8.GetBytes(innerPlainElement), ivBytes, PaddingMode.PKCS7);
                }
                var attrOnlyXml = $$"""
                    <?xml version="1.0"?>
                    <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
                      DTS:ExecutableType="Microsoft.Package"
                      DTS:ObjectName="AttrEncPkg"
                      DTS:DTSID="{00000000-0000-0000-0000-000000000099}"
                      DTS:ProtectionLevel="2">
                      <DTS:Variables>
                        <DTS:Variable DTS:Namespace="User" DTS:ObjectName="SecretVal" DTS:Sensitive="1" DTS:DTSID="{99999999-0000-0000-0000-000000000001}">
                          <DTS:VariableValue DTS:Salt="{{Convert.ToBase64String(saltBytes)}}" DTS:IV="{{Convert.ToBase64String(ivBytes)}}" DTS:Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc">{{Convert.ToBase64String(attrCipherBytes)}}</DTS:VariableValue>
                        </DTS:Variable>
                      </DTS:Variables>
                      <DTS:Executables>
                        <DTS:Executable DTS:CreationName="Microsoft.ExpressionTask" DTS:ExecutableType="Microsoft.ExpressionTask"
                          DTS:ObjectName="NoopExpr" DTS:refId="Package\NoopExpr" DTS:DTSID="{99999999-0000-0000-0000-000000000002}">
                          <DTS:ObjectData>
                            <ExpressionTask Expression="@[User::SecretVal] = &quot;ok&quot;" xmlns="www.microsoft.com/sqlserver/dts/tasks/expressiontask" />
                          </DTS:ObjectData>
                        </DTS:Executable>
                      </DTS:Executables>
                    </DTS:Executable>
                    """;
                check(!attrOnlyXml.Contains("EncryptedData", StringComparison.Ordinal)
                    && attrOnlyXml.Contains("Salt=", StringComparison.OrdinalIgnoreCase)
                    && attrOnlyXml.Contains("IV=", StringComparison.OrdinalIgnoreCase),
                    "M1-R2 fixture uses inline Salt=/IV= attributes with zero <EncryptedData> tags");

                var decryptedAttrXml = RpcModeHandler.DecryptPackageXmlIfNeeded(attrOnlyXml, encPass);
                check(decryptedAttrXml.Contains("AttrOnlyPlaintextSecret!", StringComparison.Ordinal)
                    && !decryptedAttrXml.Contains("Salt=", StringComparison.OrdinalIgnoreCase),
                    "M1-R2 DecryptPackageXmlIfNeeded decrypts inline Salt=/IV= attribute-encrypted ProtectionLevel=2 XML");

                var attrRunObj = await handler.DispatchAsync("ssisHost.exec.run", JsonSerializer.SerializeToElement(new
                {
                    trusted = true,
                    runId = "m1-r2-attr-enc",
                    kind = "package",
                    scope = "package",
                    packageXmlBase64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(attrOnlyXml)),
                    packagePassword = encPass,
                    targetBand = "16.0",
                }), ctx).ConfigureAwait(false);
                check(((Dictionary<string, object?>)attrRunObj)["ok"] is true,
                    "M1-R2 RPC exec.run decrypts and executes inline Salt=/IV= attribute-encrypted package");

                var attrOnlyPath = Path.Combine(tempDir, "AttrEncOnly.dtsx");
                await File.WriteAllTextAsync(attrOnlyPath, attrOnlyXml).ConfigureAwait(false);
                var exitAttrNoPw = await CliModeRunner.RunAsync(["run", attrOnlyPath], new StringWriter(), new StringWriter(), TextReader.Null).ConfigureAwait(false);
                check(exitAttrNoPw == CliModeRunner.ExitBlocker, $"M1-R2 CLI missing password on inline Salt=/IV= package returns exit 2 (got {exitAttrNoPw})");
                var exitAttrOk = await CliModeRunner.RunAsync(["run", attrOnlyPath, "--password-stdin", "--json"], new StringWriter(), new StringWriter(), new StringReader(encPass + "\n")).ConfigureAwait(false);
                check(exitAttrOk == CliModeRunner.ExitSuccess, $"M1-R2 CLI with --password-stdin decrypts and executes inline Salt=/IV= package with exit 0 (got {exitAttrOk})");

                // M3: Pre-try rejection aborts caller's stageId cleanly (zero leaked reserved bytes).
                var stageBytes = Encoding.UTF8.GetBytes(BuildControlFlowPackageXml());
                var beginRes = (Dictionary<string, object?>)await handler.DispatchAsync("ssisHost.stage.begin", JsonSerializer.SerializeToElement(new
                {
                    kind = "package",
                    totalBytes = stageBytes.Length,
                    expectedChunks = 1,
                }), ctx).ConfigureAwait(false);
                var leakStageId = (string)beginRes["stageId"]!;
                await handler.DispatchAsync("ssisHost.stage.chunk", JsonSerializer.SerializeToElement(new
                {
                    stageId = leakStageId,
                    index = 0,
                    dataBase64 = Convert.ToBase64String(stageBytes),
                }), ctx).ConfigureAwait(false);
                await handler.DispatchAsync("ssisHost.stage.commit", JsonSerializer.SerializeToElement(new { stageId = leakStageId }), ctx).ConfigureAwait(false);
                try
                {
                    await handler.DispatchAsync("ssisHost.exec.run", JsonSerializer.SerializeToElement(new
                    {
                        trusted = false,
                        runId = "m3-untrusted",
                        kind = "package",
                        scope = "package",
                        stageId = leakStageId,
                    }), ctx).ConfigureAwait(false);
                }
                catch (RunnerRequestException) { }
                var abortAfter = (Dictionary<string, object?>)await handler.DispatchAsync("ssisHost.stage.abort", JsonSerializer.SerializeToElement(new { stageId = leakStageId }), ctx).ConfigureAwait(false);
                check(abortAfter["aborted"] is false, "M3 pre-try rejection in exec.run immediately aborts caller stageId");
            }

            // H3: RunnerEventBatcher chunks > 512 nodeStatus / rowCounts into <= 512 events and never emits after FlushFinal.
            var emittedEvents = new List<Dictionary<string, object?>>();
            using (var batcher = new RunnerEventBatcher("run-h3", (payload, _, _) => emittedEvents.Add((Dictionary<string, object?>)payload), flushIntervalMs: 0))
            {
                for (var i = 0; i < 600; i++)
                {
                    batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate($"node-{i}", null, $"N{i}", "succeeded"));
                    batcher.OnPathRowCount(new Varia.Ssis.Engine.Telemetry.PathRowCountItem($"path-{i}", $"P{i}", "S", "D", i + 1, false));
                }
                batcher.FlushFinal();
                var countAfterFinal = emittedEvents.Count;
                batcher.OnEvent(new Varia.Ssis.Engine.Telemetry.ExecutionEventEntry(1, DateTime.UtcNow.ToString("O"), "info", "Late", "Must not emit"));
                batcher.Flush(essential: true);
                check(emittedEvents.Count == countAfterFinal, "H3 RunnerEventBatcher emits zero events after FlushFinal");
            }
            var nodeStatusBatches = emittedEvents.Where(e => (string?)e["type"] == "execution.nodeStatus").ToList();
            var rowCountBatches = emittedEvents.Where(e => (string?)e["type"] == "execution.rowCounts").ToList();
            check(nodeStatusBatches.Count == 2 && nodeStatusBatches.All(b => ((List<object?>)b["updates"]!).Count <= 512),
                "H3 RunnerEventBatcher chunks > 512 nodeStatus updates into <= 512 per event");
            check(rowCountBatches.Count == 2 && rowCountBatches.All(b => ((List<object?>)b["updates"]!).Count <= 512),
                "H3 RunnerEventBatcher chunks > 512 rowCounts updates into <= 512 per event");

            // UI-016: RunnerEventBatcher emits earliest overwritten terminal closure before coalesced running status,
            // and never inherits StartedAtMs from a previously completed iteration.
            var loopStatusEvents = new List<Dictionary<string, object?>>();
            using (var batcher = new RunnerEventBatcher("run-ui016", (payload, _, _) => loopStatusEvents.Add((Dictionary<string, object?>)payload), flushIntervalMs: 0))
            {
                // Flush 1: Task A starts at 45 ms
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{A}", null, "Task A", "running", StartedAtMs: 45));
                batcher.Flush(essential: true);
                loopStatusEvents.Clear();

                // Between flushes: Task A finishes [45..60], Task B runs [60..90], Task A restarts at 90 (and even completes/restarts again at 120)
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{A}", null, "Task A", "succeeded", DurationMs: 15, StartedAtMs: 45, EndedAtMs: 60));
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{B}", null, "Task B", "running", StartedAtMs: 60));
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{B}", null, "Task B", "succeeded", DurationMs: 30, StartedAtMs: 60, EndedAtMs: 90));
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{A}", null, "Task A", "running", StartedAtMs: 90));
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{A}", null, "Task A", "succeeded", DurationMs: 10, StartedAtMs: 90, EndedAtMs: 100));
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{A}", null, "Task A", "running", StartedAtMs: 120));
                batcher.Flush(essential: true);
            }
            var loopUpdates = loopStatusEvents
                .Where(e => (string?)e["type"] == "execution.nodeStatus")
                .SelectMany(e => ((List<object?>)e["updates"]!).Cast<Dictionary<string, object?>>())
                .ToList();
            var aUpdates = loopUpdates.Where(u => (string?)u["executableId"] == "{A}").ToList();
            check(aUpdates.Count == 2
                && (string?)aUpdates[0]["status"] == "succeeded"
                && (long?)aUpdates[0]["startedAtMs"] == 45L
                && (long?)aUpdates[0]["endedAtMs"] == 60L
                && (string?)aUpdates[1]["status"] == "running"
                && (long?)aUpdates[1]["startedAtMs"] == 120L,
                "UI-016 RunnerEventBatcher emits earliest overwritten terminal closure before coalesced running status");

            var skipClosureEvents = new List<Dictionary<string, object?>>();
            using (var batcher = new RunnerEventBatcher("run-ui016-skip", (payload, _, _) => skipClosureEvents.Add((Dictionary<string, object?>)payload), flushIntervalMs: 0))
            {
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{S}", null, "SkipTask", "running", StartedAtMs: 45));
                batcher.Flush(essential: true);
                skipClosureEvents.Clear();

                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{S}", null, "SkipTask", "succeeded", DurationMs: 15, StartedAtMs: 45, EndedAtMs: 60));
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{S}", null, "SkipTask", "skipped"));
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{F}", null, "FailTask", "succeeded", DurationMs: 20, StartedAtMs: 100, EndedAtMs: 120));
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{F}", null, "FailTask", "failed"));
                batcher.FlushFinal();
            }
            var skipClosureUpdates = skipClosureEvents
                .Where(e => (string?)e["type"] == "execution.nodeStatus")
                .SelectMany(e => ((List<object?>)e["updates"]!).Cast<Dictionary<string, object?>>())
                .ToList();
            var skipTaskUpdates = skipClosureUpdates.Where(u => (string?)u["executableId"] == "{S}").ToList();
            var failTaskUpdates = skipClosureUpdates.Where(u => (string?)u["executableId"] == "{F}").ToList();
            check(skipTaskUpdates.Count == 2
                && (string?)skipTaskUpdates[0]["status"] == "succeeded"
                && (long?)skipTaskUpdates[0]["endedAtMs"] == 60L
                && (string?)skipTaskUpdates[1]["status"] == "skipped",
                "UI-016 RunnerEventBatcher emits overwritten terminal closure before skipped status");
            check(failTaskUpdates.Count == 2
                && (string?)failTaskUpdates[0]["status"] == "succeeded"
                && (long?)failTaskUpdates[0]["endedAtMs"] == 120L
                && (string?)failTaskUpdates[1]["status"] == "failed"
                && !failTaskUpdates[1].ContainsKey("startedAtMs"),
                "UI-016 RunnerEventBatcher emits overwritten terminal closure before timestamp-less failed status without leaking StartedAtMs");

            var edgeClosureEvents = new List<Dictionary<string, object?>>();
            using (var batcher = new RunnerEventBatcher("run-ui016-edges", (payload, _, _) => edgeClosureEvents.Add((Dictionary<string, object?>)payload), flushIntervalMs: 0))
            {
                // Same-invocation terminal updates (e.g. OnTaskFailed + OnPostExecute) coalesce into 1 update
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{SAME}", null, "SameInv", "failed", DurationMs: 13, StartedAtMs: 45, EndedAtMs: 58));
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{SAME}", null, "SameInv", "failed", DurationMs: 15, StartedAtMs: 45, EndedAtMs: 60));
                // Terminal -> later-terminal with different StartedAtMs preserves both
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{TWO}", null, "TwoIters", "succeeded", DurationMs: 15, StartedAtMs: 45, EndedAtMs: 60));
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{TWO}", null, "TwoIters", "succeeded", DurationMs: 10, StartedAtMs: 90, EndedAtMs: 100));
                batcher.Flush(essential: true);

                // > 512 chunking with closures (300 nodes x 2 = 600 updates -> 2 batches <= 512, each closure before latest)
                for (var i = 0; i < 300; i++)
                {
                    batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate($"chunk-{i}", null, $"C{i}", "succeeded", DurationMs: 5, StartedAtMs: 10, EndedAtMs: 15));
                    batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate($"chunk-{i}", null, $"C{i}", "running", StartedAtMs: 20));
                }
                batcher.FlushFinal();
            }
            var edgeBatches = edgeClosureEvents.Where(e => (string?)e["type"] == "execution.nodeStatus").ToList();
            var edgeFirstUpdates = ((List<object?>)edgeBatches[0]["updates"]!).Cast<Dictionary<string, object?>>().ToList();
            var sameUpdates = edgeFirstUpdates.Where(u => (string?)u["executableId"] == "{SAME}").ToList();
            var twoUpdates = edgeFirstUpdates.Where(u => (string?)u["executableId"] == "{TWO}").ToList();
            check(sameUpdates.Count == 1 && (long?)sameUpdates[0]["endedAtMs"] == 60L,
                "UI-016 RunnerEventBatcher coalesces same-invocation terminal updates into 1 update");
            check(twoUpdates.Count == 2 && (long?)twoUpdates[0]["endedAtMs"] == 60L && (long?)twoUpdates[1]["startedAtMs"] == 90L,
                "UI-016 RunnerEventBatcher preserves earlier terminal when overwritten by a later iteration terminal");
            var chunkBatches = edgeBatches.Skip(1).ToList();
            var chunkFlat = chunkBatches.SelectMany(b => ((List<object?>)b["updates"]!).Cast<Dictionary<string, object?>>()).ToList();
            var chunkOrderOk = chunkFlat.Count == 600
                && Enumerable.Range(0, 300).All(i =>
                    (string?)chunkFlat[i * 2]["executableId"] == (string?)chunkFlat[i * 2 + 1]["executableId"]
                    && (string?)chunkFlat[i * 2]["status"] == "succeeded"
                    && (string?)chunkFlat[i * 2 + 1]["status"] == "running");
            check(chunkBatches.Count == 2 && chunkBatches.All(b => ((List<object?>)b["updates"]!).Count <= 512) && chunkOrderOk,
                "UI-016 RunnerEventBatcher chunks 600 closure+running updates into <= 512 per event preserving closure-before-running order");

            var childEvents = new List<Dictionary<string, object?>>();
            using (var batcher = new RunnerEventBatcher("run-child", (payload, _, _) => childEvents.Add((Dictionary<string, object?>)payload), flushIntervalMs: 0))
            {
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{P}", "Package", "P", "running", StartedAtMs: 0));
                batcher.OnNodeState(new Varia.Ssis.Engine.Telemetry.ExecutionNodeStateUpdate("{P}", "Package", "P", "running", StartedAtMs: 5, NodeId: @"child-1\Package", ParentNodeId: @"Package\Call", Kind: "Package"));
                batcher.FlushFinal();
            }
            var childUpdates = childEvents.SelectMany(e => (List<object?>)e["updates"]!).Cast<Dictionary<string, object?>>().ToList();
            check(childUpdates.Count == 2 && !childUpdates[0].ContainsKey("nodeId")
                && (string?)childUpdates[1]["nodeId"] == @"child-1\Package" && (string?)childUpdates[1]["parentNodeId"] == @"Package\Call" && (string?)childUpdates[1]["kind"] == "Package",
                "UI-016 RunnerEventBatcher keeps a package apart from a call of itself and sends the node, parent and kind");

            var collector = new Varia.Ssis.Engine.Telemetry.SsisExecutionTelemetryCollector();
            collector.RecordNodeState("{A}", null, "Task A", "running", startedAtMs: 100);
            collector.RecordNodeState("{A}", null, "Task A", "succeeded", durationMs: 50, startedAtMs: 100, endedAtMs: 150);
            var iter2Fail = collector.RecordNodeState("{A}", null, "Task A", "failed");
            check(!iter2Fail.StartedAtMs.HasValue,
                "UI-016 SsisExecutionTelemetryCollector does not inherit StartedAtMs from a previously completed iteration");

            // M2: Quoted semicolon password extraction + CLI --param secret scrubbing.
            var quotedSecrets = RunnerSecretScrubber.ExtractConnectionSecrets("Server=db;User Id=sa;Password=\"abc;def;ghi\";Encrypt=True");
            check(quotedSecrets.Contains("abc;def;ghi"), "M2 RunnerSecretScrubber preserves quoted semicolons in passwords");
            var scrubbedQuoted = RunnerSecretScrubber.Scrub("Failed login for abc;def;ghi on Server=db", quotedSecrets);
            check(!scrubbedQuoted.Contains("abc;def;ghi", StringComparison.Ordinal), "M2 RunnerSecretScrubber scrubs full quoted-semicolon secret");

            // M3: StageStore per-stage 64 MiB cap & ownership-transfer TakeCommittedBytes.
            using (var store = new RunnerStageStore())
            {
                string? tooLargeCode = null;
                try { store.Begin("package", 65L * 1024 * 1024, 33, null); }
                catch (RunnerRequestException rex) { tooLargeCode = rex.Code; }
                check(tooLargeCode == RunnerErrorCodes.TooLarge, "M3 RunnerStageStore enforces 64 MiB per-stage cap");

                var sid = store.Begin("package", 4, 1, null);
                store.AddChunk(sid, 0, [1, 2, 3, 4]);
                store.Commit(sid, null);
                var taken = store.TakeCommittedBytes(sid, 64 * 1024 * 1024);
                check(taken.Length == 4 && store.ReservedBytes == 0 && store.Count == 0,
                    "M3 TakeCommittedBytes transfers ownership and releases ReservedBytes immediately");
            }

            // M4: RunnerExecutionRegistry atomic MaxConcurrentExecutions enforcement under concurrency.
            using (var reg = new RunnerExecutionRegistry())
            {
                var succeeded = 0;
                Parallel.For(0, 12, i =>
                {
                    try
                    {
                        reg.Register($"concurrent-{i}", CancellationToken.None);
                        Interlocked.Increment(ref succeeded);
                    }
                    catch (RunnerRequestException rex) when (rex.Code == RunnerErrorCodes.Busy) { }
                });
                check(succeeded == RunnerExecutionRegistry.MaxConcurrentExecutions && reg.ActiveCount == RunnerExecutionRegistry.MaxConcurrentExecutions,
                    $"M4 RunnerExecutionRegistry atomically enforces MaxConcurrentExecutions={RunnerExecutionRegistry.MaxConcurrentExecutions} (got {succeeded})");
            }

            // M5: --timeout bounds stalled --password-stdin read cleanly with exit 130.
            var samplePath = Path.Combine(tempDir, "TimeoutStdin.dtsx");
            await File.WriteAllTextAsync(samplePath, BuildControlFlowPackageXml()).ConfigureAwait(false);
            using var blockingReader = new BlockingTextReader();
            var timeoutStdinExit = await CliModeRunner.RunAsync(
                ["run", samplePath, "--password-stdin", "--timeout", "1", "--json"],
                new StringWriter(),
                new StringWriter(),
                blockingReader).ConfigureAwait(false);
            check(timeoutStdinExit == CliModeRunner.ExitCancelled, $"M5 CLI --timeout bounds stalled --password-stdin with exit 130 (got {timeoutStdinExit})");

            // M6: .ispac rejects > 512 entries, '..' path traversal, and DPAPI UserKey Project.params.
            var traversalIspac = Path.Combine(tempDir, "Traversal.ispac");
            using (var fs = File.Create(traversalIspac))
            using (var zip = new ZipArchive(fs, ZipArchiveMode.Create))
            {
                var e = zip.CreateEntry("../escape.dtsx");
                using var sw = new StreamWriter(e.Open());
                await sw.WriteAsync(BuildControlFlowPackageXml()).ConfigureAwait(false);
            }
            var exitTrav = await CliModeRunner.RunAsync(["run", traversalIspac], new StringWriter(), new StringWriter(), TextReader.Null).ConfigureAwait(false);
            check(exitTrav == CliModeRunner.ExitFailure, $"M6 .ispac rejects '..' traversal entry (got exit {exitTrav})");

            var dpapiParamsIspac = Path.Combine(tempDir, "DpapiParams.ispac");
            using (var fs = File.Create(dpapiParamsIspac))
            using (var zip = new ZipArchive(fs, ZipArchiveMode.Create))
            {
                var p = zip.CreateEntry("Project.params");
                using (var sw = new StreamWriter(p.Open()))
                    await sw.WriteAsync("""<?xml version="1.0"?><SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>AAAA</CipherValue></CipherData></EncryptedData></SSIS:Parameters>""").ConfigureAwait(false);
                var d = zip.CreateEntry("Main.dtsx");
                using (var sw = new StreamWriter(d.Open()))
                    await sw.WriteAsync(BuildControlFlowPackageXml()).ConfigureAwait(false);
            }
            var exitDpapiParams = await CliModeRunner.RunAsync(["run", dpapiParamsIspac], new StringWriter(), new StringWriter(), TextReader.Null).ConfigureAwait(false);
            check(exitDpapiParams == CliModeRunner.ExitBlocker, $"M6 .ispac rejects DPAPI UserKey Project.params with exit 2 (got {exitDpapiParams})");

            // L2: CLI rejects --env-var =ENV and --env-var Name= cleanly with exit 1.
            var exitEq0 = await CliModeRunner.RunAsync(["run", samplePath, "--env-var", "=ENV"], new StringWriter(), new StringWriter(), TextReader.Null).ConfigureAwait(false);
            check(exitEq0 == CliModeRunner.ExitFailure, $"L2 CLI rejects '--env-var =ENV' (got {exitEq0})");
            var exitEmptyEnv = await CliModeRunner.RunAsync(["run", samplePath, "--env-var", "Foo="], new StringWriter(), new StringWriter(), TextReader.Null).ConfigureAwait(false);
            check(exitEmptyEnv == CliModeRunner.ExitFailure, $"L2 CLI rejects '--env-var Foo=' (got {exitEmptyEnv})");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private sealed class BlockingTextReader : TextReader
    {
        public override async ValueTask<string?> ReadLineAsync(CancellationToken cancellationToken)
        {
            await Task.Delay(Timeout.Infinite, cancellationToken).ConfigureAwait(false);
            return null;
        }
    }

    private static async Task RunSpawnedRunnerSmokeChecksAsync(Action<bool, string> check)
    {
        var runnerDll = Path.Combine(AppContext.BaseDirectory, "Varia.Ssis.Runner.dll");
        check(File.Exists(runnerDll), "Varia.Ssis.Runner.dll is built beside Varia.Backend.Tests");

        // Spawn real child process in --rpc mode and verify HELLO + probe over real OS stdio pipes.
        var psi = new ProcessStartInfo("dotnet", $"\"{runnerDll}\" --rpc")
        {
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        using var proc = Process.Start(psi)!;
        try
        {
            var reader = new FrameReader(proc.StandardOutput.BaseStream, FrameDirection.ToMain, ProtocolLimits.ResponseBody);
            WriteFrame(proc.StandardInput.BaseStream, FrameKind.Hello, 0, 0, new
            {
                versions = new[] { 2, 2 },
                generation = 7,
                maxFrameBytes = ProtocolLimits.ResponseBody,
                app = "varia-spawn-check",
            });

            var helloFrame = reader.Read();
            check(helloFrame is { Header.Kind: FrameKind.Hello }, "Spawned Varia.Ssis.Runner --rpc completes real stdio HELLO");
            var hello = JsonBridge.ParseControl(helloFrame!.Value.Body);
            check(hello.GetProperty("pid").GetInt32() == proc.Id, "Spawned Runner HELLO reports its own OS PID");

            var (probeRes, _) = SendAndRead(proc.StandardInput.BaseStream, reader, 1, "ssisHost.probe", new { });
            check(probeRes.GetProperty("result").GetProperty("supported").GetBoolean(), "Spawned Runner answers real stdio ssisHost.probe");

            proc.StandardInput.Close();
            var exited = proc.WaitForExit(10_000);
            check(exited && proc.ExitCode == 0, $"Spawned Runner exits cleanly on stdin EOF (exited={exited}, code={(exited ? proc.ExitCode : -1)})");
        }
        finally
        {
            if (!proc.HasExited)
            {
                try { proc.Kill(entireProcessTree: true); } catch { }
            }
        }
        await Task.CompletedTask.ConfigureAwait(false);
    }

    private static (JsonElement Response, List<JsonElement> Events) SendAndRead(
        Stream output,
        FrameReader reader,
        uint id,
        string method,
        object parameters)
    {
        WriteRequest(output, id, method, parameters);
        var events = new List<JsonElement>();
        while (true)
        {
            var frame = reader.Read() ?? throw new InvalidOperationException($"Unexpected EOF waiting for response id={id}");
            if (frame.Header.Kind == FrameKind.Event)
            {
                events.Add(JsonBridge.ParseControl(frame.Body));
                continue;
            }
            if (frame.Header.Kind == FrameKind.Response && frame.Header.Id == id)
            {
                return (JsonBridge.ParseControl(frame.Body), events);
            }
            throw new InvalidOperationException($"Unexpected frame {frame.Header.Kind} id={frame.Header.Id}");
        }
    }

    private static void WriteRequest(Stream output, uint id, string method, object parameters)
    {
        WriteFrame(output, FrameKind.Request, id, 30_000, new { method, @params = parameters });
    }

    private static void WriteFrame(Stream output, FrameKind kind, uint id, uint arg, object body)
    {
        var encoded = JsonBridge.Encode(body, JsonOpts);
        var frame = Frames.Encode(kind, id, arg, encoded);
        output.Write(frame);
        output.Flush();
    }

    private static void WriteEmptyFrame(Stream output, FrameKind kind, uint id, uint arg)
    {
        var frame = Frames.Encode(kind, id, arg, ReadOnlySpan<byte>.Empty);
        output.Write(frame);
        output.Flush();
    }

    private static string BuildControlFlowPackageXml(int protectionLevel = 0) => $$"""
        <?xml version="1.0"?>
        <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
          DTS:ExecutableType="Microsoft.Package"
          DTS:ObjectName="RunnerDemoPackage"
          DTS:DTSID="{00000000-0000-0000-0000-000000000001}"
          DTS:ProtectionLevel="{{protectionLevel}}">
          <DTS:Variables>
            <DTS:Variable DTS:Namespace="User" DTS:ObjectName="Counter" DTS:Expression="">
              <DTS:VariableValue DTS:DataType="3">0</DTS:VariableValue>
            </DTS:Variable>
            <DTS:Variable DTS:Namespace="User" DTS:ObjectName="Greeting">
              <DTS:VariableValue DTS:DataType="8">init</DTS:VariableValue>
            </DTS:Variable>
            <DTS:Variable DTS:Namespace="User" DTS:ObjectName="SecretVar">
              <DTS:VariableValue DTS:DataType="8">none</DTS:VariableValue>
            </DTS:Variable>
          </DTS:Variables>
          <DTS:Executables>
            <DTS:Executable
              DTS:CreationName="Microsoft.ExpressionTask"
              DTS:ExecutableType="Microsoft.ExpressionTask"
              DTS:ObjectName="StepOne"
              DTS:refId="Package\StepOne"
              DTS:DTSID="{11111111-1111-1111-1111-111111111111}">
              <DTS:ObjectData>
                <ExpressionTask Expression="@[User::Counter] = 10" xmlns="www.microsoft.com/sqlserver/dts/tasks/expressiontask" />
              </DTS:ObjectData>
            </DTS:Executable>
            <DTS:Executable
              DTS:CreationName="Microsoft.ExpressionTask"
              DTS:ExecutableType="Microsoft.ExpressionTask"
              DTS:ObjectName="StepTwo"
              DTS:refId="Package\StepTwo"
              DTS:DTSID="{22222222-2222-2222-2222-222222222222}">
              <DTS:ObjectData>
                <ExpressionTask Expression="@[User::Counter] = @[User::Counter] + 5" xmlns="www.microsoft.com/sqlserver/dts/tasks/expressiontask" />
              </DTS:ObjectData>
            </DTS:Executable>
          </DTS:Executables>
          <DTS:PrecedenceConstraints>
            <DTS:PrecedenceConstraint
              DTS:From="Package\StepOne"
              DTS:To="Package\StepTwo"
              DTS:LogicalAnd="True"
              DTS:Value="0" />
          </DTS:PrecedenceConstraints>
        </DTS:Executable>
        """;

    private static string BuildFailingExpressionPackageXml() => """
        <?xml version="1.0"?>
        <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
          DTS:ExecutableType="Microsoft.Package"
          DTS:ObjectName="FailingPkg"
          DTS:DTSID="{00000000-0000-0000-0000-000000000002}"
          DTS:ProtectionLevel="0">
          <DTS:Executables>
            <DTS:Executable
              DTS:CreationName="Microsoft.ExpressionTask"
              DTS:ExecutableType="Microsoft.ExpressionTask"
              DTS:ObjectName="BrokenExpr"
              DTS:refId="Package\BrokenExpr"
              DTS:DTSID="{33333333-3333-3333-3333-333333333333}">
              <DTS:ObjectData>
                <ExpressionTask Expression="@[User::MissingVar] = 1 / 0" xmlns="www.microsoft.com/sqlserver/dts/tasks/expressiontask" />
              </DTS:ObjectData>
            </DTS:Executable>
          </DTS:Executables>
        </DTS:Executable>
        """;

    private static string BuildWindowsOnlyPackageXml() => """
        <?xml version="1.0"?>
        <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
          DTS:ExecutableType="Microsoft.Package"
          DTS:ObjectName="WinOnlyExcelPkg"
          DTS:DTSID="{00000000-0000-0000-0000-000000000003}"
          DTS:ProtectionLevel="0">
          <DTS:ConnectionManagers>
            <DTS:ConnectionManager
              DTS:CreationName="EXCEL"
              DTS:ObjectName="ExcelConn"
              DTS:DTSID="{AAAA0000-0000-0000-0000-000000000001}">
              <DTS:ObjectData>
                <DTS:ConnectionManager DTS:ConnectionString="Provider=Microsoft.ACE.OLEDB.12.0;Data Source=C:\Data\Sales.xlsx;" />
              </DTS:ObjectData>
            </DTS:ConnectionManager>
          </DTS:ConnectionManagers>
          <DTS:Executables>
            <DTS:Executable
              DTS:CreationName="Microsoft.WmiDataReaderTask"
              DTS:ExecutableType="Microsoft.WmiDataReaderTask"
              DTS:ObjectName="ReadWmi"
              DTS:refId="Package\ReadWmi"
              DTS:DTSID="{44444444-4444-4444-4444-444444444444}" />
          </DTS:Executables>
        </DTS:Executable>
        """;

    private static string BuildFlatFileDataFlowPackageXml(string inputCsvPath, string outputCsvPath)
    {
        var escIn = System.Security.SecurityElement.Escape(inputCsvPath);
        var escOut = System.Security.SecurityElement.Escape(outputCsvPath);
        return $$"""
        <?xml version="1.0"?>
        <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
          DTS:ExecutableType="Microsoft.Package"
          DTS:ObjectName="RunnerDataFlowPkg"
          DTS:DTSID="{00000000-0000-0000-0000-000000000004}"
          DTS:ProtectionLevel="0">
          <DTS:ConnectionManagers>
            <DTS:ConnectionManager DTS:CreationName="FLATFILE" DTS:ObjectName="InputCsv" DTS:DTSID="{CC111111-1111-1111-1111-111111111111}">
              <DTS:ObjectData>
                <DTS:ConnectionManager DTS:Format="Delimited" DTS:ColumnNamesInFirstDataRow="True" DTS:RowDelimiter="_x000A_" DTS:ConnectionString="{{escIn}}">
                  <DTS:FlatFileColumns>
                    <DTS:FlatFileColumn DTS:ObjectName="Id" DTS:ColumnType="Delimited" DTS:ColumnDelimiter="_x002C_" DTS:DataType="3" />
                    <DTS:FlatFileColumn DTS:ObjectName="Name" DTS:ColumnType="Delimited" DTS:ColumnDelimiter="_x000A_" DTS:DataType="130" DTS:MaximumWidth="50" />
                  </DTS:FlatFileColumns>
                </DTS:ConnectionManager>
              </DTS:ObjectData>
            </DTS:ConnectionManager>
            <DTS:ConnectionManager DTS:CreationName="FLATFILE" DTS:ObjectName="OutputCsv" DTS:DTSID="{CC222222-2222-2222-2222-222222222222}">
              <DTS:ObjectData>
                <DTS:ConnectionManager DTS:Format="Delimited" DTS:ColumnNamesInFirstDataRow="True" DTS:RowDelimiter="_x000A_" DTS:ConnectionString="{{escOut}}">
                  <DTS:FlatFileColumns>
                    <DTS:FlatFileColumn DTS:ObjectName="Id" DTS:ColumnType="Delimited" DTS:ColumnDelimiter="_x002C_" DTS:DataType="3" />
                    <DTS:FlatFileColumn DTS:ObjectName="Name" DTS:ColumnType="Delimited" DTS:ColumnDelimiter="_x000A_" DTS:DataType="130" DTS:MaximumWidth="50" />
                  </DTS:FlatFileColumns>
                </DTS:ConnectionManager>
              </DTS:ObjectData>
            </DTS:ConnectionManager>
          </DTS:ConnectionManagers>
          <DTS:Executables>
            <DTS:Executable
              DTS:CreationName="Microsoft.Pipeline"
              DTS:ExecutableType="Microsoft.Pipeline"
              DTS:ObjectName="Copy CSV"
              DTS:refId="Package\Copy CSV"
              DTS:DTSID="{DF111111-1111-1111-1111-111111111111}">
              <DTS:ObjectData>
                <pipeline version="1">
                  <components>
                    <component refId="Package\Copy CSV\Flat File Source" componentClassID="Microsoft.FlatFileSource" name="Flat File Source">
                      <connections>
                        <connection name="FlatFileConnection" connectionManagerRefId="Package.ConnectionManagers[InputCsv]" connectionManagerID="{CC111111-1111-1111-1111-111111111111}" />
                      </connections>
                      <outputs>
                        <output refId="Package\Copy CSV\Flat File Source.Outputs[Flat File Source Output]" name="Flat File Source Output">
                          <outputColumns>
                            <outputColumn refId="Package\Copy CSV\Flat File Source.Outputs[Flat File Source Output].Columns[Id]" lineageId="Package\Copy CSV\Flat File Source.Outputs[Flat File Source Output].Columns[Id]" name="Id" dataType="i4" />
                            <outputColumn refId="Package\Copy CSV\Flat File Source.Outputs[Flat File Source Output].Columns[Name]" lineageId="Package\Copy CSV\Flat File Source.Outputs[Flat File Source Output].Columns[Name]" name="Name" dataType="wstr" length="50" />
                          </outputColumns>
                        </output>
                      </outputs>
                    </component>
                    <component refId="Package\Copy CSV\Flat File Destination" componentClassID="Microsoft.FlatFileDestination" name="Flat File Destination">
                      <connections>
                        <connection name="FlatFileConnection" connectionManagerRefId="Package.ConnectionManagers[OutputCsv]" connectionManagerID="{CC222222-2222-2222-2222-222222222222}" />
                      </connections>
                      <inputs>
                        <input refId="Package\Copy CSV\Flat File Destination.Inputs[Flat File Destination Input]" name="Flat File Destination Input">
                          <inputColumns>
                            <inputColumn lineageId="Package\Copy CSV\Flat File Source.Outputs[Flat File Source Output].Columns[Id]" cachedName="Id" cachedDataType="i4" />
                            <inputColumn lineageId="Package\Copy CSV\Flat File Source.Outputs[Flat File Source Output].Columns[Name]" cachedName="Name" cachedDataType="wstr" cachedLength="50" />
                          </inputColumns>
                        </input>
                      </inputs>
                    </component>
                  </components>
                  <paths>
                    <path refId="Package\Copy CSV\Path1" name="SrcToDest" startId="Package\Copy CSV\Flat File Source.Outputs[Flat File Source Output]" endId="Package\Copy CSV\Flat File Destination.Inputs[Flat File Destination Input]" />
                  </paths>
                </pipeline>
              </DTS:ObjectData>
            </DTS:Executable>
          </DTS:Executables>
        </DTS:Executable>
        """;
    }
}
