using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Reflection.Emit;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Varia.SsisHost;
using Varia.SsisHost.Execution;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Tests;

internal static class ValidateHandlerChecks
{
    private const string CleanPackageXml = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts""
  DTS:ExecutableType=""Microsoft.Package""
  DTS:ObjectName=""ValidateSample""
  DTS:DTSID=""{11111111-1111-1111-1111-111111111111}""
  DTS:refId=""Package""
  DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""Check Stage"" DTS:DTSID=""{22222222-2222-2222-2222-222222222201}"" DTS:refId=""Package\Check Stage"" />
  </DTS:Executables>
</DTS:Executable>";

    public static void Run(Action<bool, string> check)
    {
        CheckDispatcherRegistration(check);
        CheckTrustGateAndInputValidation(check);
        CheckStandalonePackageValidationWithoutExecutingTasks(check);
        CheckProjectModeValidationViaOpenProjectRead(check);
        CheckDpapiUserKeyAndLockedPasswordFailClosed(check);
        CheckArchiveCumulativeUncompressedCap(check);
        CheckNonDroppableCollectorBoundsAndSecretScrubbing(check);
        CheckCancellationStopsValidation(check);
        CheckDtsLoadErrorFormatterHelpers(check);
        CheckLoadFromXmlInterpolatedOnErrorEliminatesRawPlaceholders(check);
        CheckProjectLoadPackageInterpolatedOnErrorEliminatesRawPlaceholders(check);
        CheckRawLoadExceptionWithoutOnErrorReturnsCleanHResultFallback(check);
        CheckNormalLoadExceptionPassesThroughWithSecretScrubbing(check);
        CheckExecutionHandlerLoadErrorEliminatesRawPlaceholders(check);
        CheckIssue7AndIssue10Regressions(check);
    }

    private static void CheckDispatcherRegistration(Action<bool, string> check)
    {
        using var dispatcher = new SsisHostDispatcher(new MockValidateDtsLocator(null));
        check(dispatcher.Methods.Contains(ValidateHandler.MethodName), "Dispatcher registers ssisHost.exec.validate");
        check(SsisHostDispatcher.SensitiveMethods.Contains(ValidateHandler.MethodName), "SensitiveMethods contains ssisHost.exec.validate");
        check(dispatcher.IsSensitiveRequest(ValidateHandler.MethodName), "ssisHost.exec.validate is SensitiveRequest");
        check(!dispatcher.IsSensitiveResponse(ValidateHandler.MethodName), "ssisHost.exec.validate is not SensitiveResponse");
    }

    private static void CheckTrustGateAndInputValidation(Action<bool, string> check)
    {
        var loader = new RuntimeAssemblyLoader(new MockValidateDtsLocator(null));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ValTrustAdapters");
        using var store = new StageStore();
        var handler = new ValidateHandler(store, loader, emitter);

        // Restricted (untrusted) mode MUST fail closed before touching ManagedDTS.
        var untrustedRejected = false;
        using (var ctx = new RequestContext(1, ValidateHandler.MethodName, 10_000))
        {
            try
            {
                handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = false,
                    ["kind"] = "package",
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(CleanPackageXml))
                }, ctx).GetAwaiter().GetResult();
            }
            catch (RequestException ex) when (ex.Code == "SSIS_UNTRUSTED_WORKSPACE")
            {
                untrustedRejected = true;
            }
        }
        check(untrustedRejected, "ValidateHandler blocks trusted=false with SSIS_UNTRUSTED_WORKSPACE");

        // Project mode without packageEntryName fails with INVALID_PARAMS.
        var missingEntryRejected = false;
        using (var ctx = new RequestContext(2, ValidateHandler.MethodName, 10_000))
        {
            try
            {
                handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["kind"] = "project",
                    ["stageId"] = "fake-stage"
                }, ctx).GetAwaiter().GetResult();
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                missingEntryRejected = true;
            }
        }
        check(missingEntryRejected, "ValidateHandler rejects project mode without packageEntryName");
    }

    private static void CheckStandalonePackageValidationWithoutExecutingTasks(Action<bool, string> check)
    {
        SyntheticValidateRuntime.Reset();
        SyntheticValidateRuntime.SimulateErrorOnValidate = true;

        var syntheticDts = SyntheticValidateDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockValidateDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ValPkgAdapters");
        using var store = new StageStore();
        var handler = new ValidateHandler(store, loader, emitter);

        using var ctx = new RequestContext(10, ValidateHandler.MethodName, 60_000);
        var res = (Dictionary<string, object?>)handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["kind"] = "package",
            ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(CleanPackageXml)),
            ["targetBand"] = "16.0"
        }, ctx).GetAwaiter().GetResult();

        check(SyntheticValidateRuntime.ValidateCalled, "Standalone validation invoked Executable.Validate(Connections, Variables, IDTSEvents, IDTSLogging)");
        check(!SyntheticValidateRuntime.ExecuteCalled, "Standalone validation NEVER calls Executable.Execute");
        check((string?)res["mode"] == "package", "Standalone validation reports mode='package'");
        check((bool?)res["ok"] == false && (string?)res["status"] == "failed", "Standalone validation reports failed when OnError fires");
        check((long?)res["errorCount"] == 1 && (long?)res["warningCount"] == 1, "Standalone validation captures error and warning counts");
        var diags = (List<object?>)res["diagnostics"]!;
        check(diags.Count == 2, $"Standalone validation returned 2 diagnostics (got {diags.Count})");
        var errDiag = diags.OfType<Dictionary<string, object?>>().First(d => (string?)d["severity"] == "error");
        check((string?)errDiag["nodeId"] == "{22222222-2222-2222-2222-222222222201}", "Error diagnostic mapped back to nodeId");
        check((string?)errDiag["refId"] == @"Package\Check Stage", "Error diagnostic mapped back to refId");
    }

    private static void CheckProjectModeValidationViaOpenProjectRead(Action<bool, string> check)
    {
        SyntheticValidateRuntime.Reset();
        SyntheticValidateRuntime.SimulateErrorOnValidate = false;

        var syntheticDts = SyntheticValidateDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockValidateDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ValProjAdapters");
        using var store = new StageStore();
        var handler = new ValidateHandler(store, loader, emitter);

        var ispacBytes = BuildTestIspac(
            manifestProtectionLevel: "ServerStorage",
            packageEntryName: "Main.dtsx",
            packageXml: CleanPackageXml);

        var stageId = StageBytes(store, ispacBytes, "project");

        using var ctx = new RequestContext(20, ValidateHandler.MethodName, 60_000);
        var res = (Dictionary<string, object?>)handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["kind"] = "project",
            ["stageId"] = stageId,
            ["packageEntryName"] = "Main.dtsx",
            ["targetBand"] = "16.0"
        }, ctx).GetAwaiter().GetResult();

        check(SyntheticValidateRuntime.OpenProjectCalled, "Project validation called Project.OpenProject(MemoryStream, AccessMode.Read, ...)");
        check(SyntheticValidateRuntime.OpenProjectAccessMode == 0, "Project.OpenProject used AccessMode.Read (0)");
        check(SyntheticValidateRuntime.ValidateCalled && !SyntheticValidateRuntime.ExecuteCalled,
            "Project validation called Validate without Execute");
        check((bool?)res["ok"] == true && (string?)res["status"] == "succeeded" && (string?)res["mode"] == "project",
            "Project validation succeeded with mode='project'");
    }

    private static void CheckDpapiUserKeyAndLockedPasswordFailClosed(Action<bool, string> check)
    {
        var syntheticDts = SyntheticValidateDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockValidateDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ValEncAdapters");
        using var store = new StageStore();
        var handler = new ValidateHandler(store, loader, emitter);

        // 1. Standalone UserKey (ProtectionLevel="1") -> fails closed.
        var userKeyPkg = CleanPackageXml.Replace("DTS:ProtectionLevel=\"0\"", "DTS:ProtectionLevel=\"1\"");
        check(ThrowsCode(() =>
        {
            using var ctx = new RequestContext(30, ValidateHandler.MethodName, 10_000);
            handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["kind"] = "package",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeyPkg))
            }, ctx).GetAwaiter().GetResult();
        }, "SSIS_UNSUPPORTED_PROTECTION_LEVEL"), "Standalone DPAPI UserKey (1) fails closed");

        // 2. Standalone EncryptAllWithUserKey (ProtectionLevel="4") -> fails closed.
        var userKeyAllPkg = CleanPackageXml.Replace("DTS:ProtectionLevel=\"0\"", "DTS:ProtectionLevel=\"4\"");
        check(ThrowsCode(() =>
        {
            using var ctx = new RequestContext(31, ValidateHandler.MethodName, 10_000);
            handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["kind"] = "package",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeyAllPkg))
            }, ctx).GetAwaiter().GetResult();
        }, "SSIS_UNSUPPORTED_PROTECTION_LEVEL"), "Standalone DPAPI UserKey (4) fails closed");

        // 3. Project .ispac with UserKey in @Project.manifest -> fails closed BEFORE OpenProject!
        SyntheticValidateRuntime.Reset();
        var badManifestIspac = BuildTestIspac("EncryptSensitiveWithUserKey", "Main.dtsx", CleanPackageXml);
        var stage1 = StageBytes(store, badManifestIspac, "project");
        check(ThrowsCode(() =>
        {
            using var ctx = new RequestContext(32, ValidateHandler.MethodName, 10_000);
            handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["kind"] = "project",
                ["stageId"] = stage1,
                ["packageEntryName"] = "Main.dtsx"
            }, ctx).GetAwaiter().GetResult();
        }, "SSIS_UNSUPPORTED_PROTECTION_LEVEL"), "Project .ispac with UserKey @Project.manifest fails closed");
        check(!SyntheticValidateRuntime.OpenProjectCalled, "OpenProject was NOT called when @Project.manifest had UserKey");

        // 4. Project .ispac with UserKey (4) in target .dtsx entry -> fails closed BEFORE OpenProject!
        var badPkgIspac = BuildTestIspac("ServerStorage", "Main.dtsx", userKeyAllPkg);
        var stage2 = StageBytes(store, badPkgIspac, "project");
        check(ThrowsCode(() =>
        {
            using var ctx = new RequestContext(33, ValidateHandler.MethodName, 10_000);
            handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["kind"] = "project",
                ["stageId"] = stage2,
                ["packageEntryName"] = "Main.dtsx"
            }, ctx).GetAwaiter().GetResult();
        }, "SSIS_UNSUPPORTED_PROTECTION_LEVEL"), "Project .ispac with UserKey target .dtsx fails closed");
        check(!SyntheticValidateRuntime.OpenProjectCalled, "OpenProject was NOT called when target .dtsx had UserKey");
    }

    private static void CheckNonDroppableCollectorBoundsAndSecretScrubbing(Action<bool, string> check)
    {
        const string secret = "MyValidateSecret#99";
        var collector = new ValidationEventsCollector(() => false, secretsToScrub: new[] { secret });

        // Emit 500 info messages first, then 2,200 errors: errors MUST never be evicted by info messages,
        // and total collected diagnostics cap cleanly at ValidationEventsCollector.MaxDiagnostics (2,000) with Truncated=true!
        for (var i = 0; i < 500; i++)
        {
            collector.Invoke("OnInformation", new object?[] { "Pkg", 0, "Sub", $"Info {i}", "", 0, "", true });
        }
        for (var i = 0; i < 2_200; i++)
        {
            collector.Invoke("OnError", new object?[] { "TaskA", -1073741824, "Sub", $"Failure {i} with password {secret}", "", 0, "" });
        }

        var snap = collector.Snapshot();
        check(snap.Truncated, "ValidationEventsCollector sets Truncated=true past 2,000 items");
        check(snap.Items.Count == ValidationEventsCollector.MaxDiagnostics, $"ValidationEventsCollector caps strictly at {ValidationEventsCollector.MaxDiagnostics} (got {snap.Items.Count})");
        check(snap.Items.All(d => d.Severity == "error"), "Non-droppable collector prioritizes errors over info under burst");
        check(snap.ErrorCount == 2_200 && snap.InfoCount == 500, "Collector tracks exact total error & info counts");
        check(snap.Items.All(d => d.Message.IndexOf(secret, StringComparison.Ordinal) < 0), "Collector scrubs secrets from every diagnostic message");
    }

    private static void CheckCancellationStopsValidation(Action<bool, string> check)
    {
        SyntheticValidateRuntime.Reset();
        SyntheticValidateRuntime.SimulateCancelDuringValidate = true;

        var syntheticDts = SyntheticValidateDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockValidateDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ValCancelAdapters");
        using var store = new StageStore();
        var handler = new ValidateHandler(store, loader, emitter);

        using var ctx = new RequestContext(40, ValidateHandler.MethodName, 60_000);
        SyntheticValidateRuntime.OnValidateHook = () => ctx.Cancel(CancelReason.User);

        var res = (Dictionary<string, object?>)handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["kind"] = "package",
            ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(CleanPackageXml)),
            ["targetBand"] = "16.0"
        }, ctx).GetAwaiter().GetResult();

        check((string?)res["status"] == "cancelled" && (bool?)res["ok"] == false, "Cancelled validation returns status='cancelled'");
        check(SyntheticValidateRuntime.ObservedQueryCancelTrue, "OnQueryCancel returned true when RequestContext was cancelled");
    }

    private static void CheckDtsLoadErrorFormatterHelpers(Action<bool, string> check)
    {
        check(DtsLoadErrorFormatter.ContainsUninterpolatedComPlaceholders("The object \"%1\" references ID \"%2\", but no object in the package has this ID."),
            "ContainsUninterpolatedComPlaceholders detects %1/%2 Win32 templates");
        check(DtsLoadErrorFormatter.ContainsUninterpolatedComPlaceholders("Error %1!s! loading %2!d!"),
            "ContainsUninterpolatedComPlaceholders detects %1!s! format specifiers");
        check(!DtsLoadErrorFormatter.ContainsUninterpolatedComPlaceholders("The object \"Src Orders\" references ID \"{99999999-9999-4999-8999-999999999999}\"."),
            "ContainsUninterpolatedComPlaceholders ignores interpolated messages");
        check(!DtsLoadErrorFormatter.ContainsUninterpolatedComPlaceholders("100% complete at https://host/my%20file%2Fname WHERE x LIKE '%1%' (%%1)"),
            "ContainsUninterpolatedComPlaceholders ignores percentages, URL escapes, SQL LIKE wildcards, and escaped %%1");

        var rawEx = new SyntheticDtsRuntimeException(
            "The package failed to load due to error 0xC001001C \"The object \"%1\" references ID \"%2\", but no object in the package has this ID.\".",
            unchecked((int)0xC001001C));
        var hresult = DtsLoadErrorFormatter.TryExtractHResultHex(rawEx);
        check(hresult == "0xC001001C", $"TryExtractHResultHex extracts DtsException.ErrorCode (got '{hresult}')");

        // Bare-GUID ephemeral Package.Name (before LoadFromXML completes) should not leak into objectName.
        var guidCollector = new ValidationEventsCollector(() => false);
        guidCollector.Invoke("OnError", new object?[] { "{4A3F0EE0-1582-412B-8FAE-3B44702C8010}", unchecked((int)0xC001001C), "", "The object \"Constraint\" references ID \"Package\\Missing\".", "", 0, "" });
        var guidSnap = guidCollector.Snapshot();
        check(guidSnap.Items.Count == 1 && guidSnap.Items[0].ObjectName is null,
            $"Ephemeral bare-GUID Package.Name is omitted from objectName (got '{guidSnap.Items[0].ObjectName}')");

        var twoErrors = new[]
        {
            new ValidationEventsCollector.CollectedDiagnostic("0xC001001C", "error", "The object \"Src Orders\" references ID \"{AAAA}\".", null, null, "Package", null, unchecked((int)0xC001001C)),
            new ValidationEventsCollector.CollectedDiagnostic("0xC001000E", "error", "The connection \"{BBBB}\" is not found.", null, null, "Package", null, unchecked((int)0xC001000E))
        };
        var multiSummary = DtsLoadErrorFormatter.FormatLoadFailureSummary(rawEx, twoErrors);
        check(multiSummary.Contains("Src Orders") && multiSummary.Contains("+1 more error") && !multiSummary.Contains("%1") && !multiSummary.Contains("%2"),
            $"FormatLoadFailureSummary elevates first interpolated error with count (got '{multiSummary}')");
    }

    private static void CheckLoadFromXmlInterpolatedOnErrorEliminatesRawPlaceholders(Action<bool, string> check)
    {
        SyntheticValidateRuntime.Reset();
        const string interpolatedMsg = "The object \"Src Orders\" references ID \"{99999999-9999-4999-8999-999999999999}\", but no object in the package has this ID.";
        const string rawTemplateMsg = "The package failed to load due to error 0xC001001C \"The object \"%1\" references ID \"%2\", but no object in the package has this ID.\". This occurs when CPackage::LoadFromXML fails.";

        SyntheticValidateRuntime.LoadFromXmlHook = (_, events) =>
        {
            if (events is not null)
            {
                var iface = events.GetType().GetInterfaces().FirstOrDefault(i => i.Name == "IDTSEvents") ?? events.GetType();
                // Fire real interpolated OnError followed by a duplicate raw %1/%2 wrapper error.
                iface.GetMethod("OnError")?.Invoke(events, new object?[] { "Package", unchecked((int)0xC001001C), "Src Orders", interpolatedMsg, "", 0, "" });
                iface.GetMethod("OnError")?.Invoke(events, new object?[] { "Package", unchecked((int)0xC001001C), "Package", rawTemplateMsg, "", 0, "" });
            }
            throw new SyntheticDtsRuntimeException(rawTemplateMsg, unchecked((int)0xC001001C));
        };

        var syntheticDts = SyntheticValidateDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockValidateDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ValInterpAdapters");
        using var store = new StageStore();
        var handler = new ValidateHandler(store, loader, emitter);

        using var ctx = new RequestContext(41, ValidateHandler.MethodName, 60_000);
        var res = (Dictionary<string, object?>)handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["kind"] = "package",
            ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(CleanPackageXml)),
            ["targetBand"] = "16.0"
        }, ctx).GetAwaiter().GetResult();

        var summary = (string?)res["message"] ?? string.Empty;
        var diags = ((List<object?>)res["diagnostics"]!).OfType<Dictionary<string, object?>>().ToList();

        check((bool?)res["ok"] == false && (string?)res["status"] == "failed", "Interpolated LoadFromXml failure returns status='failed'");
        check(summary.Contains("Src Orders") && summary.Contains("{99999999-9999-4999-8999-999999999999}"),
            $"Interpolated LoadFromXml summary surfaces real object name and GUID (got '{summary}')");
        check(!summary.Contains("%1") && !summary.Contains("%2"),
            $"Interpolated LoadFromXml summary contains zero %1/%2 placeholders (got '{summary}')");
        check(diags.Count == 1 && (long?)res["errorCount"] == 1,
            $"Duplicate raw %1/%2 wrapper OnError is suppressed leaving 1 interpolated diagnostic (got count={diags.Count}, errorCount={res["errorCount"]})");
        check(diags.All(d =>
        {
            var m = (string?)d["message"] ?? string.Empty;
            return !m.Contains("%1") && !m.Contains("%2");
        }), "All returned diagnostics contain zero %1/%2 placeholders");
        check(((string?)diags[0]["message"] ?? string.Empty).Contains("Src Orders"),
            "Returned diagnostic carries the interpolated OnError message");
    }

    private static void CheckProjectLoadPackageInterpolatedOnErrorEliminatesRawPlaceholders(Action<bool, string> check)
    {
        SyntheticValidateRuntime.Reset();
        const string interpolatedMsg = "The object \"Dst FactSales\" references ID \"{88888888-8888-4888-8888-888888888888}\", but no object in the package has this ID.";
        const string rawTemplateMsg = "The package failed to load due to error 0xC001001C \"The object \"%1\" references ID \"%2\", but no object in the package has this ID.\".";

        SyntheticValidateRuntime.LoadPackageHook = events =>
        {
            if (events is not null)
            {
                var iface = events.GetType().GetInterfaces().FirstOrDefault(i => i.Name == "IDTSEvents") ?? events.GetType();
                iface.GetMethod("OnError")?.Invoke(events, new object?[] { "Main", unchecked((int)0xC001001C), "Dst FactSales", interpolatedMsg, "", 0, "" });
            }
            throw new SyntheticDtsRuntimeException(rawTemplateMsg, unchecked((int)0xC001001C));
        };

        var syntheticDts = SyntheticValidateDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockValidateDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ValProjInterpAdapters");
        using var store = new StageStore();
        var handler = new ValidateHandler(store, loader, emitter);

        var ispacBytes = BuildTestIspac("ServerStorage", "Main.dtsx", CleanPackageXml);
        var stageId = StageBytes(store, ispacBytes, "project");

        using var ctx = new RequestContext(42, ValidateHandler.MethodName, 60_000);
        var res = (Dictionary<string, object?>)handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["kind"] = "project",
            ["stageId"] = stageId,
            ["packageEntryName"] = "Main.dtsx",
            ["targetBand"] = "16.0"
        }, ctx).GetAwaiter().GetResult();

        var summary = (string?)res["message"] ?? string.Empty;
        var diags = ((List<object?>)res["diagnostics"]!).OfType<Dictionary<string, object?>>().ToList();

        check(SyntheticValidateRuntime.LoadPackageCalledWithEvents, "Project validation called PackageItem.LoadPackage(IDTSEvents)");
        check((bool?)res["ok"] == false && (string?)res["status"] == "failed", "Project LoadPackage failure returns status='failed'");
        check(summary.Contains("Dst FactSales") && !summary.Contains("%1") && !summary.Contains("%2"),
            $"Project LoadPackage summary surfaces interpolated message with zero %1/%2 (got '{summary}')");
        check(diags.Count == 1 && (((string?)diags[0]["message"]) ?? string.Empty).Contains("Dst FactSales"),
            "Project LoadPackage captured interpolated OnError diagnostic");
    }

    private static void CheckRawLoadExceptionWithoutOnErrorReturnsCleanHResultFallback(Action<bool, string> check)
    {
        SyntheticValidateRuntime.Reset();
        const string rawTemplateMsg = "The package failed to load due to error 0xC001001C \"The object \"%1\" references ID \"%2\", but no object in the package has this ID.\".";

        SyntheticValidateRuntime.LoadFromXmlHook = (_, _) =>
        {
            throw new SyntheticDtsRuntimeException(rawTemplateMsg, unchecked((int)0xC001001C));
        };

        var syntheticDts = SyntheticValidateDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockValidateDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ValFallbackAdapters");
        using var store = new StageStore();
        var handler = new ValidateHandler(store, loader, emitter);

        using var ctx = new RequestContext(43, ValidateHandler.MethodName, 60_000);
        var res = (Dictionary<string, object?>)handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["kind"] = "package",
            ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(CleanPackageXml)),
            ["targetBand"] = "16.0"
        }, ctx).GetAwaiter().GetResult();

        var summary = (string?)res["message"] ?? string.Empty;
        check((bool?)res["ok"] == false && (string?)res["status"] == "failed", "Zero-OnError raw load exception returns status='failed'");
        check(summary.Contains("0xC001001C"), $"Fallback load summary preserves HRESULT 0xC001001C (got '{summary}')");
        check(!summary.Contains("%1") && !summary.Contains("%2"),
            $"Fallback load summary contains zero %1/%2 placeholders (got '{summary}')");
        check(((List<object?>)res["diagnostics"]!).Count == 0, "Zero-OnError fallback does not fabricate duplicate diagnostic rows");
    }

    private static void CheckNormalLoadExceptionPassesThroughWithSecretScrubbing(Action<bool, string> check)
    {
        SyntheticValidateRuntime.Reset();
        const string secret = "TopSecretPkgPass#2026";

        SyntheticValidateRuntime.LoadFromXmlHook = (_, _) =>
        {
            throw new InvalidOperationException($"Unable to initialize XML reader for secret {secret} on package root.");
        };

        var syntheticDts = SyntheticValidateDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockValidateDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ValNormalExAdapters");
        using var store = new StageStore();
        var handler = new ValidateHandler(store, loader, emitter);

        using var ctx = new RequestContext(44, ValidateHandler.MethodName, 60_000);
        var res = (Dictionary<string, object?>)handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["kind"] = "package",
            ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(CleanPackageXml)),
            ["packagePassword"] = secret,
            ["targetBand"] = "16.0"
        }, ctx).GetAwaiter().GetResult();

        var summary = (string?)res["message"] ?? string.Empty;
        check((bool?)res["ok"] == false && (string?)res["status"] == "failed", "Normal load exception returns status='failed'");
        check(summary.Contains("Unable to initialize XML reader"), $"Normal load exception passes through cleanly (got '{summary}')");
        check(summary.IndexOf(secret, StringComparison.Ordinal) < 0, "Normal load exception scrubs sensitive password secrets");
    }

    private static void CheckExecutionHandlerLoadErrorEliminatesRawPlaceholders(Action<bool, string> check)
    {
        SyntheticValidateRuntime.Reset();
        const string interpolatedMsg = "The object \"Load FactOrders\" references ID \"{77777777-7777-4777-8777-777777777777}\", but no object in the package has this ID.";
        const string rawTemplateMsg = "The package failed to load due to error 0xC001001C \"The object \"%1\" references ID \"%2\", but no object in the package has this ID.\".";

        SyntheticValidateRuntime.LoadFromXmlHook = (_, events) =>
        {
            if (events is not null)
            {
                var iface = events.GetType().GetInterfaces().FirstOrDefault(i => i.Name == "IDTSEvents") ?? events.GetType();
                iface.GetMethod("OnError")?.Invoke(events, new object?[] { "Package", unchecked((int)0xC001001C), "Load FactOrders", interpolatedMsg, "", 0, "" });
            }
            throw new SyntheticDtsRuntimeException(rawTemplateMsg, unchecked((int)0xC001001C));
        };

        var syntheticDts = SyntheticValidateDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockValidateDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ExecLoadErrAdapters");
        using var store = new StageStore();
        var registry = new ExecutionRegistry();
        var handler = new ExecutionRunHandler(store, loader, emitter, registry);

        using var ctx = new RequestContext(45, ExecutionRunHandler.MethodName, 60_000);
        var res = (Dictionary<string, object?>)handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["kind"] = "package",
            ["scope"] = "package",
            ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(CleanPackageXml)),
            ["targetBand"] = "16.0"
        }, ctx).GetAwaiter().GetResult();

        var summary = (string?)res["message"] ?? string.Empty;
        check((bool?)res["ok"] == false && (string?)res["status"] == "failed", "ExecutionRunHandler load failure returns status='failed'");
        check(summary.Contains("Load FactOrders") && !summary.Contains("%1") && !summary.Contains("%2"),
            $"ExecutionRunHandler elevates interpolated OnError and eliminates %1/%2 (got '{summary}')");

        // Zero-OnError raw template in ExecutionRunHandler -> clean HRESULT fallback.
        SyntheticValidateRuntime.Reset();
        SyntheticValidateRuntime.LoadFromXmlHook = (_, _) =>
        {
            throw new SyntheticDtsRuntimeException(rawTemplateMsg, unchecked((int)0xC001001C));
        };

        using var ctx2 = new RequestContext(46, ExecutionRunHandler.MethodName, 60_000);
        var res2 = (Dictionary<string, object?>)handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["kind"] = "package",
            ["scope"] = "package",
            ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(CleanPackageXml)),
            ["targetBand"] = "16.0"
        }, ctx2).GetAwaiter().GetResult();

        var summary2 = (string?)res2["message"] ?? string.Empty;
        check(summary2.Contains("0xC001001C") && !summary2.Contains("%1") && !summary2.Contains("%2"),
            $"ExecutionRunHandler zero-OnError fallback preserves HRESULT with zero %1/%2 (got '{summary2}')");
    }

    private static void CheckIssue7AndIssue10Regressions(Action<bool, string> check)
    {
        // 1. Issue #7A: DontSaveSensitive (ProtectionLevel="0") with bare DTS:Sensitive="1" and zero encrypted XML must NOT require a password.
        const string dontSaveSensitiveWithFlagXml = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""BrandNewPkg"" DTS:ProtectionLevel=""0"">
  <DTS:PackageParameters>
    <DTS:PackageParameter DTS:DataType=""8"" DTS:ObjectName=""EmptySecret"" DTS:Sensitive=""True"">
      <DTS:Property DTS:DataType=""8"" DTS:Name=""ParameterValue"" DTS:Sensitive=""1""></DTS:Property>
    </DTS:PackageParameter>
  </DTS:PackageParameters>
</DTS:Executable>";
        MetadataRefreshHandler.ValidatePackageEncryptionFailClosed(
            dontSaveSensitiveWithFlagXml,
            packagePassword: null,
            allowLocalUserKey: false,
            operationLabel: "opening the native WinForms editor");
        check(true, "DontSaveSensitive (0) package with bare DTS:Sensitive='1' passes without password");

        // 2. Issue #7D: Operation-specific error label (never says 'refreshing metadata' for WinForms/Execution).
        const string lockedPwdXml = @"<?xml version=""1.0""?><DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ProtectionLevel=""2"" />";
        try
        {
            MetadataRefreshHandler.ValidatePackageEncryptionFailClosed(
                lockedPwdXml,
                packagePassword: null,
                allowLocalUserKey: false,
                operationLabel: "opening the native WinForms editor");
            check(false, "Locked password package must throw INVALID_PASSWORD");
        }
        catch (RequestException ex)
        {
            check(ex.Code == "INVALID_PASSWORD"
                && ex.Message.Contains("opening the native WinForms editor")
                && !ex.Message.Contains("refreshing metadata"),
                $"Operation-specific password error avoids 'refreshing metadata' (got '{ex.Message}')");
        }

        // 3. Issue #7C: Local allowUserKey=true permits DPAPI UserKey in ValidateHandler, while RemoteHostPolicyActive STILL refuses it!
        const string userKeyPkgXml = @"<?xml version=""1.0""?><DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ProtectionLevel=""1"" DTS:ObjectName=""UkPkg"" />";
        SyntheticValidateRuntime.Reset();
        var syntheticDts = SyntheticValidateDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockValidateDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ValUserKeyLocalAdapters");
        using (var store = new StageStore())
        {
            var localHandler = new ValidateHandler(store, loader, emitter);
            using var ctxLocal = new RequestContext(47, ValidateHandler.MethodName, 60_000);
            var localRes = (Dictionary<string, object?>)localHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["kind"] = "package",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeyPkgXml)),
                ["targetBand"] = "16.0",
                ["allowUserKey"] = true
            }, ctxLocal).GetAwaiter().GetResult();
            check((bool?)localRes["ok"] == true, "ValidateHandler allows UserKey on local Windows when allowUserKey=true");

            var remotePolicy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: Array.Empty<string>(),
                allowExecuteProcess: false);
            var remoteHandler = new ValidateHandler(store, loader, emitter, remotePolicy);
            using var ctxRemote = new RequestContext(48, ValidateHandler.MethodName, 60_000);
            string? remoteErr = null;
            try
            {
                remoteHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["kind"] = "package",
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeyPkgXml)),
                    ["targetBand"] = "16.0",
                    ["allowUserKey"] = true
                }, ctxRemote).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { remoteErr = ex.Code; }
            check(remoteErr == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"ValidateHandler under RemoteHostPolicyActive refuses allowUserKey=true fail-closed ({remoteErr})");
        }

        // 4. Issue #7C: DtsLoadErrorFormatter.TryFormatDpapiFailure produces actionable DPAPI error and scrubs secrets.
        var dpapiEx = new InvalidOperationException("Failed to decrypt protected XML node \"DTS:Password\" with error 0x8009000B \"Key not valid for use in specified state.\". Secret=S3cr3tVal");
        var dpapiMsg = DtsLoadErrorFormatter.FormatLoadFailureSummary(dpapiEx, Array.Empty<string>(), new[] { "S3cr3tVal" });
        check(dpapiMsg.Contains("UserKey (DPAPI)") && dpapiMsg.Contains("0x8009000B") && !dpapiMsg.Contains("S3cr3tVal"),
            $"DtsLoadErrorFormatter formats DPAPI failure clearly and scrubs secrets (got '{dpapiMsg}')");

        // 5. Issue #10: Live Windows ManagedDTS Project.OpenProject check (when real ManagedDTS is installed on this Windows machine)
        //    proving normalized XSD Boolean ('true'/'false') and ISO-8601 DateTime in @Project.manifest open cleanly without FormatException!
        var realLocator = new WindowsManagedDtsLocator();
        var installedBands = realLocator.ProbeBands().Where(b => b.Installed).ToList();
        if (installedBands.Count > 0)
        {
            var band = installedBands[installedBands.Count - 1].Band;
            var realLoader = new RuntimeAssemblyLoader(realLocator);
            var realManagedDts = realLoader.LoadBand(band);
            var projType = realManagedDts.GetType("Microsoft.SqlServer.Dts.Runtime.Project", throwOnError: false);
            var openMethod = projType?.GetMethods(BindingFlags.Public | BindingFlags.Static)
                .FirstOrDefault(m => m.Name == "OpenProject" && m.GetParameters().Length >= 2 && typeof(Stream).IsAssignableFrom(m.GetParameters()[0].ParameterType) && m.GetParameters()[1].ParameterType.IsEnum);
            if (openMethod is not null)
            {
                const string manifestWithNormalizedBoolAndDate = @"<SSIS:Project xmlns:SSIS=""www.microsoft.com/SqlServer/SSIS"" SSIS:ProtectionLevel=""ServerStorage"">
  <SSIS:Properties>
    <SSIS:Property SSIS:Name=""ID"">{11111111-1111-1111-1111-111111111111}</SSIS:Property>
    <SSIS:Property SSIS:Name=""Name"">BoolTestProj</SSIS:Property>
    <SSIS:Property SSIS:Name=""VersionMajor"">1</SSIS:Property>
    <SSIS:Property SSIS:Name=""VersionMinor"">0</SSIS:Property>
    <SSIS:Property SSIS:Name=""VersionBuild"">0</SSIS:Property>
    <SSIS:Property SSIS:Name=""VersionComments""></SSIS:Property>
    <SSIS:Property SSIS:Name=""CreationDate"">2026-01-01T00:00:00Z</SSIS:Property>
    <SSIS:Property SSIS:Name=""CreatorName"">Varia</SSIS:Property>
    <SSIS:Property SSIS:Name=""CreatorComputerName"">VARIA</SSIS:Property>
    <SSIS:Property SSIS:Name=""Description""></SSIS:Property>
    <SSIS:Property SSIS:Name=""TargetServerVersion"">150</SSIS:Property>
    <SSIS:Property SSIS:Name=""FormatVersion"">1</SSIS:Property>
  </SSIS:Properties>
  <SSIS:Packages>
    <SSIS:Package SSIS:Name=""Main.dtsx"" SSIS:EntryPoint=""1"" />
  </SSIS:Packages>
  <SSIS:ConnectionManagers />
  <SSIS:DeploymentInfo>
    <SSIS:ProjectConnectionParameters />
    <SSIS:PackageInfo>
      <SSIS:PackageMetaData SSIS:Name=""Main.dtsx"">
        <SSIS:Properties>
          <SSIS:Property SSIS:Name=""ID"">{22222222-2222-2222-2222-222222222222}</SSIS:Property>
          <SSIS:Property SSIS:Name=""Name"">Main</SSIS:Property>
          <SSIS:Property SSIS:Name=""VersionMajor"">1</SSIS:Property>
          <SSIS:Property SSIS:Name=""VersionMinor"">0</SSIS:Property>
          <SSIS:Property SSIS:Name=""VersionBuild"">0</SSIS:Property>
          <SSIS:Property SSIS:Name=""VersionComments""></SSIS:Property>
          <SSIS:Property SSIS:Name=""VersionGUID"">{22222222-2222-2222-2222-222222222222}</SSIS:Property>
          <SSIS:Property SSIS:Name=""PackageFormatVersion"">8</SSIS:Property>
          <SSIS:Property SSIS:Name=""Description""></SSIS:Property>
          <SSIS:Property SSIS:Name=""ProtectionLevel"">5</SSIS:Property>
        </SSIS:Properties>
        <SSIS:Parameters>
          <SSIS:Parameter SSIS:Name=""RunFullLoad"">
            <SSIS:Properties>
              <SSIS:Property SSIS:Name=""ID"">{33333333-3333-3333-3333-333333333333}</SSIS:Property>
              <SSIS:Property SSIS:Name=""CreationName""></SSIS:Property>
              <SSIS:Property SSIS:Name=""Description""></SSIS:Property>
              <SSIS:Property SSIS:Name=""IncludeInDebugDump"">0</SSIS:Property>
              <SSIS:Property SSIS:Name=""Required"">0</SSIS:Property>
              <SSIS:Property SSIS:Name=""Sensitive"">0</SSIS:Property>
              <SSIS:Property SSIS:Name=""Value"">true</SSIS:Property>
              <SSIS:Property SSIS:Name=""DataType"">3</SSIS:Property>
            </SSIS:Properties>
          </SSIS:Parameter>
          <SSIS:Parameter SSIS:Name=""CutoffDate"">
            <SSIS:Properties>
              <SSIS:Property SSIS:Name=""ID"">{44444444-4444-4444-4444-444444444444}</SSIS:Property>
              <SSIS:Property SSIS:Name=""CreationName""></SSIS:Property>
              <SSIS:Property SSIS:Name=""Description""></SSIS:Property>
              <SSIS:Property SSIS:Name=""IncludeInDebugDump"">0</SSIS:Property>
              <SSIS:Property SSIS:Name=""Required"">0</SSIS:Property>
              <SSIS:Property SSIS:Name=""Sensitive"">0</SSIS:Property>
              <SSIS:Property SSIS:Name=""Value"">2026-01-15T00:00:00</SSIS:Property>
              <SSIS:Property SSIS:Name=""DataType"">16</SSIS:Property>
            </SSIS:Properties>
          </SSIS:Parameter>
        </SSIS:Parameters>
      </SSIS:PackageMetaData>
    </SSIS:PackageInfo>
  </SSIS:DeploymentInfo>
</SSIS:Project>";
                const string projectParamsWithNormalizedBoolAndDate = @"<?xml version=""1.0"" encoding=""utf-8""?>
<SSIS:Parameters xmlns:SSIS=""www.microsoft.com/SqlServer/SSIS"">
  <SSIS:Parameter SSIS:Name=""ProjectRunFull"">
    <SSIS:Properties>
      <SSIS:Property SSIS:Name=""ID"">{55555555-5555-5555-5555-555555555555}</SSIS:Property>
      <SSIS:Property SSIS:Name=""CreationName""></SSIS:Property>
      <SSIS:Property SSIS:Name=""Description""></SSIS:Property>
      <SSIS:Property SSIS:Name=""IncludeInDebugDump"">0</SSIS:Property>
      <SSIS:Property SSIS:Name=""Required"">0</SSIS:Property>
      <SSIS:Property SSIS:Name=""Sensitive"">0</SSIS:Property>
      <SSIS:Property SSIS:Name=""Value"">true</SSIS:Property>
      <SSIS:Property SSIS:Name=""DataType"">3</SSIS:Property>
    </SSIS:Properties>
  </SSIS:Parameter>
  <SSIS:Parameter SSIS:Name=""ProjectCutoffUtc"">
    <SSIS:Properties>
      <SSIS:Property SSIS:Name=""ID"">{66666666-6666-6666-6666-666666666666}</SSIS:Property>
      <SSIS:Property SSIS:Name=""CreationName""></SSIS:Property>
      <SSIS:Property SSIS:Name=""Description""></SSIS:Property>
      <SSIS:Property SSIS:Name=""IncludeInDebugDump"">0</SSIS:Property>
      <SSIS:Property SSIS:Name=""Required"">0</SSIS:Property>
      <SSIS:Property SSIS:Name=""Sensitive"">0</SSIS:Property>
      <SSIS:Property SSIS:Name=""Value"">2026-01-15T14:30:45.123Z</SSIS:Property>
      <SSIS:Property SSIS:Name=""DataType"">16</SSIS:Property>
    </SSIS:Properties>
  </SSIS:Parameter>
</SSIS:Parameters>";
                var ispacBytes = BuildRawIspac(manifestWithNormalizedBoolAndDate, "Main.dtsx", CleanPackageXml, projectParamsWithNormalizedBoolAndDate);
                using var ms = new MemoryStream(ispacBytes, writable: false);
                var ps = openMethod.GetParameters();
                var invokeArgs = new object?[ps.Length];
                invokeArgs[0] = ms;
                invokeArgs[1] = Enum.Parse(ps[1].ParameterType, "Read", ignoreCase: true);
                var opened = openMethod.Invoke(null, invokeArgs);
                try
                {
                    check(opened is not null, $"Live Windows ManagedDTS ({band}) Project.OpenProject opened normalized Boolean+DateTime .ispac");
                    // Also eagerly read project.Parameters (which triggers lazy Project.params parsing in ManagedDTS)!
                    var parametersObj = opened?.GetType().GetProperty("Parameters")?.GetValue(opened) as System.Collections.IEnumerable;
                    var loadedNames = new List<string>();
                    if (parametersObj is not null)
                    {
                        foreach (var p in parametersObj)
                        {
                            var name = p?.GetType().GetProperty("Name")?.GetValue(p)?.ToString();
                            var val = p?.GetType().GetProperty("Value")?.GetValue(p);
                            if (name is not null)
                            {
                                loadedNames.Add($"{name}={val}");
                            }
                        }
                    }
                    check(loadedNames.Any(s => s.StartsWith("ProjectRunFull=True", StringComparison.OrdinalIgnoreCase))
                        && loadedNames.Any(s => s.StartsWith("ProjectCutoffUtc=", StringComparison.OrdinalIgnoreCase)),
                        $"Live Windows ManagedDTS ({band}) project.Parameters loaded normalized Project.params Boolean+DateTime ({string.Join(", ", loadedNames)})");
                }
                finally
                {
                    if (opened is IDisposable d) d.Dispose();
                }
            }
        }
    }

    private static byte[] BuildRawIspac(string manifestXml, string packageEntryName, string packageXml, string? projectParamsXml = null)
    {
        using var ms = new MemoryStream();
        using (var archive = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
        {
            const string contentTypes = "<?xml version=\"1.0\" encoding=\"utf-8\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"dtsx\" ContentType=\"text/xml\" /><Default Extension=\"conmgr\" ContentType=\"text/xml\" /><Default Extension=\"params\" ContentType=\"text/xml\" /><Default Extension=\"manifest\" ContentType=\"text/xml\" /></Types>";
            var entries = new List<(string Name, string Content)>
            {
                ("[Content_Types].xml", contentTypes),
                ("@Project.manifest", manifestXml),
                (packageEntryName, packageXml)
            };
            if (projectParamsXml is not null)
            {
                entries.Add(("Project.params", projectParamsXml));
            }
            foreach (var (name, content) in entries)
            {
                var entry = archive.CreateEntry(name);
                using var w = new StreamWriter(entry.Open(), new UTF8Encoding(false));
                w.Write(content);
            }
        }
        return ms.ToArray();
    }

    private static void CheckArchiveCumulativeUncompressedCap(Action<bool, string> check)
    {
        using var ms = new MemoryStream();
        using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
        {
            WriteZipEntry(zip, "@Project.manifest",
                @"<SSIS:Project xmlns:SSIS=""www.microsoft.com/SqlServer/SSIS"" SSIS:ProtectionLevel=""ServerStorage""><SSIS:Properties><SSIS:Property SSIS:Name=""Name"">TestProj</SSIS:Property></SSIS:Properties></SSIS:Project>");
            WriteZipEntry(zip, "Main.dtsx", CleanPackageXml);
            WriteZipEntry(zip, "Extra.conmgr", @"<DTS:ConnectionManager xmlns:DTS=""www.microsoft.com/SqlServer/Dts"" DTS:ObjectName=""C1"" DTS:Description=""" + new string('X', 2048) + @""" />");
        }
        var archiveBytes = ms.ToArray();

        var hitLimit = false;
        try
        {
            ValidateHandler.ValidateProjectArchiveEncryptionFailClosed(archiveBytes, archiveBytes.Length, "Main.dtsx", null, cumulativeByteLimit: 1024);
        }
        catch (RequestException ex) when (ex.Code == "TOO_LARGE")
        {
            hitLimit = true;
        }
        check(hitLimit, "ValidateProjectArchiveEncryptionFailClosed enforces cumulative uncompressed byte cap with TOO_LARGE");
    }

    private static string StageBytes(StageStore store, byte[] bytes, string kind)
    {
        var stageId = store.Begin(kind, bytes.Length, 1, "16.0");
        store.AddChunk(stageId, 0, (byte[])bytes.Clone());
        string sha;
        using (var sha256 = SHA256.Create())
        {
            sha = BitConverter.ToString(sha256.ComputeHash(bytes)).Replace("-", string.Empty).ToLowerInvariant();
        }
        store.Commit(stageId, sha);
        return stageId;
    }

    private static byte[] BuildTestIspac(string manifestProtectionLevel, string packageEntryName, string packageXml)
    {
        using var ms = new MemoryStream();
        using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
        {
            WriteZipEntry(zip, "@Project.manifest",
                $@"<SSIS:Project xmlns:SSIS=""www.microsoft.com/SqlServer/SSIS"" SSIS:ProtectionLevel=""{manifestProtectionLevel}""><SSIS:Properties><SSIS:Property SSIS:Name=""Name"">TestProj</SSIS:Property></SSIS:Properties></SSIS:Project>");
            WriteZipEntry(zip, packageEntryName, packageXml);
        }
        return ms.ToArray();
    }

    private static void WriteZipEntry(ZipArchive zip, string name, string content)
    {
        var entry = zip.CreateEntry(name, CompressionLevel.Fastest);
        using var stream = entry.Open();
        var bytes = Encoding.UTF8.GetBytes(content);
        stream.Write(bytes, 0, bytes.Length);
    }

    private static bool ThrowsCode(Action action, string expectedCode)
    {
        try
        {
            action();
            return false;
        }
        catch (RequestException ex)
        {
            return ex.Code == expectedCode;
        }
    }

    private sealed class MockValidateDtsLocator : IManagedDtsLocator
    {
        private readonly Assembly? assembly;
        public MockValidateDtsLocator(Assembly? assembly) => this.assembly = assembly;

        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => Array.Empty<ManagedDtsBandInfo>();

        public Assembly LoadBand(string targetBand)
        {
            if (assembly is null)
                throw new FileNotFoundException($"Synthetic band {targetBand} not installed.");
            return assembly;
        }
    }

    private static class SyntheticValidateDtsBuilder
    {
        private static Assembly? cached;

        public static Assembly BuildAssembly()
        {
            if (cached is not null) return cached;

            var asmName = new AssemblyName("SyntheticValidateManagedDts");
            var asmBuilder = AssemblyBuilder.DefineDynamicAssembly(asmName, AssemblyBuilderAccess.Run);
            var modBuilder = asmBuilder.DefineDynamicModule("SyntheticValidateManagedDts.dll");

            // Emit Microsoft.SqlServer.Dts.Runtime.IDTSEvents interface
            var eventsIface = modBuilder.DefineType(
                "Microsoft.SqlServer.Dts.Runtime.IDTSEvents",
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
            eventsIface.DefineMethod("OnQueryCancel", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(bool), Type.EmptyTypes);
            eventsIface.DefineMethod("OnError", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(bool),
                new[] { typeof(object), typeof(int), typeof(string), typeof(string), typeof(string), typeof(int), typeof(string) });
            eventsIface.DefineMethod("OnWarning", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void),
                new[] { typeof(object), typeof(int), typeof(string), typeof(string), typeof(string), typeof(int), typeof(string) });
            eventsIface.DefineMethod("OnInformation", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void),
                new[] { typeof(object), typeof(int), typeof(string), typeof(string), typeof(string), typeof(int), typeof(string), typeof(bool).MakeByRefType() });
            var eventsType = eventsIface.CreateType()!;

            // Emit Microsoft.SqlServer.Dts.Runtime.Application with LoadFromXml(string, IDTSEvents)
            var appType = modBuilder.DefineType("Microsoft.SqlServer.Dts.Runtime.Application", TypeAttributes.Public | TypeAttributes.Class);
            var loadMethod = appType.DefineMethod("LoadFromXml", MethodAttributes.Public, typeof(object), new[] { typeof(string), eventsType });
            var loadIl = loadMethod.GetILGenerator();
            loadIl.Emit(OpCodes.Ldarg_1);
            loadIl.Emit(OpCodes.Ldarg_2);
            loadIl.Emit(OpCodes.Call, typeof(SyntheticValidateRuntime).GetMethod(nameof(SyntheticValidateRuntime.LoadFromXml))!);
            loadIl.Emit(OpCodes.Ret);
            appType.CreateType();

            // Emit Microsoft.SqlServer.Dts.Runtime.Project with static OpenProject(Stream, SyntheticValidateAccessMode, string, IDTSEvents)
            var projType = modBuilder.DefineType("Microsoft.SqlServer.Dts.Runtime.Project", TypeAttributes.Public | TypeAttributes.Class);
            var openMethod = projType.DefineMethod(
                "OpenProject",
                MethodAttributes.Public | MethodAttributes.Static,
                typeof(object),
                new[] { typeof(Stream), typeof(SyntheticValidateAccessMode), typeof(string), eventsType });
            var openIl = openMethod.GetILGenerator();
            openIl.Emit(OpCodes.Ldarg_0);
            openIl.Emit(OpCodes.Ldarg_1);
            openIl.Emit(OpCodes.Ldarg_2);
            openIl.Emit(OpCodes.Ldarg_3);
            openIl.Emit(OpCodes.Call, typeof(SyntheticValidateRuntime).GetMethod(nameof(SyntheticValidateRuntime.OpenProject))!);
            openIl.Emit(OpCodes.Ret);
            projType.CreateType();

            cached = asmBuilder;
            return cached;
        }
    }
}

public enum SyntheticValidateAccessMode
{
    Read = 0,
    ReadWrite = 1
}

public sealed class SyntheticDtsRuntimeException : Exception
{
    public SyntheticDtsRuntimeException(string message, long errorCode) : base(message)
    {
        ErrorCode = errorCode;
    }

    public long ErrorCode { get; }
}

public static class SyntheticValidateRuntime
{
    public static bool OpenProjectCalled;
    public static int OpenProjectAccessMode = -1;
    public static bool LoadPackageCalledWithEvents;
    public static bool ValidateCalled;
    public static bool ExecuteCalled;
    public static bool SimulateErrorOnValidate;
    public static bool SimulateCancelDuringValidate;
    public static bool ObservedQueryCancelTrue;
    public static Action? OnValidateHook;
    public static Func<string, object?, object>? LoadFromXmlHook;
    public static Func<object?, object>? LoadPackageHook;

    public static void Reset()
    {
        OpenProjectCalled = false;
        OpenProjectAccessMode = -1;
        LoadPackageCalledWithEvents = false;
        ValidateCalled = false;
        ExecuteCalled = false;
        SimulateErrorOnValidate = false;
        SimulateCancelDuringValidate = false;
        ObservedQueryCancelTrue = false;
        OnValidateHook = null;
        LoadFromXmlHook = null;
        LoadPackageHook = null;
    }

    public static object LoadFromXml(string xml, object? events) =>
        LoadFromXmlHook is not null ? LoadFromXmlHook(xml, events) : new SyntheticValidatePackage();

    public static object OpenProject(Stream stream, SyntheticValidateAccessMode accessMode, string? password, object? events)
    {
        OpenProjectCalled = true;
        OpenProjectAccessMode = (int)accessMode;
        return new SyntheticValidateProject();
    }
}

public sealed class SyntheticValidateExecutable
{
    public string ID { get; } = "{22222222-2222-2222-2222-222222222201}";
    public string RefId { get; } = @"Package\Check Stage";
    public string Name { get; } = "Check Stage";
    public object[] Executables { get; } = Array.Empty<object>();
}

public sealed class SyntheticValidatePackage : IDisposable
{
    private readonly SyntheticValidateExecutable child = new();
    public string ID { get; } = "{11111111-1111-1111-1111-111111111111}";
    public string RefId { get; } = "Package";
    public string Name { get; } = "ValidateSample";
    public object Connections { get; } = new object();
    public object Variables { get; } = new object();
    public object[] Executables => new object[] { child };

    public int Validate(object? connections, object? variables, object? events, object? logging)
    {
        SyntheticValidateRuntime.ValidateCalled = true;
        SyntheticValidateRuntime.OnValidateHook?.Invoke();

        if (events is not null)
        {
            var t = events.GetType().GetInterfaces().FirstOrDefault(i => i.Name == "IDTSEvents") ?? events.GetType();
            if (SyntheticValidateRuntime.SimulateCancelDuringValidate)
            {
                var q = t.GetMethod("OnQueryCancel")?.Invoke(events, null);
                if (q is bool b && b)
                {
                    SyntheticValidateRuntime.ObservedQueryCancelTrue = true;
                    return 3; // DTSExecResult.Canceled
                }
            }

            t.GetMethod("OnWarning")?.Invoke(events, new object?[] { child, -2147467259, "Check Stage", "Metadata warning on Check Stage.", "", 0, "" });
            if (SyntheticValidateRuntime.SimulateErrorOnValidate)
            {
                t.GetMethod("OnError")?.Invoke(events, new object?[] { child, -1073676288, "Check Stage", "Connection manager cannot acquire connection.", "", 0, "" });
                return 1; // DTSExecResult.Failure
            }
        }

        return 0; // DTSExecResult.Success
    }

    public int Execute(object? connections, object? variables, object? events, object? logging, object? tx)
    {
        SyntheticValidateRuntime.ExecuteCalled = true;
        return 0;
    }

    public void Dispose() { }
}

public sealed class SyntheticValidatePackageItem
{
    public string StreamName { get; } = "Main.dtsx";
    public string Name { get; } = "Main.dtsx";
    public object Package { get; } = new SyntheticValidatePackage();

    public object LoadPackage(object? events)
    {
        SyntheticValidateRuntime.LoadPackageCalledWithEvents = events is not null;
        return SyntheticValidateRuntime.LoadPackageHook is not null
            ? SyntheticValidateRuntime.LoadPackageHook(events)
            : Package;
    }
}

public sealed class SyntheticValidateProject : IDisposable
{
    public object[] PackageItems { get; } = new object[] { new SyntheticValidatePackageItem() };
    public void Dispose() { }
}
