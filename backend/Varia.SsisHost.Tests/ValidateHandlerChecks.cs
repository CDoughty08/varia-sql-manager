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

public static class SyntheticValidateRuntime
{
    public static bool OpenProjectCalled;
    public static int OpenProjectAccessMode = -1;
    public static bool ValidateCalled;
    public static bool ExecuteCalled;
    public static bool SimulateErrorOnValidate;
    public static bool SimulateCancelDuringValidate;
    public static bool ObservedQueryCancelTrue;
    public static Action? OnValidateHook;

    public static void Reset()
    {
        OpenProjectCalled = false;
        OpenProjectAccessMode = -1;
        ValidateCalled = false;
        ExecuteCalled = false;
        SimulateErrorOnValidate = false;
        SimulateCancelDuringValidate = false;
        ObservedQueryCancelTrue = false;
        OnValidateHook = null;
    }

    public static object LoadFromXml(string xml, object? events) => new SyntheticValidatePackage();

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
}

public sealed class SyntheticValidateProject : IDisposable
{
    public object[] PackageItems { get; } = new object[] { new SyntheticValidatePackageItem() };
    public void Dispose() { }
}
