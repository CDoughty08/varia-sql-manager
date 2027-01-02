using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Packaging;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.ScriptLangHost;

namespace Varia.Backend.Tests;

/// <summary>
/// Comprehensive offline checks for PR 6A: Linked Shared Scripts, Declared Binding Contracts,
/// Reference Tracking (<c>SharedScriptIndex</c>), <c>DetachToLocalCopy</c>, Tier A Task &amp;
/// Data Flow <c>ContractRow</c> marshaling, Tier B <c>[VariaGeneratedEntryPoint]</c> precedence,
/// Roslyn semantic contract diagnostics, and aligned self-contained Tier B binary limits.
/// </summary>
static class SsisLinkedScriptChecks
{
    public const string Argument = "--ssis-linked-scripts";

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-ssis-pr6a-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);

        try
        {
            RunSidecarAndManifestChecks(check);
            RunContractScannerAndWrapperChecks(check);
            RunMultiPackageStagingAndTierBPrecedenceChecks(check, tempRoot);
            RunSharedIndexAndDetachChecks(check, tempRoot);
            RunBinaryLimitSymmetryChecks(check);
            await RunRoslynContractDiagnosticChecksAsync(check);
            await RunBackendDispatcherRpcChecksAsync(check, tempRoot, json);
            await RunReviewFindingRegressionChecksAsync(check, tempRoot, json);
            RunLinkAndPromoteChecks(check, tempRoot);
            await RunRenamedComponentChecksAsync(check, tempRoot, json);
            await RunRenamedTaskChecksAsync(check, tempRoot, json);
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    private static void RunSidecarAndManifestChecks(Action<bool, string> check)
    {
        // 1. .varia.json SchemaVersion = 1 backward compat + additive optional fields.
        var legacyV1Json = """
            {
              "schemaVersion": 1,
              "packageName": "LegacyPkg",
              "seededFromDesignTime": false,
              "controlFlow": { "nodes": {}, "annotations": [] },
              "dataFlows": {},
              "eventHandlers": {},
              "scripts": {
                "Task1": {
                  "kind": "scriptTask",
                  "targetId": "Task1",
                  "projectName": "ST_11111111111111111111111111111111",
                  "sourcePath": "scripts/LegacyPkg/Task1"
                }
              }
            }
            """;
        var parsedLegacy = VariaLayoutSerializer.ParseJson(legacyV1Json);
        check(parsedLegacy.SchemaVersion == 1
            && parsedLegacy.Scripts["Task1"].IsLinked is null
            && parsedLegacy.Scripts["Task1"].VariableBindings is null
            && parsedLegacy.Scripts["Task1"].InputColumnBindings is null
            && parsedLegacy.Scripts["Task1"].OutputColumnBindings is null,
            "v1 .varia.json sidecar without Phase 6 fields parses cleanly");

        var linkedSidecar = new VariaLayoutSidecar { PackageName = "SalesLoad" };
        linkedSidecar.Scripts["{AAAA-1111}"] = new VariaScriptBinding(
            Kind: "scriptComponent",
            TargetId: "{AAAA-1111}",
            ProjectName: "SC_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            SourcePath: "shared-scripts/NormalizeEmail",
            Tier: "tierA",
            SyncBinaryToSourceDtsx: false,
            IsLinked: true,
            VariableBindings: new SortedDictionary<string, string>(StringComparer.Ordinal) { ["Domain"] = "$Project::DefaultDomain" },
            InputColumnBindings: new SortedDictionary<string, string>(StringComparer.Ordinal) { ["RawEmail"] = "CustomerEmail" },
            OutputColumnBindings: new SortedDictionary<string, string>(StringComparer.Ordinal) { ["CleanEmail"] = "NormalizedEmail" });

        var roundTrip = VariaLayoutSerializer.ParseJson(VariaLayoutSerializer.WriteJson(linkedSidecar));
        var rtBinding = roundTrip.Scripts["{AAAA-1111}"];
        check(roundTrip.SchemaVersion == 1
            && rtBinding.IsLinked == true
            && rtBinding.VariableBindings?["Domain"] == "$Project::DefaultDomain"
            && rtBinding.InputColumnBindings?["RawEmail"] == "CustomerEmail"
            && rtBinding.OutputColumnBindings?["CleanEmail"] == "NormalizedEmail",
            "additive linked binding fields round-trip under SchemaVersion = 1");

        // SsisPathGuard refuses traversal, .git, UNC, ADS, and reserved names in sourcePath.
        var badPaths = new[] { "../outside/Script", "shared-scripts/../../evil", ".git/hooks/script", @"\\evil\share\script", "shared-scripts/foo:ads", "shared-scripts/CON" };
        var allRejected = true;
        foreach (var bad in badPaths)
        {
            var badSidecar = new VariaLayoutSidecar { PackageName = "BadPkg" };
            badSidecar.Scripts["T1"] = new VariaScriptBinding("scriptTask", "T1", "ST_1234", bad, IsLinked: true);
            allRejected &= ExpectCoreError(() => VariaLayoutSerializer.WriteJson(badSidecar), SsisErrorCodes.PathViolation);
        }
        check(allRejected, "VariaLayoutSerializer enforces SsisPathGuard on linked sourcePath (traversal/.git/UNC/ADS/reserved)");

        // 2. Nullable VstaProjectName allowed ONLY when IsShared == true.
        var sharedManifestJson = """
            {
              "schemaVersion": 1,
              "kind": "scriptTask",
              "isShared": true,
              "language": "CSharp",
              "tier": "tierA"
            }
            """;
        var sharedManifest = SsisScriptManifestSerializer.Parse(sharedManifestJson);
        check(sharedManifest.IsShared && sharedManifest.VstaProjectName is null,
            "SsisScriptManifest allows null VstaProjectName when IsShared == true");

        var localMissingVstaJson = """
            {
              "schemaVersion": 1,
              "kind": "scriptTask",
              "isShared": false,
              "language": "CSharp",
              "tier": "tierA"
            }
            """;
        check(ExpectCoreError(() => SsisScriptManifestSerializer.Parse(localMissingVstaJson), SsisErrorCodes.ScriptFormatError),
            "SsisScriptManifest rejects null VstaProjectName when IsShared == false");

        var serializedShared = SsisScriptManifestSerializer.Write(new SsisScriptManifest
        {
            Kind = "scriptTask",
            IsShared = true,
            VstaProjectName = null,
            TargetServerVersion = null,
        });
        check(!serializedShared.Contains("vstaProjectName", StringComparison.OrdinalIgnoreCase)
            && !serializedShared.Contains("targetServerVersion", StringComparison.OrdinalIgnoreCase),
            "shared varia.script.json omits package-specific vstaProjectName and targetServerVersion");
    }

    private static void RunContractScannerAndWrapperChecks(Action<bool, string> check)
    {
        var taskSource = """
            using Varia.Ssis.Contracts;

            namespace Varia.SharedScripts.AuditLogger
            {
                public sealed class AuditLoggerTask
                {
                    [SsisInput("BatchId", Required = true)]
                    public int BatchId { get; set; }

                    [SsisInput(Required = false)]
                    public string Prefix { get; set; } = "ETL";

                    [SsisOutput("AuditSummary")]
                    public string AuditSummary { get; set; } = string.Empty;

                    public bool Execute()
                    {
                        AuditSummary = Prefix + ":" + BatchId;
                        return true;
                    }
                }
            }
            """;
        var taskManifest = new SsisScriptManifest { Kind = "scriptTask", IsShared = true, VstaProjectName = null, TargetServerVersion = null };
        var scannedTask = ScriptContractScanner.Scan(taskManifest, [new SsisScriptSourceItem("AuditLoggerTask.cs", taskSource)]);
        check(scannedTask.Diagnostics.Count == 0
            && scannedTask.DeclaringNamespace == "Varia.SharedScripts.AuditLogger"
            && scannedTask.DeclaringClassName == "AuditLoggerTask"
            && scannedTask.EntryKind == ScriptContractEntryKind.AttributeScriptTask
            && scannedTask.EntryMethodReturnType == "bool"
            && scannedTask.Contract.Inputs.Count == 2
            && scannedTask.Contract.Outputs.Count == 1,
            "ScriptContractScanner extracts namespace, class, Execute() return type, and [SsisInput]/[SsisOutput] slots");

        // Binding validation catches missing required slots and accepts valid bindings.
        var emptyBindingDiags = ScriptContractScanner.ValidateBindings(scannedTask.Contract, binding: null);
        check(emptyBindingDiags.Any(d => d.Code == "VARIA_BINDING_001" && d.SlotName == "BatchId")
            && emptyBindingDiags.Any(d => d.Code == "VARIA_BINDING_003" && d.SlotName == "AuditSummary")
            && !emptyBindingDiags.Any(d => d.SlotName == "Prefix"),
            "ScriptContractScanner.ValidateBindings flags missing required slots and permits optional slots");

        var taskBinding = new VariaScriptBinding(
            Kind: "scriptTask",
            TargetId: "{T1}",
            ProjectName: "ST_11111111111111111111111111111111",
            SourcePath: "shared-scripts/AuditLogger",
            IsLinked: true,
            VariableBindings: new SortedDictionary<string, string>(StringComparer.Ordinal)
            {
                ["BatchId"] = "User::RunBatchId",
                ["AuditSummary"] = "User::LastAuditSummary",
            });
        var validBindingDiags = ScriptContractScanner.ValidateBindings(
            scannedTask.Contract,
            taskBinding,
            availableVariables: ["User::RunBatchId", "User::LastAuditSummary"]);
        check(validBindingDiags.Count == 0, "ScriptContractScanner.ValidateBindings passes with all required variables bound");

        // Deterministic binding hash changes when any binding changes.
        var hash1 = ScriptContractScanner.ComputeBindingHash(taskBinding);
        var hash2 = ScriptContractScanner.ComputeBindingHash(taskBinding with
        {
            VariableBindings = new SortedDictionary<string, string>(StringComparer.Ordinal)
            {
                ["BatchId"] = "User::OtherBatchId",
                ["AuditSummary"] = "User::LastAuditSummary",
            }
        });
        check(hash1.Length == 64 && hash1 != hash2, "ScriptContractScanner.ComputeBindingHash is deterministic and sensitive to binding edits");

        // Tier A Script Task ContractAdapter.g.cs
        var taskAdapter = WrapperGenerator.GenerateTierAScriptTaskContractAdapter(scannedTask, "ST_11111111111111111111111111111111", taskBinding);
        check(taskAdapter.RelativePath == "ContractAdapter.g.cs"
            && taskAdapter.Content.Contains("namespace ST_11111111111111111111111111111111", StringComparison.Ordinal)
            && taskAdapter.Content.Contains("new global::Varia.SharedScripts.AuditLogger.AuditLoggerTask()", StringComparison.Ordinal)
            && taskAdapter.Content.Contains("Dts.Variables[\"User::RunBatchId\"].Value", StringComparison.Ordinal)
            && taskAdapter.Content.Contains("Dts.Variables[\"User::LastAuditSummary\"].Value = impl.AuditSummary", StringComparison.Ordinal)
            && taskAdapter.Content.Contains("impl.Execute()", StringComparison.Ordinal),
            "WrapperGenerator emits Tier A Script Task ContractAdapter.g.cs marshaling Dts.Variables <-> [SsisInput]/[SsisOutput]");

        // Tier A Data Flow Script Component ContractRow + ContractAdapter.g.cs
        var compSource = """
            using Varia.Ssis.Contracts;

            namespace Varia.SharedScripts.NormalizeEmail
            {
                public sealed class EmailNormalizer
                {
                    [SsisInput("DefaultDomain")]
                    public string DefaultDomain { get; set; } = "example.com";

                    [InputColumn("RawEmail")]
                    public string RawEmail { get; set; } = string.Empty;

                    [OutputColumn("CleanEmail")]
                    public string CleanEmail { get; set; } = string.Empty;

                    public void ProcessRow(ContractRow row)
                    {
                        if (row.RawEmail_IsNull)
                        {
                            row.CleanEmail_IsNull = true;
                            return;
                        }
                        row.CleanEmail = row.RawEmail.Trim().ToLowerInvariant();
                        row.CleanEmail_IsNull = false;
                    }
                }
            }
            """;
        var compManifest = new SsisScriptManifest { Kind = "scriptComponent", IsShared = true, VstaProjectName = null, TargetServerVersion = null };
        var scannedComp = ScriptContractScanner.Scan(compManifest, [new SsisScriptSourceItem("EmailNormalizer.cs", compSource)]);
        var dtsxComp = BuildSampleScriptComponent("SC_22222222222222222222222222222222", "CustomerEmail", "101", "NormalizedEmail", "202");
        var compBinding = new VariaScriptBinding(
            Kind: "scriptComponent",
            TargetId: dtsxComp.RefId,
            ProjectName: "SC_22222222222222222222222222222222",
            SourcePath: "shared-scripts/NormalizeEmail",
            IsLinked: true,
            VariableBindings: new SortedDictionary<string, string>(StringComparer.Ordinal) { ["DefaultDomain"] = "$Project::Domain" },
            InputColumnBindings: new SortedDictionary<string, string>(StringComparer.Ordinal) { ["RawEmail"] = "101" },
            OutputColumnBindings: new SortedDictionary<string, string>(StringComparer.Ordinal) { ["CleanEmail"] = "NormalizedEmail" });

        var compAdapter = WrapperGenerator.GenerateTierAScriptComponentContractAdapter(scannedComp, dtsxComp, "SC_22222222222222222222222222222222", compBinding);
        check(compAdapter.Content.Contains("namespace Varia.SharedScripts.NormalizeEmail", StringComparison.Ordinal)
            && compAdapter.Content.Contains("public sealed class ContractRow", StringComparison.Ordinal)
            && compAdapter.Content.Contains("public string RawEmail { get; set; }", StringComparison.Ordinal)
            && compAdapter.Content.Contains("public bool RawEmail_IsNull { get; set; }", StringComparison.Ordinal)
            && compAdapter.Content.Contains("public string CleanEmail { get; set; }", StringComparison.Ordinal)
            && compAdapter.Content.Contains("public bool CleanEmail_IsNull { get; set; }", StringComparison.Ordinal)
            && compAdapter.Content.Contains("namespace SC_22222222222222222222222222222222", StringComparison.Ordinal)
            && compAdapter.Content.Contains("public class ScriptMain : UserComponent", StringComparison.Ordinal)
            && compAdapter.Content.Contains("Row.CustomerEmail", StringComparison.Ordinal)
            && compAdapter.Content.Contains("Row.NormalizedEmail", StringComparison.Ordinal)
            && compAdapter.Content.Contains("_impl.ProcessRow(contractRow)", StringComparison.Ordinal),
            "WrapperGenerator emits Tier A Data Flow portable ContractRow + UserComponent ContractAdapter.g.cs (marshaling lineageId & column name)");

        // Invalid attribute declarations produce structured static diagnostics.
        var invalidSource = """
            namespace Varia.SharedScripts.Bad
            {
                public sealed class BadScript
                {
                    [SsisInput]
                    public static string StaticProp { get; set; } = "";
                    [SsisInput]
                    public string NoSetter { get; } = "";
                    [SsisOutput]
                    public string NoGetter { set { } }
                    [SsisInput("Dup")]
                    public string A { get; set; } = "";
                    [SsisInput("Dup")]
                    public string B { get; set; } = "";
                }
            }
            """;
        var badScan = ScriptContractScanner.Scan(taskManifest, [new SsisScriptSourceItem("BadScript.cs", invalidSource)]);
        check(badScan.Diagnostics.Any(d => d.Code == "VARIA_CONTRACT_001")
            && badScan.Diagnostics.Any(d => d.Code == "VARIA_CONTRACT_002")
            && badScan.Diagnostics.Any(d => d.Code == "VARIA_CONTRACT_003")
            && badScan.Diagnostics.Any(d => d.Code == "VARIA_CONTRACT_004"),
            "ScriptContractScanner reports VARIA_CONTRACT_001..004 for static, missing-setter, missing-getter, and duplicate slots");
    }

    private static void RunMultiPackageStagingAndTierBPrecedenceChecks(Action<bool, string> check, string tempRoot)
    {
        var solRoot = Path.Combine(tempRoot, "multi-stage-sol");
        var stagingRoot = Path.Combine(solRoot, ".varia", "build-staging");
        var sharedDir = Path.Combine(solRoot, "shared-scripts", "SharedAudit");
        Directory.CreateDirectory(sharedDir);
        Directory.CreateDirectory(stagingRoot);

        // Drop a stray package-specific *.g.cs inside shared-scripts/ to verify stagers skip it!
        File.WriteAllText(Path.Combine(sharedDir, "StaleWrapper.g.cs"), "// STRAY_GENERATED_MARKER\n", Utf8NoBom);
        File.WriteAllText(Path.Combine(sharedDir, "SharedAuditTask.cs"), """
            using Varia.Ssis.Contracts;

            namespace Varia.SharedScripts.SharedAudit
            {
                public sealed class SharedAuditTask
                {
                    [SsisInput("RunId")]
                    public int RunId { get; set; }

                    [SsisOutput("StatusText")]
                    public string StatusText { get; set; } = string.Empty;

                    public void Execute() { StatusText = "OK:" + RunId; }
                }
            }
            """, Utf8NoBom);
        File.WriteAllText(Path.Combine(sharedDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(new SsisScriptManifest
        {
            Kind = "scriptTask",
            IsShared = true,
            VstaProjectName = null,
            TargetServerVersion = null,
            Tier = "tierA",
        }), Utf8NoBom);

        // Stage 2 tasks in the SAME package with distinct ST_* VstaProjectNames & distinct bindings.
        var bindingA = new VariaScriptBinding("scriptTask", "{TASK-A}", "ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "shared-scripts/SharedAudit", IsLinked: true,
            VariableBindings: new SortedDictionary<string, string>(StringComparer.Ordinal) { ["RunId"] = "User::BatchA", ["StatusText"] = "User::OutA" });
        var bindingB = new VariaScriptBinding("scriptTask", "{TASK-B}", "ST_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "shared-scripts/SharedAudit", IsLinked: true,
            VariableBindings: new SortedDictionary<string, string>(StringComparer.Ordinal) { ["RunId"] = "User::BatchB", ["StatusText"] = "User::OutB" });

        var refOpts = new SsisReferenceDiscoveryOptions(AllowSyntheticStubs: false, SearchLocalWindowsSql: false);
        var stagedA = TierAProjectStager.Stage(new TierAStagingRequest(
            solRoot, stagingRoot, "shared-scripts/SharedAudit", SsisTargetServerVersion.SqlServer2019,
            ReferenceOptions: refOpts, VstaProjectNameOverride: "ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            TargetServerVersionOverride: SsisTargetServerVersion.SqlServer2019, ScriptBinding: bindingA));
        var stagedB = TierAProjectStager.Stage(new TierAStagingRequest(
            solRoot, stagingRoot, "shared-scripts/SharedAudit", SsisTargetServerVersion.SqlServer2025,
            ReferenceOptions: refOpts, VstaProjectNameOverride: "ST_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            TargetServerVersionOverride: SsisTargetServerVersion.SqlServer2025, ScriptBinding: bindingB));

        var adapterA = File.ReadAllText(Path.Combine(stagedA.StagingDir, "src", "ContractAdapter.g.cs"), Utf8NoBom);
        var adapterB = File.ReadAllText(Path.Combine(stagedB.StagingDir, "src", "ContractAdapter.g.cs"), Utf8NoBom);

        check(stagedA.VstaProjectName == "ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            && stagedB.VstaProjectName == "ST_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
            && stagedA.TargetBand == "15.0"
            && stagedB.TargetBand == "17.0"
            && !File.Exists(Path.Combine(stagedA.StagingDir, "src", "StaleWrapper.g.cs"))
            && !File.Exists(Path.Combine(stagedB.StagingDir, "src", "StaleWrapper.g.cs"))
            && adapterA.Contains("User::BatchA", StringComparison.Ordinal)
            && adapterB.Contains("User::BatchB", StringComparison.Ordinal)
            && !adapterA.Contains("User::BatchB", StringComparison.Ordinal),
            "TierAProjectStager stages 2 tasks across 15.0/17.0 bands with isolated VstaProjectNames, bindings, and skips stray *.g.cs");

        // Tier B staging: emits ContractAdapter.g.cs with [VariaGeneratedEntryPoint] and ProxyEntryPoint.g.cs precedence!
        var fakeSdkDir = Path.Combine(tempRoot, "fake-sdk");
        Directory.CreateDirectory(fakeSdkDir);
        File.WriteAllBytes(Path.Combine(fakeSdkDir, TierBProjectStager.SdkPackageFileName), [0x50, 0x4B, 0x05, 0x06]);
        File.WriteAllBytes(Path.Combine(fakeSdkDir, TierBProjectStager.ProxyShimFileName), [0x4D, 0x5A]);

        var sharedTierBDir = Path.Combine(solRoot, "shared-scripts", "SharedTierBTask");
        Directory.CreateDirectory(sharedTierBDir);
        File.WriteAllText(Path.Combine(sharedTierBDir, "Stray.g.cs"), "// STRAY\n", Utf8NoBom);
        File.WriteAllText(Path.Combine(sharedTierBDir, "MySharedTask.cs"), """
            using Varia.Ssis.ScriptSdk;

            namespace Varia.SharedScripts.SharedTierBTask
            {
                public sealed class MySharedTask : VariaScriptTask
                {
                    public override ScriptTaskResult Execute(SsisTaskContext context) => ScriptTaskResult.Success;
                }
            }
            """, Utf8NoBom);
        File.WriteAllText(Path.Combine(sharedTierBDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(new SsisScriptManifest
        {
            Kind = "scriptTask",
            IsShared = true,
            VstaProjectName = null,
            TargetServerVersion = null,
            Tier = "tierB",
            Contract = new SsisScriptContract
            {
                Inputs = { new ScriptContractSlot("InputBatch", "int", true) },
                Outputs = { new ScriptContractSlot("ResultMsg", "string", true) },
            },
        }), Utf8NoBom);

        var bindingTierB = new VariaScriptBinding("scriptTask", "{TB-1}", "ST_cccccccccccccccccccccccccccccccc", "shared-scripts/SharedTierBTask", Tier: "tierB", IsLinked: true,
            VariableBindings: new SortedDictionary<string, string>(StringComparer.Ordinal) { ["InputBatch"] = "User::PkgBatch", ["ResultMsg"] = "User::PkgMsg" });

        var stagedTierB = TierBProjectStager.Stage(new TierBStagingRequest(
            solRoot, stagingRoot, "shared-scripts/SharedTierBTask", SsisTargetServerVersion.SqlServer2022,
            BundledSdkDir: fakeSdkDir, ReferenceOptions: refOpts,
            VstaProjectNameOverride: "ST_cccccccccccccccccccccccccccccccc", ScriptBinding: bindingTierB));

        var proxyEntryCode = File.ReadAllText(Path.Combine(stagedTierB.StagingDir, "worker", "src", "ProxyEntryPoint.g.cs"), Utf8NoBom);
        var tierBAdapterCode = File.ReadAllText(Path.Combine(stagedTierB.StagingDir, "worker", "src", "ContractAdapter.g.cs"), Utf8NoBom);
        var tierBShimCode = File.ReadAllText(Path.Combine(stagedTierB.StagingDir, "shim", "src", "ScriptMain.g.cs"), Utf8NoBom);

        check(!File.Exists(Path.Combine(stagedTierB.StagingDir, "worker", "src", "Stray.g.cs"))
            && tierBAdapterCode.Contains("[VariaGeneratedEntryPoint]", StringComparison.Ordinal)
            && tierBAdapterCode.Contains("VariaContractTaskAdapter : VariaScriptTask", StringComparison.Ordinal)
            && tierBAdapterCode.Contains("[\"InputBatch\"] = \"User::PkgBatch\"", StringComparison.Ordinal)
            && proxyEntryCode.Contains("HasGeneratedEntryPointAttribute", StringComparison.Ordinal)
            && proxyEntryCode.Contains("VariaGeneratedEntryPointAttribute", StringComparison.Ordinal)
            && proxyEntryCode.Contains("OrderBy(t => t.FullName, StringComparer.Ordinal)", StringComparison.Ordinal)
            && tierBShimCode.Contains("User::PkgBatch", StringComparison.Ordinal),
            "TierBProjectStager emits [VariaGeneratedEntryPoint] ContractAdapter.g.cs, deterministic precedence in ProxyEntryPoint.g.cs, and skips stray *.g.cs");
    }

    private static void RunSharedIndexAndDetachChecks(Action<bool, string> check, string tempRoot)
    {
        var solRoot = Path.Combine(tempRoot, "index-detach-sol");
        var projADir = Path.Combine(solRoot, "ProjectA");
        var projBDir = Path.Combine(solRoot, "ProjectB");
        var sharedDir = Path.Combine(solRoot, "shared-scripts", "CommonHash");
        Directory.CreateDirectory(projADir);
        Directory.CreateDirectory(projBDir);
        Directory.CreateDirectory(sharedDir);

        File.WriteAllText(Path.Combine(sharedDir, "CommonHashTask.cs"), """
            using Varia.Ssis.Contracts;
            namespace Varia.SharedScripts.CommonHash
            {
                public sealed class CommonHashTask
                {
                    [SsisInput("Seed")] public string Seed { get; set; } = "";
                    [SsisOutput("Hash")] public string Hash { get; set; } = "";
                    public void Execute() { Hash = Seed; }
                }
            }
            """, Utf8NoBom);
        var sharedManifestPath = Path.Combine(sharedDir, SsisScriptManifest.FileName);
        var originalManifestText = SsisScriptManifestSerializer.Write(new SsisScriptManifest
        {
            Kind = "scriptTask",
            IsShared = true,
            VstaProjectName = null,
            TargetServerVersion = null,
            Tier = "tierA",
        });
        File.WriteAllText(sharedManifestPath, originalManifestText, Utf8NoBom);

        // Extract from Package1 in ProjectA into shared-scripts/CommonHash -> MUST NOT write *.g.cs or mutate shared varia.script.json!
        var pkg1 = BuildSampleScriptTaskPackage("Pkg1", "{PKG1-TASK1}", "ST_11111111111111111111111111111111");
        var pkg1Path = Path.Combine(projADir, "Pkg1.dtsx");
        File.WriteAllText(pkg1Path, DtsxSerializer.Write(pkg1, DtsxSaveMode.CleanGit), Utf8NoBom);

        var extractRes = ExternalizedScriptStore.ExtractToExternalFolder(
            solRoot, pkg1Path, pkg1, "{PKG1-TASK1}", SsisTargetServerVersion.SqlServer2022,
            explicitSourcePath: "shared-scripts/CommonHash", stripSourceBinaries: true);
        var sharedFilesAfterExtract = Directory.GetFiles(sharedDir, "*.g.cs", SearchOption.AllDirectories);
        var manifestAfterExtract = File.ReadAllText(sharedManifestPath, Utf8NoBom);

        check(extractRes.SourcePath == "shared-scripts/CommonHash"
            && sharedFilesAfterExtract.Length == 0
            && manifestAfterExtract == originalManifestText,
            "ExtractToExternalFolder keeps shared-scripts/<Name>/ free of *.g.cs and preserves shared varia.script.json");

        // Link Pkg2 (ProjectA) and Pkg3 (ProjectB) to the same shared script -> 3 packages across 2 projects!
        var pkg2 = BuildSampleScriptTaskPackage("Pkg2", "{PKG2-TASK1}", "ST_22222222222222222222222222222222");
        var pkg2Path = Path.Combine(projADir, "Pkg2.dtsx");
        File.WriteAllText(pkg2Path, DtsxSerializer.Write(pkg2, DtsxSaveMode.CleanGit), Utf8NoBom);
        ExternalizedScriptStore.UpdateScriptBindings(solRoot, pkg2Path, pkg2, "{PKG2-TASK1}",
            variableBindings: new Dictionary<string, string> { ["Seed"] = "User::S2" },
            isLinked: true, explicitSourcePath: "shared-scripts/CommonHash");

        var pkg3 = BuildSampleScriptTaskPackage("Pkg3", "{PKG3-TASK1}", "ST_33333333333333333333333333333333");
        var pkg3Path = Path.Combine(projBDir, "Pkg3.dtsx");
        File.WriteAllText(pkg3Path, DtsxSerializer.Write(pkg3, DtsxSaveMode.CleanGit), Utf8NoBom);
        ExternalizedScriptStore.UpdateScriptBindings(solRoot, pkg3Path, pkg3, "{PKG3-TASK1}",
            variableBindings: new Dictionary<string, string> { ["Seed"] = "User::S3" },
            isLinked: true, explicitSourcePath: "shared-scripts/CommonHash");

        var index = SharedScriptIndex.Build(solRoot, [
            new SharedScriptProjectDescriptor("proj-a", "ProjectA", projADir),
            new SharedScriptProjectDescriptor("proj-b", "ProjectB", projBDir),
        ]);
        var entry = index.SharedScripts.FirstOrDefault(s => s.SourcePath == "shared-scripts/CommonHash");
        check(entry is not null
            && entry.PackageCount == 3
            && entry.ProjectCount == 2
            && entry.UsageSummary == "Used by 3 packages across 2 projects"
            && entry.Usages.Count == 3
            && entry.Contract.Inputs.Any(i => i.Name == "Seed")
            && entry.Contract.Outputs.Any(o => o.Name == "Hash"),
            "SharedScriptIndex computes 'Used by 3 packages across 2 projects' with scanned contract & usages");

        // Detach Pkg1 to local copy -> collision-safe copy, fresh VSTAProjectName, local varia.script.json, Pkg2 & Pkg3 untouched!
        var detached1 = ExternalizedScriptStore.DetachToLocalCopy(solRoot, pkg1Path, pkg1, "{PKG1-TASK1}", SsisTargetServerVersion.SqlServer2022);
        var localDir1 = Path.Combine(solRoot, detached1.NewSourcePath.Replace('/', Path.DirectorySeparatorChar));
        var localManifest1 = SsisScriptManifestSerializer.Parse(File.ReadAllText(Path.Combine(localDir1, SsisScriptManifest.FileName), Utf8NoBom));
        var pkg1SidecarAfter = VariaLayoutSerializer.LoadOrSeedFile(solRoot, pkg1Path, pkg1);
        var pkg1BindingAfter = pkg1SidecarAfter.Scripts["{PKG1-TASK1}"];

        // Verify collision safety if target folder already exists by re-linking Pkg1 and detaching again!
        var indexAfterDetach = SharedScriptIndex.Build(solRoot, [
            new SharedScriptProjectDescriptor("proj-a", "ProjectA", projADir),
            new SharedScriptProjectDescriptor("proj-b", "ProjectB", projBDir),
        ]);
        var entryAfterDetach = indexAfterDetach.SharedScripts.First(s => s.SourcePath == "shared-scripts/CommonHash");

        check(detached1.PreviousSourcePath == "shared-scripts/CommonHash"
            && detached1.NewSourcePath.StartsWith("scripts/Pkg1/", StringComparison.Ordinal)
            && detached1.NewVstaProjectName.StartsWith("ST_", StringComparison.Ordinal)
            && detached1.NewVstaProjectName != "ST_11111111111111111111111111111111"
            && !localManifest1.IsShared
            && localManifest1.VstaProjectName == detached1.NewVstaProjectName
            && localManifest1.TargetServerVersion == "SQLServer2022"
            && File.Exists(Path.Combine(localDir1, "DtsVariables.g.cs"))
            && File.Exists(Path.Combine(localDir1, "CommonHashTask.cs"))
            && pkg1BindingAfter.IsLinked == false
            && pkg1BindingAfter.SourcePath == detached1.NewSourcePath
            && File.ReadAllText(sharedManifestPath, Utf8NoBom) == originalManifestText
            && entryAfterDetach.PackageCount == 2
            && entryAfterDetach.ProjectCount == 2
            && entryAfterDetach.UsageSummary == "Used by 2 packages across 2 projects",
            "DetachToLocalCopy creates local copy with fresh VSTAProjectName, clears IsLinked, and leaves shared folder & other packages untouched");

        // Collision-safe second detach into same package/task name produces _2 suffix!
        ExternalizedScriptStore.UpdateScriptBindings(solRoot, pkg1Path, pkg1, "{PKG1-TASK1}", isLinked: true, explicitSourcePath: "shared-scripts/CommonHash");
        var detached2 = ExternalizedScriptStore.DetachToLocalCopy(solRoot, pkg1Path, pkg1, "{PKG1-TASK1}", SsisTargetServerVersion.SqlServer2022);
        check(detached2.NewSourcePath != detached1.NewSourcePath && detached2.NewSourcePath.EndsWith("_2", StringComparison.Ordinal),
            "DetachToLocalCopy allocates collision-safe unique folder suffix (_2) when default folder exists");
    }

    private static void RunBinaryLimitSymmetryChecks(Action<bool, string> check)
    {
        check(SsisScriptLimits.MaxSelfContainedBinaryBytes == 128 * 1024 * 1024
            && SsisScriptLimits.MaxTotalBinaryBytes == 192L * 1024 * 1024
            && IspacLimits.MaxSingleEntryBytes == 256L * 1024 * 1024
            && IspacLimits.MaxUncompressedBytes == 256L * 1024 * 1024
            && SsisPasswordCryptoProvider.MaxCiphertextBytes == 256 * 1024 * 1024
            && SsisPasswordCryptoProvider.MaxIspacSingleEntryBytes == 256L * 1024 * 1024
            && SsisPasswordCryptoProvider.MaxIspacTotalUncompressedBytes == 256L * 1024 * 1024
            && IspacLimits.LargePackageXmlLimits.MaxCharacters == 256L * 1024 * 1024,
            "self-contained Tier B binary limits aligned end-to-end (128 MiB worker / 192 MiB total / 256 MiB ispac & crypto)");

        // Verify ScriptTaskProjectCodec & ScriptComponentCodec accept > 32 MiB binary (up to 128 MiB) on write & read.
        var payload34Mib = new byte[34 * 1024 * 1024];
        payload34Mib[0] = 0x4D;
        payload34Mib[1] = 0x5A;
        var stProj = new ScriptTaskProject { ProjectName = "ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
        stProj.BinaryItems.Add(new SsisScriptBinaryItem("ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.Worker.exe", payload34Mib));
        var stEl = ScriptTaskProjectCodec.ToElement(stProj, includeBinaries: true);
        var stRoundTrip = ScriptTaskProjectCodec.ReadElement(stEl);
        check(stRoundTrip.BinaryItems.Count == 1 && stRoundTrip.BinaryItems[0].Bytes.Length == payload34Mib.Length,
            "ScriptTaskProjectCodec round-trips >32 MiB self-contained Tier B binary under 128 MiB / 192 MiB caps");
    }

    private static async Task RunRoslynContractDiagnosticChecksAsync(Action<bool, string> check)
    {
        using var engine = new ScriptLangWorkspaceEngine(defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);
        var attrsFile = WrapperGenerator.GenerateContractAttributes();
        var badSource = """
            using Varia.Ssis.Contracts;

            namespace Varia.SharedScripts.BadRoslyn
            {
                public sealed class BadRoslynTask
                {
                    [SsisInput]
                    public static string BadStatic { get; set; } = "";

                    [SsisInput]
                    public string ReadOnlyInput { get; } = "";

                    [SsisOutput]
                    public string WriteOnlyOutput { set { } }

                    [SsisInput("SameSlot")]
                    public string First { get; set; } = "";

                    [SsisInput("SameSlot")]
                    public string Second { get; set; } = "";
                }
            }
            """;

        var opened = await engine.OpenSessionAsync(new ScriptLangOpenSessionRequest(
            ProjectName: "BadRoslyn",
            TargetFramework: "net472",
            Tier: "tierA",
            TargetServerVersion: "SQLServer2022",
            Files:
            [
                new ScriptLangFileInput(attrsFile.RelativePath, attrsFile.Content, ReadOnly: true),
                new ScriptLangFileInput("BadRoslynTask.cs", badSource, ReadOnly: false),
            ]));

        var diags = await engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(opened.SessionId));
        var ids = diags.Items.Select(d => d.Id).ToHashSet(StringComparer.Ordinal);
        check(ids.Contains("VARIA_CONTRACT_001")
            && ids.Contains("VARIA_CONTRACT_002")
            && ids.Contains("VARIA_CONTRACT_003")
            && ids.Contains("VARIA_CONTRACT_004")
            && ids.Contains("VARIA_CONTRACT_005"),
            "ScriptLangWorkspaceEngine emits Roslyn semantic contract diagnostics VARIA_CONTRACT_001..005");

        // Clean valid shared script produces 0 VARIA_CONTRACT_* diagnostics.
        var goodSource = """
            using Varia.Ssis.Contracts;

            namespace Varia.SharedScripts.GoodRoslyn
            {
                public sealed class GoodRoslynTask
                {
                    [SsisInput("BatchId")]
                    public int BatchId { get; set; }

                    [SsisOutput("Summary")]
                    public string Summary { get; set; } = "";

                    public void Execute() { Summary = BatchId.ToString(); }
                }
            }
            """;
        var update = await engine.UpdateDocumentAsync(new ScriptLangUpdateDocumentRequest(opened.SessionId, "primary", "BadRoslynTask.cs", goodSource));
        var cleanDiags = await engine.GetDiagnosticsAsync(new ScriptLangDiagnosticsRequest(opened.SessionId));
        check(update.Version >= 2 && !cleanDiags.Items.Any(d => d.Id.StartsWith("VARIA_CONTRACT_", StringComparison.Ordinal)),
            "ScriptLangWorkspaceEngine clears VARIA_CONTRACT_* diagnostics on valid shared contract");
    }

    private static async Task RunBackendDispatcherRpcChecksAsync(Action<bool, string> check, string tempRoot, JsonSerializerOptions json)
    {
        var solRoot = Path.Combine(tempRoot, "rpc-sol");
        var projDir = Path.Combine(solRoot, "EtlProj");
        var sharedDir = Path.Combine(solRoot, "shared-scripts", "SharedRpcTask");
        Directory.CreateDirectory(projDir);
        Directory.CreateDirectory(sharedDir);

        File.WriteAllText(Path.Combine(sharedDir, "SharedRpcTask.cs"), """
            using Varia.Ssis.Contracts;
            namespace Varia.SharedScripts.SharedRpcTask
            {
                public sealed class SharedRpcTask
                {
                    [SsisInput("Env")] public string Env { get; set; } = "";
                    [SsisOutput("Ack")] public string Ack { get; set; } = "";
                    public void Execute() { Ack = Env; }
                }
            }
            """, Utf8NoBom);
        File.WriteAllText(Path.Combine(sharedDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(new SsisScriptManifest
        {
            Kind = "scriptTask",
            IsShared = true,
            VstaProjectName = null,
            TargetServerVersion = null,
        }), Utf8NoBom);

        var pkg = BuildSampleScriptTaskPackage("RpcPkg", "{RPC-TASK}", "ST_dddddddddddddddddddddddddddddddd");
        pkg.Variables.Add(new DtsxVariable { Namespace = "User", ObjectName = "TargetEnv", DataType = 8, Value = "Prod" });
        pkg.Variables.Add(new DtsxVariable { Namespace = "User", ObjectName = "ResultAck", DataType = 8, Value = "" });
        var pkgPath = Path.Combine(projDir, "RpcPkg.dtsx");
        File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);

        using var dispatcher = new SsisStudioDispatcher();

        // 1. updateBindings
        var updateParams = JsonSerializer.SerializeToElement(new
        {
            rootPath = solRoot,
            packagePath = pkgPath,
            targetId = "{RPC-TASK}",
            variableBindings = new Dictionary<string, string> { ["Env"] = "User::TargetEnv", ["Ack"] = "User::ResultAck" },
            isLinked = true,
            sourcePath = "shared-scripts/SharedRpcTask",
        }, json);
        var updateRes = (SsisStudioScriptsUpdateBindingsResult)await dispatcher.DispatchAsync("ssisStudio.scripts.updateBindings", updateParams, json, CancellationToken.None);
        check(updateRes.IsLinked && updateRes.VariableBindings["Env"] == "User::TargetEnv" && updateRes.Diagnostics.Count == 0,
            "ssisStudio.scripts.updateBindings persists bindings and validates cleanly");

        // 2. scanContract
        var scanParams = JsonSerializer.SerializeToElement(new
        {
            rootPath = solRoot,
            sourcePath = "shared-scripts/SharedRpcTask",
            packagePath = pkgPath,
            targetId = "{RPC-TASK}",
        }, json);
        var scanRes = (SsisStudioScriptsScanContractResult)await dispatcher.DispatchAsync("ssisStudio.scripts.scanContract", scanParams, json, CancellationToken.None);
        check(scanRes.IsShared
            && scanRes.Contract.Inputs.Count == 1
            && scanRes.Contract.Outputs.Count == 1
            && scanRes.AvailableVariables.Contains("User::TargetEnv")
            && scanRes.Diagnostics.Count == 0,
            "ssisStudio.scripts.scanContract returns contract slots, bindings, available variables, and 0 diagnostics");

        // 3. indexShared
        var indexParams = JsonSerializer.SerializeToElement(new
        {
            rootPath = solRoot,
            projects = new[] { new { projectId = "p1", projectName = "EtlProj", projectDirectoryPath = projDir } },
        }, json);
        var indexRes = (SsisStudioScriptsIndexSharedResult)await dispatcher.DispatchAsync("ssisStudio.scripts.indexShared", indexParams, json, CancellationToken.None);
        check(indexRes.SharedScripts.Count == 1
            && indexRes.SharedScripts[0].UsageSummary == "Used by 1 package across 1 project",
            "ssisStudio.scripts.indexShared returns indexed shared script usage summary");

        // 4. inspect reflects isLinked & bindingHash
        var inspectParams = JsonSerializer.SerializeToElement(new { rootPath = solRoot, packagePath = pkgPath }, json);
        var inspectRes = (SsisStudioScriptsInspectResult)await dispatcher.DispatchAsync("ssisStudio.scripts.inspect", inspectParams, json, CancellationToken.None);
        check(inspectRes.Scripts.Count == 1 && inspectRes.Scripts[0].IsLinked && !string.IsNullOrWhiteSpace(inspectRes.Scripts[0].BindingHash),
            "ssisStudio.scripts.inspect surfaces isLinked and bindingHash");

        // 5. detach
        var detachParams = JsonSerializer.SerializeToElement(new
        {
            rootPath = solRoot,
            packagePath = pkgPath,
            targetId = "{RPC-TASK}",
            targetServerVersion = "SQLServer2022",
        }, json);
        var detachRes = (SsisStudioScriptsDetachResult)await dispatcher.DispatchAsync("ssisStudio.scripts.detach", detachParams, json, CancellationToken.None);
        check(detachRes.PreviousSourcePath == "shared-scripts/SharedRpcTask"
            && detachRes.NewSourcePath.StartsWith("scripts/RpcPkg/", StringComparison.Ordinal)
            && detachRes.NewVstaProjectName.StartsWith("ST_", StringComparison.Ordinal),
            "ssisStudio.scripts.detach detaches linked script to local copy via backend RPC");
    }

    private static async Task RunReviewFindingRegressionChecksAsync(Action<bool, string> check, string tempRoot, JsonSerializerOptions json)
    {
        // Finding #1: Strict CLR type allowlist blocks C# code injection in manifest & generated adapters.
        var validTypes = new[] { "int", "string", "System.DateTime?", "byte[]", "int[,]", "System.Collections.Generic.Dictionary<string, int?>" };
        var maliciousTypes = new[]
        {
            "int>(0) + Evil() + ConvertValue<int",
            "int; System.Environment.Exit(1)",
            "int // comment",
            "int /* block */",
            "int + 1",
            "global::System.Int32",
            "List<List<List<List<List<List<int>>>>>>",
        };
        check(validTypes.All(SsisScriptManifestSerializer.IsValidContractClrType)
            && maliciousTypes.All(t => !SsisScriptManifestSerializer.IsValidContractClrType(t)),
            "IsValidContractClrType accepts valid CLR types and rejects operators, parens, comments, and deep nesting");

        var evilManifestJson = """
            {
              "schemaVersion": 1,
              "kind": "scriptTask",
              "isShared": true,
              "vstaProjectName": null,
              "tier": "tierA",
              "contract": {
                "inputs": [{ "name": "RunId", "clrType": "int>(0) + Evil() + ConvertValue<int", "required": true }]
              }
            }
            """;
        check(ExpectCoreError(() => SsisScriptManifestSerializer.Parse(evilManifestJson), SsisErrorCodes.ScriptFormatError),
            "SsisScriptManifestSerializer rejects code-injection ClrType payloads");

        var craftedScanned = new ScannedScriptContract(
            Contract: new SsisScriptContract
            {
                Inputs = [new ScriptContractSlot("RunId", "int>(0) + Evil() + ConvertValue<int", Required: true)],
            },
            DeclaringNamespace: "Varia.Shared",
            DeclaringClassName: "BadTypeTask",
            EntryKind: ScriptContractEntryKind.AttributeScriptTask,
            EntryMethodReturnType: "void",
            DefinesContractAttributes: false,
            Members: [new ScriptContractMemberInfo("RunId", "RunId", "int>(0) + Evil() + ConvertValue<int", Required: true, ReadWrite: false, Direction: "input", SourceFile: "Bad.cs", Line: 1)],
            Diagnostics: []);
        var safeTierAAdapter = WrapperGenerator.GenerateTierAScriptTaskContractAdapter(craftedScanned, "ST_11111111111111111111111111111111", binding: null);
        var safeTierBAdapter = WrapperGenerator.GenerateTierBContractAdapter(craftedScanned, "ST_11111111111111111111111111111111", "scriptTask", binding: null);
        check(!safeTierAAdapter.Content.Contains("Evil()", StringComparison.Ordinal)
            && safeTierAAdapter.Content.Contains("ConvertValue<object>", StringComparison.Ordinal)
            && !safeTierBAdapter.Content.Contains("Evil()", StringComparison.Ordinal)
            && safeTierBAdapter.Content.Contains("ConvertValue<object>", StringComparison.Ordinal),
            "WrapperGenerator sanitizes invalid ClrType payloads to object in both Tier A and Tier B adapters");

        // Finding #3a: Custom user-defined SsisInputAttribute in another namespace skips VariaContractAttributes.g.cs
        // without causing CS0246 in ContractAdapter.g.cs (no unconditional using Varia.Ssis.Contracts; self-contained attribute).
        var customAttrScanned = ScriptContractScanner.Scan(
            new SsisScriptManifest { Kind = "scriptTask", IsShared = true, VstaProjectName = null, Tier = "tierB" },
            [new SsisScriptSourceItem("CustomTask.cs", """
                using System;
                using Varia.Ssis.ScriptSdk;
                namespace MyOrg.Custom
                {
                    public sealed class SsisInputAttribute : Attribute { public SsisInputAttribute(string n) {} }
                    public sealed class MyCustomTask : VariaScriptTask
                    {
                        [SsisInput("BatchId")]
                        public int BatchId { get; set; }
                        public override ScriptTaskResult Execute(SsisTaskContext context) => ScriptTaskResult.Success;
                    }
                }
                """)]);
        var customTierBAdapter = WrapperGenerator.GenerateTierBContractAdapter(customAttrScanned, "ST_22222222222222222222222222222222", "scriptTask", binding: null);
        check(customAttrScanned.DefinesContractAttributes
            && !customTierBAdapter.Content.Contains("using Varia.Ssis.Contracts;", StringComparison.Ordinal)
            && customTierBAdapter.Content.Contains("internal sealed class VariaGeneratedEntryPointAttribute : Attribute", StringComparison.Ordinal),
            "Tier B ContractAdapter emits self-contained VariaGeneratedEntryPointAttribute without using Varia.Ssis.Contracts");

        // Finding #3b: Tier B VariaSourceComponent and VariaDestinationComponent emit matching component adapters (never ProcessRow).
        var srcScanned = ScriptContractScanner.Scan(
            new SsisScriptManifest { Kind = "scriptComponent", IsShared = true, VstaProjectName = null, Tier = "tierB" },
            [new SsisScriptSourceItem("MySource.cs", """
                using Varia.Ssis.ScriptSdk;
                namespace MyOrg.Sources
                {
                    public sealed class MySource : VariaSourceComponent<SsisRow>
                    {
                        public override void CreateNewOutputRows(VariaOutputBuffer<SsisRow> outputBuffer, SsisComponentContext context) { }
                    }
                }
                """)]);
        var dstScanned = ScriptContractScanner.Scan(
            new SsisScriptManifest { Kind = "scriptComponent", IsShared = true, VstaProjectName = null, Tier = "tierB" },
            [new SsisScriptSourceItem("MyDest.cs", """
                using Varia.Ssis.ScriptSdk;
                namespace MyOrg.Dests
                {
                    public sealed class MyDest : VariaDestinationComponent<SsisRow>
                    {
                        public override void ProcessInputRow(SsisRow row, SsisComponentContext context) { }
                    }
                }
                """)]);
        var srcAdapter = WrapperGenerator.GenerateTierBContractAdapter(srcScanned, "SC_33333333333333333333333333333333", "scriptComponent", binding: null);
        var dstAdapter = WrapperGenerator.GenerateTierBContractAdapter(dstScanned, "SC_44444444444444444444444444444444", "scriptComponent", binding: null);
        check(srcScanned.EntryKind == ScriptContractEntryKind.TierBSource
            && srcAdapter.Content.Contains("class VariaContractSourceAdapter : VariaSourceComponent<SsisRow>", StringComparison.Ordinal)
            && srcAdapter.Content.Contains("CreateNewOutputRows(", StringComparison.Ordinal)
            && !srcAdapter.Content.Contains("ProcessRow(", StringComparison.Ordinal)
            && dstScanned.EntryKind == ScriptContractEntryKind.TierBDestination
            && dstAdapter.Content.Contains("class VariaContractDestinationAdapter : VariaDestinationComponent<SsisRow>", StringComparison.Ordinal)
            && dstAdapter.Content.Contains("ProcessInputRow(SsisRow row, SsisComponentContext context)", StringComparison.Ordinal)
            && !dstAdapter.Content.Contains("ProcessRow(", StringComparison.Ordinal),
            "Tier B ContractAdapter emits matching VariaSourceComponent and VariaDestinationComponent adapters");

        // Finding #5 & #6: Oversized sidecar safely skipped by bounded stream, $Project:: params recognized,
        // and UpdateScriptBindingsHandler preserves unknown-variable VARIA_BINDING_002 diagnostics.
        var solRoot = Path.Combine(tempRoot, "review-regress-sol");
        var projDir = Path.Combine(solRoot, "SalesProj");
        var variaDir = Path.Combine(projDir, ".varia");
        var sharedDir = Path.Combine(solRoot, "shared-scripts", "RegionAudit");
        Directory.CreateDirectory(variaDir);
        Directory.CreateDirectory(sharedDir);

        File.WriteAllText(Path.Combine(sharedDir, "RegionAudit.cs"), """
            using Varia.Ssis.Contracts;
            namespace Varia.Shared {
                public sealed class RegionAudit {
                    [SsisInput("Region", Required = true)]
                    public string Region { get; set; } = string.Empty;
                    public void Execute() { }
                }
            }
            """, Utf8NoBom);
        File.WriteAllText(Path.Combine(sharedDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(new SsisScriptManifest
        {
            Kind = "scriptTask",
            IsShared = true,
            VstaProjectName = null,
            Tier = "tierA",
        }), Utf8NoBom);

        // Write sibling Project.params with a non-sensitive and a sensitive parameter (only names should be surfaced).
        File.WriteAllText(Path.Combine(projDir, "Project.params"), """
            <?xml version="1.0"?>
            <SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
              <SSIS:Parameter SSIS:Name="ApiRegion">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="ID">{A1111111-1111-4111-8111-111111111111}</SSIS:Property>
                  <SSIS:Property SSIS:Name="DataType">18</SSIS:Property>
                  <SSIS:Property SSIS:Name="Sensitive">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value">us-east-1</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
              <SSIS:Parameter SSIS:Name="SecretToken">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="ID">{A2222222-2222-4222-8222-222222222222}</SSIS:Property>
                  <SSIS:Property SSIS:Name="DataType">18</SSIS:Property>
                  <SSIS:Property SSIS:Name="Sensitive">1</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value">DO_NOT_LEAK_SECRET</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
            </SSIS:Parameters>
            """, Utf8NoBom);

        // Write an oversized dummy sidecar (> MaxSidecarBytes) to verify bounded FileStream skips it cleanly.
        File.WriteAllBytes(Path.Combine(variaDir, "Oversized.dtsx.varia.json"), new byte[VariaLayoutSerializer.MaxSidecarBytes + 16]);

        var pkgPath = Path.Combine(projDir, "LoadSales.dtsx");
        var pkg = BuildSampleScriptTaskPackage("LoadSales", "{REG-TASK}", "ST_55555555555555555555555555555555");
        pkg.Variables.Add(new DtsxVariable { Namespace = "User", ObjectName = "FallbackRegion", DataType = 8, Value = "eu" });
        File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg), Utf8NoBom);

        var dispatcher = new SsisStudioDispatcher();
        // Bind to $Project::ApiRegion -> 0 warnings!
        var okBindParams = JsonSerializer.SerializeToElement(new
        {
            rootPath = solRoot,
            packagePath = pkgPath,
            targetId = "{REG-TASK}",
            isLinked = true,
            sourcePath = "shared-scripts/RegionAudit",
            variableBindings = new Dictionary<string, string> { ["Region"] = "$Project::ApiRegion" },
        }, json);
        var okBindRes = (SsisStudioScriptsUpdateBindingsResult)await dispatcher.DispatchAsync("ssisStudio.scripts.updateBindings", okBindParams, json, CancellationToken.None);

        var scanProjParams = JsonSerializer.SerializeToElement(new
        {
            rootPath = solRoot,
            sourcePath = "shared-scripts/RegionAudit",
            packagePath = pkgPath,
            targetId = "{REG-TASK}",
        }, json);
        var scanProjRes = (SsisStudioScriptsScanContractResult)await dispatcher.DispatchAsync("ssisStudio.scripts.scanContract", scanProjParams, json, CancellationToken.None);
        check(okBindRes.Diagnostics.Count == 0
            && scanProjRes.AvailableVariables.Contains("$Project::ApiRegion")
            && scanProjRes.Diagnostics.Count == 0
            && !scanProjRes.AvailableVariables.Any(v => v.Contains("DO_NOT_LEAK_SECRET", StringComparison.Ordinal)),
            "ScanScriptContract & UpdateScriptBindings recognize $Project:: params without false-positive warnings or value leakage");

        // Bind to nonexistent variable -> UpdateScriptBindingsHandler MUST preserve VARIA_BINDING_002 warning!
        var badBindParams = JsonSerializer.SerializeToElement(new
        {
            rootPath = solRoot,
            packagePath = pkgPath,
            targetId = "{REG-TASK}",
            isLinked = true,
            sourcePath = "shared-scripts/RegionAudit",
            variableBindings = new Dictionary<string, string> { ["Region"] = "User::DoesNotExist" },
        }, json);
        var badBindRes = (SsisStudioScriptsUpdateBindingsResult)await dispatcher.DispatchAsync("ssisStudio.scripts.updateBindings", badBindParams, json, CancellationToken.None);
        check(badBindRes.Diagnostics.Any(d => d.Code == "VARIA_BINDING_002" && d.SlotName == "Region"),
            "UpdateScriptBindingsHandler preserves VARIA_BINDING_002 unknown-variable diagnostic on save");

        // SharedScriptIndex skips the oversized sidecar gracefully while still indexing LoadSales.dtsx!
        var idx = SharedScriptIndex.Build(solRoot, [new SharedScriptProjectDescriptor("p1", "SalesProj", projDir)]);
        check(idx.SharedScripts.Count == 1 && idx.SharedScripts[0].PackageCount == 1,
            "SharedScriptIndex skips oversized sidecars via bounded FileStream without failing indexing");

        // UTF-8 BOM-prefixed .varia.json sidecar (0xEF 0xBB 0xBF) MUST still be parsed and indexed cleanly!
        var bomSidecarJson = """
            {
              "schemaVersion": 1,
              "packageName": "BomPkg",
              "nodes": {},
              "scripts": {
                "{BOM-TASK}": {
                  "kind": "scriptTask",
                  "targetId": "{BOM-TASK}",
                  "projectName": "ST_66666666666666666666666666666666",
                  "sourcePath": "shared-scripts/RegionAudit",
                  "tier": "tierA",
                  "isLinked": true
                }
              }
            }
            """;
        var bomBytes = Encoding.UTF8.GetPreamble().Concat(Encoding.UTF8.GetBytes(bomSidecarJson)).ToArray();
        File.WriteAllBytes(Path.Combine(variaDir, "BomPkg.dtsx.varia.json"), bomBytes);
        var idxWithBom = SharedScriptIndex.Build(solRoot, [new SharedScriptProjectDescriptor("p1", "SalesProj", projDir)]);
        check(idxWithBom.SharedScripts.Count == 1
            && idxWithBom.SharedScripts[0].PackageCount == 2
            && idxWithBom.SharedScripts[0].Usages.Any(u => u.PackageName == "BomPkg" && u.TargetId == "{BOM-TASK}"),
            "SharedScriptIndex strips UTF-8 BOM from .varia.json sidecars when reading via bounded FileStream");
    }

    private static void RunLinkAndPromoteChecks(Action<bool, string> check, string tempRoot)
    {
        var solRoot = Path.Combine(tempRoot, "promote-link-sol");
        var projDir = Path.Combine(solRoot, "ProjA");
        Directory.CreateDirectory(projDir);

        var pkg1 = BuildSampleScriptTaskPackage("PkgOne", "{PROMO-TASK-1}", "ST_10101010101010101010101010101010");
        var pkg1Path = Path.Combine(projDir, "PkgOne.dtsx");
        File.WriteAllText(pkg1Path, DtsxSerializer.Write(pkg1, DtsxSaveMode.CleanGit), Utf8NoBom);
        Directory.CreateDirectory(Path.Combine(solRoot, "libs", "SharedMath"));

        var ensured = ExternalizedScriptStore.EnsureExternalized(
            solRoot,
            pkg1Path,
            pkg1,
            "{PROMO-TASK-1}",
            tier: "tierB",
            initialPackages: [new ScriptNuGetPackageRef("Polly", "8.4.2")],
            initialSharedLibraries: [new ScriptSharedLibraryRef("libs/SharedMath", "netstandard2.0")]);
        check(ensured.Extracted && ensured.Tier == "tierB", "EnsureExternalized extracts inline ScriptTask into Tier B with initial refs");

        // Invalid shared names must fail closed.
        var badNamesRejected = true;
        foreach (var bad in new[] { "", "../escape", "has space", "CON", "a/b", new string('x', 65) })
        {
            try
            {
                ExternalizedScriptStore.PromoteToSharedScript(solRoot, pkg1Path, pkg1, "{PROMO-TASK-1}", bad);
                badNamesRejected = false;
            }
            catch (SsisCoreException)
            {
            }
        }
        check(badNamesRejected, "PromoteToSharedScript rejects invalid, traversal, reserved, and oversized shared names");

        // Promote with removeLocalFolder=true preserves packages/sharedLibraries/tier and omits vstaProjectName/targetServerVersion.
        var promoted = ExternalizedScriptStore.PromoteToSharedScript(
            solRoot,
            pkg1Path,
            pkg1,
            "{PROMO-TASK-1}",
            "CommonPollyTask",
            removeLocalFolder: true);
        var (sharedManifest, sharedFiles) = ExternalizedScriptStore.ReadExternalFolder(solRoot, promoted.NewSourcePath);
        var rawSharedManifestJson = File.ReadAllText(Path.Combine(solRoot, promoted.NewSourcePath, SsisScriptManifest.FileName), Utf8NoBom);
        check(promoted.NewSourcePath == "shared-scripts/CommonPollyTask"
            && promoted.RemovedLocalFolder
            && !Directory.Exists(Path.Combine(solRoot, promoted.PreviousSourcePath))
            && sharedManifest.IsShared
            && sharedManifest.VstaProjectName is null
            && !rawSharedManifestJson.Contains("vstaProjectName", StringComparison.OrdinalIgnoreCase)
            && !rawSharedManifestJson.Contains("targetServerVersion", StringComparison.OrdinalIgnoreCase)
            && sharedManifest.Tier == "tierB"
            && sharedManifest.Packages.Any(p => p.Id == "Polly" && p.Version == "8.4.2")
            && sharedManifest.SharedLibraries.Any(l => l.Path == "libs/SharedMath")
            && !sharedFiles.Any(f => f.RelativePath.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase)),
            "PromoteToSharedScript preserves full portable manifest metadata and removes superseded local folder");

        // Duplicate promotion fails closed with ALREADY_EXISTS.
        check(ExpectCoreError(() => ExternalizedScriptStore.PromoteToSharedScript(solRoot, pkg1Path, pkg1, "{PROMO-TASK-1}", "CommonPollyTask"), "ALREADY_EXISTS"),
            "PromoteToSharedScript fails closed with ALREADY_EXISTS when destination exists");

        // Link a second package's uninitialized ScriptTask to the promoted shared script.
        var pkg2 = new DtsxPackage { ObjectName = "PkgTwo", DtsId = "{20202020-2020-2020-2020-202020202020}" };
        var uninitTask = new DtsxExecutable
        {
            ObjectName = "ReusePolly",
            DtsId = "{PROMO-TASK-2}",
            RefId = @"Package\ReusePolly",
            CreationName = "Microsoft.ScriptTask",
            ExecutableType = "Microsoft.ScriptTask",
        };
        var dft = new DtsxExecutable
        {
            ObjectName = "DFT",
            DtsId = "{PROMO-DFT-2}",
            RefId = @"Package\DFT",
            CreationName = "Microsoft.Pipeline",
            ExecutableType = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline(),
        };
        dft.DataFlow.Components.Add(BuildSampleScriptComponent("SC_20202020202020202020202020202020", "InCol", "1", "OutCol", "2"));
        pkg2.Executables.Add(uninitTask);
        pkg2.Executables.Add(dft);
        var pkg2Path = Path.Combine(projDir, "PkgTwo.dtsx");
        File.WriteAllText(pkg2Path, DtsxSerializer.Write(pkg2, DtsxSaveMode.CleanGit), Utf8NoBom);

        var linked = ExternalizedScriptStore.LinkToSharedScript(solRoot, pkg2Path, pkg2, "{PROMO-TASK-2}", "shared-scripts/CommonPollyTask");
        check(linked.IsLinked
            && linked.PackageModified
            && linked.VstaProjectName.StartsWith("ST_", StringComparison.Ordinal)
            && linked.SourcePath == "shared-scripts/CommonPollyTask"
            && linked.Tier == "tierB",
            "LinkToSharedScript initializes missing VSTAProjectName on package and links to shared-scripts folder");

        // Kind mismatch (linking scriptTask shared folder to scriptComponent) must be rejected.
        check(ExpectCoreError(() => ExternalizedScriptStore.LinkToSharedScript(solRoot, pkg2Path, pkg2, @"Package\DFT\EmailScript", "shared-scripts/CommonPollyTask"), SsisErrorCodes.ScriptFormatError),
            "LinkToSharedScript rejects linking a scriptTask shared script to a scriptComponent target");

        // Variables can be chosen before there is a script: the task or component has them then, but no script project name.
        var sharedComponentDir = Path.Combine(solRoot, "shared-scripts", "CountRows");
        Directory.CreateDirectory(sharedComponentDir);
        File.WriteAllText(Path.Combine(sharedComponentDir, "CountRows.cs"), "namespace Varia.SharedScripts { public sealed class CountRows { public void ProcessRow() { } } }", Utf8NoBom);
        File.WriteAllText(Path.Combine(sharedComponentDir, SsisScriptManifest.FileName),
            SsisScriptManifestSerializer.Write(new SsisScriptManifest { Kind = "scriptComponent", IsShared = true, VstaProjectName = null, TargetServerVersion = null }), Utf8NoBom);
        (string Way, Action<DtsxPackage, string, string> Run)[] ways =
        [
            ("Linking a shared script", (pkg, id, shared) => ExternalizedScriptStore.LinkToSharedScript(solRoot, pkg2Path, pkg, id, shared)),
            ("Creating its own script", (pkg, id, _) => ExternalizedScriptStore.EnsureExternalized(solRoot, pkg2Path, pkg, id)),
        ];
        foreach (var (way, run) in ways)
        {
            var task = new DtsxExecutable
            {
                ObjectName = "Unnamed",
                DtsId = "{PROMO-TASK-3}",
                RefId = @"Package\Unnamed",
                CreationName = "Microsoft.ScriptTask",
                ExecutableType = "Microsoft.ScriptTask",
                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData", new XElement("ScriptProject",
                    new XAttribute("Language", "CSharp"), new XAttribute("ReadOnlyVariables", "User::Rows,User::Day"), new XAttribute("ReadWriteVariables", "User::Total"))),
            };
            var component = BuildSampleScriptComponent("SC_50505050505050505050505050505050", "InCol", "1", "OutCol", "2", "Unnamed");
            foreach (var (name, value) in new[] { ("VSTAProjectName", ""), ("ReadOnlyVariables", "User::Rows,User::Day"), ("ReadWriteVariables", "User::Total") })
            {
                component.Properties.Single(p => p.Name == name).Value = value;
            }
            var flow = new DtsxExecutable { ObjectName = "DFT", DtsId = "{PROMO-DFT-3}", RefId = @"Package\DFT", CreationName = "Microsoft.Pipeline", ExecutableType = "Microsoft.Pipeline", DataFlow = new DtsxDataFlowPipeline() };
            flow.DataFlow.Components.Add(component);
            var pkg = new DtsxPackage { ObjectName = "PkgTwo", DtsId = "{20202020-2020-2020-2020-202020202020}" };
            pkg.Executables.Add(task);
            pkg.Executables.Add(flow);
            run(pkg, task.DtsId, "shared-scripts/CommonPollyTask");
            run(pkg, component.RefId, "shared-scripts/CountRows");
            check(ScriptTaskProjectCodec.TryRead(task, out var st)
                && st.ReadOnlyVariables.SequenceEqual(["User::Rows", "User::Day"]) && st.ReadWriteVariables.SequenceEqual(["User::Total"]),
                way + " keeps the variables of a Script Task without a script project name");
            check(ScriptComponentCodec.TryRead(component, out var sc)
                && sc.ReadOnlyVariables.SequenceEqual(["User::Rows", "User::Day"]) && sc.ReadWriteVariables.SequenceEqual(["User::Total"]),
                way + " keeps the variables of a Script Component without a script project name");
        }
    }

    private static async Task RunRenamedComponentChecksAsync(Action<bool, string> check, string tempRoot, JsonSerializerOptions json)
    {
        var solRoot = Path.Combine(tempRoot, "rename-sol");
        var projDir = Path.Combine(solRoot, "Proj");
        Directory.CreateDirectory(projDir);
        foreach (var name in new[] { "Trim", "Mask" })
        {
            var dir = Path.Combine(solRoot, "shared-scripts", name);
            Directory.CreateDirectory(dir);
            File.WriteAllText(Path.Combine(dir, name + ".cs"), "namespace Varia.SharedScripts { public sealed class " + name + " { public void ProcessRow() { } } }", Utf8NoBom);
            File.WriteAllText(Path.Combine(dir, SsisScriptManifest.FileName),
                SsisScriptManifestSerializer.Write(new SsisScriptManifest { Kind = "scriptComponent", IsShared = true, VstaProjectName = null, TargetServerVersion = null }), Utf8NoBom);
        }

        var pkg = new DtsxPackage { ObjectName = "Rename", DtsId = "{30303030-3030-3030-3030-303030303030}" };
        var dft = new DtsxExecutable
        {
            ObjectName = "DFT",
            DtsId = "{40404040-4040-4040-4040-404040404040}",
            RefId = @"Package\DFT",
            CreationName = "Microsoft.Pipeline",
            ExecutableType = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline(),
        };
        dft.DataFlow.Components.Add(BuildSampleScriptComponent("SC_30303030303030303030303030303030", "InCol", "1", "OutCol", "2"));
        // SSIS writes no numeric ids since the 2012 package format.
        var second = BuildSampleScriptComponent("SC_40404040404040404040404040404040", "InCol", "3", "OutCol", "4", "MaskScript");
        second.Id = "";
        dft.DataFlow.Components.Add(second);
        pkg.Executables.Add(dft);
        var pkgPath = Path.Combine(projDir, "Rename.dtsx");
        File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);

        using var dispatcher = new SsisStudioDispatcher();
        async Task<T> Send<T>(string method, object args) =>
            (T)await dispatcher.DispatchAsync("ssisStudio." + method, JsonSerializer.SerializeToElement(args, json), json, CancellationToken.None);
        async Task<string> Links()
        {
            var found = await Send<SsisStudioScriptsInspectResult>("scripts.inspect", new { rootPath = solRoot, packagePath = pkgPath });
            return string.Join(", ", found.Scripts.OrderBy(s => s.TargetId, StringComparer.Ordinal).Select(s => $"{s.TargetId[8..]}={(s.IsLinked ? s.SourcePath : "none")}"));
        }
        async Task Rename(Func<string, string> next, bool withLayout)
        {
            var flow = await Send<SsisStudioLoadDataFlowResult>("loadDataFlow", new { rootPath = solRoot, packagePath = pkgPath, taskId = dft.DtsId });
            string NewRef(string? path, string name) => (path ?? "").Replace($"{flow.TaskRefId}\\{name}", $"{flow.TaskRefId}\\{next(name)}", StringComparison.Ordinal);
            await Send<SsisStudioSaveDataFlowResult>("saveDataFlow", new SsisStudioSaveDataFlowArgs(
                solRoot, pkgPath, dft.DtsId,
                [.. flow.Components.Select(c => new SsisStudioDataFlowComponentEditDto(
                    c.Id, next(c.Name), c.ComponentClassId, NewRef(c.RefId, c.Name), c.Description, null, c.Properties, c.Connections))],
                [], withLayout ? flow.TaskLayout : null));
        }

        await Send<SsisStudioScriptsLinkSharedResult>("scripts.linkShared", new { rootPath = solRoot, packagePath = pkgPath, targetId = @"Package\DFT\EmailScript", sharedSourcePath = "shared-scripts/Trim" });
        await Send<SsisStudioScriptsLinkSharedResult>("scripts.linkShared", new { rootPath = solRoot, packagePath = pkgPath, targetId = @"Package\DFT\MaskScript", sharedSourcePath = "shared-scripts/Mask" });
        CheckLinks(await Links(), @"DFT\EmailScript=shared-scripts/Trim, DFT\MaskScript=shared-scripts/Mask", "Two Script Components of a Data Flow are linked");

        await Rename(name => name == "EmailScript" ? "Clean Email" : name == "MaskScript" ? "Mask Email" : name, withLayout: true);
        CheckLinks(await Links(), @"DFT\Clean Email=shared-scripts/Trim, DFT\Mask Email=shared-scripts/Mask", "Renamed Script Components keep their shared scripts");

        var xml = File.ReadAllText(pkgPath);
        check(xml.Contains("SC_30303030303030303030303030303030", StringComparison.Ordinal) && Count(xml, "name=\"InCol\"") == 2 && Count(xml, "public class ScriptMain") == 2,
            "Renamed components are the ones the package had, with what the designer does not send");

        await Rename(name => name == "Clean Email" ? "Mask Email" : "Clean Email", withLayout: false);
        CheckLinks(await Links(), @"DFT\Clean Email=shared-scripts/Mask, DFT\Mask Email=shared-scripts/Trim", "Script Components that swap their names take their shared scripts along");

        await Rename(name => name == "Mask Email" ? "mask email" : name, withLayout: false);
        CheckLinks(await Links(), @"DFT\Clean Email=shared-scripts/Mask, DFT\mask email=shared-scripts/Trim", "A new name that differs only in case keeps the shared script");

        var graph = await Send<SsisStudioLoadPackageGraphResult>("loadPackageGraph", new SsisStudioLoadPackageGraphArgs(solRoot, pkgPath));
        await Send<SsisStudioSavePackageGraphResult>("savePackageGraph", new SsisStudioSavePackageGraphArgs(
            solRoot, pkgPath, [.. graph.Executables.Select(e => e with { ObjectName = "Load", RefId = @"Package\Load" })], graph.PrecedenceConstraints, graph.EventHandlers));
        CheckLinks(await Links(), @"Load\Clean Email=shared-scripts/Mask, Load\mask email=shared-scripts/Trim", "Script Components of a renamed Data Flow Task keep their shared scripts");

        // The designer sends the RefId the component has in the package as its id, also when an undo after a save took the name back.
        await Rename(name => name == "mask email" ? "Undone" : name, withLayout: false);
        CheckLinks(await Links(), @"Load\Clean Email=shared-scripts/Mask, Load\Undone=shared-scripts/Trim", "A Script Component that an undo renamed back keeps its shared script");
        check(Count(File.ReadAllText(pkgPath), "public class ScriptMain") == 2, "A Script Component that an undo renamed back keeps the code that is in the package");

        // One the package does not know, such as one that was deleted, saved, brought back and renamed.
        var last = await Send<SsisStudioLoadDataFlowResult>("loadDataFlow", new { rootPath = solRoot, packagePath = pkgPath, taskId = dft.DtsId });
        await Send<SsisStudioSaveDataFlowResult>("saveDataFlow", new SsisStudioSaveDataFlowArgs(
            solRoot, pkgPath, dft.DtsId,
            [.. last.Components.Select(c => c.Name == "Undone"
                ? new SsisStudioDataFlowComponentEditDto(@"Package\Load\Trim", "Trim", c.ComponentClassId, @"Package\Load\Trim", c.Description, null, c.Properties, c.Connections)
                : new SsisStudioDataFlowComponentEditDto(c.Id, c.Name, c.ComponentClassId, c.RefId, c.Description, null, c.Properties, c.Connections))],
            []));
        CheckLinks(await Links(), @"Load\Clean Email=shared-scripts/Mask, Load\Trim=shared-scripts/Trim", "A Script Component that comes back to the package under another name keeps its shared script");

        var index = await Send<SsisStudioScriptsIndexSharedResult>("scripts.indexShared", new
        {
            rootPath = solRoot,
            projects = new[] { new { projectId = "p1", projectName = "Proj", projectDirectoryPath = projDir } },
        });
        var used = string.Join(", ", index.SharedScripts.SelectMany(s => s.Usages.Select(u => $"{s.Name}: {u.TargetId}")).Order(StringComparer.Ordinal));
        check(used == @"Mask: Package\Load\Clean Email, Trim: Package\Load\Trim", "The shared script list names the renamed components, each once, not " + used);

        static int Count(string text, string part) => text.Split(part).Length - 1;
        void CheckLinks(string found, string expected, string name) => check(found == expected, found == expected ? name : $"{name}, not {found}");
    }

    /// <summary>A package can have tasks without a DTSID, whose links the layout sidecar keeps under their RefId until a save gives them one.</summary>
    private static async Task RunRenamedTaskChecksAsync(Action<bool, string> check, string tempRoot, JsonSerializerOptions json)
    {
        var solRoot = Path.Combine(tempRoot, "rename-task-sol");
        // Exercise the same ancestor alias as macOS's /var -> /private/var on Linux too.
        if (OperatingSystem.IsLinux())
        {
            var physical = Directory.CreateDirectory(Path.Combine(tempRoot, "rename-task-root"));
            var alias = Directory.CreateSymbolicLink(Path.Combine(tempRoot, "rename-task-alias"), physical.FullName);
            solRoot = Path.Combine(alias.FullName, "rename-task-sol");
        }
        var projDir = Path.Combine(solRoot, "Proj");
        Directory.CreateDirectory(projDir);
        foreach (var name in new[] { "Audit", "Notify", "Clean" })
        {
            var dir = Path.Combine(solRoot, "shared-scripts", name);
            Directory.CreateDirectory(dir);
            File.WriteAllText(Path.Combine(dir, name + ".cs"), "namespace Varia.SharedScripts { public sealed class " + name + " { } }", Utf8NoBom);
            File.WriteAllText(Path.Combine(dir, SsisScriptManifest.FileName),
                SsisScriptManifestSerializer.Write(new SsisScriptManifest { Kind = "scriptTask", IsShared = true, VstaProjectName = null, TargetServerVersion = null }), Utf8NoBom);
        }

        static DtsxExecutable Exec(string refId, string creationName) => new()
        {
            ObjectName = refId[(refId.LastIndexOf('\\') + 1)..],
            RefId = refId,
            CreationName = creationName,
            ExecutableType = creationName,
        };
        var pkg = new DtsxPackage { ObjectName = "Tasks", DtsId = "{50505050-5050-5050-5050-505050505050}" };
        var box = Exec(@"Package\Box", "STOCK:SEQUENCE");
        box.Executables.Add(Exec(@"Package\Box\Inner", "Microsoft.ScriptTask"));
        pkg.Executables.AddRange([Exec(@"Package\One", "Microsoft.ScriptTask"), Exec(@"Package\Two", "Microsoft.ScriptTask"), Exec(@"Package\Three", "Microsoft.ScriptTask"), box]);
        var pkgPath = Path.Combine(projDir, "Tasks.dtsx");
        File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);

        using var dispatcher = new SsisStudioDispatcher();
        async Task<T> Send<T>(string method, object args) =>
            (T)await dispatcher.DispatchAsync("ssisStudio." + method, JsonSerializer.SerializeToElement(args, json), json, CancellationToken.None);
        Task<SsisStudioLoadPackageGraphResult> Load() => Send<SsisStudioLoadPackageGraphResult>("loadPackageGraph", new SsisStudioLoadPackageGraphArgs(solRoot, pkgPath));
        Task Save(SsisStudioLoadPackageGraphResult graph, Func<SsisStudioExecutableDto, SsisStudioExecutableDto> change) =>
            Send<SsisStudioSavePackageGraphResult>("savePackageGraph", new SsisStudioSavePackageGraphArgs(
                solRoot, pkgPath, [.. graph.Executables.Select(change)], graph.PrecedenceConstraints, graph.EventHandlers));
        static SsisStudioExecutableDto Named(SsisStudioExecutableDto task, string name) => task with { ObjectName = name, RefId = @"Package\" + name };
        Task Link(string targetId, string shared) =>
            Send<SsisStudioScriptsLinkSharedResult>("scripts.linkShared", new { rootPath = solRoot, packagePath = pkgPath, targetId, sharedSourcePath = "shared-scripts/" + shared });
        async Task CheckLinks(string expected, string name)
        {
            var graph = await Load();
            var links = new List<string>();
            var inspected = await Send<SsisStudioScriptsInspectResult>("scripts.inspect", new { rootPath = solRoot, packagePath = pkgPath });
            foreach (var task in graph.Executables.Concat(graph.Executables.SelectMany(e => e.Executables ?? [])).Where(e => e.Kind == "ScriptTask"))
            {
                var script = inspected.Scripts.FirstOrDefault(s => s.TargetId == (string.IsNullOrEmpty(task.DtsId) ? task.RefId : task.DtsId));
                links.Add($"{task.ObjectName}={(script?.IsLinked == true ? script.SourcePath[15..] : "none")}");
            }
            var text = string.Join(", ", links);
            check(text == expected, text == expected ? name : $"{name}, not {text}");
        }
        int Entries() => VariaLayoutSerializer.ParseJson(File.ReadAllText(Path.Combine(projDir, ".varia", "Tasks.dtsx.varia.json"))).Scripts.Count;

        var before = await Load();
        check(before.Executables.All(e => string.IsNullOrEmpty(e.DtsId)), "The tasks of the package have no DTSID");
        var openedVersion = SsisFileRevisions.HashFile(pkgPath)!;
        File.AppendAllText(pkgPath, "\n");
        var changedOutside = SsisFileRevisions.HashFile(pkgPath)!;
        await Link(@"Package\One", "Audit");
        var afterLink = SsisFileRevisions.HashFile(pkgPath)!;
        // Ask through the designer's entry point. The link writer records the resolved path, not the caller's spelling.
        var revisions = await Send<SsisStudioCheckPackageFilesResult>("checkPackageFiles", new SsisStudioCheckPackageFilesArgs(
            [new(solRoot, pkgPath, [changedOutside]), new(solRoot, pkgPath, [openedVersion])]));
        check(afterLink != changedOutside && revisions.Files is [{ State: "unchanged" } own, { State: "changed" } external]
            && own.FileSha256 == afterLink && external.FileSha256 == afterLink,
            "A designer can save over a shared script link and still detects an earlier outside change through an aliased workspace path");
        await Link(@"Package\Two", "Notify");
        await Link(@"Package\Box\Inner", "Clean");
        await CheckLinks("One=Audit, Two=Notify, Three=none, Inner=Clean", "Script Tasks without a DTSID are linked");

        // One takes a new name and Two its old one, which one save writes together with the first DTSIDs.
        var linked = await Load();
        await Save(linked, e => e.ObjectName switch
        {
            "One" => Named(e, "Renamed"),
            "Two" => Named(e, "One"),
            "Box" => Named(e, "Crate") with { Executables = [.. e.Executables!.Select(inner => inner with { RefId = @"Package\Crate\Inner" })] },
            _ => e,
        });
        await CheckLinks("Renamed=Audit, One=Notify, Three=none, Inner=Clean", "Script Tasks renamed by the save that gives them a DTSID keep their shared scripts");
        check(Entries() == 3, "No link stays under the name a Script Task had");
        // As Apply & Edit Script opens the code, by the name the task was just saved with.
        var opened = await Send<SsisStudioScriptsEnsureExternalizedResult>("scripts.ensureExternalized", new { rootPath = solRoot, packagePath = pkgPath, targetId = @"Package\Renamed" });
        check(opened is { IsLinked: true, Created: false, Extracted: false, SourcePath: "shared-scripts/Audit" }, "The code of a Script Task that was linked and renamed is the shared script");

        // The designer still has the tasks without a DTSID when an undo takes the names back after that save.
        await Save(linked, e => e);
        await CheckLinks("One=Audit, Two=Notify, Three=none, Inner=Clean", "Script Tasks that an undo renamed back keep their shared scripts");
        check(Entries() == 3, "No link stays under the DTSID a Script Task had");

        // A copy has the script project of its original.
        var saved = await Load();
        var original = saved.Executables.First(e => e.ObjectName == "One");
        await Save(saved with { Executables = [Named(original, "Copy") with { Id = "copy", DtsId = "" }, .. saved.Executables] }, e => e.ObjectName == "One" ? Named(e, "First") : e);
        await CheckLinks("Copy=none, First=Audit, Two=Notify, Three=none, Inner=Clean", "A copy of a Script Task does not take the shared script from it");
    }

    private static DtsxPackage BuildSampleScriptTaskPackage(string packageName, string taskDtsId, string vstaProjectName)
    {
        var pkg = new DtsxPackage { ObjectName = packageName, DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}" };
        var task = new DtsxExecutable
        {
            ObjectName = "AuditTask",
            DtsId = taskDtsId,
            RefId = @"Package\AuditTask",
            CreationName = "Microsoft.ScriptTask",
            ExecutableType = "Microsoft.ScriptTask",
        };
        var st = new ScriptTaskProject { ProjectName = vstaProjectName };
        st.ProjectItems.Add(new SsisScriptSourceItem("ScriptMain.cs", "public class ScriptMain {}"));
        ScriptTaskProjectCodec.Write(task, st, includeBinaries: false);
        pkg.Executables.Add(task);
        return pkg;
    }

    private static DtsxPipelineComponent BuildSampleScriptComponent(string vstaName, string inColName, string inLineageId, string outColName, string outLineageId, string name = "EmailScript")
    {
        var comp = new DtsxPipelineComponent
        {
            Id = "10",
            RefId = @$"Package\DFT\{name}",
            Name = name,
            ComponentClassId = "Microsoft.ManagedComponentHost",
        };
        var input = new DtsxComponentInput { Id = "11", RefId = @$"Package\DFT\{name}.Inputs[Input 0]", Name = "Input 0" };
        input.InputColumns.Add(new DtsxPipelineColumn { Name = inColName, LineageId = inLineageId, DataType = "wstr", UsageType = "readOnly" });
        comp.Inputs.Add(input);

        var output = new DtsxComponentOutput { Id = "12", RefId = @$"Package\DFT\{name}.Outputs[Output 0]", Name = "Output 0", SynchronousInputId = "11" };
        output.OutputColumns.Add(new DtsxPipelineColumn { Name = outColName, LineageId = outLineageId, DataType = "wstr" });
        comp.Outputs.Add(output);

        var sc = new ScriptComponentProject { VstaProjectName = vstaName };
        sc.SourceItems.Add(new SsisScriptSourceItem("main.cs", "public class ScriptMain {}"));
        ScriptComponentCodec.Write(comp, sc, includeBinaries: false);
        return comp;
    }

    private static bool ExpectCoreError(Action action, string expectedCode)
    {
        try
        {
            action();
            return false;
        }
        catch (SsisCoreException ex)
        {
            return ex.Code == expectedCode;
        }
    }
}
