using System.Text.Json;
using System.Xml.Linq;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Varia.Backend;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Portability;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.Core.Search;
using Varia.Ssis.ScriptLangHost;
using Varia.Ssis.ScriptSdk;

namespace Varia.Backend.Tests;

internal static class SsisPortabilityChecks
{
    public const string Argument = "--ssis-portability-checks";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        // 1. IlPortabilityScanner (PEReader) against real Roslyn-compiled in-memory PE assemblies (zero Assembly.Load!).
        var pureIlBytes = CompileInMemory("PureCliTask", """
            using System;
            using System.Diagnostics;
            public sealed class PureCliTask
            {
                public int Run(string arg) => string.IsNullOrWhiteSpace(arg) ? 1 : 0;
            }
            """);
        var pureScan = IlPortabilityScanner.ScanBytes(pureIlBytes, "PureCliTask.dll");
        check(pureScan.IsPureIl && pureScan.IsCrossPlatformCompatible && !pureScan.HasDynamicReflectionWarnings && pureScan.Findings.Count == 0,
            "PEReader IL scan passes pure-IL custom assembly with zero findings");

        var pinvokeBytes = CompileInMemory("NativeWinTask", """
            using System.Runtime.InteropServices;
            public static class NativeWinTask
            {
                [DllImport("kernel32.dll", SetLastError = true)]
                public static extern uint GetCurrentProcessId();
            }
            """);
        var pinvokeScan = IlPortabilityScanner.ScanBytes(pinvokeBytes, "NativeWinTask.dll");
        check(!pinvokeScan.IsCrossPlatformCompatible && pinvokeScan.Findings.Any(f => f.Kind == "pinvoke" && f.Symbol.Contains("kernel32.dll", StringComparison.OrdinalIgnoreCase)),
            "PEReader IL scan catches [DllImport] P/Invoke blocker");

        var dynRefBytes = CompileInMemory("DynamicLoaderTask", """
            using System;
            public static class DynamicLoaderTask
            {
                public static object? Make(string name) => Type.GetType(name);
            }
            """);
        var dynScan = IlPortabilityScanner.ScanBytes(dynRefBytes, "DynamicLoaderTask.dll");
        check(dynScan.IsCrossPlatformCompatible && dynScan.HasDynamicReflectionWarnings && dynScan.Findings.Any(f => f.Kind == "dynamicReflection" && f.Severity == "warning"),
            "PEReader IL scan flags Type.GetType as dynamicReflection warning (portability classifier, not sandbox)");

        var corruptScan = IlPortabilityScanner.ScanBytes(new byte[] { 0x4D, 0x5A, 0x00, 0x01 }, "Bad.dll");
        check(!corruptScan.IsCrossPlatformCompatible && corruptScan.Findings.Any(f => f.Kind == "corruptPe"),
            "PEReader IL scan fails closed on corrupt PE bytes");

        // 1d. [ComImport] COM CoClass (TypeAttributes.Import) is flagged as windowsApi blocker.
        var comImportBytes = CompileInMemory("TestComImport", """
            using System;
            using System.Runtime.InteropServices;
            [ComImport, Guid("00024500-0000-0000-C000-000000000046")]
            public interface IExcelStub { }
            """);
        var comImportScan = IlPortabilityScanner.ScanBytes(comImportBytes, "TestComImport.dll");
        check(!comImportScan.IsCrossPlatformCompatible && comImportScan.Findings.Any(f => f.Kind == "windowsApi" && f.Symbol.Contains("IExcelStub", StringComparison.Ordinal)),
            "IlPortabilityScanner flags [ComImport] COM interop type definitions (TypeAttributes.Import)");

        // 1e. Compiled pure-IL Tier A Script Task/Component referencing SSISScriptTaskEntryPointAttribute + OutputNameMap passes IlPortabilityScanner.
        var dtsStubAsm = CompileInMemory("DtsStubRef", """
            using System;
            namespace Microsoft.SqlServer.Dts.Tasks.ScriptTask { public sealed class SSISScriptTaskEntryPointAttribute : Attribute { } }
            namespace Microsoft.SqlServer.Dts.Pipeline { public sealed class OutputNameMap { } }
            """);
        var tierACompiledBytes = CompileInMemory("MockTierAScript", """
            using Microsoft.SqlServer.Dts.Tasks.ScriptTask;
            using Microsoft.SqlServer.Dts.Pipeline;
            [SSISScriptTaskEntryPointAttribute]
            public sealed class ScriptMain { public OutputNameMap? Map { get; set; } }
            """, [dtsStubAsm]);
        var tierAScan = IlPortabilityScanner.ScanBytes(tierACompiledBytes, "ST_Mock");
        check(tierAScan.IsCrossPlatformCompatible && tierAScan.ReferencedDtsTypes.Contains("Microsoft.SqlServer.Dts.Tasks.ScriptTask.SSISScriptTaskEntryPointAttribute"),
            "IlPortabilityScanner allows compiled Tier A Script Task/Component entry-point & OutputNameMap types");

        // 2. SsisPortabilityAnalyzer: 4 tiers + OLE DB (MSOLEDBSQL19 vs ACE.OLEDB) + MSDTC + Hybrid Split eligibility.
        var mixedPkg = BuildMixedSamplePackage();
        var staticReport = SsisPortabilityAnalyzer.Analyze(mixedPkg, new SsisPortabilityContext(
            CustomAssemblyBytes: new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase)
            {
                ["Contoso.BigQueryCliTask"] = pureIlBytes,
            }));

        check(staticReport.OverallTier == SsisPortabilityTier.WindowsRequired,
            $"mixed package overall tier is windowsRequired (got {staticReport.OverallTier})");
        check(staticReport.Findings.Any(f => f.RuleCode == "PORT003" && f.Tier == SsisPortabilityTier.TranslatedCrossPlatform && f.ProviderOrComponent == "MSOLEDBSQL19"),
            "MSOLEDBSQL19 classified as translatedCrossPlatform (PORT003)");
        check(staticReport.Findings.Any(f => f.RuleCode == "PORT004" && f.Tier == SsisPortabilityTier.WindowsRequired && f.ProviderOrComponent == "Microsoft.ACE.OLEDB.16.0"),
            "Microsoft.ACE.OLEDB.16.0 classified as windowsRequired (PORT004)");
        check(staticReport.Findings.Any(f => f.RuleCode == "PORT009" && f.Tier == SsisPortabilityTier.TranslatedCrossPlatform && f.NodeName == "BigQuery CLI Export"),
            "pure-IL custom extension passes PEReader scan as translatedCrossPlatform (PORT009)");
        check(staticReport.Summary.HybridEligible,
            "mixed package without shared RetainSameConnection/MSDTC is eligible for Hybrid Split");

        // 3. Target evaluation: Local .NET (macOS) vs Remote Windows (with & without ACE.OLEDB).
        var macLocalCaps = new SsisExecutionTargetCapabilities(
            TargetId: "local-dotnet",
            Kind: "localCrossPlatform",
            Os: "darwin",
            Arch: "arm64",
            SupportsUnixOdbc: false);
        var macVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(staticReport, macLocalCaps);
        check(!macVerdict.CanExecute && macVerdict.Blockers.Any(b => b.RuleCode == "PORT004"),
            "EvaluateForTarget blocks ACE.OLEDB on macOS Local .NET");
        check(macVerdict.InfoNotes.Any(n => n.RuleCode == "PORT003"),
            "EvaluateForTarget surfaces MSOLEDBSQL19 -> SqlClient info note on Local .NET");

        var winRemoteWithAce = new SsisExecutionTargetCapabilities(
            TargetId: "WIN-ETL-01",
            Kind: "remoteWindows",
            Os: "win32",
            Arch: "x64",
            SsisBand: "17.0",
            InstalledProviders: ["MSOLEDBSQL19", "Microsoft.ACE.OLEDB.16.0"],
            InstalledExtensions: ["Contoso.BigQueryCliTask"],
            SupportsWindowsAuth: true,
            SupportsMsdtc: true);
        var winVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(staticReport, winRemoteWithAce);
        check(winVerdict.CanExecute && winVerdict.Blockers.Count == 0 && winVerdict.InfoNotes.Count == 0,
            "EvaluateForTarget executes cleanly on WIN-ETL-01 with zero OLE DB translation");

        var winRemoteNoAce = winRemoteWithAce with { InstalledProviders = ["MSOLEDBSQL19"] };
        var winMissingVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(staticReport, winRemoteNoAce);
        check(!winMissingVerdict.CanExecute && winMissingVerdict.EffectiveTier == SsisPortabilityTier.MissingDependency,
            "EvaluateForTarget detects missing Microsoft.ACE.OLEDB.16.0 on Windows host");

        // 4. DPAPI UserKey fail-closed on ALL targets (including Windows!).
        var userKeyPkg = new DtsxPackage
        {
            ObjectName = "UserKeyPkg",
            ProtectionLevel = SsisProtectionLevel.EncryptSensitiveWithUserKey,
        };
        var userKeyReport = SsisPortabilityAnalyzer.Analyze(userKeyPkg);
        check(userKeyReport.OverallTier == SsisPortabilityTier.MissingDependency
            && userKeyReport.Findings.Any(f => f.RuleCode == "PORT001"),
            "DPAPI EncryptSensitiveWithUserKey flagged fail-closed (PORT001)");
        var userKeyWinVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(userKeyReport, winRemoteWithAce);
        check(!userKeyWinVerdict.CanExecute && userKeyWinVerdict.Blockers.Any(b => b.RuleCode == "PORT001"),
            "DPAPI UserKey remains blocked fail-closed even on Windows targets");

        // 5. MSDTC + shared RetainSameConnection Hybrid Split guardrails + ProjectProtectionLevel + ManagedComponentHost + quoted Provider + embedded ScriptComponent + RequiredExternalTools.
        var msdtcPkg = new DtsxPackage { ObjectName = "MsdtcPkg" };
        msdtcPkg.UnknownAttributes[SsisNamespaces.Dts + "TransactionOption"] = "Required";
        msdtcPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{11111111-1111-1111-1111-111111111111}",
            RefId = "Package\\RunSql",
            ObjectName = "RunSql",
            CreationName = "Microsoft.ExecuteSQLTask",
        });
        var msdtcReport = SsisPortabilityAnalyzer.Analyze(msdtcPkg);
        check(msdtcReport.Findings.Any(f => f.RuleCode == "PORT002") && !msdtcReport.Summary.HybridEligible
            && msdtcReport.Summary.HybridBlockedReasons.Count > 0,
            "MSDTC TransactionOption=Required flagged (PORT002) and blocks Hybrid Split");

        // 5b. Project-level DPAPI UserKey (PORT001) on a DontSaveSensitive package.
        var projUserKeyPkg = new DtsxPackage { ObjectName = "CleanPkg", ProtectionLevel = SsisProtectionLevel.DontSaveSensitive };
        var projUserKeyReport = SsisPortabilityAnalyzer.Analyze(projUserKeyPkg, new SsisPortabilityContext(
            ProjectProtectionLevel: SsisProtectionLevel.EncryptAllWithUserKey));
        check(projUserKeyReport.OverallTier == SsisPortabilityTier.MissingDependency
            && projUserKeyReport.Findings.Any(f => f.RuleCode == "PORT001"),
            "Project-level DPAPI UserKey triggers PORT001 fail-closed");

        // 5c. Shared RetainSameConnection=True across cross-platform ExecuteSQLTask and Windows-only Data Flow (FuzzyLookup) blocks Hybrid Split (PORT012).
        var sharedRetainPkg = new DtsxPackage { ObjectName = "SharedRetainPkg" };
        sharedRetainPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{R1000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[RetainedDW]",
            ObjectName = "RetainedDW",
            CreationName = "OLEDB",
            ConnectionString = "Data Source=sql;Initial Catalog=DW;Provider=MSOLEDBSQL19;",
            RetainSameConnection = true,
        });
        sharedRetainPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{R2000000-0000-0000-0000-000000000002}",
            RefId = "Package\\CrossPlatSql",
            ObjectName = "CrossPlatSql",
            CreationName = "Microsoft.ExecuteSQLTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                new XElement("SqlTaskData", new XAttribute("Connection", "{R1000000-0000-0000-0000-000000000001}"))),
        });
        var fuzzyDf = new DtsxDataFlowPipeline();
        fuzzyDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "10",
            RefId = "Package\\WinDf\\Src",
            Name = "Src",
            ComponentClassId = "Microsoft.OLEDBSource",
            Connections = { new DtsxComponentConnection { Id = "11", Name = "OleDbConnection", ConnectionManagerId = "{R1000000-0000-0000-0000-000000000001}" } },
        });
        fuzzyDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "12",
            RefId = "Package\\WinDf\\Fuzzy",
            Name = "Fuzzy",
            ComponentClassId = "Microsoft.FuzzyLookup",
        });
        sharedRetainPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{R3000000-0000-0000-0000-000000000003}",
            RefId = "Package\\WinDf",
            ObjectName = "WinDf",
            CreationName = "Microsoft.Pipeline",
            DataFlow = fuzzyDf,
        });
        var retainReport = SsisPortabilityAnalyzer.Analyze(sharedRetainPkg);
        check(retainReport.Findings.Any(f => f.RuleCode == "PORT012") && !retainReport.Summary.HybridEligible,
            "Shared RetainSameConnection across cross-platform & Windows-only executables emits PORT012 and blocks Hybrid Split");

        // 5d. Quoted OLE DB Provider="Microsoft.ACE.OLEDB.16.0" classified as PORT004 (WindowsRequired), not PORT003.
        var quotedProvPkg = new DtsxPackage { ObjectName = "QuotedProv" };
        quotedProvPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{Q1000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[QuotedAce]",
            ObjectName = "QuotedAce",
            CreationName = "OLEDB",
            ConnectionString = "Provider=\"Microsoft.ACE.OLEDB.16.0\";Data Source=C:\\in.xlsx;",
        });
        var quotedProvReport = SsisPortabilityAnalyzer.Analyze(quotedProvPkg);
        check(quotedProvReport.Findings.Any(f => f.RuleCode == "PORT004" && f.ProviderOrComponent == "Microsoft.ACE.OLEDB.16.0")
            && !quotedProvReport.Findings.Any(f => f.RuleCode == "PORT003"),
            "Quoted OLE DB Provider=\"Microsoft.ACE.OLEDB.16.0\" is extracted and classified as PORT004");

        // 5e. ManagedComponentHost distinguishes native ADO.NET vs Windows-only ODataSource vs custom 3rd-party component + embedded ScriptComponent scanning.
        var managedHostPkg = new DtsxPackage { ObjectName = "ManagedHostPkg" };
        var managedDf = new DtsxDataFlowPipeline();
        managedDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "20",
            RefId = "Package\\ManagedDf\\AdoSrc",
            Name = "AdoSrc",
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Properties = { new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "Microsoft.DataReaderSourceAdapter, Microsoft.SqlServer.ADONETSrc, Version=16.0.0.0" } },
        });
        managedDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "21",
            RefId = "Package\\ManagedDf\\CustomVendor",
            Name = "CustomVendor",
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Properties = { new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "KingswaySoft.IntegrationToolkit.Salesforce.SalesforceSourceComponent, KingswaySoft" } },
        });
        managedDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "22",
            RefId = "Package\\ManagedDf\\ODataSrc",
            Name = "ODataSrc",
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Properties = { new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "Microsoft.SqlServer.IntegrationServices.OData.ODataSource, Microsoft.SqlServer.IntegrationServices.ODataSrc" } },
        });
        var winScriptComp = new DtsxPipelineComponent
        {
            Id = "23",
            RefId = "Package\\ManagedDf\\WinScriptComp",
            Name = "WinScriptComp",
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Properties =
            {
                new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "Microsoft.ScriptComponentHost" },
                new DtsxComponentProperty { Name = "VSTAProjectName", Value = "SC_0123456789abcdef0123456789abcdef" },
                new DtsxComponentProperty { Name = "ScriptLanguage", Value = "CSharp" },
                new DtsxComponentProperty
                {
                    Name = "SourceCode",
                    IsArray = true,
                    RawElement = new XElement("property",
                        new XAttribute("name", "SourceCode"),
                        new XAttribute("isArray", "true"),
                        new XElement("arrayElements",
                            new XAttribute("arrayElementCount", "2"),
                            new XElement("arrayElement", "main.cs"),
                            new XElement("arrayElement", "using System.Windows.Forms; public class ScriptMain : UserComponent { }"))),
                },
            },
        };
        managedDf.Components.Add(winScriptComp);
        managedHostPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{M1000000-0000-0000-0000-000000000001}",
            RefId = "Package\\ManagedDf",
            ObjectName = "ManagedDf",
            CreationName = "Microsoft.Pipeline",
            DataFlow = managedDf,
        });
        var managedReport = SsisPortabilityAnalyzer.Analyze(managedHostPkg, new SsisPortabilityContext(
            RequiredExternalTools: ["bq"]));
        check(managedReport.Findings.Any(f => f.RuleCode == "PORT009" && f.NodeName == "CustomVendor")
            && managedReport.Findings.Any(f => f.RuleCode == "PORT011" && f.NodeName == "ODataSrc")
            && managedReport.Findings.Any(f => f.RuleCode == "PORT007" && f.NodeName == "WinScriptComp")
            && !managedReport.Findings.Any(f => f.NodeName == "AdoSrc")
            && managedReport.Findings.Any(f => f.Category == "externalTool" && f.ProviderOrComponent == "bq"),
            "ManagedComponentHost classifies native ADO.NET, custom 3rd-party (PORT009), OData (PORT011), embedded WinScriptComp (PORT007), and RequiredExternalTools");

        var missingToolVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(managedReport, new SsisExecutionTargetCapabilities(
            TargetId: "linux-no-bq",
            Kind: "localCrossPlatform",
            Os: "linux",
            Arch: "x64",
            InstalledTools: ["python3"]));
        check(!missingToolVerdict.CanExecute && missingToolVerdict.Blockers.Any(b => b.Category == "externalTool" && b.ProviderOrComponent == "bq"),
            "EvaluateForTarget blocks when RequiredExternalTools entry is absent from InstalledTools");

        // 5f. Non-OLEDB Windows connection (CACHE) referenced by Lookup emits PORT005 (not PORT004) and does NOT falsely block Windows targets.
        var cachePkg = new DtsxPackage { ObjectName = "CacheLookupPkg" };
        cachePkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{CA000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[LookupCache]",
            ObjectName = "LookupCache",
            CreationName = "CACHE",
            ConnectionString = "",
        });
        var cacheDf = new DtsxDataFlowPipeline();
        cacheDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "30",
            RefId = "Package\\CacheDf\\Lookup",
            Name = "Lookup",
            ComponentClassId = "Microsoft.Lookup",
            Connections = { new DtsxComponentConnection { Id = "31", Name = "CacheConnection", ConnectionManagerId = "{CA000000-0000-0000-0000-000000000001}" } },
        });
        cachePkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{CA000000-0000-0000-0000-000000000002}",
            RefId = "Package\\CacheDf",
            ObjectName = "CacheDf",
            CreationName = "Microsoft.Pipeline",
            DataFlow = cacheDf,
        });
        var cacheReport = SsisPortabilityAnalyzer.Analyze(cachePkg);
        var cacheWinVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(cacheReport, new SsisExecutionTargetCapabilities(
            TargetId: "win-local",
            Kind: "localWindows",
            Os: "win32",
            Arch: "x64",
            InstalledProviders: ["MSOLEDBSQL19"]));
        check(!cacheReport.Findings.Any(f => f.RuleCode == "PORT004") && cacheWinVerdict.CanExecute,
            "CACHE connection emits PORT005 (not PORT004) and executes cleanly on Windows host without CACHE in InstalledProviders");

        // 5g. Embedded ScriptComponent BinaryCode without .dll suffix (real SSIS VSTAProjectName naming) is scanned via PE MZ magic.
        var noExtBinPkg = new DtsxPackage { ObjectName = "NoExtBinPkg" };
        var noExtDf = new DtsxDataFlowPipeline();
        noExtDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "40",
            RefId = "Package\\NoExtDf\\BinScript",
            Name = "BinScript",
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Properties =
            {
                new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "Microsoft.ScriptComponentHost" },
                new DtsxComponentProperty { Name = "VSTAProjectName", Value = "SC_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
                new DtsxComponentProperty { Name = "ScriptLanguage", Value = "CSharp" },
                new DtsxComponentProperty
                {
                    Name = "BinaryCode",
                    IsArray = true,
                    RawElement = new XElement("property",
                        new XAttribute("name", "BinaryCode"),
                        new XAttribute("isArray", "true"),
                        new XElement("arrayElements",
                            new XAttribute("arrayElementCount", "2"),
                            new XElement("arrayElement", "SC_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
                            new XElement("arrayElement", Convert.ToBase64String(pinvokeBytes)))),
                },
            },
        });
        noExtBinPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{NE000000-0000-0000-0000-000000000001}",
            RefId = "Package\\NoExtDf",
            ObjectName = "NoExtDf",
            CreationName = "Microsoft.Pipeline",
            DataFlow = noExtDf,
        });
        var noExtReport = SsisPortabilityAnalyzer.Analyze(noExtBinPkg);
        check(noExtReport.Findings.Any(f => f.RuleCode == "PORT007" && f.NodeName == "BinScript"),
            "Embedded ScriptComponent BinaryCode without .dll suffix is scanned via PE MZ magic (PORT007)");

        // 5h. Visual Basic Tier A script does not advertise C#-only migrateTierB remediation.
        var vbPkg = new DtsxPackage { ObjectName = "VbScriptPkg" };
        var vbDf = new DtsxDataFlowPipeline();
        vbDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "41",
            RefId = "Package\\VbDf\\VbComp",
            Name = "VbComp",
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Properties =
            {
                new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "Microsoft.ScriptComponentHost" },
                new DtsxComponentProperty { Name = "VSTAProjectName", Value = "SC_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
                new DtsxComponentProperty { Name = "ScriptLanguage", Value = "VisualBasic" },
                new DtsxComponentProperty
                {
                    Name = "SourceCode",
                    IsArray = true,
                    RawElement = new XElement("property",
                        new XAttribute("name", "SourceCode"),
                        new XAttribute("isArray", "true"),
                        new XElement("arrayElements",
                            new XAttribute("arrayElementCount", "2"),
                            new XElement("arrayElement", "main.vb"),
                            new XElement("arrayElement", "Public Class ScriptMain\nEnd Class"))),
                },
            },
        });
        vbPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{VB000000-0000-0000-0000-000000000001}",
            RefId = "Package\\VbDf",
            ObjectName = "VbDf",
            CreationName = "Microsoft.Pipeline",
            DataFlow = vbDf,
        });
        var vbReport = SsisPortabilityAnalyzer.Analyze(vbPkg);
        check(vbReport.Findings.Any(f => f.RuleCode == "PORT007" && f.Remediation?.Kind == "switchTarget"),
            "a Visual Basic Tier A Script Component needs Windows SSIS without offering C#-only migration");

        // Local .NET runs Tier B components directly. Tier A Script Tasks' portability
        // through the facade does not apply to a Data Flow, even with pure IL.
        var script = vbDf.Components.Single();
        const string projectName = "SC_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        var componentProject = new ScriptComponentProject
        {
            VstaProjectName = projectName,
            BinaryItems = { new SsisScriptBinaryItem(projectName, pureIlBytes) }
        };
        ScriptComponentCodec.Write(script, componentProject);
        var tierA = SsisPortabilityAnalyzer.Analyze(vbPkg);
        check(tierA.Summary.WindowsRequiredCount > 0 && tierA.Summary.TranslatedCount == 0
            && SsisPortabilityAnalyzer.EvaluateForTarget(tierA, macLocalCaps).Blockers.Any(f =>
                f.RuleCode == "PORT007" && f.NodeName == script.Name && f.Message.Contains("Tier A Script Component", StringComparison.Ordinal))
            && SsisPortabilityAnalyzer.EvaluateForTarget(tierA, winRemoteWithAce).CanExecute,
            "a pure IL Tier A Script Component blocks Local .NET and remains eligible for Windows SSIS");
        var worker = CompileInMemory("Terminal.Worker", """
            using Varia.Ssis.ScriptSdk;
            public sealed class Terminal : VariaTransformComponent<SsisRow> { }
            """, [File.ReadAllBytes(typeof(SsisRow).Assembly.Location)]);
        componentProject.BinaryItems.Add(new SsisScriptBinaryItem("Terminal.Worker.dll", worker));
        ScriptComponentCodec.Write(script, componentProject);
        var tierB = SsisPortabilityAnalyzer.Analyze(vbPkg);
        check(tierB.Summary.WindowsRequiredCount == 0 && tierB.Summary.TranslatedCount == 0
            && SsisPortabilityAnalyzer.EvaluateForTarget(tierB, macLocalCaps).CanExecute,
            "a staged Tier B worker without its sidecar still runs on Local .NET beside the native proxy");

        // 5i. Truncation fail-closed: > MaxFindings low-tier findings + 1 WindowsRequired blocker preserves blocker & fails closed.
        var bigPkg = new DtsxPackage { ObjectName = "HugePkg" };
        bigPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{B1000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[SqlConn]",
            ObjectName = "SqlConn",
            CreationName = "OLEDB",
            ConnectionString = "Data Source=sql;Provider=MSOLEDBSQL19;",
        });
        for (var i = 0; i < SsisPortabilityAnalyzer.MaxFindings + 25; i++)
        {
            bigPkg.Executables.Add(new DtsxExecutable
            {
                DtsId = $"{{B2000000-0000-0000-0000-{i:D12}}}",
                RefId = $"Package\\Sql_{i}",
                ObjectName = $"Sql_{i}",
                CreationName = "Microsoft.ExecuteSQLTask",
                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                    new XElement("SqlTaskData", new XAttribute("Connection", "{B1000000-0000-0000-0000-000000000001}"))),
            });
        }
        bigPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{B3000000-0000-0000-0000-000000000001}",
            RefId = "Package\\WinTaskAtEnd",
            ObjectName = "WinTaskAtEnd",
            CreationName = "Microsoft.MessageQueueTask",
        });
        var bigReport = SsisPortabilityAnalyzer.Analyze(bigPkg);
        var bigVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(bigReport, macLocalCaps);
        check(bigReport.Truncated && bigReport.OverallTier == SsisPortabilityTier.WindowsRequired && !bigVerdict.CanExecute,
            "Truncated report (> MaxFindings) preserves higher-tier blockers and fails closed in EvaluateForTarget");

        // 5j. Truncated report containing PORT010 (hardcoded Windows path) + >1000 PORT003 does NOT emit false-positive PORT000 on Windows target.
        var winTruncPkg = new DtsxPackage { ObjectName = "WinTruncPathPkg" };
        winTruncPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{W1000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[LocalCsv]",
            ObjectName = "LocalCsv",
            CreationName = "FLATFILE",
            ConnectionString = "C:\\etl\\data.csv",
        });
        winTruncPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{W2000000-0000-0000-0000-000000000002}",
            RefId = "Package.ConnectionManagers[SqlConn]",
            ObjectName = "SqlConn",
            CreationName = "OLEDB",
            ConnectionString = "Data Source=sql;Provider=MSOLEDBSQL19;",
        });
        for (var i = 0; i < SsisPortabilityAnalyzer.MaxFindings + 10; i++)
        {
            winTruncPkg.Executables.Add(new DtsxExecutable
            {
                DtsId = $"{{W3000000-0000-0000-0000-{i:D12}}}",
                RefId = $"Package\\Sql_{i}",
                ObjectName = $"Sql_{i}",
                CreationName = "Microsoft.ExecuteSQLTask",
                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                    new XElement("SqlTaskData", new XAttribute("Connection", "{W2000000-0000-0000-0000-000000000002}"))),
            });
        }
        var winTruncReport = SsisPortabilityAnalyzer.Analyze(winTruncPkg);
        var winTruncVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(winTruncReport, new SsisExecutionTargetCapabilities(
            TargetId: "win-local",
            Kind: "localWindows",
            Os: "win32",
            Arch: "x64",
            InstalledProviders: ["MSOLEDBSQL19"]));
        check(winTruncReport.Truncated && winTruncVerdict.CanExecute && !winTruncVerdict.Blockers.Any(b => b.RuleCode == "PORT000"),
            "Truncated report with PORT010 does not emit false-positive PORT000 on Windows target");

        // 5k. Round 4 truncation & provider-prefix edge cases:
        //  (1) 1000 PORT010 + 1 WindowsRequired task on localCrossPlatform (win32) fails closed with PORT000.
        var satPort010Pkg = new DtsxPackage { ObjectName = "SatPort010Pkg" };
        for (var i = 0; i < SsisPortabilityAnalyzer.MaxFindings; i++)
        {
            satPort010Pkg.ConnectionManagers.Add(new ConnectionManagerDocument
            {
                DtsId = $"{{S1000000-0000-0000-0000-{i:D12}}}",
                RefId = $"Package.ConnectionManagers[F_{i}]",
                ObjectName = $"F_{i}",
                CreationName = "FLATFILE",
                ConnectionString = $"C:\\etl\\f_{i}.csv",
            });
        }
        satPort010Pkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{S2000000-0000-0000-0000-000000000001}",
            RefId = "Package\\Msmq",
            ObjectName = "Msmq",
            CreationName = "Microsoft.MessageQueueTask",
        });
        var satPort010Report = SsisPortabilityAnalyzer.Analyze(satPort010Pkg);
        var satLocalWin32Verdict = SsisPortabilityAnalyzer.EvaluateForTarget(satPort010Report, new SsisExecutionTargetCapabilities(
            TargetId: "local-dotnet-win",
            Kind: "localCrossPlatform",
            Os: "win32",
            Arch: "x64"));
        check(satPort010Report.Truncated && !satLocalWin32Verdict.CanExecute && satLocalWin32Verdict.Blockers.Any(b => b.RuleCode == "PORT000"),
            "Truncated 1000 PORT010 + WindowsRequired task fails closed on localCrossPlatform (win32)");

        //  (2) 1000 PORT010 + 1 missing PORT004 on localWindows without ACE.OLEDB fails closed with PORT000.
        satPort010Pkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{S3000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[AceEnd]",
            ObjectName = "AceEnd",
            CreationName = "OLEDB",
            ConnectionString = "Provider=Microsoft.ACE.OLEDB.16.0;Data Source=C:\\a.xlsx;",
        });
        var satAceReport = SsisPortabilityAnalyzer.Analyze(satPort010Pkg);
        var satWinCapVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(satAceReport, new SsisExecutionTargetCapabilities(
            TargetId: "win-no-ace",
            Kind: "localWindows",
            Os: "win32",
            Arch: "x64",
            InstalledProviders: ["MSOLEDBSQL19"]));
        check(!satWinCapVerdict.CanExecute && satWinCapVerdict.Blockers.Any(b => b.RuleCode == "PORT000"),
            "Truncated 1000 PORT010 + missing PORT004 fails closed on Windows target with probed InstalledProviders");

        //  (3) 1 ODBC (PORT013) + 1000 PORT003 does NOT evict PORT013 and blocks POSIX without unixODBC.
        var odbcFloodPkg = new DtsxPackage { ObjectName = "OdbcFloodPkg" };
        odbcFloodPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{O1000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[MyOdbc]",
            ObjectName = "MyOdbc",
            CreationName = "ODBC",
            ConnectionString = "Dsn=Warehouse;",
        });
        odbcFloodPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{O2000000-0000-0000-0000-000000000002}",
            RefId = "Package.ConnectionManagers[MySql]",
            ObjectName = "MySql",
            CreationName = "OLEDB",
            ConnectionString = "Data Source=sql;Provider=MSOLEDBSQL19;",
        });
        for (var i = 0; i < SsisPortabilityAnalyzer.MaxFindings + 5; i++)
        {
            odbcFloodPkg.Executables.Add(new DtsxExecutable
            {
                DtsId = $"{{O3000000-0000-0000-0000-{i:D12}}}",
                RefId = $"Package\\Sql_{i}",
                ObjectName = $"Sql_{i}",
                CreationName = "Microsoft.ExecuteSQLTask",
                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                    new XElement("SqlTaskData", new XAttribute("Connection", "{O2000000-0000-0000-0000-000000000002}"))),
            });
        }
        var odbcFloodReport = SsisPortabilityAnalyzer.Analyze(odbcFloodPkg);
        var odbcPosixVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(odbcFloodReport, macLocalCaps);
        check(!odbcPosixVerdict.CanExecute && odbcPosixVerdict.Blockers.Any(b => b.RuleCode == "PORT013"),
            "PORT013 (ODBC) is never evicted by PORT003 spam and blocks POSIX targets without unixODBC");

        //  (4) Vague prefix "Microsoft" in InstalledProviders does NOT satisfy Microsoft.ACE.OLEDB.16.0.
        var vagueProvVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(quotedProvReport, new SsisExecutionTargetCapabilities(
            TargetId: "win-vague-prov",
            Kind: "localWindows",
            Os: "win32",
            Arch: "x64",
            InstalledProviders: ["Microsoft", "Microsoft.ACE"]));
        check(!vagueProvVerdict.CanExecute && vagueProvVerdict.Blockers.Any(b => b.RuleCode == "PORT004"),
            "MatchesOleDbProvider rejects vague non-version prefixes like 'Microsoft' and 'Microsoft.ACE'");

        // 5l. Round 5 truncation fail-closed checks:
        //  (1) Pure-IL PORT009 custom extension is NOT evicted by 1000 PORT003 tasks and still blocks Windows target missing it.
        var pureIlFloodPkg = new DtsxPackage { ObjectName = "PureIlFloodPkg" };
        pureIlFloodPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{PF000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[SqlConn]",
            ObjectName = "SqlConn",
            CreationName = "OLEDB",
            ConnectionString = "Data Source=sql;Provider=MSOLEDBSQL19;",
        });
        for (var i = 0; i < SsisPortabilityAnalyzer.MaxFindings; i++)
        {
            pureIlFloodPkg.Executables.Add(new DtsxExecutable
            {
                DtsId = $"{{PF100000-0000-0000-0000-{i:D12}}}",
                RefId = $"Package\\Sql_{i}",
                ObjectName = $"Sql_{i}",
                CreationName = "Microsoft.ExecuteSQLTask",
                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                    new XElement("SqlTaskData", new XAttribute("Connection", "{PF000000-0000-0000-0000-000000000001}"))),
            });
        }
        pureIlFloodPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{PF200000-0000-0000-0000-000000000001}",
            RefId = "Package\\PureIlCustom",
            ObjectName = "PureIlCustom",
            CreationName = "Contoso.BigQueryCliTask",
        });
        var pureIlFloodReport = SsisPortabilityAnalyzer.Analyze(pureIlFloodPkg, new SsisPortabilityContext(
            CustomAssemblyBytes: new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase) { ["Contoso.BigQueryCliTask"] = pureIlBytes }));
        var pureIlFloodWinVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(pureIlFloodReport, new SsisExecutionTargetCapabilities(
            TargetId: "win-no-ext",
            Kind: "localWindows",
            Os: "win32",
            Arch: "x64",
            InstalledProviders: ["MSOLEDBSQL19"],
            InstalledExtensions: []));
        check(!pureIlFloodWinVerdict.CanExecute && pureIlFloodWinVerdict.Blockers.Any(b => b.RuleCode == "PORT009"),
            "Pure-IL PORT009 custom extension survives PORT003 task flood and blocks Windows host missing it");

        //  (2) 1001 RequiredExternalTools on Linux localCrossPlatform with 1000 installed fails closed with PORT000.
        var manyTools = Enumerable.Range(0, SsisPortabilityAnalyzer.MaxFindings + 1).Select(i => $"tool_{i}").ToList();
        var emptyNodeIdPkg = new DtsxPackage { ObjectName = "ManyToolsPkg" };
        emptyNodeIdPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "",
            RefId = "",
            ObjectName = "EmptyIdAce",
            CreationName = "OLEDB",
            ConnectionString = "Provider=Microsoft.ACE.OLEDB.16.0;Data Source=C:\\x.xlsx;",
        });
        var manyToolsReport = SsisPortabilityAnalyzer.Analyze(emptyNodeIdPkg, new SsisPortabilityContext(
            RequiredExternalTools: manyTools));
        var manyToolsLinuxVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(manyToolsReport, new SsisExecutionTargetCapabilities(
            TargetId: "linux-missing-last-tool",
            Kind: "localCrossPlatform",
            Os: "linux",
            Arch: "x64",
            SupportsUnixOdbc: true,
            InstalledTools: manyTools.Take(SsisPortabilityAnalyzer.MaxFindings).ToList()));
        check(manyToolsReport.OverallTier == SsisPortabilityTier.WindowsRequired
            && !manyToolsLinuxVerdict.CanExecute && manyToolsLinuxVerdict.Blockers.Any(b => b.RuleCode == "PORT000"),
            "Evicted empty-nodeId PORT004 preserves OverallTier=WindowsRequired and truncated PORT014 fails closed on Linux");

        // 5m. Round 6 minimum-priority eviction + MaxWalkDepth fail-closed + case-insensitive VB + direct ScriptComponentHost checks:
        //  (1) 1 PORT003 conn + 998 PORT003 tasks (prio 40) + 1 PORT006 at slot 999 (prio 60) + 1 PORT014 (prio 90) evicts prio 40, NOT PORT006!
        var minEvictPkg = new DtsxPackage { ObjectName = "MinEvictPkg" };
        minEvictPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{ME000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[SqlConn]",
            ObjectName = "SqlConn",
            CreationName = "OLEDB",
            ConnectionString = "Data Source=sql;Provider=MSOLEDBSQL19;",
        });
        for (var i = 0; i < SsisPortabilityAnalyzer.MaxFindings - 2; i++)
        {
            minEvictPkg.Executables.Add(new DtsxExecutable
            {
                DtsId = $"{{ME100000-0000-0000-0000-{i:D12}}}",
                RefId = $"Package\\Sql_{i}",
                ObjectName = $"Sql_{i}",
                CreationName = "Microsoft.ExecuteSQLTask",
                RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                    new XElement("SqlTaskData", new XAttribute("Connection", "{ME000000-0000-0000-0000-000000000001}"))),
            });
        }
        minEvictPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{ME200000-0000-0000-0000-000000000001}",
            RefId = "Package\\MsmqLastSlot",
            ObjectName = "MsmqLastSlot",
            CreationName = "Microsoft.MessageQueueTask",
        });
        var minEvictReport = SsisPortabilityAnalyzer.Analyze(minEvictPkg, new SsisPortabilityContext(RequiredExternalTools: ["python3"]));
        var minEvictVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(minEvictReport, new SsisExecutionTargetCapabilities(
            TargetId: "linux-py",
            Kind: "localCrossPlatform",
            Os: "linux",
            Arch: "x64",
            InstalledTools: ["python3"]));
        check(!minEvictVerdict.CanExecute && minEvictVerdict.Blockers.Any(b => b.RuleCode == "PORT006"),
            "Minimum-priority eviction evicts prio-40 PORT003 instead of prio-60 PORT006 when PORT014 arrives");

        //  (2) Deep container nesting (> MaxWalkDepth) fails closed with PORT000.
        var deepPkg = new DtsxPackage { ObjectName = "DeepNestPkg" };
        DtsxExecutable? cursor = null;
        for (var d = 0; d <= SsisPortabilityAnalyzer.MaxWalkDepth + 1; d++)
        {
            var seqCont = new DtsxExecutable
            {
                DtsId = $"{{DN000000-0000-0000-0000-{d:D12}}}",
                RefId = $"Package\\Seq_{d}",
                ObjectName = $"Seq_{d}",
                CreationName = "STOCK:SEQUENCE",
            };
            if (cursor is null) deepPkg.Executables.Add(seqCont);
            else cursor.Executables.Add(seqCont);
            cursor = seqCont;
        }
        var deepReport = SsisPortabilityAnalyzer.Analyze(deepPkg);
        check(deepReport.Truncated && deepReport.Findings.Any(f => f.RuleCode == "PORT000" && f.Tier == SsisPortabilityTier.MissingDependency),
            "WalkExecutables exceeding MaxWalkDepth fails closed with PORT000 MissingDependency");

        //  (2b) 1000 PORT010 + >MaxWalkDepth nesting preserves PORT000 (prio 100) and fails closed on unprobed localWindows.
        for (var i = 0; i < SsisPortabilityAnalyzer.MaxFindings; i++)
        {
            deepPkg.ConnectionManagers.Add(new ConnectionManagerDocument
            {
                DtsId = $"{{DP000000-0000-0000-0000-{i:D12}}}",
                RefId = $"Package.ConnectionManagers[F_{i}]",
                ObjectName = $"F_{i}",
                CreationName = "FLATFILE",
                ConnectionString = $"C:\\etl\\d_{i}.csv",
            });
        }
        var deepFloodReport = SsisPortabilityAnalyzer.Analyze(deepPkg);
        var deepFloodWinVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(deepFloodReport, new SsisExecutionTargetCapabilities(
            TargetId: "win-unprobed",
            Kind: "localWindows",
            Os: "win32",
            Arch: "x64"));
        check(!deepFloodWinVerdict.CanExecute && deepFloodWinVerdict.Blockers.Any(b => b.RuleCode == "PORT000"),
            "PORT000 depth-limit finding (prio 100) survives 1000 PORT010 flood and fails closed on unprobed localWindows");

        //  (3) Lowercase VB Windows API (`imports system.windows.forms`), direct ComponentClassId="Microsoft.ScriptComponentHost" stub & binary-only P/Invoke component.
        var vbLowerPkg = new DtsxPackage { ObjectName = "VbLowerPkg" };
        var vbLowerDf = new DtsxDataFlowPipeline();
        vbLowerDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "50",
            RefId = "Package\\Df\\VbLower",
            Name = "VbLower",
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Properties =
            {
                new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "Microsoft.ScriptComponentHost" },
                new DtsxComponentProperty { Name = "VSTAProjectName", Value = "SC_cccccccccccccccccccccccccccccccc" },
                new DtsxComponentProperty { Name = "ScriptLanguage", Value = "VisualBasic" },
                new DtsxComponentProperty
                {
                    Name = "SourceCode",
                    IsArray = true,
                    RawElement = new XElement("property",
                        new XAttribute("name", "SourceCode"),
                        new XAttribute("isArray", "true"),
                        new XElement("arrayElements",
                            new XAttribute("arrayElementCount", "2"),
                            new XElement("arrayElement", "main.vb"),
                            new XElement("arrayElement", "imports system.windows.forms\nPublic Class ScriptMain\nEnd Class"))),
                },
            },
        });
        vbLowerDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "51",
            RefId = "Package\\Df\\DirectScriptHostStub",
            Name = "DirectScriptHostStub",
            ComponentClassId = "Microsoft.ScriptComponentHost",
        });
        vbLowerDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "52",
            RefId = "Package\\Df\\DirectScriptHostBin",
            Name = "DirectScriptHostBin",
            ComponentClassId = "Microsoft.ScriptComponentHost",
            Properties =
            {
                new DtsxComponentProperty { Name = "VSTAProjectName", Value = "SC_dddddddddddddddddddddddddddddddd" },
                new DtsxComponentProperty
                {
                    Name = "BinaryCode",
                    IsArray = true,
                    RawElement = new XElement("property",
                        new XAttribute("name", "BinaryCode"),
                        new XAttribute("isArray", "true"),
                        new XElement("arrayElements",
                            new XAttribute("arrayElementCount", "2"),
                            new XElement("arrayElement", "SC_dddddddddddddddddddddddddddddddd"),
                            new XElement("arrayElement", Convert.ToBase64String(pinvokeBytes)))),
                },
            },
        });
        vbLowerPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{VL000000-0000-0000-0000-000000000001}",
            RefId = "Package\\Df",
            ObjectName = "Df",
            CreationName = "Microsoft.Pipeline",
            DataFlow = vbLowerDf,
        });
        var vbLowerReport = SsisPortabilityAnalyzer.Analyze(vbLowerPkg);
        check(vbLowerReport.Findings.Any(f => f.RuleCode == "PORT007" && f.NodeName == "VbLower")
            && vbLowerReport.Findings.Any(f => f.RuleCode == "PORT007" && f.NodeName == "DirectScriptHostStub")
            && vbLowerReport.Findings.Any(f => f.RuleCode == "PORT007" && f.NodeName == "DirectScriptHostBin"),
            "case-insensitive VB scanner, direct ScriptComponentHost stub and P/Invoke component all require Windows SSIS");

        // 6. Roslyn ScriptTierMigrator (Varia.Ssis.ScriptLangHost) — Tier A ScriptTask & ScriptComponent -> compiles cleanly against real Varia.Ssis.ScriptSdk!
        const string tierAScriptTask = """
            #region Namespaces
            using System;
            using Microsoft.SqlServer.Dts.Runtime;
            using Microsoft.SqlServer.Dts.Tasks.ScriptTask;
            #endregion

            namespace ST_Sample
            {
                internal static class Helper { public static void Main() { } }

                [Microsoft.SqlServer.Dts.Tasks.ScriptTask.SSISScriptTaskEntryPointAttribute]
                public partial class ScriptMain : Microsoft.SqlServer.Dts.Tasks.ScriptTask.VSTARTScriptObjectModelBase
                {
                    public void Main()
                    {
                        Dts.TaskResult = (int)ScriptResults.Failure;
                        var val = Dts.Variables["User::BatchId"].Value;
                        bool fireAgain = false;
                        Dts.Events.FireInformation(0, "ScriptMain", "Batch " + val, "", 0, ref fireAgain);
                        if (val is null) return;
                        Dts.TaskResult = val is not null ? (int)ScriptResults.Success : (int)ScriptResults.Failure;
                    }

                    #region ScriptResults declaration
                    enum ScriptResults
                    {
                        Success = Microsoft.SqlServer.Dts.Runtime.DTSExecResult.Success,
                        Failure = Microsoft.SqlServer.Dts.Runtime.DTSExecResult.Failure
                    };
                    #endregion
                }
            }
            """;
        var taskMig = ScriptTierMigrator.Migrate(new ScriptLangMigrateTierBRequest(
            Kind: "scriptTask",
            Files: [
                new ScriptLangFileInput("ScriptMain.cs", tierAScriptTask),
                new ScriptLangFileInput("DtsVariables.g.cs", "using Microsoft.SqlServer.Dts.Runtime;\npublic class GeneratedVars { }"),
            ]), CancellationToken.None);
        check(taskMig.CanMigrate && taskMig.Blockers.Count == 0 && taskMig.Files.Count == 2
            && taskMig.Files[0].Changed && !taskMig.Files[1].Changed,
            "Roslyn ScriptTierMigrator migrates pure-IL SSDT ScriptTask (stripping enum ScriptResults) and skips *.g.cs");
        var rewrittenTask = taskMig.Files[0].MigratedContent;
        check(rewrittenTask.Contains("using Varia.Ssis.ScriptSdk;", StringComparison.Ordinal)
            && rewrittenTask.Contains(": VariaScriptTask", StringComparison.Ordinal)
            && rewrittenTask.Contains("public override ScriptTaskResult Execute(SsisTaskContext context)", StringComparison.Ordinal)
            && rewrittenTask.Contains("context.Variables[\"User::BatchId\"]", StringComparison.Ordinal)
            && rewrittenTask.Contains("context.Events.FireInformation(0, \"ScriptMain\", \"Batch \" + val);", StringComparison.Ordinal)
            && rewrittenTask.Contains("public static void Main()", StringComparison.Ordinal)
            && !rewrittenTask.Contains("enum ScriptResults", StringComparison.Ordinal)
            && !rewrittenTask.Contains("VSTARTScriptObjectModelBase", StringComparison.Ordinal)
            && !rewrittenTask.Contains("SSISScriptTaskEntryPointAttribute", StringComparison.Ordinal),
            "Roslyn ScriptTierMigrator rewrote SSDT ScriptTask boilerplate to real Varia.Ssis.ScriptSdk API");
        CompileAgainstScriptSdk("MigratedTaskTest", rewrittenTask);
        check(true, "Migrated Tier B ScriptTask compiles with 0 errors against real Varia.Ssis.ScriptSdk");

        const string tierAComp = """
            using System;
            using Microsoft.SqlServer.Dts.Pipeline.Wrapper;
            public class ScriptMain : UserComponent
            {
                public override void PreExecute()
                {
                    base.PreExecute();
                }
                public override void PostExecute()
                {
                    base.PostExecute();
                }
                public override void Input0_ProcessInputRow(Input0Buffer row)
                {
                    if (!row.CustomerName_IsNull)
                    {
                        var x = row.CustomerName;
                        row.CustomerName = x?.ToString()?.Trim();
                        if (x is not null) row.CustomerName_IsNull = false;
                    }
                    else
                    {
                        row.CustomerName_IsNull = true;
                    }
                }
            }
            """;
        var compMig = ScriptTierMigrator.Migrate(new ScriptLangMigrateTierBRequest(
            Kind: "scriptComponent",
            ComponentRole: "transform",
            Files: [new ScriptLangFileInput("main.cs", tierAComp)]), CancellationToken.None);
        var rewrittenComp = compMig.Files[0].MigratedContent;
        check(compMig.CanMigrate
            && rewrittenComp.Contains("VariaTransformComponent<SsisRow>", StringComparison.Ordinal)
            && rewrittenComp.Contains("base.PreExecute(context);", StringComparison.Ordinal)
            && rewrittenComp.Contains("ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)", StringComparison.Ordinal)
            && rewrittenComp.Contains("row.IsNull(\"CustomerName\")", StringComparison.Ordinal)
            && rewrittenComp.Contains("row.SetNull(\"CustomerName\");", StringComparison.Ordinal)
            && rewrittenComp.Contains("row[\"CustomerName\"]", StringComparison.Ordinal),
            "Roslyn ScriptTierMigrator rewrites Tier A ScriptComponent (base.PreExecute, IsNull/SetNull, _IsNull=false, lowercase row)");
        CompileAgainstScriptSdk("MigratedCompTest", rewrittenComp);
        check(true, "Migrated Tier B ScriptComponent compiles with 0 errors against real Varia.Ssis.ScriptSdk");
        check(compMig.Warnings.Any(w => w.Symbol.Contains("CustomerName_IsNull", StringComparison.Ordinal) && w.Line > 1),
            "RowParamRewriter reports accurate non-1 source line numbers for warnings");

        // 6b. DTSExecResult.Success / Failure direct assignment compiles cleanly against Varia.Ssis.ScriptSdk.
        const string dtsExecResultScript = """
            using Microsoft.SqlServer.Dts.Runtime;
            using Microsoft.SqlServer.Dts.Tasks.ScriptTask;
            public partial class ScriptMain : VSTARTScriptObjectModelBase
            {
                public void Main()
                {
                    Dts.TaskResult = (int)DTSExecResult.Success;
                }
            }
            """;
        var dtsResMig = ScriptTierMigrator.Migrate(new ScriptLangMigrateTierBRequest(
            Kind: "scriptTask",
            Files: [new ScriptLangFileInput("ScriptMain.cs", dtsExecResultScript)]), CancellationToken.None);
        check(dtsResMig.CanMigrate && dtsResMig.Files[0].MigratedContent.Contains("taskResult = ScriptTaskResult.Success;", StringComparison.Ordinal),
            "ScriptTierMigrator rewrites (int)DTSExecResult.Success to ScriptTaskResult.Success");
        CompileAgainstScriptSdk("MigratedDtsExecResultTest", dtsResMig.Files[0].MigratedContent);
        check(true, "Migrated DTSExecResult ScriptTask compiles with 0 errors against Varia.Ssis.ScriptSdk");

        // 6c. Visual Basic (.vb) scripts and [ComImport] / [LibraryImport] are explicitly blocked by ScriptTierMigrator.
        var vbMig = ScriptTierMigrator.Migrate(new ScriptLangMigrateTierBRequest(
            Kind: "scriptTask",
            Files: [new ScriptLangFileInput("ScriptMain.vb", "Public Class ScriptMain\nEnd Class")]), CancellationToken.None);
        check(!vbMig.CanMigrate && vbMig.Blockers.Any(b => b.Symbol == "VisualBasic"),
            "ScriptTierMigrator explicitly blocks .vb scripts (CanMigrate == false)");

        var comAttrMig = ScriptTierMigrator.Migrate(new ScriptLangMigrateTierBRequest(
            Kind: "scriptTask",
            Files: [new ScriptLangFileInput("ComStub.cs", "using System.Runtime.InteropServices;\n[ComImport, Guid(\"00024500-0000-0000-C000-000000000046\")]\npublic interface IX {}\npublic static partial class N { [LibraryImport(\"k32.dll\")] public static partial void F(); }")]), CancellationToken.None);
        check(!comAttrMig.CanMigrate && comAttrMig.Blockers.Count >= 2,
            "ScriptTierMigrator blocks both [ComImport] and [LibraryImport] attributes");

        // 6d. User file ending with BufferWrapper.cs (e.g., MyBufferWrapper.cs) is NOT skipped, and verbatim @column + expr-bodied PreExecute compile cleanly.
        var userWrapperMig = ScriptTierMigrator.Migrate(new ScriptLangMigrateTierBRequest(
            Kind: "scriptTask",
            Files: [new ScriptLangFileInput("MyBufferWrapper.cs", "using System.Runtime.InteropServices;\npublic class X { [DllImport(\"kernel32.dll\")] static extern void F(); }")]), CancellationToken.None);
        check(!userWrapperMig.CanMigrate && userWrapperMig.Blockers.Count >= 1,
            "ScriptTierMigrator scans user files named MyBufferWrapper.cs (only skips exact BufferWrapper.cs)");

        const string verbatimComp = """
            using System;
            using Microsoft.SqlServer.Dts.Pipeline.Wrapper;
            public class ScriptMain : UserComponent
            {
                public override void PreExecute() => base.PreExecute();
                public override void Input0_ProcessInputRow(Input0Buffer Row)
                {
                    var e = Row.@event;
                    Row.@default_IsNull = true;
                }
            }
            """;
        var verbatimMig = ScriptTierMigrator.Migrate(new ScriptLangMigrateTierBRequest(
            Kind: "scriptComponent",
            ComponentRole: "transform",
            Files: [new ScriptLangFileInput("main.cs", verbatimComp)]), CancellationToken.None);
        var verbatimOut = verbatimMig.Files[0].MigratedContent;
        check(verbatimMig.CanMigrate
            && verbatimOut.Contains("base.PreExecute(context);", StringComparison.Ordinal)
            && verbatimOut.Contains("row[\"event\"]", StringComparison.Ordinal)
            && verbatimOut.Contains("row.SetNull(\"default\");", StringComparison.Ordinal)
            && !verbatimOut.Contains("\"@event\"", StringComparison.Ordinal),
            "ScriptTierMigrator handles expression-bodied PreExecute and strips @ prefix from verbatim column identifiers");
        CompileAgainstScriptSdk("MigratedVerbatimCompTest", verbatimOut);
        check(true, "Expression-bodied PreExecute + verbatim @column ScriptComponent compiles cleanly against Varia.Ssis.ScriptSdk");

        // 6e. Expression-bodied Main() assigning Dts.TaskResult compiles cleanly and preserves Failure result.
        const string exprMainScript = """
            using Microsoft.SqlServer.Dts.Tasks.ScriptTask;
            public partial class ScriptMain : VSTARTScriptObjectModelBase
            {
                public void Main() => Dts.TaskResult = (int)ScriptResults.Failure;
            }
            """;
        var exprMainMig = ScriptTierMigrator.Migrate(new ScriptLangMigrateTierBRequest(
            Kind: "scriptTask",
            Files: [new ScriptLangFileInput("ScriptMain.cs", exprMainScript)]), CancellationToken.None);
        var exprMainOut = exprMainMig.Files[0].MigratedContent;
        check(exprMainMig.CanMigrate
            && exprMainOut.Contains("taskResult = ScriptTaskResult.Failure;", StringComparison.Ordinal)
            && exprMainOut.Contains("return taskResult;", StringComparison.Ordinal),
            "Expression-bodied Main() => Dts.TaskResult = ... rewrites properly and preserves Failure");
        CompileAgainstScriptSdk("MigratedExprMainTest", exprMainOut);
        check(true, "Expression-bodied Main() => Dts.TaskResult compiles with 0 errors against Varia.Ssis.ScriptSdk");

        // Verify ScriptTierMigrator rejects path traversal via ScriptLangPathGuard.
        var pathTraversalRejected = false;
        try
        {
            ScriptTierMigrator.Migrate(new ScriptLangMigrateTierBRequest(
                Kind: "scriptTask",
                Files: [new ScriptLangFileInput("../escape.cs", "public class X {}")]), CancellationToken.None);
        }
        catch (ScriptLangException)
        {
            pathTraversalRejected = true;
        }
        check(pathTraversalRejected, "ScriptTierMigrator rejects ../ path traversal via ScriptLangPathGuard");

        const string winFormsScript = """
            namespace WinOnlyNs
            {
                using System.Windows.Forms;
                using System.Runtime.InteropServices;
                public class ScriptMain
                {
                    [DllImport("user32.dll")]
                    private static extern int MessageBeep(uint uType);
                    public void Main()
                    {
                        var bmp = typeof(System.Drawing.Bitmap);
                        MessageBox.Show("Hi" + bmp);
                    }
                }
            }
            """;
        var blockedMig = ScriptTierMigrator.Migrate(new ScriptLangMigrateTierBRequest(
            Kind: "scriptTask",
            Files: [new ScriptLangFileInput("ScriptMain.cs", winFormsScript)]), CancellationToken.None);
        check(!blockedMig.CanMigrate && blockedMig.Blockers.Count >= 3,
            "Roslyn ScriptTierMigrator flags namespace-scoped using, [DllImport], and qualified System.Drawing.Bitmap as blockers");

        // 6b. PR 8F-1 Hybrid Split Portability Guardrails:
        //  (1) EvaluateHybridEligibility on eligible mixed package returns RemoteTargetNodeIds for leaf only.
        var mixedHybridElig = SsisPortabilityAnalyzer.EvaluateHybridEligibility(mixedPkg, new SsisPortabilityContext(
            CustomAssemblyBytes: new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase)
            {
                ["Contoso.BigQueryCliTask"] = pureIlBytes,
            }));
        check(mixedHybridElig.Eligible
            && mixedHybridElig.BlockedReasons.Count == 0
            && mixedHybridElig.WindowsRequiredLeafNodeIds.Contains("{E2000000-0000-0000-0000-000000000002}")
            && !mixedHybridElig.WindowsRequiredLeafNodeIds.Contains("{E1000000-0000-0000-0000-000000000001}"),
            "EvaluateHybridEligibility selects only Windows-only leaf nodes for mixed eligible package");

        var hybridTargetCaps = new SsisExecutionTargetCapabilities(
            TargetId: "hybrid:remote:win-etl-01",
            Kind: "hybridSplit",
            Os: "linux",
            Arch: "x64",
            SsisBand: "17.0",
            InstalledProviders: ["Microsoft.Data.SqlClient", "MSOLEDBSQL19", "Microsoft.ACE.OLEDB.16.0"],
            InstalledExtensions: ["Contoso.BigQueryCliTask"],
            SupportsWindowsAuth: true,
            SupportsMsdtc: false,
            SupportsUnixOdbc: true);
        var hybridVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(staticReport, hybridTargetCaps);
        check(hybridVerdict.CanExecute && hybridVerdict.Blockers.Count == 0
            && staticReport.Summary.HybridLeafNodeIds is { Count: 1 }
            && staticReport.Summary.HybridLeafNodeIds[0] == "{E2000000-0000-0000-0000-000000000002}",
            "EvaluateForTarget allows eligible mixed package on hybridSplit target and HybridLeafNodeIds excludes Connection Managers (M4)");

        //  (2) Guardrail 1 (M1): Default TransactionOption=Supported with NO Required ancestor does NOT falsely block Hybrid Split;
        //      TransactionOption=Required parent -> Supported child wrapping Windows-only leaf DOES block; NotSupported child clears it!
        var supportedOnlyPkg = new DtsxPackage { ObjectName = "SupportedOnlyPkg" };
        supportedOnlyPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{TX000000-0000-0000-0000-000000000009}",
            RefId = "Package\\LocalExpr",
            ObjectName = "LocalExpr",
            CreationName = "Microsoft.ExpressionTask",
        });
        var supportedSeq = new DtsxExecutable
        {
            DtsId = "{TX000000-0000-0000-0000-000000000010}",
            RefId = "Package\\SupportedSeq",
            ObjectName = "SupportedSeq",
            CreationName = "STOCK:SEQUENCE",
        };
        supportedSeq.UnknownAttributes[SsisNamespaces.Dts + "TransactionOption"] = "Supported";
        supportedSeq.Executables.Add(new DtsxExecutable
        {
            DtsId = "{TX000000-0000-0000-0000-000000000011}",
            RefId = "Package\\SupportedSeq\\WinLeaf",
            ObjectName = "WinLeaf",
            CreationName = "Microsoft.MessageQueueTask",
        });
        supportedOnlyPkg.Executables.Add(supportedSeq);
        check(SsisPortabilityAnalyzer.EvaluateHybridEligibility(supportedOnlyPkg).Eligible,
            "M1: Standalone TransactionOption=Supported container without Required ancestor does NOT falsely block Hybrid Split");

        var txParentPkg = new DtsxPackage { ObjectName = "TxParentPkg" };
        var txReqSeq = new DtsxExecutable
        {
            DtsId = "{TX000000-0000-0000-0000-000000000001}",
            RefId = "Package\\TxReqSeq",
            ObjectName = "TxReqSeq",
            CreationName = "STOCK:SEQUENCE",
        };
        txReqSeq.UnknownAttributes[SsisNamespaces.Dts + "TransactionOption"] = "Required";
        var txChildSupported = new DtsxExecutable
        {
            DtsId = "{TX000000-0000-0000-0000-000000000003}",
            RefId = "Package\\TxReqSeq\\TxChildSupported",
            ObjectName = "TxChildSupported",
            CreationName = "STOCK:SEQUENCE",
        };
        txChildSupported.UnknownAttributes[SsisNamespaces.Dts + "TransactionOption"] = "Supported";
        txChildSupported.Executables.Add(new DtsxExecutable
        {
            DtsId = "{TX000000-0000-0000-0000-000000000002}",
            RefId = "Package\\TxReqSeq\\TxChildSupported\\WinLeaf",
            ObjectName = "WinLeaf",
            CreationName = "Microsoft.MessageQueueTask",
        });
        txReqSeq.Executables.Add(txChildSupported);
        txParentPkg.Executables.Add(txReqSeq);
        var txParentElig = SsisPortabilityAnalyzer.EvaluateHybridEligibility(txParentPkg);
        var txParentVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(SsisPortabilityAnalyzer.Analyze(txParentPkg), hybridTargetCaps);
        check(!txParentElig.Eligible && txParentElig.BlockedReasons.Any(r => r.Contains("TransactionOption", StringComparison.OrdinalIgnoreCase))
            && !txParentVerdict.CanExecute,
            "M1: Required parent -> Supported child around Windows-only leaf refuses Hybrid Split");

        // NotSupported child inside Required parent clears propagated parent transaction on its subtree
        var txClearPkg = new DtsxPackage { ObjectName = "TxClearPkg" };
        var txReqOuter = new DtsxExecutable
        {
            DtsId = "{TX000000-0000-0000-0000-000000000020}",
            RefId = "Package\\TxReqOuter",
            ObjectName = "TxReqOuter",
            CreationName = "STOCK:SEQUENCE",
        };
        txReqOuter.UnknownAttributes[SsisNamespaces.Dts + "TransactionOption"] = "Required";
        var txNotSupInner = new DtsxExecutable
        {
            DtsId = "{TX000000-0000-0000-0000-000000000021}",
            RefId = "Package\\TxReqOuter\\TxNotSupInner",
            ObjectName = "TxNotSupInner",
            CreationName = "STOCK:SEQUENCE",
        };
        txNotSupInner.UnknownAttributes[SsisNamespaces.Dts + "TransactionOption"] = "NotSupported";
        txNotSupInner.Executables.Add(new DtsxExecutable
        {
            DtsId = "{TX000000-0000-0000-0000-000000000022}",
            RefId = "Package\\TxReqOuter\\TxNotSupInner\\WinLeaf",
            ObjectName = "WinLeaf",
            CreationName = "Microsoft.MessageQueueTask",
        });
        txReqOuter.Executables.Add(txNotSupInner);
        txClearPkg.Executables.Add(txReqOuter);
        var txClearReport = SsisPortabilityAnalyzer.Analyze(txClearPkg);
        check(!txClearReport.Findings.Any(f => f.Category == "hybridGuardrail" && f.NodeId == "{TX000000-0000-0000-0000-000000000022}"),
            "M1: TransactionOption=NotSupported child container clears propagated parent transaction");

        //  (3) Guardrail 2 (PORT015): Non-serializable Object / DataTable variable shared between Windows-only leaf and cross-platform task blocks Hybrid Split.
        var objVarPkg = new DtsxPackage { ObjectName = "ObjVarPkg" };
        objVarPkg.Variables.Add(new DtsxVariable
        {
            Namespace = "User",
            ObjectName = "SharedResultSet",
            DataType = 13, // Object / DataTable
        });
        objVarPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{OV000000-0000-0000-0000-000000000001}",
            RefId = "Package\\LocalSql",
            ObjectName = "LocalSql",
            CreationName = "Microsoft.ExecuteSQLTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                new XElement("SqlTaskData", new XAttribute("ResultSetType", "ResultSetType_Rowset"),
                    new XElement("ResultBinding", new XAttribute("DtsVariableName", "User::SharedResultSet")))),
        });
        objVarPkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{OV000000-0000-0000-0000-000000000002}",
            RefId = "Package\\WinLeaf",
            ObjectName = "WinLeaf",
            CreationName = "Microsoft.MessageQueueTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                new XElement("MsmqData", new XAttribute("Variable", "User::SharedResultSet"))),
        });
        var objVarReport = SsisPortabilityAnalyzer.Analyze(objVarPkg);
        check(objVarReport.Findings.Any(f => f.RuleCode == "PORT015") && !objVarReport.Summary.HybridEligible,
            "Shared non-serializable Object/DataTable variable emits PORT015 and refuses Hybrid Split");

        //  (4) Guardrail 3 (PORT016): Unmapped local file path on Windows-only leaf blocks Hybrid Split unless under SharedFileRoots.
        var unmappedFilePkg = new DtsxPackage { ObjectName = "UnmappedFilePkg" };
        unmappedFilePkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{UF000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[LocalCsv]",
            ObjectName = "LocalCsv",
            CreationName = "FLATFILE",
            ConnectionString = "C:\\local_only\\drop\\data.csv",
        });
        var unmappedDf = new DtsxDataFlowPipeline();
        unmappedDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "1",
            RefId = "Package\\WinCsvDf\\FlatSrc",
            Name = "FlatSrc",
            ComponentClassId = "Microsoft.FlatFileSource",
            Connections = { new DtsxComponentConnection { Id = "2", Name = "FlatFileConnection", ConnectionManagerId = "{UF000000-0000-0000-0000-000000000001}" } },
        });
        unmappedDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "3",
            RefId = "Package\\WinCsvDf\\Fuzzy",
            Name = "Fuzzy",
            ComponentClassId = "Microsoft.FuzzyLookup",
        });
        unmappedFilePkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{UF000000-0000-0000-0000-000000000003}",
            RefId = "Package\\LocalPrep",
            ObjectName = "LocalPrep",
            CreationName = "Microsoft.ExpressionTask",
        });
        unmappedFilePkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{UF000000-0000-0000-0000-000000000002}",
            RefId = "Package\\WinCsvDf",
            ObjectName = "WinCsvDf",
            CreationName = "Microsoft.Pipeline",
            DataFlow = unmappedDf,
        });
        var unmappedReport = SsisPortabilityAnalyzer.Analyze(unmappedFilePkg);
        var mappedReport = SsisPortabilityAnalyzer.Analyze(unmappedFilePkg, new SsisPortabilityContext(
            SharedFileRoots: ["C:\\local_only\\drop"]));
        check(unmappedReport.Findings.Any(f => f.RuleCode == "PORT016") && !unmappedReport.Summary.HybridEligible
            && mappedReport.Summary.HybridEligible,
            "Unmapped local file path on Windows-only leaf emits PORT016 & refuses Hybrid Split, while configured SharedFileRoots allows it");

        //  (4b) H5: Path traversal ('..') cannot bypass SharedFileRoots; EXCEL direct connection triggers PORT016 (L3);
        //           EvaluateForTarget(hybridSplit) rejects 100%-local packages and preserves POSIX PORT013 / local PORT010 blockers!
        var traversalPkg = new DtsxPackage { ObjectName = "TraversalPkg" };
        traversalPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{TR000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[ExcelEscape]",
            ObjectName = "ExcelEscape",
            CreationName = "EXCEL",
            ConnectionString = "Provider=Microsoft.ACE.OLEDB.16.0;Data Source=C:\\Shared\\..\\Windows\\System32\\secret.xlsx;",
        });
        var travDf = new DtsxDataFlowPipeline();
        travDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "1",
            RefId = "Package\\WinExcelDf\\ExcelSrc",
            Name = "ExcelSrc",
            ComponentClassId = "Microsoft.ExcelSource",
            Connections = { new DtsxComponentConnection { Id = "2", Name = "OleDbConnection", ConnectionManagerId = "{TR000000-0000-0000-0000-000000000001}" } },
        });
        traversalPkg.Executables.Add(new DtsxExecutable { DtsId = "{TR000000-0000-0000-0000-000000000002}", RefId = "Package\\LocalPrep", ObjectName = "LocalPrep", CreationName = "Microsoft.ExpressionTask" });
        traversalPkg.Executables.Add(new DtsxExecutable { DtsId = "{TR000000-0000-0000-0000-000000000003}", RefId = "Package\\WinExcelDf", ObjectName = "WinExcelDf", CreationName = "Microsoft.Pipeline", DataFlow = travDf });
        var travReport = SsisPortabilityAnalyzer.Analyze(traversalPkg, new SsisPortabilityContext(SharedFileRoots: ["C:\\Shared"]));
        check(travReport.Findings.Any(f => f.RuleCode == "PORT016") && !travReport.Summary.HybridEligible,
            "H5+L3: '..' traversal in EXCEL local drive path cannot bypass SharedFileRoots and emits PORT016");

        var pureLocalPkg = new DtsxPackage { ObjectName = "PureLocalPkg" };
        pureLocalPkg.Executables.Add(new DtsxExecutable { DtsId = "{PL000000-0000-0000-0000-000000000001}", RefId = "Package\\Expr", ObjectName = "Expr", CreationName = "Microsoft.ExpressionTask" });
        var pureLocalHybridVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(SsisPortabilityAnalyzer.Analyze(pureLocalPkg), hybridTargetCaps);
        check(!pureLocalHybridVerdict.CanExecute && pureLocalHybridVerdict.Blockers.Count > 0,
            "H5: EvaluateForTarget(hybridSplit) fails closed on 100%-local package (!HybridEligible)");

        var posixOdbcHybridPkg = BuildMixedSamplePackage();
        posixOdbcHybridPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{PO000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[LocalOdbc]",
            ObjectName = "LocalOdbc",
            CreationName = "ODBC",
            ConnectionString = "Dsn=SalesOdbc;",
        });
        posixOdbcHybridPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{PO000000-0000-0000-0000-000000000002}",
            RefId = "Package.ConnectionManagers[LocalWinCsv]",
            ObjectName = "LocalWinCsv",
            CreationName = "FLATFILE",
            ConnectionString = "C:\\local\\input.csv",
        });
        var posixOdbcReport = SsisPortabilityAnalyzer.Analyze(posixOdbcHybridPkg, new SsisPortabilityContext(
            CustomAssemblyBytes: new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase) { ["Contoso.BigQueryCliTask"] = pureIlBytes }));
        var posixNoUnixOdbcVerdict = SsisPortabilityAnalyzer.EvaluateForTarget(posixOdbcReport, hybridTargetCaps with { SupportsUnixOdbc = false });
        check(!posixNoUnixOdbcVerdict.CanExecute
            && posixNoUnixOdbcVerdict.Blockers.Any(b => b.RuleCode == "PORT013")
            && posixNoUnixOdbcVerdict.Blockers.Any(b => b.RuleCode == "PORT010"),
            "H5: EvaluateForTarget(hybridSplit) preserves POSIX PORT013 (!SupportsUnixOdbc) and non-remote-leaf PORT010 blockers");

        //  (5) Guardrail 4 (PORT017): Windows-only parent container (unsupported ForEachEnumerator) refuses Hybrid Split.
        var winParentPkg = new DtsxPackage { ObjectName = "WinParentPkg" };
        var winForEach = new DtsxExecutable
        {
            DtsId = "{WP000000-0000-0000-0000-000000000001}",
            RefId = "Package\\WinForEach",
            ObjectName = "WinForEach",
            CreationName = "STOCK:FOREACHLOOP",
            UnknownElements =
            {
                new XElement(SsisNamespaces.Dts + "ForEachEnumerator",
                    new XAttribute(SsisNamespaces.Dts + "CreationName", "Microsoft.ForEachSMOEnumerator")),
            },
        };
        winForEach.Executables.Add(new DtsxExecutable
        {
            DtsId = "{WP000000-0000-0000-0000-000000000002}",
            RefId = "Package\\WinForEach\\InnerSql",
            ObjectName = "InnerSql",
            CreationName = "Microsoft.ExecuteSQLTask",
        });
        winParentPkg.Executables.Add(winForEach);
        var winParentReport = SsisPortabilityAnalyzer.Analyze(winParentPkg);
        check(winParentReport.Findings.Any(f => f.RuleCode == "PORT017") && !winParentReport.Summary.HybridEligible,
            "Windows-only parent ForEach container (ForEachSMOEnumerator) emits PORT017 and refuses Hybrid Split");

        // 7. End-to-end SsisStudioDispatcher RPC checks:
        //    - ssisStudio.portability.analyze preserves solution search cache (ReadOnlySearchSafeMethods)
        //    - ssisStudio.portability.applyTierBMigration updates varia.script.json & invalidates cache.
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-portability-check-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            var pkgFile = Path.Combine(tempRoot, "SamplePort.dtsx");
            File.WriteAllText(pkgFile, DtsxSerializer.Write(mixedPkg));

            var scriptDir = Path.Combine(tempRoot, "scripts", "SamplePort", "NormalizeDates");
            Directory.CreateDirectory(scriptDir);
            var manifest = new SsisScriptManifest
            {
                Kind = "scriptTask",
                Tier = "tierA",
                VstaProjectName = "ST_NormalizeDates",
            };
            File.WriteAllText(Path.Combine(scriptDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(manifest));
            File.WriteAllText(Path.Combine(scriptDir, "ScriptMain.cs"), tierAScriptTask);

            using var dispatcher = new SsisStudioDispatcher();
            var sessionId = dispatcher.State.CreateOrGetSession();
            const string cacheKey = "portability-cache-test";
            dispatcher.State.SetSearchSnapshot(sessionId, new SsisSolutionSearchSnapshot(
                cacheKey, [], [], 0, false, DateTimeOffset.UtcNow));

            var analyzeParams = JsonSerializer.SerializeToElement(
                new SsisStudioPortabilityAnalyzeArgs(tempRoot, "SamplePort.dtsx", SolutionSessionId: sessionId, TargetCapabilities: new SsisStudioTargetCapabilitiesDto(
                    TargetId: "local-dotnet",
                    Kind: "localCrossPlatform",
                    Os: "linux",
                    Arch: "x64")), json);
            var analyzeObj = await dispatcher.DispatchAsync("ssisStudio.portability.analyze", analyzeParams, json, CancellationToken.None);
            var analyzeRes = (SsisStudioPortabilityAnalyzeResult)analyzeObj;
            check(analyzeRes.OverallTier == SsisPortabilityTierTokens.WindowsRequired
                && analyzeRes.TargetVerdict is not null && !analyzeRes.TargetVerdict.CanExecute,
                "ssisStudio.portability.analyze RPC returns structured report and target verdict");
            check(dispatcher.State.TryGetSearchSnapshot(sessionId, cacheKey, out _),
                "ssisStudio.portability.analyze preserves solution search cache (ReadOnlySearchSafeMethods)");

            // Verify ScriptLangDispatcher dispatches scriptLang.migrateTierB cleanly.
            using var langEngine = new ScriptLangWorkspaceEngine(defaultOperationTimeout: ScriptLangTestLimits.ColdCompile);
            using var langDispatcher = new ScriptLangDispatcher(langEngine);
            var langParams = JsonSerializer.SerializeToElement(
                new ScriptLangMigrateTierBRequest("scriptTask", [new ScriptLangFileInput("ScriptMain.cs", tierAScriptTask)]), json);
            var langRes = (ScriptLangMigrateTierBResponse)await langDispatcher.DispatchAsync(
                ScriptLangMethodNames.MigrateTierB, langParams, json, CancellationToken.None);
            check(langRes.CanMigrate && langRes.Files[0].Changed,
                "ScriptLangDispatcher dispatches scriptLang.migrateTierB cleanly");

            // Verify ScriptTierManifestUpdater atomicity: invalid second file leaves ScriptMain.cs and varia.script.json untouched!
            var badMigrationThrew = false;
            try
            {
                ScriptTierManifestUpdater.ApplyTierBMigration(
                    tempRoot,
                    "scripts/SamplePort/NormalizeDates",
                    new Dictionary<string, string>
                    {
                        ["ScriptMain.cs"] = langRes.Files[0].MigratedContent,
                        ["bad.txt"] = "not a cs file",
                    });
            }
            catch (SsisCoreException)
            {
                badMigrationThrew = true;
            }
            var manifestAfterBad = SsisScriptManifestSerializer.Parse(File.ReadAllText(Path.Combine(scriptDir, SsisScriptManifest.FileName)));
            var scriptAfterBad = File.ReadAllText(Path.Combine(scriptDir, "ScriptMain.cs"));
            check(badMigrationThrew && manifestAfterBad.Tier == "tierA" && scriptAfterBad.Contains("VSTARTScriptObjectModelBase", StringComparison.Ordinal),
                "ScriptTierManifestUpdater pre-validates all files before writing (no half-migrated corruption)");

            // Apply Tier B migration via ssisStudio.portability.applyTierBMigration.
            var applyParams = JsonSerializer.SerializeToElement(
                new SsisStudioApplyTierBMigrationArgs(
                    RootPath: tempRoot,
                    SourcePath: "scripts/SamplePort/NormalizeDates",
                    UpdatedSourceFiles: new Dictionary<string, string> { ["ScriptMain.cs"] = langRes.Files[0].MigratedContent },
                    SolutionSessionId: sessionId), json);
            var applyRes = (SsisStudioApplyTierBMigrationResult)await dispatcher.DispatchAsync(
                "ssisStudio.portability.applyTierBMigration", applyParams, json, CancellationToken.None);
            check(applyRes.PreviousTier == "tierA" && applyRes.NewTier == "tierB"
                && applyRes.TargetFramework == ScriptTierManifestUpdater.ResolveDefaultTierBTargetFramework()
                && applyRes.UpdatedFiles.Contains("ScriptMain.cs") && applyRes.UpdatedFiles.Contains(SsisScriptManifest.FileName),
                "ssisStudio.portability.applyTierBMigration upgrades varia.script.json to tierB and writes migrated C#");
            check(!dispatcher.State.TryGetSearchSnapshot(sessionId, cacheKey, out _),
                "ssisStudio.portability.applyTierBMigration invalidates cached solution search snapshot");

            var updatedManifest = SsisScriptManifestSerializer.Parse(
                File.ReadAllText(Path.Combine(scriptDir, SsisScriptManifest.FileName)));
            check(updatedManifest.Tier == "tierB" && !string.IsNullOrWhiteSpace(updatedManifest.TargetFramework),
                "persisted varia.script.json parses cleanly as tierB");
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { /* Best-effort */ }
        }
    }

    private static DtsxPackage BuildMixedSamplePackage()
    {
        var pkg = new DtsxPackage { ObjectName = "DailyWarehouseLoad" };
        pkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{C1000000-0000-0000-0000-000000000001}",
            RefId = "Package.ConnectionManagers[DW_SqlServer]",
            ObjectName = "DW_SqlServer",
            CreationName = "OLEDB",
            ConnectionString = "Data Source=sql-prod;Initial Catalog=DW;Provider=MSOLEDBSQL19;Integrated Security=SSPI;",
        });
        pkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = "{C2000000-0000-0000-0000-000000000002}",
            RefId = "Package.ConnectionManagers[ForecastExcel]",
            ObjectName = "ForecastExcel",
            CreationName = "OLEDB",
            ConnectionString = "Data Source=D:\\ETL\\forecast.xlsx;Provider=Microsoft.ACE.OLEDB.16.0;",
        });

        pkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{E1000000-0000-0000-0000-000000000001}",
            RefId = "Package\\Prepare Staging",
            ObjectName = "Prepare Staging",
            CreationName = "Microsoft.ExecuteSQLTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData",
                new XElement("SqlTaskData",
                    new XAttribute("Connection", "{C1000000-0000-0000-0000-000000000001}"))),
        });

        var excelDf = new DtsxDataFlowPipeline();
        excelDf.Components.Add(new DtsxPipelineComponent
        {
            Id = "1",
            RefId = "Package\\Load Excel Forecast\\Excel OLE DB Source",
            Name = "Excel OLE DB Source",
            ComponentClassId = "Microsoft.OLEDBSource",
            Connections =
            {
                new DtsxComponentConnection
                {
                    Id = "2",
                    Name = "OleDbConnection",
                    ConnectionManagerId = "{C2000000-0000-0000-0000-000000000002}",
                }
            },
        });
        pkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{E2000000-0000-0000-0000-000000000002}",
            RefId = "Package\\Load Excel Forecast",
            ObjectName = "Load Excel Forecast",
            CreationName = "Microsoft.Pipeline",
            DataFlow = excelDf,
        });

        pkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{E3000000-0000-0000-0000-000000000003}",
            RefId = "Package\\BigQuery CLI Export",
            ObjectName = "BigQuery CLI Export",
            CreationName = "Contoso.BigQueryCliTask",
        });

        return pkg;
    }

    private static byte[] CompileInMemory(string assemblyName, string source, IReadOnlyList<byte[]>? extraReferences = null)
    {
        var tree = CSharpSyntaxTree.ParseText(source);
        var refs = new List<MetadataReference>
        {
            MetadataReference.CreateFromFile(typeof(object).Assembly.Location),
            MetadataReference.CreateFromFile(typeof(System.Runtime.InteropServices.DllImportAttribute).Assembly.Location),
            MetadataReference.CreateFromFile(typeof(System.Diagnostics.Process).Assembly.Location),
        };
        if (extraReferences is not null)
        {
            foreach (var extra in extraReferences)
            {
                refs.Add(MetadataReference.CreateFromImage(extra));
            }
        }
        var runtimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!;
        var sysRuntime = Path.Combine(runtimeDir, "System.Runtime.dll");
        if (File.Exists(sysRuntime))
        {
            refs.Add(MetadataReference.CreateFromFile(sysRuntime));
        }

        var compilation = CSharpCompilation.Create(
            assemblyName,
            [tree],
            refs,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));

        using var ms = new MemoryStream();
        var emit = compilation.Emit(ms);
        if (!emit.Success)
        {
            var errs = string.Join("; ", emit.Diagnostics.Where(d => d.Severity == DiagnosticSeverity.Error));
            throw new InvalidOperationException($"Test IL fixture '{assemblyName}' failed to compile: {errs}");
        }
        return ms.ToArray();
    }

    private static void CompileAgainstScriptSdk(string assemblyName, string source)
    {
        var tree = CSharpSyntaxTree.ParseText(source);
        var refs = new List<MetadataReference>
        {
            MetadataReference.CreateFromFile(typeof(object).Assembly.Location),
            MetadataReference.CreateFromFile(typeof(VariaScriptTask).Assembly.Location),
        };
        var runtimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!;
        foreach (var dll in new[] { "System.Runtime.dll", "System.Collections.dll", "System.Linq.dll" })
        {
            var path = Path.Combine(runtimeDir, dll);
            if (File.Exists(path))
            {
                refs.Add(MetadataReference.CreateFromFile(path));
            }
        }

        var compilation = CSharpCompilation.Create(
            assemblyName,
            [tree],
            refs,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));

        using var ms = new MemoryStream();
        var emit = compilation.Emit(ms);
        if (!emit.Success)
        {
            var errs = string.Join("; ", emit.Diagnostics.Where(d => d.Severity == DiagnosticSeverity.Error));
            throw new InvalidOperationException($"Migrated script '{assemblyName}' failed to compile against Varia.Ssis.ScriptSdk: {errs}\n--- SOURCE ---\n{source}");
        }
    }
}
