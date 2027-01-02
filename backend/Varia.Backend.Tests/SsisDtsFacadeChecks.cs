using System.IO.Compression;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Plugins;
using Varia.Ssis.Core.Portability;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.Engine;
using Varia.Ssis.Engine.ControlFlow;
using Varia.Ssis.Engine.Plugins;
using Varia.Ssis.Engine.Tasks;

namespace Varia.Backend.Tests;

internal static class SsisDtsFacadeChecks
{
    public const string Argument = "--ssis-dts-facade-checks";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-dts-facade-tests-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);

        try
        {
            CheckFacadeShimIsolation(check);
            CheckRfc8032Ed25519Vectors(check);

            var compileRefs = BuildNet472CompileReferenceAssemblies();
            CheckTierAEventPortability(check, compileRefs);
            var customTaskDll = EmitNet472CustomTaskDll(compileRefs, Path.Combine(tempRoot, "Acme.CustomTask.dll"));
            var tierAScriptDll = EmitNet472TierAScriptDll(compileRefs, Path.Combine(tempRoot, "Acme.TierAScript.dll"));
            var pinvokeDll = EmitBadPInvokeDll(compileRefs, Path.Combine(tempRoot, "Bad.PInvoke.dll"));
            var winFormsDll = EmitBadWinFormsDll(compileRefs, Path.Combine(tempRoot, "Bad.WinForms.dll"));
            var registryDll = EmitBadRegistryDll(compileRefs, Path.Combine(tempRoot, "Bad.Registry.dll"));
            var dynamicReflDll = EmitDynamicReflectionTaskDll(compileRefs, Path.Combine(tempRoot, "Warn.DynamicRefl.dll"));

            // Verify via PEReader that emitted net472 binaries genuinely reference Microsoft.SqlServer.* (NOT Varia.Ssis.Engine.DtsFacade).
            var customAsmRefs = ReadReferencedAssemblyNames(customTaskDll);
            check(
                customAsmRefs.Contains("Microsoft.SqlServer.ManagedDTS")
                && !customAsmRefs.Contains("Varia.Ssis.Engine.DtsFacade"),
                "emitted net472 custom task references Microsoft.SqlServer.ManagedDTS (not Varia.Ssis.Engine.DtsFacade)");

            var tierAAsmRefs = ReadReferencedAssemblyNames(tierAScriptDll);
            check(
                tierAAsmRefs.Contains("Microsoft.SqlServer.ScriptTask")
                && !tierAAsmRefs.Contains("Varia.Ssis.Engine.DtsFacade"),
                "emitted net472 Tier A Script Task references Microsoft.SqlServer.ScriptTask (not Varia.Ssis.Engine.DtsFacade)");

            await CheckCustomTaskFacadeExecutionAndUnloadAsync(check, tempRoot, customTaskDll);
            await CheckTierAScriptFacadeExecutionAndUnloadAsync(check, tempRoot, tierAScriptDll);
            await CheckPerReaderRejectionsAndDynamicWarningAsync(check, tempRoot, compileRefs, customTaskDll, pinvokeDll, winFormsDll, registryDll, dynamicReflDll);
            CheckArchiveHardeningAndSlugValidation(check, tempRoot, customTaskDll);
            CheckLockfilePinningTamperAndEd25519Signatures(check, tempRoot, customTaskDll);
            await CheckWorkspaceTrustGateAndExternalToolProberAsync(check, tempRoot, customTaskDll);
            await CheckPortabilityIntegrationAndBackendRpcAsync(check, tempRoot, customTaskDll, json);
        }
        finally
        {
            TryDeleteDir(tempRoot);
        }
    }

    private static void CheckFacadeShimIsolation(Action<bool, string> check)
    {
        var shimDir = ManagedDtsFacadeHost.LocateFacadeShimDirectory();
        check(Directory.Exists(shimDir), "private dts-facade/ shim directory exists");
        check(ManagedDtsFacadeHost.HasAllRequiredShims(shimDir), "all 6 TypeForwardedTo shim DLLs exist in dts-facade/");

        var rootDir = AppContext.BaseDirectory;
        foreach (var shim in ManagedDtsFacadeHost.RequiredShimFileNames)
        {
            check(!File.Exists(Path.Combine(rootDir, shim)), $"shim {shim} is NOT present in test root output directory");
        }

        // Verify none of the 6 shims appear in Varia.Backend.Tests.deps.json runtime targets.
        var depsPath = Path.Combine(rootDir, "Varia.Backend.Tests.deps.json");
        if (File.Exists(depsPath))
        {
            var depsText = File.ReadAllText(depsPath);
            foreach (var shim in ManagedDtsFacadeHost.RequiredShimFileNames)
            {
                check(!depsText.Contains(shim, StringComparison.OrdinalIgnoreCase), $"shim {shim} does NOT appear in .deps.json");
            }
        }
    }

    private static void CheckRfc8032Ed25519Vectors(Action<bool, string> check)
    {
        // RFC 8032 §7.1 Test Vector 1 (empty message)
        var seed1 = Convert.FromHexString("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
        var expectedPub1 = Convert.FromHexString("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
        var expectedSig1 = Convert.FromHexString(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155"
            + "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b");

        var derivedPub1 = PluginSignatureVerifier.DeriveEd25519PublicKey(seed1);
        var sig1 = PluginSignatureVerifier.SignEd25519(seed1, ReadOnlySpan<byte>.Empty);
        check(derivedPub1.SequenceEqual(expectedPub1), "RFC 8032 Ed25519 Vector 1 public key matches");
        check(sig1.SequenceEqual(expectedSig1), "RFC 8032 Ed25519 Vector 1 signature matches");
        check(PluginSignatureVerifier.VerifyEd25519(expectedPub1, ReadOnlySpan<byte>.Empty, expectedSig1), "RFC 8032 Ed25519 Vector 1 verifies");

        // RFC 8032 §7.1 Test Vector 2 (1-byte message 0x72)
        var seed2 = Convert.FromHexString("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb");
        var expectedPub2 = Convert.FromHexString("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c");
        var msg2 = new byte[] { 0x72 };
        var expectedSig2 = Convert.FromHexString(
            "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da"
            + "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00");

        var sig2 = PluginSignatureVerifier.SignEd25519(seed2, msg2);
        check(sig2.SequenceEqual(expectedSig2), "RFC 8032 Ed25519 Vector 2 signature matches");
        check(PluginSignatureVerifier.VerifyEd25519(expectedPub2, msg2, expectedSig2), "RFC 8032 Ed25519 Vector 2 verifies");

        // Tampered signature byte fails verification.
        var tamperedSig2 = (byte[])expectedSig2.Clone();
        tamperedSig2[0] ^= 0x01;
        check(!PluginSignatureVerifier.VerifyEd25519(expectedPub2, msg2, tamperedSig2), "Ed25519 rejects flipped signature bit");

        // Malleability check: S >= L must be rejected (S = L = 2^252 + 27742317777372353535851937790883648493).
        var sEqualsLSig = (byte[])expectedSig1.Clone();
        var lBytes = Convert.FromHexString("edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010");
        lBytes.CopyTo(sEqualsLSig, 32);
        check(!PluginSignatureVerifier.VerifyEd25519(expectedPub1, ReadOnlySpan<byte>.Empty, sEqualsLSig), "Ed25519 rejects non-canonical S >= L malleability");

        // Non-canonical y >= p (y = p = 2^255 - 19 = ed ff ff ... 7f) must be rejected.
        var nonCanonicalPub = Convert.FromHexString("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f");
        check(!PluginSignatureVerifier.VerifyEd25519(nonCanonicalPub, ReadOnlySpan<byte>.Empty, expectedSig1), "Ed25519 rejects non-canonical y >= p public key");

        // Small-order torsion key forgery: A = (0, 1), R = (0, 1), s = 0 MUST be rejected!
        var neutralPoint = new byte[32];
        neutralPoint[0] = 0x01;
        var forgedTorsionSig = new byte[64];
        forgedTorsionSig[0] = 0x01; // R = (0, 1), S = 0
        check(!PluginSignatureVerifier.VerifyEd25519(neutralPoint, Encoding.UTF8.GetBytes("forged"), forgedTorsionSig),
            "Ed25519 rejects small-order torsion public key (0,1) forgery");
    }

    private static async Task CheckCustomTaskFacadeExecutionAndUnloadAsync(
        Action<bool, string> check,
        string tempRoot,
        string customTaskDll)
    {
        var storeDir = Path.Combine(tempRoot, "store-custom");
        var workspaceDir = Path.Combine(tempRoot, "ws-custom");
        Directory.CreateDirectory(workspaceDir);

        var store = new PluginBundleStore(storeDir);
        var zipPath = Path.Combine(tempRoot, "acme-cli-task-1.2.0.varia-ssis-pkg.zip");
        CreateValidPluginZip(
            zipPath,
            id: "acme-cli-task",
            version: "1.2.0",
            displayName: "Acme CLI Runner Task",
            creationNames: ["Acme.Tasks.EchoCustomTask"],
            dllPath: customTaskDll,
            dllEntryName: "Acme.CustomTask.dll");

        var installed = store.InstallFromArchive(zipPath, workspaceTrusted: true, workspaceRoot: workspaceDir, pinToWorkspace: true);
        check(installed.IsVerifiedForExecution && installed.PinStatus == "pinned", "valid custom task plugin installs and pins cleanly");

        // 1. Direct execution via ManagedDtsFacadeHost + WeakReference ALC unload verification.
        var (directOutcome, weakRef) = await RunDirectCustomTaskAndReturnWeakRefAsync(customTaskDll, installed.EntryAssemblySha256);
        check(directOutcome.Succeeded, $"direct net472 custom Task executed cleanly via ManagedDtsFacadeHost: {directOutcome.ErrorMessage}");
        var unloaded = WaitForAlcUnload(weakRef);
        check(unloaded, "collectible PluginAlc unloaded cleanly (WeakReference collected after GC)");

        // 2. Full SsisEngineExecutor end-to-end execution of a package using the custom task!
        var pkg = new DtsxPackage
        {
            ObjectName = "CustomPluginPkg",
            DtsId = "{11111111-1111-1111-1111-111111111111}",
            RefId = "Package",
            Variables =
            [
                new DtsxVariable { Namespace = "User", ObjectName = "InputLabel", DataType = 8, Value = "HelloFacade" },
                new DtsxVariable { Namespace = "User", ObjectName = "OutputMsg", DataType = 8, Value = "" },
            ],
            Executables =
            [
                new DtsxExecutable
                {
                    DtsId = "{22222222-2222-2222-2222-222222222222}",
                    RefId = "Package\\Run Acme Task",
                    ObjectName = "Run Acme Task",
                    CreationName = "Acme.Tasks.EchoCustomTask",
                    ExecutableType = "Acme.Tasks.EchoCustomTask",
                    RawObjectData = XElement.Parse("<CustomConfig Prefix=\"XMLOK\" />"),
                },
            ],
        };

        var executor = new SsisEngineExecutor();
        var result = await executor.ExecutePackageAsync(pkg, new SsisExecutionOptions
        {
            WorkspaceTrusted = true,
            WorkspaceRoot = workspaceDir,
            PluginStore = store,
            RequireWorkspacePluginPin = true,
        });

        check(result.Succeeded, $"SsisEngineExecutor ran pinned net472 custom Task plugin cleanly: {result.Message}");
        check(
            result.FinalVariables.TryGetValue("User::OutputMsg", out var outVal)
            && string.Equals(outVal as string, "XMLOK:HelloFacade", StringComparison.Ordinal),
            $"custom Task persisted LoadFromXML + mutated User::OutputMsg (got '{outVal}')");
        check(
            result.Events.Any(e => e.Message.Contains("AcmeEchoTask fired info", StringComparison.Ordinal)),
            "custom Task IDTSComponentEvents.FireInformation surfaced in execution telemetry");

        // 3. VariableDispenser.GetVariables clears _pendingLocks even when throwing on read-only variable.
        var dtsVars = new Microsoft.SqlServer.Dts.Runtime.Variables();
        dtsVars.Add(new Microsoft.SqlServer.Dts.Runtime.Variable("RO", "User", "fixed", readOnly: true));
        dtsVars.Add(new Microsoft.SqlServer.Dts.Runtime.Variable("RW", "User", "ok", readOnly: false));
        var dispenser = new Microsoft.SqlServer.Dts.Runtime.VariableDispenser(dtsVars);
        var threwRo = false;
        try
        {
            Microsoft.SqlServer.Dts.Runtime.Variables? locked = null;
            dispenser.LockOneForWrite("User::RO", ref locked);
        }
        catch (Microsoft.SqlServer.Dts.Runtime.DtsRuntimeException)
        {
            threwRo = true;
        }
        Microsoft.SqlServer.Dts.Runtime.Variables? lockedOk = null;
        dispenser.LockOneForWrite("User::RW", ref lockedOk);
        check(threwRo && lockedOk is not null && lockedOk.Contains("User::RW") && !lockedOk.Contains("User::RO"),
            "VariableDispenser.GetVariables clears pending locks in finally on throw");
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static async Task<(SsisTaskExecutionOutcome Outcome, WeakReference AlcWeakRef)> RunDirectCustomTaskAndReturnWeakRefAsync(
        string customTaskDll,
        string expectedSha256)
    {
        var pkg = new DtsxPackage
        {
            ObjectName = "DirectTaskPkg",
            DtsId = "{33333333-3333-3333-3333-333333333333}",
            RefId = "Package",
            Variables =
            [
                new DtsxVariable { Namespace = "User", ObjectName = "InputLabel", DataType = 8, Value = "Direct" },
                new DtsxVariable { Namespace = "User", ObjectName = "OutputMsg", DataType = 8, Value = "" },
            ],
        };
        var exec = new DtsxExecutable
        {
            DtsId = "{44444444-4444-4444-4444-444444444444}",
            RefId = "Package\\DirectTask",
            ObjectName = "DirectTask",
            CreationName = "Acme.Tasks.EchoCustomTask",
            RawObjectData = XElement.Parse("<CustomConfig Prefix=\"DIR\" />"),
        };

        var opts = new SsisExecutionOptions { WorkspaceTrusted = true };
        var telemetry = new Varia.Ssis.Engine.Telemetry.SsisExecutionTelemetryCollector(null, []);
        var conns = new Varia.Ssis.Engine.Connections.SsisEngineConnectionManager([], null);
        await using var state = new SsisExecutionRuntimeState(pkg, opts, telemetry, conns, "{DIRECT-RUN}");

        var ctx = new SsisTaskExecutionContext(
            Executable: exec,
            NodeId: exec.RefId,
            Scope: state.RootScope,
            PropertyOverrides: new Dictionary<string, Varia.Ssis.Core.Expressions.SsisValue>(),
            RuntimeState: state,
            RecursionDepth: 0,
            OnWarningAsync: (_, _) => Task.CompletedTask,
            OnProgressAsync: (_, _) => Task.CompletedTask);

        var res = await ManagedDtsFacadeHost.ExecuteCustomTaskAssemblyAsync(
            customTaskDll,
            ctx,
            workspaceTrusted: true,
            expectedSha256: expectedSha256);

        return (res.Outcome, res.LoadContextWeakRef);
    }

    private static void CheckTierAEventPortability(Action<bool, string> check, Net472CompileRefs refs)
    {
        // Compile the actual initializer without executing it. It registers a process-wide assembly resolver.
        var startup = TierAProjectStager.GenerateAssemblyResolveBootstrapper("ST_Events").Content;
        string Script(string emit) => startup + $$"""
            namespace ST_Events
            {
                public sealed class ScriptMain : Microsoft.SqlServer.Dts.Tasks.ScriptTask.VSTARTScriptObjectModelBase
                {
                    public void Main()
                    {
                        bool fireAgain = false;
                        {{emit}}
                    }
                }
            }
            """;
        IlPortabilityScanResult Scan(string code) => IlPortabilityScanner.ScanBytes(
            CompileToBytes("ST_Events", code, [.. refs.BaseRefs, refs.ManagedDtsRef, refs.ScriptTaskRef]), "ST_Events");
        var source = Script("Dts.Events.FireInformation(1, \"test\", \"started\", \"\", 0, ref fireAgain);");
        var generated = Scan(source);
        check(generated.IsCrossPlatformCompatible && !generated.HasDynamicReflectionWarnings
            && generated.ReferencedDtsTypes.Contains("Microsoft.SqlServer.Dts.Tasks.ScriptTask.EventsObjectWrapper"),
            "UI-740: a native-shaped Script Task with the Tier A resolver can report progress without a reflection warning");
        var userLoad = Scan(source + """
            public static class UserCode
            {
                public static Assembly Load(byte[] bytes) => Assembly.Load(bytes);
            }
            """);
        check(userLoad.IsCrossPlatformCompatible && userLoad.HasDynamicReflectionWarnings
            && userLoad.Findings.Any(f => f.Symbol == "System.Reflection.Assembly::Load"),
            "UI-740: a user call sharing the generated resolver's Assembly.Load(byte[]) token still warns");
        var unsupported = Scan(Script("Dts.Events.FireProgress(\"started\", 1, 1, 0, \"test\", ref fireAgain);"));
        check(!unsupported.IsCrossPlatformCompatible && unsupported.Findings.Any(f => f.Kind == "unsupportedDtsApi"
            && f.Symbol.EndsWith("EventsObjectWrapper::FireProgress", StringComparison.Ordinal)),
            "UI-740: the new event type does not admit unsupported wrapper calls");
    }

    private static async Task CheckTierAScriptFacadeExecutionAndUnloadAsync(
        Action<bool, string> check,
        string tempRoot,
        string tierAScriptDll)
    {
        // 1. Direct ManagedDtsFacadeHost execution + WeakReference ALC unload check.
        var (directOutcome, weakRef) = await RunDirectTierAScriptAndReturnWeakRefAsync(tierAScriptDll);
        check(directOutcome.Succeeded, $"direct net472 pure-IL Tier A Script Task executed cleanly: {directOutcome.ErrorMessage}");
        check(WaitForAlcUnload(weakRef), "Tier A Script Task collectible PluginAlc unloaded cleanly");

        // 2. End-to-end SsisEngineExecutor auto-detection from embedded <BinaryItem> inside <ScriptProject>!
        var scriptProject = new ScriptTaskProject
        {
            ProjectName = "ST_TierAPureIl",
            Language = "CSharp",
            EntryPoint = "ScriptMain",
            ReadOnlyVariables = ["User::SeedNum"],
            ReadWriteVariables = ["User::TierAResult"],
            BinaryItems = [new SsisScriptBinaryItem("Acme.TierAScript.dll", File.ReadAllBytes(tierAScriptDll))],
        };

        var scriptExec = new DtsxExecutable
        {
            DtsId = "{55555555-5555-5555-5555-555555555555}",
            RefId = "Package\\Tier A Script Task",
            ObjectName = "Tier A Script Task",
            CreationName = "Microsoft.ScriptTask",
            ExecutableType = "Microsoft.ScriptTask",
        };
        ScriptTaskProjectCodec.Write(scriptExec, scriptProject);

        var pkg = new DtsxPackage
        {
            ObjectName = "TierAScriptPkg",
            DtsId = "{66666666-6666-6666-6666-666666666666}",
            RefId = "Package",
            Variables =
            [
                new DtsxVariable { Namespace = "User", ObjectName = "SeedNum", DataType = 3, Value = "21" },
                new DtsxVariable { Namespace = "User", ObjectName = "TierAResult", DataType = 3, Value = "0" },
            ],
            Executables = [scriptExec],
        };

        var executor = new SsisEngineExecutor();
        var result = await executor.ExecutePackageAsync(pkg, new SsisExecutionOptions
        {
            WorkspaceTrusted = true,
        });

        check(result.Succeeded, $"SsisEngineExecutor auto-detected and ran embedded net472 Tier A Script Task: {result.Message}");
        check(
            result.FinalVariables.TryGetValue("User::TierAResult", out var val) && Convert.ToInt32(val) == 42,
            $"Tier A Script Task mutated User::TierAResult = 42 via Dts.Variables (got '{val}')");
        check(
            result.Events.Any(e => e is { Level: "information", Source: "ScriptMain", Code: 10, Message: "TierA computed 42" })
            && result.Events.Any(e => e is { Level: "warning", Source: "ScriptMain", Code: 11, Message: "TierA warning" }),
            "Tier A Dts.Events forwards FireInformation (including fireAgain) and FireWarning through the ScriptTask shim");

        // Use the same extensionless BinaryItem key as the in-memory project built for Run Package.
        ExternalizedScriptStore.InjectCompiledScript(pkg, scriptExec.DtsId, [], File.ReadAllBytes(tierAScriptDll), scriptProject.ProjectName);
        pkg.Variables.Single(v => v.ObjectName == "SeedNum").Value = "-21";
        var embedded = ScriptTaskProjectCodec.Read(scriptExec);
        embedded.BinaryItems.Insert(0, new SsisScriptBinaryItem("Helper.dll", [1]));
        embedded.BinaryItems.Add(new SsisScriptBinaryItem("bin/VariaScriptEntry.dll", [1]));
        ScriptTaskProjectCodec.Write(scriptExec, embedded);
        var staged = DtsxSerializer.Parse(DtsxSerializer.Write(pkg));
        var failed = await executor.ExecutePackageAsync(staged, new SsisExecutionOptions { WorkspaceTrusted = true });
        check(!failed.Succeeded && failed.Events.Any(e => e.Message.Contains("TierA computed -42", StringComparison.Ordinal))
            && failed.Events.Any(e => e is { Level: "error", Source: "ScriptMain", Code: 12, Message: "TierA error" })
            && failed.Events.Any(e => e.Message.Contains("Dts.TaskResult = Failure", StringComparison.Ordinal)),
            $"A staged Script Task reports FireError and fails the package on Dts.TaskResult = Failure: {failed.Message}");

        var proxy = ScriptTaskProjectCodec.Read(staged.Executables.Single());
        proxy.BinaryItems.Add(new SsisScriptBinaryItem(proxy.ProjectName + ".Worker.exe", [1]));
        ScriptTaskProjectCodec.Write(staged.Executables.Single(), proxy);
        var unsupported = await executor.ExecutePackageAsync(staged, new SsisExecutionOptions { WorkspaceTrusted = true });
        check(!unsupported.Succeeded && unsupported.Message.Contains("framework-dependent worker", StringComparison.Ordinal)
            && !unsupported.Events.Any(e => e.Message.Contains("TierA computed", StringComparison.Ordinal)),
            "Local .NET refuses a self-contained Windows worker without running the proxy under its VSTA key");

        // Untrusted workspace must fail closed on Tier A Script Task execution.
        var untrustedResult = await executor.ExecutePackageAsync(pkg, new SsisExecutionOptions
        {
            WorkspaceTrusted = false,
        });
        check(!untrustedResult.Succeeded && untrustedResult.Message.Contains("Restricted", StringComparison.OrdinalIgnoreCase),
            "untrusted workspace refuses Tier A Script Task execution fail-closed");
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static async Task<(SsisTaskExecutionOutcome Outcome, WeakReference AlcWeakRef)> RunDirectTierAScriptAndReturnWeakRefAsync(string tierAScriptDll)
    {
        var pkg = new DtsxPackage
        {
            ObjectName = "DirectTierAPkg",
            DtsId = "{77777777-7777-7777-7777-777777777777}",
            RefId = "Package",
            Variables =
            [
                new DtsxVariable { Namespace = "User", ObjectName = "SeedNum", DataType = 3, Value = "10" },
                new DtsxVariable { Namespace = "User", ObjectName = "TierAResult", DataType = 3, Value = "0" },
            ],
        };
        var exec = new DtsxExecutable
        {
            DtsId = "{88888888-8888-8888-8888-888888888888}",
            RefId = "Package\\DirectTierA",
            ObjectName = "DirectTierA",
            CreationName = "Microsoft.ScriptTask",
        };
        var opts = new SsisExecutionOptions { WorkspaceTrusted = true };
        var telemetry = new Varia.Ssis.Engine.Telemetry.SsisExecutionTelemetryCollector(null, []);
        var conns = new Varia.Ssis.Engine.Connections.SsisEngineConnectionManager([], null);
        await using var state = new SsisExecutionRuntimeState(pkg, opts, telemetry, conns, "{DIRECT-TIERA}");
        var ctx = new SsisTaskExecutionContext(
            exec, exec.RefId, state.RootScope,
            new Dictionary<string, Varia.Ssis.Core.Expressions.SsisValue>(),
            state, 0,
            (_, _) => Task.CompletedTask,
            (_, _) => Task.CompletedTask);

        var res = await ManagedDtsFacadeHost.ExecuteTierAScriptAssemblyAsync(
            tierAScriptDll,
            ctx,
            readOnlyVariables: ["User::SeedNum"],
            readWriteVariables: ["User::TierAResult"],
            workspaceTrusted: true);

        return (res.Outcome, res.LoadContextWeakRef);
    }

    private static async Task CheckPerReaderRejectionsAndDynamicWarningAsync(
        Action<bool, string> check,
        string tempRoot,
        Net472CompileRefs compileRefs,
        string customTaskDll,
        string pinvokeDll,
        string winFormsDll,
        string registryDll,
        string dynamicReflDll)
    {
        var pkg = new DtsxPackage { ObjectName = "ScanPkg", DtsId = "{99999999-9999-9999-9999-999999999999}", RefId = "Package" };
        var exec = new DtsxExecutable { DtsId = "{AAAA}", RefId = "Package\\T", ObjectName = "T", CreationName = "Custom.T" };
        var opts = new SsisExecutionOptions { WorkspaceTrusted = true };
        var telemetry = new Varia.Ssis.Engine.Telemetry.SsisExecutionTelemetryCollector(null, []);
        var conns = new Varia.Ssis.Engine.Connections.SsisEngineConnectionManager([], null);
        await using var state = new SsisExecutionRuntimeState(pkg, opts, telemetry, conns, "{SCAN}");
        var ctx = new SsisTaskExecutionContext(
            exec, exec.RefId, state.RootScope,
            new Dictionary<string, Varia.Ssis.Core.Expressions.SsisValue>(),
            state, 0,
            (_, _) => Task.CompletedTask,
            (_, _) => Task.CompletedTask);

        foreach (var (label, dll) in new[] { ("P/Invoke", pinvokeDll), ("WinForms", winFormsDll), ("Registry", registryDll) })
        {
            var rejected = false;
            try
            {
                await ManagedDtsFacadeHost.ExecuteCustomTaskAssemblyAsync(dll, ctx, workspaceTrusted: true);
            }
            catch (SsisEngineException ex)
            {
                rejected = ex.Code == SsisEngineErrorCodes.UnsupportedTask;
            }
            check(rejected, $"PEReader static classifier rejects {label} DLL before ALC load");
        }

        var dynRes = await ManagedDtsFacadeHost.ExecuteCustomTaskAssemblyAsync(dynamicReflDll, ctx, workspaceTrusted: true);
        check(
            dynRes.Outcome.Succeeded && dynRes.IlScan.HasDynamicReflectionWarnings,
            "dynamic reflection pure-IL task succeeds with explicit HasDynamicReflectionWarnings");
        check(
            telemetry.GetEventsSnapshot().Any(e => e.Level == "warning" && e.Message.Contains("dynamic reflection", StringComparison.OrdinalIgnoreCase)),
            "dynamic reflection warning emitted to execution telemetry");

        // Companion DLL containing P/Invoke must be rejected by BOTH VerifyInstalledPlugin AND PluginAlc.Load!
        var companionDir = Path.Combine(tempRoot, "companion-test");
        Directory.CreateDirectory(companionDir);
        var badHelperSrc = """
            using System.Runtime.InteropServices;
            namespace BadHelperNs {
                public static class NativeHelper {
                    [DllImport("kernel32.dll")]
                    public static extern uint GetCurrentProcessId();
                }
            }
            """;
        var badHelperBytes = CompileToBytes("BadHelper", badHelperSrc, compileRefs.BaseRefs);
        var badHelperPath = Path.Combine(companionDir, "BadHelper.dll");
        File.WriteAllBytes(badHelperPath, badHelperBytes);

        var callerSrc = """
            using Microsoft.SqlServer.Dts.Runtime;
            namespace CleanCallerNs {
                public sealed class CallerTask : Task {
                    public override DTSExecResult Execute(Connections c, VariableDispenser v, IDTSComponentEvents? e, IDTSLogging? l, object? t) {
                        _ = BadHelperNs.NativeHelper.GetCurrentProcessId();
                        return DTSExecResult.Success;
                    }
                }
            }
            """;
        var callerBytes = CompileToBytes("CleanCaller", callerSrc, [.. compileRefs.BaseRefs, compileRefs.ManagedDtsRef, MetadataReference.CreateFromImage(badHelperBytes)]);
        var callerPath = Path.Combine(companionDir, "CleanCaller.dll");
        File.WriteAllBytes(callerPath, callerBytes);

        // 1) PluginBundleStore.VerifyInstalledPlugin scans ALL bundle DLLs, not just entryAssembly.
        var compStore = new PluginBundleStore(Path.Combine(tempRoot, "store-companion"));
        var compZip = Path.Combine(tempRoot, "companion-bad.varia-ssis-pkg.zip");
        CreateValidPluginZip(
            compZip,
            id: "companion-bad",
            version: "1.0.0",
            displayName: "Companion Bad Plugin",
            creationNames: ["CleanCallerNs.CallerTask"],
            dllPath: callerPath,
            dllEntryName: "CleanCaller.dll",
            companionDlls: [("BadHelper.dll", badHelperBytes)]);
        var compInstalled = compStore.InstallFromArchive(compZip, workspaceTrusted: true);
        check(!compInstalled.IlScan.IsCrossPlatformCompatible,
            "VerifyInstalledPlugin scans companion DLLs and flags P/Invoke helper as incompatible");

        // 2) PluginAlc.Load also rejects P/Invoke companion DLL at load time if invoked directly.
        var compExecOutcome = await ManagedDtsFacadeHost.ExecuteCustomTaskAssemblyAsync(callerPath, ctx, workspaceTrusted: true);
        check(!compExecOutcome.Outcome.Succeeded
            && (compExecOutcome.Outcome.ErrorMessage?.Contains("rejected by static PEReader", StringComparison.OrdinalIgnoreCase) == true
                || compExecOutcome.Outcome.ErrorMessage?.Contains("UnsupportedTask", StringComparison.OrdinalIgnoreCase) == true
                || compExecOutcome.Outcome.ErrorMessage?.Contains("BadHelper", StringComparison.OrdinalIgnoreCase) == true),
            $"PluginAlc.Load rejects P/Invoke companion DLL via PEReader (got: {compExecOutcome.Outcome.ErrorMessage})");
    }

    private static void CheckArchiveHardeningAndSlugValidation(
        Action<bool, string> check,
        string tempRoot,
        string customTaskDll)
    {
        var store = new PluginBundleStore(Path.Combine(tempRoot, "store-hardening"));

        // 1. Zip-slip traversal
        var zipSlipPath = Path.Combine(tempRoot, "zipslip.zip");
        using (var zip = ZipFile.Open(zipSlipPath, ZipArchiveMode.Create))
        {
            var e = zip.CreateEntry("../escape.dll");
            using var s = e.Open();
            s.Write([1, 2, 3]);
        }
        check(ThrowsPluginCode(() => store.InstallFromArchive(zipSlipPath, workspaceTrusted: true), PluginErrorCodes.ArchiveViolation),
            "zip-slip '../escape.dll' rejected with SSIS_PLUGIN_ARCHIVE_VIOLATION");

        // 2. Drive letter / ADS entry
        var adsZipPath = Path.Combine(tempRoot, "ads.zip");
        using (var zip = ZipFile.Open(adsZipPath, ZipArchiveMode.Create))
        {
            var e = zip.CreateEntry("payload.dll:hidden");
            using var s = e.Open();
            s.Write([1, 2, 3]);
        }
        check(ThrowsPluginCode(() => store.InstallFromArchive(adsZipPath, workspaceTrusted: true), PluginErrorCodes.ArchiveViolation),
            "NTFS ADS entry rejected with SSIS_PLUGIN_ARCHIVE_VIOLATION");

        // 3. Unix symlink external attribute (0120777 octal = 0xA1FF << 16)
        var symlinkZipPath = Path.Combine(tempRoot, "symlink.zip");
        using (var zip = ZipFile.Open(symlinkZipPath, ZipArchiveMode.Create))
        {
            var e = zip.CreateEntry("link.dll");
            e.ExternalAttributes = 0xA1FF << 16;
            using var s = e.Open();
            s.Write(Encoding.UTF8.GetBytes("/etc/passwd"));
        }
        check(ThrowsPluginCode(() => store.InstallFromArchive(symlinkZipPath, workspaceTrusted: true), PluginErrorCodes.ArchiveViolation),
            "Unix symlink zip entry (mode 0120000) rejected with SSIS_PLUGIN_ARCHIVE_VIOLATION");

        // 4. Windows reparse-point attribute (0x0400)
        var reparseZipPath = Path.Combine(tempRoot, "reparse.zip");
        using (var zip = ZipFile.Open(reparseZipPath, ZipArchiveMode.Create))
        {
            var e = zip.CreateEntry("reparse.dll");
            e.ExternalAttributes = 0x0400;
            using var s = e.Open();
            s.Write([1, 2, 3]);
        }
        check(ThrowsPluginCode(() => store.InstallFromArchive(reparseZipPath, workspaceTrusted: true), PluginErrorCodes.ArchiveViolation),
            "Windows reparse-point zip entry rejected with SSIS_PLUGIN_ARCHIVE_VIOLATION");

        // 5. Decompression-bomb compression ratio (> 50x)
        var bombZipPath = Path.Combine(tempRoot, "bomb.zip");
        using (var zip = ZipFile.Open(bombZipPath, ZipArchiveMode.Create))
        {
            var e = zip.CreateEntry("zeros.bin", CompressionLevel.SmallestSize);
            using var s = e.Open();
            var zeros = new byte[512 * 1024]; // 512 KiB of zeros compresses to ~500 bytes (> 500x ratio!)
            s.Write(zeros);
        }
        check(ThrowsPluginCode(() => store.InstallFromArchive(bombZipPath, workspaceTrusted: true), PluginErrorCodes.ArchiveViolation),
            "decompression bomb (>50x ratio) rejected with SSIS_PLUGIN_ARCHIVE_VIOLATION");

        // 6. Entry count ceiling (> 512 entries)
        var manyZipPath = Path.Combine(tempRoot, "many.zip");
        using (var zip = ZipFile.Open(manyZipPath, ZipArchiveMode.Create))
        {
            for (var i = 0; i < PluginBundleStore.MaxEntries + 2; i++)
            {
                var e = zip.CreateEntry($"f{i}.txt");
                using var s = e.Open();
                s.Write([(byte)'a']);
            }
        }
        check(ThrowsPluginCode(() => store.InstallFromArchive(manyZipPath, workspaceTrusted: true), PluginErrorCodes.ArchiveViolation),
            "archive exceeding 512 entries rejected with SSIS_PLUGIN_ARCHIVE_VIOLATION");

        // 7. Slug validation
        foreach (var badSlug in new[] { "../evil", "UPPER", "bad..dots", "con", "trailing.", new string('a', 65), "-leading" })
        {
            check(!PluginManifestValidator.IsValidSlug(badSlug), $"invalid plugin slug '{badSlug}' rejected");
        }
        check(PluginManifestValidator.IsValidSlug("acme.etl-plugin_1"), "valid plugin slug accepted");

        // 8. Manifest SHA-256 mismatch
        var badDigestZip = Path.Combine(tempRoot, "bad-digest.zip");
        CreateValidPluginZip(
            badDigestZip,
            id: "bad-digest",
            version: "1.0.0",
            displayName: "Bad Digest",
            creationNames: ["Bad.Task"],
            dllPath: customTaskDll,
            dllEntryName: "Bad.dll",
            corruptManifestSha: true);
        check(ThrowsPluginCode(() => store.InstallFromArchive(badDigestZip, workspaceTrusted: true), PluginErrorCodes.DigestMismatch),
            "manifest SHA-256 mismatch rejected with SSIS_PLUGIN_DIGEST_MISMATCH");

        // 9. Extra unhashed file in archive
        var extraFileZip = Path.Combine(tempRoot, "extra-file.zip");
        CreateValidPluginZip(
            extraFileZip,
            id: "extra-file",
            version: "1.0.0",
            displayName: "Extra File",
            creationNames: ["Extra.Task"],
            dllPath: customTaskDll,
            dllEntryName: "Extra.dll",
            extraUnhashedEntry: "sneaky.dll");
        check(ThrowsPluginCode(() => store.InstallFromArchive(extraFileZip, workspaceTrusted: true), PluginErrorCodes.DigestMismatch),
            "unhashed extra payload file in archive rejected with SSIS_PLUGIN_DIGEST_MISMATCH");

        // 10. Corrupt (non-ZIP) archive throws ArchiveViolation (not raw InvalidDataException).
        using (var corruptMs = new MemoryStream([0x00, 0x11, 0x22, 0x33, 0x44, 0x55]))
        {
            check(ThrowsPluginCode(() => store.InstallFromStream(corruptMs, workspaceTrusted: true), PluginErrorCodes.ArchiveViolation),
                "corrupt non-ZIP archive rejected with SSIS_PLUGIN_ARCHIVE_VIOLATION");
        }

        // 11. Spoofed CompressedLength ZIP bomb bypass attempt (Central Directory claims CompressedLength > archive length).
        using (var rawZipMs = new MemoryStream())
        {
            using (var zip = new ZipArchive(rawZipMs, ZipArchiveMode.Create, leaveOpen: true))
            {
                var e = zip.CreateEntry("zeros.bin", CompressionLevel.SmallestSize);
                using var s = e.Open();
                s.Write(new byte[256 * 1024]);
            }
            var zipBytes = rawZipMs.ToArray();
            // Locate Central Directory header signature PK\x01\x02 (0x02014b50) and spoof CompressedSize (offset +20) to 256 KiB.
            var cdIdx = -1;
            for (var i = 0; i <= zipBytes.Length - 24; i++)
            {
                if (zipBytes[i] == 0x50 && zipBytes[i + 1] == 0x4B && zipBytes[i + 2] == 0x01 && zipBytes[i + 3] == 0x02)
                {
                    cdIdx = i;
                    break;
                }
            }
            check(cdIdx >= 0, "located Central Directory header in spoofed ZIP bomb test");
            BitConverter.TryWriteBytes(zipBytes.AsSpan(cdIdx + 20, 4), 256u * 1024u);
            using var spoofedMs = new MemoryStream(zipBytes);
            check(ThrowsPluginCode(() => store.InstallFromStream(spoofedMs, workspaceTrusted: true), PluginErrorCodes.ArchiveViolation),
                "spoofed CompressedLength ZIP bomb rejected with SSIS_PLUGIN_ARCHIVE_VIOLATION");
        }

        // 12. Control characters in manifest text fields rejected.
        var badCtrlManifest = new PluginManifest(
            Id: "ctrl-test",
            Version: "1.0.0",
            DisplayName: "Bad\nName",
            Description: null,
            CreationNames: ["Good.Task"],
            EntryAssembly: "Good.dll",
            Sha256: new Dictionary<string, string> { ["Good.dll"] = new string('a', 64) },
            SupportedOs: ["any"]);
        check(ThrowsPluginCode(() => PluginManifestValidator.ValidateAndNormalize(badCtrlManifest), PluginErrorCodes.InvalidManifest),
            "control characters in manifest displayName rejected");
    }

    private static void CheckLockfilePinningTamperAndEd25519Signatures(
        Action<bool, string> check,
        string tempRoot,
        string customTaskDll)
    {
        var store = new PluginBundleStore(Path.Combine(tempRoot, "store-sig"));
        var wsDir = Path.Combine(tempRoot, "ws-sig");
        Directory.CreateDirectory(wsDir);

        var publisherSeed = RandomNumberGenerator.GetBytes(32);
        var publisherPubB64 = Convert.ToBase64String(PluginSignatureVerifier.DeriveEd25519PublicKey(publisherSeed));
        var otherPubB64 = Convert.ToBase64String(PluginSignatureVerifier.DeriveEd25519PublicKey(RandomNumberGenerator.GetBytes(32)));

        var signedZip = Path.Combine(tempRoot, "signed-plugin.varia-ssis-pkg.zip");
        CreateValidPluginZip(
            signedZip,
            id: "acme-signed",
            version: "2.0.0",
            displayName: "Acme Signed Plugin",
            creationNames: ["Acme.SignedTask"],
            dllPath: customTaskDll,
            dllEntryName: "Acme.Signed.dll",
            externalTools: [new PluginExternalToolSpec("python3", "python3", ["--version"], "3.10.0")],
            ed25519Seed: publisherSeed,
            publisherName: "Acme Corp");

        // Without trustedPublisherPublicKeys allowlist, self-signed bundle reports "selfSigned" (NEVER "verified").
        var selfSignedCheck = store.InstallFromArchive(
            signedZip,
            workspaceTrusted: true,
            workspaceRoot: wsDir,
            pinToWorkspace: false);
        check(selfSignedCheck.SignatureStatus == "selfSigned",
            "Ed25519-signed plugin without trusted allowlist reports SignatureStatus=selfSigned (never verified)");

        // Reject when publisher key is not in trusted allowlist.
        check(ThrowsPluginCode(
            () => store.InstallFromArchive(signedZip, workspaceTrusted: true, workspaceRoot: wsDir, trustedPublisherPublicKeysBase64: [otherPubB64]),
            PluginErrorCodes.SignatureInvalid),
            "untrusted Ed25519 publisher key rejected with SSIS_PLUGIN_SIGNATURE_INVALID");

        // Accept when publisher key matches trusted allowlist.
        var installed = store.InstallFromArchive(
            signedZip,
            workspaceTrusted: true,
            workspaceRoot: wsDir,
            pinToWorkspace: true,
            trustedPublisherPublicKeysBase64: [publisherPubB64]);
        check(installed.SignatureStatus == "verified" && installed.PinStatus == "pinned",
            "Ed25519-signed plugin verified and pinned to .varia/plugins.lock.json");

        // VerifyForExecution fails closed when requireWorkspacePin=true and workspaceRoot is null.
        check(ThrowsPluginCode(
            () => store.VerifyForExecution("acme-signed", "2.0.0", workspaceTrusted: true, workspaceRoot: null, requireWorkspacePin: true),
            PluginErrorCodes.DigestMismatch),
            "VerifyForExecution fails closed when requireWorkspacePin=true and workspaceRoot is null");

        // Tampering externalTools[].probeArgs in varia-plugin.json invalidates BOTH Ed25519 signature AND lockfile BundleSha256!
        var manifestPath = Path.Combine(installed.InstallDirectory, PluginBundleStore.ManifestFileName);
        var originalManifestJson = File.ReadAllText(manifestPath);
        File.WriteAllText(manifestPath, originalManifestJson.Replace("\"--version\"", "\"-c\"", StringComparison.Ordinal));
        var afterProbeArgsTamper = store.VerifyInstalledPlugin("acme-signed", "2.0.0", wsDir, [publisherPubB64]);
        check(afterProbeArgsTamper.SignatureStatus == "invalid" && afterProbeArgsTamper.PinStatus == "tampered",
            "tampering externalTools[].probeArgs breaks BOTH Ed25519 signature and .varia/plugins.lock.json pin");
        File.WriteAllText(manifestPath, originalManifestJson);

        // Tamper 1 byte of the installed DLL on disk -> VerifyInstalledPlugin & VerifyForExecution refuse!
        var dllBytes = File.ReadAllBytes(installed.EntryAssemblyPath);
        dllBytes[^1] ^= 0xFF;
        File.WriteAllBytes(installed.EntryAssemblyPath, dllBytes);

        var afterDiskTamper = store.VerifyInstalledPlugin("acme-signed", "2.0.0", wsDir, [publisherPubB64]);
        check(afterDiskTamper.IntegrityStatus == "tampered" && afterDiskTamper.PinStatus == "tampered",
            "on-disk DLL tamper detected as tampered in both IntegrityStatus and PinStatus");
        check(ThrowsPluginCode(
            () => store.VerifyForExecution("acme-signed", "2.0.0", workspaceTrusted: true, workspaceRoot: wsDir, trustedPublisherPublicKeysBase64: [publisherPubB64]),
            PluginErrorCodes.DigestMismatch),
            "VerifyForExecution refuses tampered plugin DLL with SSIS_PLUGIN_DIGEST_MISMATCH");

        // Restore valid DLL, then tamper .varia/plugins.lock.json digest -> VerifyForExecution refuses!
        File.Copy(customTaskDll, installed.EntryAssemblyPath, overwrite: true);
        var lockPath = Path.Combine(wsDir, ".varia", "plugins.lock.json");
        var originalLockJson = File.ReadAllText(lockPath);
        var lockJson = originalLockJson.Replace(installed.EntryAssemblySha256, new string('0', 64), StringComparison.OrdinalIgnoreCase);
        File.WriteAllText(lockPath, lockJson);

        var afterLockTamper = store.VerifyInstalledPlugin("acme-signed", "2.0.0", wsDir, [publisherPubB64]);
        check(afterLockTamper.IntegrityStatus == "verified" && afterLockTamper.PinStatus == "tampered",
            "tampered .varia/plugins.lock.json digest detected as PinStatus=tampered");
        check(ThrowsPluginCode(
            () => store.VerifyForExecution("acme-signed", "2.0.0", workspaceTrusted: true, workspaceRoot: wsDir, trustedPublisherPublicKeysBase64: [publisherPubB64]),
            PluginErrorCodes.DigestMismatch),
            "VerifyForExecution refuses mismatched .varia/plugins.lock.json pin");

        // Corrupt JSON in .varia/plugins.lock.json surfaces as PinStatus=tampered without silently emptying ListInstalledPlugins.
        File.WriteAllText(lockPath, "{not-valid-json");
        var listedWithCorruptLock = store.ListInstalledPlugins(wsDir, [publisherPubB64]);
        check(listedWithCorruptLock.Count == 1 && listedWithCorruptLock[0].PinStatus == "tampered",
            "corrupt .varia/plugins.lock.json surfaces as PinStatus=tampered without emptying ListInstalledPlugins");

        // Restore lockfile and verify RemovePlugin with workspaceTrusted=false fails closed with UntrustedWorkspace
        // without mutating .varia/plugins.lock.json or deleting the global plugin bundle.
        File.WriteAllText(lockPath, originalLockJson);
        check(ThrowsPluginCode(
            () => store.RemovePlugin("acme-signed", "2.0.0", wsDir, workspaceTrusted: false),
            PluginErrorCodes.UntrustedWorkspace),
            "RemovePlugin in untrusted workspace fails closed with UntrustedWorkspace");
        check(File.ReadAllText(lockPath) == originalLockJson && store.ListInstalledPlugins(wsDir, [publisherPubB64]).Count == 1,
            "RemovePlugin in untrusted workspace does not mutate .varia/plugins.lock.json or delete global plugin");
    }

    private static async Task CheckWorkspaceTrustGateAndExternalToolProberAsync(
        Action<bool, string> check,
        string tempRoot,
        string customTaskDll)
    {
        var store = new PluginBundleStore(Path.Combine(tempRoot, "store-trust"));
        var wsDir = Path.Combine(tempRoot, "ws-trust");
        Directory.CreateDirectory(wsDir);
        var zipPath = Path.Combine(tempRoot, "trust-test.varia-ssis-pkg.zip");
        CreateValidPluginZip(
            zipPath,
            id: "trust-plugin",
            version: "1.0.0",
            displayName: "Trust Test Plugin",
            creationNames: ["Trust.Task"],
            dllPath: customTaskDll,
            dllEntryName: "Trust.dll",
            externalTools: [new PluginExternalToolSpec("dotnet", "dotnet", ["--version"], "8.0.0")]);

        check(ThrowsPluginCode(() => store.InstallFromArchive(zipPath, workspaceTrusted: false, workspaceRoot: wsDir), PluginErrorCodes.UntrustedWorkspace),
            "untrusted workspace cannot install plugin archive");

        var installed = store.InstallFromArchive(zipPath, workspaceTrusted: true, workspaceRoot: wsDir, pinToWorkspace: false);
        check(ThrowsPluginCode(() => store.PinInstalledPlugin(wsDir, "trust-plugin", "1.0.0", workspaceTrusted: false), PluginErrorCodes.UntrustedWorkspace),
            "untrusted workspace cannot pin plugin to .varia/plugins.lock.json");
        check(ThrowsPluginCode(() => store.VerifyForExecution("trust-plugin", "1.0.0", workspaceTrusted: false, workspaceRoot: wsDir), PluginErrorCodes.UntrustedWorkspace),
            "untrusted workspace cannot verify/load plugin for execution");

        // ExternalToolProber Workspace Trust gate: never invokes process runner when untrusted!
        var runnerInvoked = false;
        var blockedProbe = await ExternalToolProber.ProbeAsync(
            new PluginExternalToolSpec("bq", "bq", ["version"], "2.0.0"),
            workspaceTrusted: false,
            processRunner: (_, _, _, _) =>
            {
                runnerInvoked = true;
                return Task.FromResult(new ExternalToolProcessOutcome(true, 0, "2.1.0", ""));
            });
        check(!runnerInvoked && !blockedProbe.Available && blockedProbe.Status == "blockedUntrusted",
            "ExternalToolProber blocks tool probing without spawning process when workspace is untrusted");

        // Command basename injection & Windows script extension validation
        foreach (var badCmd in new[] { "../sh", "cmd /c dir", "bq;whoami", "C:\\Windows\\cmd.exe", "-version", "tool|cat", "evil.bat", "evil.cmd", "evil.ps1", "evil.vbs", "evil.js", "evil.wsf", "evil.com" })
        {
            var badRes = await ExternalToolProber.ProbeAsync(new PluginExternalToolSpec("bad", badCmd), workspaceTrusted: true);
            check(!badRes.Available && badRes.Status == "invalidCommand", $"ExternalToolProber rejects unsafe command '{badCmd}'");
        }

        // Stderr version fallback when stdout has non-version preamble.
        var stderrFallbackProbe = await ExternalToolProber.ProbeAsync(
            new PluginExternalToolSpec("java", "java", ["-version"], "17.0.0"),
            workspaceTrusted: true,
            processRunner: (_, _, _, _) => Task.FromResult(new ExternalToolProcessOutcome(true, 0, "Launching JVM...", "openjdk version 21.0.2")));
        check(stderrFallbackProbe.Available && stderrFallbackProbe.DetectedVersion == "21.0.2" && stderrFallbackProbe.MeetsMinVersion == true,
            "ExternalToolProber falls back to stderr for version extraction when stdout lacks a version");

        // Mocked success, versionTooOld, missing, timeout
        var okProbe = await ExternalToolProber.ProbeAsync(
            new PluginExternalToolSpec("bq", "bq", ["version"], "2.0.50"),
            workspaceTrusted: true,
            processRunner: (_, _, _, _) => Task.FromResult(new ExternalToolProcessOutcome(true, 0, "Google Cloud SDK 2.1.12", "")));
        check(okProbe.Available && okProbe.Status == "available" && okProbe.DetectedVersion == "2.1.12" && okProbe.MeetsMinVersion == true,
            "ExternalToolProber passes when detected version meets minVersion");

        var oldProbe = await ExternalToolProber.ProbeAsync(
            new PluginExternalToolSpec("bq", "bq", ["version"], "3.0.0"),
            workspaceTrusted: true,
            processRunner: (_, _, _, _) => Task.FromResult(new ExternalToolProcessOutcome(true, 0, "bq 2.1.12", "")));
        check(!oldProbe.Available && oldProbe.Status == "versionTooOld" && oldProbe.MeetsMinVersion == false,
            "ExternalToolProber flags versionTooOld when below minVersion");

        var missingProbe = await ExternalToolProber.ProbeAsync(
            new PluginExternalToolSpec("nonexistent", "varia_definitely_missing_tool_xyz"),
            workspaceTrusted: true,
            processRunner: (_, _, _, _) => Task.FromResult(new ExternalToolProcessOutcome(false, -1, "", "", LaunchError: "Not found")));
        check(!missingProbe.Available && missingProbe.Status == "missing",
            "ExternalToolProber reports missing when executable not found");

        var timeoutProbe = await ExternalToolProber.ProbeAsync(
            new PluginExternalToolSpec("slow", "slowtool"),
            workspaceTrusted: true,
            processRunner: (_, _, _, _) => Task.FromResult(new ExternalToolProcessOutcome(true, -1, "", "", TimedOut: true)));
        check(!timeoutProbe.Available && timeoutProbe.Status == "timeout",
            "ExternalToolProber reports timeout cleanly");

        // Real process probe: dotnet --version, with the longest limit the prober allows, since a dotnet start beside the
        // other offline lanes can take longer than the default 5 s.
        var realProbe = await ExternalToolProber.ProbeAsync(
            installed.Manifest.ExternalTools![0],
            workspaceTrusted: true,
            timeoutMs: ExternalToolProber.MaxTimeoutMs);
        check(realProbe.Available && realProbe.Status == "available" && !string.IsNullOrEmpty(realProbe.DetectedVersion),
            $"real safe ExternalToolProber succeeded for 'dotnet --version' (status {realProbe.Status}, detected v{realProbe.DetectedVersion})");
    }

    private static async Task CheckPortabilityIntegrationAndBackendRpcAsync(
        Action<bool, string> check,
        string tempRoot,
        string customTaskDll,
        JsonSerializerOptions json)
    {
        var storeDir = Path.Combine(tempRoot, "store-rpc");
        var wsDir = Path.Combine(tempRoot, "ws-rpc");
        Directory.CreateDirectory(wsDir);

        var zipPath = Path.Combine(tempRoot, "bq-cli-plugin.varia-ssis-pkg.zip");
        CreateValidPluginZip(
            zipPath,
            id: "bq-cli-task",
            version: "1.0.0",
            displayName: "BigQuery CLI Task",
            creationNames: ["Acme.Tasks.BigQueryCliTask"],
            dllPath: customTaskDll,
            dllEntryName: "Acme.CustomTask.dll",
            externalTools: [new PluginExternalToolSpec("dotnet", "dotnet", ["--version"], "8.0.0"), new PluginExternalToolSpec("bq", "bq", ["version"], "2.0.0")]);

        using var dispatcher = new SsisStudioDispatcher();

        // Untrusted RPC install refused fail-closed.
        var untrustedInstallFailed = false;
        try
        {
            await dispatcher.DispatchAsync(
                "ssisStudio.plugins.install",
                JsonSerializer.SerializeToElement(new { archivePath = zipPath, workspaceTrusted = false, workspaceRoot = wsDir, storeRoot = storeDir }, json),
                json,
                CancellationToken.None);
        }
        catch (RequestException ex)
        {
            untrustedInstallFailed = ex.Code == PluginErrorCodes.UntrustedWorkspace;
        }
        check(untrustedInstallFailed, "RPC ssisStudio.plugins.install refuses untrusted workspace");

        // Untrusted RPC probeTools refused fail-closed.
        var untrustedProbeFailed = false;
        try
        {
            await dispatcher.DispatchAsync(
                "ssisStudio.plugins.probeTools",
                JsonSerializer.SerializeToElement(new { workspaceTrusted = false, workspaceRoot = wsDir, storeRoot = storeDir }, json),
                json,
                CancellationToken.None);
        }
        catch (RequestException ex)
        {
            untrustedProbeFailed = ex.Code == PluginErrorCodes.UntrustedWorkspace;
        }
        check(untrustedProbeFailed, "RPC ssisStudio.plugins.probeTools refuses untrusted workspace");

        // Trusted RPC install + list + pin + probeTools + remove round-trip.
        var installObj = (SsisStudioPluginsInstallResult)await dispatcher.DispatchAsync(
            "ssisStudio.plugins.install",
            JsonSerializer.SerializeToElement(new { archivePath = zipPath, workspaceTrusted = true, workspaceRoot = wsDir, pinToWorkspace = false, storeRoot = storeDir }, json),
            json,
            CancellationToken.None);
        check(installObj.Plugin.Id == "bq-cli-task" && installObj.Plugin.PinStatus == "unpinned",
            "RPC ssisStudio.plugins.install returns verified plugin DTO");

        var pinObj = (SsisStudioPluginsPinResult)await dispatcher.DispatchAsync(
            "ssisStudio.plugins.pin",
            JsonSerializer.SerializeToElement(new { workspaceRoot = wsDir, id = "bq-cli-task", version = "1.0.0", workspaceTrusted = true, storeRoot = storeDir }, json),
            json,
            CancellationToken.None);
        check(pinObj.Plugin.PinStatus == "pinned", "RPC ssisStudio.plugins.pin pins plugin to .varia/plugins.lock.json");

        var listObj = (SsisStudioPluginsListResult)await dispatcher.DispatchAsync(
            "ssisStudio.plugins.list",
            JsonSerializer.SerializeToElement(new { workspaceRoot = wsDir, storeRoot = storeDir }, json),
            json,
            CancellationToken.None);
        check(listObj.Plugins.Count == 1 && listObj.Plugins[0].IlPortability.IsCrossPlatformCompatible,
            "RPC ssisStudio.plugins.list returns installed plugin with PEReader IL scan");

        var probeObj = (SsisStudioPluginsProbeToolsResult)await dispatcher.DispatchAsync(
            "ssisStudio.plugins.probeTools",
            JsonSerializer.SerializeToElement(new { workspaceTrusted = true, workspaceRoot = wsDir, id = "bq-cli-task", version = "1.0.0", storeRoot = storeDir, timeoutMs = ExternalToolProber.MaxTimeoutMs }, json),
            json,
            CancellationToken.None);
        check(
            probeObj.Results.Count == 1
            && probeObj.Results[0].Tools.Any(t => t.Name == "dotnet" && t.Available),
            $"RPC ssisStudio.plugins.probeTools probes externalTools safely ({string.Join(", ", probeObj.Results.SelectMany(group => group.Tools).Select(tool => $"{tool.Name}: {tool.Status}"))})");

        // SsisPortabilityAnalyzer integration: package referencing plugin CreationName + missing externalTool!
        var store = new PluginBundleStore(storeDir);
        var installedPlugins = store.ListInstalledPlugins(wsDir);
        var pkg = new DtsxPackage
        {
            ObjectName = "PluginPortabilityPkg",
            DtsId = "{BBBB}",
            RefId = "Package",
            Executables =
            [
                new DtsxExecutable
                {
                    DtsId = "{CCCC}",
                    RefId = "Package\\BQ Task",
                    ObjectName = "BQ Task",
                    CreationName = "Acme.Tasks.BigQueryCliTask",
                },
            ],
        };

        var missingToolReport = SsisPortabilityAnalyzer.Analyze(pkg, new SsisPortabilityContext(
            InstalledPlugins: installedPlugins,
            ProbedExternalTools: new Dictionary<string, ExternalToolProbeResult>(StringComparer.OrdinalIgnoreCase)
            {
                ["dotnet"] = new("dotnet", "dotnet", true, "available", "11.0.0", "8.0.0", true),
                ["bq"] = new("bq", "bq", false, "missing", Error: "Executable 'bq' was not found on PATH."),
            }));
        check(
            missingToolReport.Findings.Any(f => f.RuleCode == "PORT009" && f.Tier == SsisPortabilityTier.TranslatedCrossPlatform)
            && missingToolReport.Findings.Any(f => f.RuleCode == "PORT014" && f.Tier == SsisPortabilityTier.MissingDependency && f.ProviderOrComponent == "bq"),
            "SsisPortabilityAnalyzer marks verified plugin task TranslatedCrossPlatform and surfaces missing externalTools as MissingDependency");

        var localCpCaps = new SsisExecutionTargetCapabilities("local-dotnet", "localCrossPlatform", "linux", "x64");
        var missingVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(missingToolReport, localCpCaps);
        check(!missingVerdict.CanExecute && missingVerdict.Blockers.Any(b => b.RuleCode == "PORT014" && b.ProviderOrComponent == "bq"),
            "EvaluateForTarget blocks execution when plugin externalTool is probed missing");

        var okReport = SsisPortabilityAnalyzer.Analyze(pkg, new SsisPortabilityContext(
            InstalledPlugins: installedPlugins,
            ProbedExternalTools: new Dictionary<string, ExternalToolProbeResult>(StringComparer.OrdinalIgnoreCase)
            {
                ["dotnet"] = new("dotnet", "dotnet", true, "available", "11.0.0", "8.0.0", true),
                ["bq"] = new("bq", "bq", true, "available", "2.1.0", "2.0.0", true),
            }));
        var okVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(okReport, localCpCaps);
        check(okVerdict.CanExecute && okVerdict.EffectiveTier == SsisPortabilityTier.TranslatedCrossPlatform,
            "EvaluateForTarget marks plugin package ready (TranslatedCrossPlatform) when all externalTools are available");

        // ProbePluginToolsHandler refuses to spawn probes for a tampered plugin (both single-target throw & probe-all blockedUnverified).
        var installedEntryDll = Path.Combine(storeDir, "bq-cli-task", "1.0.0", "Acme.CustomTask.dll");
        var origBytes = File.ReadAllBytes(installedEntryDll);
        File.WriteAllBytes(installedEntryDll, [.. origBytes, 0x00]);
        var tamperedSingleRefused = false;
        try
        {
            await dispatcher.DispatchAsync(
                "ssisStudio.plugins.probeTools",
                JsonSerializer.SerializeToElement(new { workspaceTrusted = true, workspaceRoot = wsDir, id = "bq-cli-task", version = "1.0.0", storeRoot = storeDir }, json),
                json,
                CancellationToken.None);
        }
        catch (RequestException ex)
        {
            tamperedSingleRefused = ex.Code == PluginErrorCodes.DigestMismatch;
        }
        check(tamperedSingleRefused, "RPC ssisStudio.plugins.probeTools refuses single tampered plugin with DigestMismatch");

        var probeAllTampered = (SsisStudioPluginsProbeToolsResult)await dispatcher.DispatchAsync(
            "ssisStudio.plugins.probeTools",
            JsonSerializer.SerializeToElement(new { workspaceTrusted = true, workspaceRoot = wsDir, storeRoot = storeDir }, json),
            json,
            CancellationToken.None);
        check(
            probeAllTampered.Results.Count == 1
            && probeAllTampered.Results[0].Tools.All(t => !t.Available && t.Status == "blockedUnverified"),
            "RPC ssisStudio.plugins.probeTools probe-all returns blockedUnverified for tampered plugin without spawning");
        File.WriteAllBytes(installedEntryDll, origBytes);

        var removeObj = (SsisStudioPluginsRemoveResult)await dispatcher.DispatchAsync(
            "ssisStudio.plugins.remove",
            JsonSerializer.SerializeToElement(new { id = "bq-cli-task", version = "1.0.0", workspaceRoot = wsDir, workspaceTrusted = true, storeRoot = storeDir }, json),
            json,
            CancellationToken.None);
        check(removeObj.Removed && store.ReadWorkspaceLockFile(wsDir).Plugins.Count == 0,
            "RPC ssisStudio.plugins.remove removes installed plugin and unpins lockfile when trusted");
    }

    private static bool WaitForAlcUnload(WeakReference weakRef)
    {
        for (var i = 0; i < 20 && weakRef.IsAlive; i++)
        {
            GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true);
            GC.WaitForPendingFinalizers();
        }
        return !weakRef.IsAlive;
    }

    private static bool ThrowsPluginCode(Action action, string expectedCode)
    {
        try
        {
            action();
            return false;
        }
        catch (SsisCoreException ex)
        {
            return string.Equals(ex.Code, expectedCode, StringComparison.Ordinal);
        }
    }

    private static void CreateValidPluginZip(
        string zipPath,
        string id,
        string version,
        string displayName,
        IReadOnlyList<string> creationNames,
        string dllPath,
        string dllEntryName,
        IReadOnlyList<PluginExternalToolSpec>? externalTools = null,
        byte[]? ed25519Seed = null,
        string? publisherName = null,
        bool corruptManifestSha = false,
        string? extraUnhashedEntry = null,
        IReadOnlyList<(string EntryName, byte[] Bytes)>? companionDlls = null)
    {
        if (File.Exists(zipPath)) File.Delete(zipPath);
        var dllBytes = File.ReadAllBytes(dllPath);
        var dllSha = Convert.ToHexString(SHA256.HashData(dllBytes)).ToLowerInvariant();
        if (corruptManifestSha)
        {
            dllSha = new string('f', 64);
        }

        var shaMap = new Dictionary<string, string> { [dllEntryName] = dllSha };
        if (companionDlls is not null)
        {
            foreach (var (compName, compBytes) in companionDlls)
            {
                shaMap[compName] = Convert.ToHexString(SHA256.HashData(compBytes)).ToLowerInvariant();
            }
        }

        var manifest = new PluginManifest(
            Id: id,
            Version: version,
            DisplayName: displayName,
            Description: "Test plugin bundle",
            CreationNames: creationNames,
            EntryAssembly: dllEntryName,
            Sha256: shaMap,
            SupportedOs: ["any"],
            ExternalTools: externalTools);

        if (ed25519Seed is not null)
        {
            var pub = PluginSignatureVerifier.DeriveEd25519PublicKey(ed25519Seed);
            var unsignedWithPub = manifest with
            {
                Signature = new PluginSignatureMetadata(
                    Algorithm: "ed25519",
                    PublicKeyBase64: Convert.ToBase64String(pub),
                    SignatureBase64: string.Empty,
                    Publisher: publisherName),
            };
            var payload = PluginSignatureVerifier.BuildCanonicalSigningPayload(unsignedWithPub);
            var sig = PluginSignatureVerifier.SignEd25519(ed25519Seed, payload);
            manifest = unsignedWithPub with
            {
                Signature = unsignedWithPub.Signature! with { SignatureBase64 = Convert.ToBase64String(sig) },
            };
        }

        var manifestJson = JsonSerializer.SerializeToUtf8Bytes(manifest, PluginManifestValidator.JsonOptions);

        using var zip = ZipFile.Open(zipPath, ZipArchiveMode.Create);
        var mEntry = zip.CreateEntry(PluginBundleStore.ManifestFileName);
        using (var ms = mEntry.Open()) ms.Write(manifestJson);

        var dEntry = zip.CreateEntry(dllEntryName);
        using (var ds = dEntry.Open()) ds.Write(dllBytes);

        if (companionDlls is not null)
        {
            foreach (var (compName, compBytes) in companionDlls)
            {
                var cEntry = zip.CreateEntry(compName);
                using var cs = cEntry.Open();
                cs.Write(compBytes);
            }
        }

        if (!string.IsNullOrEmpty(extraUnhashedEntry))
        {
            var extra = zip.CreateEntry(extraUnhashedEntry);
            using var es = extra.Open();
            es.Write([0x4D, 0x5A, 0x00, 0x00]);
        }
    }

    private sealed record Net472CompileRefs(
        List<MetadataReference> BaseRefs,
        MetadataReference ManagedDtsRef,
        MetadataReference ScriptTaskRef);

    /// <summary>
    /// Builds in-memory compile-time reference assemblies named <c>Microsoft.SqlServer.ManagedDTS</c> and
    /// <c>Microsoft.SqlServer.ScriptTask</c> (matching real SQL Server SSIS reference assemblies) so the emitted
    /// test DLLs genuinely contain AssemblyRefs to Microsoft's assembly names — proving PluginAlc's
    /// <c>[TypeForwardedTo]</c> shims in <c>dts-facade/</c> resolve them at runtime without FileNotFoundException,
    /// FileLoadException, or InvalidCastException.
    /// </summary>
    private static Net472CompileRefs BuildNet472CompileReferenceAssemblies()
    {
        var baseRefs = CollectRuntimeReferences();

        var managedDtsSrc = """
            using System;
            using System.Collections;
            using System.Xml;

            namespace Microsoft.SqlServer.Dts.Runtime
            {
                public enum DTSExecResult { Success = 0, Failure = 1, Completion = 2, Canceled = 3 }
                public enum DTSProductLevel { None = 0, Limited = 1, Standard = 2, Enterprise = 3, All = 4 }
                [AttributeUsage(AttributeTargets.Class)]
                public sealed class DtsTaskAttribute : Attribute
                {
                    public string DisplayName { get; set; } = "";
                    public string Description { get; set; } = "";
                }
                public interface IDTSInfoEvents
                {
                    void FireError(string source, int errorCode, string? subComponent, string description, string? helpFile, int helpContext, string? idofInterfaceWithError);
                    void FireWarning(int warningCode, string? subComponent, string description, string? helpFile, int helpContext);
                    void FireInformation(int informationCode, string? subComponent, string description, string? helpFile, int helpContext, ref bool fireAgain);
                    void FireProgress(string progressDescription, int percentComplete, int progressCountLow, int progressCountHigh, string? subComponent, ref bool fireAgain);
                }
                public interface IDTSComponentEvents : IDTSInfoEvents
                {
                    void FireCustomEvent(string eventName, string eventText, ref object[]? arguments, string? subComponent, ref bool fireAgain);
                    bool FireQueryCancel();
                }
                public interface IDTSLogging
                {
                    bool Enabled { get; }
                    void Log(string eventName, string computerName, string operatorName, string sourceName, string sourceGuid, string executionGuid, string messageText, DateTime startTime, DateTime endTime, int dataCode, ref byte[]? dataBytes);
                }
                public interface IDTSComponentPersist
                {
                    void LoadFromXML(XmlElement node, IDTSInfoEvents? infoEvents);
                    void SaveToXML(XmlDocument doc, IDTSInfoEvents? infoEvents);
                }
                public sealed class Variable
                {
                    public string Name { get; } = "";
                    public string Namespace { get; } = "";
                    public object? Value { get; set; }
                }
                public sealed class Variables
                {
                    public Variable this[object index] => throw new NotImplementedException();
                    public bool Contains(object index) => throw new NotImplementedException();
                    public void Unlock() { }
                }
                public sealed class VariableDispenser
                {
                    public void LockOneForRead(string variable, ref Variables? variables) { }
                    public void LockOneForWrite(string variable, ref Variables? variables) { }
                }
                public sealed class ConnectionManager
                {
                    public string Name { get; set; } = "";
                    public string ConnectionString { get; set; } = "";
                }
                public sealed class Connections
                {
                    public ConnectionManager this[object index] => throw new NotImplementedException();
                }
                public abstract class Task
                {
                    public virtual void InitializeTask(Connections connections, VariableDispenser variableDispenser, IDTSInfoEvents? events, IDTSLogging? log, object? eventInfos, object? logEntryInfos, object? refTracker) { }
                    public virtual DTSExecResult Validate(Connections connections, VariableDispenser variableDispenser, IDTSComponentEvents? componentEvents, IDTSLogging? log) => DTSExecResult.Success;
                    public virtual DTSExecResult Execute(Connections connections, VariableDispenser variableDispenser, IDTSComponentEvents? componentEvents, IDTSLogging? log, object? transaction) => DTSExecResult.Success;
                }
            }
            """;

        var managedDtsBytes = CompileToBytes("Microsoft.SqlServer.ManagedDTS", managedDtsSrc, baseRefs);
        var managedDtsRef = MetadataReference.CreateFromImage(managedDtsBytes);

        var scriptTaskSrc = """
            using System;
            using Microsoft.SqlServer.Dts.Runtime;

            namespace Microsoft.SqlServer.Dts.Tasks.ScriptTask
            {
                public enum ScriptResults { Success = 0, Failure = 1, Completion = 2, Canceled = 3 }
                [AttributeUsage(AttributeTargets.Class)]
                public sealed class SSISScriptTaskEntryPointAttribute : Attribute { }
                public sealed class EventsObjectWrapper
                {
                    public void FireInformation(int code, string source, string description, string? help, int context, ref bool fireAgain) => throw new NotImplementedException();
                    public void FireWarning(int code, string source, string description, string? help, int context) => throw new NotImplementedException();
                    public bool FireError(int code, string source, string description, string? help, int context) => throw new NotImplementedException();
                    public void FireProgress(string text, int percent, int low, int high, string source, ref bool fireAgain) => throw new NotImplementedException();
                }
                public sealed class ScriptObjectModel
                {
                    public Variables Variables => throw new NotImplementedException();
                    public Connections Connections => throw new NotImplementedException();
                    public EventsObjectWrapper Events => throw new NotImplementedException();
                    public int TaskResult { get; set; }
                }
                public abstract class VSTARTScriptObjectModelBase
                {
                    public ScriptObjectModel Dts { get; set; } = null!;
                }
            }
            """;

        var scriptTaskBytes = CompileToBytes("Microsoft.SqlServer.ScriptTask", scriptTaskSrc, [.. baseRefs, managedDtsRef]);
        var scriptTaskRef = MetadataReference.CreateFromImage(scriptTaskBytes);

        return new Net472CompileRefs(baseRefs, managedDtsRef, scriptTaskRef);
    }

    private static string EmitNet472CustomTaskDll(Net472CompileRefs refs, string outputPath)
    {
        var source = """
            using System;
            using System.Runtime.Versioning;
            using System.Xml;
            using Microsoft.SqlServer.Dts.Runtime;

            [assembly: TargetFramework(".NETFramework,Version=v4.7.2")]

            namespace Acme.Tasks
            {
                [DtsTask(DisplayName = "Acme Echo Custom Task", Description = "Pure-IL net472 custom task")]
                public sealed class EchoCustomTask : Task, IDTSComponentPersist
                {
                    private string _prefix = "DEFAULT";

                    public void LoadFromXML(XmlElement node, IDTSInfoEvents? infoEvents)
                    {
                        var attr = node.GetAttribute("Prefix");
                        if (!string.IsNullOrEmpty(attr)) _prefix = attr;
                    }

                    public void SaveToXML(XmlDocument doc, IDTSInfoEvents? infoEvents) { }

                    public override DTSExecResult Execute(
                        Connections connections,
                        VariableDispenser variableDispenser,
                        IDTSComponentEvents? componentEvents,
                        IDTSLogging? log,
                        object? transaction)
                    {
                        Variables? readVars = null;
                        variableDispenser.LockOneForRead("User::InputLabel", ref readVars);
                        var input = readVars!["User::InputLabel"].Value?.ToString() ?? "";
                        readVars.Unlock();

                        Variables? writeVars = null;
                        variableDispenser.LockOneForWrite("User::OutputMsg", ref writeVars);
                        writeVars!["User::OutputMsg"].Value = _prefix + ":" + input;
                        writeVars.Unlock();

                        var fireAgain = true;
                        componentEvents?.FireInformation(0, "EchoCustomTask", "AcmeEchoTask fired info: " + _prefix + ":" + input, null, 0, ref fireAgain);
                        return DTSExecResult.Success;
                    }
                }
            }
            """;
        var bytes = CompileToBytes("Acme.CustomTask", source, [.. refs.BaseRefs, refs.ManagedDtsRef]);
        File.WriteAllBytes(outputPath, bytes);
        return outputPath;
    }

    private static string EmitNet472TierAScriptDll(Net472CompileRefs refs, string outputPath)
    {
        var source = """
            using System;
            using System.Runtime.Versioning;
            using Microsoft.SqlServer.Dts.Tasks.ScriptTask;

            [assembly: TargetFramework(".NETFramework,Version=v4.7.2")]

            namespace ST_TierAPureIl
            {
                [SSISScriptTaskEntryPoint]
                public sealed class ScriptMain : VSTARTScriptObjectModelBase
                {
                    public void Main()
                    {
                        var seed = Convert.ToInt32(Dts.Variables["User::SeedNum"].Value);
                        var doubled = seed * 2;
                        Dts.Variables["User::TierAResult"].Value = doubled;
                        var fireAgain = false;
                        Dts.Events.FireInformation(10, "ScriptMain", "TierA computed " + doubled, null, 0, ref fireAgain);
                        if (fireAgain) Dts.Events.FireWarning(11, "ScriptMain", "TierA warning", null, 0);
                        if (seed < 0 && !Dts.Events.FireError(12, "ScriptMain", "TierA error", null, 0))
                            throw new InvalidOperationException("Unexpected stop");
                        Dts.TaskResult = (int)(seed < 0 ? ScriptResults.Failure : ScriptResults.Success);
                    }
                }
            }
            """;
        var bytes = CompileToBytes("Acme.TierAScript", source, [.. refs.BaseRefs, refs.ManagedDtsRef, refs.ScriptTaskRef]);
        File.WriteAllBytes(outputPath, bytes);
        return outputPath;
    }

    private static string EmitBadPInvokeDll(Net472CompileRefs refs, string outputPath)
    {
        var source = """
            using System.Runtime.InteropServices;
            using Microsoft.SqlServer.Dts.Runtime;

            public sealed class NativeTask : Task
            {
                [DllImport("kernel32.dll")]
                private static extern uint GetCurrentProcessId();
                public override DTSExecResult Execute(Connections c, VariableDispenser v, IDTSComponentEvents? e, IDTSLogging? l, object? t)
                {
                    _ = GetCurrentProcessId();
                    return DTSExecResult.Success;
                }
            }
            """;
        File.WriteAllBytes(outputPath, CompileToBytes("Bad.PInvoke", source, [.. refs.BaseRefs, refs.ManagedDtsRef]));
        return outputPath;
    }

    private static string EmitBadWinFormsDll(Net472CompileRefs refs, string outputPath)
    {
        var fakeWinForms = CompileToBytes(
            "System.Windows.Forms",
            "namespace System.Windows.Forms { public static class MessageBox { public static void Show(string s) {} } }",
            refs.BaseRefs);
        var source = """
            using Microsoft.SqlServer.Dts.Runtime;
            using System.Windows.Forms;

            public sealed class FormsTask : Task
            {
                public override DTSExecResult Execute(Connections c, VariableDispenser v, IDTSComponentEvents? e, IDTSLogging? l, object? t)
                {
                    MessageBox.Show("hi");
                    return DTSExecResult.Success;
                }
            }
            """;
        File.WriteAllBytes(outputPath, CompileToBytes("Bad.WinForms", source, [.. refs.BaseRefs, refs.ManagedDtsRef, MetadataReference.CreateFromImage(fakeWinForms)]));
        return outputPath;
    }

    private static string EmitBadRegistryDll(Net472CompileRefs refs, string outputPath)
    {
        var fakeReg = CompileToBytes(
            "Microsoft.Win32.Registry",
            "namespace Microsoft.Win32 { public static class Registry { public static object? GetValue(string k, string v, object? d) => d; } }",
            refs.BaseRefs);
        var source = """
            using Microsoft.SqlServer.Dts.Runtime;
            using Microsoft.Win32;

            public sealed class RegTask : Task
            {
                public override DTSExecResult Execute(Connections c, VariableDispenser v, IDTSComponentEvents? e, IDTSLogging? l, object? t)
                {
                    _ = Registry.GetValue("HKLM\\Software", "Test", null);
                    return DTSExecResult.Success;
                }
            }
            """;
        File.WriteAllBytes(outputPath, CompileToBytes("Bad.Registry", source, [.. refs.BaseRefs, refs.ManagedDtsRef, MetadataReference.CreateFromImage(fakeReg)]));
        return outputPath;
    }

    private static string EmitDynamicReflectionTaskDll(Net472CompileRefs refs, string outputPath)
    {
        var source = """
            using System;
            using Microsoft.SqlServer.Dts.Runtime;

            public sealed class DynReflTask : Task
            {
                public override DTSExecResult Execute(Connections c, VariableDispenser v, IDTSComponentEvents? e, IDTSLogging? l, object? t)
                {
                    var typ = Type.GetType("System.String");
                    return typ is not null ? DTSExecResult.Success : DTSExecResult.Failure;
                }
            }
            """;
        File.WriteAllBytes(outputPath, CompileToBytes("Warn.DynamicRefl", source, [.. refs.BaseRefs, refs.ManagedDtsRef]));
        return outputPath;
    }

    private static List<MetadataReference> CollectRuntimeReferences()
    {
        var tpa = (AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string ?? string.Empty)
            .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries);
        var wanted = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "System.Private.CoreLib.dll",
            "System.Runtime.dll",
            "System.Console.dll",
            "System.Collections.dll",
            "System.Collections.Concurrent.dll",
            "System.Threading.dll",
            "System.Xml.ReaderWriter.dll",
            "System.Xml.XmlDocument.dll",
            "System.Private.Xml.dll",
            "System.Runtime.InteropServices.dll",
            "netstandard.dll",
        };
        var refs = new List<MetadataReference>();
        foreach (var path in tpa)
        {
            if (wanted.Contains(Path.GetFileName(path)))
            {
                refs.Add(MetadataReference.CreateFromFile(path));
            }
        }
        return refs;
    }

    private static byte[] CompileToBytes(string assemblyName, string source, IReadOnlyList<MetadataReference> references)
    {
        var tree = CSharpSyntaxTree.ParseText(source);
        var compilation = CSharpCompilation.Create(
            assemblyName,
            [tree],
            references,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, nullableContextOptions: NullableContextOptions.Enable));
        using var ms = new MemoryStream();
        var emit = compilation.Emit(ms);
        if (!emit.Success)
        {
            var errors = string.Join("; ", emit.Diagnostics.Where(d => d.Severity == DiagnosticSeverity.Error).Select(d => d.ToString()));
            throw new InvalidOperationException($"Failed to emit test assembly '{assemblyName}': {errors}");
        }
        return ms.ToArray();
    }

    private static HashSet<string> ReadReferencedAssemblyNames(string dllPath)
    {
        using var fs = File.OpenRead(dllPath);
        using var pe = new PEReader(fs);
        var mr = pe.GetMetadataReader();
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var handle in mr.AssemblyReferences)
        {
            names.Add(mr.GetString(mr.GetAssemblyReference(handle).Name));
        }
        return names;
    }

    private static void TryDeleteDir(string path)
    {
        try
        {
            if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
        }
        catch
        {
            // Ignore cleanup lock races on Windows.
        }
    }
}
