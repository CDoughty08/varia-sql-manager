using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Compression;
using System.IO.Pipes;
using System.Linq;
using System.Reflection;
using System.Reflection.Emit;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;
using Varia.SsisHost.Execution;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;
using Varia.SsisHost.WinForms;
using HostProgram = Varia.SsisHost.Program;

namespace Varia.SsisHost.Tests;

public static class Wave6HostAuditChecks
{
    public static void Run(Action<bool, string> check)
    {
        CheckC13Utf8XmlEncoding(check);
        CheckC15FailClosedAndTaskPolicy(check);
        CheckH45HostSecurity(check);
        CheckH46ComRcwProxies(check);
        CheckH47WinFormsAndBand(check);
        CheckM12PerformanceAndGuarantees(check);
        CheckM43ResourceAndLifecycleFixes(check);
        CheckM45CreditAndOutboundBackpressure(check);
        CheckRound2HostAdversarialFixes(check);
        CheckM41ProxyBatchCodecMultiFrameAsyncOutput(check);
        CheckUi502AndUi509SecurityFixes(check);
    }

    private static bool ContainsOrdinalIgnoreCase(string haystack, string needle) =>
        haystack.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0;

    private static string? TryRunPolicyCheck(Action action)
    {
        try
        {
            action();
            return null;
        }
        catch (RequestException ex)
        {
            return ex.Code;
        }
    }

    private static void CheckC13Utf8XmlEncoding(Action<bool, string> check)
    {
        // 1. SubsetPackageMutator emits UTF-8 declaration (never utf-16) and loads cleanly via XmlDocument.Load(Stream).
        const string samplePkg =
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>" +
            "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"PkgUtf8\" DTS:ProtectionLevel=\"0\">" +
            "  <DTS:Executables>" +
            "    <DTS:Executable DTS:DTSID=\"{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}\" DTS:ObjectName=\"TaskA\" DTS:CreationName=\"Microsoft.ExecuteSQLTask\" />" +
            "    <DTS:Executable DTS:DTSID=\"{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}\" DTS:ObjectName=\"TaskB\" DTS:CreationName=\"Microsoft.ExecuteSQLTask\" />" +
            "  </DTS:Executables>" +
            "</DTS:Executable>";

        var subset = SubsetPackageMutator.MutateForSubset(
            samplePkg,
            new[] { "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}" });
        check(!ContainsOrdinalIgnoreCase(subset.EffectiveXml, "utf-16"), "C-13: SubsetPackageMutator never emits utf-16 declaration");
        using (var ms = new MemoryStream(Encoding.UTF8.GetBytes(subset.EffectiveXml)))
        {
            var doc = new XmlDocument { XmlResolver = null };
            doc.Load(ms);
            check(doc.DocumentElement is not null, "C-13: SubsetPackageMutator UTF-8 bytes parse cleanly via XmlDocument.Load(Stream)");
        }

        // 2. DataViewerTapInjector emits UTF-8 XML inside .ispac archive entries (never utf-16) and parses via XmlDocument.Load(Stream).
        const string dftPkg =
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>" +
            "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"PkgTap\">" +
            "  <DTS:Executables>" +
            "    <DTS:Executable DTS:DTSID=\"{11111111-1111-1111-1111-111111111111}\" DTS:ObjectName=\"DFT\" DTS:CreationName=\"Microsoft.Pipeline\">" +
            "      <DTS:ObjectData>" +
            "        <pipeline version=\"1\">" +
            "          <components>" +
            "            <component id=\"10\" name=\"Src\" componentClassID=\"Microsoft.OLEDBSource\"><outputs><output id=\"11\" name=\"Out\" /></outputs></component>" +
            "            <component id=\"20\" name=\"Dst\" componentClassID=\"Microsoft.OLEDBDestination\"><inputs><input id=\"21\" name=\"In\" /></inputs></component>" +
            "          </components>" +
            "          <paths><path id=\"30\" name=\"P1\" startId=\"11\" endId=\"21\" /></paths>" +
            "        </pipeline>" +
            "      </DTS:ObjectData>" +
            "    </DTS:Executable>" +
            "  </DTS:Executables>" +
            "</DTS:Executable>";

        byte[] ispacBytes;
        using (var zipMs = new MemoryStream())
        {
            using (var zip = new ZipArchive(zipMs, ZipArchiveMode.Create, leaveOpen: true))
            {
                var entry = zip.CreateEntry("Package.dtsx");
                using var es = entry.Open();
                var raw = Encoding.UTF8.GetBytes(dftPkg);
                es.Write(raw, 0, raw.Length);
            }
            ispacBytes = zipMs.ToArray();
        }

        var (patchedIspacBytes, _) = DataViewerTapInjector.InjectIntoProjectArchive(
            ispacBytes,
            ispacBytes.Length,
            "Package.dtsx",
            new[] { new DataViewerTapSpec("v1", "11111111-1111-1111-1111-111111111111", "30", "P1") },
            "Varia.MockTap, MockAsm");
        using (var verifyZip = new ZipArchive(new MemoryStream(patchedIspacBytes), ZipArchiveMode.Read))
        {
            var entry = verifyZip.GetEntry("Package.dtsx")!;
            using var entryStream = entry.Open();
            using var rawMs = new MemoryStream();
            entryStream.CopyTo(rawMs);
            var text = Encoding.UTF8.GetString(rawMs.ToArray());
            check(!ContainsOrdinalIgnoreCase(text, "utf-16"), "C-13: DataViewerTapInjector .ispac entry never emits utf-16");
            rawMs.Position = 0;
            var doc = new XmlDocument { XmlResolver = null };
            doc.Load(rawMs);
            check(doc.DocumentElement is not null, "C-13: DataViewerTapInjector .ispac UTF-8 stream parses via XmlDocument.Load(Stream)");
        }

        // 3. ExtensionApplyHandler (XML fallback) emits UTF-8 declaration and parses cleanly via XmlDocument.Load(Stream).
        var applyHandler = new ExtensionApplyHandler(new StageStore(), new RuntimeAssemblyLoader(new MockDtsLocator()));
        using var ctx = new RequestContext(1, ExtensionApplyHandler.MethodName, 5000);
        var applyResult = (Dictionary<string, object?>)applyHandler.HandleAsync(
            new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["targetKind"] = "task",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(samplePkg)),
                ["taskId"] = "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}",
                ["updates"] = new List<object?>
                {
                    new Dictionary<string, object?>(StringComparer.Ordinal) { ["name"] = "Description", ["value"] = "Updated UTF-8" }
                }
            },
            ctx).GetAwaiter().GetResult();
        var updatedXml = (string?)applyResult["updatedXml"] ?? string.Empty;
        check(!ContainsOrdinalIgnoreCase(updatedXml, "utf-16"), "C-13: ExtensionApplyHandler never emits utf-16");
        using (var ms = new MemoryStream(Encoding.UTF8.GetBytes(updatedXml)))
        {
            var doc = new XmlDocument { XmlResolver = null };
            doc.Load(ms);
            check(doc.DocumentElement is not null, "C-13: ExtensionApplyHandler UTF-8 bytes parse via XmlDocument.Load(Stream)");
        }
    }

    private static void CheckC15FailClosedAndTaskPolicy(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-c15-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            var localFile = Path.Combine(tempRoot, "input.csv");
            File.WriteAllText(localFile, "id\n1\n");

            // 1. Option A: Empty AllowedRoots MUST fail closed unless AllowUnrestrictedFilePaths == true.
            var defaultRemote = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: Array.Empty<string>(),
                allowPrivateTargets: false,
                allowExecuteProcess: false,
                blockedTargetHosts: Array.Empty<string>(),
                allowScriptTasks: false,
                allowUnrestrictedFilePaths: false);

            var okDefault = RemoteHostPolicyGuard.TryValidatePolicyFilePath(localFile, defaultRemote, out _, out var pathCode, out _);
            check(!okDefault && pathCode == "POLICY_PATH_DENIED", $"C-15: Empty AllowedRoots fails closed with POLICY_PATH_DENIED (got '{pathCode}')");

            // Explicit opt-in allows local paths but still refuses UNC and NT device paths.
            var unrestricted = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: Array.Empty<string>(),
                allowPrivateTargets: false,
                allowExecuteProcess: false,
                blockedTargetHosts: Array.Empty<string>(),
                allowScriptTasks: false,
                allowUnrestrictedFilePaths: true);
            check(RemoteHostPolicyGuard.TryValidatePolicyFilePath(localFile, unrestricted, out _, out _, out _),
                "C-15: AllowUnrestrictedFilePaths=true explicitly opts in for local paths");
            var okUnc = RemoteHostPolicyGuard.TryValidatePolicyFilePath(@"\\fileserver\share\a.csv", unrestricted, out _, out var uncCode, out _);
            check(!okUnc && (uncCode == "SSRF_BLOCKED" || uncCode == "POLICY_PATH_DENIED"), $"C-15: AllowUnrestrictedFilePaths=true still refuses UNC paths (got '{uncCode}')");

            // 2. AllowScriptTasks default false blocks both Control Flow ScriptTask and Data Flow ScriptComponentHost.
            var scriptTaskXml =
                "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"P\">" +
                "  <DTS:Executables><DTS:Executable DTS:ObjectName=\"ST\" DTS:CreationName=\"Microsoft.ScriptTask\" /></DTS:Executables>" +
                "</DTS:Executable>";
            var stCode = TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(scriptTaskXml, defaultRemote));
            check(stCode == "POLICY_TASK_DENIED", $"C-15: ScriptTask blocked by default when AllowScriptTasks=false (got '{stCode}')");

            var scriptCompXml =
                "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"P\">" +
                "  <DTS:Executables><DTS:Executable DTS:ObjectName=\"DFT\" DTS:CreationName=\"Microsoft.Pipeline\">" +
                "    <DTS:ObjectData><pipeline><components><component id=\"1\" name=\"SC\" componentClassID=\"Microsoft.ScriptComponentHost\" /></components></pipeline></DTS:ObjectData>" +
                "  </DTS:Executable></DTS:Executables>" +
                "</DTS:Executable>";
            var scCode = TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(scriptCompXml, defaultRemote));
            check(scCode == "POLICY_TASK_DENIED", $"C-15: Data Flow ScriptComponentHost blocked by default when AllowScriptTasks=false (got '{scCode}')");

            var scriptsAllowed = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: new[] { tempRoot },
                allowPrivateTargets: false,
                allowExecuteProcess: false,
                blockedTargetHosts: Array.Empty<string>(),
                allowScriptTasks: true,
                allowUnrestrictedFilePaths: false);
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(scriptTaskXml, scriptsAllowed)) is null,
                "C-15: ScriptTask permitted when AllowScriptTasks=true");
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(scriptCompXml, scriptsAllowed)) is null,
                "C-15: ScriptComponentHost permitted when AllowScriptTasks=true");

            // 3. SSRF / BlockedTargetHosts enforced across ALL connection managers even with empty AllowedRoots!
            var ssrfPolicy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: Array.Empty<string>(),
                allowPrivateTargets: false,
                allowExecuteProcess: false,
                blockedTargetHosts: new[] { "blocked.corp.local" },
                allowScriptTasks: false,
                allowUnrestrictedFilePaths: false);

            var connChecks = new (string CreationName, string ConnStr)[]
            {
                ("HTTP", "http://169.254.169.254/latest/meta-data/"),
                ("SMTP", "SmtpServer=127.0.0.1;UseWindowsAuthentication=False"),
                ("FTP", "ServerName=10.0.0.5;ServerPort=21"),
                ("OLEDB", "Provider=MSOLEDBSQL;Data Source=blocked.corp.local;Initial Catalog=master"),
                ("ADO.NET", "Server=192.168.1.50;Database=AppDb"),
                ("ODBC", "Driver={ODBC Driver 18 for SQL Server};Server=127.0.0.1"),
                ("MSOLAP", "Provider=MSOLAP;Data Source=10.10.10.10"),
                ("WMI", "ServerName=\\\\10.0.0.9;Namespace=\\root\\cimv2")
            };
            foreach (var (cmType, cmStr) in connChecks)
            {
                var errCode = TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy(cmType, cmStr, ssrfPolicy));
                check(errCode is not null, $"C-15: {cmType} connection manager enforced against SSRF/BlockedTargetHosts with empty AllowedRoots");
            }

            // 4. All 7 additional tasks inspected/gated under remote policy.
            var rootedPolicy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: new[] { tempRoot },
                allowPrivateTargets: false,
                allowExecuteProcess: false,
                blockedTargetHosts: new[] { "evil.example.com" },
                allowScriptTasks: false,
                allowUnrestrictedFilePaths: false);

            var outsidePath = @"C:\Windows\System32\drivers\etc\hosts";
            var taskPayloads = new (string Label, string Xml)[]
            {
                ("ExecutePackageTask", $"<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.ExecutePackageTask\"><DTS:ObjectData><ExecutePackageTask><PackageName>{outsidePath}</PackageName></ExecutePackageTask></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("ForEachFileEnumerator", $"<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"STOCK:FOREACHLOOP\"><DTS:ForEachEnumerator DTS:CreationName=\"Microsoft.ForEachFileEnumerator\"><DTS:ObjectData><ForEachFileEnumeratorProperties><FEFEProperty Folder=\"{outsidePath}\" /></ForEachFileEnumeratorProperties></DTS:ObjectData></DTS:ForEachEnumerator></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("XMLTask", $"<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.XMLTask\"><DTS:ObjectData><XMLTaskData Source=\"{outsidePath}\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("BulkInsertTask", $"<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.BulkInsertTask\"><DTS:ObjectData><BulkInsertTaskData FormatFile=\"{outsidePath}\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("FtpTask", $"<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.FtpTask\"><DTS:ObjectData><FtpData LocalPath=\"{outsidePath}\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("WebServiceTask", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.WebServiceTask\"><DTS:ObjectData><WSTaskData WSDLFile=\"http://169.254.169.254/wsdl\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("WmiDataReaderTask", $"<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.WmiDataReaderTask\"><DTS:ObjectData><WMIDataReaderTaskData Destination=\"{outsidePath}\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>")
            };

            foreach (var (label, xml) in taskPayloads)
            {
                var errCode = TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(xml, rootedPolicy));
                check(errCode is not null, $"C-15: {label} inspected and gated under remote host policy");
            }
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    private static void CheckH45HostSecurity(Action<bool, string> check)
    {
        // 1. WinFormsEditorRunner.IsAllowedUiTypeName blocks arbitrary/unregistered assemblies BEFORE Type.GetType.
        check(!WinFormsEditorRunner.IsAllowedUiTypeName("System.Diagnostics.Process, System", null, null, null),
            "H-45: Arbitrary System.Diagnostics.Process UITypeName blocked");
        check(!WinFormsEditorRunner.IsAllowedUiTypeName("Evil.Payload, EvilAssembly", new[] { "Good.Ui, GoodAsm" }, null, null),
            "H-45: Unregistered third-party UITypeName blocked");
        check(WinFormsEditorRunner.IsAllowedUiTypeName("Good.Ui, GoodAsm, Version=1.0.0.0", new[] { "Good.Ui, GoodAsm" }, null, null),
            "H-45: Registered TaskInfos/PipelineComponentInfos UITypeName allowed");
        check(WinFormsEditorRunner.IsAllowedUiTypeName("Microsoft.DataTransformationServices.Tasks.ExecuteSQLTask.ExecuteSQLTaskUI, Microsoft.DataTransformationServices.Tasks.ExecuteSQLTaskUI, Version=16.0.0.0, Culture=neutral, PublicKeyToken=89845dcd8080cc91", null, null, null),
            "H-45: First-party allowlisted SSIS UI assembly with Microsoft PublicKeyToken allowed");
        check(!WinFormsEditorRunner.IsAllowedUiTypeName("Microsoft.DataTransformationServices.Tasks.ExecuteSQLTask.ExecuteSQLTaskUI, Microsoft.DataTransformationServices.Tasks.ExecuteSQLTaskUI, Version=16.0.0.0", null, null, null),
            "H-45: Prefix-matching SSIS UI assembly WITHOUT PublicKeyToken=89845dcd8080cc91 blocked");
        check(!WinFormsEditorRunner.IsAllowedUiTypeName("Microsoft.SqlServer.Spoof.EvilUI, Microsoft.SqlServer.Spoof, Version=1.0.0.0, Culture=neutral, PublicKeyToken=deadbeefdeadbeef", null, null, null),
            "H-45: Prefix-matching SSIS UI assembly with wrong PublicKeyToken blocked");

        // 2. Tier 2B RDS pipe policy propagation.
        var pipeJob = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["policy"] = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["remoteHostPolicyActive"] = true,
                ["allowedRoots"] = new List<object?> { @"C:\EtlData" },
                ["allowUnrestrictedFilePaths"] = false,
                ["allowScriptTasks"] = false,
                ["allowExecuteProcess"] = false,
                ["allowPrivateTargets"] = false,
                ["blockedTargetHosts"] = new List<object?> { "secret.internal" }
            }
        };
        var resolved = HostProgram.ResolvePipeRemotePolicy(pipeJob);
        check(resolved.RemoteHostPolicyActive && resolved.AllowedRoots.Count == 1 && !resolved.AllowScriptTasks && !resolved.AllowUnrestrictedFilePaths,
            "H-45: RDS pipe job policy map resolves into active RemoteHostPolicyOptions");

        // 3. Strict pinned pipe server SID trust (no wildcard S-1-5-6 / S-1-5-80-* / S-1-5-19 / S-1-5-20).
        var currentUserSid = "S-1-5-21-1111111111-2222222222-3333333333-1001";
        var foreignRdsUserSid = "S-1-5-21-1111111111-2222222222-3333333333-1002";
        var serviceAccountSid = "S-1-5-21-1111111111-2222222222-3333333333-1099";
        var pinnedVirtualSid = "S-1-5-80-2000000001-2000000002-2000000003-2000000004-2000000005";
        var unrelatedVirtualSid = "S-1-5-80-999999999-999999999-999999999-999999999-999999999";
        check(HostProgram.IsTrustedPipeServerSid("S-1-5-18", currentUserSid, null), "H-45: SYSTEM pipe server SID trusted");
        check(HostProgram.IsTrustedPipeServerSid(currentUserSid, currentUserSid, null), "H-45: Same-user pipe server SID trusted");
        check(HostProgram.IsTrustedPipeServerSid(serviceAccountSid, currentUserSid, null, null, installedServiceAccountSid: serviceAccountSid),
            "H-45: Exact installed VariaSsisRemoteHost service account SID trusted");
        check(HostProgram.IsTrustedPipeServerSid(pinnedVirtualSid, currentUserSid, null, null, null, expectedVirtualServiceSid: pinnedVirtualSid),
            "H-45: Exact NT SERVICE\\VariaSsisRemoteHost virtual service SID trusted");
        check(!HostProgram.IsTrustedPipeServerSid(serviceAccountSid, currentUserSid, null, new[] { "S-1-5-6" }),
            "H-45: Wildcard SERVICE group SID (S-1-5-6) rejected");
        check(!HostProgram.IsTrustedPipeServerSid(unrelatedVirtualSid, currentUserSid, null, new[] { unrelatedVirtualSid }, null, expectedVirtualServiceSid: pinnedVirtualSid),
            "H-45: Unrelated NT SERVICE virtual SID (S-1-5-80-*) rejected");
        check(!HostProgram.IsTrustedPipeServerSid("S-1-5-19", currentUserSid, null), "H-45: Unpinned LOCAL SERVICE (S-1-5-19) rejected");
        check(!HostProgram.IsTrustedPipeServerSid("S-1-5-20", currentUserSid, null), "H-45: Unpinned NETWORK SERVICE (S-1-5-20) rejected");
        check(!HostProgram.IsTrustedPipeServerSid(foreignRdsUserSid, currentUserSid, null, new[] { "S-1-5-32-545" }),
            "H-45: Foreign non-service RDS user SID rejected");

        // 4. ResolvePipeRemotePolicy fails CLOSED (deny-all) when "policy" key is absent!
        var failClosedPolicy = HostProgram.ResolvePipeRemotePolicy(new Dictionary<string, object?>(StringComparer.Ordinal));
        check(failClosedPolicy.RemoteHostPolicyActive
            && failClosedPolicy.AllowedRoots.Count == 0
            && !failClosedPolicy.AllowPrivateTargets
            && !failClosedPolicy.AllowExecuteProcess
            && !failClosedPolicy.AllowScriptTasks
            && !failClosedPolicy.AllowUnrestrictedFilePaths,
            "H-45: ResolvePipeRemotePolicy fails closed (deny-all) when 'policy' is omitted in pipe payload");
    }

    private static void CheckH46ComRcwProxies(Action<bool, string> check)
    {
        // Build dynamically emitted DTSPipelineWrap interfaces & explicit-interface COM RCW proxy implementations
        // where direct proxy.GetType().GetProperty(...) / GetMethod(...) return NULL (just like System.__ComObject).
        var asmName = new AssemblyName("MockComWrap_" + Guid.NewGuid().ToString("N"));
        var ab = AssemblyBuilder.DefineDynamicAssembly(asmName, AssemblyBuilderAccess.Run);
        var mb = ab.DefineDynamicModule(asmName.Name + ".dll");

        var iCustomProp = mb.DefineType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSCustomProperty100", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        DefineAutoProp(iCustomProp, "Name", typeof(string), setter: false);
        DefineAutoProp(iCustomProp, "Value", typeof(object), setter: true);
        var tCustomProp = iCustomProp.CreateType()!;

        var iInputCol = mb.DefineType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSInputColumn100", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        DefineAutoProp(iInputCol, "Name", typeof(string), setter: false);
        DefineAutoProp(iInputCol, "LineageID", typeof(int), setter: false);
        DefineAutoProp(iInputCol, "DataType", typeof(string), setter: false);
        var tInputCol = iInputCol.CreateType()!;

        var iBufMgr = mb.DefineType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSBufferManager100", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        iBufMgr.DefineMethod("FindColumnByLineageID", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(int), new[] { typeof(int), typeof(int) });
        var tBufMgr = iBufMgr.CreateType()!;

        var wrap = new DtsPipelineComReflector.PipelineWrapInterfaces(ab);

        // Explicit-interface proxy for IDTSInputColumn100 (GetType().GetProperty("Name") == null!)
        var colProxy = EmitExplicitProxy(mb, "ComInputColProxy", tInputCol, new Dictionary<string, object?>
        {
            ["Name"] = "OrderAmount",
            ["LineageID"] = 77,
            ["DataType"] = "DT_NUMERIC"
        });
        check(colProxy.GetType().GetProperty("Name", BindingFlags.Public | BindingFlags.Instance) is null,
            "H-46: Simulated COM proxy hides direct public properties (requires interface dispatch)");

        var readName = DtsPipelineComReflector.ReadProperty(colProxy, "Name", wrap.InputColumn) as string;
        var readLineage = DtsPipelineComReflector.ReadProperty(colProxy, "LineageID", wrap.InputColumn) as int?;
        check(readName == "OrderAmount" && readLineage == 77,
            "H-46: DtsPipelineComReflector reads explicit-interface properties via wrap interface");

        // Explicit-interface proxy for IDTSBufferManager100.FindColumnByLineageID
        var bmType = mb.DefineType("ComBufferMgrProxy", TypeAttributes.Public | TypeAttributes.Class, typeof(object), new[] { tBufMgr });
        bmType.DefineDefaultConstructor(MethodAttributes.Public);
        var findImpl = bmType.DefineMethod(
            "Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSBufferManager100.FindColumnByLineageID",
            MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.HideBySig | MethodAttributes.NewSlot,
            typeof(int),
            new[] { typeof(int), typeof(int) });
        var il = findImpl.GetILGenerator();
        il.Emit(OpCodes.Ldc_I4, 5);
        il.Emit(OpCodes.Ret);
        bmType.DefineMethodOverride(findImpl, tBufMgr.GetMethod("FindColumnByLineageID")!);
        var bmProxy = Activator.CreateInstance(bmType.CreateType()!)!;
        check(bmProxy.GetType().GetMethod("FindColumnByLineageID", BindingFlags.Public | BindingFlags.Instance) is null,
            "H-46: Simulated COM BufferManager hides direct public methods");

        var bufIdx = DtsPipelineComReflector.InvokeMethod(bmProxy, "FindColumnByLineageID", new[] { typeof(int), typeof(int) }, new object?[] { 1, 77 }, wrap.BufferManager);
        check(bufIdx is int idx && idx == 5, "H-46: DtsPipelineComReflector invokes FindColumnByLineageID via IDTSBufferManager100 interface");

        // Explicit-interface custom property reading on IDTSCustomProperty100 (also works without explicit hint via GetInterfaces fallback).
        var propProxy = EmitExplicitProxy(mb, "ComCustomPropProxy", tCustomProp, new Dictionary<string, object?>
        {
            ["Name"] = "EndpointUrl",
            ["Value"] = "https://old.example"
        });
        check(DtsPipelineComReflector.ReadProperty(propProxy, "Name", wrap.CustomProperty) as string == "EndpointUrl",
            "H-46: DtsPipelineComReflector reads IDTSCustomProperty100.Name via interface");
        check(DtsPipelineComReflector.ReadProperty(propProxy, "Value") as string == "https://old.example",
            "H-46: DtsPipelineComReflector falls back to GetInterfaces() when explicit hint is omitted");
    }

    private static void CheckH47WinFormsAndBand(Action<bool, string> check)
    {
        // 1. STA cancellation race: cancelling while running work on STA MUST wait until the STA delegate actually completes!
        using (var sta = new StaDispatcher())
        {
            using var entered = new ManualResetEventSlim(false);
            using var release = new ManualResetEventSlim(false);
            var completed = 0;
            using var cts = new CancellationTokenSource();

            var task = sta.InvokeAsync(() =>
            {
                entered.Set();
                release.Wait(TimeSpan.FromSeconds(5));
                Volatile.Write(ref completed, 1);
                return 42;
            }, cts.Token);

            check(entered.Wait(TimeSpan.FromSeconds(3)), "H-47: STA delegate entered running state");
            cts.Cancel();
            Thread.Sleep(50);
            check(!task.IsCompleted && Volatile.Read(ref completed) == 0,
                "H-47: Cancelling a running STA invocation does NOT prematurely settle while ShowDialog/work is still on STA");

            release.Set();
            check(task.Wait(TimeSpan.FromSeconds(3)) && Volatile.Read(ref completed) == 1 && task.Result == 42,
                "H-47: STA invocation settles only AFTER the STA delegate exits cleanly");
        }

        // 2. RemoteWinFormsStreamSession tile desync recovery on dropped frame!
        {
            var tracker = new WinFormsModalTracker();
            tracker.TryBeginSession("sess-desync");
            tracker.UpdateHandle("sess-desync", new IntPtr(0x1234));
            var frames = new List<Dictionary<string, object?>>();
            var dropCount = 0;
            using var ctx = new RequestContext(
                101,
                WinFormsOpenHandler.MethodName,
                0,
                null,
                (_, val, droppable, _) =>
                {
                    if (val is Dictionary<string, object?> d && (string?)d["type"] == "winforms.frame")
                    {
                        frames.Add(d);
                        // Drop the 2nd frame (incremental) to simulate Outbound queue drop!
                        if (droppable && frames.Count == 2 && Interlocked.Increment(ref dropCount) == 1)
                            return false;
                    }
                    return true;
                });

            var capture = new AlternatingPixelWindowCapture();
            using (var session = new RemoteWinFormsStreamSession(
                "sess-desync",
                tracker,
                ctx,
                desktopProbe: new StaticAvailableProbe(),
                windowCapture: capture,
                captureIntervalMs: 16))
            {
                session.Start();
                var deadline = DateTime.UtcNow.AddSeconds(3);
                while (frames.Count < 3 && DateTime.UtcNow < deadline)
                    Thread.Sleep(15);
            }
            tracker.EndSession("sess-desync");
            check(frames.Count >= 3, $"H-47: Stream emitted >= 3 frames (got {frames.Count})");
            check(frames[0]["fullFrame"] is true && frames[1]["fullFrame"] is false && frames[2]["fullFrame"] is true,
                "H-47: Dropping an incremental tile frame forces the next tick to emit a fullFrame keyframe resync");
        }

        // 3. Desktop lock pause & automatic recovery on unlock!
        {
            var tracker = new WinFormsModalTracker();
            tracker.TryBeginSession("sess-unlock");
            tracker.UpdateHandle("sess-unlock", new IntPtr(0x2345));
            var events = new List<Dictionary<string, object?>>();
            var lockPhase = 0; // 0=available, 1=locked, 2=unlocked

            using var ctx = new RequestContext(
                102,
                WinFormsOpenHandler.MethodName,
                0,
                null,
                (_, val, _, _) =>
                {
                    if (val is Dictionary<string, object?> d)
                    {
                        lock (events) events.Add(d);
                    }
                    return true;
                });

            var probe = new DelegateDesktopProbe(() =>
            {
                var p = Volatile.Read(ref lockPhase);
                return p == 1
                    ? new InteractiveDesktopStatus(false, 2, false, true, "Winlogon", "Locked")
                    : new InteractiveDesktopStatus(true, 2, false, false, "Default", null);
            });

            using (var session = new RemoteWinFormsStreamSession(
                "sess-unlock",
                tracker,
                ctx,
                desktopProbe: probe,
                windowCapture: new AlternatingPixelWindowCapture(),
                captureIntervalMs: 16))
            {
                session.Start();
                var d1 = DateTime.UtcNow.AddSeconds(2);
                while (DateTime.UtcNow < d1) { lock (events) { if (events.Any(e => (string?)e["type"] == "winforms.frame")) break; } Thread.Sleep(10); }

                Volatile.Write(ref lockPhase, 1);
                var d2 = DateTime.UtcNow.AddSeconds(2);
                while (DateTime.UtcNow < d2) { lock (events) { if (events.Any(e => (string?)e["type"] == "winforms.desktopLocked")) break; } Thread.Sleep(10); }
                Thread.Sleep(60);

                Volatile.Write(ref lockPhase, 2);
                var d3 = DateTime.UtcNow.AddSeconds(2);
                while (DateTime.UtcNow < d3)
                {
                    lock (events)
                    {
                        var unlockIdx = events.FindIndex(e => (string?)e["type"] == "winforms.desktopUnlocked");
                        if (unlockIdx >= 0 && events.Skip(unlockIdx + 1).Any(e => (string?)e["type"] == "winforms.frame" && e["fullFrame"] is true))
                            break;
                    }
                    Thread.Sleep(10);
                }
            }
            tracker.EndSession("sess-unlock");

            var unlockIndex = events.FindIndex(e => (string?)e["type"] == "winforms.desktopUnlocked");
            check(events.Count(e => (string?)e["type"] == "winforms.desktopLocked") == 1, "H-47: desktopLocked emitted exactly once on lock transition");
            check(unlockIndex >= 0, "H-47: desktopUnlocked emitted on unlock recovery");
            check(events.Skip(unlockIndex + 1).Any(e => (string?)e["type"] == "winforms.frame" && e["fullFrame"] is true),
                "H-47: Unlock recovery immediately resumes streaming with fullFrame=true");
        }

        // 4. Non-client hit-testing, matched NC button tracking, tooltip/transparent exclusion, double-click threshold, Alt key lParam.
        var closeCmd = Win32RemoteWinFormsInputInjector.TryMapNonClientMouse("mouseUp", "left", 20 /* HTCLOSE */, 500, 10, pressedNcHit: 20);
        check(closeCmd.HasValue && closeCmd.Value.Message == 0x0112 /* WM_SYSCOMMAND */ && closeCmd.Value.WParam == new IntPtr(0xF060 /* SC_CLOSE */),
            "H-47: Matched HTCLOSE mouseUp maps to WM_SYSCOMMAND SC_CLOSE");
        check(Win32RemoteWinFormsInputInjector.TryMapNonClientMouse("mouseUp", "left", 20 /* HTCLOSE */, 500, 10, pressedNcHit: 0) is null,
            "H-47: Unmatched HTCLOSE mouseUp does NOT fire SC_CLOSE");
        check(Win32RemoteWinFormsInputInjector.TryMapNonClientMouse("mouseDown", "left", 20 /* HTCLOSE */, 500, 10) is null,
            "H-47: Left mouseDown on HTCLOSE does not post blocking WM_NCLBUTTONDOWN");
        check(Win32RemoteWinFormsInputInjector.TryMapNonClientMouse("mouseDown", "left", 2 /* HTCAPTION */, 200, 10) is null,
            "H-47: Left mouseDown on HTCAPTION does not post blocking WM_NCLBUTTONDOWN");
        var minCmd = Win32RemoteWinFormsInputInjector.TryMapNonClientMouse("mouseUp", "left", 8 /* HTMINBUTTON */, 450, 10, pressedNcHit: 8);
        check(minCmd.HasValue && minCmd.Value.Message == 0x0112 && minCmd.Value.WParam == new IntPtr(0xF020),
            "H-47: Matched HTMINBUTTON mouseUp maps to WM_SYSCOMMAND SC_MINIMIZE");
        check(Win32RemoteWinFormsInputInjector.ShouldSkipHitTestWindow("tooltips_class32", 0),
            "H-47: Hit-testing skips tooltips_class32 windows");
        check(Win32RemoteWinFormsInputInjector.ShouldSkipHitTestWindow("Button", 0x00000020 /* WS_EX_TRANSPARENT */),
            "H-47: Hit-testing skips WS_EX_TRANSPARENT windows");
        check(!Win32RemoteWinFormsInputInjector.ShouldSkipHitTestWindow("Button", 0),
            "H-47: Hit-testing retains normal visible controls");
        var capDbl = Win32RemoteWinFormsInputInjector.TryMapNonClientMouse("doubleClick", "left", 2 /* HTCAPTION */, 200, 10);
        check(capDbl.HasValue && capDbl.Value.Message == 0x00A3 /* WM_NCLBUTTONDBLCLK */,
            "H-47: HTCAPTION doubleClick maps to WM_NCLBUTTONDBLCLK");
        check(Win32RemoteWinFormsInputInjector.TryMapNonClientMouse("mouseDown", "left", 1 /* HTCLIENT */, 100, 100) is null,
            "H-47: HTCLIENT falls through to client mouse dispatch");
        check(Win32RemoteWinFormsInputInjector.IsWithinDoubleClickThreshold(100, 100, 101, 101, 200, 500, 4, 4),
            "H-47: Rapid nearby clicks recognized as double-click");
        check(!Win32RemoteWinFormsInputInjector.IsWithinDoubleClickThreshold(100, 100, 150, 100, 200, 500, 4, 4),
            "H-47: Distant clicks not coalesced into double-click");
        var altDownLParam = (uint)Win32RemoteWinFormsInputInjector.BuildKeyLParam(isKeyUp: false, alt: true).ToInt64();
        check((altDownLParam & (1u << 29)) != 0 && (altDownLParam & (1u << 31)) == 0,
            "H-47: BuildKeyLParam sets Alt context bit 29 on keyDown");
        var altUpLParam = (uint)Win32RemoteWinFormsInputInjector.BuildKeyLParam(isKeyUp: true, alt: true).ToInt64();
        check((altUpLParam & (1u << 29)) != 0 && (altUpLParam & (1u << 30)) != 0 && (altUpLParam & (1u << 31)) != 0,
            "H-47: BuildKeyLParam sets bits 29/30/31 on Alt keyUp");

        var reg = new RemoteWinFormsSessionRegistry();
        var inputHandler = new WinFormsInputHandler(reg);
        using (var ictx = new RequestContext(103, WinFormsInputHandler.MethodName, 5000))
        {
            var res = (Dictionary<string, object?>)inputHandler.HandleAsync(
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["sessionId"] = "inactive",
                    ["kind"] = "doubleClick",
                    ["x"] = 10.0,
                    ["y"] = 20.0,
                    ["button"] = "left"
                },
                ictx).GetAwaiter().GetResult();
            check(res["active"] is false, "H-47: WinFormsInputHandler accepts kind='doubleClick'");
        }

        // 5. ?band= VARIA_SSIS_DEFAULT_BAND honoring.
        var prevBand = Environment.GetEnvironmentVariable(WindowsManagedDtsLocator.DefaultBandEnvVar);
        try
        {
            Environment.SetEnvironmentVariable(WindowsManagedDtsLocator.DefaultBandEnvVar, "15.0");
            check(WindowsManagedDtsLocator.ResolveDefaultBand() == "15.0" && WindowsManagedDtsLocator.TryGetConfiguredDefaultBand() == "15.0",
                "H-47: VARIA_SSIS_DEFAULT_BAND=15.0 honored");
            Environment.SetEnvironmentVariable(WindowsManagedDtsLocator.DefaultBandEnvVar, "invalid-band");
            check(WindowsManagedDtsLocator.ResolveDefaultBand() == "16.0" && WindowsManagedDtsLocator.TryGetConfiguredDefaultBand() is null,
                "H-47: Invalid VARIA_SSIS_DEFAULT_BAND safely falls back to 16.0");
        }
        finally
        {
            Environment.SetEnvironmentVariable(WindowsManagedDtsLocator.DefaultBandEnvVar, prevBand);
        }
    }

    private static void CheckM12PerformanceAndGuarantees(Action<bool, string> check)
    {
        // 1. O(1) MsgPack wire-size computation matches MeasureMsgPackSize to the exact byte!
        var testTileCounts = new[] { 1, 15, 16, 20 };
        foreach (var count in testTileCounts)
        {
            var wireTiles = new List<object?>(count);
            var totalTileBytes = 0;
            for (var i = 0; i < count; i++)
            {
                var tile = new EncodedTile(i * 64, i * 32, 256, 208, i % 2 == 0 ? "png" : "jpeg", new string('A', 40 + i * 20));
                var exactTile = RemoteWinFormsTileEncoder.ComputeExactTileMsgPackBytes(tile);
                var measuredTile = RemoteWinFormsTileEncoder.MeasureMsgPackSize(tile.ToWireMap());
                check(exactTile == measuredTile, $"M-12: Exact tile wire bytes ({exactTile}) == MeasureMsgPackSize ({measuredTile})");
                wireTiles.Add(tile.ToWireMap());
                totalTileBytes += exactTile;
            }
            var seq = count == 16 ? 70000L : 42L;
            var env = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["type"] = "winforms.frame",
                ["sessionId"] = "sess-m12-exact",
                ["seq"] = seq,
                ["fullFrame"] = true,
                ["width"] = 1280L,
                ["height"] = 720L,
                ["dpi"] = 144L,
                ["dpiScale"] = RemoteWinFormsCoordinateMapper.ScaleForDpi(144),
                ["virtualOriginX"] = -1920L,
                ["virtualOriginY"] = -64L,
                ["tiles"] = wireTiles
            };
            var exactEnv = RemoteWinFormsTileEncoder.ComputeExactFrameEnvelopeBytes(
                "sess-m12-exact", seq, 1280, 720, 144, -1920, -64, count, totalTileBytes);
            var measuredEnv = RemoteWinFormsTileEncoder.MeasureMsgPackSize(env);
            check(exactEnv == measuredEnv, $"M-12: Exact envelope bytes ({exactEnv}) == MeasureMsgPackSize ({measuredEnv}) for tileCount={count}");
        }

        // 2. Tooltip exclusion & popup bounding-box hysteresis stability.
        check(Win32RemoteWinFormsWindowCapture.IsTooltipClassName("tooltips_class32"), "M-12: Detects Win32 tooltips_class32");
        check(Win32RemoteWinFormsWindowCapture.IsTooltipClassName("WindowsForms10.tooltips_class32.app.0.141b42a_r7_ad1"), "M-12: Detects WinForms tooltip class");
        check(!Win32RemoteWinFormsWindowCapture.IsTooltipClassName("ComboLBox"), "M-12: Does not treat ComboLBox dropdown as tooltip");

        var main = new Rectangle(100, 100, 800, 600);
        var dropdown = new Rectangle(120, 650, 200, 150);
        Rectangle prevMain = Rectangle.Empty;
        Rectangle prevStab = Rectangle.Empty;
        var decay = 0;

        var r1 = Win32RemoteWinFormsWindowCapture.ComputeStabilizedCanvasRect(main, new[] { dropdown }, ref prevMain, ref prevStab, ref decay, hysteresisTicks: 3);
        check(r1.Height == 700, "M-12: Dropdown expands stabilized canvas height to 700");
        var r2 = Win32RemoteWinFormsWindowCapture.ComputeStabilizedCanvasRect(main, Array.Empty<Rectangle>(), ref prevMain, ref prevStab, ref decay, hysteresisTicks: 3);
        check(r2 == r1, "M-12: Hysteresis keeps canvas size stable right after dropdown closes (no jitter)");
        Win32RemoteWinFormsWindowCapture.ComputeStabilizedCanvasRect(main, Array.Empty<Rectangle>(), ref prevMain, ref prevStab, ref decay, hysteresisTicks: 3);
        Win32RemoteWinFormsWindowCapture.ComputeStabilizedCanvasRect(main, Array.Empty<Rectangle>(), ref prevMain, ref prevStab, ref decay, hysteresisTicks: 3);
        var rAfter = Win32RemoteWinFormsWindowCapture.ComputeStabilizedCanvasRect(main, Array.Empty<Rectangle>(), ref prevMain, ref prevStab, ref decay, hysteresisTicks: 3);
        check(rAfter == main, "M-12: Canvas returns cleanly to main rect after hysteresis window elapses");

        // 3. DataViewerTapRuntime checks pause BEFORE materializing buffer rows, and marks endOfRowset non-droppable!
        {
            var sentBatches = new List<(Dictionary<string, object?> Map, bool Droppable)>();
            var spec = new DataViewerTapSpec("v-m12", "t-m12", "p-m12", "PathM12", startPaused: true);
            using var runCts = new CancellationTokenSource();
            var sessions = DataViewerSessionRegistry.RegisterRun(
                "run-m12",
                new[] { spec },
                runCts.Token,
                (val, droppable, _) =>
                {
                    if (val is Dictionary<string, object?> d)
                        lock (sentBatches) sentBatches.Add((d, droppable));
                });
            try
            {
                var session = sessions[0];
                var tap = new FakeTapComponent("v-m12");
                DataViewerTapRuntime.OnPreExecute(tap);
                var buf = new CountingFakePipelineBuffer(rowCount: 3, endOfRowset: true);

                var processTask = Task.Run(() => DataViewerTapRuntime.OnProcessInput(tap, 0, buf));
                Thread.Sleep(60);
                check(buf.NextRowCalls == 0, $"M-12: Paused DataViewerTap does NOT read/materialize buffer rows before resume (NextRowCalls={buf.NextRowCalls})");

                session.ApplyControl("resume");
                check(processTask.Wait(TimeSpan.FromSeconds(3)), "M-12: DataViewerTap completed after resume");
                check(buf.NextRowCalls == 4, $"M-12: Buffer materialized only after resume (NextRowCalls={buf.NextRowCalls})");
                check(sentBatches.Any(b => b.Map.TryGetValue("endOfRowset", out var eor) && eor is true && !b.Droppable),
                    "M-12: endOfRowset terminal DataViewer batch is marked droppable=false");
            }
            finally
            {
                DataViewerSessionRegistry.UnregisterRun("run-m12");
            }
        }

        // 4. ExecutionEventBatcher never blocks pipeline thread on sync flush and NEVER drops error/warning batches!
        {
            using var sendBlock = new ManualResetEventSlim(false);
            var received = new List<(Dictionary<string, object?> Map, bool Droppable)>();
            using var batcher = new ExecutionEventBatcher(
                "run-m12-batch",
                (val, droppable) =>
                {
                    sendBlock.Wait(TimeSpan.FromSeconds(2));
                    if (val is Dictionary<string, object?> d)
                        lock (received) received.Add((d, droppable));
                });
            var sw = System.Diagnostics.Stopwatch.StartNew();
            batcher.EnqueueLog("error", "SqlTask", "Critical failure", 0xC001);
            for (var i = 0; i < ExecutionEventBatcher.DefaultMaxBatchLogs + 5; i++)
                batcher.EnqueueLog("info", "DataFlow", $"Info burst #{i}", 0);
            sw.Stop();
            check(sw.ElapsedMilliseconds < 200, $"M-12: ExecutionEventBatcher.EnqueueLog returned asynchronously without blocking on slow send ({sw.ElapsedMilliseconds} ms)");

            sendBlock.Set();
            batcher.Flush(essential: true);
            var errorBatch = received.FirstOrDefault(r =>
                r.Map.TryGetValue("entries", out var entriesObj)
                && entriesObj is List<object?> list
                && list.OfType<Dictionary<string, object?>>().Any(e => (string?)e["level"] == "error"));
            check(errorBatch.Map is not null && !errorBatch.Droppable,
                "M-12: ExecutionEventBatcher marks batches containing errors/warnings as non-droppable (droppable=false)");
        }
    }

    private static void CheckM43ResourceAndLifecycleFixes(Action<bool, string> check)
    {
        // 1. StageStore concurrent Abort/Dispose while OpenCommittedReadOnly stream is active does NOT zero mid-read!
        {
            var payload = Encoding.UTF8.GetBytes("Sensitive-Staged-Payload-M43!");
            var store = new StageStore(maxTotalBytes: 4096);
            var stageId = store.Begin("package", payload.Length, 1, "16.0");
            store.AddChunk(stageId, 0, (byte[])payload.Clone());
            store.Commit(stageId, null);
            var backingRef = store.PeekAssembledForTest(stageId);

            var stream = store.OpenCommittedReadOnly(stageId);
            store.Abort(stageId);
            store.Dispose();

            var readBuf = new byte[payload.Length];
            var read = stream.Read(readBuf, 0, readBuf.Length);
            check(read == payload.Length && readBuf.SequenceEqual(payload),
                "M-43: StageStore preserves committed bytes while an active reader stream is open during Abort/Dispose");

            stream.Dispose();
            check(backingRef is not null && backingRef.All(b => b == 0),
                "M-43: StageStore zeroes deferred buffer immediately when last reader stream disposes");
        }

        // 2. SubsetPackageMutator strips Disable PropertyExpressions in XML (both included & skipped)!
        {
            const string exprPkg =
                "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"PkgExpr\">" +
                "  <DTS:Executables>" +
                "    <DTS:Executable DTS:DTSID=\"{11111111-1111-1111-1111-111111111111}\" DTS:ObjectName=\"KeepTask\" DTS:CreationName=\"Microsoft.ExecuteSQLTask\">" +
                "      <DTS:PropertyExpression DTS:Name=\"Disable\">@[User::SkipMe]</DTS:PropertyExpression>" +
                "      <DTS:PropertyExpression DTS:Name=\"Description\">\"KeepThis\"</DTS:PropertyExpression>" +
                "    </DTS:Executable>" +
                "    <DTS:Executable DTS:DTSID=\"{22222222-2222-2222-2222-222222222222}\" DTS:ObjectName=\"SkipTask\" DTS:CreationName=\"Microsoft.ExecuteSQLTask\">" +
                "      <DTS:PropertyExpression DTS:Name=\"Disable\">False</DTS:PropertyExpression>" +
                "    </DTS:Executable>" +
                "  </DTS:Executables>" +
                "</DTS:Executable>";

            var mutated = SubsetPackageMutator.MutateForSubset(exprPkg, new[] { "{11111111-1111-1111-1111-111111111111}" });
            check(!ContainsOrdinalIgnoreCase(mutated.EffectiveXml, "DTS:Name=\"Disable\""),
                "M-43: SubsetPackageMutator strips Disable PropertyExpressions so runtime evaluation cannot re-enable skipped tasks");
            check(ContainsOrdinalIgnoreCase(mutated.EffectiveXml, "DTS:Name=\"Description\""),
                "M-43: SubsetPackageMutator preserves unrelated PropertyExpressions");
        }

        // 3. ManagedDtsPackageLoader disposes Package instance if LoadFromXML throws mid-load!
        {
            var asmName = new AssemblyName("MockFailingDts_" + Guid.NewGuid().ToString("N"));
            var ab = AssemblyBuilder.DefineDynamicAssembly(asmName, AssemblyBuilderAccess.Run);
            var mb = ab.DefineDynamicModule(asmName.Name + ".dll");

            var pkgType = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.Package", TypeAttributes.Public | TypeAttributes.Class, typeof(MockDisposableFailingPackage));
            pkgType.DefineDefaultConstructor(MethodAttributes.Public);
            pkgType.CreateType();

            MockDisposableFailingPackage.Reset();
            var threw = false;
            try
            {
                ManagedDtsPackageLoader.TryLoadFromXml(ab, new object(), "<DTS:Executable />", null, null);
            }
            catch
            {
                threw = true;
            }
            check(threw && MockDisposableFailingPackage.DisposeCount == 1,
                $"M-43: ManagedDtsPackageLoader disposes package resources on failed LoadFromXML (DisposeCount={MockDisposableFailingPackage.DisposeCount})");
        }

        // 4. ComponentIconExtractor implements IDisposable cleanly and does not pollute default AppDomain with unloaded assemblies.
        {
            var loadedBefore = AppDomain.CurrentDomain.GetAssemblies().Length;
            using var extractor = new ComponentIconExtractor();
            using var mockBmp = new Bitmap(16, 16, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(mockBmp)) g.Clear(Color.CornflowerBlue);
            var dataUrl = extractor.TryExtractDataUrl(new MockCallerOwnedIconInfo(mockBmp), new IconPayloadBudget());
            check(!string.IsNullOrEmpty(dataUrl) && dataUrl!.StartsWith("data:image/png;base64,", StringComparison.Ordinal),
                "M-43: ComponentIconExtractor extracts icon data URL cleanly");
            check(mockBmp.Width == 16, "M-43: ComponentIconExtractor preserves caller-owned non-DTS bitmap");
            check(AppDomain.CurrentDomain.GetAssemblies().Length == loadedBefore,
                "M-43: ComponentIconExtractor did not load extra assemblies into default AppDomain");
        }
    }

    private static void CheckM45CreditAndOutboundBackpressure(Action<bool, string> check)
    {
        // 1. FrameKind.Credit honored by ProtocolHost + RequestContext!
        {
            using var toHostS = new AnonymousPipeServerStream(PipeDirection.Out);
            using var toHostC = new AnonymousPipeClientStream(PipeDirection.In, toHostS.ClientSafePipeHandle);
            using var toMainS = new AnonymousPipeServerStream(PipeDirection.In);
            using var toMainC = new AnonymousPipeClientStream(PipeDirection.Out, toMainS.ClientSafePipeHandle);

            var creditDispatcher = new CreditTestDispatcher();
            var exit = -1;
            var host = new ProtocolHost(
                toHostC,
                toMainC,
                () => creditDispatcher,
                new HostOptions { Exit = c => exit = c, Diagnostic = _ => { } });

            var hostTask = Task.Run(() => host.Run());
            var mainReader = new FrameReader(toMainS, FrameDirection.ToMain, ProtocolLimits.ResponseBody);

            var hello = MsgPackWriter.EncodeControl(new Dictionary<string, object?> { ["versions"] = new List<object?> { 2L, 2L }, ["generation"] = 1L });
            WriteFrame(toHostS, FrameKind.Hello, 0, 0, hello);
            check(mainReader.Read()?.Header.Kind == FrameKind.Hello, "M-45: Credit test HELLO succeeded");

            var req = MsgPackWriter.EncodeControl(new Dictionary<string, object?>
            {
                ["method"] = "test.credit",
                ["params"] = new Dictionary<string, object?>(),
                ["credit"] = 65536L
            });
            WriteFrame(toHostS, FrameKind.Request, 1, 10000, req);

            check(creditDispatcher.WaitingForCredit.Wait(TimeSpan.FromSeconds(5)), "M-45: Handler reached credit-exhausted wait state");
            check(creditDispatcher.DroppableRejectedOnZeroCredit, "M-45: Droppable event rejected when credit window exhausted");

            var eventsRead = 0;
            while (eventsRead < creditDispatcher.InitialEventsSent)
            {
                var f = mainReader.Read();
                if (f.HasValue && f.Value.Header.Kind == FrameKind.Event) eventsRead++;
            }

            WriteFrame(toHostS, FrameKind.Credit, 1, 65536, Array.Empty<byte>());

            Frame? finalResp = null;
            var sawReplenishedEvent = false;
            for (var i = 0; i < 16; i++)
            {
                var f = mainReader.Read();
                if (!f.HasValue) break;
                if (f.Value.Header.Kind == FrameKind.Event) sawReplenishedEvent = true;
                if (f.Value.Header.Kind == FrameKind.Response && f.Value.Header.Id == 1)
                {
                    finalResp = f;
                    break;
                }
            }
            check(sawReplenishedEvent && finalResp.HasValue, "M-45: FrameKind.Credit replenished window, unblocked essential event, and delivered response");

            toHostS.Dispose();
            check(hostTask.Wait(TimeSpan.FromSeconds(5)) && exit == 0, "M-45: ProtocolHost exited cleanly after credit test");
        }

        // 2. Outbound bounds Bulk and non-droppable Control queues with backpressure instead of unbounded memory growth!
        {
            using var gateWrite = new ManualResetEventSlim(false);
            using var enteredWrite = new ManualResetEventSlim(false);
            using var stream = new BlockingWriteStream(gateWrite, enteredWrite);
            var outbound = new Outbound(
                stream,
                () => { },
                maxNonDroppableFrames: 2,
                maxNonDroppableBytes: 2048,
                maxBulkFrames: 2,
                maxBulkBytes: 2048);
            outbound.Start();

            // Frame 1 is dequeued by the writer thread and blocks inside BlockingWriteStream.Write.
            outbound.Bulk(new byte[900]);
            check(enteredWrite.Wait(TimeSpan.FromSeconds(5)), "M-45: Outbound writer entered blocking stream write");
            // Frames 2 & 3 fill the bounded bulk queue (2 frames, 1800 <= 2048 bytes) without blocking.
            outbound.Bulk(new byte[900]);
            outbound.Bulk(new byte[900]);

            // Frame 4 exceeds both maxBulkFrames (2) and maxBulkBytes (2048) and must block until gateWrite opens.
            var blockedTask = Task.Run(() => outbound.Bulk(new byte[900]));
            Thread.Sleep(60);
            check(!blockedTask.IsCompleted, "M-45: Outbound.Bulk blocks with backpressure when bulk queue reaches bound");

            gateWrite.Set();
            check(blockedTask.Wait(TimeSpan.FromSeconds(3)) && blockedTask.Result, "M-45: Outbound.Bulk unblocks immediately as writer drains");
            check(outbound.Complete(TimeSpan.FromSeconds(3)), "M-45: Outbound completes cleanly after backpressure drain");
        }
    }

    private static void CheckRound2HostAdversarialFixes(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-r2-host-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            var rootedPolicy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: new[] { tempRoot },
                allowPrivateTargets: false,
                allowExecuteProcess: false,
                blockedTargetHosts: new[] { "blocked.example.com" },
                allowScriptTasks: false,
                allowUnrestrictedFilePaths: false);

            var unrestrictedNetworkPolicy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: Array.Empty<string>(),
                allowPrivateTargets: false,
                allowExecuteProcess: false,
                blockedTargetHosts: Array.Empty<string>(),
                allowScriptTasks: false,
                allowUnrestrictedFilePaths: true);

            var allowPrivatePolicy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: new[] { tempRoot },
                allowPrivateTargets: true,
                allowExecuteProcess: false,
                blockedTargetHosts: Array.Empty<string>(),
                allowScriptTasks: false,
                allowUnrestrictedFilePaths: false);

            // R2 #1a: Variable-sourced task paths blocked in FileSystemTask, XMLTask, WmiDataReaderTask, WebServiceTask.
            var varTaskPayloads = new (string Label, string Xml)[]
            {
                ("FileSystemTask TaskIsSourceVariable", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.FileSystemTask\"><DTS:ObjectData><FileSystemData TaskIsSourceVariable=\"True\" TaskSourcePath=\"User::Src\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("FileSystemTask TaskIsDestinationVariable", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.FileSystemTask\"><DTS:ObjectData><FileSystemData TaskIsDestinationVariable=\"True\" TaskDestinationPath=\"User::Dst\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("XMLTask SourceType=Variable", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.XMLTask\"><DTS:ObjectData><XMLTaskData SourceType=\"Variable\" Source=\"User::XmlPath\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("XMLTask DestinationType=Variable", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.XMLTask\"><DTS:ObjectData><XMLTaskData DestinationType=\"Variable\" Destination=\"User::OutPath\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("WmiDataReaderTask DestinationType=Variable", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.WmiDataReaderTask\"><DTS:ObjectData><WMIDataReaderTaskData WmiConnectionName=\"PublicWmi\" DestinationType=\"Variable\" Destination=\"User::WmiOut\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("WmiDataReaderTask WqlQuerySourceType=Variable", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.WmiDataReaderTask\"><DTS:ObjectData><WMIDataReaderTaskData WmiConnectionName=\"PublicWmi\" WqlQuerySourceType=\"Variable\" WqlQuerySource=\"User::Query\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("WebServiceTask OutputType=Variable", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.WebServiceTask\"><DTS:ObjectData><WSTaskData OutputType=\"Variable\" OutputLocation=\"User::WsOut\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>")
            };
            foreach (var (label, xml) in varTaskPayloads)
            {
                check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(xml, rootedPolicy)) == "POLICY_PATH_DENIED",
                    $"R2-#1: {label} blocked under EnforceFilePaths");
                check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(xml, unrestrictedNetworkPolicy)) == "SSRF_BLOCKED",
                    $"R2-#1: {label} blocked under network policy when AllowUnrestrictedFilePaths=true");
            }

            // R2 #1b: Relative, root-relative, drive-relative, and NT-prefix paths cannot bypass AllowedRoots!
            var trickyPaths = new[] { @"..\secret.txt", @"\Windows\win.ini", @"C:secret.txt", @"\??\C:\Windows\win.ini", "secret.txt" };
            foreach (var badPath in trickyPaths)
            {
                var fsXml = $"<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.FileSystemTask\"><DTS:ObjectData><FileSystemData TaskSourcePath=\"{badPath}\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>";
                check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(fsXml, rootedPolicy)) == "POLICY_PATH_DENIED",
                    $"R2-#1: FileSystemTask rejects non-absolute/NT path '{badPath}'");

                var exprXml = $"<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.FileSystemTask\"><DTS:PropertyExpression DTS:Name=\"TaskSourcePath\">\"{badPath.Replace(@"\", @"\\")}\"</DTS:PropertyExpression></DTS:Executable></DTS:Executables></DTS:Executable>";
                check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(exprXml, rootedPolicy)) == "POLICY_PATH_DENIED",
                    $"R2-#1: Literal PropertyExpression rejects non-absolute/NT path '{badPath}'");
            }

            // R2 #2: Nested <HttpConnection>/<FtpConnection>/<SmtpConnection>/<WmiConnection>, ProxyURL, ODATA, ODBC FILEDSN/SAVEFILE, DataSource.
            var nestedConnPayloads = new (string Label, string Xml)[]
            {
                ("Nested HttpConnection ProxyURL", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"HTTP\"><DTS:ObjectData><DTS:ConnectionManager><DTS:HttpConnection DTS:ServerURL=\"https://93.184.216.34/api\" DTS:ProxyURL=\"http://169.254.169.254:80\" /></DTS:ConnectionManager></DTS:ObjectData></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>"),
                ("Nested FtpConnection ServerName", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"FTP\"><DTS:ObjectData><DTS:ConnectionManager><DTS:FtpConnection DTS:ServerName=\"10.0.0.5\" /></DTS:ConnectionManager></DTS:ObjectData></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>"),
                ("Nested SmtpConnection SmtpServer", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"SMTP\"><DTS:ObjectData><DTS:ConnectionManager><DTS:SmtpConnection DTS:SmtpServer=\"127.0.0.1\" /></DTS:ConnectionManager></DTS:ObjectData></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>"),
                ("Nested WmiConnection ServerName", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"WMI\"><DTS:ObjectData><DTS:ConnectionManager><DTS:WmiConnection DTS:ServerName=\"\\\\10.0.0.9\" /></DTS:ConnectionManager></DTS:ObjectData></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>")
            };
            foreach (var (label, xml) in nestedConnPayloads)
            {
                check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(xml, rootedPolicy)) == "SSRF_BLOCKED",
                    $"R2-#2: {label} blocked with SSRF_BLOCKED");
            }

            // Post-load InnerObject.ProxyUrl reflection check.
            var fakeHttpPkg = new MockManagedPackage(new object[]
            {
                new MockManagedConnectionManager("HTTP", "https://93.184.216.34/api", new MockHttpInnerObject("http://169.254.169.254:80"))
            }, Array.Empty<object>());
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(fakeHttpPkg, rootedPolicy)) == "SSRF_BLOCKED",
                "R2-#2: Post-load ValidateLoadedManagedDtsPackage reflects InnerObject.ProxyUrl and blocks metadata SSRF");

            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy("ODATA", "Service Document Url=http://169.254.169.254/odata", rootedPolicy)) == "SSRF_BLOCKED",
                "R2-#2: ODATA 'Service Document Url' enforced against SSRF");
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy("ODBC", @"FILEDSN=C:\Windows\win.ini", rootedPolicy)) == "POLICY_PATH_DENIED",
                "R2-#2: ODBC FILEDSN enforced against AllowedRoots");
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy("ODBC", @"FILEDSN=\\10.0.0.5\share\evil.dsn", rootedPolicy)) == "SSRF_BLOCKED",
                "R2-#2: ODBC FILEDSN UNC enforced against SSRF");
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy("ODBC", @"SAVEFILE=C:\Windows\out.dsn", rootedPolicy)) == "POLICY_PATH_DENIED",
                "R2-#2: ODBC SAVEFILE enforced against AllowedRoots");
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy("OLEDB", "Provider=MSOLEDBSQL;DataSource=10.0.0.5;Initial Catalog=master", rootedPolicy)) == "SSRF_BLOCKED",
                "R2-#2: OLEDB 'DataSource' (no space) enforced against SSRF");

            // R2 #25: WMI ServerName=\\. maps to 127.0.0.1 before DNS lookup.
            check(RemoteHostPolicyGuard.TryExtractSqlOrNetworkHost(@"\\.", out var wmiHost, out var isLocal) && wmiHost == "127.0.0.1" && isLocal,
                $"R2-#25: TryExtractSqlOrNetworkHost('\\\\.') maps to 127.0.0.1 (got '{wmiHost}')");
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy("WMI", @"ServerName=\\.;Namespace=\root\cimv2", allowPrivatePolicy)) is null,
                "R2-#25: Default SSIS WMI ServerName=\\\\. succeeds when AllowPrivateTargets=true (no DNS_FAILED)");
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy("WMI", @"ServerName=\\.;Namespace=\root\cimv2", rootedPolicy)) == "SSRF_BLOCKED",
                "R2-#25: Default SSIS WMI ServerName=\\\\. blocked as loopback when AllowPrivateTargets=false");

            // R2 #6: Legacy <DTS:Property> format, <EncryptedData> root fail-closed, and sibling PackageItems in .ispac!
            var legacyScriptXml =
                "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\">" +
                "  <DTS:Executable><DTS:Property DTS:Name=\"CreationName\">Microsoft.SqlServer.Dts.Tasks.ScriptTask.ScriptTask</DTS:Property></DTS:Executable>" +
                "</DTS:Executable>";
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(legacyScriptXml, rootedPolicy)) == "POLICY_TASK_DENIED",
                "R2-#6: Legacy <DTS:Property DTS:Name=\"CreationName\"> ScriptTask blocked");

            var legacyHttpXml =
                "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\">" +
                "  <DTS:ConnectionManager><DTS:Property DTS:Name=\"CreationName\">HTTP</DTS:Property>" +
                "    <DTS:ObjectData><DTS:ConnectionManager><DTS:Property DTS:Name=\"ConnectionString\">http://169.254.169.254/meta</DTS:Property></DTS:ConnectionManager></DTS:ObjectData>" +
                "  </DTS:ConnectionManager>" +
                "</DTS:Executable>";
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(legacyHttpXml, rootedPolicy)) == "SSRF_BLOCKED",
                "R2-#6: Legacy <DTS:Property DTS:Name=\"ConnectionString\"> HTTP SSRF blocked");

            var encryptedRootXml = "<EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>AAAA</CipherValue></CipherData></EncryptedData>";
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(encryptedRootXml, rootedPolicy)) == "POLICY_TASK_DENIED",
                "R2-#6: <EncryptedData> root fails closed on XML-only policy check");
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(encryptedRootXml, rootedPolicy, allowEncryptedForPostLoadValidation: true)) is null,
                "R2-#6: <EncryptedData> root defers only when caller guarantees post-load decrypted validation");

            var cleanEntryPkg = new MockManagedPackage(Array.Empty<object>(), Array.Empty<object>());
            var evilSiblingPkg = new MockManagedPackage(Array.Empty<object>(), new object[] { new MockManagedExecutable("Microsoft.ExecuteProcess") });
            var mockProject = new MockManagedProject(new object[]
            {
                new MockPackageItem("Entry.dtsx", cleanEntryPkg),
                new MockPackageItem("Sibling.dtsx", evilSiblingPkg)
            });
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateLoadedManagedDtsProject(mockProject, cleanEntryPkg, rootedPolicy)) == "POLICY_TASK_DENIED",
                "R2-#6: ValidateLoadedManagedDtsProject validates ALL sibling PackageItems (blocks unvalidated ExecuteProcess in sibling .dtsx)");

            // R2 #7: Dynamic task PropertyExpressions blocked for SSRF even when AllowUnrestrictedFilePaths=true!
            var dynSsrfExprPayloads = new (string Label, string Xml)[]
            {
                ("WebServiceTask WSDLFile", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.WebServiceTask\"><DTS:PropertyExpression DTS:Name=\"WSDLFile\">@[User::WsdlUrl]</DTS:PropertyExpression></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("WebServiceTask HttpConnectionName", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.WebServiceTask\"><DTS:PropertyExpression DTS:Name=\"HttpConnectionName\">@[User::HttpConn]</DTS:PropertyExpression></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("WmiDataReaderTask WmiConnectionName", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.WmiDataReaderTask\"><DTS:ObjectData><WMIDataReaderTaskData WmiConnectionName=\"PublicWmi\" /></DTS:ObjectData><DTS:PropertyExpression DTS:Name=\"WmiConnectionName\">@[User::WmiConn]</DTS:PropertyExpression></DTS:Executable></DTS:Executables></DTS:Executable>"),
                ("FtpTask RemotePath", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.FtpTask\"><DTS:PropertyExpression DTS:Name=\"RemotePath\">@[User::FtpPath]</DTS:PropertyExpression></DTS:Executable></DTS:Executables></DTS:Executable>")
            };
            foreach (var (label, xml) in dynSsrfExprPayloads)
            {
                check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(xml, unrestrictedNetworkPolicy)) == "SSRF_BLOCKED",
                    $"R2-#7: Dynamic {label} PropertyExpression blocked with SSRF_BLOCKED even when AllowUnrestrictedFilePaths=true");
            }

            // R2 #4: FrameKind.Cancel during credit-blocked essential event completes promptly with ZERO deadlock!
            {
                using var toHostS = new AnonymousPipeServerStream(PipeDirection.Out);
                using var toHostC = new AnonymousPipeClientStream(PipeDirection.In, toHostS.ClientSafePipeHandle);
                using var toMainS = new AnonymousPipeServerStream(PipeDirection.In);
                using var toMainC = new AnonymousPipeClientStream(PipeDirection.Out, toMainS.ClientSafePipeHandle);

                var cancelDispatcher = new CreditTestDispatcher();
                var exit = -1;
                var host = new ProtocolHost(
                    toHostC,
                    toMainC,
                    () => cancelDispatcher,
                    new HostOptions { Exit = c => exit = c, Diagnostic = _ => { } });

                var hostTask = Task.Run(() => host.Run());
                var mainReader = new FrameReader(toMainS, FrameDirection.ToMain, ProtocolLimits.ResponseBody);

                var hello = MsgPackWriter.EncodeControl(new Dictionary<string, object?> { ["versions"] = new List<object?> { 2L, 2L }, ["generation"] = 1L });
                WriteFrame(toHostS, FrameKind.Hello, 0, 0, hello);
                check(mainReader.Read()?.Header.Kind == FrameKind.Hello, "R2-#4: Cancel-deadlock test HELLO succeeded");

                var req = MsgPackWriter.EncodeControl(new Dictionary<string, object?>
                {
                    ["method"] = "test.credit",
                    ["params"] = new Dictionary<string, object?>(),
                    ["credit"] = 65536L
                });
                WriteFrame(toHostS, FrameKind.Request, 1, 30000, req);
                check(cancelDispatcher.WaitingForCredit.Wait(TimeSpan.FromSeconds(5)), "R2-#4: Handler blocked waiting for credit on essential event");

                // Drain initial droppable events, then send FrameKind.Cancel (User=1) while essential event is blocked on credit!
                for (var i = 0; i < cancelDispatcher.InitialEventsSent; i++)
                    mainReader.Read();

                WriteFrame(toHostS, FrameKind.Cancel, 1, 1, Array.Empty<byte>());

                var readRespTask = Task.Run(() =>
                {
                    for (var i = 0; i < 16; i++)
                    {
                        var f = mainReader.Read();
                        if (!f.HasValue) return (Frame?)null;
                        if (f.Value.Header.Kind == FrameKind.Response && f.Value.Header.Id == 1)
                            return f;
                    }
                    return null;
                });

                check(readRespTask.Wait(TimeSpan.FromSeconds(3)) && readRespTask.Result.HasValue,
                    "R2-#4: FrameKind.Cancel during credit-blocked essential event delivered CANCELLED response with zero deadlock");
                var respMap = readRespTask.Result.HasValue ? MsgPackReader.DecodeControl(readRespTask.Result.Value.Body) as Dictionary<string, object?> : null;
                var errMap = respMap?.TryGetValue("error", out var eo) == true ? eo as Dictionary<string, object?> : null;
                check((string?)errMap?["code"] == "CANCELLED", $"R2-#4: Response error code is CANCELLED (got '{errMap?["code"]}')");

                toHostS.Dispose();
                check(hostTask.Wait(TimeSpan.FromSeconds(5)) && exit == 0, "R2-#4: ProtocolHost exited cleanly after Cancel-under-credit-block");
            }

            // R2 #24: Outbound Heartbeat priority lane drains PONG ahead of queued control event bursts!
            {
                using var gateFirstWrite = new ManualResetEventSlim(false);
                using var firstWriteEntered = new ManualResetEventSlim(false);
                var recorded = new List<byte[]>();
                using var recStream = new RecordingGatedStream(firstWriteEntered, gateFirstWrite, recorded);
                var outbound = new Outbound(recStream, () => { }, maxNonDroppableFrames: 64, maxNonDroppableBytes: 1024 * 1024);
                outbound.Start();

                var filler = Frames.Encode(FrameKind.Event, 1, 0, new byte[64]);
                outbound.Control(filler, droppable: false);
                check(firstWriteEntered.Wait(TimeSpan.FromSeconds(3)), "R2-#24: Writer thread blocked on first write");

                // Enqueue 5 control events, then enqueue a PONG heartbeat!
                for (var i = 0; i < 5; i++)
                    outbound.Control(Frames.Encode(FrameKind.Event, (uint)(i + 2), 0, new byte[64]), droppable: false);
                var pong = Frames.Encode(FrameKind.Pong, 0, 777, Array.Empty<byte>());
                outbound.Heartbeat(pong);

                gateFirstWrite.Set();
                check(outbound.Complete(TimeSpan.FromSeconds(3)), "R2-#24: Outbound drained cleanly");

                // Parse written frames from recorded byte chunks.
                using var combined = new MemoryStream();
                foreach (var chunk in recorded) combined.Write(chunk, 0, chunk.Length);
                combined.Position = 0;
                var fr = new FrameReader(combined, FrameDirection.ToMain, ProtocolLimits.ResponseBody);
                var f1 = fr.Read();
                var f2 = fr.Read();
                check(f1.HasValue && f1.Value.Header.Kind == FrameKind.Event
                    && f2.HasValue && f2.Value.Header.Kind == FrameKind.Pong && f2.Value.Header.Arg == 777,
                    $"R2-#24: PONG heartbeat drained immediately ahead of queued control events (2nd frame was {f2?.Header.Kind} arg={f2?.Header.Arg})");
            }

            // R2 #22: IsolatedIconWorker ReflectionOnlyAssemblyResolve resolves referenced attribute assembly for [DtsTask(IconResource=...)].
            {
                var pluginDir = Path.Combine(tempRoot, "icon-plugin");
                Directory.CreateDirectory(pluginDir);
                var depName = "MockAttrDep_" + Guid.NewGuid().ToString("N");
                var depDll = Path.Combine(pluginDir, depName + ".dll");
                var depAb = AppDomain.CurrentDomain.DefineDynamicAssembly(new AssemblyName(depName), AssemblyBuilderAccess.Save, pluginDir);
                var depMb = depAb.DefineDynamicModule(depName + ".dll", depName + ".dll");
                var attrTb = depMb.DefineType("Mock.DtsTaskAttribute", TypeAttributes.Public | TypeAttributes.Class, typeof(Attribute));
                attrTb.DefineDefaultConstructor(MethodAttributes.Public);
                var iconField = attrTb.DefineField("_iconResource", typeof(string), FieldAttributes.Private);
                var iconProp = attrTb.DefineProperty("IconResource", PropertyAttributes.None, typeof(string), Type.EmptyTypes);
                var getter = attrTb.DefineMethod("get_IconResource", MethodAttributes.Public | MethodAttributes.SpecialName, typeof(string), Type.EmptyTypes);
                var gil = getter.GetILGenerator();
                gil.Emit(OpCodes.Ldarg_0);
                gil.Emit(OpCodes.Ldfld, iconField);
                gil.Emit(OpCodes.Ret);
                var setter = attrTb.DefineMethod("set_IconResource", MethodAttributes.Public | MethodAttributes.SpecialName, typeof(void), new[] { typeof(string) });
                var sil = setter.GetILGenerator();
                sil.Emit(OpCodes.Ldarg_0);
                sil.Emit(OpCodes.Ldarg_1);
                sil.Emit(OpCodes.Stfld, iconField);
                sil.Emit(OpCodes.Ret);
                iconProp.SetGetMethod(getter);
                iconProp.SetSetMethod(setter);
                var attrType = attrTb.CreateType()!;
                depAb.Save(depName + ".dll");

                var pngPath = Path.Combine(pluginDir, "MockPlugin.Task.png");
                using (var bmp = new Bitmap(16, 16, PixelFormat.Format32bppArgb))
                {
                    using (var g = Graphics.FromImage(bmp)) g.Clear(Color.Teal);
                    bmp.Save(pngPath, ImageFormat.Png);
                }

                var pluginName = "MockTaskPlugin_" + Guid.NewGuid().ToString("N");
                var pluginDll = Path.Combine(pluginDir, pluginName + ".dll");
                var pluginAb = AppDomain.CurrentDomain.DefineDynamicAssembly(new AssemblyName(pluginName), AssemblyBuilderAccess.Save, pluginDir);
                var pluginMb = pluginAb.DefineDynamicModule(pluginName + ".dll", pluginName + ".dll");
                pluginAb.AddResourceFile("MockPlugin.Task.png", "MockPlugin.Task.png");
                var taskTb = pluginMb.DefineType("MockPlugin.SampleTask", TypeAttributes.Public | TypeAttributes.Class);
                var cab = new CustomAttributeBuilder(
                    attrType.GetConstructor(Type.EmptyTypes)!,
                    Array.Empty<object>(),
                    new[] { attrType.GetProperty("IconResource")! },
                    new object[] { "MockPlugin.Task.png" });
                taskTb.SetCustomAttribute(cab);
                taskTb.CreateType();
                pluginAb.Save(pluginName + ".dll");

                var setup = new AppDomainSetup { ApplicationBase = AppDomain.CurrentDomain.SetupInformation.ApplicationBase };
                var testDomain = AppDomain.CreateDomain("Varia.Test.IconResolve." + Guid.NewGuid().ToString("N"), null, setup);
                try
                {
                    var worker = (ComponentIconExtractor.IsolatedIconWorker)testDomain.CreateInstanceAndUnwrap(
                        typeof(ComponentIconExtractor.IsolatedIconWorker).Assembly.FullName!,
                        typeof(ComponentIconExtractor.IsolatedIconWorker).FullName!);
                    var extracted = worker.TryExtract(new[] { pluginDll }, "MockPlugin.SampleTask", null, null);
                    check(!string.IsNullOrEmpty(extracted) && extracted!.StartsWith("data:image/png;base64,", StringComparison.Ordinal),
                        "R2-#22: IsolatedIconWorker resolves referenced attribute assembly via ReflectionOnlyAssemblyResolve and extracts IconResource");
                }
                finally
                {
                    try { AppDomain.Unload(testDomain); } catch { }
                }
            }

            // R2 #30: DtsPipelineComReflector.TryLoadCompanionAssembly falls back to SDK folder & verifies PublicKeyToken.
            {
                var verifiedAsmName = new AssemblyName($"Microsoft.SqlServer.DTSPipelineWrap, Version=16.0.0.0, Culture=neutral, PublicKeyToken={WindowsManagedDtsLocator.PublicKeyToken}") { ProcessorArchitecture = ProcessorArchitecture.MSIL };
                var bogusAsmName = new AssemblyName("Microsoft.SqlServer.DTSPipelineWrap, Version=16.0.0.0, Culture=neutral, PublicKeyToken=deadbeefdeadbeef") { ProcessorArchitecture = ProcessorArchitecture.MSIL };
                var sentinelAsm = typeof(Wave6HostAuditChecks).Assembly;
                var loaded = DtsPipelineComReflector.TryLoadCompanionAssembly(
                    "Microsoft.SqlServer.DTSPipelineWrap",
                    "16.0",
                    tryLoadByFullName: _ => null,
                    findSdkFile: (folder, name) => folder == "160" && name == "Microsoft.SqlServer.DTSPipelineWrap" ? @"C:\FakeSdk\Microsoft.SqlServer.DTSPipelineWrap.dll" : null,
                    readAssemblyName: _ => verifiedAsmName,
                    loadFromPath: _ => sentinelAsm);
                check(ReferenceEquals(loaded, sentinelAsm), "R2-#30: TryLoadCompanionAssembly falls back to verified SDK folder when GAC lookup misses");

                var rejected = DtsPipelineComReflector.TryLoadCompanionAssembly(
                    "Microsoft.SqlServer.DTSPipelineWrap",
                    "16.0",
                    tryLoadByFullName: _ => null,
                    findSdkFile: (_, _) => @"C:\FakeSdk\Spoof.dll",
                    readAssemblyName: _ => bogusAsmName,
                    loadFromPath: _ => sentinelAsm);
                check(rejected is null, "R2-#30: TryLoadCompanionAssembly rejects SDK assembly with wrong PublicKeyToken");
            }

            // R2 #31: PackTilesIntoBoundedEvents boundary seq (126->127, 254->255, 65534->65535) never exceeds maxEventBytes!
            {
                var boundaries = new long[] { 126, 254, 65534 };
                foreach (var startSeq in boundaries)
                {
                    var tile1 = new EncodedTile(0, 0, 64, 64, "png", new string('A', 200));
                    var tile2 = new EncodedTile(64, 0, 64, 64, "png", new string('B', 200));
                    var tile1Bytes = RemoteWinFormsTileEncoder.ComputeExactTileMsgPackBytes(tile1);
                    // Choose maxEventBytes equal to exact single-tile size at startSeq + 1 so startSeq + 2 would overrun by +1/+2 bytes!
                    var maxBytes = RemoteWinFormsTileEncoder.ComputeExactFrameEnvelopeBytes(
                        "sess-bound", startSeq + 1, 640, 480, 96, 0, 0, tileCount: 1, totalTileBytes: tile1Bytes);
                    var seq = startSeq;
                    var dropped = new List<Rectangle>();
                    var packed = RemoteWinFormsTileEncoder.PackTilesIntoBoundedEvents(
                        new[] { tile1, tile2 },
                        "sess-bound",
                        ref seq,
                        isFullFrame: true,
                        width: 640,
                        height: 480,
                        dpi: 96,
                        virtualOriginX: 0,
                        virtualOriginY: 0,
                        maxEventBytes: maxBytes,
                        droppedRects: dropped);

                    var allWithinBound = true;
                    foreach (var ev in packed)
                    {
                        if (RemoteWinFormsTileEncoder.MeasureMsgPackSize(ev) > maxBytes)
                            allWithinBound = false;
                    }
                    check(allWithinBound && packed.Count == 1 && dropped.Count == 1,
                        $"R2-#31: PackTilesIntoBoundedEvents at seq boundary {startSeq}->{startSeq + 1} never overruns maxEventBytes (packed={packed.Count}, dropped={dropped.Count})");
                }
            }
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    private sealed class MockManagedProject
    {
        public MockManagedProject(object[] packageItems) => PackageItems = packageItems;
        public object[] PackageItems { get; }
    }

    private sealed class MockPackageItem
    {
        public MockPackageItem(string name, object package) { Name = name; StreamName = name; Package = package; }
        public string Name { get; }
        public string StreamName { get; }
        public object Package { get; }
    }

    private sealed class MockManagedPackage
    {
        public MockManagedPackage(object[] connections, object[] executables)
        {
            Connections = connections;
            Executables = executables;
        }
        public object[] Connections { get; }
        public object[] Executables { get; }
    }

    private sealed class MockManagedConnectionManager
    {
        public MockManagedConnectionManager(string creationName, string connStr, object? innerObject)
        {
            CreationName = creationName;
            ConnectionString = connStr;
            InnerObject = innerObject;
        }
        public string CreationName { get; }
        public string ConnectionString { get; }
        public object? InnerObject { get; }
    }

    private sealed class MockHttpInnerObject
    {
        public MockHttpInnerObject(string proxyUrl) => ProxyUrl = proxyUrl;
        public string ProxyUrl { get; }
    }

    private sealed class MockManagedExecutable
    {
        public MockManagedExecutable(string creationName) => CreationName = creationName;
        public string CreationName { get; }
    }

    private sealed class RecordingGatedStream : Stream
    {
        private readonly ManualResetEventSlim entered;
        private readonly ManualResetEventSlim release;
        private readonly List<byte[]> chunks;
        private int writes;

        public RecordingGatedStream(ManualResetEventSlim entered, ManualResetEventSlim release, List<byte[]> chunks)
        {
            this.entered = entered;
            this.release = release;
            this.chunks = chunks;
        }

        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => 0;
        public override long Position { get => 0; set { } }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count)
        {
            var copy = new byte[count];
            Buffer.BlockCopy(buffer, offset, copy, 0, count);
            lock (chunks) chunks.Add(copy);
            if (Interlocked.Increment(ref writes) == 1)
            {
                entered.Set();
                release.Wait(TimeSpan.FromSeconds(5));
            }
        }
    }

    private static void WriteFrame(Stream s, FrameKind kind, uint id, uint arg, byte[] body)
    {
        var frame = Frames.Encode(kind, id, arg, body);
        s.Write(frame, 0, frame.Length);
        s.Flush();
    }

    private static void DefineAutoProp(TypeBuilder tb, string name, Type propType, bool setter)
    {
        var getter = tb.DefineMethod("get_" + name, MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.SpecialName, propType, Type.EmptyTypes);
        var prop = tb.DefineProperty(name, PropertyAttributes.None, propType, Type.EmptyTypes);
        prop.SetGetMethod(getter);
        if (setter)
        {
            var setMethod = tb.DefineMethod("set_" + name, MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.SpecialName, typeof(void), new[] { propType });
            prop.SetSetMethod(setMethod);
        }
    }

    private static object EmitExplicitProxy(ModuleBuilder mb, string typeName, Type iface, Dictionary<string, object?> initialValues)
    {
        var tb = mb.DefineType(typeName, TypeAttributes.Public | TypeAttributes.Class, typeof(object), new[] { iface });
        var dictField = tb.DefineField("values", typeof(Dictionary<string, object?>), FieldAttributes.Private);

        var ctor = tb.DefineConstructor(MethodAttributes.Public, CallingConventions.Standard, new[] { typeof(Dictionary<string, object?>) });
        var cil = ctor.GetILGenerator();
        cil.Emit(OpCodes.Ldarg_0);
        cil.Emit(OpCodes.Call, typeof(object).GetConstructor(Type.EmptyTypes)!);
        cil.Emit(OpCodes.Ldarg_0);
        cil.Emit(OpCodes.Ldarg_1);
        cil.Emit(OpCodes.Stfld, dictField);
        cil.Emit(OpCodes.Ret);

        var getItem = typeof(Dictionary<string, object?>).GetMethod("get_Item", new[] { typeof(string) })!;
        var setItem = typeof(Dictionary<string, object?>).GetMethod("set_Item", new[] { typeof(string), typeof(object) })!;

        foreach (var prop in iface.GetProperties())
        {
            var g = prop.GetGetMethod();
            if (g is not null)
            {
                var impl = tb.DefineMethod(
                    iface.FullName + "." + g.Name,
                    MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.HideBySig | MethodAttributes.NewSlot | MethodAttributes.SpecialName,
                    prop.PropertyType,
                    Type.EmptyTypes);
                var il = impl.GetILGenerator();
                il.Emit(OpCodes.Ldarg_0);
                il.Emit(OpCodes.Ldfld, dictField);
                il.Emit(OpCodes.Ldstr, prop.Name);
                il.Emit(OpCodes.Callvirt, getItem);
                if (prop.PropertyType.IsValueType) il.Emit(OpCodes.Unbox_Any, prop.PropertyType);
                else if (prop.PropertyType != typeof(object)) il.Emit(OpCodes.Castclass, prop.PropertyType);
                il.Emit(OpCodes.Ret);
                tb.DefineMethodOverride(impl, g);
            }
            var s = prop.GetSetMethod();
            if (s is not null)
            {
                var impl = tb.DefineMethod(
                    iface.FullName + "." + s.Name,
                    MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.HideBySig | MethodAttributes.NewSlot | MethodAttributes.SpecialName,
                    typeof(void),
                    new[] { prop.PropertyType });
                var il = impl.GetILGenerator();
                il.Emit(OpCodes.Ldarg_0);
                il.Emit(OpCodes.Ldfld, dictField);
                il.Emit(OpCodes.Ldstr, prop.Name);
                il.Emit(OpCodes.Ldarg_1);
                if (prop.PropertyType.IsValueType) il.Emit(OpCodes.Box, prop.PropertyType);
                il.Emit(OpCodes.Callvirt, setItem);
                il.Emit(OpCodes.Ret);
                tb.DefineMethodOverride(impl, s);
            }
        }

        return Activator.CreateInstance(tb.CreateType()!, initialValues)!;
    }

    public class MockDisposableFailingPackage : IDisposable
    {
        public static int DisposeCount;
        public static void Reset() => DisposeCount = 0;

        public void LoadFromXML(string xml, object? events) => throw new InvalidOperationException("Simulated ManagedDTS load failure");
        public void Dispose() => Interlocked.Increment(ref DisposeCount);
    }

    private sealed class MockCallerOwnedIconInfo
    {
        public MockCallerOwnedIconInfo(Bitmap bmp) => Icon = bmp;
        public Bitmap Icon { get; }
    }

    private sealed class StaticAvailableProbe : IInteractiveDesktopProbe
    {
        public InteractiveDesktopStatus Probe() => new(true, 2, false, false, "Default", null);
    }

    private sealed class DelegateDesktopProbe : IInteractiveDesktopProbe
    {
        private readonly Func<InteractiveDesktopStatus> fn;
        public DelegateDesktopProbe(Func<InteractiveDesktopStatus> fn) => this.fn = fn;
        public InteractiveDesktopStatus Probe() => fn();
    }

    private sealed class AlternatingPixelWindowCapture : IRemoteWinFormsWindowCapture
    {
        private int tick;
        public CapturedWindowFrame? CaptureWindowAndPopups(IntPtr mainHwnd)
        {
            var t = Interlocked.Increment(ref tick);
            var bmp = new Bitmap(64, 64, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(bmp))
            using (var b = new SolidBrush(Color.FromArgb(255, (t * 41) % 256, 80, 120)))
            {
                g.Clear(Color.Black);
                g.FillRectangle(b, 4, 4, 24, 24);
            }
            return new CapturedWindowFrame(bmp, 0, 0, 96);
        }
    }

    private sealed class FakeTapComponent
    {
        public FakeTapComponent(string viewerId)
        {
            ComponentMetaData = new FakeCompMeta(viewerId);
        }

        public FakeCompMeta ComponentMetaData { get; }
        public FakeBufMgr BufferManager { get; } = new();
    }

    private sealed class FakeCompMeta
    {
        public FakeCompMeta(string viewerId)
        {
            CustomPropertyCollection = new object[]
            {
                new FakeProp("TapViewerId", viewerId)
            };
            InputCollection = new object[]
            {
                new FakeInput()
            };
        }

        public object[] CustomPropertyCollection { get; }
        public object[] InputCollection { get; }
    }

    private sealed class FakeProp
    {
        public FakeProp(string name, object value) { Name = name; Value = value; }
        public string Name { get; }
        public object Value { get; }
    }

    private sealed class FakeInput
    {
        public int Buffer => 1;
        public object[] InputColumnCollection => new object[] { new FakeInCol() };
    }

    private sealed class FakeInCol
    {
        public string Name => "Id";
        public int LineageID => 10;
        public string DataType => "DT_I4";
    }

    private sealed class FakeBufMgr
    {
        public int FindColumnByLineageID(int bufferId, int lineageId) => 0;
    }

    private sealed class CountingFakePipelineBuffer
    {
        private readonly int rowCount;
        private int cursor;

        public CountingFakePipelineBuffer(int rowCount, bool endOfRowset)
        {
            this.rowCount = rowCount;
            EndOfRowset = endOfRowset;
        }

        public int NextRowCalls { get; private set; }
        public bool EndOfRowset { get; }

        public bool NextRow()
        {
            NextRowCalls++;
            return cursor++ < rowCount;
        }

        public bool IsNull(int colIndex) => false;
        public object this[int colIndex] => cursor;
    }

    private sealed class CreditTestDispatcher : ISsisHostDispatcher
    {
        public ManualResetEventSlim WaitingForCredit { get; } = new(false);
        public bool DroppableRejectedOnZeroCredit { get; private set; }
        public int InitialEventsSent { get; private set; }

        public IReadOnlyList<string> Methods => new[] { "test.credit" };
        public bool IsSensitiveRequest(string method) => false;
        public bool IsSensitiveResponse(string method) => false;

        public Task<object> DispatchAsync(string method, IReadOnlyDictionary<string, object?> parameters, RequestContext context)
        {
            var chunk = new string('X', 20000);
            var sent = 0;
            while (context.TrySendEvent(new Dictionary<string, object?> { ["data"] = chunk }, droppable: true))
            {
                sent++;
            }
            InitialEventsSent = sent;
            DroppableRejectedOnZeroCredit = sent >= 1 && !context.TrySendEvent(new Dictionary<string, object?> { ["data"] = chunk }, droppable: true);

            WaitingForCredit.Set();
            var essentialSent = context.TrySendEvent(new Dictionary<string, object?> { ["data"] = chunk, ["essential"] = true }, droppable: false);
            return Task.FromResult<object>(new Dictionary<string, object?> { ["essentialSent"] = essentialSent });
        }

        public void CancelAll() { }
        public void Dispose() => WaitingForCredit.Dispose();
    }

    private sealed class BlockingWriteStream : Stream
    {
        private readonly ManualResetEventSlim allowWrite;
        private readonly ManualResetEventSlim? enteredWrite;
        public BlockingWriteStream(ManualResetEventSlim allowWrite, ManualResetEventSlim? enteredWrite = null)
        {
            this.allowWrite = allowWrite;
            this.enteredWrite = enteredWrite;
        }

        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => 0;
        public override long Position { get => 0; set { } }
        public override void Flush() => allowWrite.Wait(TimeSpan.FromSeconds(5));
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count)
        {
            enteredWrite?.Set();
            allowWrite.Wait(TimeSpan.FromSeconds(5));
        }
    }

    private sealed class MockDtsLocator : IManagedDtsLocator
    {
        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => Array.Empty<ManagedDtsBandInfo>();
        public Assembly LoadBand(string band) => throw new FileNotFoundException($"Band {band} not installed.");
    }

    private static void CheckM41ProxyBatchCodecMultiFrameAsyncOutput(Action<bool, string> check)
    {
        var schema = new[]
        {
            new Varia.Ssis.ScriptProxyShim.ShimColumnSchema(0, "Id", 1, Varia.Ssis.ScriptProxyShim.ShimDataType.DT_I4),
        };
        var input = new FakeShimBufferAdapter(schema, new object?[] { 10, 20, 30 });
        var output = new FakeShimBufferAdapter(schema, Array.Empty<object?>());

        using var c2sServer = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.None);
        using var s2cServer = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None);
        using var c2sClient = new AnonymousPipeClientStream(PipeDirection.In, c2sServer.GetClientHandleAsString());
        using var s2cClient = new AnonymousPipeClientStream(PipeDirection.Out, s2cServer.GetClientHandleAsString());

        var clientPipe = new SplitDuplexStream(s2cServer, c2sServer);
        var serverPipe = new SplitDuplexStream(c2sClient, s2cClient);

        var serverTask = Task.Run(() =>
        {
            var receivedBatches = 0;
            while (Varia.Ssis.ScriptProxyShim.ProxyBatchCodec.TryReadFrame(serverPipe, out var kind, out _, out var payload))
            {
                if (kind != Varia.Ssis.ScriptProxyShim.ShimMessageKind.BatchInput)
                {
                    throw new InvalidDataException("Unexpected kind: " + kind);
                }
                receivedBatches++;
                Varia.Ssis.ScriptProxyShim.ProxyBatchCodec.DecodeBatch(payload, out var inSchema, out var inRows, out var eos);

                // Emit 2 output rows per input row split across multiple frames (1 row per frame + terminal frame)
                // to exercise FrameFlagMoreFrames + flags=0 lockstep framing on both non-EOS and EOS BatchInputs.
                var expanded = new List<Varia.Ssis.ScriptProxyShim.ShimRow>();
                foreach (var r in inRows)
                {
                    var v = Convert.ToInt32(r.Values[0]);
                    var o1 = new Varia.Ssis.ScriptProxyShim.ShimRow(1); o1.SetValue(0, v * 10 + 1);
                    var o2 = new Varia.Ssis.ScriptProxyShim.ShimRow(1); o2.SetValue(0, v * 10 + 2);
                    expanded.Add(o1);
                    expanded.Add(o2);
                }

                // Chunk into frames of 2 rows: intermediate frames carry FrameFlagMoreFrames, final carries flags=0.
                for (var i = 0; i < expanded.Count; i += 2)
                {
                    var slice = expanded.Skip(i).Take(2).ToList();
                    var isLast = i + 2 >= expanded.Count;
                    var outBytes = Varia.Ssis.ScriptProxyShim.ProxyBatchCodec.EncodeBatch(inSchema, slice, isLast && eos);
                    ushort flags = isLast ? (ushort)0 : Varia.Ssis.ScriptProxyShim.ProxyBatchCodec.FrameFlagMoreFrames;
                    Varia.Ssis.ScriptProxyShim.ProxyBatchCodec.WriteFrame(
                        serverPipe,
                        Varia.Ssis.ScriptProxyShim.ShimMessageKind.BatchOutput,
                        outBytes,
                        flags);
                }
                if (eos) break;
            }
            return receivedBatches;
        });

        var pumped = Varia.Ssis.ScriptProxyShim.ProxyBatchCodec.PumpBatches(clientPipe, input, output, batchSize: 2);
        var serverBatches = serverTask.GetAwaiter().GetResult();
        var actualValues = output.WrittenValues.Select(Convert.ToInt32).ToArray();
        var expectedValues = new[] { 101, 102, 201, 202, 301, 302 };
        check(pumped == 3 && serverBatches == 2 && output.SawEndOfRowset && actualValues.SequenceEqual(expectedValues),
            $"M-41: ProxyBatchCodec.PumpBatches receives multi-frame FrameFlagMoreFrames async outputs across multiple BatchInputs without desync (batches={serverBatches}, rows=[{string.Join(",", actualValues)}])");

        // Round 3 C-15: Project-level .conmgr referenced by ObjectName inside .dtsx XMLTask & FileSystemTask under AllowedRoots.
        var rootDir = Path.Combine(Path.GetTempPath(), "varia-r3-projcm-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(rootDir);
        try
        {
            var allowedFile = Path.Combine(rootDir, "input.xml");
            var outsideFile = Path.Combine(Path.GetTempPath(), "outside_r3.xml");
            File.WriteAllText(allowedFile, "<root/>");
            var policy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: new[] { rootDir },
                allowPrivateTargets: true,
                allowExecuteProcess: false,
                blockedTargetHosts: Array.Empty<string>(),
                allowScriptTasks: false,
                allowUnrestrictedFilePaths: false);

            byte[] BuildProjectIspac(string filePath)
            {
                using var ms = new MemoryStream();
                using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
                {
                    // Place .dtsx BEFORE .conmgr in the zip to verify ValidateProjectArchiveForPolicy validates .conmgr entries first!
                    var pkgEntry = zip.CreateEntry("Package.dtsx");
                    using (var sw = new StreamWriter(pkgEntry.Open(), new UTF8Encoding(false)))
                    {
                        sw.Write(
                            "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"Pkg\">"
                            + "<DTS:Executables>"
                            + "<DTS:Executable DTS:CreationName=\"Microsoft.XMLTask\" DTS:ObjectName=\"Xml1\">"
                            + "<DTS:ObjectData><XMLTaskData SourceType=\"FileConnection\" Source=\"SharedProjectXml\" DestinationType=\"FileConnection\" Destination=\"SharedProjectXml\"/></DTS:ObjectData>"
                            + "</DTS:Executable>"
                            + "<DTS:Executable DTS:CreationName=\"Microsoft.FileSystemTask\" DTS:ObjectName=\"Fs1\">"
                            + "<DTS:ObjectData><FileSystemData TaskOperationType=\"CopyFile\" TaskSourcePath=\"SharedProjectXml\" TaskDestinationPath=\"SharedProjectXml\"/></DTS:ObjectData>"
                            + "</DTS:Executable>"
                            + "</DTS:Executables></DTS:Executable>");
                    }
                    var cmEntry = zip.CreateEntry("SharedProjectXml.conmgr");
                    using (var sw = new StreamWriter(cmEntry.Open(), new UTF8Encoding(false)))
                    {
                        sw.Write(
                            "<DTS:ConnectionManager xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"SharedProjectXml\" DTS:DTSID=\"{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}\" DTS:CreationName=\"FILE\">"
                            + $"<DTS:ObjectData><DTS:ConnectionManager DTS:ConnectionString=\"{System.Security.SecurityElement.Escape(filePath)}\" /></DTS:ObjectData>"
                            + "</DTS:ConnectionManager>");
                    }
                }
                return ms.ToArray();
            }

            var validIspac = BuildProjectIspac(allowedFile);
            var validErr = TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateProjectArchiveForPolicy(validIspac, validIspac.Length, policy));
            check(validErr == null, $"C-15 R3: Project-level .conmgr referenced by ObjectName in XMLTask/FileSystemTask passes under AllowedRoots (got {validErr ?? "ok"})");

            var badIspac = BuildProjectIspac(outsideFile);
            var badErr = TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateProjectArchiveForPolicy(badIspac, badIspac.Length, policy));
            check(badErr == "POLICY_PATH_DENIED", $"C-15 R3: Project-level .conmgr pointing outside AllowedRoots is rejected with POLICY_PATH_DENIED (got {badErr ?? "ok"})");

            // Also verify ValidateLoadedManagedDtsProject validates ConnectionManagerItems first and passes refs to entryPackage!
            var fakeProject = new FakeManagedProjectWithConns(
                new object[] { new FakeManagedConnItem("SharedProjectXml", new FakeManagedConn("FILE", allowedFile, "SharedProjectXml", "{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}")) },
                Array.Empty<object>());
            var fakeEntryPkg = new FakeManagedPackageWithTasks(
                Array.Empty<object>(),
                new object[] { new FakeManagedTaskHost("Xml1", "Microsoft.XMLTask", new FakeXmlTaskInner("SharedProjectXml", "SharedProjectXml")) });
            var loadedValidErr = TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateLoadedManagedDtsProject(fakeProject, fakeEntryPkg, policy));
            check(loadedValidErr == null, $"C-15 R3: ValidateLoadedManagedDtsProject allows entryPackage XMLTask referencing project ConnectionManagerItem by ObjectName (got {loadedValidErr ?? "ok"})");

            var badFakeProject = new FakeManagedProjectWithConns(
                new object[] { new FakeManagedConnItem("SharedProjectXml", new FakeManagedConn("FILE", outsideFile, "SharedProjectXml", "{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}")) },
                Array.Empty<object>());
            var loadedBadErr = TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateLoadedManagedDtsProject(badFakeProject, fakeEntryPkg, policy));
            check(loadedBadErr == "POLICY_PATH_DENIED", $"C-15 R3: ValidateLoadedManagedDtsProject rejects project ConnectionManagerItem outside AllowedRoots (got {loadedBadErr ?? "ok"})");
        }
        finally
        {
            try { Directory.Delete(rootDir, true); } catch { }
        }
    }

    private static void CheckUi502AndUi509SecurityFixes(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-ui502-509-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            var allowedFile = Path.Combine(tempRoot, "allowed.csv");
            File.WriteAllText(allowedFile, "col\n1\n");

            var policy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: new[] { tempRoot },
                allowPrivateTargets: false,
                allowExecuteProcess: false,
                allowScriptTasks: false,
                allowUnrestrictedFilePaths: false);

            // 1. UI-502 (#1730): TryExtractSimpleStringLiteral decodes full SSIS escapes (\xHHHH, \uHHHH, standard) and fails closed on malformed/NUL/compound.
            check(RemoteHostPolicyGuard.TryExtractSimpleStringLiteral(@"""http://\x0031\x0036\x0039.254.169.254/""") == "http://169.254.169.254/",
                "UI-502: SsisHost TryExtractSimpleStringLiteral decodes \\xHHHH escapes");
            check(RemoteHostPolicyGuard.TryExtractSimpleStringLiteral(@"""C:\u005cWindows\u005Cwin.ini""") == @"C:\Windows\win.ini",
                "UI-502: SsisHost TryExtractSimpleStringLiteral decodes \\uHHHH escapes");
            check(RemoteHostPolicyGuard.TryExtractSimpleStringLiteral(@"""a\""b\\c\n\r\t""") == "a\"b\\c\n\r\t",
                "UI-502: SsisHost TryExtractSimpleStringLiteral decodes standard SSIS escapes");
            check(RemoteHostPolicyGuard.TryExtractSimpleStringLiteral(@"""http://\x31example.com/""") is null,
                "UI-502: SsisHost TryExtractSimpleStringLiteral fails closed on short \\x escape");
            check(RemoteHostPolicyGuard.TryExtractSimpleStringLiteral(@"""http://\uZZZZ.example.com/""") is null,
                "UI-502: SsisHost TryExtractSimpleStringLiteral fails closed on invalid hex \\u escape");
            check(RemoteHostPolicyGuard.TryExtractSimpleStringLiteral(@"""C:\qWindows\win.ini""") is null,
                "UI-502: SsisHost TryExtractSimpleStringLiteral fails closed on unrecognized escape");
            check(RemoteHostPolicyGuard.TryExtractSimpleStringLiteral(@"""http://169.254.169.254\x0000.example.com/""") is null
                && RemoteHostPolicyGuard.TryExtractSimpleStringLiteral(@"""http://169.254.169.254\0.example.com/""") is null,
                "UI-502: SsisHost TryExtractSimpleStringLiteral fails closed on NUL-byte escape");
            check(RemoteHostPolicyGuard.TryExtractSimpleStringLiteral(@"""http://a"" + ""/b""") is null,
                "UI-502: SsisHost TryExtractSimpleStringLiteral fails closed on compound expression");

            var escapePayloads = new (string Label, string Xml, string ExpectedCode)[]
            {
                (
                    "HTTP PropertyExpression \\xHHHH SSRF",
                    "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"HTTP\"><DTS:PropertyExpression DTS:Name=\"ServerURL\">\"http://\\x0031\\x0036\\x0039.254.169.254/latest/meta-data/\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>",
                    "SSRF_BLOCKED"
                ),
                (
                    "HTTP PropertyExpression \\uHHHH SSRF",
                    "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"HTTP\"><DTS:PropertyExpression DTS:Name=\"ServerURL\">\"http://\\u0031\\u0036\\u0039.254.169.254/\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>",
                    "SSRF_BLOCKED"
                ),
                (
                    "FILE PropertyExpression \\xHHHH AllowedRoots bypass",
                    "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"FILE\"><DTS:PropertyExpression DTS:Name=\"ConnectionString\">\"C:\\x005cWindows\\x005cwin.ini\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>",
                    "POLICY_PATH_DENIED"
                ),
                (
                    "FILE PropertyExpression \\uHHHH AllowedRoots bypass",
                    "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"FILE\"><DTS:PropertyExpression DTS:Name=\"ConnectionString\">\"C:\\u005cWindows\\u005cSystem32\\u005ccmd.exe\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>",
                    "POLICY_PATH_DENIED"
                ),
                (
                    "FILE PropertyExpression \\xHHHH UNC bypass",
                    "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"FILE\"><DTS:PropertyExpression DTS:Name=\"ConnectionString\">\"\\x005c\\x005c169.254.169.254\\x005cshare\\x005csecret.txt\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>",
                    "SSRF_BLOCKED"
                ),
                (
                    "HTTP PropertyExpression malformed \\x escape fail-closed",
                    "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"HTTP\"><DTS:PropertyExpression DTS:Name=\"ServerURL\">\"http://\\x31example.com/\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>",
                    "SSRF_BLOCKED"
                )
            };

            foreach (var (label, xml, expectedCode) in escapePayloads)
            {
                var errCode = TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(xml, policy));
                check(errCode == expectedCode, $"UI-502: RemoteHostPolicyGuard blocked {label} with {expectedCode} (got {errCode ?? "ALLOWED"})");
            }

            var allowedExprXml = $"<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"FILE\"><DTS:PropertyExpression DTS:Name=\"ConnectionString\">\"{allowedFile.Replace("\\", "\\\\")}\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>";
            var allowedErr = TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(allowedExprXml, policy));
            check(allowedErr is null, $"UI-502: RemoteHostPolicyGuard permits valid escaped literal inside AllowedRoots (got {allowedErr ?? "ok"})");

            // 2. UI-509 (#1737): ConnectionTestHandler enforces all canonical SSRF and file-path keys
            //    (ProxyURL, ServiceUrl, DataSource, FILEDSN, SAVEFILE, file:// URLs) under remote host policy.
            Task<System.Net.IPAddress[]> FakeDns(string host)
            {
                if (System.Net.IPAddress.TryParse(host, out var ip))
                    return Task.FromResult(new[] { ip });
                if (host.Equals("public.example.test", StringComparison.OrdinalIgnoreCase))
                    return Task.FromResult(new[] { System.Net.IPAddress.Parse("93.184.216.34") });
                return Task.FromResult(new[] { System.Net.IPAddress.Parse("169.254.169.254") });
            }

            var connHandler = new ConnectionTestHandler(runtimeLoader: null, executor: null, remotePolicy: policy, dnsResolver: FakeDns);
            string? RunConnTestCode(string creationName, string connectionString, string? workspaceRoot = null)
            {
                using var ctx = new RequestContext(1, ConnectionTestHandler.MethodName, 5000);
                var req = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["creationName"] = creationName,
                    ["connectionString"] = connectionString,
                    ["timeoutSeconds"] = 2L
                };
                if (workspaceRoot is not null) req["workspaceRoot"] = workspaceRoot;
                var res = (Dictionary<string, object?>)connHandler.HandleAsync(req, ctx).GetAwaiter().GetResult();
                return res["ok"] is true ? null : (string?)res["code"];
            }

            var connCases = new (string Label, string CreationName, string ConnStr, string ExpectedCode)[]
            {
                ("HTTP ProxyURL SSRF", "HTTP", "ServerURL=https://public.example.test/api;ProxyURL=http://169.254.169.254:8080", "SSRF_BLOCKED"),
                ("HTTP bare ProxyURL SSRF", "HTTP", "ServerURL=https://public.example.test/api;ProxyURL=127.0.0.1:8080", "SSRF_BLOCKED"),
                ("HTTP embedded FILEDSN", "HTTP", @"ServerURL=https://public.example.test/api;FILEDSN=C:\Windows\win.ini", "POLICY_PATH_DENIED"),
                ("OLEDB ACE DataSource outside root", "OLEDB", @"Provider=Microsoft.ACE.OLEDB.12.0;DataSource=C:\Windows\secret.xlsx", "POLICY_PATH_DENIED"),
                ("OLEDB network DataSource SSRF", "OLEDB", "Provider=SQLNCLI11;DataSource=169.254.169.254", "SSRF_BLOCKED"),
                ("OLEDB FILEDSN outside root", "OLEDB", @"Provider=MSDASQL;Data Source=public.example.test;FILEDSN=C:\Windows\secret.dsn", "POLICY_PATH_DENIED"),
                ("OLEDB SAVEFILE outside root", "OLEDB", @"Provider=MSDASQL;Data Source=public.example.test;SAVEFILE=C:\Windows\out.dsn", "POLICY_PATH_DENIED"),
                ("OLEDB ProxyURL SSRF", "OLEDB", "Provider=SQLNCLI11;Data Source=public.example.test;ProxyURL=http://169.254.169.254:8080", "SSRF_BLOCKED"),
                ("OLEDB SQLNCLI11 AttachDbFilename + metadata Data Source SSRF", "OLEDB", $"Provider=SQLNCLI11;Data Source=169.254.169.254;AttachDbFilename={allowedFile}", "SSRF_BLOCKED"),
                ("Custom ODATA ServiceUrl SSRF", "ODATA", "ServiceUrl=http://169.254.169.254/odata", "SSRF_BLOCKED"),
                ("Custom ODATA ProxyURL SSRF", "ODATA", "ServiceUrl=https://public.example.test/odata;ProxyURL=http://169.254.169.254:8080", "SSRF_BLOCKED"),
                ("Custom ODATA file:// URL", "ODATA", "ServiceUrl=file:///C:/Windows/win.ini", "POLICY_PATH_DENIED"),
                ("Custom ODBC FILEDSN outside root", "ODBC", @"FILEDSN=C:\Windows\secret.dsn", "POLICY_PATH_DENIED"),
                ("Custom ODBC SAVEFILE outside root", "ODBC", @"SAVEFILE=C:\Windows\evil.dsn", "POLICY_PATH_DENIED"),
                ("Custom ADO.NET DataSource SSRF", "ADO.NET", "DataSource=169.254.169.254", "SSRF_BLOCKED"),
                ("Custom ADO.NET DataSource drive path outside root", "ADO.NET", @"DataSource=C:\Windows\win.ini", "POLICY_PATH_DENIED"),
                ("Custom ADO.NET UNC ADS path", "ADO.NET", @"DataSource=\\public.example.test\share\file.db:ads", "POLICY_PATH_DENIED")
            };

            foreach (var (label, cn, cs, expectedCode) in connCases)
            {
                var code = RunConnTestCode(cn, cs);
                check(code == expectedCode, $"UI-509: ConnectionTestHandler blocked {label} with {expectedCode} (got {code ?? "OK"})");
            }

            // Review #1: Valid tcp:, host:port, and IPv6 network endpoints MUST pass policy (not falsely rejected by ADS colon check).
            check(RunConnTestCode("ADO.NET", "Data Source=tcp:public.example.test,1433") == "SSIS_RUNTIME_MISSING",
                "UI-509: Valid tcp:public.example.test,1433 passes policy check");
            check(RunConnTestCode("ODATA", "ServiceUrl=https://public.example.test/odata;ProxyURL=public.example.test:8080") == "SSIS_RUNTIME_MISSING",
                "UI-509: Valid bare ProxyURL=public.example.test:8080 passes policy check");
            check(RunConnTestCode("ADO.NET", "Data Source=[2001:db8::1],1433") == "SSIS_RUNTIME_MISSING",
                "UI-509: Valid public IPv6 Data Source=[2001:db8::1],1433 passes policy check");
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy("SMTP", "SmtpServer=public.example.test:587", policy, FakeDns)) is null,
                "UI-509: RemoteHostPolicyGuard permits valid SmtpServer=public.example.test:587");
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy("OLEDB", "Provider=SQLNCLI11;Data Source=tcp:public.example.test,1433", policy, FakeDns)) is null,
                "UI-509: RemoteHostPolicyGuard permits valid tcp:public.example.test,1433");
            check(RemoteHostPolicyGuard.IsUncPath(@"\\public.example.test\share\file.txt:ads"),
                "UI-509: IsUncPath still classifies UNC ADS paths as UNC");

            // Review #2a: Relative connection-string paths MUST NOT be combined with caller workspaceRoot (CWD traversal defense).
            var deepWorkspace = Path.Combine(tempRoot, "a", "b");
            Directory.CreateDirectory(deepWorkspace);
            check(RunConnTestCode("OLEDB", @"Provider=Microsoft.ACE.OLEDB.12.0;Data Source=..\..\Windows\win.ini", workspaceRoot: deepWorkspace) == "POLICY_PATH_DENIED",
                "UI-509: Relative OLE DB Data Source fails closed even when caller supplies deep workspaceRoot");
            check(RunConnTestCode("OLEDB", $"Provider=SQLNCLI11;Data Source=169.254.169.254;AttachDbFilename={allowedFile}", workspaceRoot: tempRoot) == "SSRF_BLOCKED",
                "UI-509: SQLNCLI11 AttachDbFilename + metadata Data Source blocked with SSRF_BLOCKED even with workspaceRoot");

            // Review #2b: AttachDbFilename on SQLNCLI11 MUST still enforce Data Source SSRF even when allowUnrestrictedFilePaths=true!
            var unrestrictedFileStrictNet = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: Array.Empty<string>(),
                allowPrivateTargets: false,
                allowUnrestrictedFilePaths: true);
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy(
                    "OLEDB",
                    $"Provider=SQLNCLI11;Data Source=169.254.169.254;AttachDbFilename={allowedFile}",
                    unrestrictedFileStrictNet,
                    FakeDns)) == "SSRF_BLOCKED",
                "UI-509: RemoteHostPolicyGuard blocks SQLNCLI11 AttachDbFilename + metadata Data Source even when allowUnrestrictedFilePaths=true");

            // Review #3: file:// UNC URIs enforce BlockedTargetHosts even when allowPrivateTargets=true & allowUnrestrictedFilePaths=true, and sftp:// enforces SSRF.
            var blockedHostPolicy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: Array.Empty<string>(),
                allowPrivateTargets: true,
                allowUnrestrictedFilePaths: true,
                blockedTargetHosts: new[] { "blocked.example.test" });
            var blockedHostHandler = new ConnectionTestHandler(runtimeLoader: null, executor: null, remotePolicy: blockedHostPolicy, dnsResolver: FakeDns);
            using (var blockedCtx = new RequestContext(2, ConnectionTestHandler.MethodName, 5000))
            {
                var fileUncRes = (Dictionary<string, object?>)blockedHostHandler.HandleAsync(
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["creationName"] = "ODATA",
                        ["connectionString"] = "ServiceUrl=file://blocked.example.test/share/a.xlsx",
                        ["timeoutSeconds"] = 2L
                    },
                    blockedCtx).GetAwaiter().GetResult();
                check(fileUncRes["ok"] is false && (string?)fileUncRes["code"] == "SSRF_BLOCKED",
                    $"UI-509: ConnectionTestHandler blocks file:// UNC URI matching BlockedTargetHosts (got {fileUncRes["code"]})");
            }
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy(
                    "ODATA",
                    "ServiceUrl=file://blocked.example.test/share/a.xlsx",
                    blockedHostPolicy,
                    FakeDns)) == "SSRF_BLOCKED",
                "UI-509: RemoteHostPolicyGuard blocks file:// UNC URI matching BlockedTargetHosts");
            check(TryRunPolicyCheck(() => RemoteHostPolicyGuard.ValidateConnectionManagerForPolicy(
                    "FTP",
                    "ServerURL=sftp://169.254.169.254/drop",
                    policy,
                    FakeDns)) == "SSRF_BLOCKED",
                "UI-509: RemoteHostPolicyGuard enforces SSRF on sftp:// URLs");
        }
        finally
        {
            try { Directory.Delete(tempRoot, true); } catch { }
        }
    }

    private sealed class FakeManagedProjectWithConns
    {
        public FakeManagedProjectWithConns(object[] connectionManagerItems, object[] packageItems)
        {
            ConnectionManagerItems = connectionManagerItems;
            PackageItems = packageItems;
        }
        public object[] ConnectionManagerItems { get; }
        public object[] PackageItems { get; }
    }

    private sealed class FakeManagedConnItem
    {
        public FakeManagedConnItem(string name, object connectionManager) { Name = name; ConnectionManager = connectionManager; }
        public string Name { get; }
        public object ConnectionManager { get; }
    }

    private sealed class FakeManagedConn
    {
        public FakeManagedConn(string creationName, string connectionString, string name, string id)
        {
            CreationName = creationName;
            ConnectionString = connectionString;
            Name = name;
            ID = id;
        }
        public string CreationName { get; }
        public string ConnectionString { get; }
        public string Name { get; }
        public string ID { get; }
    }

    private sealed class FakeManagedPackageWithTasks
    {
        public FakeManagedPackageWithTasks(object[] connections, object[] executables)
        {
            Connections = connections;
            Executables = executables;
        }
        public object[] Connections { get; }
        public object[] Executables { get; }
    }

    private sealed class FakeManagedTaskHost
    {
        public FakeManagedTaskHost(string name, string creationName, object innerObject)
        {
            Name = name;
            CreationName = creationName;
            InnerObject = innerObject;
        }
        public string Name { get; }
        public string CreationName { get; }
        public object InnerObject { get; }
    }

    private sealed class FakeXmlTaskInner
    {
        public FakeXmlTaskInner(string source, string destination)
        {
            SourceType = "FileConnection";
            Source = source;
            DestinationType = "FileConnection";
            Destination = destination;
        }
        public string SourceType { get; }
        public string Source { get; }
        public string DestinationType { get; }
        public string Destination { get; }
    }

    private sealed class FakeShimBufferAdapter : Varia.Ssis.ScriptProxyShim.ISsisPipelineBufferAdapter
    {
        private readonly object?[] _readValues;
        private int _index = -1;
        public List<object?> WrittenValues { get; } = new List<object?>();
        public bool SawEndOfRowset { get; private set; }
        public IReadOnlyList<Varia.Ssis.ScriptProxyShim.ShimColumnSchema> Schema { get; }
        public bool EndOfRowset => _index >= _readValues.Length - 1;

        public FakeShimBufferAdapter(IReadOnlyList<Varia.Ssis.ScriptProxyShim.ShimColumnSchema> schema, object?[] readValues)
        {
            Schema = schema;
            _readValues = readValues;
        }

        public bool NextRow()
        {
            _index++;
            return _index < _readValues.Length;
        }
        public bool IsNull(int columnIndex) => _readValues[_index] is null;
        public object? GetValue(int columnIndex) => _readValues[_index];
        public void AddRow() => WrittenValues.Add(null);
        public void SetValue(int columnIndex, object? value) => WrittenValues[WrittenValues.Count - 1] = value;
        public void SetNull(int columnIndex) => WrittenValues[WrittenValues.Count - 1] = null;
        public void DirectRow(int outputId) { }
        public void DirectRowToError(int errorCode, int errorColumn, int errorOutputId) { }
        public void SetEndOfRowset() => SawEndOfRowset = true;
    }

    private sealed class SplitDuplexStream : Stream
    {
        private readonly Stream _read;
        private readonly Stream _write;
        public SplitDuplexStream(Stream read, Stream write) { _read = read; _write = write; }
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => _write.Flush();
        public override int Read(byte[] buffer, int offset, int count) => _read.Read(buffer, offset, count);
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => _write.Write(buffer, offset, count);
    }
}
